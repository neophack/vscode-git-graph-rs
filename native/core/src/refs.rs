//! Reading the references a view load needs, in one pass.
//!
//! Refs dominate the cost of opening the view on a large repository — particularly a Gerrit one,
//! where the `changes/` tree of a remote can hold tens of thousands of refs. Two things keep this
//! affordable, and both are about *not* doing work:
//!
//! 1. **Names are filtered before any object is read.** A ref the view is not showing costs the
//!    price of a string comparison and nothing more.
//! 2. **Remote-tracking refs are never peeled.** Peeling means an object lookup per ref, several
//!    times the cost of the scan itself. Only tags — local ones, and the rare
//!    `refs/remotes/<remote>/tags/*` created by an explicit fetch refspec — are peeled, because
//!    only tags can point at something other than a commit.

use crate::error::{Result, ResultExt};
use crate::repository::Repo;
use crate::types::{GitRef, GitRefData, GitTagRef, RefReadOptions, RefSnapshot};

/// Read every ref the Git Graph View needs.
///
/// The result carries both the raw [`GitRefData`] the graph annotates commits with, and the branch
/// and tag name lists the dropdowns are populated from, so that `loadRepoInfo` and `loadCommits`
/// share a single scan.
pub fn read_refs(repo: &Repo, options: &RefReadOptions) -> Result<RefSnapshot> {
    let git = repo.borrow();
    read_refs_in(&git, options)
}

/// Read every ref against an already-borrowed warm repository handle.
pub(crate) fn read_refs_in(git: &gix::Repository, options: &RefReadOptions) -> Result<RefSnapshot> {
    let mut ref_data = GitRefData::default();
    let mut branches: Vec<String> = Vec::new();
    let mut tag_names: Vec<String> = Vec::new();

    /* HEAD */
    // A detached HEAD still resolves to a commit; an unborn branch (a fresh repository with no
    // commits) resolves to nothing, and the view renders an empty graph rather than an error.
    ref_data.head = git.head_id().ok().map(|id| id.detach().to_string());
    let branch_head = git.head_name().ok().flatten().and_then(|name| {
        name.as_bstr()
            .strip_prefix(b"refs/heads/".as_slice())
            .map(bstr_to_string)
    });

    let platform = git.references().git_ctx("Could not read references")?;

    /* Local branches */
    for reference in platform
        .prefixed("refs/heads/")
        .git_ctx("Could not read branches")?
        .filter_map(std::result::Result::ok)
    {
        let name = match reference
            .name()
            .as_bstr()
            .strip_prefix(b"refs/heads/".as_slice())
        {
            Some(name) => bstr_to_string(name),
            None => continue,
        };
        // Never hide the checked-out branch
        if branch_head.as_ref() != Some(&name) && is_hidden(&options.hide_branches, &name) {
            continue;
        }
        // Branches point straight at a commit, so the target is the hash: no object read needed.
        if let Some(hash) = direct_target(&reference) {
            ref_data.heads.push(GitRef {
                hash,
                name: name.clone(),
            });
            branches.push(name);
        }
    }

    /* Local tags */
    // Both records `git show-ref --tags -d` prints are reproduced: the tag ref itself, and — for an
    // annotated tag — the peeled record pointing at the commit. The graph attaches a tag label by
    // matching hashes, so an annotated tag only finds its commit through the peeled record.
    for mut reference in platform
        .prefixed("refs/tags/")
        .git_ctx("Could not read tags")?
        .filter_map(std::result::Result::ok)
    {
        let name = match reference
            .name()
            .as_bstr()
            .strip_prefix(b"refs/tags/".as_slice())
        {
            Some(name) => bstr_to_string(name),
            None => continue,
        };
        let Some(hash) = direct_target(&reference) else {
            continue;
        };
        ref_data.tags.push(GitTagRef {
            hash: hash.clone(),
            name: name.clone(),
            annotated: false,
        });
        tag_names.push(name.clone());

        if let Ok(peeled) = reference.peel_to_id() {
            let peeled = peeled.detach().to_string();
            if peeled != hash {
                ref_data.tags.push(GitTagRef {
                    hash: peeled,
                    name,
                    annotated: true,
                });
            }
        }
    }

    /* Remote-tracking refs */
    if options.show_remote_branches {
        read_remote_refs(git, &platform, options, &mut ref_data, &mut branches)?;
    }

    /* The checked-out branch is listed first, as `git branch` lists it */
    if let Some(head) = &branch_head {
        match branches.iter().position(|branch| branch == head) {
            Some(0) => {}
            Some(index) => {
                let name = branches.remove(index);
                branches.insert(0, name);
            }
            // An unborn branch (a fresh repository, no commits yet): the ref does not exist, but
            // the checked-out name is still listed first — as the CLI backend and `git status`
            // report it, and as the view names the branch the first commit will land on.
            None => branches.insert(0, head.clone()),
        }
    }

    tag_names.sort();
    Ok(RefSnapshot {
        ref_data,
        branches,
        branch_head,
        tag_names,
    })
}

/// Scan `refs/remotes/`, the one unavoidably broad pass, and classify each ref.
fn read_remote_refs(
    git: &gix::Repository,
    platform: &gix::reference::iter::Platform<'_>,
    options: &RefReadOptions,
    ref_data: &mut GitRefData,
    branches: &mut Vec<String>,
) -> Result<()> {
    // Refs that need peeling are collected and peeled at the end, so the common case — a
    // repository with no remote tag refs at all — pays nothing for them.
    let mut remote_tags_to_peel: Vec<(usize, String)> = Vec::new();
    // Match remotes longest-first so a remote named `origin/foo` is stripped before `origin`.
    let mut remotes: Vec<String> = git
        .remote_names()
        .into_iter()
        .map(|name| name.to_string())
        .collect();
    remotes.sort_by_key(|r| std::cmp::Reverse(r.len()));

    for mut reference in platform
        .prefixed("refs/remotes/")
        .git_ctx("Could not read remote branches")?
        .filter_map(std::result::Result::ok)
    {
        let full_name = reference.name().as_bstr().to_string();
        let Some(remote_ref) = full_name.strip_prefix("refs/remotes/") else {
            continue;
        };

        if options.hide_remotes.iter().any(|remote| {
            remote_ref
                .strip_prefix(remote.as_str())
                .is_some_and(|rest| rest.starts_with('/'))
        }) {
            continue;
        }
        let (remote_name, branch_part) = split_remote_ref(remote_ref, &remotes);
        if is_hidden(&options.hide_branches, branch_part) {
            continue;
        }
        if !options.show_remote_heads && branch_part == "HEAD" {
            continue;
        }
        let hash = match direct_target(&reference) {
            Some(hash) => Some(hash),
            None if options.show_remote_heads => {
                // A symbolic `refs/remotes/<remote>/HEAD` aliases a branch that is listed in its
                // own right — but the CLI backend lists it too (`git for-each-ref` resolves the
                // symref), so with "Show Remote Heads" enabled it resolves here to keep the
                // backends at parity; without the option it was skipped above anyway.
                reference
                    .peel_to_id()
                    .ok()
                    .map(|id| id.detach().to_string())
            }
            None => None,
        };
        let Some(hash) = hash else {
            continue;
        };

        // Only `tags/` directly below the remote's name marks a tag: a branch pushed as
        // `feature/tags/cleanup` also carries a `/tags/` further down, and is still a branch.
        if let Some(tag_rest) = branch_part.strip_prefix("tags/") {
            // `refs/remotes/<remote>/tags/<tag>` is displayed as the tag `<remote>/<tag>`.
            let name = format!("{remote_name}/{tag_rest}");
            remote_tags_to_peel.push((ref_data.tags.len(), full_name.clone()));
            ref_data.tags.push(GitTagRef {
                hash,
                name,
                annotated: false,
            });
        } else if is_gerrit_change_ref(remote_ref) {
            // A Gerrit change ref, shown as a remote branch ref when "Show Refs" is enabled (the
            // NoteDb meta refs never are). They are deliberately never offered as branches: a
            // Gerrit repository can hold tens of thousands of them, which would swamp the
            // Branches dropdown.
            if options.show_change_refs && !remote_ref.ends_with("/meta") {
                ref_data.remotes.push(GitRef {
                    hash,
                    name: remote_ref.to_string(),
                });
            }
        } else {
            ref_data.remotes.push(GitRef {
                hash,
                name: remote_ref.to_string(),
            });
            branches.push(format!("remotes/{remote_ref}"));
        }
    }

    /* Peel the (rare) remote tag refs, so that their commits carry the tag label */
    for (index, full_name) in remote_tags_to_peel {
        let Ok(Some(mut reference)) = git.try_find_reference(full_name.as_str()) else {
            continue;
        };
        let Ok(peeled) = reference.peel_to_id() else {
            continue;
        };
        let peeled = peeled.detach().to_string();
        if peeled != ref_data.tags[index].hash {
            let name = ref_data.tags[index].name.clone();
            ref_data.tags.push(GitTagRef {
                hash: peeled,
                name,
                annotated: true,
            });
        }
    }

    Ok(())
}

/// The object a ref points at, without following symbolic refs or reading any object.
///
/// Symbolic refs (`refs/remotes/<remote>/HEAD` is the common one) return `None`: the view shows
/// them only for the sake of the label, and the branch they alias is already listed in its own
/// right.
fn direct_target(reference: &gix::Reference<'_>) -> Option<String> {
    match reference.target() {
        gix::refs::TargetRef::Object(id) => Some(id.to_string()),
        gix::refs::TargetRef::Symbolic(_) => None,
    }
}

/// Matches `<remote>/changes/<2d>/<digits>/(<digits>|meta)`.
pub(crate) fn is_gerrit_change_ref(remote_ref: &str) -> bool {
    let Some((remote, rest)) = remote_ref.rsplit_once("/changes/") else {
        return false;
    };
    if remote.is_empty() {
        return false;
    }
    let mut parts = rest.split('/');
    let (Some(shard), Some(change), Some(patchset), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    shard.len() == 2
        && shard.bytes().all(|b| b.is_ascii_digit())
        && !change.is_empty()
        && change.bytes().all(|b| b.is_ascii_digit())
        && (patchset == "meta"
            || (!patchset.is_empty() && patchset.bytes().all(|b| b.is_ascii_digit())))
}

/// Split `<remote>/<branch>` using configured remotes sorted longest-first, falling back to the
/// first slash when no configured remote matches.
fn split_remote_ref<'a>(
    remote_ref: &'a str,
    remotes_longest_first: &[String],
) -> (&'a str, &'a str) {
    for remote in remotes_longest_first {
        if let Some(rest) = remote_ref.strip_prefix(remote.as_str()) {
            if let Some(branch) = rest.strip_prefix('/') {
                return (&remote_ref[..remote.len()], branch);
            }
        }
    }
    match remote_ref.find('/') {
        Some(slash) => (&remote_ref[..slash], &remote_ref[slash + 1..]),
        None => (remote_ref, ""),
    }
}

/// Matches `name` against `patterns` using git's `--exclude` wildmatch rules (`*` matches `/`).
fn is_hidden(patterns: &[String], name: &str) -> bool {
    patterns.iter().any(|pattern| {
        gix::glob::wildmatch(
            pattern.as_str().into(),
            name.into(),
            gix::glob::wildmatch::Mode::empty(),
        )
    })
}

fn bstr_to_string(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}
