//! The Submodule Management dialog's tree, against what `git submodule status` reports.

#[macro_use]
mod common;

use git_graph_core::repository::Repo;
use git_graph_core::types::{GitSubmoduleNode, GitSubmoduleStatus};
use git_graph_core::{submodule, ErrorKind};

use common::TestRepo;

/// Open a fixture repository the way the engine's handle cache does.
fn open(repo: &TestRepo) -> Repo {
    Repo::discover(repo.path()).expect("could not open the fixture repository")
}

/// Run git in a directory of `repo` other than its root.
fn git_at(repo: &TestRepo, dir: &str, args: &[&str]) -> String {
    let mut all = vec!["-C", dir];
    all.extend_from_slice(args);
    repo.git(&all)
}

/// A repository to clone a submodule from, with a second commit to move the submodule to.
fn origin(file: &str) -> (TestRepo, String, String) {
    let mut repo = TestRepo::new();
    let first = repo.commit_file(file, "1\n", "the first commit");
    let second = repo.commit_file(file, "2\n", "the second commit");
    (repo, first, second)
}

fn add_submodule(repo: &TestRepo, url: &TestRepo, path: &str) {
    let url = url.path().to_str().expect("the fixture path is UTF-8");
    repo.git(&[
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        url,
        path,
    ]);
}

/// The lines `git submodule status` prints for a repository: its state character, the commit it
/// names and the submodule's path.
fn git_status(repo: &TestRepo, dir: &str) -> Vec<(char, String, String)> {
    git_at(repo, dir, &["submodule", "status"])
        .lines()
        .filter(|line| !line.is_empty())
        .map(|line| {
            let state = line.chars().next().expect("a line starts with its state");
            let rest = &line[1..];
            let (commit, path) = rest.split_once(' ').expect("a commit, then a path");
            // Only an initialised submodule's line ends with its description in parentheses.
            let path = match path.rfind(" (") {
                Some(open) if path.ends_with(')') => &path[..open],
                _ => path,
            };
            (state, commit.to_string(), path.to_string())
        })
        .collect()
}

/// A path as the dialog spells it, compared the way the file system compares paths: forward
/// slashes, and case-folded where the file system folds it.
fn display(path: impl AsRef<std::path::Path>) -> String {
    let path = path.as_ref().display().to_string().replace('\\', "/");
    if cfg!(windows) {
        path.to_lowercase()
    } else {
        path
    }
}

/// Assert that the engine's list of the submodules of `dir` (`relative` to the root repository,
/// empty for the root itself) is the one `git submodule status` prints, nested lists included.
fn assert_agrees_with_git(repo: &TestRepo, nodes: &[GitSubmoduleNode], relative: &str) {
    let dir = if relative.is_empty() { "." } else { relative };
    let expected = git_status(repo, dir);
    assert_eq!(
        nodes.len(),
        expected.len(),
        "{dir}: the same submodules are listed"
    );
    let parent_path = if relative.is_empty() {
        repo.path().to_path_buf()
    } else {
        repo.path().join(relative)
    };
    let parent = display(parent_path);
    for (node, (state, commit, path)) in nodes.iter().zip(&expected) {
        let engine_state = match node.status {
            GitSubmoduleStatus::Clean => ' ',
            GitSubmoduleStatus::Uninitialized => '-',
            GitSubmoduleStatus::Modified => '+',
            GitSubmoduleStatus::Conflict => 'U',
        };
        assert_eq!(engine_state, *state, "{dir}/{}: the state", node.path);
        assert_eq!(node.hash, *commit, "{dir}/{}: the commit", node.path);
        assert_eq!(node.path, *path, "{dir}/{}: the path", node.path);
        assert_eq!(
            display(&node.parent_repo_path),
            parent,
            "{}: the parent",
            node.path
        );
        assert_eq!(
            node.full_relative_path,
            if relative.is_empty() {
                node.path.clone()
            } else {
                format!("{relative}/{}", node.path)
            },
            "{}: the path from the root repository",
            node.path
        );
        assert_eq!(
            display(&node.absolute_path),
            format!("{parent}/{}", node.path),
            "{}: the working tree",
            node.path
        );
        if node.status != GitSubmoduleStatus::Uninitialized {
            let nested = if relative.is_empty() {
                node.path.clone()
            } else {
                format!("{relative}/{}", node.path)
            };
            assert_agrees_with_git(repo, &node.children, &nested);
        } else {
            assert!(
                node.children.is_empty() && node.current_branch.is_none() && !node.dirty,
                "{dir}/{}: an uninitialised submodule has nothing to read",
                node.path
            );
        }
    }
}

fn node<'a>(nodes: &'a [GitSubmoduleNode], path: &str) -> &'a GitSubmoduleNode {
    nodes
        .iter()
        .find(|node| node.path == path)
        .unwrap_or_else(|| panic!("no submodule at {path}"))
}

#[test]
fn lists_the_tree_git_submodule_status_lists() {
    require_git!();
    let (nested_one, _, _) = origin("nested.txt");
    let (nested_two, _, _) = origin("nested.txt");
    let mut alpha = TestRepo::new();
    alpha.commit_file("alpha.txt", "1\n", "inside alpha");
    add_submodule(&alpha, &nested_one, "nested/one");
    add_submodule(&alpha, &nested_two, "nested/two");
    alpha.commit("add nested submodules");
    let (beta, beta_first, _) = origin("beta.txt");
    let (gamma, _, _) = origin("gamma.txt");
    let (delta, _, _) = origin("delta.txt");

    let mut repo = TestRepo::new();
    let alpha_url = alpha.path().to_str().expect("the fixture path is UTF-8");
    add_submodule(&repo, &alpha, "libs/alpha");
    add_submodule(&repo, &beta, "libs/beta");
    add_submodule(&repo, &gamma, "libs/gamma");
    add_submodule(&repo, &delta, "libs/delta");
    repo.commit("add submodules");
    // The nested submodules are cloned and checked out, and one entry gains the branch
    // `git submodule add -b` would have written.
    repo.git(&[
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "update",
        "--init",
        "--recursive",
    ]);
    let mut modules = std::fs::read_to_string(repo.path().join(".gitmodules")).unwrap();
    modules.push_str("[submodule \"libs/alpha\"]\n\tbranch = main\n");
    repo.write(".gitmodules", &modules);

    // Every state at once: clean, moved to another commit, on a branch, made dirty by an
    // untracked file inside a nested submodule, deinitialised, and populated but never activated.
    git_at(&repo, "libs/beta", &["checkout", "--quiet", &beta_first]);
    git_at(
        &repo,
        "libs/alpha",
        &["checkout", "--quiet", "-b", "local-work"],
    );
    std::fs::write(
        repo.path().join("libs/alpha/nested/two/untracked.txt"),
        "not added\n",
    )
    .expect("could not write the untracked file");
    repo.git(&["submodule", "deinit", "-f", "--", "libs/gamma"]);
    // What activation comes down to: neither `active` (which recent gits also write on init)
    // nor the URL `git submodule init` registers.
    repo.git_allow_failure(&["config", "--unset", "submodule.libs/delta.active"]);
    repo.git(&["config", "--unset", "submodule.libs/delta.url"]);

    let tree = submodule::tree(&open(&repo)).unwrap();
    assert_agrees_with_git(&repo, &tree, "");

    assert_eq!(tree.len(), 4);
    let alpha_sub = node(&tree, "libs/alpha");
    assert_eq!(alpha_sub.name, "libs/alpha");
    assert_eq!(alpha_sub.status, GitSubmoduleStatus::Clean);
    assert_eq!(alpha_sub.current_branch.as_deref(), Some("local-work"));
    // Untracked content inside a nested submodule marks the gitlink in alpha's own status, the
    // way `git status --porcelain` there lists it.
    assert!(
        alpha_sub.dirty,
        "an untracked file in a nested submodule makes the parent dirty"
    );
    assert_eq!(alpha_sub.url.as_deref(), Some(alpha_url));
    assert_eq!(alpha_sub.configured_branch.as_deref(), Some("main"));
    assert_eq!(alpha_sub.children.len(), 2);
    let nested_two = node(&alpha_sub.children, "nested/two");
    assert!(
        nested_two.dirty,
        "an untracked file makes the submodule dirty"
    );
    assert_eq!(
        nested_two.current_branch, None,
        "a submodule `update` checks out is detached"
    );
    assert_eq!(nested_two.full_relative_path, "libs/alpha/nested/two");
    assert_eq!(nested_two.parent_repo_path, alpha_sub.absolute_path);

    let beta_sub = node(&tree, "libs/beta");
    assert_eq!(beta_sub.status, GitSubmoduleStatus::Modified);
    assert_eq!(beta_sub.hash, beta_first);
    assert_eq!(beta_sub.current_branch, None);

    // Populated, but `git submodule init` never activated it: git lists it as uninitialised.
    let delta = node(&tree, "libs/delta");
    assert_eq!(delta.status, GitSubmoduleStatus::Uninitialized);
    assert!(repo.path().join("libs/delta").join(".git").exists());
}

#[test]
fn reports_a_conflicted_submodule_as_git_does() {
    require_git!();
    let (alpha, first, second) = origin("alpha.txt");
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "1\n", "first");
    add_submodule(&repo, &alpha, "libs/alpha");
    repo.commit("add the submodule");

    // Three conflict stages for the gitlink — what an unresolved merge leaves in the index —
    // in place of the entry it resolves.
    let stages = format!(
        "0 0000000000000000000000000000000000000000\tlibs/alpha\n160000 {first} 1\tlibs/alpha\n160000 {first} 2\tlibs/alpha\n160000 {second} 3\tlibs/alpha\n"
    );
    repo.git_with_stdin(&["update-index", "--index-info"], &stages);

    let tree = submodule::tree(&open(&repo)).unwrap();
    assert_agrees_with_git(&repo, &tree, "");
    let alpha = node(&tree, "libs/alpha");
    assert_eq!(alpha.status, GitSubmoduleStatus::Conflict);
    assert_eq!(alpha.hash, "0".repeat(40));
}

#[test]
fn submodule_active_overrides_the_registered_url() {
    require_git!();
    let (alpha, _, _) = origin("alpha.txt");
    let mut repo = TestRepo::new();
    add_submodule(&repo, &alpha, "libs/alpha");
    repo.commit("add the submodule");

    // Set to false, it deactivates a submodule `git submodule init` had activated.
    repo.git(&["config", "submodule.libs/alpha.active", "false"]);
    let tree = submodule::tree(&open(&repo)).unwrap();
    assert_agrees_with_git(&repo, &tree, "");
    assert_eq!(
        node(&tree, "libs/alpha").status,
        GitSubmoduleStatus::Uninitialized
    );

    // Set to true, it activates one whose URL was never registered.
    repo.git(&["config", "submodule.libs/alpha.active", "true"]);
    repo.git(&["config", "--unset", "submodule.libs/alpha.url"]);
    let tree = submodule::tree(&open(&repo)).unwrap();
    assert_agrees_with_git(&repo, &tree, "");
    assert_eq!(node(&tree, "libs/alpha").status, GitSubmoduleStatus::Clean);
}

#[test]
fn a_submodule_active_pathspec_is_declined() {
    require_git!();
    let (alpha, _, _) = origin("alpha.txt");
    let mut repo = TestRepo::new();
    add_submodule(&repo, &alpha, "libs/alpha");
    repo.commit("add the submodule");
    repo.git(&["config", "submodule.active", "libs"]);

    let error = submodule::tree(&open(&repo)).unwrap_err();
    assert_eq!(error.kind, ErrorKind::Unsupported);
}

#[test]
fn a_repository_without_submodules_has_an_empty_tree() {
    require_git!();
    let mut repo = TestRepo::new();
    repo.commit_file("a.txt", "1\n", "first");
    assert!(submodule::tree(&open(&repo)).unwrap().is_empty());
}
