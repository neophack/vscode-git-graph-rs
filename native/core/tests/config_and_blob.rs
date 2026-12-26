//! Configuration reads, file contents at a revision, and single-file diffs.

#[macro_use]
mod common;

use git_graph_core::repository::Repo;
use git_graph_core::{blob, config};

use common::TestRepo;

fn open(repo: &TestRepo) -> Repo {
    Repo::discover(repo.path()).expect("could not open the fixture repository")
}

#[test]
fn reads_the_identity_remotes_and_diff_tools() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "1\n", "first");
    repo.git(&["remote", "add", "origin", "https://example.invalid/one.git"]);
    repo.git(&[
        "remote",
        "add",
        "upstream",
        "https://example.invalid/two.git",
    ]);
    repo.git(&[
        "config",
        "remote.origin.pushurl",
        "git@example.invalid:one.git",
    ]);
    repo.git(&["config", "remote.pushdefault", "origin"]);
    repo.git(&["config", "diff.tool", "vscode"]);

    let engine = open(&repo);
    let snapshot = config::read_config(&engine).unwrap();

    assert_eq!(snapshot.user_name.as_deref(), Some("Test User"));
    assert_eq!(snapshot.user_email.as_deref(), Some("test@example.com"));
    assert_eq!(snapshot.push_default.as_deref(), Some("origin"));
    assert_eq!(snapshot.diff_tool.as_deref(), Some("vscode"));
    assert_eq!(snapshot.diff_gui_tool, None);

    // Remotes keep the order the config files declare them in.
    assert_eq!(snapshot.remotes.len(), 2);
    assert_eq!(snapshot.remotes[0].name, "origin");
    assert_eq!(
        snapshot.remotes[0].url.as_deref(),
        Some("https://example.invalid/one.git")
    );
    assert_eq!(
        snapshot.remotes[0].push_url.as_deref(),
        Some("git@example.invalid:one.git")
    );
    assert_eq!(snapshot.remotes[1].name, "upstream");
    assert_eq!(snapshot.remotes[1].push_url, None);
}

#[test]
fn reports_absent_configuration_as_none() {
    require_git!();
    let repo = TestRepo::new();
    // The fixture's own identity lives in the local config; undo it so nothing is set.
    repo.git(&["config", "--unset", "user.name"]);
    repo.git(&["config", "--unset", "user.email"]);

    // The machine running the test may have its own global and system configs; the engine must
    // see none of them for "absent" to be observable. Environment variables are process-wide, so
    // the override is taken under a lock and restored before returning.
    let _guard = ENV_LOCK.lock().unwrap();
    std::env::set_var("GIT_CONFIG_GLOBAL", repo.path().join("no-such-gitconfig"));
    std::env::set_var("GIT_CONFIG_NOSYSTEM", "1");

    let engine = open(&repo);
    let snapshot = config::read_config(&engine).unwrap();

    std::env::remove_var("GIT_CONFIG_GLOBAL");
    std::env::remove_var("GIT_CONFIG_NOSYSTEM");

    assert_eq!(snapshot.user_name, None);
    assert_eq!(snapshot.user_email, None);
    assert_eq!(snapshot.push_default, None);
    assert_eq!(snapshot.diff_tool, None);
    assert_eq!(snapshot.diff_gui_tool, None);
    assert!(snapshot.remotes.is_empty());
}

/// Serialises the tests that touch process-wide configuration environment variables.
static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[test]
fn resolves_remote_fields_independently_across_config_files() {
    require_git!();
    let repo = TestRepo::new();
    // The URL is local-only; the push URL for the very same remote exists only in a fake global
    // config. Each field must be resolved through its own local-over-global precedence, not both
    // taken from whichever config file's `[remote "origin"]` section is encountered first.
    repo.git(&["remote", "add", "origin", "https://example.invalid/one.git"]);

    let global_config = repo.path().join("fake-global-gitconfig");
    std::fs::write(
        &global_config,
        "[remote \"origin\"]\n\tpushurl = git@example.invalid:global-push.git\n",
    )
    .unwrap();

    let _guard = ENV_LOCK.lock().unwrap();
    std::env::set_var("GIT_CONFIG_GLOBAL", &global_config);
    std::env::set_var("GIT_CONFIG_NOSYSTEM", "1");

    let engine = open(&repo);
    let snapshot = config::read_config(&engine).unwrap();

    std::env::remove_var("GIT_CONFIG_GLOBAL");
    std::env::remove_var("GIT_CONFIG_NOSYSTEM");

    assert_eq!(snapshot.remotes.len(), 1);
    assert_eq!(
        snapshot.remotes[0].url.as_deref(),
        Some("https://example.invalid/one.git")
    );
    assert_eq!(
        snapshot.remotes[0].push_url.as_deref(),
        Some("git@example.invalid:global-push.git")
    );
}

#[test]
fn reads_a_text_file_at_a_revision() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "one\ntwo\n", "first");
    let hash = repo.commit_file("a.txt", "one\ntwo\nthree\n", "second");

    let engine = open(&repo);
    let file = blob::commit_file(&engine, &hash, "a.txt").unwrap();

    assert!(!file.binary);
    assert_eq!(file.contents.as_deref(), Some("one\ntwo\nthree\n"));
}

#[test]
fn reports_a_binary_file_as_binary() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.write("blob.bin", "text\0with a nul\n");
    let hash = repo.commit("add a binary file");

    let engine = open(&repo);
    let file = blob::commit_file(&engine, &hash, "blob.bin").unwrap();

    assert!(file.binary);
    assert_eq!(file.contents, None);
}

#[test]
fn a_missing_path_is_not_found() {
    require_git!();
    let mut repo = TestRepo::new();
    let hash = repo.commit_file("a.txt", "1\n", "first");

    let engine = open(&repo);
    let error = blob::commit_file(&engine, &hash, "no-such.txt").unwrap_err();

    assert_eq!(error.kind, git_graph_core::ErrorKind::NotFound);
}

/// Unlike `commit_file`, the raw-byte read hands a binary blob's bytes back instead of
/// discarding them - the hex/byte-level comparison views need the content precisely because
/// it is not text.
#[test]
fn commit_file_bytes_returns_binary_content_verbatim() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.write("blob.bin", "text\0with a nul\n");
    let hash = repo.commit("add a binary file");

    let engine = open(&repo);
    let bytes = blob::commit_file_bytes(&engine, &hash, "blob.bin").unwrap();

    assert_eq!(bytes.as_deref(), Some("text\0with a nul\n".as_bytes()));
}

/// A path absent from the commit's tree reads as `None`, not an error: it is how the missing
/// side of an added/deleted file materializes for the byte-level comparison views.
#[test]
fn commit_file_bytes_of_a_missing_path_is_none() {
    require_git!();
    let mut repo = TestRepo::new();
    let hash = repo.commit_file("a.txt", "1\n", "first");

    let engine = open(&repo);
    let bytes = blob::commit_file_bytes(&engine, &hash, "no-such.bin").unwrap();

    assert_eq!(bytes, None);
}

/// The staged copy's raw bytes, between "Modified" and "Staged" - the same content
/// `index_file` reports as binary without handing back.
#[test]
fn index_file_bytes_reads_the_staged_binary_copy() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "1\n", "first");
    repo.write("staged.bin", "one\0two\n");
    repo.git(&["add", "staged.bin"]);

    let engine = open(&repo);
    let bytes = blob::index_file_bytes(&engine, "staged.bin").unwrap();

    assert_eq!(bytes.as_deref(), Some("one\0two\n".as_bytes()));
    assert_eq!(
        blob::index_file_bytes(&engine, "no-such.bin").unwrap(),
        None
    );
}

#[test]
fn diffs_a_modified_file_against_its_parent() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "one\ntwo\n", "first");
    repo.commit_file("other.txt", "x\n", "untouched");
    let hash = repo.commit_file("a.txt", "one\nthree\n", "third");

    let engine = open(&repo);
    let diff = blob::commit_file_diff(&engine, &hash, "a.txt").unwrap();

    assert!(diff.contains("a.txt"));
    assert!(diff.contains("-two"));
    assert!(diff.contains("+three"));
}

#[test]
fn diffs_a_file_added_by_a_root_commit() {
    require_git!();
    let mut repo = TestRepo::new();
    let hash = repo.commit_file("a.txt", "one\n", "first");

    let engine = open(&repo);
    let diff = blob::commit_file_diff(&engine, &hash, "a.txt").unwrap();

    assert!(diff.contains("a.txt"));
    assert!(diff.contains("+one"));
}

#[test]
fn diffs_a_renamed_file_across_the_rename() {
    require_git!();
    let mut repo = TestRepo::new();
    let contents = (0..40).map(|n| format!("line {n}\n")).collect::<String>();
    repo.commit_file("original.txt", &contents, "first");
    repo.git(&["mv", "original.txt", "renamed.txt"]);
    repo.write("renamed.txt", &contents);
    let hash = repo.commit("rename it");

    let engine = open(&repo);
    let diff = blob::commit_file_diff(&engine, &hash, "renamed.txt").unwrap();

    assert!(!diff.is_empty());
    assert!(diff.contains("renamed.txt") || diff.contains("original.txt"));
}

#[test]
fn an_untouched_file_diffs_to_nothing() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "one\n", "first");
    let hash = repo.commit_file("b.txt", "two\n", "second");

    let engine = open(&repo);
    let diff = blob::commit_file_diff(&engine, &hash, "a.txt").unwrap();

    assert_eq!(diff, "");
}

#[test]
fn a_deleted_file_diffs_against_the_empty_side() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "one\n", "first");
    repo.remove("a.txt");
    let hash = repo.commit("remove it");

    let engine = open(&repo);
    let diff = blob::commit_file_diff(&engine, &hash, "a.txt").unwrap();

    assert!(diff.contains("a.txt"));
    assert!(diff.contains("-one"));
    assert!(diff.contains("/dev/null"));
}

/// A symlink (mode 120000) whose blob the engine stages directly, so the test does not depend on
/// the platform's symlink privileges: the object database stores it as a plain blob.
#[test]
fn reads_a_symlink_as_the_target_path_it_names() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "1\n", "first");
    let blob = repo
        .git_with_stdin(&["hash-object", "-w", "--stdin"], "target.txt\n")
        .trim()
        .to_string();
    repo.git(&[
        "update-index",
        "--add",
        "--cacheinfo",
        &format!("120000,{blob},link.txt"),
    ]);
    repo.git(&["commit", "--quiet", "--allow-empty", "-m", "add a symlink"]);
    let hash = repo.head();

    let engine = open(&repo);
    // `git show <rev>:<link>` prints the target path, which is the content a read answers with;
    // a mode test of `is_blob` alone reported the path as not in the commit at all.
    assert_eq!(
        repo.git(&["show", &format!("{hash}:link.txt")]),
        "target.txt\n"
    );
    let file = blob::commit_file(&engine, &hash, "link.txt").unwrap();
    assert_eq!(file.contents.as_deref(), Some("target.txt\n"));
    let bytes = blob::commit_file_bytes(&engine, &hash, "link.txt").unwrap();
    assert_eq!(bytes.as_deref(), Some("target.txt\n".as_bytes()));
}

/// A staged submodule (gitlink) has no blob to read: the same one-line summary
/// `index_file` reports, instead of a failed read of a commit id as if it were a blob.
#[test]
fn index_file_bytes_of_a_staged_submodule_is_its_subproject_line() {
    require_git!();
    let mut repo = TestRepo::new();
    let first = repo.commit_file("a.txt", "1\n", "first");
    repo.git(&[
        "update-index",
        "--add",
        "--cacheinfo",
        &format!("160000,{first},vendored"),
    ]);

    let engine = open(&repo);
    let bytes = blob::index_file_bytes(&engine, "vendored").unwrap();

    assert_eq!(
        bytes.as_deref(),
        Some(format!("Subproject commit {first}\n").as_bytes())
    );
}

/// A sparse file of `len` bytes (zeroes): the cheap way to stand a file larger than the read cap
/// on disk — `set_len` extends without writing, and the zero content compresses to nothing in
/// the object database.
fn sparse_file(repo: &TestRepo, path: &str, len: u64) {
    use std::io::Write;
    let full = repo.path().join(path);
    let mut file = std::fs::File::create(&full).expect("could not create the file");
    file.set_len(len).expect("could not extend the file");
    file.flush().expect("could not flush the file extension");
}

#[test]
fn a_blob_above_the_read_cap_is_refused_before_it_is_read() {
    require_git!();
    let mut repo = TestRepo::new();
    sparse_file(&repo, "huge.bin", 101 * 1024 * 1024);
    let hash = repo.commit("add a huge file");

    let engine = open(&repo);
    let error = blob::commit_file(&engine, &hash, "huge.bin").unwrap_err();

    assert!(
        error.to_string().contains("100 MiB"),
        "the read must refuse above the cap, with the limit named: {error}"
    );

    // The raw-bytes channel (the hex comparison views) and the staged copy are capped by the
    // same contract.
    let error = blob::commit_file_bytes(&engine, &hash, "huge.bin").unwrap_err();
    assert!(error.to_string().contains("100 MiB"), "{error}");
}

#[test]
fn a_working_tree_file_above_the_read_cap_is_refused_before_it_is_read() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "1", "first");
    sparse_file(&repo, "huge.txt", 101 * 1024 * 1024);

    let engine = open(&repo);
    let error = blob::working_tree_file(&engine, "huge.txt").unwrap_err();

    assert!(
        error.to_string().contains("100 MiB"),
        "the working-tree read must refuse above the cap, from the file's metadata: {error}"
    );

    // The same reader stays inside the working tree: a path that climbs out is refused rather
    // than read, whatever it names on disk.
    repo.write("outside.txt", "not part of the repository\n");
    let error = blob::working_tree_file(&engine, "../outside.txt").unwrap_err();
    assert!(error.to_string().contains("escapes"), "{error}");

    // `.git` internals are refused regardless of case.
    for git_path in [".git/HEAD", ".GIT/HEAD"] {
        let error = blob::working_tree_file(&engine, git_path).unwrap_err();
        assert!(
            !error.to_string().is_empty(),
            "expected working_tree_file to refuse {git_path}"
        );
    }

    // Symlinks pointing outside the working tree must never leak external file contents:
    // - A file symlink is read as its link target (matching Git's mode-120000 blob) rather than
    //   followed.
    // - A symlinked/junctioned parent directory redirecting outside the working tree is refused.
    let external_dir = tempfile::tempdir().expect("could not create external temp dir");
    let external_file = external_dir.path().join("secret.txt");
    std::fs::write(&external_file, "secret\n").unwrap();

    let file_link = repo.path().join("escape_link.txt");
    #[cfg(unix)]
    let file_link_result = std::os::unix::fs::symlink(&external_file, &file_link);
    #[cfg(windows)]
    let file_link_result = std::os::windows::fs::symlink_file(&external_file, &file_link);
    match file_link_result {
        Ok(()) => {
            let file = blob::working_tree_file(&engine, "escape_link.txt")
                .expect("working_tree_file should read a file symlink as its link target");
            assert!(!file.binary);
            assert_ne!(
                file.contents.as_deref(),
                Some("secret\n"),
                "working_tree_file must not follow a file symlink to read external contents"
            );
            assert!(
                file.contents
                    .as_deref()
                    .is_some_and(|target| target.contains("secret.txt")),
                "expected symlink target path, got: {:?}",
                file.contents
            );
        }
        Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {}
        Err(err) if cfg!(windows) && err.raw_os_error() == Some(1314) => {}
        Err(err) => panic!("could not create file symlink fixture: {err}"),
    }

    let dir_link = repo.path().join("escape_dir");
    if create_dir_link(external_dir.path(), &dir_link) {
        let error = blob::working_tree_file(&engine, "escape_dir/secret.txt").unwrap_err();
        assert!(
            error.to_string().contains("escapes"),
            "expected symlink escape error, got: {error}"
        );
        remove_dir_link(&dir_link);
    }

    let git_dir_link = repo.path().join("dotgit_link");
    if create_dir_link(&repo.path().join(".git"), &git_dir_link) {
        let error = blob::working_tree_file(&engine, "dotgit_link/HEAD").unwrap_err();
        assert!(
            error.to_string().contains("metadata"),
            "expected repository metadata error, got: {error}"
        );
        remove_dir_link(&git_dir_link);
    }
}

fn create_dir_link(target: &std::path::Path, link: &std::path::Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link)
            .expect("could not create directory symlink fixture");
        true
    }
    #[cfg(windows)]
    {
        match std::os::windows::fs::symlink_dir(target, link) {
            Ok(()) => true,
            Err(err)
                if err.kind() == std::io::ErrorKind::PermissionDenied
                    || err.raw_os_error() == Some(1314) =>
            {
                // Fall back to an NTFS directory junction, which works without elevated symlink
                // privileges so parent-directory escape rejection is exercised on unprivileged
                // Windows machines too.
                std::process::Command::new("cmd")
                    .args(["/C", "mklink", "/J"])
                    .arg(link)
                    .arg(target)
                    .output()
                    .is_ok_and(|out| out.status.success())
            }
            Err(err) => panic!("could not create directory symlink fixture: {err}"),
        }
    }
}

fn remove_dir_link(link: &std::path::Path) {
    #[cfg(unix)]
    let _ = std::fs::remove_file(link);
    #[cfg(windows)]
    let _ = std::fs::remove_dir(link);
}

#[test]
fn a_large_blob_above_the_diff_cap_is_reported_as_binary_from_its_header() {
    require_git!();
    let mut repo = TestRepo::new();
    sparse_file(&repo, "huge.bin", 33 * 1024 * 1024);
    repo.commit("add huge binary");
    sparse_file(&repo, "huge.bin", 34 * 1024 * 1024);
    let second = repo.commit("grow huge binary");

    let engine = open(&repo);

    // Line counts treat anything above 16 MiB as binary directly from the object header.
    let counts = git_graph_core::diff::line_counts(&engine, None, &second, &["huge.bin".into()])
        .expect("line_counts must succeed on oversized blobs");
    let entry = counts.get("huge.bin").copied().unwrap_or_default();
    assert_eq!(entry.additions, None);
    assert_eq!(entry.deletions, None);

    // Single-file unified diff reports binary directly from the header above 32 MiB so the
    // comparison view falls back to the streaming hex viewer without inflating the blob.
    let diff = blob::commit_file_diff(&engine, &second, "huge.bin")
        .expect("commit_file_diff must succeed on oversized blobs");
    assert!(
        diff.contains("Binary files a/huge.bin and b/huge.bin differ"),
        "expected binary diff marker, got:\n{diff}"
    );
}

#[test]
fn large_blob_rename_matches_exact_oid_and_skips_fuzzy_similarity() {
    require_git!();
    let mut repo = TestRepo::new();
    sparse_file(&repo, "a.bin", 20 * 1024 * 1024);
    repo.commit("add 20 MiB file");

    std::fs::rename(repo.path().join("a.bin"), repo.path().join("b.bin")).unwrap();
    let exact_rename = repo.commit("exact rename of 20 MiB file");

    std::fs::remove_file(repo.path().join("b.bin")).unwrap();
    sparse_file(&repo, "c.bin", 20 * 1024 * 1024 + 4096);
    let replaced = repo.commit("delete 20 MiB file and add different 20 MiB file");

    let engine = open(&repo);

    let changes = git_graph_core::diff::diff_commit(&engine, &exact_rename).unwrap();
    assert_eq!(changes.len(), 1);
    assert_eq!(
        changes[0].kind,
        git_graph_core::types::GitFileStatus::Renamed
    );
    assert_eq!(changes[0].old_file_path, "a.bin");
    assert_eq!(changes[0].new_file_path, "b.bin");

    let replaced_changes = git_graph_core::diff::diff_commit(&engine, &replaced).unwrap();
    assert_eq!(replaced_changes.len(), 2);
    assert!(
        replaced_changes.iter().any(|c| c.old_file_path == "b.bin"
            && c.kind == git_graph_core::types::GitFileStatus::Deleted),
        "expected b.bin to stay Deleted without fuzzy rename inflation: {replaced_changes:?}"
    );
    assert!(
        replaced_changes
            .iter()
            .any(|c| c.new_file_path == "c.bin"
                && c.kind == git_graph_core::types::GitFileStatus::Added),
        "expected c.bin to stay Added without fuzzy rename inflation: {replaced_changes:?}"
    );
}

#[test]
fn submodules_at_does_not_cache_a_closed_repository() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "1\n", "first");
    let path = repo.path().to_string_lossy().into_owned();

    git_graph_core::repository::RepoManager::global().close(&path);
    let subs = config::submodules_at(&path).unwrap();
    assert!(subs.is_empty());
    assert!(
        git_graph_core::repository::RepoManager::global()
            .get_if_open(&path)
            .is_none(),
        "submodules_at must not pin a closed repository in RepoManager"
    );
}
