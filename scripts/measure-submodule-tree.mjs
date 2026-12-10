/**
 * Time the Submodule Management dialog's tree on a repository, on each backend.
 *   node scripts/measure-submodule-tree.mjs <repo-path> [runs]
 * Reports how long `getSubmoduleTree` takes through the backend the extension builds (the Rust
 * engine, falling back to the `git` CLI), and through the `git` CLI backend on its own.
 */
import { performance } from 'node:perf_hooks';

const repo = process.argv[2];
const runs = Number(process.argv[3] || 5);

const { createBackend, CliBackend } = await import('../out/backend/index.js');
const count = (nodes) => nodes.reduce((total, node) => total + 1 + count(node.children), 0);

for (const [label, backend] of [['rust (engine)', createBackend()], ['git-cli', new CliBackend()]]) {
	const times = [];
	let nodes;
	for (let i = 0; i < runs; i++) {
		const started = performance.now();
		nodes = await backend.getSubmoduleTree(repo);
		times.push(performance.now() - started);
	}
	const median = times.slice().sort((a, b) => a - b)[Math.floor(times.length / 2)];
	console.log(label.padEnd(14), String(count(nodes)).padStart(3), 'submodules', times.map((ms) => ms.toFixed(0).padStart(7) + 'ms').join(''), '   median', median.toFixed(0) + 'ms');
}
