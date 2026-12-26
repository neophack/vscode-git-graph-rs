//! Single-file reads: the content of a file at one revision, and its unified diff.
//!
//! The Commit Details view lets the user open one file of a commit — either its full content at
//! that revision, or just the changes that commit made to it. The original extension spawned
//! `git show <hash>:<path>` and `git diff <parent> <hash> -- <path>` for each click; here both
//! answers come from the tree walk and blob-diff machinery the engine already uses.

use gix::diff::blob::unified_diff::{ConsumeHunk, ContextSize, DiffLineKind, HunkHeader};
use gix::diff::blob::{diff_with_slider_heuristics, Algorithm, InternedInput, UnifiedDiff};

use crate::diff;
use crate::error::{Error, Result, ResultExt};
use crate::repository::Repo;
use crate::types::CommitFile;

/// How far into a blob git looks before deciding it is binary: a NUL byte within the first 8000
/// bytes marks the blob binary, everything else is diffed as text.
const BINARY_SNIFF_LEN: usize = 8000;

/// The size a single blob or working-tree read refuses: the CLI backend's `git show` channel is
/// capped at the same 100 MiB (`MAX_BUFFER` in backend/cliBackend.ts), so one read of a
/// multi-gigabyte blob must not materialize whole in the extension host — and the two backends
/// answer such a file the same way, with an error rather than one surviving where the other dies.
const MAX_READ_BYTES: u64 = 100 * 1024 * 1024;

/// Maximum single-side blob size that `commit_file_diff` will inflate for a textual unified diff.
/// Larger files (such as 80 MiB+ binaries or generated dumps) are reported as binary directly from
/// their object headers without inflating a single byte, letting the comparison view switch to the
/// streaming hex viewer immediately.
const MAX_DIFF_BYTES: u64 = 32 * 1024 * 1024;

/// Refuse a blob above [`MAX_READ_BYTES`] BEFORE its data is read: the object header carries the
/// size, so the check costs one header decode instead of the blob itself.
fn check_blob_size(git: &gix::Repository, id: gix::ObjectId) -> Result<()> {
    let size = git
        .find_header(id)
        .git_ctx("Could not read the blob header")?
        .size();
    if size > MAX_READ_BYTES {
        return Err(Error::git(format!(
            "the blob is {} bytes, above the {} MiB limit of a single file read",
            size,
            MAX_READ_BYTES / (1024 * 1024)
        )));
    }
    Ok(())
}

/// The text/binary contract every file reader honors: a file that is binary (git's NUL-byte
/// sniff) or not valid UTF-8 comes back with `contents: None` — a lossy decode would show
/// mojibake where the committed side of the same bytes reports "binary".
fn text_or_binary(data: Vec<u8>) -> CommitFile {
    if is_binary(&data) {
        return CommitFile {
            contents: None,
            binary: true,
        };
    }
    match String::from_utf8(data) {
        Ok(contents) => CommitFile {
            contents: Some(contents),
            binary: false,
        },
        Err(_) => CommitFile {
            contents: None,
            binary: true,
        },
    }
}

/// The context lines shown around each hunk, matching `git diff`'s default of three.
const CONTEXT_LINES: u32 = 3;

/* ---------- File content at a revision ---------- */

/// Read one file of a commit's tree.
///
/// A file that is not valid UTF-8 cannot be handed to the webview as a string, so it is reported
/// as binary with `contents: None` — the view shows its "cannot display binary" presentation,
/// exactly as it does for the `git` backend's binary output.
pub fn commit_file(repo: &Repo, hash: &str, file_path: &str) -> Result<CommitFile> {
    // The file git shows for this request runs through the replacement objects the engine cannot
    // apply (see `Repo::uses_replace_refs`).
    repo.reject_replace_refs()?;
    let data = blob_at_commit(repo, hash, file_path)?
        .ok_or_else(|| Error::not_found(format!("'{file_path}' is not in commit {hash}")))?;
    Ok(text_or_binary(data))
}

/// Read the byte size of one file at a commit (or `None` when absent), without inflating the blob.
pub fn commit_file_size(repo: &Repo, hash: &str, file_path: &str) -> Result<Option<u64>> {
    repo.reject_replace_refs()?;
    let git = repo.borrow();
    let commit = crate::repository::resolve_commit_object_in(&git, hash)?;
    let tree = commit.tree().git_ctx("Could not read the commit tree")?;
    let Some((mode, id)) = file_entry_at(&tree, file_path)? else {
        return Ok(None);
    };
    if mode.is_commit() {
        return Ok(Some(format!("Subproject commit {id}\n").len() as u64));
    }
    let size = git
        .find_header(id)
        .git_ctx("Could not read the blob header")?
        .size();
    Ok(Some(size))
}

/// Read one file's raw bytes at a commit, whatever they are — unlike [`commit_file`], a binary
/// blob is not discarded. The byte-level comparison views (the hex viewer, the hex/image
/// comparison) need the original content precisely because it is not text.
///
/// `None` when the path does not exist in the commit's tree, which is how the missing side of
/// an added or deleted file reads: not an error, just nothing to show there.
pub fn commit_file_bytes(repo: &Repo, hash: &str, file_path: &str) -> Result<Option<Vec<u8>>> {
    // The same replacement-objects refusal as [`commit_file`], which reads the same file.
    repo.reject_replace_refs()?;
    blob_at_commit(repo, hash, file_path)
}

/// Read one file from the working tree on disk, under the same binary/UTF-8 contract as
/// [`commit_file`] and the same size cap (checked from the file's metadata AND bounded while
/// reading to avoid TOCTOU growth). Symlinks are read as their link target rather than followed.
pub fn working_tree_file(repo: &Repo, file_path: &str) -> Result<CommitFile> {
    if repo.is_bare() {
        return Err(Error::git(format!(
            "'{file_path}' cannot be read from a bare repository"
        )));
    }
    let path = working_tree_path(repo, file_path)?;
    let meta =
        std::fs::symlink_metadata(&path).map_err(|e| Error::git(format!("{file_path}: {e}")))?;
    if meta.file_type().is_symlink() {
        let target =
            std::fs::read_link(&path).map_err(|e| Error::git(format!("{file_path}: {e}")))?;
        #[cfg(unix)]
        let bytes = {
            use std::os::unix::ffi::OsStrExt;
            target.as_os_str().as_bytes().to_vec()
        };
        #[cfg(not(unix))]
        let bytes = target.to_string_lossy().into_owned().into_bytes();
        return Ok(text_or_binary(bytes));
    }
    if !meta.is_file() {
        return Err(Error::git(format!("'{file_path}' is not a regular file")));
    }
    let size = meta.len();
    if size > MAX_READ_BYTES {
        return Err(Error::git(format!(
            "'{file_path}' is {} bytes, above the {} MiB limit of a single file read",
            size,
            MAX_READ_BYTES / (1024 * 1024)
        )));
    }
    use std::io::Read;
    let file = std::fs::File::open(&path).map_err(|e| Error::git(format!("{file_path}: {e}")))?;
    let mut data = Vec::with_capacity((size as usize).min(1024 * 1024));
    file.take(MAX_READ_BYTES + 1)
        .read_to_end(&mut data)
        .map_err(|e| Error::git(format!("{file_path}: {e}")))?;
    if data.len() as u64 > MAX_READ_BYTES {
        return Err(Error::git(format!(
            "'{file_path}' grew above the {} MiB limit of a single file read",
            MAX_READ_BYTES / (1024 * 1024)
        )));
    }
    Ok(text_or_binary(data))
}

/// The on-disk path of a file path, kept inside the repository's working tree and outside `.git`.
///
/// The path names a file of a change the engine itself reported, but it still crosses the
/// engine boundary, so the read is constrained to the working tree: `Path::join` follows an
/// absolute argument out of the root wholesale (and a Windows drive-relative `C:file` replaces
/// the joined path entirely), `..` components climb out, `.git` holds repository internals, and
/// symlinked parent directories could redirect outside the working tree.
fn working_tree_path(repo: &Repo, file_path: &str) -> Result<std::path::PathBuf> {
    let root = repo.root();
    let rel = std::path::Path::new(file_path);
    let mut first_normal = true;
    for component in rel.components() {
        match component {
            std::path::Component::ParentDir
            | std::path::Component::RootDir
            | std::path::Component::Prefix(_) => {
                return Err(Error::git(format!(
                    "'{file_path}' escapes the working tree"
                )));
            }
            std::path::Component::Normal(name) => {
                if first_normal {
                    first_normal = false;
                    if name.eq_ignore_ascii_case(".git") {
                        return Err(Error::git(format!(
                            "'{file_path}' points inside repository metadata"
                        )));
                    }
                }
            }
            std::path::Component::CurDir => {}
        }
    }
    let joined = root.join(rel);
    if !joined.starts_with(root) {
        return Err(Error::git(format!(
            "'{file_path}' escapes the working tree"
        )));
    }
    // Check that the parent directory (or nearest existing ancestor) canonicalises inside the
    // canonical working tree root (and outside `.git`) so symlinked intermediate dirs cannot escape.
    let canon_root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let mut check = joined.parent();
    while let Some(dir) = check {
        if let Ok(canon_dir) = std::fs::canonicalize(dir) {
            if !canon_dir.starts_with(&canon_root) {
                return Err(Error::git(format!(
                    "'{file_path}' escapes the working tree via symlink"
                )));
            }
            if canon_dir
                .strip_prefix(&canon_root)
                .ok()
                .and_then(|rel| rel.components().next())
                .is_some_and(|c| {
                    matches!(
                        c,
                        std::path::Component::Normal(name) if name.eq_ignore_ascii_case(".git")
                    )
                })
            {
                return Err(Error::git(format!(
                    "'{file_path}' points inside repository metadata"
                )));
            }
            break;
        }
        check = dir.parent();
    }
    Ok(joined)
}

/* ---------- Single-file unified diff ---------- */

/* ---------- File content in the index ---------- */

/// Read one file's staged copy — what the index holds, between "Modified" and "Staged".
///
/// The same text/binary contract as [`commit_file`]: a blob that is binary or not valid UTF-8
/// comes back with `contents: None`.
pub fn index_file(repo: &Repo, file_path: &str) -> Result<CommitFile> {
    repo.reject_replace_refs()?;
    let git = repo.borrow_for_blobs();
    let index = git.index().git_ctx("Could not read the index")?;
    let entry = index
        .entry_by_path(file_path.as_bytes().into())
        .ok_or_else(|| Error::not_found(format!("'{file_path}' is not in the index")))?;

    // A staged submodule is a gitlink, not a blob: report it the way git diffs it, instead of
    // failing with "Could not read the blob" for a path that IS in the index.
    if entry.mode.is_submodule() {
        return Ok(CommitFile {
            contents: Some(format!("Subproject commit {}\n", entry.id)),
            binary: false,
        });
    }

    let data = {
        check_blob_size(&git, entry.id)?;
        git.find_blob(entry.id)
            .git_ctx("Could not read the blob")?
            .detach()
            .data
    };
    Ok(text_or_binary(data))
}

/// The byte size of one file's staged copy (or `None` when not in the index).
pub fn index_file_size(repo: &Repo, file_path: &str) -> Result<Option<u64>> {
    repo.reject_replace_refs()?;
    let git = repo.borrow_uncached();
    let index = git.index().git_ctx("Could not read the index")?;
    let Some(entry) = index.entry_by_path(file_path.as_bytes().into()) else {
        return Ok(None);
    };
    if entry.mode.is_submodule() {
        return Ok(Some(
            format!("Subproject commit {}\n", entry.id).len() as u64
        ));
    }
    let size = git
        .find_header(entry.id)
        .git_ctx("Could not read the blob header")?
        .size();
    Ok(Some(size))
}

/// The same as [`commit_file_bytes`], for the staged copy: `None` when the path is not in the
/// index.
pub fn index_file_bytes(repo: &Repo, file_path: &str) -> Result<Option<Vec<u8>>> {
    repo.reject_replace_refs()?;
    let git = repo.borrow_for_blobs();
    let index = git.index().git_ctx("Could not read the index")?;
    let Some(entry) = index.entry_by_path(file_path.as_bytes().into()) else {
        return Ok(None);
    };
    // A staged submodule is a gitlink, not a blob, and has no blob to read: the same one-line
    // summary `index_file` reports (and `git show :<path>` diffs) instead of a failed read.
    if entry.mode.is_submodule() {
        return Ok(Some(
            format!("Subproject commit {}\n", entry.id).into_bytes(),
        ));
    }
    check_blob_size(&git, entry.id)?;
    let data = git
        .find_blob(entry.id)
        .git_ctx("Could not read the blob")?
        .detach()
        .data;
    Ok(Some(data))
}

/// The unified diff of one file between a commit and its first parent.
///
/// Mirrors `git diff <parent> <commit> -- <file>`: a file the commit renamed is diffed across the
/// rename (both the old and the new path match), a root commit is compared against the empty
/// tree, and a file the commit did not touch yields empty output rather than an error.
pub fn commit_file_diff(repo: &Repo, hash: &str, file_path: &str) -> Result<String> {
    repo.reject_replace_refs()?;
    let git = repo.borrow();
    let (old_path_owned, new_path_owned, is_rename, old_entry, new_entry) = {
        let commit = crate::repository::resolve_commit_object_in(&git, hash)?;
        let new_tree = commit.tree().git_ctx("Could not read the commit tree")?;
        let parent_id = crate::repository::Shallow::of(&git)
            .parents(&commit)
            .first()
            .copied();
        let old_tree = match parent_id {
            Some(parent) => git
                .find_commit(parent)
                .git_ctx("Could not read the parent commit")?
                .tree()
                .git_ctx("Could not read the parent tree")?,
            // A root commit is diffed against the empty tree, which shows its files as added.
            None => git.empty_tree(),
        };

        // Fast path: look up `file_path` directly in both trees. When both entries exist with the
        // same object kind (neither side could be part of a rename across another path) — the common
        // modification case — we skip the full-commit tree diff + rename detection completely.
        // When both are identical (unchanged) or both absent, no diff exists either.
        let direct_old = file_entry_at(&old_tree, file_path)?;
        let direct_new = file_entry_at(&new_tree, file_path)?;
        match (direct_old, direct_new) {
            (None, None) => return Ok(String::new()),
            (Some(o), Some(n)) if o == n => return Ok(String::new()),
            (Some((om, oid)), Some((nm, nid)))
                if om.is_link() == nm.is_link() && om.is_commit() == nm.is_commit() =>
            {
                (
                    file_path.to_string(),
                    file_path.to_string(),
                    false,
                    Some((om, oid)),
                    Some((nm, nid)),
                )
            }
            // Root commit addition cannot be a rename because the parent tree is empty.
            (None, Some(n)) if parent_id.is_none() => (
                file_path.to_string(),
                file_path.to_string(),
                false,
                None,
                Some(n),
            ),
            _ => {
                // One side is missing (addition/deletion/possible rename) or type changed: consult the
                // rename-aware tree diff to resolve rename pairs and filter out type changes (`T`).
                let changes = diff::diff_commits_in(repo, &git, parent_id, commit.id)?;
                let change = changes
                    .iter()
                    .find(|change| change.new_file_path == file_path)
                    .or_else(|| {
                        changes
                            .iter()
                            .find(|change| change.old_file_path == file_path)
                    })
                    .cloned();
                let Some(change) = change else {
                    return Ok(String::new());
                };
                let oe = file_entry_at(&old_tree, change.old_file_path.as_str())?;
                let ne = file_entry_at(&new_tree, change.new_file_path.as_str())?;
                let renamed = change.kind == crate::types::GitFileStatus::Renamed;
                (change.old_file_path, change.new_file_path, renamed, oe, ne)
            }
        }
    };

    let old_path = old_path_owned.as_str();
    let new_path = new_path_owned.as_str();

    // The same header git prints, with `/dev/null` standing in for a side that does not exist,
    // which is how additions and deletions are rendered.
    let mut out = String::new();
    out.push_str(&format!("diff --git a/{old_path} b/{new_path}\n"));
    match (old_entry, new_entry) {
        (None, Some((mode, _))) => out.push_str(&format!("new file mode {}\n", octal(mode))),
        (Some((mode, _)), None) => out.push_str(&format!("deleted file mode {}\n", octal(mode))),
        (Some((old_mode, _)), Some((new_mode, _))) if old_mode != new_mode => {
            out.push_str(&format!(
                "old mode {}\nnew mode {}\n",
                octal(old_mode),
                octal(new_mode)
            ))
        }
        _ => {}
    }
    if is_rename {
        out.push_str(&format!("rename from {old_path}\nrename to {new_path}\n"));
    }

    // A pure rename or mode change has identical object ids and no content difference; git prints
    // no `---`/`+++` lines for it, and we avoid reading the blobs altogether.
    if let (Some((_, old_id)), Some((_, new_id))) = (old_entry, new_entry) {
        if old_id == new_id {
            return Ok(out);
        }
    }

    // A gitlink is never binary: diff its synthetic one-line summary directly without loading the
    // diff resource cache.
    if matches!(
        (old_entry, new_entry),
        (Some((mode, _)), _) | (_, Some((mode, _))) if mode.is_commit()
    ) {
        let old_data = entry_data(&git, old_entry)?;
        let new_data = entry_data(&git, new_entry)?;
        if old_data.is_some() && old_data == new_data {
            return Ok(out);
        }
        let old = old_data.as_deref().unwrap_or(&[]);
        let new = new_data.as_deref().unwrap_or(&[]);
        if old.is_empty() && new.is_empty() {
            return Ok(out);
        }
        out.push_str(&format!(
            "--- {}\n+++ {}\n",
            side_path('a', old_path, old_data.is_some()),
            side_path('b', new_path, new_data.is_some()),
        ));
        let input = InternedInput::new(old, new);
        let computed = diff_with_slider_heuristics(Algorithm::Myers, &input);
        UnifiedDiff::new(
            &computed,
            &input,
            HunkSink { out: &mut out },
            ContextSize::symmetrical(CONTEXT_LINES),
        )
        .consume()
        .git_ctx("Could not render the diff")?;
        return Ok(out);
    }

    // Check object headers before setting up the resource cache: anything above `MAX_DIFF_BYTES`
    // is reported as binary without inflating a single byte (e.g. multi-hundred-MiB binaries or
    // generated dumps switch straight to the streaming hex viewer).
    let is_oversized = |git: &gix::Repository,
                        entry: Option<(gix::object::tree::EntryMode, gix::ObjectId)>|
     -> Result<bool> {
        let Some((_, id)) = entry else {
            return Ok(false);
        };
        let size = git
            .find_header(id)
            .git_ctx("Could not read the blob header")?
            .size();
        Ok(size > MAX_DIFF_BYTES)
    };
    if is_oversized(&git, old_entry)? || is_oversized(&git, new_entry)? {
        out.push_str(&format!(
            "Binary files {} and {} differ\n",
            side_path('a', old_path, old_entry.is_some()),
            side_path('b', new_path, new_entry.is_some())
        ));
        return Ok(out);
    }

    // Done with commit/tree lookups: drop the pooled handle before inflating blob payloads on an
    // uncached, freelist-free handle, and reuse the bytes `prepare_diff()` already loaded so each
    // blob is inflated once rather than twice.
    drop(git);
    let blob_git = repo.borrow_for_blobs();
    let mut cache = blob_git
        .diff_resource_cache_for_tree_diff()
        .git_ctx("Could not prepare the diff")?;
    cache.options.skip_internal_diff_if_external_is_configured = false;
    let threshold = cache.filter.options.large_file_threshold_bytes;
    if threshold == 0 || threshold > MAX_DIFF_BYTES {
        cache.filter.options.large_file_threshold_bytes = MAX_DIFF_BYTES;
    }

    let kind = |entry: Option<(gix::object::tree::EntryMode, gix::ObjectId)>| {
        entry
            .or(old_entry)
            .or(new_entry)
            .and_then(|(mode, _)| mode.kind().into())
            .unwrap_or(gix::object::tree::EntryKind::Blob)
    };
    cache
        .set_resource(
            old_entry.map(|(_, id)| id),
            kind(old_entry),
            old_path.into(),
            gix::diff::blob::ResourceKind::OldOrSource,
            &blob_git.objects,
        )
        .git_ctx("Could not read the old side of the diff")?;
    cache
        .set_resource(
            new_entry.map(|(_, id)| id),
            kind(new_entry),
            new_path.into(),
            gix::diff::blob::ResourceKind::NewOrDestination,
            &blob_git.objects,
        )
        .git_ctx("Could not read the new side of the diff")?;

    let prepared = cache.prepare_diff().git_ctx("Could not prepare the diff")?;
    use gix::diff::blob::platform::prepare_diff::Operation;
    let (algorithm, old, new) = match prepared.operation {
        Operation::SourceOrDestinationIsBinary => {
            out.push_str(&format!(
                "Binary files {} and {} differ\n",
                side_path('a', old_path, old_entry.is_some()),
                side_path('b', new_path, new_entry.is_some())
            ));
            return Ok(out);
        }
        Operation::NeitherExists => return Ok(out),
        Operation::InternalDiff { algorithm, change } => {
            let (old, new) = change.patch_data();
            (algorithm, old, new)
        }
        Operation::ExternalCommand { change, .. } => {
            let (old, new) = change.patch_data();
            (Algorithm::Myers, old, new)
        }
    };

    if old_entry.is_some() && new_entry.is_some() && old == new {
        return Ok(out);
    }
    // Git omits `---`/`+++` for an added or deleted empty file.
    if old.is_empty() && new.is_empty() {
        return Ok(out);
    }
    out.push_str(&format!(
        "--- {}\n+++ {}\n",
        side_path('a', old_path, old_entry.is_some()),
        side_path('b', new_path, new_entry.is_some()),
    ));

    let input = InternedInput::new(old, new);
    let computed = diff_with_slider_heuristics(algorithm, &input);
    UnifiedDiff::new(
        &computed,
        &input,
        HunkSink { out: &mut out },
        ContextSize::symmetrical(CONTEXT_LINES),
    )
    .consume()
    .git_ctx("Could not render the diff")?;

    Ok(out)
}

/// Look a path up in a commit's tree and return its blob data, or `None` when the tree has no
/// such file.
///
/// Commit/tree resolution uses the warm pooled handle, then drops it before inflating the blob on
/// a transient freelist-free handle so large blobs never pollute pooled caches or buffers.
/// A path that resolves to a subtree (a directory) is not a file and reads as absent, which is
/// also how `git show <rev>:<dir>` fails.
fn blob_at_commit(repo: &Repo, hash: &str, path: &str) -> Result<Option<Vec<u8>>> {
    let entry = {
        let git = repo.borrow();
        let commit = crate::repository::resolve_commit_object_in(&git, hash)?;
        let tree = commit.tree().git_ctx("Could not read the commit tree")?;
        file_entry_at(&tree, path)?
    };
    match entry {
        // A symlink (mode 120000) is a blob too — its content is the path it points at, which is
        // exactly what `git show <rev>:<link>` prints. Testing `is_blob` alone answered "not in
        // commit" for one.
        Some((mode, id)) if mode.is_blob_or_symlink() => {
            let blob_git = repo.borrow_for_blobs();
            check_blob_size(&blob_git, id)?;
            let data = blob_git
                .find_blob(id)
                .git_ctx("Could not read the blob")?
                .detach()
                .data;
            Ok(Some(data))
        }
        // A submodule (gitlink) has no blob to read: git diffs it as one line naming the
        // pointed-at commit, so a content read answers with that same line instead of
        // reporting the path as missing (the same line the diff paths render — see entry_data).
        Some((mode, id)) if mode.is_commit() => {
            Ok(Some(format!("Subproject commit {id}\n").into_bytes()))
        }
        _ => Ok(None),
    }
}

/// A path's non-directory entry in a tree — a blob, a symlink or a gitlink — as its mode and id.
fn file_entry_at(
    tree: &gix::Tree<'_>,
    path: &str,
) -> Result<Option<(gix::object::tree::EntryMode, gix::ObjectId)>> {
    let entry = tree
        .lookup_entry(path.split('/'))
        .git_ctx("Could not look up the path in the tree")?;
    Ok(entry
        .filter(|entry| !entry.mode().is_tree())
        .map(|entry| (entry.mode(), entry.id().detach())))
}

/// What one side of a diff contains: the blob, or for a gitlink the line git diffs in its place.
fn entry_data(
    git: &gix::Repository,
    entry: Option<(gix::object::tree::EntryMode, gix::ObjectId)>,
) -> Result<Option<Vec<u8>>> {
    match entry {
        None => Ok(None),
        Some((mode, id)) if mode.is_commit() => {
            Ok(Some(format!("Subproject commit {id}\n").into_bytes()))
        }
        Some((_, id)) => {
            check_blob_size(git, id)?;
            Ok(Some(
                git.find_blob(id)
                    .git_ctx("Could not read the blob")?
                    .detach()
                    .data,
            ))
        }
    }
}

/// A tree entry mode the way git's diff headers print it (`100644`, `100755`, `120000`, …).
fn octal(mode: gix::object::tree::EntryMode) -> String {
    format!("{:06o}", mode.value())
}

/// The label a side of the diff carries: the path prefixed with the side's letter, or
/// `/dev/null` when that side does not exist (an addition or a deletion).
fn side_path(side: char, path: &str, present: bool) -> String {
    if present {
        format!("{side}/{path}")
    } else {
        "/dev/null".to_string()
    }
}

/// git's binary heuristic: a NUL byte early in the blob marks it binary.
fn is_binary(data: &[u8]) -> bool {
    data[..data.len().min(BINARY_SNIFF_LEN)].contains(&0)
}

/// Appends each hunk to the diff output in unified format.
struct HunkSink<'a> {
    out: &'a mut String,
}

/// One side of a hunk header, spelled the way `git diff` spells it: an empty side is `0,0`, and a
/// single line is written as its start alone (`+1`, not `+1,1`).
fn git_range(start: u32, len: u32) -> String {
    if len == 0 {
        "0,0".to_string()
    } else if len == 1 {
        start.to_string()
    } else {
        format!("{start},{len}")
    }
}

impl ConsumeHunk for HunkSink<'_> {
    type Out = ();

    fn consume_hunk(
        &mut self,
        header: HunkHeader,
        lines: &[(DiffLineKind, &[u8])],
    ) -> std::io::Result<()> {
        self.out.push_str(&format!(
            "@@ -{} +{} @@\n",
            git_range(header.before_hunk_start, header.before_hunk_len),
            git_range(header.after_hunk_start, header.after_hunk_len)
        ));
        for (kind, content) in lines {
            let prefix = match kind {
                DiffLineKind::Context => ' ',
                DiffLineKind::Add => '+',
                DiffLineKind::Remove => '-',
            };
            self.out.push(prefix);
            // The token bytes do not include the diff prefix; the newline is part of the token
            // except for a file that lacks a trailing one, where git prints the marker instead.
            if content.ends_with(b"\n") {
                self.out.push_str(&String::from_utf8_lossy(content));
            } else {
                self.out.push_str(&String::from_utf8_lossy(content));
                self.out.push_str("\n\\ No newline at end of file\n");
            }
        }
        Ok(())
    }

    fn finish(self) {}
}
