//! Assembling the graph the view renders.
//!
//! This is where the pieces come together: the refs, the commit walk, the stashes and the working
//! tree state become one [`GitCommitData`] with every commit carrying the branch, tag and remote
//! labels that belong on it.
//!
//! The *lane* layout — which column a commit's dot sits in, and how the lines between them curve —
//! deliberately stays in the webview. It is a rendering decision that depends on the viewport, and
//! the engine's job ends at producing the commits and their parent relationships.

use std::collections::{HashMap, HashSet};

use crate::error::Result;
use crate::log::{self, WalkOptions};
use crate::refs::read_refs;
use crate::repository::Repo;
use crate::stash::read_stashes;
use crate::status;
use crate::types::{
    GitCommit, GitCommitData, GitCommitRemote, GitCommitStash, GitCommitTag, GitRefData,
    GitRepoInfo, GitStash, LogOptions, RefReadOptions, UNCOMMITTED,
};

/// Everything the view's `loadRepoInfo` request needs.
///
/// The branches and tags come from the same ref scan that the `loadCommits` request immediately
/// after this one needs, rather than from a `git branch -a` and a `git tag --list` that would each
/// walk the repository's refs all over again.
pub fn repo_info(
    repo: &Repo,
    ref_options: &RefReadOptions,
    show_stashes: bool,
) -> Result<GitRepoInfo> {
    // A failed ref scan (unreadable refs directory, corrupt packed-refs) must not masquerade as
    // an empty repository: it is propagated, so the backend layer falls back to the git CLI,
    // which fails the same way and surfaces a real error. Benign absences stay non-fatal — an
    // unborn HEAD resolves to nothing inside `read_refs`, and a missing stash is a legitimate
    // "no stashes" below.
    let snapshot = read_refs(repo, ref_options)?;
    let stashes = if show_stashes {
        read_stashes(repo).unwrap_or_default()
    } else {
        Vec::new()
    };

    Ok(GitRepoInfo {
        branches: snapshot.branches,
        head: snapshot.branch_head,
        remotes: repo.remote_names(),
        stashes,
        tags: snapshot.tag_names,
        error: None,
    })
}

/// Load a page of the graph.
///
/// With `options.defer_remote_refs` the page is loaded from a local-only ref scan (see
/// `LogOptions::defer_remote_refs`): the walk starts from the local branches and tags alone, and
/// the commits carry no remote labels — the caller sends this page straight away and follows up
/// with a complete one.
pub fn load_commits(repo: &Repo, options: &LogOptions) -> Result<GitCommitData> {
    // The engine does not read reflog entries yet. Decline this request instead of silently
    // omitting reflog-only commits; the backend layer then serves the exact `git log --reflog`
    // result through the CLI implementation.
    if options.include_commits_mentioned_by_reflogs && options.branches.is_none() {
        return Err(crate::error::Error::unsupported(
            "Commits mentioned by reflogs are not read by the engine",
        ));
    }

    // The engine does not read mailmaps. Serving raw author names where git would show the mapped
    // ones is a silent behavioural difference, so decline the load instead and let the CLI backend
    // run `git log` with mailmap applied. The `mailmap.file`/`mailmap.blob` config keys are not
    // consulted: a repository redirecting its mailmap elsewhere keeps the engine path.
    if options.use_mailmap && repo.root().join(".mailmap").exists() {
        return Err(crate::error::Error::unsupported(
            "The engine does not apply .mailmap",
        ));
    }

    // Replacement objects rewrite the history git shows; the engine cannot apply them (see
    // `Repo::uses_replace_refs`), so the load is declined rather than drawing the original graph.
    repo.reject_replace_refs()?;

    let ref_options = RefReadOptions {
        show_remote_branches: options.show_remote_branches && !options.defer_remote_refs,
        show_remote_heads: options.show_remote_heads,
        hide_remotes: options.hide_remotes.clone(),
        hide_branches: options.hide_branches.clone(),
        show_change_refs: options.gerrit_show_change_refs,
    };
    // Share one warm borrowed handle across ref scanning, tip resolution, commit walk and Gerrit
    // pinning so the object cache stays hot through every stage of the page load.
    let git = repo.borrow();
    // A failed ref scan is propagated (see `repo_info`), not served as an empty graph. The stash
    // is skipped with `show_stashes`: an empty list keeps its base hashes out of the walk tips
    // and its rows out of the graph, which is the whole of the three things a disabled stash does.
    let snapshot = crate::refs::read_refs_in(&git, &ref_options)?;
    let stashes = if options.show_stashes {
        read_stashes(repo).unwrap_or_default()
    } else {
        Vec::new()
    };

    let tips = resolve_tips(&git, options, &snapshot.ref_data, &stashes)?;
    if tips.is_empty() {
        // A repository with no commits yet renders an empty graph rather than an error.
        return Ok(GitCommitData {
            head: snapshot.ref_data.head,
            branches: Some(snapshot.branches),
            ..Default::default()
        });
    }

    // One extra commit is requested so that the view can tell whether a "Load More" button is
    // needed, without a second query to find out.
    let walk_options = WalkOptions {
        limit: (options.max_commits as usize).saturating_add(1),
        ordering: options.commit_ordering,
        first_parent_only: options.only_follow_first_parent,
        authors: options.authors.clone(),
        filter_paths: options.filter_paths.clone(),
    };
    let mut records = log::walk_in(&git, &tips, &walk_options)?;

    let more_commits_available = records.len() > options.max_commits as usize;
    if more_commits_available {
        records.pop();
    }

    // The injected Gerrit change refs are walked from like any other tip, but the page cut keeps
    // the newest commits only: a change whose patchset is older than the page would lose its row
    // — and with it the badge the fetch limit promised. Those commits are pinned onto the page.
    if let Some(gerrit_refs) = &options.gerrit_refs {
        let pinned = log::resolve_tips_in(&git, gerrit_refs)?;
        log::pin_commits_in(&git, &mut records, &pinned)?;
    }
    drop(git);

    let mut commits: Vec<GitCommit> = records
        .into_iter()
        .map(|record| GitCommit {
            hash: record.hash,
            parents: record.parents,
            author: record.author,
            email: record.email,
            date: record.date,
            message: record.message,
            heads: Vec::new(),
            tags: Vec::new(),
            remotes: Vec::new(),
            stash: None,
        })
        .collect();

    insert_uncommitted_row(repo, options, &snapshot.ref_data, &mut commits)?;
    insert_stashes(&stashes, &mut commits);
    annotate_refs(&snapshot.ref_data, options, &mut commits);

    let mut seen_tags: HashSet<&str> = HashSet::with_capacity(snapshot.ref_data.tags.len());
    let mut tags: Vec<String> = Vec::with_capacity(snapshot.ref_data.tags.len());
    for tag in &snapshot.ref_data.tags {
        if seen_tags.insert(tag.name.as_str()) {
            tags.push(tag.name.clone());
        }
    }

    Ok(GitCommitData {
        commits,
        head: snapshot.ref_data.head,
        tags,
        branches: Some(snapshot.branches),
        more_commits_available,
        error: None,
    })
}

/// The revisions the walk starts from.
fn resolve_tips(
    git: &gix::Repository,
    options: &LogOptions,
    ref_data: &GitRefData,
    stashes: &[GitStash],
) -> Result<Vec<gix::ObjectId>> {
    let mut revisions: Vec<String> = Vec::new();

    match &options.branches {
        // A specific set of branches is shown.
        Some(branches) => {
            // A `--glob=` pattern is the caller's spelling of "match these branch names", which
            // the engine cannot expand: resolved literally it would name nothing, and the
            // branches it was meant to show would silently vanish from the graph (the same
            // refusal `count_commits_before` makes).
            if branches.iter().any(|branch| branch.starts_with("--glob=")) {
                return Err(crate::error::Error::unsupported(
                    "Custom branch glob patterns are not resolved by the engine",
                ));
            }
            revisions.extend(branches.iter().cloned());
        }
        None => {
            // Show all: the local branches always, the tags and remote-tracking branches only when
            // the view is showing them.
            revisions.extend(ref_data.heads.iter().map(|head| head.hash.clone()));
            if options.show_tags && options.show_commits_only_referenced_by_tags {
                revisions.extend(ref_data.tags.iter().map(|tag| tag.hash.clone()));
            }
            if options.show_remote_branches {
                // Gerrit change refs are never walked from wholesale — a Gerrit repository holds
                // tens of thousands of them, and walking them all would bury the branches the user
                // actually asked to see. The ones the Gerrit integration selected are added below.
                revisions.extend(
                    ref_data
                        .remotes
                        .iter()
                        .filter(|remote| !crate::refs::is_gerrit_change_ref(&remote.name))
                        .map(|remote| remote.hash.clone()),
                );
            }
            revisions.push("HEAD".to_string());

            // Stashes hang off commits that may not be reachable from any branch, so their bases
            // are walk tips here (a base that no longer resolves is skipped rather than failing
            // the load). A branch filter is the one mode that must not add them: the base sits
            // outside the filtered history, and walking from it would drag the hidden branches'
            // whole history back into the graph (issue #18: a stash taken on "dev" resurrected
            // "dev" and every branch touching the page while only "qa" was selected). This is
            // where the CLI reference appends the stash bases too — inside its Show All branch.
            // A stash whose base is on screen anyway is still spliced in by `insert_stashes`.
            for stash in stashes {
                revisions.push(stash.base_hash.clone());
            }
        }
    }

    // The Gerrit change refs allowed through the filter are walked whether the view is showing all
    // refs or a specific set of branches.
    if let Some(gerrit_refs) = &options.gerrit_refs {
        revisions.extend(gerrit_refs.iter().cloned());
    }

    log::resolve_tips_in(git, &revisions)
}

/// Add the "Uncommitted Changes" row above HEAD, when there is anything uncommitted.
///
/// The row is only added when HEAD is actually on screen: it is drawn as a child of HEAD, and a
/// child with no parent in the graph would render as a disconnected dot.
fn insert_uncommitted_row(
    repo: &Repo,
    options: &LogOptions,
    ref_data: &GitRefData,
    commits: &mut Vec<GitCommit>,
) -> Result<()> {
    if !options.show_uncommitted_changes || options.defer_uncommitted_changes {
        return Ok(());
    }
    let Some(head) = &ref_data.head else {
        return Ok(());
    };
    if !commits.iter().any(|commit| &commit.hash == head) {
        return Ok(());
    }

    let count = status::count_changes(repo, options.show_untracked_files)?;
    if count == 0 {
        return Ok(());
    }

    commits.insert(
        0,
        GitCommit {
            hash: UNCOMMITTED.to_string(),
            parents: vec![head.clone()],
            author: "*".to_string(),
            email: String::new(),
            date: now_seconds(),
            message: format!("Uncommitted Changes ({count})"),
            heads: Vec::new(),
            tags: Vec::new(),
            remotes: Vec::new(),
            stash: None,
        },
    );
    Ok(())
}

/// Attach the stashes to the graph.
///
/// A stash whose own commit is on screen is marked in place. One whose commit is not, but whose
/// base commit is, gets a row of its own inserted directly above that base — which is where the
/// user expects to see it, hanging off the commit it was taken from.
fn insert_stashes(stashes: &[GitStash], commits: &mut Vec<GitCommit>) {
    let lookup: HashMap<String, usize> = commits
        .iter()
        .enumerate()
        .map(|(index, commit)| (commit.hash.clone(), index))
        .collect();

    let mut to_insert: Vec<(usize, &GitStash)> = Vec::new();
    for stash in stashes {
        if let Some(&index) = lookup.get(&stash.hash) {
            commits[index].stash = Some(GitCommitStash {
                selector: stash.selector.clone(),
                base_hash: stash.base_hash.clone(),
                untracked_files_hash: stash.untracked_files_hash.clone(),
            });
        } else if let Some(&index) = lookup.get(&stash.base_hash) {
            to_insert.push((index, stash));
        }
    }

    // Several stashes can share a base commit; the newest is listed first, as git does. Inserting
    // from the bottom up keeps the earlier indices valid as the list grows.
    to_insert.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.date.cmp(&a.1.date)));
    for (index, stash) in to_insert.into_iter().rev() {
        commits.insert(
            index,
            GitCommit {
                hash: stash.hash.clone(),
                parents: vec![stash.base_hash.clone()],
                author: stash.author.clone(),
                email: stash.email.clone(),
                date: stash.date,
                message: stash.message.clone(),
                heads: Vec::new(),
                tags: Vec::new(),
                remotes: Vec::new(),
                stash: Some(GitCommitStash {
                    selector: stash.selector.clone(),
                    base_hash: stash.base_hash.clone(),
                    untracked_files_hash: stash.untracked_files_hash.clone(),
                }),
            },
        );
    }
}

/// Hang the branch, tag and remote labels on the commits they point at.
fn annotate_refs(ref_data: &GitRefData, options: &LogOptions, commits: &mut [GitCommit]) {
    // Built keyed by the hash directly (one map, no cloned re-key pass): the loops below borrow
    // `commits` mutably, so the map must own its keys.
    let lookup: HashMap<String, usize> = commits
        .iter()
        .enumerate()
        .map(|(index, commit)| (commit.hash.clone(), index))
        .collect();

    for head in &ref_data.heads {
        if let Some(&index) = lookup.get(&head.hash) {
            commits[index].heads.push(head.name.clone());
        }
    }

    if options.show_tags {
        for tag in &ref_data.tags {
            if let Some(&index) = lookup.get(&tag.hash) {
                commits[index].tags.push(GitCommitTag {
                    name: tag.name.clone(),
                    annotated: tag.annotated,
                });
            }
        }
    }

    // Sort remotes longest-first once so a remote like `origin/sub` matches before `origin`.
    let mut remotes_longest_first: Vec<&str> = options.remotes.iter().map(String::as_str).collect();
    remotes_longest_first.sort_by_key(|name| std::cmp::Reverse(name.len()));

    for remote in &ref_data.remotes {
        if let Some(&index) = lookup.get(&remote.hash) {
            // The ref name starts with the remote it belongs to, unless that remote has since been
            // removed and only its tracking refs are left behind. The prefix is tested without
            // formatting one per remote ref (`remote.name.strip_prefix` on each configured remote
            // in turn): a Gerrit repository carries tens of thousands of change refs.
            let mut owner = None;
            for &name in &remotes_longest_first {
                if remote
                    .name
                    .strip_prefix(name)
                    .is_some_and(|rest| rest.starts_with('/'))
                {
                    owner = Some(name.to_string());
                    break;
                }
            }
            commits[index].remotes.push(GitCommitRemote {
                name: remote.name.clone(),
                remote: owner,
            });
        }
    }
}

fn now_seconds() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}
