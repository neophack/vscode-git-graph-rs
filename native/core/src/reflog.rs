//! Reading a reference's reflog in-process.
//!
//! Replaces the two sequential child processes (`git reflog show` + `git cat-file --batch-check`)
//! that the Reflog Widget previously spawned on every open and page refresh.

use crate::error::{Error, Result};
use crate::repository::Repo;
use crate::types::{GitReflogData, GitReflogEntry};

/// Read up to `limit` newest-first reflog entries for `ref_name` (e.g. `HEAD` or `main`).
///
/// Mirrors `git reflog show <ref> --format=... --date=unix -n <limit+1> --`:
/// - Selectors are indexed sequentially (`<ref>@{0}`, `<ref>@{1}`, …) across the emitted entries.
/// - Entries whose target object no longer exists in the ODB are omitted (the same behavior as
///   `git reflog show`), so every returned entry resolves in the ODB and carries `dangling: false`.
/// - Complex revspecs or unresolved names return `Unsupported` so the CLI fallback produces Git's
///   exact error message.
pub fn read_reflog(repo: &Repo, ref_name: &str, limit: usize) -> Result<GitReflogData> {
    if ref_name.is_empty() || ref_name.starts_with('-') {
        return Err(Error::invalid_argument(format!(
            "Invalid reflog reference name: {ref_name}"
        )));
    }
    let git = repo.borrow();
    let Ok(Some(mut reference)) = git.try_find_reference(ref_name) else {
        return Err(Error::unsupported(format!(
            "Reflog reference '{ref_name}' is not a direct reference"
        )));
    };

    let mut entries = Vec::with_capacity(limit.min(256));
    let mut more_available = false;

    let mut platform = reference.log_iter();
    match platform.rev() {
        Ok(Some(iter)) => {
            for item in iter {
                let Ok(line) = item else { break };
                let oid = line.new_oid;
                if oid.is_null() {
                    continue;
                }
                // `git reflog show` omits entries whose object is missing from the ODB.
                if git.find_header(oid).is_err() {
                    continue;
                }
                if entries.len() >= limit {
                    more_available = true;
                    break;
                }
                let hash = oid.to_string();
                let abbrev_hash = hash[..7.min(hash.len())].to_string();
                let index = entries.len();
                let date = line.signature.time.seconds;
                let message = String::from_utf8_lossy(line.message.as_ref())
                    .trim_end_matches(['\r', '\n'])
                    .to_string();
                entries.push(GitReflogEntry {
                    hash,
                    abbrev_hash,
                    selector: format!("{ref_name}@{{{index}}}"),
                    date,
                    message,
                    dangling: false,
                });
            }
        }
        Ok(None) => {
            // If the reference itself is unborn (e.g. HEAD with no commits yet), defer to CLI so
            // it reports Git's standard error message; otherwise an existing ref without a reflog
            // file simply has zero entries.
            if reference.peel_to_id().is_err() {
                return Err(Error::unsupported(format!(
                    "Reference '{ref_name}' has no reflog and no resolved commit"
                )));
            }
        }
        Err(error) => {
            return Err(Error::unsupported(format!(
                "Could not read reflog for '{ref_name}': {error}"
            )));
        }
    }

    Ok(GitReflogData {
        entries,
        more_available,
    })
}
