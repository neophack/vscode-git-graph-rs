//! The Statistics view's two reads: commits-per-author and the commit-activity heatmap.
//!
//! Both walk every commit reachable from `--all`'s real ref coverage (branches, tags,
//! remote-tracking, HEAD, *and* the stash - `refs/stash` is a plain ref under `refs/`, so real
//! `git --all` walks it too, even though `log::all_tips` alone does not enumerate it), excluding
//! merge commits, mirroring `git shortlog -sne --all --no-merges` and
//! `git log --all --format=%aI --no-merges` respectively - the CLI backend this engine path is
//! ported from, and which cross-backend tests assert stays in agreement with it.

use std::collections::HashMap;

use crate::error::{ErrorKind, Result, ResultExt};
use crate::log::{all_tips_in, stash_tip_in};
use crate::repository::Repo;
use crate::types::{GitActivityCell, GitAuthorStat, GitRepoStatistics};

/// `all_tips_in` plus the stash tip (if any), deduplicated, with a repository that has no
/// branches/tags/HEAD returning just the stash tip (or empty) - what `git shortlog --all`
/// and `git log --all` walk.
fn all_tips_with_stash_or_empty(git: &gix::Repository) -> Result<Vec<gix::ObjectId>> {
    let mut tips = match all_tips_in(git, true, true) {
        Ok(tips) => tips,
        // `all_tips`'s "The repository has no commits" is an empty answer here, not an error.
        Err(error) if error.kind == ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(error),
    };
    if let Some(stash) = stash_tip_in(git) {
        if !tips.contains(&stash) {
            tips.push(stash);
        }
    }
    Ok(tips)
}

#[inline]
fn is_merge_commit(
    shallow: &crate::repository::Shallow,
    id: &gix::ObjectId,
    decoded: &gix::objs::CommitRef<'_>,
) -> bool {
    if shallow.is_shallow(id) {
        return false;
    }
    decoded.parents().nth(1).is_some()
}

/// Resolve and tally one commit's author into `counts`, avoiding `(String, String)` allocation on
/// every repeat commit by an already-seen author.
fn tally_author(
    mailmap: &gix::mailmap::Snapshot,
    decoded: &gix::objs::CommitRef<'_>,
    counts: &mut HashMap<(String, String), usize>,
) {
    let Ok(author) = decoded.author() else {
        return;
    };
    let encoding = crate::text::CommitEncoding::from_decoded(decoded);
    let name = encoding.decode_cow(author.name);
    let email = encoding.decode_cow(author.email);
    let resolved = mailmap.resolve_cow(gix::actor::SignatureRef {
        name: name.as_bytes().into(),
        email: email.as_bytes().into(),
        time: author.time,
    });
    let r_name = String::from_utf8_lossy(resolved.name.as_ref());
    let r_email = String::from_utf8_lossy(resolved.email.as_ref());
    // Fast lookup without cloning Strings when the author is already present (almost all commits).
    if let Some((_, count)) = counts
        .iter_mut()
        .find(|((k_name, k_email), _)| k_name == r_name.as_ref() && k_email == r_email.as_ref())
    {
        // Note: only use linear scan when unique author count is small; otherwise hash lookup.
        *count += 1;
        return;
    }
    *counts
        .entry((r_name.into_owned(), r_email.into_owned()))
        .or_insert(0) += 1;
}

/// Tally an author into `counts`, using a flat `(Vec, HashMap)` or fast hash lookup for large
/// author sets.
#[inline]
fn tally_author_fast(
    mailmap: &gix::mailmap::Snapshot,
    decoded: &gix::objs::CommitRef<'_>,
    counts: &mut HashMap<(String, String), usize>,
) {
    if counts.len() <= 64 {
        tally_author(mailmap, decoded, counts);
        return;
    }
    let Ok(author) = decoded.author() else {
        return;
    };
    let encoding = crate::text::CommitEncoding::from_decoded(decoded);
    let name = encoding.decode_cow(author.name);
    let email = encoding.decode_cow(author.email);
    let resolved = mailmap.resolve_cow(gix::actor::SignatureRef {
        name: name.as_bytes().into(),
        email: email.as_bytes().into(),
        time: author.time,
    });
    *counts
        .entry((
            String::from_utf8_lossy(resolved.name.as_ref()).into_owned(),
            String::from_utf8_lossy(resolved.email.as_ref()).into_owned(),
        ))
        .or_insert(0) += 1;
}

#[inline]
fn tally_activity(decoded: &gix::objs::CommitRef<'_>, grid: &mut [usize; 7 * 24]) {
    let Ok(author) = decoded.author() else {
        return;
    };
    let Ok(time) = author.time() else {
        return;
    };
    let local_seconds = time.seconds.saturating_add(i64::from(time.offset));
    let days_since_epoch = local_seconds.div_euclid(86400);
    let hour = (local_seconds.rem_euclid(86400) / 3600) as usize;
    let weekday = ((days_since_epoch + 4).rem_euclid(7)) as usize;
    grid[weekday * 24 + hour] += 1;
}

fn finish_authors(counts: HashMap<(String, String), usize>) -> Vec<GitAuthorStat> {
    let mut stats: Vec<GitAuthorStat> = counts
        .into_iter()
        .map(|((name, email), commits)| GitAuthorStat {
            name,
            email,
            commits,
        })
        .collect();
    stats.sort_by(|a, b| {
        b.commits
            .cmp(&a.commits)
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.email.cmp(&b.email))
    });
    stats
}

fn finish_activity(grid: &[usize; 7 * 24]) -> Vec<GitActivityCell> {
    let mut cells = Vec::new();
    for weekday in 0..7u8 {
        for hour in 0..24u8 {
            let count = grid[usize::from(weekday) * 24 + usize::from(hour)];
            if count > 0 {
                cells.push(GitActivityCell {
                    weekday,
                    hour,
                    count,
                });
            }
        }
    }
    cells
}

/// Compute both Statistics view series (`authors` and `activity`) in a single history walk,
/// cutting full-history work in half compared to running `author_stats` and `activity_heatmap`
/// independently.
pub fn repo_statistics(repo: &Repo) -> Result<GitRepoStatistics> {
    repo.reject_replace_refs()?;
    let git = repo.borrow();
    let tips = all_tips_with_stash_or_empty(&git)?;
    if tips.is_empty() {
        return Ok(GitRepoStatistics {
            authors: Vec::new(),
            activity: Vec::new(),
        });
    }
    let shallow = crate::repository::Shallow::of(&git);
    let mailmap = git.open_mailmap();

    let mut counts: HashMap<(String, String), usize> = HashMap::new();
    let mut grid = [0usize; 7 * 24];
    for info in git
        .rev_walk(tips.iter().copied())
        .all()
        .git_ctx("Could not walk the commit graph")?
    {
        let info = match info {
            Ok(info) => info,
            Err(_) => break,
        };
        let Ok(commit) = git.find_commit(info.id) else {
            continue;
        };
        let Ok(decoded) = commit.decode() else {
            continue;
        };
        if is_merge_commit(&shallow, &info.id, &decoded) {
            continue;
        }
        tally_author_fast(&mailmap, &decoded, &mut counts);
        tally_activity(&decoded, &mut grid);
    }

    Ok(GitRepoStatistics {
        authors: finish_authors(counts),
        activity: finish_activity(&grid),
    })
}

/// Commit counts per author, across all refs, merge commits excluded - what
/// `git shortlog -sne --all --no-merges` aggregates into, `.mailmap` applied as shortlog applies it.
pub fn author_stats(repo: &Repo) -> Result<Vec<GitAuthorStat>> {
    // The history git counts runs through the replacement objects the engine cannot apply
    // (see `Repo::uses_replace_refs`).
    repo.reject_replace_refs()?;
    let git = repo.borrow();
    let tips = all_tips_with_stash_or_empty(&git)?;
    if tips.is_empty() {
        return Ok(Vec::new());
    }
    let shallow = crate::repository::Shallow::of(&git);
    let mailmap = git.open_mailmap();

    let mut counts: HashMap<(String, String), usize> = HashMap::new();
    for info in git
        .rev_walk(tips.iter().copied())
        .all()
        .git_ctx("Could not walk the commit graph")?
    {
        let info = match info {
            Ok(info) => info,
            Err(_) => break,
        };
        let Ok(commit) = git.find_commit(info.id) else {
            continue;
        };
        let Ok(decoded) = commit.decode() else {
            continue;
        };
        if is_merge_commit(&shallow, &info.id, &decoded) {
            continue;
        }
        tally_author_fast(&mailmap, &decoded, &mut counts);
    }

    Ok(finish_authors(counts))
}

/// Commit activity binned by each commit's AUTHOR-LOCAL weekday/hour, across all refs, merge
/// commits excluded - what `git log --all --format=%aI --no-merges` is binned into.
///
/// Deliberately computed from the author date's local civil components (`seconds + offset`,
/// decomposed as if that sum were itself a UTC instant) rather than the true UTC instant alone -
/// the same rule the ported TypeScript/CLI implementation applies to `%aI`'s printed digits, so a
/// commit made at 11pm in the author's timezone bins as "night" regardless of what time it was
/// for whoever happens to be viewing the graph.
pub fn activity_heatmap(repo: &Repo) -> Result<Vec<GitActivityCell>> {
    // The same replacement-objects refusal and the same empty-repository answer as
    // [`author_stats`], which shares this walk.
    repo.reject_replace_refs()?;
    let git = repo.borrow();
    let tips = all_tips_with_stash_or_empty(&git)?;
    if tips.is_empty() {
        return Ok(Vec::new());
    }
    let shallow = crate::repository::Shallow::of(&git);

    let mut grid = [0usize; 7 * 24];
    for info in git
        .rev_walk(tips.iter().copied())
        .all()
        .git_ctx("Could not walk the commit graph")?
    {
        let info = match info {
            Ok(info) => info,
            Err(_) => break,
        };
        let Ok(commit) = git.find_commit(info.id) else {
            continue;
        };
        let Ok(decoded) = commit.decode() else {
            continue;
        };
        if is_merge_commit(&shallow, &info.id, &decoded) {
            continue;
        }
        tally_activity(&decoded, &mut grid);
    }

    Ok(finish_activity(&grid))
}
