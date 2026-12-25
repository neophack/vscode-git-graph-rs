//! The data contract shared with the TypeScript extension.
//!
//! Every struct here serialises to exactly the shape the existing webview already consumes (see
//! the shared types in `src/types` in the original extension), so the graph rendering, commit
//! details view and context menus keep working unchanged against this engine.

use serde::{Deserialize, Serialize};

/// The synthetic hash the view uses for the "Uncommitted Changes" row.
pub const UNCOMMITTED: &str = "*";

/* ---------- Commits ---------- */

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommit {
    pub hash: String,
    pub parents: Vec<String>,
    pub author: String,
    pub email: String,
    /// Seconds since the Unix epoch.
    pub date: i64,
    /// The commit subject (first line of the message).
    pub message: String,
    pub heads: Vec<String>,
    pub tags: Vec<GitCommitTag>,
    pub remotes: Vec<GitCommitRemote>,
    pub stash: Option<GitCommitStash>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitTag {
    pub name: String,
    pub annotated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitRemote {
    pub name: String,
    /// `None` when the ref's remote is not one of the repository's known remotes.
    pub remote: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitStash {
    pub selector: String,
    pub base_hash: String,
    pub untracked_files_hash: Option<String>,
}

/// A commit as read from the object database, before refs and stashes are attached to it.
#[derive(Debug, Clone)]
pub struct CommitRecord {
    pub hash: String,
    pub parents: Vec<String>,
    pub author: String,
    pub email: String,
    pub date: i64,
    pub author_date: i64,
    pub message: String,
}

/* ---------- Refs ---------- */

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRef {
    pub hash: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitTagRef {
    pub hash: String,
    pub name: String,
    /// True for the peeled record of an annotated tag, which points at the commit rather than at
    /// the tag object.
    pub annotated: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRefData {
    /// The commit HEAD resolves to, or `None` when the repository has no commits.
    pub head: Option<String>,
    pub heads: Vec<GitRef>,
    pub tags: Vec<GitTagRef>,
    pub remotes: Vec<GitRef>,
}

/// One pass over the repository's refs, serving both the `loadRepoInfo` and `loadCommits`
/// requests of a single view load.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefSnapshot {
    pub ref_data: GitRefData,
    /// Local branch names, in the order the view lists them.
    pub branches: Vec<String>,
    /// The checked-out branch, or `None` when HEAD is detached.
    pub branch_head: Option<String>,
    /// Tag names, excluding the duplicate peeled records of annotated tags.
    pub tag_names: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct RefReadOptions {
    pub show_remote_branches: bool,
    pub show_remote_heads: bool,
    pub hide_remotes: Vec<String>,
    /// Branch name/glob patterns to hide locally and on all remotes.
    pub hide_branches: Vec<String>,
    /// Show Gerrit change refs (below `changes/` on a remote) as remote branch refs.
    pub show_change_refs: bool,
}

/* ---------- Repository info ---------- */

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRepoInfo {
    pub branches: Vec<String>,
    /// The checked-out branch's short name, or `None` when HEAD is detached.
    pub head: Option<String>,
    pub remotes: Vec<String>,
    pub stashes: Vec<GitStash>,
    pub tags: Vec<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStash {
    pub hash: String,
    pub base_hash: String,
    pub untracked_files_hash: Option<String>,
    pub selector: String,
    pub author: String,
    pub email: String,
    pub date: i64,
    pub message: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitData {
    pub commits: Vec<GitCommit>,
    pub head: Option<String>,
    pub tags: Vec<String>,
    /// The branch name list of the ref scan this page was built from — the same list `loadRepoInfo`
    /// returns, riding along so a deferred view load can complete the branch dropdown without a
    /// second scan. `None` on error (and for callers that did not ask for it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branches: Option<Vec<String>>,
    pub more_commits_available: bool,
    pub error: Option<String>,
}

/* ---------- File changes ---------- */

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum GitFileStatus {
    #[serde(rename = "A")]
    Added,
    #[serde(rename = "M")]
    Modified,
    #[serde(rename = "D")]
    Deleted,
    #[serde(rename = "R")]
    Renamed,
    #[serde(rename = "U")]
    Untracked,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitFileChange {
    pub old_file_path: String,
    pub new_file_path: String,
    #[serde(rename = "type")]
    pub kind: GitFileStatus,
    /// `None` for binary files, where git reports a dash instead of a line count — and while the
    /// counts of a freshly opened view are still being computed in the background.
    pub additions: Option<u32>,
    pub deletions: Option<u32>,
}

/// The `+N/-M` line counts of one file, as `git diff --numstat` reports them. Both fields are
/// `None` for a binary file.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitLineCounts {
    pub additions: Option<u32>,
    pub deletions: Option<u32>,
}

/* ---------- Commit details ---------- */

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum GitSignatureStatus {
    #[serde(rename = "G")]
    GoodAndValid,
    #[serde(rename = "U")]
    GoodWithUnknownValidity,
    #[serde(rename = "X")]
    GoodButExpired,
    #[serde(rename = "Y")]
    GoodButMadeByExpiredKey,
    #[serde(rename = "R")]
    GoodButMadeByRevokedKey,
    #[serde(rename = "E")]
    CannotBeChecked,
    #[serde(rename = "B")]
    Bad,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitSignature {
    pub key: String,
    pub signer: String,
    pub status: GitSignatureStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitDetails {
    pub hash: String,
    pub parents: Vec<String>,
    pub author: String,
    pub author_email: String,
    pub author_date: i64,
    pub committer: String,
    pub committer_email: String,
    pub committer_date: i64,
    pub signature: Option<GitSignature>,
    /// The full commit message, including the subject.
    pub body: String,
    pub file_changes: Vec<GitFileChange>,
}

/* ---------- Configuration ---------- */

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigSnapshot {
    pub remotes: Vec<RemoteConfig>,
    pub user_name: Option<String>,
    pub user_email: Option<String>,
    pub push_default: Option<String>,
    pub diff_tool: Option<String>,
    pub diff_gui_tool: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteConfig {
    pub name: String,
    pub url: Option<String>,
    pub push_url: Option<String>,
}

/* ---------- File content at a revision ---------- */

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitFile {
    /// The file's text, or `None` when it is not valid UTF-8.
    pub contents: Option<String>,
    /// True when the blob is binary and `contents` is `None`.
    pub binary: bool,
}

/* ---------- On-demand commit reads ---------- */

/// The fields the Commit Comparison View describes a commit with.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitSummary {
    pub hash: String,
    pub author: String,
    pub email: String,
    /// The author date, which is what `git show --format=%at` reports.
    pub date: i64,
    /// The full commit message, trimmed as `git show --format=%B` output is.
    pub message: String,
}

/// A distinct commit author, as the settings widget's author dropdown lists them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitAuthor {
    pub name: String,
    pub email: String,
}

/// Commit count for one author across all refs (branches, tags, remote-tracking, the stash),
/// merge commits excluded - what the Statistics view's author table lists.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitAuthorStat {
    pub name: String,
    pub email: String,
    pub commits: usize,
}

/// One non-zero cell of the Statistics view's commit-activity heatmap, binned by each commit's
/// AUTHOR-LOCAL weekday/hour (not the viewer's timezone - see `stats::activity_heatmap`). Sparse:
/// a cell with no commits is omitted rather than sent as an explicit zero.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitActivityCell {
    /// 0 = Sunday, matching JavaScript's `Date.getUTCDay()`.
    pub weekday: u8,
    pub hour: u8,
    pub count: usize,
}

/// Both Statistics view series computed in one history walk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRepoStatistics {
    pub authors: Vec<GitAuthorStat>,
    pub activity: Vec<GitActivityCell>,
}

/// One entry of a reference's reflog, matching `DataSource.getReflog`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitReflogEntry {
    pub hash: String,
    pub abbrev_hash: String,
    pub selector: String,
    pub date: i64,
    pub message: String,
    pub dangling: bool,
}

/// One page of a reference's reflog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitReflogData {
    pub entries: Vec<GitReflogEntry>,
    pub more_available: bool,
}

/// One worktree of a repository, matching `git worktree list --porcelain`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitWorktree {
    pub path: String,
    pub hash: String,
    pub branch: Option<String>,
    pub is_main: bool,
    pub detached: bool,
    pub locked: bool,
    pub prunable: bool,
}

/// One hit of a commit-message search, as the Find dialogue lists them.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHistoryMatch {
    pub hash: String,
    pub author: String,
    pub date: i64,
    /// The commit subject.
    pub message: String,
}

/* ---------- Gerrit change states ---------- */

/// One review event parsed out of a NoteDb meta commit, in the shape the webview renders.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GerritChangeEvent {
    #[serde(rename = "type")]
    pub kind: String,
    pub patchset: u32,
    /// The Gerrit user that performed the action; omitted when the record names none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reviewer: Option<String>,
    /// The votes a review event recorded.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub labels: Option<Vec<GerritVote>>,
    pub timestamp: i64,
    /// The meta commit's subject line.
    pub raw: String,
    /// The verbatim meta commit message, shown when the event is expanded.
    pub raw_full: String,
}

/// One label vote of a review event (e.g. `Code-Review +2`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GerritVote {
    pub name: String,
    pub value: i32,
}

/// The review state of one Gerrit change, as the badges and the review dialog consume it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GerritChangeState {
    pub change: u64,
    /// The latest patchset.
    pub patchset: u32,
    /// -2..2, the Code-Review vote with the greatest absolute value.
    pub code_review: i32,
    /// -1..1, the Verified vote with the greatest absolute value.
    pub verified: i32,
    /// `new`, `merged` or `abandoned`.
    pub status: String,
    pub wip: bool,
    /// The code commit of the latest patchset — the badge's anchor.
    pub head_hash: String,
    pub events: Vec<GerritChangeEvent>,
    /// The change's web URL, when the remote's URL allowed deriving one.
    pub url: Option<String>,
}

/* ---------- Tag details ---------- */

/// An annotated tag in full, or the fields a lightweight tag can fill in.
///
/// A lightweight tag has no tagger and no message of its own: the tagger fields are empty and the
/// message is the tagged commit's, which is what `for-each-ref %(contents)` reports for one.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitTagDetails {
    /// The tag object for an annotated tag, the commit for a lightweight one.
    pub hash: String,
    pub tagger_name: String,
    pub tagger_email: String,
    pub tagger_date: i64,
    pub message: String,
    /// Present when the tag carries a signature; the host may replace status E after Git verifies it.
    pub signature: Option<GitSignature>,
}

/* ---------- Working tree status ---------- */

#[derive(Debug, Clone, Default)]
pub struct GitStatusFiles {
    pub deleted: Vec<String>,
    pub untracked: Vec<String>,
}

/* ---------- Submodules ---------- */

/// A submodule's checked-out commit against the one its parent repository's index records —
/// the state characters of `git submodule status`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GitSubmoduleStatus {
    /// The checked-out commit is the recorded one (` `).
    Clean,
    /// Not initialised: never cloned, or not activated by `git submodule init` (`-`).
    Uninitialized,
    /// The checked-out commit differs from the recorded one (`+`).
    Modified,
    /// The parent's index holds conflict stages for the submodule (`U`).
    Conflict,
}

/// One node of a repository's submodule tree: a submodule of the repository, or of one of its
/// submodules, at any depth.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitSubmoduleNode {
    /// The submodule's name in `.gitmodules`, or its path when the file does not name it.
    pub name: String,
    /// The submodule's path relative to the repository that contains it.
    pub path: String,
    /// The same path relative to the root repository of the tree.
    pub full_relative_path: String,
    /// The submodule's working tree on disk.
    pub absolute_path: String,
    /// The working tree of the repository containing the submodule.
    pub parent_repo_path: String,
    /// The URL `.gitmodules` declares, when it declares one.
    pub url: Option<String>,
    /// The branch `.gitmodules` declares for `git submodule update --remote`, when it declares one.
    pub configured_branch: Option<String>,
    /// The branch checked out in the submodule, or `None` when its HEAD is detached.
    pub current_branch: Option<String>,
    /// The submodule's checked-out commit — or, when it is not initialised, the commit its parent
    /// records for it. All zeroes for a conflicted submodule, as git reports it.
    pub hash: String,
    pub status: GitSubmoduleStatus,
    /// Does the submodule's working tree have uncommitted changes, untracked files included?
    pub dirty: bool,
    /// The submodules of the submodule.
    pub children: Vec<GitSubmoduleNode>,
}

/* ---------- Log options ---------- */

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CommitOrdering {
    #[default]
    Date,
    AuthorDate,
    Topo,
}

/// Everything `loadCommits` needs, in the shape the TypeScript side sends it.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LogOptions {
    /// The branch heads to show, or `None` to show all refs.
    pub branches: Option<Vec<String>>,
    /// Only show commits whose author matches one of these names.
    pub authors: Option<Vec<String>>,
    pub max_commits: u32,
    /// Defaults to true: `git log --decorate` always names tags, so a caller that does not say
    /// otherwise must not lose them.
    #[serde(default = "default_true")]
    pub show_tags: bool,
    pub show_remote_branches: bool,
    pub show_remote_heads: bool,
    /// Skip the `refs/remotes/` scan in this load: the response carries the local refs (and the
    /// tags) only, and the caller follows up with a complete load. The remote pass dominates the
    /// scan time on repositories with many remote-tracking refs — a Gerrit one above all.
    pub defer_remote_refs: bool,
    pub include_commits_mentioned_by_reflogs: bool,
    pub only_follow_first_parent: bool,
    pub commit_ordering: CommitOrdering,
    pub remotes: Vec<String>,
    pub hide_remotes: Vec<String>,
    pub hide_branches: Vec<String>,
    /// Gerrit change refs allowed into the graph; `None` disables the Gerrit integration.
    pub gerrit_refs: Option<Vec<String>>,
    pub gerrit_show_change_refs: bool,
    /// Only show commits touching these repository-relative paths.
    pub filter_paths: Vec<String>,
    /// Skip the working-tree scan that produces the "Uncommitted Changes" row.
    pub defer_uncommitted_changes: bool,
    pub show_uncommitted_changes: bool,
    pub show_untracked_files: bool,
    /// Include commits that are only referenced by a tag.
    pub show_commits_only_referenced_by_tags: bool,
    /// Read the stash and splice its rows into the graph. Defaults to true: `git log` walks
    /// `refs/stash`, so a caller that does not say otherwise must not lose them.
    #[serde(default = "default_true")]
    pub show_stashes: bool,
    /// Apply `.mailmap` to author names and emails. The engine does not read mailmaps: when this
    /// is set and the work tree carries a `.mailmap`, the load is declined (`Unsupported`) so the
    /// CLI backend serves the mapped names.
    pub use_mailmap: bool,
}

/// The serde default of `LogOptions::show_tags`.
fn default_true() -> bool {
    true
}
