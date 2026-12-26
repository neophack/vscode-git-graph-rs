//! Repository discovery and the handle cache.
//!
//! The original extension answered every question by spawning `git`, which re-reads the pack
//! index files before doing any useful work — and a single view refresh makes several such calls.
//! Here a repository is opened once and kept open for the whole editor session, so the pack
//! indexes and the object cache stay resident between requests.

use std::collections::{HashMap, HashSet, VecDeque};
use std::ops::{Deref, DerefMut};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::SystemTime;

use crate::error::{Error, Result, ResultExt};
use crate::types::GitLineCounts;

type FileStamp = Option<(Option<SystemTime>, u64)>;

fn file_stamp(path: &Path) -> FileStamp {
    let meta = std::fs::metadata(path).ok()?;
    Some((meta.modified().ok(), meta.len()))
}

fn config_stamps(git_dir: &Path, common_dir: &Path) -> [FileStamp; 2] {
    [
        file_stamp(&common_dir.join("config")),
        file_stamp(&git_dir.join("config.worktree")),
    ]
}

fn classify_open_error(path: &Path, error: impl std::fmt::Display) -> Error {
    let msg = error.to_string();
    let lower = msg.to_ascii_lowercase();
    if lower.contains("sha256")
        || lower.contains("sha-256")
        || lower.contains("objectformat")
        || lower.contains("object format")
        || lower.contains("repositoryformatversion")
        || lower.contains("format version")
        || lower.contains("unsupported")
    {
        Error::unsupported(format!("{}: {msg}", path.display()))
    } else {
        Error::not_a_repository(format!("{}: {msg}", path.display()))
    }
}

/// How much decompressed object data to keep per pooled thread-local handle. Commit and tree
/// objects are small (~200–400 bytes), and keeping 4 MiB resident prevents LRU thrashing during
/// full-history walks, searches and path-filtered walks on multi-thousand-commit repositories while
/// bounding memory tightly across windows (2 handles × 4 MiB = 8 MiB max per open repo).
const OBJECT_CACHE_BYTES: usize = 4 * 1024 * 1024;

/// Maximum number of warm thread-local handles kept in one repository's pool.
const MAX_POOLED_HANDLES: usize = 2;

/// Drop any reusable `gix::Repository` freelist buffer larger than this before returning a handle
/// to the pool, so reading a large tree or blob never pins megabytes of Vec capacity across calls.
const MAX_RETAINED_FREELIST_BYTES: usize = 256 * 1024;

/// Maximum number of immutable `(from_tree_id, to_tree_id)` file-pair maps cached per repository
/// so progressive `line_counts` batches never re-walk a multi-thousand-file tree diff.
const MAX_CACHED_TREE_DIFFS: usize = 4;

/// Total path-entry budget across cached tree diffs in one repository (the most recent entry is
/// always retained so a single commit touching 100k+ files still serves progressive batches).
const MAX_CACHED_TREE_DIFF_ENTRIES: usize = 100_000;

/// One changed path in a cached `(from_tree_id, to_tree_id)` diff, storing only the two blob OIDs
/// (or pre-settled gitlink counts) needed by [`crate::diff::line_counts`].
#[derive(Debug, Clone, Copy)]
pub(crate) struct CachedDiffPair {
    pub old_id: Option<gix::ObjectId>,
    pub new_id: Option<gix::ObjectId>,
    pub settled: Option<GitLineCounts>,
}

pub(crate) type CachedTreeDiff = Arc<HashMap<String, CachedDiffPair>>;
type TreeDiffCache = VecDeque<((gix::ObjectId, gix::ObjectId), CachedTreeDiff)>;

/// Maximum number of repository handles kept open simultaneously in one extension host process.
/// Each open `ThreadSafeRepository` holds memory-mapped packfiles and index data; keeping 2 hot
/// handles preserves instant switching while bounding packfile residency across multiple windows.
const MAX_OPEN_REPOS: usize = 2;

/// A borrowed warm [`gix::Repository`] handle that returns itself to [`Repo`]'s pool on drop so
/// its object and pack caches stay hot across requests.
pub struct BorrowedRepo<'a> {
    pool: &'a Mutex<Vec<gix::Repository>>,
    repo: Option<gix::Repository>,
}

impl Deref for BorrowedRepo<'_> {
    type Target = gix::Repository;

    fn deref(&self) -> &Self::Target {
        self.repo
            .as_ref()
            .expect("BorrowedRepo always holds a Repository until Drop")
    }
}

impl DerefMut for BorrowedRepo<'_> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.repo
            .as_mut()
            .expect("BorrowedRepo always holds a Repository until Drop")
    }
}

impl Drop for BorrowedRepo<'_> {
    fn drop(&mut self) {
        if let Some(mut repo) = self.repo.take() {
            if let Some(mut bufs) = repo.set_freelist(Some(Vec::new())) {
                bufs.retain(|buf| buf.capacity() <= MAX_RETAINED_FREELIST_BYTES);
                bufs.truncate(4);
                repo.set_freelist(Some(bufs));
            }
            if let Ok(mut pool) = self.pool.lock() {
                if pool.len() < MAX_POOLED_HANDLES {
                    pool.push(repo);
                }
            }
        }
    }
}

/// An open repository, shareable across threads.
///
/// `gix::Repository` is deliberately not `Sync` (it owns mutable caches), so the shared handle is
/// the `ThreadSafeRepository` paired with a small pool of warm `gix::Repository` handles whose
/// immutable object caches stay resident across requests.
pub struct Repo {
    inner: gix::ThreadSafeRepository,
    /// Pool of warm `gix::Repository` handles (with object caches enabled) reused across calls.
    pool: Mutex<Vec<gix::Repository>>,
    /// Cached negative result of `uses_replace_refs()` keyed by `packed-refs` file stamp (only
    /// consulted when `.git/refs/replace` does not exist on disk).
    replace_refs_cache: Mutex<Option<(FileStamp, bool)>>,
    /// Bounded LRU of immutable `(from_tree_id, to_tree_id)` diff maps for `diff::line_counts`.
    tree_diff_cache: Mutex<TreeDiffCache>,
    /// The worktree root, or the git directory for a bare repository.
    root: PathBuf,
    /// The git directory. Cached because the shared handle does not expose it.
    git_dir: PathBuf,
    /// The git directory the repository shares with every linked worktree (its own `.git`, or the
    /// main repository's, when this is a linked worktree). Cached for the same reason.
    common_dir: PathBuf,
    /// Snapshot of repository-local config file metadata at open time so cached handles refresh
    /// automatically when `.git/config` or `config.worktree` changes on disk.
    config_stamps: [FileStamp; 2],
}

impl Repo {
    /// Open the repository containing `path`, searching upwards like `git rev-parse --show-toplevel`.
    pub fn discover(path: impl AsRef<Path>) -> Result<Repo> {
        let path = path.as_ref();
        let repo = gix::discover(path).map_err(|e| classify_open_error(path, e))?;
        Repo::from_gix(repo)
    }
    /// Open the repository rooted exactly at `path`, without searching upwards.
    pub fn open(path: impl AsRef<Path>) -> Result<Repo> {
        let path = path.as_ref();
        let repo = gix::open(path).map_err(|e| classify_open_error(path, e))?;
        Repo::from_gix(repo)
    }

    fn from_gix(repo: gix::Repository) -> Result<Repo> {
        let git_dir = repo.git_dir().to_path_buf();
        let common_dir = repo.common_dir().to_path_buf();
        let root = repo
            .workdir()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| git_dir.clone());
        // Declined before anything is read: an openable-looking repository whose refs cannot be
        // seen would render as an empty graph, which the caller cannot tell from an empty
        // repository.
        if uses_reftable(&git_dir, &common_dir) {
            return Err(Error::unsupported(format!(
                "{} stores its refs in the reftable format, which this engine cannot read",
                git_dir.display()
            )));
        }
        let stamps = config_stamps(&git_dir, &common_dir);
        Ok(Repo {
            inner: repo.into_sync(),
            pool: Mutex::new(Vec::new()),
            replace_refs_cache: Mutex::new(None),
            tree_diff_cache: Mutex::new(VecDeque::with_capacity(MAX_CACHED_TREE_DIFFS)),
            root,
            git_dir,
            common_dir,
            config_stamps: stamps,
        })
    }

    fn is_config_fresh(&self) -> bool {
        config_stamps(&self.git_dir, &self.common_dir) == self.config_stamps
    }

    /// A warm thread-local view of the repository with a bounded object cache, pooled across
    /// requests so immutable commits and trees stay resident between graph walks, searches,
    /// statistics, diffs and blob reads.
    pub fn borrow(&self) -> BorrowedRepo<'_> {
        let repo = self
            .pool
            .lock()
            .ok()
            .and_then(|mut pool| pool.pop())
            .unwrap_or_else(|| {
                let mut repo = self.inner.to_thread_local();
                repo.object_cache_size_if_unset(OBJECT_CACHE_BYTES);
                repo
            });
        BorrowedRepo {
            pool: &self.pool,
            repo: Some(repo),
        }
    }

    /// A lightweight fresh thread-local view without an object cache, for status checks, index
    /// reads and config lookups that should not retain index/object caches across calls.
    pub fn borrow_uncached(&self) -> gix::Repository {
        self.inner.to_thread_local()
    }

    /// A lightweight fresh thread-local view with neither an object cache nor a buffer freelist,
    /// for single-use blob reads and diffs whose temporary buffers must be released immediately.
    pub fn borrow_for_blobs(&self) -> gix::Repository {
        let mut repo = self.inner.to_thread_local().without_freelist();
        repo.objects.unset_pack_cache();
        repo
    }

    /// Look up a cached immutable `(from_tree_id, to_tree_id)` diff map for `diff::line_counts`.
    pub(crate) fn cached_tree_diff(
        &self,
        from_tree_id: gix::ObjectId,
        to_tree_id: gix::ObjectId,
    ) -> Option<CachedTreeDiff> {
        let key = (from_tree_id, to_tree_id);
        let mut cache = self.tree_diff_cache.lock().ok()?;
        let pos = cache.iter().position(|(k, _)| *k == key)?;
        let (k, val) = cache.remove(pos)?;
        let cloned = Arc::clone(&val);
        cache.push_back((k, val));
        Some(cloned)
    }

    /// Insert an immutable `(from_tree_id, to_tree_id)` diff map into the bounded LRU cache.
    pub(crate) fn store_tree_diff(
        &self,
        from_tree_id: gix::ObjectId,
        to_tree_id: gix::ObjectId,
        diff: CachedTreeDiff,
    ) {
        let key = (from_tree_id, to_tree_id);
        if let Ok(mut cache) = self.tree_diff_cache.lock() {
            if let Some(pos) = cache.iter().position(|(k, _)| *k == key) {
                cache.remove(pos);
            }
            cache.push_back((key, diff));
            let mut total_entries: usize = cache.iter().map(|(_, m)| m.len()).sum();
            while cache.len() > MAX_CACHED_TREE_DIFFS
                || (cache.len() > 1 && total_entries > MAX_CACHED_TREE_DIFF_ENTRIES)
            {
                if let Some((_, evicted)) = cache.pop_front() {
                    total_entries = total_entries.saturating_sub(evicted.len());
                }
            }
        }
    }

    /// Does the repository carry replacement objects (`git replace`, `refs/replace/*`)?
    ///
    /// git applies them to every object read unless `core.useReplaceRefs=false` turns that off.
    /// gix 0.87 inverts the setting when it opens a repository (the "enabled" answer is bound to
    /// `is_disabled`): by default it never applies them, and with `core.useReplaceRefs=false` it
    /// does — the opposite of git either way. Reads whose answer depends on them are declined
    /// whenever any exist, and the CLI answers them.
    pub fn uses_replace_refs(&self) -> bool {
        // Fast path: 99.99% of repositories have neither a loose `refs/replace` directory nor any
        // `refs/replace/` line in `packed-refs`. Only use the cached result when the loose
        // directory is completely absent AND `packed-refs`'s (mtime, size) stamp is unchanged,
        // so creating a loose or packed replace ref is always observed immediately.
        let replace_dir_exists = self.common_dir.join("refs").join("replace").exists();
        if !replace_dir_exists {
            let packed_stamp = file_stamp(&self.common_dir.join("packed-refs"));
            if let Ok(guard) = self.replace_refs_cache.lock() {
                if let Some((cached_stamp, has_replace)) = *guard {
                    if cached_stamp == packed_stamp {
                        return has_replace;
                    }
                }
            }
            let git = self.borrow_uncached();
            let has_replace = git
                .references()
                .ok()
                .and_then(|platform| {
                    platform
                        .prefixed("refs/replace/")
                        .ok()
                        .map(|mut refs| refs.next().is_some())
                })
                .unwrap_or(false);
            if let Ok(mut guard) = self.replace_refs_cache.lock() {
                *guard = Some((packed_stamp, has_replace));
            }
            return has_replace;
        }

        let git = self.borrow_uncached();
        git.references()
            .ok()
            .and_then(|platform| {
                platform
                    .prefixed("refs/replace/")
                    .ok()
                    .map(|mut refs| refs.next().is_some())
            })
            .unwrap_or(false)
    }

    /// Return `ErrorKind::Unsupported` if the repository carries replacement objects (`git replace`).
    pub fn reject_replace_refs(&self) -> Result<()> {
        if self.uses_replace_refs() {
            return Err(Error::unsupported(
                "The engine does not apply replacement objects (git replace)",
            ));
        }
        Ok(())
    }

    /// The worktree root (what `git rev-parse --show-toplevel` prints), or the git directory when
    /// the repository is bare.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// The `.git` directory.
    pub fn git_dir(&self) -> &Path {
        &self.git_dir
    }

    /// The git directory shared with every linked worktree: this repository's own `.git`, or the
    /// main repository's when this is a linked worktree — where git's local configuration and
    /// the shared refs live (`git rev-parse --git-path config` answers it).
    pub fn common_dir(&self) -> &Path {
        &self.common_dir
    }

    pub fn is_bare(&self) -> bool {
        self.inner.work_tree.is_none()
    }

    /// The names of the repository's remotes, in the order `git remote` lists them (alphabetical).
    pub fn remote_names(&self) -> Vec<String> {
        let repo = self.borrow_uncached();
        let mut names: Vec<String> = repo
            .remote_names()
            .into_iter()
            .map(|name| name.to_string())
            .collect();
        names.sort();
        names
    }

    /// Resolve a revision specification (`HEAD`, a branch name, a hash, `HEAD~2`, ...) to a commit.
    pub fn resolve_commit(&self, rev: &str) -> Result<gix::ObjectId> {
        resolve_commit_in(&self.borrow(), rev)
    }
}

/// Does the repository store its refs in the [reftable] format?
///
/// gitoxide reads only the files backend (loose refs and `packed-refs`); a reftable repository
/// opens without complaint but reports no refs and no HEAD at all, which the view renders as an
/// empty graph — indistinguishable from an empty repository. Answering `Unsupported` instead
/// hands the repository to the extension's `git` CLI backend, which reads reftable natively.
///
/// The layout is detected from the shapes only git's reftable backend produces, in both of its
/// arrangements: the default *dirtree* layout keeps the tables in `<git-dir>/reftable/` and
/// replaces `refs/heads` with a regular file saying so, while the rare *embedded* layout makes
/// `refs` itself a file pointing at the tables. A linked worktree keeps its refs in the main
/// repository's reftable, reached through the `commondir` file.
///
/// [reftable]: https://git-scm.com/docs/reftable
fn uses_reftable(git_dir: &Path, common_dir: &Path) -> bool {
    fn markers(dir: &Path) -> bool {
        dir.join("refs").is_file()
            || dir.join("refs").join("heads").is_file()
            || dir.join("reftable").join("tables.list").is_file()
    }

    markers(git_dir) || markers(common_dir)
}

/// Resolve a revision against an already-borrowed repository.
///
/// Resolving a list of revisions goes through this rather than through [`Repo::resolve_commit`]:
/// borrowing costs a fresh object cache and a config re-derivation, and a view of a repository with
/// a few hundred tags resolves a few hundred revisions per load.
pub fn resolve_commit_in(repo: &gix::Repository, rev: &str) -> Result<gix::ObjectId> {
    // Most of what a view load resolves is already a full hash — the refs were just read, and
    // their targets are handed straight back here. Going through the revspec *parser* for those
    // is pure overhead, and there are hundreds of them on a repository with many tags.
    if let Ok(id) = gix::ObjectId::from_hex(rev.as_bytes()) {
        // A commit is by far the common case and needs no peeling at all; only a tag object does.
        match repo.find_object(id) {
            Ok(object) if object.kind == gix::object::Kind::Commit => return Ok(id),
            Ok(object) => {
                return object
                    .peel_to_kind(gix::object::Kind::Commit)
                    .map(|commit| commit.id)
                    .map_err(|e| Error::not_found(format!("'{rev}' is not a commit: {e}")));
            }
            // Fall through so a 40-hex branch/tag name still resolves via rev_parse_single.
            Err(_) => {}
        }
    }

    let id = repo
        .rev_parse_single(rev)
        .map_err(|e| Error::not_found(format!("Could not resolve '{rev}': {e}")))?;
    let object = id.object().git_ctx("Could not read object")?;
    let commit = object
        .peel_to_kind(gix::object::Kind::Commit)
        .map_err(|e| Error::not_found(format!("'{rev}' is not a commit: {e}")))?;
    Ok(commit.id)
}

/// Resolve a revision directly to its [`gix::Commit`] in one object lookup when possible,
/// avoiding a second `find_commit` right after `resolve_commit_in`.
pub fn resolve_commit_object_in<'a>(
    repo: &'a gix::Repository,
    rev: &str,
) -> Result<gix::Commit<'a>> {
    if let Ok(id) = gix::ObjectId::from_hex(rev.as_bytes()) {
        match repo.find_object(id) {
            Ok(object) if object.kind == gix::object::Kind::Commit => {
                return object
                    .try_into_commit()
                    .map_err(|e| Error::not_found(format!("'{rev}' is not a commit: {e}")));
            }
            Ok(object) => {
                return object
                    .peel_to_kind(gix::object::Kind::Commit)
                    .and_then(|c| c.try_into_commit())
                    .map_err(|e| Error::not_found(format!("'{rev}' is not a commit: {e}")));
            }
            Err(_) => {}
        }
    }

    let id = repo
        .rev_parse_single(rev)
        .map_err(|e| Error::not_found(format!("Could not resolve '{rev}': {e}")))?;
    let object = id.object().git_ctx("Could not read object")?;
    object
        .peel_to_kind(gix::object::Kind::Commit)
        .and_then(|c| c.try_into_commit())
        .map_err(|e| Error::not_found(format!("'{rev}' is not a commit: {e}")))
}

/// The commits on a shallow clone's boundary (`.git/shallow`), whose parents git treats as absent.
///
/// gix hands out a boundary commit's parent ids as its object records them, but those parents were
/// never fetched: git shows the commit as a root (`git log --format=%P` prints nothing for it), and
/// diffs it against the empty tree. Every parent the engine reports or diffs against goes through
/// [`Shallow::parents`] so the two agree. Read once per operation — the boundary is a small file,
/// and a missing one (every non-shallow repository) costs a failed open.
#[derive(Debug, Default)]
pub struct Shallow(HashSet<gix::ObjectId>);

impl Shallow {
    pub fn of(git: &gix::Repository) -> Shallow {
        match git.shallow_commits() {
            Ok(Some(commits)) => Shallow(commits.iter().copied().collect()),
            _ => Shallow::default(),
        }
    }

    #[inline]
    pub fn is_shallow(&self, id: &gix::ObjectId) -> bool {
        !self.0.is_empty() && self.0.contains(id)
    }

    /// A commit's parents as git reports them: none for a commit on the shallow boundary.
    pub fn parents(&self, commit: &gix::Commit<'_>) -> Vec<gix::ObjectId> {
        if self.is_shallow(&commit.id) {
            return Vec::new();
        }
        commit.parent_ids().map(|parent| parent.detach()).collect()
    }

    /// A decoded commit's parents without re-parsing the commit buffer.
    pub fn parents_from_decoded(
        &self,
        id: &gix::ObjectId,
        decoded: &gix::objs::CommitRef<'_>,
    ) -> Vec<gix::ObjectId> {
        if self.is_shallow(id) {
            return Vec::new();
        }
        decoded.parents().collect()
    }
}

/// Normalise a repository path for [`RepoManager`] keying so that equivalent spellings
/// (`D:\repo`, `d:/repo`, `d:/repo/`, `\\?\D:\repo`, `\\?\UNC\server\share\repo`) share one
/// handle and `close()` always matches `get()`.
fn normalize_repo_key(path: &Path) -> String {
    let mut s = path.to_string_lossy().replace('\\', "/");
    if cfg!(windows) {
        if let Some(rest) = s.strip_prefix("//?/UNC/") {
            s = format!("//{rest}");
        } else if let Some(rest) = s.strip_prefix("//?/unc/") {
            s = format!("//{rest}");
        } else if let Some(rest) = s.strip_prefix("//?/") {
            s = rest.to_string();
        }
    }
    while s.len() > 1 && s.ends_with('/') {
        if cfg!(windows) && s.len() == 3 && s.as_bytes()[1] == b':' {
            break;
        }
        s.pop();
    }
    if cfg!(windows) {
        s.make_ascii_lowercase();
    }
    s
}

fn canonical_repo_key(path: &Path) -> String {
    match std::fs::canonicalize(path) {
        Ok(canon) => normalize_repo_key(&canon),
        Err(_) => normalize_repo_key(path),
    }
}

#[derive(Default)]
struct RepoCache {
    /// Keyed by canonical root path.
    entries: HashMap<String, (Arc<Repo>, u64)>,
    /// Maps normalised caller-supplied paths (symlinks, subdirs, non-canonical spellings) to the
    /// canonical root key in `entries`.
    aliases: HashMap<String, String>,
    tick: u64,
    /// Bumped on `close()` / `close_all()` so an in-flight `get()` does not re-insert a handle
    /// that was closed while `Repo::discover` was running outside the lock.
    close_epoch: u64,
}

impl RepoCache {
    fn next_tick(&mut self) -> u64 {
        self.tick = self.tick.wrapping_add(1);
        self.tick
    }

    fn remove_entry(&mut self, canon_key: &str) {
        self.entries.remove(canon_key);
        self.aliases.retain(|_, target| target != canon_key);
    }

    fn evict_if_full(&mut self, max_open: usize) {
        while self.entries.len() >= max_open {
            let Some(oldest_key) = self
                .entries
                .iter()
                .min_by_key(|(_, (_, last_used))| *last_used)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            self.remove_entry(&oldest_key);
        }
    }

    fn lookup_mut(&mut self, raw_key: &str) -> Option<(String, Arc<Repo>)> {
        let canon_key = if self.entries.contains_key(raw_key) {
            raw_key.to_string()
        } else {
            self.aliases.get(raw_key)?.clone()
        };
        let repo = self
            .entries
            .get(&canon_key)
            .map(|(repo, _)| Arc::clone(repo))?;
        Some((canon_key, repo))
    }
}

/// The set of repositories the extension has open.
///
/// Repositories are keyed by a canonical root path (with an alias map for caller spellings) so
/// two views, symlinks, or different slash/case spellings on Windows share one handle, and bounded
/// by LRU eviction so opening many repositories does not pin unbounded memory-mapped packfiles.
#[derive(Default)]
pub struct RepoManager {
    repos: Mutex<RepoCache>,
}

impl RepoManager {
    pub fn new() -> RepoManager {
        RepoManager::default()
    }

    /// The process-wide manager. The extension host is one process per window, and the handles are
    /// meant to outlive individual requests, so a single instance is what the whole extension uses.
    pub fn global() -> &'static RepoManager {
        static MANAGER: OnceLock<RepoManager> = OnceLock::new();
        MANAGER.get_or_init(RepoManager::new)
    }

    /// Return an already-open handle for `path` without opening or caching a new one.
    pub fn get_if_open(&self, path: impl AsRef<Path>) -> Option<Arc<Repo>> {
        let raw_key = normalize_repo_key(path.as_ref());
        let mut cache = self.repos.lock().unwrap_or_else(|e| e.into_inner());
        let (canon_key, repo) = cache.lookup_mut(&raw_key)?;
        if repo.is_config_fresh() {
            let tick = cache.next_tick();
            if let Some(entry) = cache.entries.get_mut(&canon_key) {
                entry.1 = tick;
            }
            return Some(repo);
        }
        cache.remove_entry(&canon_key);
        None
    }

    /// Get the open handle for `path`, opening it if this is the first request for it.
    pub fn get(&self, path: impl AsRef<Path>) -> Result<Arc<Repo>> {
        let raw = path.as_ref();
        let raw_key = normalize_repo_key(raw);
        let epoch = {
            let mut cache = self.repos.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((canon_key, repo)) = cache.lookup_mut(&raw_key) {
                if repo.is_config_fresh() {
                    let tick = cache.next_tick();
                    if let Some(entry) = cache.entries.get_mut(&canon_key) {
                        entry.1 = tick;
                    }
                    return Ok(repo);
                }
                cache.remove_entry(&canon_key);
            }
            cache.close_epoch
        };
        // Opening happens outside the lock: it touches the disk, and a slow open of one repository
        // must not block requests for the others.
        let repo = Arc::new(Repo::discover(raw)?);
        let canon_key = canonical_repo_key(repo.root());
        let mut cache = self.repos.lock().unwrap_or_else(|e| e.into_inner());
        // If `close()` or `close_all()` ran while we were discovering outside the lock, return
        // the freshly opened handle without resurrecting it in the cache.
        if cache.close_epoch != epoch {
            return Ok(repo);
        }
        let tick = cache.next_tick();
        if let Some((existing, last_used)) = cache.entries.get_mut(&canon_key) {
            if existing.is_config_fresh() {
                let existing = Arc::clone(existing);
                *last_used = tick;
                if raw_key != canon_key {
                    cache.aliases.insert(raw_key, canon_key);
                }
                return Ok(existing);
            }
        }
        if !cache.entries.contains_key(&canon_key) {
            cache.evict_if_full(MAX_OPEN_REPOS);
        }
        cache
            .entries
            .insert(canon_key.clone(), (Arc::clone(&repo), tick));
        if raw_key != canon_key {
            cache.aliases.insert(raw_key, canon_key);
        }
        Ok(repo)
    }

    /// Drop the handle for `path` (e.g. because the folder was removed from the workspace).
    pub fn close(&self, path: impl AsRef<Path>) {
        let raw = path.as_ref();
        let raw_key = normalize_repo_key(raw);
        let canon_hint = canonical_repo_key(raw);
        let mut cache = self.repos.lock().unwrap_or_else(|e| e.into_inner());
        cache.close_epoch = cache.close_epoch.wrapping_add(1);
        if let Some(target) = cache.aliases.remove(&raw_key) {
            cache.remove_entry(&target);
        }
        cache.remove_entry(&raw_key);
        if canon_hint != raw_key {
            cache.remove_entry(&canon_hint);
        }
    }

    /// Drop every handle.
    pub fn close_all(&self) {
        let mut cache = self.repos.lock().unwrap_or_else(|e| e.into_inner());
        cache.close_epoch = cache.close_epoch.wrapping_add(1);
        cache.entries.clear();
        cache.aliases.clear();
    }

    pub fn open_count(&self) -> usize {
        self.repos
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entries
            .len()
    }
}

/// The root of the repository containing `path` — what `git rev-parse --show-toplevel` prints —
/// without keeping the repository open afterwards (the caller may only be scanning for roots).
pub fn repo_root(path: &str) -> Result<String> {
    let repo = Repo::discover(path)?;
    Ok(repo.root().display().to_string())
}
