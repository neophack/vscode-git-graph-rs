//! Listing repository worktrees in-process.
//!
//! Replaces `git worktree list --porcelain` so the Worktree Widget opens without spawning `git`.

use std::path::{Component, Path, PathBuf};

use crate::error::{Result, ResultExt};
use crate::repository::Repo;
use crate::types::GitWorktree;

/// List the repository's main and linked worktrees in the same order and shape as
/// `git worktree list --porcelain` (main worktree first, then linked worktrees sorted by
/// administrative directory name).
pub fn list_worktrees(repo: &Repo) -> Result<Vec<GitWorktree>> {
    let git = repo.borrow();
    let zero_hash = "0".repeat(git.object_hash().len_in_hex());

    let main_repo = git
        .main_repo()
        .git_ctx("Could not resolve the main repository")?;
    let mut worktrees = Vec::new();

    if main_repo.is_bare() {
        worktrees.push(GitWorktree {
            path: normalize_worktree_path(main_repo.git_dir()),
            hash: String::new(),
            branch: None,
            is_main: true,
            detached: false,
            locked: false,
            prunable: false,
        });
    } else {
        let workdir = main_repo.workdir().unwrap_or_else(|| main_repo.git_dir());
        let (hash, branch, detached) = read_repo_head(&main_repo, &zero_hash);
        worktrees.push(GitWorktree {
            path: normalize_worktree_path(workdir),
            hash,
            branch,
            is_main: true,
            detached,
            locked: false,
            prunable: false,
        });
    }

    let proxies = git.worktrees().git_ctx("Could not enumerate worktrees")?;
    for proxy in proxies {
        let locked = proxy.is_locked();
        let prunable = proxy.is_prunable();
        let Ok(base) = proxy.base() else {
            continue;
        };
        let head_path = proxy.git_dir().join("HEAD");
        let (hash, branch, detached) = match read_head_file(&head_path, &git, &zero_hash) {
            Some(parsed) => parsed,
            None => match proxy.into_repo_with_possibly_inaccessible_worktree() {
                Ok(wt_repo) => read_repo_head(&wt_repo, &zero_hash),
                Err(_) => (zero_hash.clone(), None, false),
            },
        };
        worktrees.push(GitWorktree {
            path: normalize_worktree_path(&base),
            hash,
            branch,
            is_main: false,
            detached,
            locked,
            prunable,
        });
    }

    Ok(worktrees)
}

/// Read `(hash, branch, detached)` from an already-opened repository's `HEAD`.
fn read_repo_head(repo: &gix::Repository, zero_hash: &str) -> (String, Option<String>, bool) {
    let Ok(head) = repo.head() else {
        return (zero_hash.to_string(), None, false);
    };
    if let Some(referent) = head.referent_name() {
        let raw = String::from_utf8_lossy(referent.as_bstr().as_ref());
        let branch = raw.strip_prefix("refs/heads/").unwrap_or(&raw).to_string();
        let hash = repo
            .head_id()
            .ok()
            .map(|id| id.detach().to_string())
            .unwrap_or_else(|| zero_hash.to_string());
        (hash, Some(branch), false)
    } else if let Some(id) = head.id() {
        (id.detach().to_string(), None, true)
    } else {
        (zero_hash.to_string(), None, false)
    }
}

/// Fast path for linked worktrees: read `<common_dir>/worktrees/<id>/HEAD` directly and resolve
/// any symbolic branch target through the already-warm `git` handle, avoiding opening a fresh
/// `gix::Repository` per worktree.
fn read_head_file(
    head_path: &Path,
    git: &gix::Repository,
    zero_hash: &str,
) -> Option<(String, Option<String>, bool)> {
    let text = std::fs::read_to_string(head_path).ok()?;
    let trimmed = text.trim();
    if let Some(ref_target) = trimmed.strip_prefix("ref:") {
        let target = ref_target.trim();
        let branch = target
            .strip_prefix("refs/heads/")
            .unwrap_or(target)
            .to_string();
        let hash = git
            .try_find_reference(target)
            .ok()
            .flatten()
            .and_then(|mut reference| reference.peel_to_id().ok())
            .map(|id| id.detach().to_string())
            .unwrap_or_else(|| zero_hash.to_string());
        Some((hash, Some(branch), false))
    } else if !trimmed.is_empty() && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some((trimmed.to_ascii_lowercase(), None, true))
    } else {
        None
    }
}

/// Canonicalise a worktree path to its real long path (matching `git worktree list --porcelain`
/// on Windows, where temp paths may arrive in 8.3 short form) even when the worktree checkout
/// directory itself was deleted on disk (prunable worktree).
fn normalize_worktree_path(path: &Path) -> String {
    let resolved = match std::fs::canonicalize(path) {
        Ok(canon) => canon,
        Err(_) => canonicalize_existing_ancestor(path),
    };
    strip_windows_verbatim_prefix(&resolved)
}

fn canonicalize_existing_ancestor(path: &Path) -> PathBuf {
    let mut tail = Vec::new();
    let mut current = Some(path);
    while let Some(p) = current {
        if let Ok(canon) = std::fs::canonicalize(p) {
            let mut out = canon;
            for part in tail.into_iter().rev() {
                out.push(part);
            }
            return out;
        }
        match p.file_name() {
            Some(name) => {
                tail.push(name.to_os_string());
                current = p.parent();
            }
            None => break,
        }
    }
    // Lexical cleanup fallback when no ancestor could be canonicalised.
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn strip_windows_verbatim_prefix(path: &Path) -> String {
    let raw = path.to_string_lossy();
    #[cfg(windows)]
    {
        let stripped = if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            format!(r"\\{unc}")
        } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
            rest.to_string()
        } else {
            raw.into_owned()
        };
        // `git worktree list --porcelain` outputs forward slashes on Windows.
        stripped.replace('\\', "/")
    }
    #[cfg(not(windows))]
    {
        raw.into_owned()
    }
}
