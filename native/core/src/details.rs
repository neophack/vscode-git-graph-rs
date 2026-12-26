//! The Commit Details view: one commit in full, with the files it changed.

use std::collections::BTreeMap;
use std::ops::Deref;

use crate::diff;
use crate::error::{Error, Result, ResultExt};
use crate::repository::Repo;
use crate::text::CommitEncoding;
use crate::types::{
    GitCommitDetails, GitCommitStash, GitCommitSummary, GitFileStatus, GitSignature,
    GitSignatureStatus, GitTagDetails, UNCOMMITTED,
};

/// Read a commit in full, including the file statuses of the diff against its first parent.
///
/// The per-file line counts are deliberately **not** computed here: each one reads two blobs,
/// which on a commit touching thousands of files dominates the load. They arrive separately, for
/// the paths the view asks about, through [`crate::diff::line_counts`].
pub fn commit_details(repo: &Repo, hash: &str) -> Result<GitCommitDetails> {
    // A replaced commit's parents and tree are the replacement's in git; see
    // `Repo::uses_replace_refs` for why the engine cannot show them.
    repo.reject_replace_refs()?;
    let git = repo.borrow();
    let commit = crate::repository::resolve_commit_object_in(&git, hash)?;
    let (mut details, first_parent) = commit_details_from_commit(&git, &commit)?;
    details.file_changes = diff::diff_commits_in(repo, &git, first_parent, commit.id)?;
    Ok(details)
}

/// Read the commit's own fields, without touching its diff.
pub fn commit_details_base(repo: &Repo, hash: &str) -> Result<GitCommitDetails> {
    let git = repo.borrow();
    let commit = crate::repository::resolve_commit_object_in(&git, hash)?;
    Ok(commit_details_from_commit(&git, &commit)?.0)
}

fn commit_details_from_commit(
    git: &gix::Repository,
    commit: &gix::Commit<'_>,
) -> Result<(GitCommitDetails, Option<gix::ObjectId>)> {
    let decoded = commit.decode().git_ctx("Could not decode the commit")?;
    let author = decoded
        .author()
        .git_ctx("Could not decode the commit author")?;
    let committer = decoded
        .committer()
        .git_ctx("Could not decode the commit committer")?;
    let encoding = CommitEncoding::from_decoded(&decoded);
    let parent_ids = crate::repository::Shallow::of(git).parents_from_decoded(&commit.id, &decoded);
    let first_parent = parent_ids.first().copied();

    Ok((
        GitCommitDetails {
            hash: commit.id.to_string(),
            parents: parent_ids.iter().map(ToString::to_string).collect(),
            author: encoding.decode(author.name),
            author_email: encoding.decode(author.email),
            author_date: author.time().map(|time| time.seconds).unwrap_or(0),
            committer: encoding.decode(committer.name),
            committer_email: encoding.decode(committer.email),
            committer_date: committer.time().map(|time| time.seconds).unwrap_or(0),
            signature: read_signature(commit),
            // Trimmed as the CLI backend trims `%B`, so the trailing newline every message carries
            // does not reach the view from one backend only.
            body: encoding.decode(decoded.message).trim().to_string(),
            file_changes: Vec::new(),
        },
        first_parent,
    ))
}

/// The details of a stash entry.
///
/// A stash is diffed against the commit it was taken from rather than against its own first
/// parent, and — when it was taken with `--include-untracked` — the files recorded in its third
/// parent are appended as untracked rather than as added. As with a plain commit, the line counts
/// are left for [`crate::diff::line_counts`], called with the stash's base as `from`.
pub fn stash_details(repo: &Repo, hash: &str, stash: &GitCommitStash) -> Result<GitCommitDetails> {
    repo.reject_replace_refs()?;
    let git = repo.borrow();
    let stash_commit = crate::repository::resolve_commit_object_in(&git, hash)?;
    let (mut details, _) = commit_details_from_commit(&git, &stash_commit)?;

    let base = crate::repository::resolve_commit_in(&git, &stash.base_hash)?;
    details.file_changes = diff::diff_commits_in(repo, &git, Some(base), stash_commit.id)?;

    if let Some(untracked) = &stash.untracked_files_hash {
        // The untracked-files commit holds them as a tree of its own, so they appear as additions
        // against the empty tree.
        if let Ok(untracked_id) = crate::repository::resolve_commit_in(&git, untracked) {
            for mut change in diff::diff_commits_in(repo, &git, None, untracked_id)? {
                if change.kind == GitFileStatus::Added {
                    change.kind = GitFileStatus::Untracked;
                    details.file_changes.push(change);
                }
            }
        }
    }

    Ok(details)
}

/// The details of the "Uncommitted Changes" row.
///
/// There is no commit to read, so every field but the file list is empty — which is what the view
/// renders for it.
pub fn uncommitted_details(repo: &Repo) -> Result<GitCommitDetails> {
    Ok(GitCommitDetails {
        hash: UNCOMMITTED.to_string(),
        parents: Vec::new(),
        author: String::new(),
        author_email: String::new(),
        author_date: 0,
        committer: String::new(),
        committer_email: String::new(),
        committer_date: 0,
        signature: None,
        body: String::new(),
        file_changes: crate::status::uncommitted_changes(repo)?,
    })
}

/// Report whether a commit carries a signature.
///
/// ### Deviation
///
/// The engine reports signature presence but leaves verification to the host's Git CLI, which has
/// access to the user's GPG/SSH keyring. The status is therefore `E` ("cannot be checked") here;
/// the host replaces it with Git's verified status when a CLI is available.
fn read_signature(commit: &gix::Commit<'_>) -> Option<GitSignature> {
    let (_signature, _signed_data) = commit.signature().ok().flatten()?;
    Some(unverified_signature())
}

/// The signature record for "a signature is present but was not checked", shared by commits and
/// tags. See [`read_signature`] for why the engine never reports it as valid.
fn unverified_signature() -> GitSignature {
    GitSignature {
        key: String::new(),
        signer: String::new(),
        status: GitSignatureStatus::CannotBeChecked,
    }
}

/* ---------- On-demand commit reads ---------- */

/// The full commit message of each of the given commits, keyed by hash.
///
/// The commit list only carries subjects (full bodies would dominate its output size on a large
/// repository), so the bodies are read when they are actually displayed — one engine call for the
/// whole batch, where the original spawned `git log --no-walk` and parsed separator-delimited
/// records.
///
/// A hash that does not resolve fails the whole call, matching `git log --no-walk <bad-hash>`.
pub fn commit_bodies(repo: &Repo, hashes: &[String]) -> Result<BTreeMap<String, String>> {
    // The bodies git shows run through the replacement objects the engine cannot apply (see
    // `Repo::uses_replace_refs`).
    repo.reject_replace_refs()?;
    let git = repo.borrow();
    let mut bodies = BTreeMap::new();
    for hash in hashes {
        let commit = crate::repository::resolve_commit_object_in(&git, hash)?;
        let decoded = commit.decode().git_ctx("Could not decode the commit")?;
        // git's `%B` ends with the message's trailing newline, which the caller strips; strip it
        // here so the two spellings of "the body" agree byte for byte.
        let body = CommitEncoding::from_decoded(&decoded).decode(decoded.message);
        bodies.insert(commit.id.to_string(), strip_one_newline(body));
    }
    Ok(bodies)
}

/// The subject of one commit, whitespace-normalised the way the original extension normalised
/// `git log --format=%s` output (trimmed, runs of whitespace collapsed to one space).
pub fn commit_subject(repo: &Repo, hash: &str) -> Result<String> {
    // The same replacement-objects refusal as [`commit_details`], whose subject this serves.
    repo.reject_replace_refs()?;
    let git = repo.borrow();
    let commit = crate::repository::resolve_commit_object_in(&git, hash)?;
    let decoded = commit.decode().git_ctx("Could not decode the commit")?;
    let encoding = CommitEncoding::from_decoded(&decoded);
    Ok(collapse_whitespace(crate::text::commit_subject_from_bytes(
        decoded.message,
        &encoding,
    )))
}

/// The summary of each of the given commits (author, email, author date, full message), keyed by
/// hash — what the Commit Comparison View titles its two sides with.
pub fn commit_summaries(
    repo: &Repo,
    hashes: &[String],
) -> Result<BTreeMap<String, GitCommitSummary>> {
    // The same replacement-objects refusal as [`commit_details`], whose commits these summarise.
    repo.reject_replace_refs()?;
    let git = repo.borrow();
    let mut summaries = BTreeMap::new();
    for hash in hashes {
        let commit = crate::repository::resolve_commit_object_in(&git, hash)?;
        let decoded = commit.decode().git_ctx("Could not decode the commit")?;
        let author = decoded
            .author()
            .git_ctx("Could not decode the commit author")?;
        let encoding = CommitEncoding::from_decoded(&decoded);
        let message = encoding.decode_cow(decoded.message);
        let hash_str = commit.id.to_string();
        let summary = GitCommitSummary {
            hash: hash_str.clone(),
            author: encoding.decode(author.name),
            email: encoding.decode(author.email),
            date: author.time().map(|time| time.seconds).unwrap_or(0),
            // `git show --format=%B` output is trimmed before use.
            message: message.trim().to_string(),
        };
        summaries.insert(hash_str, summary);
    }
    Ok(summaries)
}

/* ---------- Tag details ---------- */

/// A tag in full, for the Tag Details dialogue.
///
/// An annotated tag is read from its tag object (tagger, message, signature presence). A
/// lightweight tag has none of those: the hash is the tagged commit and the message is the
/// commit's — the fields `for-each-ref` fills in for a ref that points straight at a commit.
///
/// ### Deviation
///
/// As with commit signatures, a tag signature is reported as present but unverified (`E`) rather
/// than verified.
pub fn tag_details(repo: &Repo, tag_name: &str) -> Result<GitTagDetails> {
    repo.reject_replace_refs()?;
    if !is_safe_tag_name(tag_name) {
        return Err(Error::invalid_argument(format!(
            "Invalid tag name was provided: {tag_name}"
        )));
    }

    let git = repo.borrow();
    let full_name = format!("refs/tags/{tag_name}");
    let reference = git
        .find_reference(full_name.as_str())
        .map_err(|_| Error::not_found(format!("Could not find the tag {tag_name}")))?;
    // The ref's own target, unpeeled: an annotated tag names its tag object here, a lightweight
    // tag its commit, which is whose hash `for-each-ref %(objectname)` reports.
    let id = match reference.target() {
        gix::refs::TargetRef::Object(id) => id.to_owned(),
        gix::refs::TargetRef::Symbolic(_) => {
            return Err(Error::not_found(format!("The tag {tag_name} is symbolic")))
        }
    };

    let object = git
        .find_object(id)
        .git_ctx("Could not read the tagged object")?;
    let not_a_tag = || {
        Error::not_found(format!(
            "The tag {tag_name} does not point at a tag or a commit"
        ))
    };
    match object.kind {
        gix::object::Kind::Tag => {
            let tag = object.try_into_tag().map_err(|_| not_a_tag())?;
            let tag = tag.decode().git_ctx("Could not decode the tag object")?;
            let tagger = tag
                .tagger
                .map(|raw| gix::actor::SignatureRef::from_bytes(raw.deref()))
                .transpose()
                .map_err(|e| Error::git(format!("Could not decode the tagger: {e}")))?;
            Ok(GitTagDetails {
                hash: id.to_string(),
                tagger_name: tagger.map(|t| t.name.to_string()).unwrap_or_default(),
                tagger_email: tagger.map(|t| t.email.to_string()).unwrap_or_default(),
                tagger_date: tagger.map(|t| t.seconds()).unwrap_or(0),
                // The decoded message excludes the signature, which is what the message the
                // dialogue shows must exclude.
                message: strip_trailing_blank_lines(tag.message.to_string()),
                signature: tag.signature.map(|_| unverified_signature()),
            })
        }
        gix::object::Kind::Commit => {
            // A lightweight tag has no tag object: the fields `for-each-ref` fills in for a ref
            // that points straight at a commit are the commit's own — re-encoded the way
            // `for-each-ref` prints them, which converts a non-UTF-8 `encoding` header
            // (see `CommitEncoding`).
            let commit = object.try_into_commit().map_err(|_| not_a_tag())?;
            let message = CommitEncoding::of(&commit).decode(
                commit
                    .message_raw()
                    .git_ctx("Could not decode the commit message")?,
            );
            Ok(GitTagDetails {
                hash: id.to_string(),
                tagger_name: String::new(),
                tagger_email: String::new(),
                tagger_date: 0,
                message: strip_trailing_blank_lines(message),
                signature: None,
            })
        }
        // A lightweight tag of a tree or a blob: `for-each-ref` reports the object's hash and no
        // message, which is all the dialogue has to show.
        _ => Ok(GitTagDetails {
            hash: id.to_string(),
            tagger_name: String::new(),
            tagger_email: String::new(),
            tagger_date: 0,
            message: String::new(),
            signature: None,
        }),
    }
}

/// A tag name is the part of a refname below `refs/tags/`, and follows git's own
/// `check-ref-format` rules — which *allow* slashes (hierarchical names like `release/v1`), while
/// rejecting empty or dot-led components, `..`, `.lock` endings, the reserved characters, and a
/// leading `-` (which the caller could mistake for an option).
fn is_safe_tag_name(name: &str) -> bool {
    fn bad_component(component: &str) -> bool {
        component.is_empty() || component.starts_with('.') || component.ends_with(".lock")
    }
    !name.is_empty()
        && !name.starts_with('-')
        && !name.starts_with('/')
        && !name.ends_with('/')
        && !name.ends_with('.')
        && !name.contains("..")
        && !name.contains("@{")
        && !name.contains('\\')
        && !name.bytes().any(|b| {
            b < 0x20
                || b == 0x7f
                || b == b' '
                || b == b'~'
                || b == b'^'
                || b == b':'
                || b == b'?'
                || b == b'['
                || b == b'*'
        })
        && !name.split('/').any(bad_component)
}

fn strip_one_newline(mut body: String) -> String {
    // Only the final line break goes, exactly as the original's `replace(/\n$/, '')`; a `\r\n`
    // ending keeps its `\r`, as it did there.
    if body.ends_with('\n') {
        body.pop();
    }
    body
}

/// Remove the trailing blank lines of a message, as the original's tag-details parsing did before
/// handing the message to the dialogue.
fn strip_trailing_blank_lines(message: String) -> String {
    // Split the way the original's `EOL_REGEX` (`\r\n|\r|\n`) splits, drop the trailing empty
    // lines, and re-join with plain newlines.
    let mut lines: Vec<&str> = message
        .split("\r\n")
        .flat_map(|line| line.split('\n'))
        .flat_map(|line| line.split('\r'))
        .collect();
    while lines.last() == Some(&"") {
        lines.pop();
    }
    lines.join("\n")
}

/// Trim and collapse every run of whitespace into a single space.
fn collapse_whitespace(text: String) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}
