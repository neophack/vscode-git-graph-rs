//! The assembled graph, the file lists, and the working tree state.

#[macro_use]
mod common;

use git_graph_core::types::{GitFileStatus, LogOptions, RefReadOptions, UNCOMMITTED};
use git_graph_core::{details, diff, graph, repository::Repo, stash, status};

use common::TestRepo;

fn open(repo: &TestRepo) -> Repo {
    Repo::discover(repo.path()).expect("could not open the fixture repository")
}

/// The options a default view load sends. The fields set here are the ones whose serde default
/// (`showTags`, `showStashes`) differs from the derived Rust default, so the helper reads what
/// the wire sends when the caller leaves them at their defaults.
fn view_options(max_commits: u32) -> LogOptions {
    LogOptions {
        max_commits,
        show_tags: true,
        show_stashes: true,
        show_remote_branches: true,
        show_uncommitted_changes: true,
        show_untracked_files: true,
        ..Default::default()
    }
}

#[test]
fn assembles_a_graph_with_its_branch_and_tag_labels() {
    require_git!();
    let mut repo = TestRepo::new();
    let first = repo.commit_file("a.txt", "1", "first");
    repo.git(&["tag", "v1.0"]);
    repo.git(&["checkout", "--quiet", "-b", "feature"]);
    let second = repo.commit_file("b.txt", "2", "second");

    let engine = open(&repo);
    let data = graph::load_commits(&engine, &view_options(100)).unwrap();

    assert_eq!(data.head.as_deref(), Some(second.as_str()));
    assert!(!data.more_commits_available);
    assert_eq!(data.tags, vec!["v1.0"]);

    let newest = data.commits.iter().find(|c| c.hash == second).unwrap();
    assert_eq!(newest.heads, vec!["feature"]);

    let oldest = data.commits.iter().find(|c| c.hash == first).unwrap();
    assert_eq!(oldest.heads, vec!["main"]);
    assert_eq!(oldest.tags.len(), 1);
    assert_eq!(oldest.tags[0].name, "v1.0");
    assert!(!oldest.tags[0].annotated);
}

#[test]
fn reports_when_more_commits_are_available() {
    require_git!();
    let mut repo = TestRepo::new();
    for index in 0..10 {
        repo.commit_file("a.txt", &index.to_string(), &format!("commit {index}"));
    }

    let engine = open(&repo);

    let data = graph::load_commits(&engine, &view_options(4)).unwrap();
    assert_eq!(
        data.commits.len(),
        4,
        "the extra look-ahead commit must not be returned"
    );
    assert!(data.more_commits_available);

    let data = graph::load_commits(&engine, &view_options(50)).unwrap();
    assert_eq!(data.commits.len(), 10);
    assert!(!data.more_commits_available);
}

#[test]
fn keeps_the_injected_gerrit_change_commits_on_the_page() {
    require_git!();
    let mut repo = TestRepo::new();
    let base = repo.commit_file("a.txt", "0", "base");
    // An old change: its patchset was uploaded right after the base commit, long before the
    // branch moved on
    repo.git(&["checkout", "--quiet", "-b", "change"]);
    let patchset = repo.commit_file("c.txt", "change", "old change");
    repo.git(&["checkout", "--quiet", "main"]);
    for index in 1..=10 {
        repo.commit_file("a.txt", &index.to_string(), &format!("commit {index}"));
    }
    repo.git(&["branch", "--quiet", "-D", "change"]);
    repo.update_ref("refs/remotes/origin/changes/45/12345/1", &patchset);

    let engine = open(&repo);
    let change_ref = "refs/remotes/origin/changes/45/12345/1".to_string();

    // A page of 4 holds the 4 newest branch commits: the change's patchset is older than all of
    // them, so the page cut would drop it — and with it the badge the fetch limit promised
    let mut options = view_options(4);
    options.gerrit_refs = Some(vec![change_ref.clone()]);
    let data = graph::load_commits(&engine, &options).unwrap();
    assert!(data.more_commits_available);
    let hashes: Vec<&str> = data.commits.iter().map(|c| c.hash.as_str()).collect();
    assert_eq!(
        hashes.len(),
        5,
        "the pinned patchset rides along the page of 4"
    );
    assert_eq!(
        hashes[4], patchset,
        "the pinned patchset sits below every newer commit"
    );
    assert!(!hashes.contains(&base.as_str()));

    // A page holding the change's patchset anyway neither duplicates nor moves it
    let mut options = view_options(50);
    options.gerrit_refs = Some(vec![change_ref]);
    let data = graph::load_commits(&engine, &options).unwrap();
    let hashes: Vec<&str> = data.commits.iter().map(|c| c.hash.as_str()).collect();
    assert_eq!(hashes.len(), 12);
    assert_eq!(hashes.iter().filter(|h| **h == patchset).count(), 1);
    assert_eq!(hashes[10], patchset);
    assert_eq!(hashes[11], base);
}

#[test]
fn declines_graphs_that_include_reflog_commits() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "first", "first");

    let engine = open(&repo);
    let mut options = view_options(100);
    options.include_commits_mentioned_by_reflogs = true;

    let error = graph::load_commits(&engine, &options).unwrap_err();
    assert_eq!(error.kind, git_graph_core::ErrorKind::Unsupported);
}

#[test]
fn allows_branch_filtered_graphs_with_reflog_option() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "first", "first");

    let engine = open(&repo);
    let mut options = view_options(100);
    options.branches = Some(vec!["main".to_string()]);
    options.include_commits_mentioned_by_reflogs = true;

    let data = graph::load_commits(&engine, &options).unwrap();
    assert_eq!(data.commits.len(), 1);
}

#[test]
fn declines_mailmapped_graphs_only_when_a_mailmap_exists() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "first", "first");

    let engine = open(&repo);

    // The option alone changes nothing: without a `.mailmap` there is nothing to apply, so the
    // page is served exactly as it is without it.
    let mut options = view_options(100);
    options.use_mailmap = true;
    let data = graph::load_commits(&engine, &options).unwrap();
    assert_eq!(
        data.commits.len(),
        graph::load_commits(&engine, &view_options(100))
            .unwrap()
            .commits
            .len()
    );

    repo.write(
        ".mailmap",
        "Proper Name <proper@example.com> <first@example.com>\n",
    );
    let error = graph::load_commits(&engine, &options).unwrap_err();
    assert_eq!(error.kind, git_graph_core::ErrorKind::Unsupported);

    // Without the option the engine serves the graph, as it always has.
    graph::load_commits(&engine, &view_options(100)).unwrap();
}

#[test]
fn adds_an_uncommitted_changes_row_above_head() {
    require_git!();
    let mut repo = TestRepo::new();
    let head = repo.commit_file("a.txt", "1", "first");

    let engine = open(&repo);

    // Nothing uncommitted: no row.
    let data = graph::load_commits(&engine, &view_options(100)).unwrap();
    assert!(data.commits.iter().all(|commit| commit.hash != UNCOMMITTED));

    repo.write("a.txt", "changed");
    repo.write("untracked.txt", "new");

    let data = graph::load_commits(&engine, &view_options(100)).unwrap();
    let row = &data.commits[0];
    assert_eq!(row.hash, UNCOMMITTED);
    assert_eq!(row.message, "Uncommitted Changes (2)");
    // The row hangs off HEAD, which is what connects it to the rest of the graph.
    assert_eq!(row.parents, vec![head]);
}

#[test]
fn skips_the_uncommitted_row_when_the_view_defers_it() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "1", "first");
    repo.write("a.txt", "changed");

    let engine = open(&repo);
    let options = LogOptions {
        defer_uncommitted_changes: true,
        ..view_options(100)
    };
    let data = graph::load_commits(&engine, &options).unwrap();

    // Deferring lets the graph render before the working tree has been scanned.
    assert!(data.commits.iter().all(|commit| commit.hash != UNCOMMITTED));
}

#[test]
fn skips_the_stash_rows_when_the_view_hides_stashes() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "1", "first");
    // The stash hangs off a commit that no branch will point at afterwards, so the disabled load
    // differs in both of the places stashes reach: the row spliced into the page, and the base
    // the walk starts from.
    repo.git(&["checkout", "--quiet", "-b", "temp"]);
    let base = repo.commit_file("b.txt", "2", "only on temp");
    repo.write("a.txt", "stashed");
    repo.git(&["stash", "push", "--quiet", "-m", "the stashed work"]);
    repo.git(&["checkout", "--quiet", "main"]);
    repo.git(&["branch", "--quiet", "-D", "temp"]);

    let engine = open(&repo);

    let shown = graph::load_commits(&engine, &view_options(100)).unwrap();
    assert!(shown.commits.iter().any(|commit| commit.stash.is_some()));
    assert!(shown.commits.iter().any(|commit| commit.hash == base));

    let mut options = view_options(100);
    options.show_stashes = false;
    let hidden = graph::load_commits(&engine, &options).unwrap();
    assert!(
        hidden.commits.iter().all(|commit| commit.stash.is_none()),
        "no stash row may be spliced in with showStashes disabled"
    );
    assert!(
        !hidden.commits.iter().any(|commit| commit.hash == base),
        "the stash's base is not a walk tip with showStashes disabled"
    );
}

#[test]
fn a_stash_does_not_resurrect_a_hidden_branch_under_a_branch_filter() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "1", "first");
    repo.git(&["checkout", "--quiet", "-b", "qa"]);
    let qa_tip = repo.commit_file("c.txt", "3", "qa work");
    // The stash is taken on "dev", a branch the filter below keeps out of the view — its base
    // commit sits outside the filtered history, exactly where issue #18 leaked it back in.
    repo.git(&["checkout", "--quiet", "main"]);
    repo.git(&["checkout", "--quiet", "-b", "dev"]);
    let dev_tip = repo.commit_file("b.txt", "2", "dev work");
    repo.write("a.txt", "stashed on dev");
    repo.git(&["stash", "push", "--quiet", "-m", "stashed on dev"]);
    let stash_hash = repo.rev_parse("refs/stash");
    repo.git(&["checkout", "--quiet", "qa"]);

    let engine = open(&repo);

    let mut options = view_options(100);
    options.branches = Some(vec!["qa".to_string()]);
    let filtered = graph::load_commits(&engine, &options).unwrap();
    let hashes: Vec<&str> = filtered.commits.iter().map(|c| c.hash.as_str()).collect();
    assert!(hashes.contains(&qa_tip.as_str()));
    assert!(
        !hashes.contains(&dev_tip.as_str()),
        "the stash taken on dev must not drag dev's history into a filtered graph"
    );
    assert!(
        !hashes.contains(&stash_hash.as_str()),
        "a stash whose base is outside the filtered history has no row"
    );
    assert!(
        filtered.commits.iter().all(|commit| commit.stash.is_none()),
        "no stash may be marked on a filtered page"
    );

    // A base the filter keeps on screen still gains its stash row, hanging off the commit the
    // stash was taken from.
    let mut options = view_options(100);
    options.branches = Some(vec!["dev".to_string()]);
    let dev_only = graph::load_commits(&engine, &options).unwrap();
    assert!(dev_only.commits.iter().any(|commit| commit.hash == dev_tip));
    assert!(
        dev_only.commits.iter().any(|commit| commit.stash.is_some()),
        "a stash whose base is in the filtered history is still spliced in"
    );
}

#[test]
fn declines_a_branch_filter_given_as_a_glob_pattern() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "1", "first");

    let engine = open(&repo);
    let mut options = view_options(100);
    options.branches = Some(vec!["--glob=refs/heads/*".to_string()]);
    // Resolved literally the pattern would name nothing and show an empty graph, which reads
    // as "this repository has no history"; the CLI backend expands it, so the engine declines.
    let error = graph::load_commits(&engine, &options).unwrap_err();
    assert_eq!(error.kind, git_graph_core::ErrorKind::Unsupported);
}

#[test]
fn counts_uncommitted_changes_the_way_git_status_does() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "1", "first");
    repo.commit_file("b.txt", "2", "second");

    repo.write("a.txt", "modified");
    repo.remove("b.txt");
    repo.write("c.txt", "untracked");
    repo.write("d.txt", "staged");
    repo.git(&["add", "d.txt"]);

    let engine = open(&repo);
    let expected = repo
        .git(&["status", "--porcelain", "--untracked-files=all"])
        .lines()
        .count();
    assert_eq!(status::count_changes(&engine, true).unwrap(), expected);

    let expected_no_untracked = repo
        .git(&["status", "--porcelain", "--untracked-files=no"])
        .lines()
        .count();
    assert_eq!(
        status::count_changes(&engine, false).unwrap(),
        expected_no_untracked
    );
}

#[test]
fn reports_a_dirty_submodule_as_a_modification() {
    require_git!();
    let mut sub = TestRepo::new();
    sub.commit_file("s.txt", "1", "first");

    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "1", "first");
    repo.git(&[
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        sub.path().to_str().unwrap(),
        "sub",
    ]);
    repo.commit("add submodule");

    // Dirty the submodule's own working tree, without touching the superproject's tree at all —
    // this is exactly what gix's `SubmoduleModification` status entry covers.
    repo.write("sub/s.txt", "changed");

    let engine = open(&repo);
    let expected = repo
        .git(&["status", "--porcelain", "--untracked-files=all"])
        .lines()
        .count();
    assert_eq!(status::count_changes(&engine, true).unwrap(), expected);

    let changes = status::uncommitted_changes(&engine).unwrap();
    let submodule_change = changes
        .iter()
        .find(|change| change.new_file_path == "sub")
        .expect("the dirty submodule must be reported as a change, the way `git status` does");
    assert_eq!(submodule_change.kind, GitFileStatus::Modified);
}

#[test]
fn reports_the_untracked_and_deleted_files() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "1", "first");
    repo.commit_file("b.txt", "2", "second");
    repo.remove("b.txt");
    repo.write("c.txt", "untracked");

    let engine = open(&repo);
    let files = status::status_files(&engine, true).unwrap();

    assert_eq!(files.deleted, vec!["b.txt"]);
    assert_eq!(files.untracked, vec!["c.txt"]);
}

#[test]
fn lists_the_files_a_commit_changed() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("keep.txt", "one\ntwo\n", "first");
    repo.commit_file("gone.txt", "x\n", "second");

    repo.write("keep.txt", "one\ntwo\nthree\n");
    repo.write("added.txt", "new\n");
    repo.remove("gone.txt");
    let hash = repo.commit("third");

    let engine = open(&repo);
    let changes = diff::diff_commit(&engine, &hash).unwrap();

    let by_path = |path: &str| {
        changes
            .iter()
            .find(|change| change.new_file_path == path)
            .expect("missing file change")
    };

    assert_eq!(by_path("added.txt").kind, GitFileStatus::Added);
    assert_eq!(by_path("gone.txt").kind, GitFileStatus::Deleted);

    let modified = by_path("keep.txt");
    assert_eq!(modified.kind, GitFileStatus::Modified);
    // The tree walk only settles statuses; the counts are deferred to `line_counts`, so a
    // many-file commit can render its file list before any blob is read.
    assert_eq!(modified.additions, None);
    assert_eq!(modified.deletions, None);

    // The deferred counts of a subset of paths, as the view asks for them.
    let counts = diff::line_counts(
        &engine,
        None,
        &hash,
        &["keep.txt".into(), "added.txt".into()],
    )
    .unwrap();
    assert_eq!(counts.len(), 2, "only the asked-for paths are settled");
    let keep = counts.get("keep.txt").copied().unwrap_or_default();
    assert_eq!(keep.additions, Some(1));
    assert_eq!(keep.deletions, Some(0));
    let added = counts.get("added.txt").copied().unwrap_or_default();
    assert_eq!(added.additions, Some(1));
    assert_eq!(added.deletions, Some(0));
}

#[test]
fn counts_only_the_paths_asked_for() {
    require_git!();
    let mut repo = TestRepo::new();
    let first = repo.commit_file("a.txt", "one\ntwo\n", "first");
    repo.write("a.txt", "one\nchanged\n");
    repo.write("b.bin", "\u{0}\u{1}\u{2}\n");
    let second = repo.commit("second");

    let engine = open(&repo);
    // An explicit `from` is the comparison-view spelling; the binary file reports null counts,
    // exactly as `git diff --numstat` prints a dash for it.
    let counts = diff::line_counts(&engine, Some(&first), &second, &["b.bin".into()]).unwrap();
    assert_eq!(counts.len(), 1);
    let binary = counts.get("b.bin").copied().unwrap_or_default();
    assert_eq!(binary.additions, None);
    assert_eq!(binary.deletions, None);

    // A path the diff does not touch simply does not appear.
    let counts = diff::line_counts(&engine, None, &second, &["not-there.txt".into()]).unwrap();
    assert!(counts.is_empty());
}

#[test]
fn settles_the_line_counts_of_a_stash_against_its_base() {
    require_git!();
    let mut repo = TestRepo::new();
    let base = repo.commit_file("a.txt", "one\ntwo\nthree\n", "first");

    repo.write("a.txt", "one\nchanged\nthree\n");
    repo.git(&["stash", "push", "--quiet", "-m", "the stash"]);
    let stash_hash = repo.rev_parse("refs/stash");

    let engine = open(&repo);
    let stashes = stash::read_stashes(&engine).unwrap();
    assert_eq!(stashes[0].base_hash, base);

    // The stash's own file list arrives as statuses only, like every other details load.
    let commit_stash = git_graph_core::types::GitCommitStash {
        selector: stashes[0].selector.clone(),
        base_hash: stashes[0].base_hash.clone(),
        untracked_files_hash: None,
    };
    let details = details::stash_details(&engine, &stashes[0].hash, &commit_stash).unwrap();
    let modified = details
        .file_changes
        .iter()
        .find(|change| change.new_file_path == "a.txt")
        .expect("the stashed file is missing from the stash details");
    assert_eq!(modified.kind, GitFileStatus::Modified);
    assert_eq!(modified.additions, None);
    assert_eq!(modified.deletions, None);

    // The stash spelling of the deferred counts: `from` is the commit the stash was taken from,
    // not the stash commit's own first parent.
    let counts = diff::line_counts(
        &engine,
        Some(&stashes[0].base_hash),
        &stash_hash,
        &["a.txt".into()],
    )
    .unwrap();
    assert_eq!(counts.len(), 1);
    let settled = counts.get("a.txt").copied().unwrap_or_default();
    assert_eq!(settled.additions, Some(1));
    assert_eq!(settled.deletions, Some(1));
}

#[test]
fn counts_the_files_under_a_renamed_directory() {
    require_git!();
    let mut repo = TestRepo::new();
    let contents = (0..40).map(|n| format!("line {n}\n")).collect::<String>();
    let notes = (0..10).map(|n| format!("note {n}\n")).collect::<String>();
    repo.commit_file("old/guide.txt", &contents, "first");
    repo.commit_file("old/notes.txt", &notes, "second");

    repo.git(&["mv", "old", "new"]);
    // A file edited while the folder moves must survive as one rename, not an add plus a delete.
    repo.write(
        "new/notes.txt",
        "note 0\nchanged 1\nnote 2\nnote 3\nnote 4\nnote 5\nnote 6\nnote 7\nnote 8\nchanged 9\n",
    );
    let hash = repo.commit("move the folder");

    let engine = open(&repo);
    let counts = diff::line_counts(
        &engine,
        None,
        &hash,
        &["new/guide.txt".into(), "new/notes.txt".into()],
    )
    .unwrap();
    assert_eq!(counts.len(), 2, "both moved files are settled: {counts:?}");
    let guide = counts.get("new/guide.txt").copied().unwrap_or_default();
    assert_eq!(guide.additions, Some(0));
    assert_eq!(guide.deletions, Some(0));
    let notes = counts.get("new/notes.txt").copied().unwrap_or_default();
    assert_eq!(notes.additions, Some(2));
    assert_eq!(notes.deletions, Some(2));

    // The pre-move paths are consumed by the renames, and the directory itself — which the
    // rewrite tracker also pairs — settles nothing.
    let none = diff::line_counts(
        &engine,
        None,
        &hash,
        &["old/guide.txt".into(), "old/notes.txt".into(), "new".into()],
    )
    .unwrap();
    assert!(
        none.is_empty(),
        "nothing but the new paths are settled: {none:?}"
    );
}

#[test]
fn reports_statuses_only_against_the_working_tree() {
    require_git!();
    let mut repo = TestRepo::new();
    let first = repo.commit_file("a.txt", "one\n", "first");
    repo.commit_file("b.txt", "two\n", "second");
    repo.write("a.txt", "changed\n");
    repo.write("c.txt", "uncommitted\n");

    let engine = open(&repo);
    let changes = diff::diff_revisions(&engine, &first, UNCOMMITTED).unwrap();

    // Counting a worktree-touched file means hashing the file on disk, so a comparison against
    // the working tree reports no counts at all rather than exact ones beside uncounted ones.
    assert!(changes.len() >= 2);
    for change in &changes {
        assert_eq!(change.additions, None, "{}", change.new_file_path);
        assert_eq!(change.deletions, None, "{}", change.new_file_path);
    }
}

#[test]
fn drops_a_type_change_like_the_cli_filter_does() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("keep.txt", "one\n", "first");
    repo.write("gone.txt", "regular contents\n");
    repo.commit("second");

    // Replace gone.txt with a symlink through plumbing (no working-tree symlink needed on
    // Windows): a symlink's blob content is the path it points at.
    repo.write("link-target.txt", "gone.txt\n");
    let blob = repo
        .git(&["hash-object", "-w", "link-target.txt"])
        .trim()
        .to_string();
    repo.git(&[
        "update-index",
        "--cacheinfo",
        &format!("120000,{blob},gone.txt"),
    ]);
    // Commit the index as it stands — `add -A` would undo the plumbing (the worktree has no file).
    repo.git(&["commit", "--quiet", "-m", "turn gone.txt into a symlink"]);
    let hash = repo.head();

    let engine = open(&repo);
    let changes = diff::diff_commit(&engine, &hash).unwrap();
    assert!(
        !changes
            .iter()
            .any(|change| change.new_file_path == "gone.txt"),
        "a regular-file-to-symlink type change is not one of the listed statuses: {changes:?}"
    );
}

#[test]
fn detects_renames() {
    require_git!();
    let mut repo = TestRepo::new();
    let contents = (0..40).map(|n| format!("line {n}\n")).collect::<String>();
    repo.commit_file("original.txt", &contents, "first");

    repo.git(&["mv", "original.txt", "renamed.txt"]);
    let hash = repo.commit("rename it");

    let engine = open(&repo);
    let changes = diff::diff_commit(&engine, &hash).unwrap();

    assert_eq!(
        changes.len(),
        1,
        "a rename is one change, not an add plus a delete"
    );
    assert_eq!(changes[0].kind, GitFileStatus::Renamed);
    assert_eq!(changes[0].old_file_path, "original.txt");
    assert_eq!(changes[0].new_file_path, "renamed.txt");
}

#[test]
fn detects_a_staged_but_uncommitted_rename() {
    require_git!();
    let mut repo = TestRepo::new();
    let contents = (0..40).map(|n| format!("line {n}\n")).collect::<String>();
    repo.commit_file("original.txt", &contents, "first");

    // `git mv` both renames on disk and stages the rename - nothing is committed.
    repo.git(&["mv", "original.txt", "renamed.txt"]);

    let engine = open(&repo);
    let changes = status::uncommitted_changes(&engine).unwrap();

    assert_eq!(
        changes.len(),
        1,
        "a staged rename is one change, not an add plus a delete"
    );
    assert_eq!(changes[0].kind, GitFileStatus::Renamed);
    assert_eq!(changes[0].old_file_path, "original.txt");
    assert_eq!(changes[0].new_file_path, "renamed.txt");
}

#[test]
fn does_not_list_a_renamed_directory_as_a_file() {
    require_git!();
    let mut repo = TestRepo::new();
    let contents = (0..40).map(|n| format!("line {n}\n")).collect::<String>();
    repo.commit_file("old/kept.txt", &contents, "first");

    repo.git(&["mv", "old", "new"]);
    repo.write("new/added.txt", "brand new\n");
    let hash = repo.commit("rename the folder");

    let engine = open(&repo);
    let changes = diff::diff_commit(&engine, &hash).unwrap();

    // The rewrite tracker pairs the deleted `old` tree with the added `new` tree as a rewrite of
    // the directory itself, and a directory path in the list would collide with the entries under
    // it when the view builds its file tree.
    assert_eq!(
        changes.len(),
        2,
        "only the moved file and the added file are changes: {changes:?}"
    );
    assert_eq!(changes[0].kind, GitFileStatus::Renamed);
    assert_eq!(changes[0].old_file_path, "old/kept.txt");
    assert_eq!(changes[0].new_file_path, "new/kept.txt");
    assert_eq!(changes[1].kind, GitFileStatus::Added);
    assert_eq!(changes[1].new_file_path, "new/added.txt");
    assert!(
        !changes
            .iter()
            .any(|change| change.new_file_path == "old" || change.new_file_path == "new"),
        "the renamed directory itself must not be listed as a file"
    );
}

#[test]
fn shows_the_first_commit_as_adding_its_files() {
    require_git!();
    let mut repo = TestRepo::new();
    let hash = repo.commit_file("a.txt", "1\n", "first");

    let engine = open(&repo);
    let changes = diff::diff_commit(&engine, &hash).unwrap();

    // A root commit has no parent, so it is compared against the empty tree.
    assert_eq!(changes.len(), 1);
    assert_eq!(changes[0].kind, GitFileStatus::Added);
    assert_eq!(changes[0].new_file_path, "a.txt");
}

#[test]
fn reads_the_full_commit_message_and_both_signatures() {
    require_git!();
    let mut repo = TestRepo::new();
    let hash = repo.commit_file("a.txt", "1", "the subject\n\nthe body goes here");

    let engine = open(&repo);
    let details = details::commit_details(&engine, &hash).unwrap();

    assert_eq!(details.hash, hash);
    assert_eq!(details.author, "Test User");
    assert_eq!(details.committer, "Test User");
    assert_eq!(details.author_email, "test@example.com");
    // The details view shows the whole message, unlike the graph row which shows the subject.
    assert!(details.body.starts_with("the subject"));
    assert!(details.body.contains("the body goes here"));
    assert_eq!(details.signature, None);
    assert_eq!(details.file_changes.len(), 1);
}

#[test]
fn reads_stashes_with_their_selectors_and_base_commits() {
    require_git!();
    let mut repo = TestRepo::new();
    let base = repo.commit_file("a.txt", "1", "first");

    repo.write("a.txt", "stashed change");
    repo.git(&["stash", "push", "--quiet", "-m", "first stash"]);
    repo.write("a.txt", "another change");
    repo.git(&["stash", "push", "--quiet", "-m", "second stash"]);

    let engine = open(&repo);
    let stashes = stash::read_stashes(&engine).unwrap();

    assert_eq!(stashes.len(), 2);
    // Newest first, as `git stash list` reports them.
    assert_eq!(stashes[0].selector, "refs/stash@{0}");
    assert_eq!(stashes[1].selector, "refs/stash@{1}");
    assert!(stashes[0].message.contains("second stash"));
    assert_eq!(stashes[0].base_hash, base);
    assert_eq!(stashes[0].untracked_files_hash, None);
}

#[test]
fn records_the_untracked_files_of_a_stash_taken_with_them() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "1", "first");
    repo.write("untracked.txt", "new file");
    repo.git(&[
        "stash",
        "push",
        "--quiet",
        "--include-untracked",
        "-m",
        "with untracked",
    ]);

    let engine = open(&repo);
    let stashes = stash::read_stashes(&engine).unwrap();

    assert_eq!(stashes.len(), 1);
    let untracked_hash = stashes[0]
        .untracked_files_hash
        .clone()
        .expect("the third parent recording the untracked files is missing");

    // The untracked file is listed as untracked, not as an addition.
    let commit_stash = git_graph_core::types::GitCommitStash {
        selector: stashes[0].selector.clone(),
        base_hash: stashes[0].base_hash.clone(),
        untracked_files_hash: Some(untracked_hash),
    };
    let details = details::stash_details(&engine, &stashes[0].hash, &commit_stash).unwrap();
    let untracked = details
        .file_changes
        .iter()
        .find(|change| change.new_file_path == "untracked.txt")
        .expect("the untracked file is missing from the stash details");
    assert_eq!(untracked.kind, GitFileStatus::Untracked);
}

#[test]
fn hangs_a_stash_row_off_the_commit_it_was_taken_from() {
    require_git!();
    let mut repo = TestRepo::new();
    let base = repo.commit_file("a.txt", "1", "first");
    repo.write("a.txt", "stashed");
    repo.git(&["stash", "push", "--quiet", "-m", "the stash"]);

    let engine = open(&repo);
    let data = graph::load_commits(&engine, &view_options(100)).unwrap();

    // The stash commit is not reachable from any branch, so it only appears because the graph
    // splices it in above its base commit.
    let position = |hash: &str| data.commits.iter().position(|c| c.hash == hash);
    let stash_row = data
        .commits
        .iter()
        .find(|commit| commit.stash.is_some())
        .expect("the stash was not added to the graph");

    assert!(stash_row.message.contains("the stash"));
    assert_eq!(stash_row.parents, vec![base.clone()]);
    assert!(
        position(&stash_row.hash) < position(&base),
        "the stash must sit above its base"
    );
}

#[test]
fn reports_the_repository_info_the_view_opens_with() {
    require_git!();
    let mut repo = TestRepo::new();
    let head = repo.commit_file("a.txt", "1", "first");
    repo.git(&["tag", "v1.0"]);
    repo.add_fake_remote("origin", "main", &head);

    let engine = open(&repo);
    let options = RefReadOptions {
        show_remote_branches: true,
        ..Default::default()
    };
    let info = graph::repo_info(&engine, &options, true).unwrap();

    assert_eq!(info.head.as_deref(), Some("main"));
    assert_eq!(info.remotes, vec!["origin"]);
    assert_eq!(info.tags, vec!["v1.0"]);
    assert!(info.branches.contains(&"main".to_string()));
    assert!(info.branches.contains(&"remotes/origin/main".to_string()));
    assert_eq!(info.error, None);
}

#[test]
fn compares_two_commits() {
    require_git!();
    let mut repo = TestRepo::new();
    let first = repo.commit_file("a.txt", "one\n", "first");
    repo.commit_file("b.txt", "two\n", "second");
    let third = repo.commit_file("c.txt", "three\n", "third");

    let engine = open(&repo);
    let changes = diff::diff_revisions(&engine, &first, &third).unwrap();

    let mut paths: Vec<&str> = changes.iter().map(|c| c.new_file_path.as_str()).collect();
    paths.sort();
    assert_eq!(paths, vec!["b.txt", "c.txt"]);
    assert!(changes
        .iter()
        .all(|change| change.kind == GitFileStatus::Added));
}

#[test]
fn compares_a_commit_against_the_working_tree() {
    require_git!();
    let mut repo = TestRepo::new();
    let first = repo.commit_file("a.txt", "one\n", "first");
    repo.commit_file("b.txt", "two\n", "second");
    repo.write("c.txt", "uncommitted\n");

    let engine = open(&repo);
    let changes = diff::diff_revisions(&engine, &first, UNCOMMITTED).unwrap();

    let mut paths: Vec<&str> = changes.iter().map(|c| c.new_file_path.as_str()).collect();
    paths.sort();
    // Both the committed change and the untracked file are part of the difference.
    assert_eq!(paths, vec!["b.txt", "c.txt"]);
}

#[test]
fn keeps_repository_handles_open_across_requests() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "1", "first");

    let manager = git_graph_core::RepoManager::new();
    let first = manager.get(repo.path()).unwrap();
    let second = manager.get(repo.path()).unwrap();

    // The whole point of the manager: the second request reuses the warm handle rather than
    // re-reading the pack indexes.
    assert_eq!(manager.open_count(), 1);
    assert!(std::sync::Arc::ptr_eq(&first, &second));

    manager.close(repo.path());
    assert_eq!(manager.open_count(), 0);
}

#[test]
fn repo_manager_normalizes_keys_and_bounds_open_handles() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "1", "first");

    let manager = git_graph_core::RepoManager::new();
    let raw = repo.path().to_string_lossy().into_owned();
    let with_slash = format!("{}/", raw.replace('\\', "/"));
    let first = manager.get(&raw).unwrap();
    let second = manager.get(&with_slash).unwrap();
    assert_eq!(manager.open_count(), 1);
    assert!(std::sync::Arc::ptr_eq(&first, &second));

    // Closing with an equivalent normalized spelling drops the single entry.
    manager.close(&with_slash);
    assert_eq!(manager.open_count(), 0);

    // Opening more repositories than the LRU cap evicts the oldest handles.
    let mut repos = Vec::new();
    for i in 0..10 {
        let mut r = TestRepo::new();
        r.commit_file("f.txt", &i.to_string(), "init");
        manager.get(r.path()).unwrap();
        repos.push(r);
    }
    assert!(
        manager.open_count() <= 2,
        "RepoManager should bound open handles (got {})",
        manager.open_count()
    );
}

#[test]
fn flags_the_unmerged_paths_of_a_stopped_merge() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("shared.txt", "base\n", "base");
    repo.commit_file("other.txt", "untouched\n", "sibling");
    repo.git(&["checkout", "--quiet", "-b", "feature"]);
    repo.commit_file("shared.txt", "feature\n", "feature change");
    repo.git(&["checkout", "--quiet", "main"]);
    repo.commit_file("shared.txt", "main\n", "main change");
    repo.write("other.txt", "edited\n");
    // Both sides changed the same line: the merge stops with `shared.txt` unmerged.
    repo.git_allow_failure(&["merge", "feature"]);

    let engine = open(&repo);
    let changes = status::scm_changes(&engine).unwrap();
    let by_path = |path: &str| {
        changes
            .iter()
            .find(|change| change.path == path)
            .expect("missing change")
    };
    assert!(
        by_path("shared.txt").conflicted,
        "the merge stopped on shared.txt"
    );
    assert!(
        !by_path("other.txt").conflicted,
        "an ordinary edit is not a conflict"
    );
}

#[test]
fn a_stash_off_the_filtered_history_stays_out_of_a_filtered_graph() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "1", "base");
    // The stash hangs off the feature branch's head, which a `main`-only view does not reach.
    // Its base must NOT become a walk tip under a branch filter (issue #18): tipping the walk
    // from it resurrected feature's whole history — and every branch label on the page — in a
    // view filtered to main alone. The stash bases tip the walk only when the view shows all
    // branches, as the original extension's Show All branch does; a stash whose base is in the
    // filtered history is covered by the resurrection test above.
    repo.git(&["checkout", "--quiet", "-b", "feature"]);
    let feature_head = repo.commit_file("f.txt", "f", "feature work");
    repo.write("f.txt", "edited\n");
    repo.git(&["stash", "push", "--quiet", "-m", "wip"]);
    repo.git(&["checkout", "--quiet", "main"]);
    repo.commit_file("m.txt", "m", "main change");

    let engine = open(&repo);
    let mut options = view_options(100);
    options.branches = Some(vec!["main".to_string()]);
    let data = graph::load_commits(&engine, &options).unwrap();

    let hashes: Vec<&str> = data.commits.iter().map(|c| c.hash.as_str()).collect();
    assert!(
        !hashes.contains(&feature_head.as_str()),
        "the stash's base must not be a walk tip under a branch filter (issue #18)"
    );
    assert!(
        data.commits.iter().all(|commit| commit.stash.is_none()),
        "no stash row without its base on screen"
    );

    // The reference answer: git walks the branch selection alone, without the stash base. The
    // unfiltered view tips the walk from the stash bases, which the stash-row tests cover.
    let expected = repo.log_hashes(&["--date-order", "-n", "101", "--ignore-missing", "main"]);
    let shown_hashes: Vec<&str> = data
        .commits
        .iter()
        .map(|commit| commit.hash.as_str())
        .collect();
    assert_eq!(
        shown_hashes,
        expected.iter().map(String::as_str).collect::<Vec<_>>()
    );
}
