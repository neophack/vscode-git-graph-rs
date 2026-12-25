//! Walking the commit graph.
//!
//! ## Ordering
//!
//! All three orderings git offers are *topologically constrained*: a commit is never shown before
//! one of its children, and within that constraint the ready commits are ranked by commit date,
//! author date, or by staying on the current line of history.
//!
//! gix's traversal offers a commit-time priority queue but no topological guarantee, so the
//! ordering is done here instead: the traversal collects a **window** of commits, and the window is
//! then re-ordered by a Kahn-style topological sort whose ready set is ranked according to the
//! requested ordering. The window is a multiple of the requested page rather than the whole
//! history, which is what makes the first screen of a million-commit repository affordable —
//! ordering is exact within the window, and commits beyond it are not considered.

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, HashSet};

use gix::ObjectId;

use crate::error::{Error, Result, ResultExt};
use crate::repository::{Repo, Shallow};
use crate::text::{self, CommitEncoding};
use crate::types::{CommitOrdering, CommitRecord, GitAuthor, GitHistoryMatch};

/// How many commits are read for every commit displayed, so that the topological re-ordering has
/// enough of the graph to be exact over the page it returns.
const WINDOW_FACTOR: usize = 2;

/// A floor on the window, so that small pages still see enough of a branchy history.
const WINDOW_MINIMUM: usize = 256;

/// A ceiling on how far a path-filtered walk searches before giving up on filling the page.
/// Without it, filtering by a path that only a very old commit touched would walk all of history.
const FILTERED_WALK_LIMIT: usize = 250_000;

#[derive(Debug, Clone, Default)]
pub struct WalkOptions {
    /// The maximum number of commits to return.
    pub limit: usize,
    pub ordering: CommitOrdering,
    /// Follow only the first parent of each merge.
    pub first_parent_only: bool,
    /// Keep only commits whose author name matches one of these (case-insensitive substring, as
    /// `git log --author` matches).
    pub authors: Option<Vec<String>>,
    /// Keep only commits that changed one of these repository-relative paths.
    pub filter_paths: Vec<String>,
}

/// Walk from `tips` and return the page of commits the view should render.
pub fn walk(repo: &Repo, tips: &[ObjectId], options: &WalkOptions) -> Result<Vec<CommitRecord>> {
    if options.limit == 0 || tips.is_empty() {
        return Ok(Vec::new());
    }
    let git = repo.borrow();
    walk_in(&git, tips, options)
}

/// Lightweight graph node used for topological sorting before decoding full commit fields
/// (author, email, subject, hex strings) for the surviving page.
struct WalkNode {
    id: ObjectId,
    parents: Vec<ObjectId>,
    date: i64,
    author_date: i64,
}

/// Walk from `tips` against an already-borrowed warm repository handle.
pub(crate) fn walk_in(
    git: &gix::Repository,
    tips: &[ObjectId],
    options: &WalkOptions,
) -> Result<Vec<CommitRecord>> {
    if options.limit == 0 || tips.is_empty() {
        return Ok(Vec::new());
    }
    // An empty path, ".", a Windows spelling, and leading "./" are all "no path prefix" where the
    // CLI backend normalises them before `-- <paths>`: `dir\file` and `./dir/file` name `dir/file`.
    // Glob/pathspec magic is declined so the CLI backend evaluates it with full git semantics.
    let mut filter_paths: Vec<String> = Vec::with_capacity(options.filter_paths.len());
    let mut matches_all_paths = false;
    for raw in &options.filter_paths {
        if raw.starts_with(":(") || raw.contains('*') || raw.contains('?') || raw.contains('[') {
            return Err(Error::unsupported(format!(
                "Glob or pathspec magic filter is not supported by the engine: {raw}"
            )));
        }
        let normalized = raw.replace('\\', "/");
        let mut s = normalized.as_str();
        while let Some(rest) = s.strip_prefix("./") {
            s = rest;
        }
        let s = s.trim_end_matches('/');
        if s.is_empty() || s == "." {
            matches_all_paths = true;
            break;
        }
        filter_paths.push(s.to_string());
    }
    if matches_all_paths {
        filter_paths.clear();
    }
    // An empty author list is no filter at all, exactly as the CLI backend reads it: it passes no
    // `--author` for an empty list. Taken literally it would instead filter out every commit.
    let authors = options
        .authors
        .as_deref()
        .filter(|authors| !authors.is_empty());
    let author_patterns = authors.map(prepare_author_patterns);
    let filtering = !filter_paths.is_empty();
    let searching = filtering || authors.is_some();

    let window = if searching {
        FILTERED_WALK_LIMIT
    } else {
        options
            .limit
            .saturating_mul(WINDOW_FACTOR)
            .max(WINDOW_MINIMUM)
    };
    let filtered_target = if searching && options.ordering != CommitOrdering::Date {
        options
            .limit
            .saturating_mul(WINDOW_FACTOR)
            .max(options.limit.saturating_add(WINDOW_MINIMUM))
    } else {
        options.limit
    };

    if !searching && options.ordering == CommitOrdering::AuthorDate {
        return walk_author_date_window(git, tips, options.limit, options.first_parent_only);
    }

    let shallow = Shallow::of(git);

    // Fast unfiltered path (`Date` / `Topo`): only decode minimal header fields (`parents`,
    // `committer.time`) across the 2× window, sort `WalkNode`s by `ObjectId` without cloning
    // strings, and materialize full `CommitRecord`s only for the surviving `<= limit` commits.
    if !searching {
        let mut nodes: Vec<WalkNode> = Vec::with_capacity(window.min(4096));
        {
            let mut platform = git.rev_walk(tips.iter().copied()).sorting(
                gix::revision::walk::Sorting::ByCommitTime(
                    gix::traverse::commit::simple::CommitTimeOrder::NewestFirst,
                ),
            );
            if options.first_parent_only {
                platform = platform.first_parent_only();
            }
            let walk = platform.all().git_ctx("Could not walk the commit graph")?;
            for info in walk {
                let info = match info {
                    Ok(info) => info,
                    Err(_) => break,
                };
                if nodes.len() >= window {
                    break;
                }
                let commit = match git.find_commit(info.id) {
                    Ok(commit) => commit,
                    Err(_) => continue,
                };
                let Ok(decoded) = commit.decode() else {
                    continue;
                };
                let date = decoded
                    .committer()
                    .ok()
                    .and_then(|c| c.time().ok().map(|t| t.seconds))
                    .unwrap_or(0);
                let parents = shallow.parents_from_decoded(&info.id, &decoded);
                nodes.push(WalkNode {
                    id: info.id,
                    parents,
                    date,
                    author_date: 0,
                });
            }
        }
        let ordered_ids = order_nodes(&nodes, options.ordering, options.limit);
        let mut out = Vec::with_capacity(ordered_ids.len());
        for id in ordered_ids {
            if let Ok(commit) = git.find_commit(id) {
                out.push(read_commit(&commit, &shallow)?);
            }
        }
        return Ok(out);
    }

    // Filtered path (`authors` and/or `filter_paths`): keep visited parent edges as compact
    // `ObjectId`s and memoize path lookups per `(tree_id, path_index, depth)` across commits so
    // each commit tree and unchanged directory subtree is only walked once.
    let mut kept: Vec<(ObjectId, CommitRecord)> = Vec::new();
    let mut visited_parents: Vec<(ObjectId, Vec<ObjectId>)> = Vec::new();
    let split_paths: Vec<Vec<&str>> = filter_paths
        .iter()
        .map(|p| {
            p.trim_end_matches('/')
                .split('/')
                .filter(|c| !c.is_empty())
                .collect()
        })
        .collect();
    let mut path_cache = PathLookupCache::new(git);

    {
        let mut platform =
            git.rev_walk(tips.iter().copied())
                .sorting(gix::revision::walk::Sorting::ByCommitTime(
                    gix::traverse::commit::simple::CommitTimeOrder::NewestFirst,
                ));
        if options.first_parent_only {
            platform = platform.first_parent_only();
        }
        let walk = platform.all().git_ctx("Could not walk the commit graph")?;

        let mut visited = 0usize;
        for info in walk {
            let info = match info {
                Ok(info) => info,
                Err(_) => break,
            };
            visited += 1;
            if visited > window {
                break;
            }

            let commit = match git.find_commit(info.id) {
                Ok(commit) => commit,
                Err(_) => continue,
            };
            let Ok(decoded) = commit.decode() else {
                continue;
            };
            let parents = shallow.parents_from_decoded(&info.id, &decoded);
            if filtering {
                let tree_id = decoded.tree();
                path_cache.commit_trees.insert(info.id, tree_id);
                visited_parents.push((info.id, parents.clone()));
            }

            if let Some(patterns) = &author_patterns {
                if !decoded_matches_author(&decoded, patterns)? {
                    continue;
                }
            }
            if filtering
                && !touches_paths_cached(
                    git,
                    decoded.tree(),
                    &parents,
                    &split_paths,
                    options.first_parent_only,
                    &mut path_cache,
                )?
            {
                continue;
            }

            kept.push((info.id, read_commit_decoded(info.id, &decoded, &parents)?));
            if kept.len() >= filtered_target {
                break;
            }
        }
    }

    if filtering {
        rewrite_parents_ids(&mut kept, &visited_parents);
    }

    let records: Vec<CommitRecord> = kept.into_iter().map(|(_, r)| r).collect();
    Ok(order(records, options.ordering, options.limit))
}

/// The plain page's window under author-date ordering: the first `window` commits of git's
/// `--author-date-order`.
///
/// `--author-date-order` is topological. A commit is shown only once every child of it has been
/// shown, and among the commits whose children are all shown — the ready set — the newest
/// AUTHOR date goes first.
fn walk_author_date_window(
    git: &gix::Repository,
    tips: &[ObjectId],
    window: usize,
    first_parent_only: bool,
) -> Result<Vec<CommitRecord>> {
    let shallow = Shallow::of(git);

    let mut dates: HashMap<ObjectId, i64> = HashMap::new();
    let mut waiting: HashMap<ObjectId, u32> = HashMap::new();

    // Count pass: every commit reachable from the tips, decoded once per commit for its author
    // date and parents.
    let mut stack: Vec<ObjectId> = Vec::new();
    let mut walked_tips: HashSet<ObjectId> = HashSet::new();
    for tip in tips {
        if !walked_tips.insert(*tip) {
            continue;
        }
        let commit = git
            .find_commit(*tip)
            .git_ctx("Could not walk the commit graph")?;
        let decoded = commit.decode().git_ctx("Could not walk the commit graph")?;
        dates.insert(*tip, decoded_author_date(&decoded));
        for parent in decoded_shallow_parents(tip, &decoded, &shallow, first_parent_only) {
            *waiting.entry(parent).or_insert(0) += 1;
            stack.push(parent);
        }
    }
    while let Some(id) = stack.pop() {
        if let std::collections::hash_map::Entry::Vacant(date) = dates.entry(id) {
            let Ok(commit) = git.find_commit(id) else {
                continue;
            };
            let Ok(decoded) = commit.decode() else {
                continue;
            };
            date.insert(decoded_author_date(&decoded));
            for parent in decoded_shallow_parents(&id, &decoded, &shallow, first_parent_only) {
                *waiting.entry(parent).or_insert(0) += 1;
                stack.push(parent);
            }
        }
    }

    let mut ready: BinaryHeap<(i64, Reverse<usize>, ObjectId)> = BinaryHeap::new();
    let mut seeded: HashSet<ObjectId> = HashSet::new();
    let mut sequence = 0usize;
    for tip in tips {
        if waiting.get(tip).copied().unwrap_or(0) == 0 && seeded.insert(*tip) {
            ready.push((
                dates.get(tip).copied().unwrap_or(0),
                Reverse(sequence),
                *tip,
            ));
            sequence += 1;
        }
    }

    let mut records: Vec<CommitRecord> = Vec::with_capacity(window.min(dates.len()));
    while records.len() < window {
        let Some((_, _, id)) = ready.pop() else {
            break;
        };
        if dates.remove(&id).is_none() {
            continue;
        }
        let commit = match git.find_commit(id) {
            Ok(commit) => commit,
            Err(_) => continue,
        };
        let Ok(decoded) = commit.decode() else {
            continue;
        };
        let all_parents = shallow.parents_from_decoded(&id, &decoded);
        records.push(read_commit_decoded(id, &decoded, &all_parents)?);

        let step_parents = if first_parent_only {
            &all_parents[..all_parents.len().min(1)]
        } else {
            &all_parents[..]
        };
        for &parent in step_parents {
            let entry = waiting.entry(parent).or_insert(0);
            *entry = entry.saturating_sub(1);
            if *entry == 0 {
                if let Some(&date) = dates.get(&parent) {
                    ready.push((date, Reverse(sequence), parent));
                    sequence += 1;
                }
            }
        }
    }

    Ok(records)
}

#[inline]
fn decoded_author_date(decoded: &gix::objs::CommitRef<'_>) -> i64 {
    decoded
        .author()
        .ok()
        .and_then(|author| author.time().ok().map(|time| time.seconds))
        .unwrap_or(0)
}

#[inline]
fn decoded_shallow_parents(
    id: &ObjectId,
    decoded: &gix::objs::CommitRef<'_>,
    shallow: &Shallow,
    first_parent_only: bool,
) -> Vec<ObjectId> {
    let mut parents = shallow.parents_from_decoded(id, decoded);
    if first_parent_only {
        parents.truncate(1);
    }
    parents
}

/// Read the fields the graph renders out of a commit object.
///
/// `shallow` is the repository's shallow boundary: a boundary commit is reported without parents,
/// as git reports it, rather than with parents that were never fetched.
pub fn read_commit(commit: &gix::Commit<'_>, shallow: &Shallow) -> Result<CommitRecord> {
    let decoded = commit
        .decode()
        .git_ctx("Could not decode the commit object")?;
    let id = commit.id().detach();
    let parents = shallow.parents_from_decoded(&id, &decoded);
    read_commit_decoded(id, &decoded, &parents)
}

fn read_commit_decoded(
    id: ObjectId,
    decoded: &gix::objs::CommitRef<'_>,
    parents: &[ObjectId],
) -> Result<CommitRecord> {
    let author = decoded
        .author()
        .git_ctx("Could not decode the commit author")?;
    let committer = decoded
        .committer()
        .git_ctx("Could not decode the commit committer")?;
    let encoding = CommitEncoding::from_decoded(decoded);

    Ok(CommitRecord {
        hash: id.to_string(),
        parents: parents.iter().map(ToString::to_string).collect(),
        author: encoding.decode(author.name),
        email: encoding.decode(author.email),
        // The graph's date column follows git's default and shows the *committer* date.
        date: committer.time().map(|time| time.seconds).unwrap_or(0),
        author_date: author.time().map(|time| time.seconds).unwrap_or(0),
        message: text::commit_subject_from_bytes(decoded.message, &encoding),
    })
}

/// Pre-lower the author patterns once per walk.
fn prepare_author_patterns(authors: &[String]) -> Vec<String> {
    authors
        .iter()
        .map(|author| format!("{} <", author.to_lowercase()))
        .collect()
}

/// Match `git log --author=<name> <`, case-insensitively, over the re-encoded author header.
fn decoded_matches_author(decoded: &gix::objs::CommitRef<'_>, patterns: &[String]) -> Result<bool> {
    let author = decoded
        .author()
        .git_ctx("Could not decode the commit author")?;
    let encoding = CommitEncoding::from_decoded(decoded);
    let name = encoding.decode_cow(author.name);
    let email = encoding.decode_cow(author.email);
    let mut haystack = String::with_capacity(name.len() + email.len() + 3);
    haystack.push_str(&name);
    haystack.push_str(" <");
    haystack.push_str(&email);
    haystack.push('>');
    let lower = haystack.to_lowercase();
    Ok(patterns.iter().any(|pattern| lower.contains(pattern)))
}

/// An entry of a tree, as far as comparing two of them goes: the mode and the object id are the
/// whole of a tree entry's content.
type PathEntry = (gix::object::tree::EntryMode, ObjectId);

/// Per-walk memoization for path-filtered history walks.
struct PathLookupCache {
    commit_graph: Option<gix::commitgraph::Graph>,
    commit_trees: HashMap<ObjectId, ObjectId>,
    step_cache: HashMap<(ObjectId, usize, usize), Option<PathEntry>>,
    buf: Vec<u8>,
}

impl PathLookupCache {
    fn new(git: &gix::Repository) -> Self {
        Self {
            commit_graph: git.commit_graph_if_enabled().ok().flatten(),
            commit_trees: HashMap::new(),
            step_cache: HashMap::new(),
            buf: Vec::new(),
        }
    }

    fn commit_tree_id(&mut self, git: &gix::Repository, commit_id: ObjectId) -> Option<ObjectId> {
        if let Some(&tree_id) = self.commit_trees.get(&commit_id) {
            return Some(tree_id);
        }
        if let Some(cg) = &self.commit_graph {
            if let Some(commit) = cg.commit_by_id(commit_id) {
                let tree_id = commit.root_tree_id().to_owned();
                self.commit_trees.insert(commit_id, tree_id);
                return Some(tree_id);
            }
        }
        use gix::objs::Find;
        let data = git.objects.try_find(&commit_id, &mut self.buf).ok()??;
        if data.kind != gix::objs::Kind::Commit {
            return None;
        }
        let tree_id = gix::objs::CommitRefIter::from_bytes(data.data, git.object_hash())
            .tree_id()
            .ok()?;
        self.commit_trees.insert(commit_id, tree_id);
        Some(tree_id)
    }

    fn tree_entry(
        &mut self,
        git: &gix::Repository,
        tree_id: ObjectId,
        path_idx: usize,
        depth: usize,
        component: &str,
    ) -> Result<Option<PathEntry>> {
        let key = (tree_id, path_idx, depth);
        if let Some(&cached) = self.step_cache.get(&key) {
            return Ok(cached);
        }
        if tree_id == ObjectId::empty_tree(git.object_hash()) {
            self.step_cache.insert(key, None);
            return Ok(None);
        }
        use gix::objs::Find;
        let Some(data) = git
            .objects
            .try_find(&tree_id, &mut self.buf)
            .git_ctx("Could not read the commit tree")?
        else {
            return Err(Error::git("Could not read the commit tree"));
        };
        if data.kind != gix::objs::Kind::Tree {
            self.step_cache.insert(key, None);
            return Ok(None);
        }
        let target = component.as_bytes();
        let mut found = None;
        for entry in gix::objs::TreeRefIter::from_bytes(data.data, git.object_hash()) {
            let Ok(entry) = entry else { break };
            if entry.filename == target {
                found = Some((entry.mode, entry.oid.to_owned()));
                break;
            }
        }
        self.step_cache.insert(key, found);
        Ok(found)
    }
}

/// Did this commit change anything below one of `split_paths`?
fn touches_paths_cached(
    git: &gix::Repository,
    tree_id: ObjectId,
    parents: &[ObjectId],
    split_paths: &[Vec<&str>],
    first_parent_only: bool,
    cache: &mut PathLookupCache,
) -> Result<bool> {
    if parents.is_empty() {
        return changes_paths_cached(git, None, tree_id, split_paths, cache);
    }
    let check_parents = if first_parent_only {
        &parents[..parents.len().min(1)]
    } else {
        parents
    };
    for &parent in check_parents {
        let parent_tree_id = cache.commit_tree_id(git, parent);
        if parent_tree_id == Some(tree_id) {
            return Ok(false);
        }
        if !changes_paths_cached(git, parent_tree_id, tree_id, split_paths, cache)? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn changes_paths_cached(
    git: &gix::Repository,
    parent_tree_id: Option<ObjectId>,
    tree_id: ObjectId,
    split_paths: &[Vec<&str>],
    cache: &mut PathLookupCache,
) -> Result<bool> {
    for (path_idx, components) in split_paths.iter().enumerate() {
        if changes_path_cached(git, parent_tree_id, tree_id, path_idx, components, cache)? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn changes_path_cached(
    git: &gix::Repository,
    parent_tree_id: Option<ObjectId>,
    tree_id: ObjectId,
    path_idx: usize,
    components: &[&str],
    cache: &mut PathLookupCache,
) -> Result<bool> {
    if components.is_empty() {
        return Ok(parent_tree_id != Some(tree_id));
    }

    let mut here = Some(tree_id);
    let mut there = parent_tree_id;
    let last_depth = components.len() - 1;

    for (depth, &component) in components.iter().enumerate() {
        if here == there {
            return Ok(false);
        }
        let here_entry = match here {
            Some(oid) => cache.tree_entry(git, oid, path_idx, depth, component)?,
            None => None,
        };
        let there_entry = match there {
            Some(oid) => cache.tree_entry(git, oid, path_idx, depth, component)?,
            None => None,
        };

        if here_entry == there_entry {
            return Ok(false);
        }
        if depth == last_depth {
            return Ok(true);
        }
        here = match here_entry {
            Some((mode, oid)) if mode.is_tree() => Some(oid),
            _ => None,
        };
        there = match there_entry {
            Some((mode, oid)) if mode.is_tree() => Some(oid),
            _ => None,
        };
    }
    Ok(false)
}

/// Re-parent each kept commit onto its nearest ancestor that survived filtering.
fn rewrite_parents_ids(
    kept: &mut [(ObjectId, CommitRecord)],
    visited: &[(ObjectId, Vec<ObjectId>)],
) {
    if kept.is_empty() {
        return;
    }
    let shown: HashSet<ObjectId> = kept.iter().map(|(id, _)| *id).collect();
    let parents_of: HashMap<ObjectId, &[ObjectId]> = visited
        .iter()
        .map(|(id, parents)| (*id, parents.as_slice()))
        .collect();

    let mut nearest: HashMap<ObjectId, Vec<ObjectId>> = HashMap::with_capacity(visited.len());
    let mut state: HashMap<ObjectId, u8> = HashMap::with_capacity(visited.len());
    let mut stack: Vec<(ObjectId, bool)> = Vec::new();
    for (root, _) in visited {
        if state.contains_key(root) {
            continue;
        }
        stack.push((*root, false));
        while let Some((id, ready)) = stack.pop() {
            if ready {
                let mut resolved: Vec<ObjectId> = Vec::new();
                if let Some(parents) = parents_of.get(&id) {
                    let mut seen: HashSet<ObjectId> = HashSet::new();
                    for &parent in *parents {
                        if shown.contains(&parent) {
                            if seen.insert(parent) {
                                resolved.push(parent);
                            }
                        } else if let Some(ancestors) = nearest.get(&parent) {
                            for &ancestor in ancestors {
                                if seen.insert(ancestor) {
                                    resolved.push(ancestor);
                                }
                            }
                        }
                    }
                }
                state.insert(id, 2);
                nearest.insert(id, resolved);
            } else {
                if state.contains_key(&id) {
                    continue;
                }
                state.insert(id, 1);
                stack.push((id, true));
                if let Some(parents) = parents_of.get(&id) {
                    for &parent in *parents {
                        if parents_of.contains_key(&parent) && !state.contains_key(&parent) {
                            stack.push((parent, false));
                        }
                    }
                }
            }
        }
    }

    for (id, record) in kept.iter_mut() {
        if let Some(parents) = nearest.get(id) {
            record.parents = parents.iter().map(ToString::to_string).collect();
        }
    }
}

/// Ranking key for the ready set, matching what each of git's orderings prioritises.
#[derive(PartialEq, Eq)]
struct Ready {
    date: i64,
    sequence: usize,
    index: usize,
    ordering: CommitOrdering,
}

impl Ord for Ready {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        match self.ordering {
            CommitOrdering::Date | CommitOrdering::AuthorDate => self
                .date
                .cmp(&other.date)
                .then_with(|| other.sequence.cmp(&self.sequence)),
            CommitOrdering::Topo => self.sequence.cmp(&other.sequence),
        }
    }
}

impl PartialOrd for Ready {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

/// Topologically sort lightweight `WalkNode`s and return the surviving `<= limit` commit IDs
/// without allocating or cloning full `CommitRecord` strings for commits outside the page.
fn order_nodes(nodes: &[WalkNode], ordering: CommitOrdering, limit: usize) -> Vec<ObjectId> {
    let index_of: HashMap<ObjectId, usize> = nodes
        .iter()
        .enumerate()
        .map(|(index, node)| (node.id, index))
        .collect();

    let mut pending = vec![0usize; nodes.len()];
    for node in nodes {
        for parent in &node.parents {
            if let Some(&parent_index) = index_of.get(parent) {
                pending[parent_index] += 1;
            }
        }
    }

    let key = |node: &WalkNode| match ordering {
        CommitOrdering::Date => node.date,
        CommitOrdering::AuthorDate => node.author_date,
        CommitOrdering::Topo => 0,
    };

    let mut initial: Vec<usize> = (0..nodes.len())
        .filter(|&index| pending[index] == 0)
        .collect();
    if ordering == CommitOrdering::Topo {
        initial.reverse();
    }

    let mut sequence = 0usize;
    let mut ready: BinaryHeap<Ready> = BinaryHeap::with_capacity(initial.len());
    for index in initial {
        ready.push(Ready {
            date: key(&nodes[index]),
            sequence,
            index,
            ordering,
        });
        sequence += 1;
    }

    let mut ordered: Vec<ObjectId> = Vec::with_capacity(limit.min(nodes.len()));
    while let Some(next) = ready.pop() {
        if ordered.len() == limit {
            break;
        }
        for parent in &nodes[next.index].parents {
            let Some(&parent_index) = index_of.get(parent) else {
                continue;
            };
            pending[parent_index] -= 1;
            if pending[parent_index] == 0 {
                ready.push(Ready {
                    date: key(&nodes[parent_index]),
                    sequence,
                    index: parent_index,
                    ordering,
                });
                sequence += 1;
            }
        }
        ordered.push(nodes[next.index].id);
    }

    ordered
}

/// Topologically sort `records`, ranking the commits that are ready to be shown by `ordering`.
fn order(records: Vec<CommitRecord>, ordering: CommitOrdering, limit: usize) -> Vec<CommitRecord> {
    let n = records.len();
    let (parent_indices, dates, mut pending) = {
        let index_of: HashMap<&str, usize> = records
            .iter()
            .enumerate()
            .map(|(index, record)| (record.hash.as_str(), index))
            .collect();

        let mut pending = vec![0usize; n];
        let mut parent_indices: Vec<Vec<usize>> = Vec::with_capacity(n);
        let mut dates: Vec<i64> = Vec::with_capacity(n);
        for record in &records {
            let mut p_idx = Vec::with_capacity(record.parents.len());
            for parent in &record.parents {
                if let Some(&parent_index) = index_of.get(parent.as_str()) {
                    pending[parent_index] += 1;
                    p_idx.push(parent_index);
                }
            }
            parent_indices.push(p_idx);
            dates.push(match ordering {
                CommitOrdering::Date => record.date,
                CommitOrdering::AuthorDate => record.author_date,
                CommitOrdering::Topo => 0,
            });
        }
        (parent_indices, dates, pending)
    };

    let mut initial: Vec<usize> = (0..n).filter(|&index| pending[index] == 0).collect();
    if ordering == CommitOrdering::Topo {
        initial.reverse();
    }

    let mut sequence = 0usize;
    let mut ready: BinaryHeap<Ready> = BinaryHeap::with_capacity(initial.len());
    for index in initial {
        ready.push(Ready {
            date: dates[index],
            sequence,
            index,
            ordering,
        });
        sequence += 1;
    }

    let mut slots: Vec<Option<CommitRecord>> = records.into_iter().map(Some).collect();
    let mut ordered: Vec<CommitRecord> = Vec::with_capacity(limit.min(n));
    while let Some(next) = ready.pop() {
        if ordered.len() == limit {
            break;
        }
        for &parent_index in &parent_indices[next.index] {
            pending[parent_index] -= 1;
            if pending[parent_index] == 0 {
                ready.push(Ready {
                    date: dates[parent_index],
                    sequence,
                    index: parent_index,
                    ordering,
                });
                sequence += 1;
            }
        }
        if let Some(record) = slots[next.index].take() {
            ordered.push(record);
        }
    }

    ordered
}

/// Keep the commits at `pinned` on the page, wherever the walk left them.
pub fn pin_commits(
    repo: &Repo,
    records: &mut Vec<CommitRecord>,
    pinned: &[ObjectId],
) -> Result<()> {
    if pinned.is_empty() {
        return Ok(());
    }
    let git = repo.borrow();
    pin_commits_in(&git, records, pinned)
}

pub(crate) fn pin_commits_in(
    git: &gix::Repository,
    records: &mut Vec<CommitRecord>,
    pinned: &[ObjectId],
) -> Result<()> {
    if pinned.is_empty() {
        return Ok(());
    }
    let shallow = Shallow::of(git);
    let mut present: HashSet<String> = records.iter().map(|record| record.hash.clone()).collect();
    for id in pinned {
        if present.contains(&id.to_string()) {
            continue;
        }
        let Ok(commit) = git.find_commit(*id) else {
            continue;
        };
        let record = read_commit(&commit, &shallow)?;
        let position = records
            .iter()
            .position(|existing| existing.date < record.date)
            .unwrap_or(records.len());
        present.insert(record.hash.clone());
        records.insert(position, record);
    }
    Ok(())
}

/// Resolve the revisions a view load starts its walk from.
pub fn resolve_tips(repo: &Repo, revisions: &[String]) -> Result<Vec<ObjectId>> {
    let git = repo.borrow();
    resolve_tips_in(&git, revisions)
}

pub(crate) fn resolve_tips_in(
    git: &gix::Repository,
    revisions: &[String],
) -> Result<Vec<ObjectId>> {
    let mut tips = Vec::new();
    let mut seen = HashSet::new();
    let mut requested = HashSet::new();
    for revision in revisions {
        if !requested.insert(revision.as_str()) {
            continue;
        }
        if let Ok(id) = crate::repository::resolve_commit_in(git, revision) {
            if seen.insert(id) {
                tips.push(id);
            }
        }
    }
    Ok(tips)
}

/// Every ref the graph walks from when the view is showing all branches.
pub fn all_tips(repo: &Repo, include_tags: bool, include_remotes: bool) -> Result<Vec<ObjectId>> {
    let git = repo.borrow();
    all_tips_in(&git, include_tags, include_remotes)
}

pub(crate) fn all_tips_in(
    git: &gix::Repository,
    include_tags: bool,
    include_remotes: bool,
) -> Result<Vec<ObjectId>> {
    let mut tips = Vec::new();
    let mut seen = HashSet::new();

    let add = |id: ObjectId, tips: &mut Vec<ObjectId>, seen: &mut HashSet<ObjectId>| {
        if seen.insert(id) {
            tips.push(id);
        }
    };

    if let Ok(head) = git.head_id() {
        add(head.detach(), &mut tips, &mut seen);
    }

    let prefixes: &[&str] = match (include_tags, include_remotes) {
        (true, true) => &["refs/heads/", "refs/tags/", "refs/remotes/"],
        (true, false) => &["refs/heads/", "refs/tags/"],
        (false, true) => &["refs/heads/", "refs/remotes/"],
        (false, false) => &["refs/heads/"],
    };

    let platform = git.references().git_ctx("Could not read references")?;
    for prefix in prefixes {
        for mut reference in platform
            .prefixed(*prefix)
            .git_ctx("Could not read references")?
            .filter_map(std::result::Result::ok)
        {
            // Fast path: direct object ref whose header is already a Commit (all normal local and
            // remote branches, plus lightweight tags) — avoids full object inflation inside
            // `peel_to_id()`. Only symbolic refs and tag objects peel further.
            let direct_id = match reference.target() {
                gix::refs::TargetRef::Object(oid) => {
                    let oid = oid.to_owned();
                    match git.find_header(oid) {
                        Ok(header) if header.kind() == gix::object::Kind::Commit => Some(oid),
                        Ok(header) if header.kind() == gix::object::Kind::Tag => None,
                        _ => continue,
                    }
                }
                gix::refs::TargetRef::Symbolic(_) => None,
            };
            if let Some(id) = direct_id {
                add(id, &mut tips, &mut seen);
                continue;
            }
            if let Ok(id) = reference.peel_to_id() {
                let id = id.detach();
                let is_commit = git
                    .find_header(id)
                    .is_ok_and(|header| header.kind() == gix::object::Kind::Commit);
                if is_commit {
                    add(id, &mut tips, &mut seen);
                }
            }
        }
    }

    if tips.is_empty() {
        return Err(Error::not_found("The repository has no commits"));
    }
    Ok(tips)
}

/* ---------- History search ---------- */

/// How many hits the Find dialogue shows, matching the original's `--max-count=100`.
const SEARCH_LIMIT: usize = 100;

/// Search every commit message for a pattern, newest first, as `git log --all -E -i --grep`.
pub fn search_history(repo: &Repo, query: &str) -> Result<Vec<GitHistoryMatch>> {
    let matcher = regex::RegexBuilder::new(query)
        .case_insensitive(true)
        .multi_line(true)
        .build()
        .map_err(|e| Error::invalid_argument(format!("Invalid search query: {e}")))?;
    repo.reject_replace_refs()?;

    let git = repo.borrow();
    let mut tips = match all_tips_in(&git, true, true) {
        Ok(tips) => tips,
        Err(error) if error.kind == crate::error::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(error),
    };
    if let Some(stash) = stash_tip_in(&git) {
        if !tips.contains(&stash) {
            tips.push(stash);
        }
    }
    if tips.is_empty() {
        return Ok(Vec::new());
    }

    let walk = git
        .rev_walk(tips.iter().copied())
        .sorting(gix::revision::walk::Sorting::ByCommitTime(
            gix::traverse::commit::simple::CommitTimeOrder::NewestFirst,
        ))
        .all()
        .git_ctx("Could not walk the commit graph")?;

    let mut matches: Vec<GitHistoryMatch> = Vec::new();
    for info in walk {
        let info = match info {
            Ok(info) => info,
            Err(_) => break,
        };
        let commit = match git.find_commit(info.id) {
            Ok(commit) => commit,
            Err(_) => continue,
        };
        let Ok(decoded) = commit.decode() else {
            continue;
        };
        let encoding = CommitEncoding::from_decoded(&decoded);
        let raw = encoding.decode_cow(decoded.message);
        if !matcher.is_match(&raw) {
            continue;
        }
        let author = decoded
            .author()
            .git_ctx("Could not decode the commit author")?;
        matches.push(GitHistoryMatch {
            hash: info.id.to_string(),
            author: encoding.decode(author.name),
            date: author.time().map(|time| time.seconds).unwrap_or(0),
            message: text::commit_subject_from_bytes(decoded.message, &encoding),
        });
        if matches.len() >= SEARCH_LIMIT {
            break;
        }
    }
    Ok(matches)
}

/// The commit `refs/stash` points at, if a stash exists.
pub(crate) fn stash_tip_in(git: &gix::Repository) -> Option<ObjectId> {
    git.try_find_reference("refs/stash")
        .ok()
        .flatten()
        .and_then(|mut reference| reference.peel_to_id().ok())
        .map(|id| id.detach())
}

/* ---------- Commit counting ---------- */

/// Count the commits reachable from the given tips but not from `hash` — `git rev-list --count
/// <tips> ^<hash>` — which is how the view jumps straight to a pinned commit without paging.
pub fn count_commits_before(
    repo: &Repo,
    branches: Option<&[String]>,
    hash: &str,
    show_remote_branches: bool,
    include_reflogs: bool,
) -> Result<u64> {
    repo.reject_replace_refs()?;
    if include_reflogs {
        return Err(Error::unsupported(
            "Commits mentioned by reflogs are not counted by the engine",
        ));
    }
    if let Some(branches) = branches {
        if branches.iter().any(|branch| branch.starts_with("--glob=")) {
            return Err(Error::unsupported(
                "Custom branch glob patterns are not resolved by the engine",
            ));
        }
        if branches.is_empty() {
            return Err(Error::unsupported(
                "An empty branch list counts from HEAD; the engine does not guess that",
            ));
        }
    }

    let git = repo.borrow();
    let excluded_id = crate::repository::resolve_commit_in(&git, hash)?;
    let tips = match branches {
        Some(branches) => {
            let mut tips = Vec::with_capacity(branches.len());
            for branch in branches {
                tips.push(crate::repository::resolve_commit_in(&git, branch)?);
            }
            tips
        }
        None => all_tips_in(&git, true, show_remote_branches)?,
    };

    count_commits_before_paint(&git, &tips, excluded_id)
}

/// Fast commit-time priority-queue paint for `git rev-list --count <tips> ^<excluded_id>`.
///
/// Mirrors Git's `limit_list` + `mark_parents_uninteresting` in a single pass with a reusable ODB
/// buffer and optional `commit-graph` fast path — avoiding `gix_traverse::Simple::hide`'s double
/// graph build/walk overhead while still stopping early (with `SLOP = 5`) on large histories.
fn count_commits_before_paint(
    git: &gix::Repository,
    tips: &[ObjectId],
    excluded_id: ObjectId,
) -> Result<u64> {
    const VISIBLE: u8 = 1;
    const HIDDEN: u8 = 2;
    const SLOP: usize = 5;

    struct PaintNode {
        time: i64,
        flags: u8,
        propagated: u8,
        in_queue: bool,
        parents: Vec<ObjectId>,
    }

    struct Painter<'a> {
        git: &'a gix::Repository,
        shallow: Shallow,
        commit_graph: Option<gix::commitgraph::Graph>,
        buf: Vec<u8>,
        nodes: HashMap<ObjectId, PaintNode>,
        heap: BinaryHeap<(i64, Reverse<usize>, ObjectId)>,
        visible_in_queue: usize,
        seq: usize,
    }

    impl Painter<'_> {
        fn read_meta(&mut self, id: ObjectId) -> Option<(i64, Vec<ObjectId>)> {
            if let Some(cg) = &self.commit_graph {
                if let Some(commit) = cg.commit_by_id(id) {
                    let time = commit.committer_timestamp() as i64;
                    let parents = if self.shallow.is_shallow(&id) {
                        Vec::new()
                    } else {
                        commit
                            .iter_parents()
                            .filter_map(|p| p.ok().map(|pos| cg.id_at(pos).to_owned()))
                            .collect()
                    };
                    return Some((time, parents));
                }
            }
            use gix::objs::Find;
            let data = self.git.objects.try_find(&id, &mut self.buf).ok()??;
            if data.kind != gix::objs::Kind::Commit {
                return None;
            }
            let decoded =
                gix::objs::CommitRef::from_bytes(data.data, self.git.object_hash()).ok()?;
            let time = decoded
                .committer()
                .ok()
                .and_then(|c| c.time().ok().map(|t| t.seconds))
                .unwrap_or(0);
            let parents = self.shallow.parents_from_decoded(&id, &decoded);
            Some((time, parents))
        }

        fn enqueue(&mut self, id: ObjectId, add_flags: u8) -> bool {
            if let Some(node) = self.nodes.get_mut(&id) {
                let old_flags = node.flags;
                let new_flags = old_flags | add_flags;
                if new_flags == old_flags {
                    return false;
                }
                let painted_visible = old_flags == VISIBLE && (add_flags & HIDDEN) != 0;
                if node.in_queue && old_flags == VISIBLE {
                    self.visible_in_queue -= 1;
                }
                node.flags = new_flags;
                if !node.in_queue {
                    node.in_queue = true;
                    self.heap.push((node.time, Reverse(self.seq), id));
                    self.seq += 1;
                }
                return painted_visible;
            }

            let Some((time, parents)) = self.read_meta(id) else {
                return false;
            };
            if add_flags == VISIBLE {
                self.visible_in_queue += 1;
            }
            self.nodes.insert(
                id,
                PaintNode {
                    time,
                    flags: add_flags,
                    propagated: 0,
                    in_queue: true,
                    parents,
                },
            );
            self.heap.push((time, Reverse(self.seq), id));
            self.seq += 1;
            false
        }
    }

    let mut painter = Painter {
        git,
        shallow: Shallow::of(git),
        commit_graph: git.commit_graph_if_enabled().ok().flatten(),
        buf: Vec::new(),
        nodes: HashMap::new(),
        heap: BinaryHeap::new(),
        visible_in_queue: 0,
        seq: 0,
    };

    painter.enqueue(excluded_id, HIDDEN);
    for &tip in tips {
        painter.enqueue(tip, VISIBLE);
    }

    let mut slop = SLOP;
    while let Some((_, _, id)) = painter.heap.pop() {
        let (to_propagate, parents, is_hidden) = {
            let Some(node) = painter.nodes.get_mut(&id) else {
                continue;
            };
            if !node.in_queue {
                continue;
            }
            node.in_queue = false;
            if node.flags == VISIBLE {
                painter.visible_in_queue -= 1;
            }
            let diff = node.flags & !node.propagated;
            node.propagated |= diff;
            (diff, node.parents.clone(), (node.flags & HIDDEN) != 0)
        };
        if to_propagate == 0 {
            continue;
        }

        let mut painted_existing_visible = false;
        for parent in parents {
            if painter.enqueue(parent, to_propagate) {
                painted_existing_visible = true;
            }
        }

        if painter.visible_in_queue == 0 {
            if is_hidden && !painted_existing_visible {
                slop = slop.saturating_sub(1);
                if slop == 0 {
                    break;
                }
            } else {
                slop = SLOP;
            }
        } else {
            slop = SLOP;
        }
    }

    // In-memory propagation of HIDDEN across already-loaded commits (Git's
    // `mark_parents_uninteresting`), handling clock skew without extra ODB I/O.
    let mut pending: Vec<ObjectId> = painter
        .nodes
        .iter()
        .filter_map(|(&id, node)| {
            ((node.flags & HIDDEN) != 0 && (node.propagated & HIDDEN) == 0).then_some(id)
        })
        .collect();
    while let Some(id) = pending.pop() {
        let parents = {
            let Some(node) = painter.nodes.get_mut(&id) else {
                continue;
            };
            node.propagated |= HIDDEN;
            node.parents.clone()
        };
        for parent in parents {
            if let Some(pnode) = painter.nodes.get_mut(&parent) {
                if (pnode.flags & HIDDEN) == 0 {
                    pnode.flags |= HIDDEN;
                    pending.push(parent);
                }
            }
        }
    }

    Ok(painter
        .nodes
        .values()
        .filter(|node| node.flags == VISIBLE)
        .count() as u64)
}

/* ---------- Authors ---------- */

/// The distinct commit authors of the current branch's history — what `git shortlog -s -n -e`
/// is parsed into: aggregated per (name, email), ordered by commit count (most first), then
/// de-duplicated by name (the first, most-prolific spelling wins) and sorted by name.
pub fn authors(repo: &Repo) -> Result<Vec<GitAuthor>> {
    repo.reject_replace_refs()?;
    let git = repo.borrow();
    let head = git
        .head_id()
        .map_err(|_| Error::not_found("The repository has no commits"))?;

    let mut counts: HashMap<(String, String), usize> = HashMap::new();
    for info in git
        .rev_walk(std::iter::once(head))
        .all()
        .git_ctx("Could not walk the commit graph")?
    {
        let info = match info {
            Ok(info) => info,
            Err(_) => break,
        };
        let Ok(commit) = git.find_commit(info.id) else {
            continue;
        };
        let Ok(decoded) = commit.decode() else {
            continue;
        };
        let Ok(author) = decoded.author() else {
            continue;
        };
        let encoding = CommitEncoding::from_decoded(&decoded);
        let name = encoding.decode_cow(author.name);
        let email = encoding.decode_cow(author.email);
        if counts.len() <= 64 {
            if let Some((_, count)) = counts
                .iter_mut()
                .find(|((k_name, k_email), _)| k_name == name.as_ref() && k_email == email.as_ref())
            {
                *count += 1;
                continue;
            }
        }
        *counts
            .entry((name.into_owned(), email.into_owned()))
            .or_insert(0) += 1;
    }

    let mut ordered: Vec<((String, String), usize)> = counts.into_iter().collect();
    ordered.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    let mut seen: HashSet<String> = HashSet::new();
    let mut authors: Vec<GitAuthor> = Vec::new();
    for ((name, email), _count) in ordered {
        if seen.insert(name.clone()) {
            authors.push(GitAuthor { name, email });
        }
    }
    authors.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(authors)
}
