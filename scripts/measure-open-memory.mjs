/**
 * Measure how much memory the native engine commits when it opens a repository (issue #19).
 *   node scripts/measure-open-memory.mjs <repo-path>
 * Reports process private/commit bytes (via PowerShell on Windows) around openRepository and a
 * first-page loadCommits.
 */
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const addon = createRequire(import.meta.url)(path.join(root, 'native', 'win32-x64-msvc', 'git-graph.node'));
const repo = process.argv[2];

function mem(label) {
	const out = execFileSync('powershell', ['-NoProfile', '-Command',
		`$p=Get-Process -Id ${process.pid}; "$($p.PrivateMemorySize64) $($p.WorkingSet64) $($p.VirtualMemorySize64)"`]).toString().trim().split(' ').map(Number);
	const mb = (n) => (n / 1048576).toFixed(0).padStart(7) + ' MB';
	console.log(label.padEnd(28), 'private/commit', mb(out[0]), ' working set', mb(out[1]), ' virtual', mb(out[2]));
}

mem('baseline');
await addon.openRepository(repo);
mem('after openRepository');
await addon.loadCommits(repo, JSON.stringify({ branches: null, maxCommits: 300, showTags: true, showRemoteBranches: true, includeCommitsMentionedByReflogs: false, onlyFollowFirstParent: false, commitOrdering: 'date', remotes: [], hideRemotes: [], stashes: [] })).then(() => mem('after loadCommits'), (e) => console.log('loadCommits error:', String(e).slice(0, 200)));
