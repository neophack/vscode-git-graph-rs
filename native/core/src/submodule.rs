//! The Submodule Management dialog's tree: every submodule of a repository, nested ones included.
//!
//! The dialog used to ask `git submodule status` once per repository of the tree. That is a POSIX
//! shell script which, for every submodule it names, runs up to four `git describe` children —
//! for a description the dialog never showed. On Windows a process costs tens of milliseconds
//! before it does any work, so a tree of seventeen submodules took six seconds to open, hardly
//! any of it spent on what the dialog displays.
//!
//! None of it needs a process. What the dialog shows about a submodule is its entry in the
//! parent's index (a gitlink, holding the commit the parent records for it), the parent's
//! `.gitmodules`, and — once the submodule is initialised — its own HEAD and working tree. All
//! of that is read here directly, in the states `git submodule status` reports, and the working
//! trees (the only expensive part) are scanned in parallel.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use crate::error::{Error, ErrorKind, Result, ResultExt};
use crate::repository::Repo;
use crate::status;
use crate::types::{GitSubmoduleNode, GitSubmoduleStatus};

/// How deep submodules may nest before the walk stops. A submodule this many levels below the
/// root is still listed; its own submodules are not.
const MAX_DEPTH: usize = 16;

/// How many submodules are read at once. Each one costs a working-tree scan, and scans are
/// bound by the file system rather than by a core, so a handful run together while the slowest
/// of them sets the time.
const READ_THREADS: usize = 8;

/// The submodules of `repo`, each with its own, in the order the dialog lists them.
pub fn tree(repo: &Repo) -> Result<Vec<GitSubmoduleNode>> {
    if repo.is_bare() {
        return Ok(Vec::new());
    }
    let root = display_path(repo.root());
    let mut walk = Walk::new(repo.root());

    // Level by level: a level's submodules are read at the same time, and each contributes the
    // entries of the level below it.
    let mut level = walk.record(children(repo, "", &root)?, None, 1);
    let mut depth = 1;
    while !level.is_empty() {
        let readings = in_parallel(&level, Descend::read);
        let mut next_level = Vec::new();
        for (entry, reading) in level.into_iter().zip(readings) {
            let Initialised {
                branch,
                dirty,
                submodules,
            } = reading?;
            let node = &mut walk.nodes[entry.node]
                .as_mut()
                .expect("a queued submodule is recorded")
                .node;
            node.current_branch = branch;
            node.dirty = dirty;
            next_level.extend(walk.record(submodules, Some(entry.node), depth + 1));
        }
        level = next_level;
        depth += 1;
    }

    Ok(into_tree(walk.nodes))
}

/// Every submodule found so far, in the order a breadth-first walk finds them, and the
/// repositories it has already entered.
struct Walk {
    nodes: Vec<Option<Found>>,
    entered: HashSet<PathBuf>,
}

/// One found submodule. Its children are the nodes that name it as their parent.
struct Found {
    node: GitSubmoduleNode,
    parent: Option<usize>,
}

/// A found submodule whose repository is still to be read.
struct Descend {
    /// Where the submodule sits in [`Walk::nodes`].
    node: usize,
    repo: Arc<Repo>,
    /// Its path from the root repository, which its own submodules' paths extend.
    prefix: String,
    /// Its working tree, spelled the way the dialog's paths are.
    display: String,
    /// Whether to list its own submodules. Read, but not descended into, is a submodule the walk
    /// has entered before (a tree that loops back on itself) or one at the depth limit.
    recurse: bool,
}

impl Walk {
    fn new(root: &Path) -> Walk {
        Walk {
            nodes: Vec::new(),
            entered: HashSet::from([canonical(root)]),
        }
    }

    /// Keep the submodules one repository listed, queuing the ones whose repositories are read.
    ///
    /// `level` is the depth of the submodules — 1 for the root's own.
    fn record(
        &mut self,
        children: Vec<Child>,
        parent: Option<usize>,
        level: usize,
    ) -> Vec<Descend> {
        let mut queued = Vec::new();
        for Child {
            node,
            repo,
            worktree,
        } in children
        {
            let node_index = self.nodes.len();
            let Some(repo) = repo else {
                self.nodes.push(Some(Found { node, parent }));
                continue;
            };
            // Claimed before it is read, so a submodule that contains its own ancestor is read
            // once and the tree ends.
            let canon_worktree = canonical(&worktree);
            let recurse = level < MAX_DEPTH && !self.entered.contains(&canon_worktree);
            if recurse {
                self.entered.insert(canon_worktree);
            }
            queued.push(Descend {
                node: node_index,
                repo,
                prefix: node.full_relative_path.clone(),
                display: node.absolute_path.clone(),
                recurse,
            });
            self.nodes.push(Some(Found { node, parent }));
        }
        queued
    }
}

/// Nest the breadth-first list back into the tree it was found from.
fn into_tree(mut nodes: Vec<Option<Found>>) -> Vec<GitSubmoduleNode> {
    let mut roots = Vec::new();
    // From the leaves up: a node's children were found after it, so they are already in place
    // by the time it is attached to its own parent.
    for index in (0..nodes.len()).rev() {
        let Some(Found { node, parent }) = nodes[index].take() else {
            continue;
        };
        match parent {
            None => roots.push(node),
            Some(parent) => {
                let slot = nodes
                    .get_mut(parent)
                    .expect("a parent is found before its children");
                slot.as_mut()
                    .expect("a parent is attached after its children")
                    .node
                    .children
                    .push(node);
            }
        }
    }
    // Attachments ran from the last submodule of each list to the first, which left every list
    // reversed.
    reverse_children(&mut roots);
    roots
}

fn reverse_children(nodes: &mut [GitSubmoduleNode]) {
    nodes.reverse();
    for node in nodes {
        reverse_children(&mut node.children);
    }
}

/// One submodule of a repository, as the repository's index and `.gitmodules` describe it.
struct Child {
    node: GitSubmoduleNode,
    /// The submodule's repository, when it is initialised: where its branch, its dirty flag and
    /// its own submodules are read.
    repo: Option<Arc<Repo>>,
    /// The submodule's working tree, as a path to enter below.
    worktree: PathBuf,
}

/// What reading an initialised submodule's repository yields.
struct Initialised {
    branch: Option<String>,
    dirty: bool,
    submodules: Vec<Child>,
}

impl Descend {
    fn read(&self) -> Result<Initialised> {
        let branch = crate::config::current_branch_name(&self.repo)?;
        let dirty = status::has_changes(&self.repo)?;
        let submodules = if self.recurse {
            children(&self.repo, &self.prefix, &self.display)?
        } else {
            Vec::new()
        };
        Ok(Initialised {
            branch,
            dirty,
            submodules,
        })
    }
}

/// The submodules a repository's index lists, in index order, with the state `git submodule
/// status` reports each of them in.
///
/// `display` is the repository's working tree, spelled the way the dialog's paths are, and
/// `prefix` its path from the root repository.
fn children(repo: &Repo, prefix: &str, display: &str) -> Result<Vec<Child>> {
    let git = repo.borrow_uncached();
    let index = git.index_or_empty().git_ctx("Could not read the index")?;
    let config = git.config_snapshot().plumbing().clone();
    drop(git);
    // `submodule.active` picks the active submodules out by pathspec, which the engine does not
    // match. The repository is declined instead, and the CLI backend lets git decide.
    if config
        .strings("submodule.active")
        .is_some_and(|values| !values.is_empty())
    {
        return Err(Error::unsupported(
            "The engine does not evaluate the 'submodule.active' pathspec",
        ));
    }
    let modules = Modules::read(repo.root())?;

    let entries = index.entries();
    let mut children = Vec::new();
    let mut entry = 0;
    while entry < entries.len() {
        let head = &entries[entry];
        entry += 1;
        if !head.mode.is_submodule() {
            continue;
        }
        let path = head.path_in(index.path_backing());
        // A conflicted submodule has an entry per conflict stage; the first of them says so, and
        // the submodule is listed once.
        let conflicted = head.stage() != gix::index::entry::Stage::Unconflicted;
        while entry < entries.len() && entries[entry].path_in(index.path_backing()) == path {
            entry += 1;
        }
        let path = String::from_utf8_lossy(path).into_owned();

        // git refuses the whole listing over a gitlink that `.gitmodules` does not name, so the
        // level is what the failed command left: nothing.
        let Some(module) = modules.by_path(&path) else {
            return Ok(Vec::new());
        };
        let worktree = repo.root().join(&path);
        let active = is_active(&config, module);
        let repo = if !active {
            None
        } else {
            open_submodule(&worktree)?
        };
        let recorded = head.id;
        let (status, hash) = if conflicted {
            (
                GitSubmoduleStatus::Conflict,
                gix::ObjectId::null(index.object_hash()),
            )
        } else if !active {
            // Not activated by `git submodule init`: git lists it with its recorded commit,
            // whatever is checked out below its path.
            (GitSubmoduleStatus::Uninitialized, recorded)
        } else if let Some(submodule) = &repo {
            let head = submodule
                .borrow_uncached()
                .head_id()
                .map(|head| head.detach());
            match head {
                // The checked-out commit is the answer; the recorded one only when it is the same.
                Ok(head) if head == recorded => (GitSubmoduleStatus::Clean, recorded),
                Ok(head) => (GitSubmoduleStatus::Modified, head),
                // An unborn HEAD against no recorded commit is a submodule that was just added
                // and is still empty. Against a recorded commit git gives up on the whole
                // listing here, so the level is empty for it too.
                Err(_) if recorded.is_null() => (GitSubmoduleStatus::Clean, recorded),
                Err(_) => return Ok(Vec::new()),
            }
        } else {
            // No usable repository below the path: never cloned, or what an interrupted clone left.
            (GitSubmoduleStatus::Uninitialized, recorded)
        };

        // Only an initialised submodule has a branch, a working tree and submodules to read.
        let repo = if status == GitSubmoduleStatus::Uninitialized {
            None
        } else {
            repo
        };
        let full_relative_path = join_display(prefix, &path);
        let absolute_path = join_display(display, &path);
        children.push(Child {
            node: GitSubmoduleNode {
                name: module.name.to_string(),
                path,
                full_relative_path,
                absolute_path,
                parent_repo_path: display.to_string(),
                url: module.url.clone(),
                configured_branch: module.branch.clone(),
                current_branch: None,
                hash: hash.to_hex().to_string(),
                status,
                dirty: false,
                children: Vec::new(),
            },
            repo,
            worktree,
        });
    }
    Ok(children)
}

/// The submodules `.gitmodules` declares.
struct Modules(Vec<Module>);

/// One submodule's entry in `.gitmodules`.
struct Module {
    name: String,
    /// The path the entry declares, when it declares one.
    path: Option<String>,
    url: Option<String>,
    branch: Option<String>,
}

impl Modules {
    /// Read the file in the working tree of `root`, as `git config --file .gitmodules` does.
    /// A file that cannot be parsed names nothing, which leaves every gitlink unnamed.
    fn read(root: &Path) -> Result<Modules> {
        let Ok(file) = gix::config::File::from_path_no_includes(
            root.join(".gitmodules"),
            gix::config::Source::Worktree,
        ) else {
            return Ok(Modules(Vec::new()));
        };

        let mut modules: Vec<Module> = Vec::new();
        for section in file.sections_by_name("submodule").into_iter().flatten() {
            let Some(name) = section.header().subsection_name() else {
                continue;
            };
            let module = match modules.iter_mut().find(|module| module.name == name) {
                Some(module) => module,
                None => {
                    modules.push(Module {
                        name: name.to_string(),
                        path: None,
                        url: None,
                        branch: None,
                    });
                    modules.last_mut().expect("just pushed")
                }
            };
            // Each property takes the entry's last value for the submodule, as the listing
            // `git config --file .gitmodules --list` gives does.
            if let Some(path) = section.value("path") {
                let path = path.to_string().replace('\\', "/");
                module.path = Some(path.trim_end_matches('/').to_string());
            }
            if let Some(url) = section.value("url") {
                module.url = Some(url.to_string());
            }
            if let Some(branch) = section.value("branch") {
                module.branch = Some(branch.to_string());
            }
        }
        Ok(Modules(modules))
    }

    /// The submodule declared at `path`: the last one whose path it is, when several name it.
    fn by_path(&self, path: &str) -> Option<&Module> {
        self.0
            .iter()
            .rev()
            .find(|module| module.path.as_deref() == Some(path))
    }
}

/// Is the submodule initialised as far as git is concerned — did `git submodule init` activate
/// it? — by git's own rule (`is_tree_submodule_active`).
fn is_active(config: &gix::config::File, module: &Module) -> bool {
    let name = Some(gix::bstr::BStr::new(&module.name));
    // `submodule.<name>.active` settles it when it is set...
    if let Ok(Some(active)) = config.boolean_by("submodule", name, "active") {
        return active;
    }
    // ...and otherwise the submodule is active once its URL is registered, which is what
    // `git submodule init` writes.
    config.string_by("submodule", name, "url").is_some()
}

/// Open the repository below a submodule's path, or `None` when the submodule is not
/// initialised: no `.git` below its path, or one that is not (or does not point at) a usable
/// repository.
fn open_submodule(worktree: &Path) -> Result<Option<Arc<Repo>>> {
    if !worktree.join(".git").exists() {
        return Ok(None);
    }
    match Repo::open(worktree) {
        Ok(repo) => Ok(Some(Arc::new(repo))),
        // What is left of an interrupted clone leaves the submodule uninitialised, as git
        // reports it.
        Err(error) if error.kind == ErrorKind::NotARepository => Ok(None),
        Err(error) => Err(error),
    }
}

/// The real path of `path`, or the path itself when it does not exist.
fn canonical(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// A path spelled the way the dialog's paths are: forward slashes, no trailing separator.
fn display_path(path: &Path) -> String {
    let path = path.display().to_string().replace('\\', "/");
    match path.strip_suffix('/') {
        Some(stripped) if !stripped.is_empty() => stripped.to_string(),
        _ => path,
    }
}

/// `path` below the displayed directory `directory` — `path` itself when there is no directory.
fn join_display(directory: &str, path: &str) -> String {
    if directory.is_empty() {
        return path.to_string();
    }
    if directory.ends_with('/') {
        format!("{directory}{path}")
    } else {
        format!("{directory}/{path}")
    }
}

/// Answer `work` for every item, as many at a time as there are items and [`READ_THREADS`]
/// threads.
fn in_parallel<T: Sync, R: Send>(items: &[T], work: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let next = AtomicUsize::new(0);
    let answers: Vec<Mutex<Option<R>>> = items.iter().map(|_| Mutex::new(None)).collect();
    std::thread::scope(|scope| {
        for _ in 0..READ_THREADS.min(items.len()) {
            scope.spawn(|| loop {
                let index = next.fetch_add(1, Ordering::Relaxed);
                let Some(answer) = answers.get(index) else {
                    return;
                };
                *answer
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(work(&items[index]));
            });
        }
    });
    answers
        .into_iter()
        .map(|answer| {
            answer
                .into_inner()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .expect("every item is answered")
        })
        .collect()
}
