/**
 * Tests for the recursive Submodule Management backend (`DataSource.getSubmoduleTree`,
 * `addSubmodule`, `updateSubmodule`, `syncSubmodule`, `deinitSubmodule`, `removeSubmodule`)
 * and the tree-structured Submodule Management overlay (`SubmoduleDialog` in the Settings
 * Widget's Repository Tools).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Module } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { bootView } from './webviewHarness.mjs';

const vscodeStub = {
	Uri: { file: (p) => ({ fsPath: p, path: p }) },
	env: { language: 'en' },
	ViewColumn: { Active: 1, Beside: 2, One: 1, Two: 2, Three: 3, Four: 4, Five: 5, Six: 6, Seven: 7, Eight: 8, Nine: 9 },
	window: {
		showWarningMessage: async () => undefined,
		showErrorMessage: async () => undefined
	},
	workspace: {
		getConfiguration: () => ({
			get: (_section, defaultValue) => defaultValue,
			has: () => false,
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

const { DataSource } = await import('../out/dataSource.js');
const { CliBackend, NativeBackend } = await import('../out/backend/index.js');
const { isAddonAvailable } = await import('../out/backend/addon.js');

function makeDataSource() {
	return new DataSource(
		{ path: 'git', version: '2.45.0' },
		() => ({ dispose() {} }),
		() => ({ dispose() {} }),
		{ log() {}, logCmd() {} }
	);
}

/**
 * Assert that the Rust engine and the git CLI backend answer the same tree for a repository.
 * The two may spell a path differently (separators, case, a short name for a long one); both are
 * resolved before comparing, which is what the extension has to do with them anyway.
 */
async function assertBackendsAgree(repo) {
	if (!isAddonAvailable()) return;
	const real = (value) => (fs.existsSync(value) ? fs.realpathSync.native(value) : value).replace(/\\/g, '/').toLowerCase();
	const normalise = (nodes) => nodes.map((node) => ({
		...node,
		absolutePath: real(node.absolutePath),
		parentRepoPath: real(node.parentRepoPath),
		children: normalise(node.children)
	}));
	const [engine, cli] = await Promise.all([
		new NativeBackend().getSubmoduleTree(repo),
		new CliBackend().getSubmoduleTree(repo)
	]);
	assert.deepEqual(normalise(engine), normalise(cli));
}

function click(h, elem) {
	elem.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
}

function spyOnRequests(h) {
	const requests = [];
	const originalPostMessage = h.window.VSCODE_API.postMessage;
	h.window.VSCODE_API.postMessage = (message) => {
		requests.push(message);
		originalPostMessage(message);
	};
	return requests;
}

describe('Nested Submodule tree operations (DataSource)', () => {
	let dataSource;
	let tmpRoot;
	let mainRepo;
	let remoteAlpha;
	let remoteBeta;
	let remoteNestedOne;
	let remoteNestedTwo;
	let remoteNestedThree;

	function git(args, cwd) {
		return execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8' });
	}

	function createOriginRepo(name, filename = 'README.md') {
		const dir = path.join(tmpRoot, name);
		fs.mkdirSync(dir, { recursive: true });
		git(['init', '-b', 'main'], dir);
		git(['config', 'user.email', 'test@example.com'], dir);
		git(['config', 'user.name', 'Test'], dir);
		fs.writeFileSync(path.join(dir, filename), `initial ${name}\n`);
		git(['add', filename], dir);
		git(['commit', '-m', `init ${name}`], dir);
		return dir;
	}

	before(() => {
		dataSource = makeDataSource();
		tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gg-submodule-test-')));

		remoteNestedOne = createOriginRepo('remote-nested-one');
		remoteNestedTwo = createOriginRepo('remote-nested-two');
		remoteNestedThree = createOriginRepo('remote-nested-three');
		remoteAlpha = createOriginRepo('remote-alpha');
		remoteBeta = createOriginRepo('remote-beta');

		// Add two nested submodules inside remoteAlpha so main -> libs/alpha -> [nested/one, nested/two]
		git(['submodule', 'add', remoteNestedOne, 'nested/one'], remoteAlpha);
		git(['submodule', 'add', remoteNestedTwo, 'nested/two'], remoteAlpha);
		git(['commit', '-m', 'add nested submodules'], remoteAlpha);

		mainRepo = createOriginRepo('main-repo');
		git(['config', 'protocol.file.allow', 'always'], mainRepo);
		git(['submodule', 'add', remoteAlpha, 'libs/alpha'], mainRepo);
		git(['submodule', 'add', remoteBeta, 'libs/beta'], mainRepo);
		git(['commit', '-m', 'add top-level submodules'], mainRepo);
		git(['submodule', 'update', '--init', '--recursive'], mainRepo);
	});

	after(() => {
		dataSource?.dispose();
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	});

	it('builds a recursive tree reflecting main -> submodule -> multiple nested submodules', async () => {
		const result = await dataSource.getSubmoduleTree(mainRepo);
		assert.equal(result.error, null);
		assert.equal(result.submodules.length, 2);

		const alpha = result.submodules.find((s) => s.path === 'libs/alpha');
		const beta = result.submodules.find((s) => s.path === 'libs/beta');
		assert.ok(alpha !== undefined, 'libs/alpha must be present');
		assert.ok(beta !== undefined, 'libs/beta must be present');

		assert.equal(alpha.status, 'clean');
		assert.equal(alpha.dirty, false);
		assert.equal(alpha.fullRelativePath, 'libs/alpha');
		assert.equal(alpha.children.length, 2, 'libs/alpha must contain two nested submodules');

		const nestedOne = alpha.children.find((c) => c.path === 'nested/one');
		const nestedTwo = alpha.children.find((c) => c.path === 'nested/two');
		assert.ok(nestedOne !== undefined);
		assert.ok(nestedTwo !== undefined);
		assert.equal(nestedOne.fullRelativePath, 'libs/alpha/nested/one');
		assert.equal(nestedTwo.fullRelativePath, 'libs/alpha/nested/two');
		assert.equal(path.resolve(nestedOne.parentRepoPath), path.resolve(alpha.absolutePath));
		assert.equal(nestedOne.status, 'clean');
		assert.equal(nestedOne.children.length, 0);

		assert.equal(beta.status, 'clean');
		assert.equal(beta.children.length, 0);

		await assertBackendsAgree(mainRepo);
	});

	it('detects dirty working tree inside a nested submodule', async () => {
		const beforeTree = await dataSource.getSubmoduleTree(mainRepo);
		const nestedOne = beforeTree.submodules.find((s) => s.path === 'libs/alpha').children.find((c) => c.path === 'nested/one');
		const tempFile = path.join(nestedOne.absolutePath, 'dirty.txt');
		fs.writeFileSync(tempFile, 'uncommitted\n');

		try {
			const dirtyTree = await dataSource.getSubmoduleTree(mainRepo);
			const updatedNestedOne = dirtyTree.submodules.find((s) => s.path === 'libs/alpha').children.find((c) => c.path === 'nested/one');
			assert.equal(updatedNestedOne.dirty, true);
			await assertBackendsAgree(mainRepo);
		} finally {
			fs.rmSync(tempFile, { force: true });
		}
	});

	it('deinitializes and recursively re-initializes a submodule with nested children', async () => {
		const deinitErr = await dataSource.deinitSubmodule(mainRepo, 'libs/alpha', true);
		assert.equal(deinitErr, null);

		const afterDeinit = await dataSource.getSubmoduleTree(mainRepo);
		const alphaDeinit = afterDeinit.submodules.find((s) => s.path === 'libs/alpha');
		assert.equal(alphaDeinit.status, 'uninitialized');
		assert.equal(alphaDeinit.children.length, 0);
		await assertBackendsAgree(mainRepo);

		// Allow file:// protocol for nested recursive clone in this test environment
		const origAllow = process.env.GIT_CONFIG_PARAMETERS;
		process.env.GIT_CONFIG_PARAMETERS = "'protocol.file.allow=always'";
		try {
			const updateErr = await dataSource.updateSubmodule(mainRepo, 'libs/alpha', true, true, false);
			assert.equal(updateErr, null);
		} finally {
			if (origAllow === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
			else process.env.GIT_CONFIG_PARAMETERS = origAllow;
		}

		const afterUpdate = await dataSource.getSubmoduleTree(mainRepo);
		const alphaRestored = afterUpdate.submodules.find((s) => s.path === 'libs/alpha');
		assert.equal(alphaRestored.status, 'clean');
		assert.equal(alphaRestored.children.length, 2);
		await assertBackendsAgree(mainRepo);
	});

	it('adds and removes a nested submodule under an existing submodule', async () => {
		const tree = await dataSource.getSubmoduleTree(mainRepo);
		const beta = tree.submodules.find((s) => s.path === 'libs/beta');

		const origAllow = process.env.GIT_CONFIG_PARAMETERS;
		process.env.GIT_CONFIG_PARAMETERS = "'protocol.file.allow=always'";
		try {
			const addErr = await dataSource.addSubmodule(beta.absolutePath, remoteNestedThree, 'nested/three', null);
			assert.equal(addErr, null);
		} finally {
			if (origAllow === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
			else process.env.GIT_CONFIG_PARAMETERS = origAllow;
		}

		const afterAdd = await dataSource.getSubmoduleTree(mainRepo);
		const betaWithChild = afterAdd.submodules.find((s) => s.path === 'libs/beta');
		assert.equal(betaWithChild.children.length, 1);
		assert.equal(betaWithChild.children[0].fullRelativePath, 'libs/beta/nested/three');
		await assertBackendsAgree(mainRepo);

		const removeErr = await dataSource.removeSubmodule(beta.absolutePath, 'nested/three', true);
		assert.equal(removeErr, null);

		const afterRemove = await dataSource.getSubmoduleTree(mainRepo);
		const betaCleaned = afterRemove.submodules.find((s) => s.path === 'libs/beta');
		assert.equal(betaCleaned.children.length, 0);
		await assertBackendsAgree(mainRepo);
	});

	it('preserves parentheses in an uninitialized submodule path', async () => {
		const repo = createOriginRepo('parenthesized-path-parent');
		git(['submodule', 'add', remoteBeta, 'libs/beta (mirror)'], repo);
		git(['commit', '-m', 'add parenthesized submodule'], repo);
		git(['submodule', 'deinit', '-f', '--', 'libs/beta (mirror)'], repo);

		const result = await dataSource.getSubmoduleTree(repo);
		assert.equal(result.error, null);
		assert.equal(result.submodules.length, 1);
		assert.equal(result.submodules[0].path, 'libs/beta (mirror)');
		assert.equal(result.submodules[0].status, 'uninitialized');
		await assertBackendsAgree(repo);
	});

	it('reports every state a submodule can be in, as `git submodule status` does', async () => {
		const repo = createOriginRepo('every-state');
		const origin = createOriginRepo('every-state-origin');
		git(['commit', '--allow-empty', '-m', 'the second commit'], origin);
		const recorded = git(['rev-parse', 'HEAD'], origin).trim();
		const other = git(['rev-parse', 'HEAD~1'], origin).trim();
		// A path git would C-quote unless told not to: non-ASCII, a space, parentheses.
		const cjk = '库/中文 (copy)';
		for (const submodulePath of ['libs/moved', cjk, 'libs/gone', 'libs/conflicted']) {
			git(['submodule', 'add', origin, submodulePath], repo);
		}
		git(['commit', '-m', 'add submodules'], repo);
		git(['submodule', 'deinit', '-f', '--', 'libs/gone'], repo);
		git(['checkout', '--quiet', other], path.join(repo, 'libs/moved'));
		git(['checkout', '-b', 'wip'], path.join(repo, cjk));
		fs.writeFileSync(path.join(repo, cjk, 'untracked.txt'), 'not added\n');
		// Conflict stages for a gitlink, in place of the entry it resolves.
		const stages = [`0 ${'0'.repeat(40)}\tlibs/conflicted`, `160000 ${recorded} 1\tlibs/conflicted`, `160000 ${recorded} 2\tlibs/conflicted`, `160000 ${other} 3\tlibs/conflicted`];
		execFileSync('git', ['update-index', '--index-info'], { cwd: repo, input: stages.join('\n') + '\n' });

		const result = await dataSource.getSubmoduleTree(repo);
		assert.equal(result.error, null);
		const byPath = Object.fromEntries(result.submodules.map((node) => [node.path, node]));
		assert.deepEqual(Object.keys(byPath), ['libs/conflicted', 'libs/gone', 'libs/moved', cjk]);

		assert.equal(byPath['libs/conflicted'].status, 'conflict');
		assert.equal(byPath['libs/conflicted'].hash, '0'.repeat(40));
		assert.equal(byPath['libs/gone'].status, 'uninitialized');
		assert.equal(byPath['libs/gone'].hash, recorded);
		assert.equal(byPath[cjk].status, 'clean');
		assert.equal(byPath[cjk].hash, recorded);
		assert.equal(byPath[cjk].currentBranch, 'wip');
		assert.equal(byPath[cjk].dirty, true);
		assert.equal(byPath[cjk].fullRelativePath, cjk);
		assert.equal(byPath['libs/moved'].status, 'modified');
		assert.equal(byPath['libs/moved'].hash, other);
		assert.equal(byPath['libs/moved'].currentBranch, null);
		assert.equal(byPath['libs/moved'].dirty, false);
		await assertBackendsAgree(repo);
	});

	it('rejects option-like paths and URLs to prevent git argument injection', async () => {
		assert.notEqual(await dataSource.addSubmodule(mainRepo, '--upload-pack=evil', 'libs/x', null), null);
		assert.notEqual(await dataSource.addSubmodule(mainRepo, 'https://example.com/a.git', '--bad-path', null), null);
		assert.notEqual(await dataSource.deinitSubmodule(mainRepo, '--all', false), null);
	});
});

describe('Submodule Management overlay in the webview', () => {
	const sampleTree = [
		{
			name: 'libs/alpha',
			path: 'libs/alpha',
			fullRelativePath: 'libs/alpha',
			absolutePath: '/repo/libs/alpha',
			parentRepoPath: '/repo',
			url: 'https://example.com/alpha.git',
			configuredBranch: 'main',
			currentBranch: 'main',
			hash: '1111111111111111111111111111111111111111',
			status: 'clean',
			dirty: false,
			children: [
				{
					name: 'nested/one',
					path: 'nested/one',
					fullRelativePath: 'libs/alpha/nested/one',
					absolutePath: '/repo/libs/alpha/nested/one',
					parentRepoPath: '/repo/libs/alpha',
					url: 'https://example.com/one.git',
					configuredBranch: null,
					currentBranch: 'dev',
					hash: '2222222222222222222222222222222222222222',
					status: 'modified',
					dirty: true,
					children: []
				},
				{
					name: 'nested/two',
					path: 'nested/two',
					fullRelativePath: 'libs/alpha/nested/two',
					absolutePath: '/repo/libs/alpha/nested/two',
					parentRepoPath: '/repo/libs/alpha',
					url: 'https://example.com/two.git',
					configuredBranch: null,
					currentBranch: null,
					hash: '3333333333333333333333333333333333333333',
					status: 'uninitialized',
					dirty: false,
					children: []
				}
			]
		},
		{
			name: 'libs/beta',
			path: 'libs/beta',
			fullRelativePath: 'libs/beta',
			absolutePath: '/repo/libs/beta',
			parentRepoPath: '/repo',
			url: 'https://example.com/beta.git',
			configuredBranch: null,
			currentBranch: 'main',
			hash: '4444444444444444444444444444444444444444',
			status: 'clean',
			dirty: false,
			children: []
		}
	];

	it('opens from Settings Repository Tools, renders nested tree, supports collapse/expand/filter, and clears on close', async () => {
		const h = await bootView(5);
		const requests = spyOnRequests(h);

		click(h, h.document.getElementById('settingsBtn'));
		const openBtn = h.document.getElementById('openSubmoduleDialog');
		assert.ok(openBtn !== null, 'openSubmoduleDialog button exists in Repository Tools');
		assert.match(openBtn.className, /(^| )toolBtn( |$)/);

		click(h, openBtn);
		assert.ok(!h.document.getElementById('settingsWidget').classList.contains('active'), 'Settings closed');
		assert.ok(h.document.getElementById('submoduleWidget').classList.contains('active'), 'Submodule overlay opened');
		const listReq = requests.find((m) => m.command === 'submoduleList');
		assert.ok(listReq !== undefined, 'requested submoduleList');

		h.dispatch({
			command: 'submoduleList',
			repo: listReq.repo,
			submodules: sampleTree,
			error: null
		});

		// All 4 nodes (2 top-level + 2 nested) rendered in tree
		assert.equal(h.document.querySelectorAll('#submoduleContent .submoduleTreeItem').length, 4);

		// Collapse libs/alpha -> nested children hidden, only 2 top-level items remain visible
		const toggleBtn = h.document.querySelector('#submoduleContent .submoduleTreeItem[data-full-path="libs/alpha"] .submoduleToggleBtn');
		assert.ok(toggleBtn !== null);
		click(h, toggleBtn);
		assert.equal(h.document.querySelectorAll('#submoduleContent .submoduleTreeItem').length, 2);

		// Expand All restores all 4 nodes
		click(h, h.document.getElementById('submoduleExpandAllBtn'));
		assert.equal(h.document.querySelectorAll('#submoduleContent .submoduleTreeItem').length, 4);

		// Filter for a deeply nested submodule keeps its parent ancestor visible
		const filterInput = h.document.getElementById('submoduleFilterInput');
		filterInput.value = 'nested/one';
		filterInput.dispatchEvent(new h.window.Event('input', { bubbles: true }));
		const visiblePaths = Array.from(h.document.querySelectorAll('#submoduleContent .submoduleTreeItem'))
			.map((el) => el.getAttribute('data-full-path'));
		assert.deepEqual(visiblePaths, ['libs/alpha', 'libs/alpha/nested/one']);

		// Closing clears toolbar and content so it collapses off-screen
		click(h, h.document.getElementById('submoduleClose'));
		assert.ok(!h.document.getElementById('submoduleWidget').classList.contains('active'));
		assert.equal(h.document.getElementById('submoduleContent').innerHTML, '');
		assert.equal(h.document.getElementById('submoduleToolbar').innerHTML, '');
	});
});
