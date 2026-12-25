//! Tree diffing: the file lists behind the Commit Details and Commit Comparison views.
//!
//! The original extension ran two `git diff` processes per commit — one for `--name-status` and
//! one for `--numstat` — and merged their output by path. Here the file *statuses* come from a
//! single tree walk, which is cheap; the per-file line counts are the expensive part (each one
//! reads and inflates two blobs) and are therefore answered separately, for a subset of paths,
//! by [`line_counts`] — so a commit touching ten thousand files renders its file list immediately
//! and fills the `+N/-M` counts in as they are computed.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use bstr::ByteSlice;

use crate::error::{Error, Result, ResultExt};
use crate::repository::{CachedDiffPair, Repo};
use crate::types::{GitFileChange, GitFileStatus, GitLineCounts, GitStatusFiles, UNCOMMITTED};

/// The similarity below which two files are no longer considered a rename. Matches git's default
/// (`-M50%`), so the rename detection the view shows agrees with the command line.
const RENAME_SIMILARITY: f32 = 0.5;

/// Diff two revisions.
///
/// `to` may be [`UNCOMMITTED`] or empty, which compares `from` against the working tree, as
/// `git diff <from>` does.
pub fn diff_revisions(repo: &Repo, from: &str, to: &str) -> Result<Vec<GitFileChange>> {
    // The diff git reports for these revisions runs through the replacement objects the engine
    // cannot apply (see `Repo::uses_replace_refs`).
    repo.reject_replace_refs()?;
    if to.is_empty() || to == UNCOMMITTED {
        return diff_against_worktree(repo, from);
    }
    let git = repo.borrow();
    let from_id = crate::repository::resolve_commit_in(&git, from)?;
    let to_id = crate::repository::resolve_commit_in(&git, to)?;
    diff_commits_in(&git, Some(from_id), to_id)
}

/// Where a file has been renamed to between a commit and the working tree, or `None` when it has
/// not been renamed (or no longer exists).
///
/// This backs the code-review view's file tracking: when the reviewed file was renamed since the
/// revision under review, the review follows it to its new path rather than losing it.
///
/// A rename is recognised by the paths alone, rather than by the change's status: a file that was
/// renamed *and then modified in the working tree* is layered into a modification record by the
/// worktree overlay, but it still carries the pre-rename path on its old side — which is exactly
/// the rename this question asks about.
pub fn new_path_of_renamed_file(
    repo: &Repo,
    commit_hash: &str,
    old_file_path: &str,
) -> Result<Option<String>> {
    let changes = diff_revisions(repo, commit_hash, "")?;
    Ok(changes.into_iter().find_map(|change| {
        (change.old_file_path == old_file_path && change.new_file_path != old_file_path)
            .then_some(change.new_file_path)
    }))
}

/// The file changes a commit introduced, compared against its first parent.
///
/// A root commit is compared against the empty tree, which is how the commit that created a
/// repository shows its files as added rather than showing nothing at all.
pub fn diff_commit(repo: &Repo, hash: &str) -> Result<Vec<GitFileChange>> {
    // The same replacement-objects refusal as [`diff_revisions`], whose commit reads this serves.
    repo.reject_replace_refs()?;
    let git = repo.borrow();
    let commit = crate::repository::resolve_commit_object_in(&git, hash)?;
    let parent = crate::repository::Shallow::of(&git)
        .parents(&commit)
        .first()
        .copied();
    diff_commits_in(&git, parent, commit.id)
}

/// Diff the trees of two commits, `from` being `None` for the empty tree.
pub fn diff_commits(
    repo: &Repo,
    from: Option<gix::ObjectId>,
    to: gix::ObjectId,
) -> Result<Vec<GitFileChange>> {
    let git = repo.borrow();
    diff_commits_in(&git, from, to)
}

/// Diff the trees of two commits against an already-borrowed repository handle.
pub(crate) fn diff_commits_in(
    git: &gix::Repository,
    from: Option<gix::ObjectId>,
    to: gix::ObjectId,
) -> Result<Vec<GitFileChange>> {
    let to_tree = git
        .find_commit(to)
        .git_ctx("Could not read the commit")?
        .tree()
        .git_ctx("Could not read the commit tree")?;
    let from_tree = match from {
        Some(from) => git
            .find_commit(from)
            .git_ctx("Could not read the parent commit")?
            .tree()
            .git_ctx("Could not read the parent tree")?,
        None => git.empty_tree(),
    };

    collect_changes(&from_tree, &to_tree)
}

/// Compare a revision against the working tree, as `git diff <revision>` does.
///
/// The tracked changes come from a tree diff, and the untracked and deleted files are layered on
/// top from the working-tree scan — the same two sources the original extension combined, because
/// neither alone describes an uncommitted state completely.
///
/// ### Deviation
///
/// No line counts are reported for a comparison against the working tree: files modified but not
/// staged could only be counted by hashing the worktree file, and a count that is exact for part
/// of the list and missing for the rest reads worse than none at all.
fn diff_against_worktree(repo: &Repo, from: &str) -> Result<Vec<GitFileChange>> {
    let from_id = repo.resolve_commit(from)?;
    let head = repo.resolve_commit("HEAD").ok();

    // Everything committed between the revision and HEAD is a plain tree diff, with exact counts.
    let mut changes = match head {
        Some(head) if head != from_id => diff_commits(repo, Some(from_id), head)?,
        _ => Vec::new(),
    };

    // Everything uncommitted on top of HEAD is only visible to the working-tree scan.
    for change in crate::status::uncommitted_changes(repo)? {
        // An uncommitted rename of a path the revision range also touched cannot stay one record:
        // relative to the revision, its source is gone and its destination is new.
        let committed_source = change.kind == GitFileStatus::Renamed
            && changes
                .iter()
                .any(|existing| existing.new_file_path == change.old_file_path);
        if committed_source {
            layer_uncommitted(
                &mut changes,
                GitFileChange {
                    new_file_path: change.old_file_path.clone(),
                    kind: GitFileStatus::Deleted,
                    ..change.clone()
                },
            );
            layer_uncommitted(
                &mut changes,
                GitFileChange {
                    old_file_path: change.new_file_path.clone(),
                    kind: GitFileStatus::Added,
                    ..change
                },
            );
        } else {
            layer_uncommitted(&mut changes, change);
        }
    }

    Ok(changes)
}

/// Layer one uncommitted change (HEAD → working tree) onto the committed changes of a
/// revision → HEAD diff, so the record describes revision → working tree as `git diff <revision>`
/// plus the status scan (the CLI backend's two sources) describe it.
///
/// The combined status follows the path from the revision to the working tree: a file added since
/// the revision is still an addition however it has been edited since, a rename stays a rename,
/// and a file deleted since the revision and now back on disk untracked is both — the deletion
/// `git diff` reports and the untracked file the status scan lists.
fn layer_uncommitted(changes: &mut Vec<GitFileChange>, change: GitFileChange) {
    let Some(idx) = changes
        .iter()
        .position(|existing| existing.new_file_path == change.new_file_path)
    else {
        changes.push(change);
        return;
    };
    let existing_kind = changes[idx].kind;
    match (existing_kind, change.kind) {
        // Added since `from` and deleted in the working tree: absent on both sides.
        (GitFileStatus::Added, GitFileStatus::Deleted) => {
            changes.remove(idx);
        }
        (GitFileStatus::Deleted, GitFileStatus::Untracked) => {
            changes[idx].additions = None;
            changes[idx].deletions = None;
            changes.push(change);
        }
        // A rename landing on a path that was deleted since `from`: the destination is now
        // modified relative to `from`, and the rename's source path is deleted.
        (GitFileStatus::Deleted, GitFileStatus::Renamed) => {
            changes[idx].kind = GitFileStatus::Modified;
            changes[idx].additions = None;
            changes[idx].deletions = None;
            let deleted_src = change.old_file_path;
            changes.push(GitFileChange {
                old_file_path: deleted_src.clone(),
                new_file_path: deleted_src,
                kind: GitFileStatus::Deleted,
                additions: None,
                deletions: None,
            });
        }
        (_, GitFileStatus::Deleted) => {
            let existing = &mut changes[idx];
            existing.kind = GitFileStatus::Deleted;
            existing.additions = None;
            existing.deletions = None;
            // A rename whose destination the working tree deleted is a deletion overall — of
            // the file the rename started from, which is what `git diff <revision>` reports
            // for one — so the record must not keep naming the vanished destination.
            if existing.old_file_path != existing.new_file_path {
                existing.new_file_path = existing.old_file_path.clone();
            }
        }
        (GitFileStatus::Added | GitFileStatus::Renamed, _) => {
            let existing = &mut changes[idx];
            existing.additions = None;
            existing.deletions = None;
        }
        // Deleted since the revision, then added back to the index: the path exists on both sides.
        (GitFileStatus::Deleted, _) => {
            let existing = &mut changes[idx];
            existing.kind = GitFileStatus::Modified;
            existing.additions = None;
            existing.deletions = None;
        }
        (_, kind) => {
            let existing = &mut changes[idx];
            existing.kind = kind;
            existing.additions = None;
            existing.deletions = None;
        }
    }
}

/// Layer the untracked and deleted files of the working tree onto a diff.
///
/// A file deleted in the working tree but still in the index shows as deleted rather than
/// unchanged, and untracked files are appended — neither is visible to a tree-to-tree diff.
pub fn apply_worktree_status(changes: &mut Vec<GitFileChange>, status: &GitStatusFiles) {
    for path in &status.deleted {
        match changes
            .iter_mut()
            .find(|change| &change.new_file_path == path)
        {
            Some(change) => change.kind = GitFileStatus::Deleted,
            None => changes.push(GitFileChange {
                old_file_path: path.clone(),
                new_file_path: path.clone(),
                kind: GitFileStatus::Deleted,
                additions: None,
                deletions: None,
            }),
        }
    }
    for path in &status.untracked {
        changes.push(GitFileChange {
            old_file_path: path.clone(),
            new_file_path: path.clone(),
            kind: GitFileStatus::Untracked,
            additions: None,
            deletions: None,
        });
    }
}

/// Run one tree diff and turn every change into the record the view renders — statuses only.
///
/// No blob is read here, which is what lets a many-file commit appear instantly. The line counts
/// that the view shows next to modified and renamed files arrive later, through [`line_counts`].
fn collect_changes(
    from_tree: &gix::Tree<'_>,
    to_tree: &gix::Tree<'_>,
) -> Result<Vec<GitFileChange>> {
    let mut changes = from_tree.changes().git_ctx("Could not diff the trees")?;
    changes.options(|options| {
        options.track_rewrites(Some(rewrites()));
    });

    let mut collected: Vec<GitFileChange> = Vec::new();
    let outcome = changes.for_each_to_obtain_tree(to_tree, |change| {
        if let Some(record) = classify(&change) {
            collected.push(record);
        }
        Ok::<_, gix::Error>(std::ops::ControlFlow::Continue(()))
    });
    outcome.map_err(|e| Error::git(format!("Could not diff the trees: {e}")))?;

    Ok(collected)
}

/// The `+N/-M` line counts of the given paths between two revisions, keyed by the path.
///
/// `from` is `None` to diff `to` against its first parent — the Commit Details view of a plain
/// commit — or a revision, for the Commit Comparison view and a stash's base. Binary files map to
/// an entry whose counts are `None`, exactly as `git diff --numstat` prints a dash for them.
///
/// The tree is walked again here (walking is cheap once its objects are warm; it is the blob
/// reads that cost), and only the requested paths are counted, so the caller can settle a
/// viewport's worth of rows in tens of milliseconds no matter how large the commit is.
pub fn line_counts(
    repo: &Repo,
    from: Option<&str>,
    to: &str,
    paths: &[String],
) -> Result<BTreeMap<String, GitLineCounts>> {
    // The blobs these counts read are the replaced objects' originals under `git replace`, which
    // would disagree with the file list the CLI backend serves for the same commit (see
    // `Repo::uses_replace_refs`).
    repo.reject_replace_refs()?;
    if paths.is_empty() {
        return Ok(BTreeMap::new());
    }

    let git = repo.borrow();
    let to_commit = crate::repository::resolve_commit_object_in(&git, to)?;
    let to_tree = to_commit.tree().git_ctx("Could not read the commit tree")?;

    let from_tree = match from {
        Some(rev) => crate::repository::resolve_commit_object_in(&git, rev)?
            .tree()
            .git_ctx("Could not read the parent tree")?,
        // `None` is the commit's first parent — or the empty tree for a root commit, so that a
        // repository's initial commit reports its files as added rather than as unaccounted for.
        None => match crate::repository::Shallow::of(&git)
            .parents(&to_commit)
            .first()
            .copied()
        {
            Some(parent) => git
                .find_commit(parent)
                .git_ctx("Could not read the parent commit")?
                .tree()
                .git_ctx("Could not read the parent tree")?,
            None => git.empty_tree(),
        },
    };

    // The counting settings the platform pipeline honored, read once per call instead of being
    // re-derived per file: the algorithm git diffs with, and the size above which a blob counts
    // as binary without being read (`core.bigFileThreshold`, 512 MiB by default).
    let config = git.config_snapshot();
    let algorithm = match config
        .string_by("diff", None, "algorithm")
        .as_deref()
        .and_then(|v| v.to_str().ok())
    {
        Some("minimal") => gix::diff::blob::Algorithm::MyersMinimal,
        // `patience` is unimplemented in gix, whose lenient configuration maps it to histogram.
        Some("histogram") | Some("patience") => gix::diff::blob::Algorithm::Histogram,
        _ => gix::diff::blob::Algorithm::Myers,
    };
    let large_file_threshold = match config.integer_by("core", None, "bigfilethreshold") {
        Ok(Some(0)) => 0u64, // explicitly disabled: size alone never makes a blob binary
        Ok(Some(n)) if n > 0 => n as u64,
        _ => 512 * 1024 * 1024,
    };

    // Tree OIDs are content-addressed and immutable: caching the full `(from_tree.id, to_tree.id)`
    // path → blob-pair map once eliminates re-walking a 5,000-file commit tree on every 200-path
    // background chunk.
    let diff_map = match repo.cached_tree_diff(from_tree.id, to_tree.id) {
        Some(cached) => cached,
        None => {
            let mut changes = from_tree.changes().git_ctx("Could not diff the trees")?;
            changes.options(|options| {
                options.track_rewrites(Some(rewrites()));
            });
            let mut map: HashMap<String, CachedDiffPair> = HashMap::new();
            let outcome = changes.for_each_to_obtain_tree(&to_tree, |change| {
                // `classify` holds the definition of a path the view lists as a file — in
                // particular it drops directory-level tree rewrites, which must never settle a
                // folder path here even if one is asked for.
                if classify(&change).is_none() {
                    return Ok::<_, gix::Error>(std::ops::ControlFlow::Continue(()));
                }
                let counts = gitlink_line_counts(&change);
                let (old_id, new_id) = match (&counts, &change) {
                    (Some(_), _) => (None, None),
                    (_, gix::object::tree::diff::Change::Addition { .. }) => {
                        (None, Some(change.id().detach()))
                    }
                    (_, gix::object::tree::diff::Change::Deletion { .. }) => {
                        (Some(change.id().detach()), None)
                    }
                    (
                        _,
                        gix::object::tree::diff::Change::Modification {
                            previous_id, id, ..
                        },
                    ) => (Some(previous_id.detach()), Some(id.detach())),
                    (_, gix::object::tree::diff::Change::Rewrite { source_id, id, .. }) => {
                        (Some(source_id.detach()), Some(id.detach()))
                    }
                };
                map.insert(
                    change.location().to_string(),
                    CachedDiffPair {
                        old_id,
                        new_id,
                        settled: counts,
                    },
                );
                Ok::<_, gix::Error>(std::ops::ControlFlow::Continue(()))
            });
            outcome.map_err(|e| Error::git(format!("Could not diff the trees: {e}")))?;
            let arc = Arc::new(map);
            repo.store_tree_diff(from_tree.id, to_tree.id, Arc::clone(&arc));
            arc
        }
    };

    let mut pairs: Vec<PendingCount> = Vec::with_capacity(paths.len());
    for path in paths {
        if let Some(entry) = diff_map.get(path.as_str()) {
            pairs.push(PendingCount {
                path: path.clone(),
                old_id: entry.old_id,
                new_id: entry.new_id,
                settled: entry.settled,
            });
        }
    }

    Ok(count_pairs(
        repo,
        &git,
        pairs,
        algorithm,
        large_file_threshold,
    ))
}

/// One requested path whose counts are not settled yet: a submodule's are (they need no blob
/// reads), a blob's are computed from its two object ids.
struct PendingCount {
    path: String,
    old_id: Option<gix::ObjectId>,
    new_id: Option<gix::ObjectId>,
    settled: Option<GitLineCounts>,
}

/// The number of threads the counting reads may spread over, bounded so a huge batch does not
/// queue hundreds of file opens against the file system.
const COUNT_READ_THREADS: usize = 8;

/// Below this batch size, spawning OS threads costs more than counting directly on the warm
/// borrowed handle.
const INLINE_COUNT_THRESHOLD: usize = 48;

/// Read and count every pending pair, counting small batches inline on the warm handle and
/// spreading larger batches over worker threads.
///
/// A blob that cannot be read reports `None` counts, exactly as the platform path did.
fn count_pairs(
    repo: &Repo,
    git: &gix::Repository,
    pairs: Vec<PendingCount>,
    algorithm: gix::diff::blob::Algorithm,
    large_file_threshold: u64,
) -> BTreeMap<String, GitLineCounts> {
    let mut counted: BTreeMap<String, GitLineCounts> = BTreeMap::new();
    if pairs.is_empty() {
        return counted;
    }
    if pairs.len() < INLINE_COUNT_THRESHOLD {
        for pending in pairs {
            let counts = pending.settled.unwrap_or_else(|| {
                blob_counts_by_id(
                    git,
                    pending.old_id,
                    pending.new_id,
                    algorithm,
                    large_file_threshold,
                )
            });
            counted.insert(pending.path, counts);
        }
        return counted;
    }
    let threads = COUNT_READ_THREADS.min(pairs.len().div_ceil(24).max(2));
    let chunk_size = pairs.len().div_ceil(threads);
    std::thread::scope(|scope| {
        let mut results: Vec<std::thread::ScopedJoinHandle<Vec<(String, GitLineCounts)>>> =
            Vec::new();
        for chunk in pairs.chunks(chunk_size.max(1)) {
            results.push(scope.spawn(|| {
                let git = repo.borrow_uncached();
                chunk
                    .iter()
                    .map(|pending| {
                        let counts = pending.settled.unwrap_or_else(|| {
                            blob_counts_by_id(
                                &git,
                                pending.old_id,
                                pending.new_id,
                                algorithm,
                                large_file_threshold,
                            )
                        });
                        (pending.path.clone(), counts)
                    })
                    .collect()
            }));
        }
        for handle in results {
            if let Ok(chunk_counts) = handle.join() {
                for (path, counts) in chunk_counts {
                    counted.insert(path, counts);
                }
            }
        }
    });
    counted
}

/// The rename tracking every tree diff uses: git's `--find-renames` at its default similarity.
///
/// `track_empty` pairs an emptied file's deletion with an empty file's addition, which git's exact
/// rename detection does (`git mv empty new` shows `R100`) while gix skips empty blobs by default.
pub(crate) fn rewrites() -> gix::diff::Rewrites {
    gix::diff::Rewrites {
        copies: None,
        percentage: Some(RENAME_SIMILARITY),
        track_empty: true,
        ..Default::default()
    }
}

/// The `+N/-M` of a submodule (gitlink) change, which git's numstat reports from the one
/// `Subproject commit <hash>` line it diffs in place of the content; `None` for any other entry.
fn gitlink_line_counts(
    change: &gix::object::tree::diff::Change<'_, '_, '_>,
) -> Option<GitLineCounts> {
    use gix::object::tree::diff::Change;
    if let Change::Rewrite {
        entry_mode,
        source_entry_mode,
        source_id,
        id,
        ..
    } = change
    {
        if source_entry_mode.is_commit() && entry_mode.is_commit() && source_id == id {
            return Some(GitLineCounts {
                additions: Some(0),
                deletions: Some(0),
            });
        }
    }
    let (before, after) = match change {
        Change::Addition { entry_mode, .. } => (false, entry_mode.is_commit()),
        Change::Deletion { entry_mode, .. } => (entry_mode.is_commit(), false),
        Change::Modification {
            entry_mode,
            previous_entry_mode,
            ..
        } => (previous_entry_mode.is_commit(), entry_mode.is_commit()),
        Change::Rewrite {
            entry_mode,
            source_entry_mode,
            ..
        } => (source_entry_mode.is_commit(), entry_mode.is_commit()),
    };
    (before || after).then(|| GitLineCounts {
        additions: Some(u32::from(after)),
        deletions: Some(u32::from(before)),
    })
}

/// The bytes git still looks at when deciding whether content is binary (`buffer_is_binary`).
const BINARY_FIRSTLOOK_BYTES: usize = 8000;

/// The `+N/-M` of one blob pair, or `None` counts for a binary one (as numstat's `-`).
///
/// The two blobs are read directly and their lines compared *with* their terminators, as git
/// compares them: a last line that gains or loses its newline is a changed line (`-b` / `+b`
/// with "\ No newline at end of file"). gix's own `line_counts` interns the lines with the
/// terminators stripped, which counts that 0/0.
///
/// This bypasses the diff resource-cache platform on purpose: its per-file pipeline put a
/// viewport's worth of counts about a second away and every 200-path background batch near two
/// seconds, while reading the two blobs and running the algorithm over them takes microseconds
/// per file (measured in `tests/line_counts_perf.rs`). The binary decision mirrors what the
/// pipeline did for tree-side blobs: a blob at or above `core.bigFileThreshold`, or holding a
/// NUL within the first 8000 bytes of either side, reports `None` counts. Not honored here: a
/// `diff` driver's per-path `is_binary` attribute and `diff.<driver>.algorithm`, which both need
/// the per-file attribute stack this path exists to avoid — the global `diff.algorithm` is.
fn blob_counts_by_id(
    git: &gix::Repository,
    old_id: Option<gix::ObjectId>,
    new_id: Option<gix::ObjectId>,
    algorithm: gix::diff::blob::Algorithm,
    large_file_threshold: u64,
) -> GitLineCounts {
    let unknown = GitLineCounts {
        additions: None,
        deletions: None,
    };
    // Distinguish "absent side" (`Ok(None)`) from "unreadable or oversized blob" (`Err(())`).
    let read = |id: Option<gix::ObjectId>| -> std::result::Result<Option<Vec<u8>>, ()> {
        let Some(id) = id else {
            return Ok(None);
        };
        let size = git.find_header(id).map_err(|_| ())?.size();
        if large_file_threshold > 0 && size >= large_file_threshold {
            return Err(());
        }
        let object = git.find_object(id).map_err(|_| ())?;
        Ok(Some(object.detach().data))
    };
    let (Ok(old), Ok(new)) = (read(old_id), read(new_id)) else {
        return unknown;
    };

    let binary = |data: Option<&[u8]>| match data {
        Some(data) => data[..data.len().min(BINARY_FIRSTLOOK_BYTES)].contains(&0),
        None => false,
    };
    if binary(old.as_deref()) || binary(new.as_deref()) {
        return unknown;
    }
    let input = gix::diff::blob::InternedInput::new(
        old.as_deref().unwrap_or(&[]),
        new.as_deref().unwrap_or(&[]),
    );
    let diff = gix::diff::blob::Diff::compute(algorithm, &input);
    GitLineCounts {
        additions: Some(diff.count_additions()),
        deletions: Some(diff.count_removals()),
    }
}

/// Turn one tree change into a file change record, or `None` for changes the view does not list.
fn classify(change: &gix::object::tree::diff::Change<'_, '_, '_>) -> Option<GitFileChange> {
    use gix::object::tree::diff::Change;

    let record = match change {
        Change::Addition {
            location,
            entry_mode,
            ..
        } => {
            // A directory becoming present is not a file change; only its entries are.
            if entry_mode.is_tree() {
                return None;
            }
            let path = location.to_string();
            GitFileChange {
                old_file_path: path.clone(),
                new_file_path: path,
                kind: GitFileStatus::Added,
                additions: None,
                deletions: None,
            }
        }
        Change::Deletion {
            location,
            entry_mode,
            ..
        } => {
            if entry_mode.is_tree() {
                return None;
            }
            let path = location.to_string();
            GitFileChange {
                old_file_path: path.clone(),
                new_file_path: path,
                kind: GitFileStatus::Deleted,
                additions: None,
                deletions: None,
            }
        }
        Change::Modification {
            location,
            entry_mode,
            previous_entry_mode,
            ..
        } => {
            if entry_mode.is_tree() {
                return None;
            }
            // A type change (regular file ↔ symlink ↔ gitlink) is what git spells `T`; it is not
            // one of the statuses the view lists (`--diff-filter=AMDR` drops it on the CLI side),
            // so it is dropped here as well to keep the two backends in agreement.
            if entry_mode.is_link() != previous_entry_mode.is_link()
                || entry_mode.is_commit() != previous_entry_mode.is_commit()
            {
                return None;
            }
            let path = location.to_string();
            GitFileChange {
                old_file_path: path.clone(),
                new_file_path: path,
                kind: GitFileStatus::Modified,
                additions: None,
                deletions: None,
            }
        }
        Change::Rewrite {
            source_location,
            location,
            entry_mode,
            source_entry_mode,
            copy,
            ..
        } => {
            // A directory becoming renamed is not a file change; only its entries are. The rewrite
            // tracker pairs a deleted tree with a similar added one as a rewrite of the directory
            // itself, and a directory path in the list would collide with the entries under it
            // when the view builds its file tree.
            if entry_mode.is_tree() || source_entry_mode.is_tree() {
                return None;
            }
            // A copy is reported by git as an addition unless `-C` was asked for, and the view
            // has no separate presentation for one.
            GitFileChange {
                old_file_path: source_location.to_string(),
                new_file_path: location.to_string(),
                kind: if *copy {
                    GitFileStatus::Added
                } else {
                    GitFileStatus::Renamed
                },
                additions: None,
                deletions: None,
            }
        }
    };
    Some(record)
}
