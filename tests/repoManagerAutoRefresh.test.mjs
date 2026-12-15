/**
 * The `git-graph-rs.repository.autoRefresh` opt-out: with it enabled (the default, the upstream
 * behaviour) the RepoManager watches every workspace folder with a VS Code FileSystemWatcher to
 * discover repositories being added or removed, and watches for External Configuration Files
 * being created or modified (their pins are imported, a newer export is offered for import); with
 * it disabled neither watcher is created at all, and toggling the setting at runtime starts and
 * stops both live. These tests pin the RepoManager side of that contract (the repo-level watcher,
 * the background poll and the refresh on show are gated in GitGraphView; `tests/webviewRealPipeline.test.mjs`
 * boots the real view and pins that the whole extension then holds no FileSystemWatcher).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Module } from 'node:module';
import { describe, it, afterEach } from 'node:test';

/* The stand-in for the extension host (src/repoManager.ts requires 'vscode' directly). The
 * configuration is table-driven, so tests can set `repository.autoRefresh` before construction
 * and flip it between runtime events. */
let configValues = {};
const watcherStubs = [];
const workspaceFolderHandlers = [];
const vscodeStub = {
	Uri: { file: (p) => ({ fsPath: p, path: p }) },
	env: { language: 'en' },
	ViewColumn: { Active: 1, Beside: 2, One: 1, Two: 2, Three: 3, Four: 4, Five: 5, Six: 6, Seven: 7, Eight: 8, Nine: 9 },
	workspace: {
		workspaceFolders: [],
		createFileSystemWatcher: (pattern) => {
			const handlers = { pattern, disposed: false };
			watcherStubs.push(handlers);
			return {
				pattern,
				onDidCreate: () => {},
				onDidChange: () => {},
				onDidDelete: () => {},
				dispose: () => { handlers.disposed = true; }
			};
		},
		onDidChangeWorkspaceFolders: (cb) => {
			workspaceFolderHandlers.push(cb);
			return { dispose() {} };
		},
		getConfiguration: () => ({
			get: (section, defaultValue) => (section in configValues ? configValues[section] : defaultValue),
			has: (section) => section in configValues,
			inspect: () => undefined,
			update: () => Promise.resolve()
		})
	}
};
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
	if (request === 'vscode') return vscodeStub;
	return originalLoad.apply(this, arguments);
};

const { RepoManager } = await import('../out/repoManager.js');

/** The fakes cover everything startupTasks touches with an empty repository state; `overrides` seeds it. */
function makeRepoManager({ repos = {}, repoRoot = async () => null, savedRepos = [] } = {}) {
	const configHandlers = [];
	const manager = new RepoManager(
		{ repoRoot, trackRemoteTags: async () => {}, getSubmodules: async () => [], closeRepository() {} },
		{ getRepos: () => ({ ...repos }), getIgnoredRepos: () => [], saveRepos: (state) => { savedRepos.push(state); }, setIgnoredRepos() {} },
		(handler) => {
			configHandlers.push(handler);
			return { dispose() {} };
		},
		{ log() {}, logError() {} }
	);
	return { manager, configHandlers };
}

/** Fire the configuration change event the RepoManager subscribed to. */
function emitConfigChange(configHandlers, section) {
	const event = { affectsConfiguration: (s) => s === section };
	for (const handler of configHandlers) handler(event);
}

/** Let the (unawaited) async startupTasks run to completion. */
async function settleStartup() {
	await new Promise((resolve) => setTimeout(resolve, 25));
}

/** Poll until `predicate` holds: the queues of the RepoManager drain asynchronously. */
async function waitFor(predicate, timeoutMs = 2000) {
	for (let waited = 0; waited < timeoutMs && !predicate(); waited += 25) {
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	return predicate();
}

const isFolderWatcher = (watcher) => watcher.pattern.endsWith('/**');
const isConfigWatcher = (watcher) => watcher.pattern === '**/.vscode/git-graph-rs.json';
const live = (watchers) => watchers.filter((w) => !w.disposed);
const patterns = (watchers) => watchers.map((w) => w.pattern);

afterEach(() => {
	// Test-scoped state lives on the module-level stubs: clear what each test set
	configValues = {};
	workspaceFolderHandlers.length = 0;
	watcherStubs.splice(0);
});

describe('RepoManager watching vs. repository.autoRefresh', () => {
	it('watches each workspace folder and the External Configuration Files while autoRefresh is enabled (the default)', async () => {
		const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-ws-a-'));
		const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-ws-b-'));
		vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: dirA } }, { uri: { fsPath: dirB } }];
		try {
			const { manager } = makeRepoManager();
			await settleStartup();

			assert.deepEqual(patterns(live(watcherStubs.filter(isFolderWatcher))), [dirA.replace(/\\/g, '/') + '/**', dirB.replace(/\\/g, '/') + '/**'],
				'one watcher per workspace folder');
			assert.deepEqual(patterns(live(watcherStubs.filter(isConfigWatcher))), ['**/.vscode/git-graph-rs.json'],
				'one watcher for the External Configuration Files');
			assert.ok(manager instanceof RepoManager, 'the manager started up cleanly');
		} finally {
			fs.rmSync(dirA, { recursive: true, force: true });
			fs.rmSync(dirB, { recursive: true, force: true });
		}
	});

	it('creates no file system watcher at all when autoRefresh is disabled', async () => {
		configValues['repository.autoRefresh'] = false;
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-ws-off-'));
		vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: dir } }];
		try {
			makeRepoManager();
			await settleStartup();

			assert.deepEqual(patterns(watcherStubs), [],
				'neither the workspace folder nor the External Configuration Files are watched, got: ' + JSON.stringify(patterns(watcherStubs)));
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it('stops and restarts both watchings when the setting changes at runtime', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-ws-rt-'));
		vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: dir } }];
		// Sorted: the External Configuration File watcher is created by the constructor, the folder
		// watchers at the end of the startup scan - the order says nothing about the contract
		const expected = ['**/.vscode/git-graph-rs.json', dir.replace(/\\/g, '/') + '/**'].sort();
		const livePatterns = () => patterns(live(watcherStubs)).sort();
		try {
			const { configHandlers } = makeRepoManager();
			await settleStartup();
			assert.deepEqual(livePatterns(), expected, 'watching while enabled');

			// The handler reads the setting at event time: flip the stubbed configuration first,
			// then deliver the event (an irrelevant section must not touch the watching)
			emitConfigChange(configHandlers, 'git-graph-rs.maxDepthOfRepoSearch');
			assert.deepEqual(livePatterns(), expected, 'an unrelated setting change keeps the watching');

			configValues['repository.autoRefresh'] = false;
			emitConfigChange(configHandlers, 'git-graph-rs.repository.autoRefresh');
			assert.deepEqual(livePatterns(), [],
				'disabling disposed every watcher, the External Configuration File one included, still live: ' + JSON.stringify(livePatterns()));

			configValues['repository.autoRefresh'] = true;
			emitConfigChange(configHandlers, 'git-graph-rs.repository.autoRefresh');
			assert.deepEqual(livePatterns(), expected, 're-enabling restarted both watchings');
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it('still reads the External Configuration Files on activation when autoRefresh is disabled', async () => {
		configValues['repository.autoRefresh'] = false;
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-ws-cfg-'));
		const repo = dir.replace(/\\/g, '/');
		// A repository known from a previous session without pins, whose External Configuration File
		// (edited while the editor was closed) pins a branch: nothing watches for it now, so the
		// activation read is what applies it
		fs.mkdirSync(path.join(dir, '.vscode'));
		fs.writeFileSync(path.join(dir, '.vscode', 'git-graph-rs.json'), JSON.stringify({ pinnedBranches: ['main'] }));
		vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: dir } }];
		const savedRepos = [];
		try {
			makeRepoManager({ repos: { [repo]: { pinnedBranches: [], pinnedCommits: [] } }, repoRoot: async (p) => (p === repo ? repo : null), savedRepos });
			await settleStartup();

			const pinsOf = (state) => (state[repo] === undefined ? undefined : state[repo].pinnedBranches);
			assert.equal(await waitFor(() => savedRepos.some((state) => pinsOf(state).join() === 'main')), true,
				'the pins of the External Configuration File were imported on activation, got: ' + JSON.stringify(savedRepos.map(pinsOf)));
			assert.deepEqual(patterns(watcherStubs), [], 'and no file system watcher was created for it, got: ' + JSON.stringify(patterns(watcherStubs)));
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
