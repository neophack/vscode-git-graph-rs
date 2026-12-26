//! Tree diffing: the file lists behind the Commit Details and Commit Comparison views.
//!
//! The original extension ran two `git diff` processes per commit — one for `--name-status` and
//! one for `--numstat` — and merged their output by path. Here the file *statuses* come from a
//! single tree walk, which is cheap; the per-file line counts are the expensive part (each one
//! reads and inflates two blobs) and are therefore answered separately, for a subset of paths,
//! by [`line_counts`] — so a commit touching ten thousand files renders its file list immediately
//! and fills the `+N/-M` counts in as they are computed.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex};

use bstr::ByteSlice;

use crate::error::{Error, Result, ResultExt};
use crate::repository::{CachedDiffPair, CachedTreeDiff, Repo};
use crate::types::{GitFileChange, GitFileStatus, GitLineCounts, GitStatusFiles, UNCOMMITTED};

/// The similarity below which two files are no longer considered a rename. Matches git's default
/// (`-M50%`), so the rename detection the view shows agrees with the command line.
const RENAME_SIMILARITY: f32 = 0.5;

/// Upper bound on a single blob's inflated size during `line_counts`. Blobs at or above this size
/// are reported as binary/uncounted from their header without inflating them, keeping memory and
/// CPU bounded even when `core.bigFileThreshold` is 512 MiB or 0 (unlimited).
const MAX_LINE_COUNT_BLOB_BYTES: u64 = 16 * 1024 * 1024;

/// Upper bound on an unmatched blob's size for fuzzy rename similarity scoring. Exact-OID renames
/// (`git mv huge.bin moved.bin`) never read blob contents and still match at any size.
const MAX_RENAME_BLOB_BYTES: u64 = 16 * 1024 * 1024;

/// Blobs larger than this inside parallel `line_counts` serialize through a gate so 8 worker
/// threads never hold `8 × 2 × 16 MiB` of inflated blobs and Myers tables simultaneously.
const LARGE_BLOB_SERIALIZE_THRESHOLD: u64 = 2 * 1024 * 1024;

/// Drop a reusable per-worker scratch buffer after it grows past this capacity so one multi-MiB
/// file never stays pinned across thousands of subsequent small files.
const SCRATCH_SHRINK_THRESHOLD: usize = 256 * 1024;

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
    diff_commits_in(repo, &git, Some(from_id), to_id)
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
    diff_commits_in(repo, &git, parent, commit.id)
}

/// Diff the trees of two commits, `from` being `None` for the empty tree.
pub fn diff_commits(
    repo: &Repo,
    from: Option<gix::ObjectId>,
    to: gix::ObjectId,
) -> Result<Vec<GitFileChange>> {
    let git = repo.borrow();
    diff_commits_in(repo, &git, from, to)
}

/// Diff the trees of two commits against an already-borrowed repository handle, populating
/// `repo`'s bounded `(from_tree_id, to_tree_id)` diff cache so subsequent `line_counts` batches
/// never have to re-walk the trees.
pub(crate) fn diff_commits_in(
    repo: &Repo,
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

    let (changes, _diff_map) = collect_tree_diff(repo, git, &from_tree, &to_tree)?;
    Ok(changes)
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

struct PendingEntry {
    mode: gix::object::tree::EntryMode,
    oid: gix::ObjectId,
    path: bstr::BString,
    relation: Option<gix::diff::tree::visit::Relation>,
}

fn push_addition(
    changes: &mut Vec<GitFileChange>,
    diff_map: &mut HashMap<String, CachedDiffPair>,
    mode: gix::object::tree::EntryMode,
    oid: gix::ObjectId,
    path: String,
) {
    let settled = mode.is_commit().then_some(GitLineCounts {
        additions: Some(1),
        deletions: Some(0),
    });
    diff_map.insert(
        path.clone(),
        CachedDiffPair {
            old_id: None,
            new_id: if settled.is_some() { None } else { Some(oid) },
            settled,
        },
    );
    changes.push(GitFileChange {
        old_file_path: path.clone(),
        new_file_path: path,
        kind: GitFileStatus::Added,
        additions: None,
        deletions: None,
    });
}

fn push_deletion(
    changes: &mut Vec<GitFileChange>,
    diff_map: &mut HashMap<String, CachedDiffPair>,
    mode: gix::object::tree::EntryMode,
    oid: gix::ObjectId,
    path: String,
) {
    let settled = mode.is_commit().then_some(GitLineCounts {
        additions: Some(0),
        deletions: Some(1),
    });
    diff_map.insert(
        path.clone(),
        CachedDiffPair {
            old_id: if settled.is_some() { None } else { Some(oid) },
            new_id: None,
            settled,
        },
    );
    changes.push(GitFileChange {
        old_file_path: path.clone(),
        new_file_path: path,
        kind: GitFileStatus::Deleted,
        additions: None,
        deletions: None,
    });
}

/// Run one tree diff and return both the file-status list and the immutable path → blob-pair map
/// cached in `repo` for progressive [`line_counts`] batches.
///
/// Uses a pure tree walk first (no `.git/index` load and no `diff_resource_cache` setup when there
/// are no both-sided rename candidates), preserves exact-OID renames for files of any size, and
/// caps fuzzy similarity scoring to blobs `<= MAX_RENAME_BLOB_BYTES` so replacing multi-hundred-MiB
/// binaries never inflates them into memory.
fn collect_tree_diff(
    repo: &Repo,
    git: &gix::Repository,
    from_tree: &gix::Tree<'_>,
    to_tree: &gix::Tree<'_>,
) -> Result<(Vec<GitFileChange>, CachedTreeDiff)> {
    if from_tree.id == to_tree.id {
        let empty = Arc::new(HashMap::new());
        repo.store_tree_diff(from_tree.id, to_tree.id, Arc::clone(&empty));
        return Ok((Vec::new(), empty));
    }

    let mut recorder = gix::diff::tree::Recorder::default()
        .track_location(Some(gix::diff::tree::recorder::Location::Path));
    let mut state = gix::diff::tree::State::default();
    gix::diff::tree(
        gix::objs::TreeRefIter::from_bytes(&from_tree.data, from_tree.id.kind()),
        gix::objs::TreeRefIter::from_bytes(&to_tree.data, to_tree.id.kind()),
        &mut state,
        &git.objects,
        &mut recorder,
    )
    .map_err(|e| Error::git(format!("Could not diff the trees: {e}")))?;

    let mut changes: Vec<GitFileChange> = Vec::with_capacity(recorder.records.len());
    let mut diff_map: HashMap<String, CachedDiffPair> =
        HashMap::with_capacity(recorder.records.len());
    let mut additions: Vec<PendingEntry> = Vec::new();
    let mut deletions: Vec<PendingEntry> = Vec::new();

    for record in recorder.records {
        match record {
            gix::diff::tree::recorder::Change::Addition {
                entry_mode,
                oid,
                path,
                relation,
            } => {
                if !entry_mode.is_tree() {
                    additions.push(PendingEntry {
                        mode: entry_mode,
                        oid,
                        path,
                        relation,
                    });
                }
            }
            gix::diff::tree::recorder::Change::Deletion {
                entry_mode,
                oid,
                path,
                relation,
            } => {
                if !entry_mode.is_tree() {
                    deletions.push(PendingEntry {
                        mode: entry_mode,
                        oid,
                        path,
                        relation,
                    });
                }
            }
            gix::diff::tree::recorder::Change::Modification {
                previous_entry_mode,
                previous_oid,
                entry_mode,
                oid,
                path,
            } => {
                if entry_mode.is_tree() {
                    continue;
                }
                // A type change (regular file ↔ symlink ↔ gitlink) is what git spells `T`; it is
                // not one of the statuses the view lists (`--diff-filter=AMDR` drops it on the CLI
                // side), so it is dropped here as well to keep the two backends in agreement.
                if entry_mode.is_link() != previous_entry_mode.is_link()
                    || entry_mode.is_commit() != previous_entry_mode.is_commit()
                {
                    continue;
                }
                let path = path.to_str_lossy().into_owned();
                let before = previous_entry_mode.is_commit();
                let after = entry_mode.is_commit();
                let settled = (before || after).then(|| GitLineCounts {
                    additions: Some(u32::from(after)),
                    deletions: Some(u32::from(before)),
                });
                diff_map.insert(
                    path.clone(),
                    CachedDiffPair {
                        old_id: if settled.is_some() {
                            None
                        } else {
                            Some(previous_oid)
                        },
                        new_id: if settled.is_some() { None } else { Some(oid) },
                        settled,
                    },
                );
                changes.push(GitFileChange {
                    old_file_path: path.clone(),
                    new_file_path: path,
                    kind: GitFileStatus::Modified,
                    additions: None,
                    deletions: None,
                });
            }
        }
    }

    if additions.is_empty() || deletions.is_empty() {
        for entry in deletions {
            push_deletion(
                &mut changes,
                &mut diff_map,
                entry.mode,
                entry.oid,
                entry.path.to_str_lossy().into_owned(),
            );
        }
        for entry in additions {
            push_addition(
                &mut changes,
                &mut diff_map,
                entry.mode,
                entry.oid,
                entry.path.to_str_lossy().into_owned(),
            );
        }
    } else {
        let added_oids: HashSet<gix::ObjectId> = additions.iter().map(|e| e.oid).collect();
        let deleted_oids: HashSet<gix::ObjectId> = deletions.iter().map(|e| e.oid).collect();

        let mut tracker: gix::diff::rewrites::Tracker<gix::diff::tree::visit::Change> =
            gix::diff::rewrites::Tracker::new(rewrites());
        let mut tracked_deletions = 0usize;
        let mut tracked_additions = 0usize;
        let mut skipped_large: Vec<(bool, PendingEntry)> = Vec::new();

        let fits_rename_budget = |entry: &PendingEntry, has_exact_match: bool| -> bool {
            if has_exact_match || !entry.mode.is_blob() {
                return true;
            }
            git.find_header(entry.oid)
                .map(|header| header.size() <= MAX_RENAME_BLOB_BYTES)
                .unwrap_or(false)
        };

        for entry in deletions {
            if fits_rename_budget(&entry, added_oids.contains(&entry.oid)) {
                let change = gix::diff::tree::visit::Change::Deletion {
                    entry_mode: entry.mode,
                    oid: entry.oid,
                    relation: entry.relation,
                };
                if tracker
                    .try_push_change(change, entry.path.as_bstr())
                    .is_none()
                {
                    tracked_deletions += 1;
                }
            } else {
                skipped_large.push((false, entry));
            }
        }
        for entry in additions {
            if fits_rename_budget(&entry, deleted_oids.contains(&entry.oid)) {
                let change = gix::diff::tree::visit::Change::Addition {
                    entry_mode: entry.mode,
                    oid: entry.oid,
                    relation: entry.relation,
                };
                if tracker
                    .try_push_change(change, entry.path.as_bstr())
                    .is_none()
                {
                    tracked_additions += 1;
                }
            } else {
                skipped_large.push((true, entry));
            }
        }

        if tracked_deletions > 0 || tracked_additions > 0 {
            let blob_git = repo.borrow_for_blobs();
            let mut diff_cache = blob_git
                .diff_resource_cache_for_tree_diff()
                .git_ctx("Could not prepare the diff")?;
            tracker
                .emit(
                    |dest, source| {
                        let dst_path = dest.location.to_str_lossy().into_owned();
                        match source {
                            Some(source) => {
                                let src_path = source.location.to_str_lossy().into_owned();
                                let src_mode = source.entry_mode;
                                let src_id = source.change.oid_and_entry_mode().0.to_owned();
                                let (dst_id, dst_mode) = dest.change.oid_and_entry_mode();
                                let dst_id = dst_id.to_owned();
                                if dst_mode.is_tree() || src_mode.is_tree() {
                                    return std::ops::ControlFlow::Continue(());
                                }
                                let is_copy = matches!(
                                    source.kind,
                                    gix::diff::rewrites::tracker::visit::SourceKind::Copy
                                );
                                let settled = if src_mode.is_commit()
                                    && dst_mode.is_commit()
                                    && src_id == dst_id
                                {
                                    Some(GitLineCounts {
                                        additions: Some(0),
                                        deletions: Some(0),
                                    })
                                } else if src_mode.is_commit() || dst_mode.is_commit() {
                                    Some(GitLineCounts {
                                        additions: Some(u32::from(dst_mode.is_commit())),
                                        deletions: Some(u32::from(src_mode.is_commit())),
                                    })
                                } else {
                                    None
                                };
                                diff_map.insert(
                                    dst_path.clone(),
                                    CachedDiffPair {
                                        old_id: if settled.is_some() {
                                            None
                                        } else {
                                            Some(src_id)
                                        },
                                        new_id: if settled.is_some() {
                                            None
                                        } else {
                                            Some(dst_id)
                                        },
                                        settled,
                                    },
                                );
                                changes.push(GitFileChange {
                                    old_file_path: src_path,
                                    new_file_path: dst_path,
                                    kind: if is_copy {
                                        GitFileStatus::Added
                                    } else {
                                        GitFileStatus::Renamed
                                    },
                                    additions: None,
                                    deletions: None,
                                });
                            }
                            None => match dest.change {
                                gix::diff::tree::visit::Change::Addition {
                                    entry_mode,
                                    oid,
                                    ..
                                } => {
                                    if !entry_mode.is_tree() {
                                        push_addition(
                                            &mut changes,
                                            &mut diff_map,
                                            entry_mode,
                                            oid,
                                            dst_path,
                                        );
                                    }
                                }
                                gix::diff::tree::visit::Change::Deletion {
                                    entry_mode,
                                    oid,
                                    ..
                                } => {
                                    if !entry_mode.is_tree() {
                                        push_deletion(
                                            &mut changes,
                                            &mut diff_map,
                                            entry_mode,
                                            oid,
                                            dst_path,
                                        );
                                    }
                                }
                                gix::diff::tree::visit::Change::Modification { .. } => {}
                            },
                        }
                        std::ops::ControlFlow::Continue(())
                    },
                    &mut diff_cache,
                    &blob_git.objects,
                    |_| Ok::<_, std::convert::Infallible>(()),
                    Default::default(),
                )
                .map_err(|e| Error::git(format!("Could not diff the trees: {e}")))?;
        }

        skipped_large.sort_by(|a, b| a.1.path.cmp(&b.1.path));
        for (is_addition, entry) in skipped_large {
            let path = entry.path.to_str_lossy().into_owned();
            if is_addition {
                push_addition(&mut changes, &mut diff_map, entry.mode, entry.oid, path);
            } else {
                push_deletion(&mut changes, &mut diff_map, entry.mode, entry.oid, path);
            }
        }
    }

    let arc = Arc::new(diff_map);
    repo.store_tree_diff(from_tree.id, to_tree.id, Arc::clone(&arc));
    Ok((changes, arc))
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

    let (diff_map, algorithm, large_file_threshold) = {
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
        let config_threshold = match config.integer_by("core", None, "bigfilethreshold") {
            Ok(Some(n)) if n > 0 => n as u64,
            _ => MAX_LINE_COUNT_BLOB_BYTES,
        };
        let large_file_threshold = config_threshold.min(MAX_LINE_COUNT_BLOB_BYTES);

        // Tree OIDs are content-addressed and immutable: `diff_commits_in` pre-populates this map on
        // the initial commit-details walk so even the first viewport batch of a 30,000-file commit
        // hits the cache without re-walking the trees.
        let diff_map = match repo.cached_tree_diff(from_tree.id, to_tree.id) {
            Some(cached) => cached,
            None => collect_tree_diff(repo, &git, &from_tree, &to_tree)?.1,
        };
        (diff_map, algorithm, large_file_threshold)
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

    Ok(count_pairs(repo, pairs, algorithm, large_file_threshold))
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

/// Below this batch size, spawning OS threads costs more than counting directly on one handle.
const INLINE_COUNT_THRESHOLD: usize = 48;

/// Read and count every pending pair using uncached, freelist-free handles and two reusable
/// scratch buffers per thread so large blobs never pollute pooled caches or pile up concurrently.
///
/// A blob that cannot be read reports `None` counts, exactly as the platform path did.
fn count_pairs(
    repo: &Repo,
    pairs: Vec<PendingCount>,
    algorithm: gix::diff::blob::Algorithm,
    large_file_threshold: u64,
) -> BTreeMap<String, GitLineCounts> {
    let mut counted: BTreeMap<String, GitLineCounts> = BTreeMap::new();
    if pairs.is_empty() {
        return counted;
    }
    let large_blob_gate = Mutex::new(());
    if pairs.len() < INLINE_COUNT_THRESHOLD {
        let git = repo.borrow_for_blobs();
        let mut old_buf = Vec::new();
        let mut new_buf = Vec::new();
        for pending in pairs {
            let counts = pending.settled.unwrap_or_else(|| {
                blob_counts_by_id(
                    &git,
                    pending.old_id,
                    pending.new_id,
                    algorithm,
                    large_file_threshold,
                    &mut old_buf,
                    &mut new_buf,
                    &large_blob_gate,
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
                let git = repo.borrow_for_blobs();
                let mut old_buf = Vec::new();
                let mut new_buf = Vec::new();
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
                                &mut old_buf,
                                &mut new_buf,
                                &large_blob_gate,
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

/// The bytes git still looks at when deciding whether content is binary (`buffer_is_binary`).
const BINARY_FIRSTLOOK_BYTES: usize = 8000;

#[inline]
fn shrink_if_oversized(buf: &mut Vec<u8>) {
    if buf.capacity() > SCRATCH_SHRINK_THRESHOLD {
        *buf = Vec::new();
    } else {
        buf.clear();
    }
}

/// The `+N/-M` of one blob pair, or `None` counts for a binary or oversized one (as numstat's `-`).
#[allow(clippy::too_many_arguments)]
fn blob_counts_by_id(
    git: &gix::Repository,
    old_id: Option<gix::ObjectId>,
    new_id: Option<gix::ObjectId>,
    algorithm: gix::diff::blob::Algorithm,
    large_file_threshold: u64,
    old_buf: &mut Vec<u8>,
    new_buf: &mut Vec<u8>,
    large_blob_gate: &Mutex<()>,
) -> GitLineCounts {
    let unknown = GitLineCounts {
        additions: None,
        deletions: None,
    };

    // Check BOTH headers before inflating either side: avoids reading a multi-MiB old blob when
    // the new side is oversized (or vice versa).
    let header_size = |id: Option<gix::ObjectId>| -> std::result::Result<u64, ()> {
        let Some(id) = id else {
            return Ok(0);
        };
        let size = git.find_header(id).map_err(|_| ())?.size();
        if large_file_threshold > 0 && size >= large_file_threshold {
            return Err(());
        }
        Ok(size)
    };
    let (Ok(old_size), Ok(new_size)) = (header_size(old_id), header_size(new_id)) else {
        return unknown;
    };

    let _large_guard = if old_size.max(new_size) > LARGE_BLOB_SERIALIZE_THRESHOLD {
        large_blob_gate.lock().ok()
    } else {
        None
    };

    let is_binary = |data: &[u8]| data[..data.len().min(BINARY_FIRSTLOOK_BYTES)].contains(&0);

    let read_into = |id: Option<gix::ObjectId>, buf: &mut Vec<u8>| -> std::result::Result<(), ()> {
        buf.clear();
        let Some(id) = id else {
            return Ok(());
        };
        use gix::objs::Find;
        match git.objects.try_find(&id, buf) {
            Ok(Some(_)) => Ok(()),
            _ => Err(()),
        }
    };

    if read_into(old_id, old_buf).is_err() || is_binary(old_buf) {
        shrink_if_oversized(old_buf);
        return unknown;
    }
    if read_into(new_id, new_buf).is_err() || is_binary(new_buf) {
        shrink_if_oversized(old_buf);
        shrink_if_oversized(new_buf);
        return unknown;
    }

    let input = gix::diff::blob::InternedInput::new(old_buf.as_slice(), new_buf.as_slice());
    let diff = gix::diff::blob::Diff::compute(algorithm, &input);
    let result = GitLineCounts {
        additions: Some(diff.count_additions()),
        deletions: Some(diff.count_removals()),
    };
    shrink_if_oversized(old_buf);
    shrink_if_oversized(new_buf);
    result
}
