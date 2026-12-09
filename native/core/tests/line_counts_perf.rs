//! Timing probes for the line-counts batches the Commit Details view settles a many-file commit
//! with. `#[ignore]`d — it builds a 5000-file fixture and exists to be run explicitly when
//! touching [`git_graph_core::diff::line_counts`] (run with `cargo test --release -- --ignored`).

#[macro_use]
mod common;

use git_graph_core::diff;
use git_graph_core::repository::Repo;

use common::TestRepo;
use std::time::Instant;

fn open(repo: &TestRepo) -> Repo {
    Repo::discover(repo.path()).expect("could not open the fixture repository")
}

#[test]
#[ignore]
fn times_line_counts_batches_over_a_5000_file_commit() {
    require_git!();
    let mut repo = TestRepo::new();

    // Base commit: 5000 files, then modify every one of them in a second commit.
    for i in 0..5000 {
        repo.write(
            &format!("dir{}/file{}.txt", i % 60, i),
            &format!("line one {i}\nline two {i}\n"),
        );
        if i % 500 == 499 {
            repo.commit("base");
        }
    }
    repo.commit("base");
    for i in 0..5000 {
        repo.write(
            &format!("dir{}/file{}.txt", i % 60, i),
            &format!("line one {i}\nline two {i}\nline three {i}\nline four {i}\n"),
        );
    }
    let head = repo.commit("modified");

    // The fixture starts as ~10000 loose objects — the layout of a commit that was just created
    // (and the worst case for per-object cold reads). Pack it unless the probe is asked to keep
    // the loose layout, and time the layout under test.
    let loose_stats = std::fs::read_dir(repo.path().join(".git/objects"))
        .map(|d| d.count())
        .unwrap_or(0);
    if std::env::var("LINE_COUNTS_PROBE_LOOSE").is_err() {
        repo.git(&["repack", "-adq"]);
    }
    let packed_stats = std::fs::read_dir(repo.path().join(".git/objects/pack"))
        .map(|d| d.count())
        .unwrap_or(0);
    println!("object dirs before repack: {loose_stats}, pack files after: {packed_stats}");

    let engine = open(&repo);
    let paths: Vec<String> = (0..5000)
        .map(|i| format!("dir{}/file{}.txt", i % 60, i))
        .collect();

    // Cold ODB reads first — before line_counts touches anything: 200 pairs of untouched blobs.
    {
        let pairs = blob_pairs(&repo, &format!("{head}^"), &head, 200);
        let git = engine.borrow();
        let t = Instant::now();
        for (old_hex, new_hex) in &pairs {
            let old = git
                .find_object(gix::hash::ObjectId::from_hex(old_hex.as_bytes()).unwrap())
                .unwrap();
            std::hint::black_box(old.data.to_vec());
            let new = git
                .find_object(gix::hash::ObjectId::from_hex(new_hex.as_bytes()).unwrap())
                .unwrap();
            std::hint::black_box(new.data.to_vec());
        }
        println!("COLD find_object {} pairs: {:?}", pairs.len(), t.elapsed());
        let t = Instant::now();
        for (old_hex, new_hex) in &pairs {
            let old = git
                .find_object(gix::hash::ObjectId::from_hex(old_hex.as_bytes()).unwrap())
                .unwrap();
            std::hint::black_box(old.data.to_vec());
            let new = git
                .find_object(gix::hash::ObjectId::from_hex(new_hex.as_bytes()).unwrap())
                .unwrap();
            std::hint::black_box(new.data.to_vec());
        }
        println!("WARM find_object {} pairs: {:?}", pairs.len(), t.elapsed());
    }

    // Walk-only probe: a wanted set that matches nothing still runs the whole tree diff.
    let t = Instant::now();
    let _ = diff::line_counts(&engine, None, &head, &["not-there.txt".to_string()]).unwrap();
    println!("engine walk only (0 counted): {:?}", t.elapsed());

    // The viewport batch the view settles first, then every background chunk of 200 paths.
    let t = Instant::now();
    let _ = diff::line_counts(&engine, None, &head, &paths[0..60]).unwrap();
    println!("engine visible batch (60 paths): {:?}", t.elapsed());

    // The same batch again: everything warm, isolates repeat cost.
    let t = Instant::now();
    let _ = diff::line_counts(&engine, None, &head, &paths[0..60]).unwrap();
    println!("engine same 60 paths again: {:?}", t.elapsed());

    let mut total = std::time::Duration::ZERO;
    let mut max = std::time::Duration::ZERO;
    let mut chunks = 0;
    for start in (60..5000).step_by(200) {
        let end = (start + 200).min(5000);
        let t = Instant::now();
        let counts = diff::line_counts(&engine, None, &head, &paths[start..end]).unwrap();
        assert_eq!(counts.len(), end - start);
        let e = t.elapsed();
        total += e;
        if e > max {
            max = e;
        }
        chunks += 1;
    }
    println!(
        "engine background chunks: {chunks}, total {:?}, max chunk {:?}",
        total, max
    );

    // The CLI backend's cost for the same data: one whole-diff numstat pass.
    let t = Instant::now();
    let out = repo.git(&[
        "diff",
        "--numstat",
        "--find-renames",
        "-z",
        &format!("{head}^"),
        &head,
    ]);
    println!(
        "CLI numstat whole diff: {:?} ({} bytes)",
        t.elapsed(),
        out.len()
    );

    // Raw ODB reads of 200 blob pairs — the data movement the counting needs, without the
    // engine's resource-cache platform.
    let pairs = blob_pairs(&repo, &format!("{head}^"), &head, 200);
    let git = engine.borrow();
    let t = Instant::now();
    for (old_hex, new_hex) in &pairs {
        let old = git
            .find_object(gix::hash::ObjectId::from_hex(old_hex.as_bytes()).unwrap())
            .unwrap();
        let new = git
            .find_object(gix::hash::ObjectId::from_hex(new_hex.as_bytes()).unwrap())
            .unwrap();
        std::hint::black_box((old.data.len(), new.data.len()));
    }
    println!("raw blob reads {} pairs: {:?}", pairs.len(), t.elapsed());
    drop(git);

    // The same pairs counted end to end without the platform: raw reads + intern + Myers.
    let git = engine.borrow();
    let t = Instant::now();
    for (old_hex, new_hex) in &pairs {
        let old = git
            .find_object(gix::hash::ObjectId::from_hex(old_hex.as_bytes()).unwrap())
            .unwrap();
        let new = git
            .find_object(gix::hash::ObjectId::from_hex(new_hex.as_bytes()).unwrap())
            .unwrap();
        let input = gix::diff::blob::InternedInput::new(old.data.as_slice(), new.data.as_slice());
        let d = gix::diff::blob::Diff::compute(gix::diff::blob::Algorithm::Myers, &input);
        std::hint::black_box((d.count_additions(), d.count_removals()));
    }
    println!("raw reads + Myers {} pairs: {:?}", pairs.len(), t.elapsed());
}

/// The first `count` changed paths' blob hashes on both sides, via the CLI's tree listings.
fn blob_pairs(
    repo: &TestRepo,
    old_rev: &str,
    new_rev: &str,
    count: usize,
) -> Vec<(String, String)> {
    let parse = |out: &str| -> Vec<(String, String)> {
        let mut map = Vec::new();
        for entry in out.split('\0').filter(|e| !e.is_empty()) {
            let (meta, path) = entry.split_once('\t').expect("ls-tree entry");
            let hash = meta
                .split_whitespace()
                .nth(2)
                .expect("ls-tree hash")
                .to_string();
            map.push((path.to_string(), hash));
        }
        map
    };
    let old_map = parse(&repo.git(&["ls-tree", "-r", "-z", old_rev]));
    let new_map = parse(&repo.git(&["ls-tree", "-r", "-z", new_rev]));
    let old_by_path: std::collections::HashMap<String, String> = old_map.into_iter().collect();
    new_map
        .into_iter()
        .filter(|(path, _)| old_by_path.contains_key(path))
        .take(count)
        .filter_map(|(path, new_hex)| {
            old_by_path
                .get(&path)
                .cloned()
                .map(|old_hex| (old_hex, new_hex))
        })
        .collect()
}
