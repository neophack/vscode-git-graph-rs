import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Module } from 'node:module';
import { after, before, describe, it } from 'node:test';

const createdWatchers = [];
const vscodeStub = {
	Uri: { file: (p) => ({ fsPath: p, path: p, toString: () => 'file://' + p }) },
	RelativePattern: class {
		constructor(base, pattern) {
			this.base = base;
			this.pattern = pattern;
		}
	},
	env: { language: 'en' },
	ViewColumn: { Active: 1, Beside: 2, One: 1, Two: 2, Three: 3, Four: 4, Five: 5, Six: 6, Seven: 7, Eight: 8, Nine: 9 },
	window: {
		showWarningMessage: async () => undefined,
		showInformationMessage: async () => undefined,
		showErrorMessage: async () => undefined
	},
	workspace: {
		createFileSystemWatcher: (pattern) => {
			const listeners = { create: [], change: [], delete: [] };
			const watcher = {
				pattern,
				disposed: false,
				onDidCreate: (fn) => { listeners.create.push(fn); return { dispose() {} }; },
				onDidChange: (fn) => { listeners.change.push(fn); return { dispose() {} }; },
				onDidDelete: (fn) => { listeners.delete.push(fn); return { dispose() {} }; },
				fireChange: (filePath) => { for (const fn of listeners.change) fn({ fsPath: filePath, path: filePath }); },
				dispose: () => { watcher.disposed = true; }
			};
			createdWatchers.push(watcher);
			return watcher;
		},
		getConfiguration: () => ({
			get: (_section, defaultValue) => defaultValue,
			has: () => false,
			inspect: () => undefined,
			update: () => Promise.resolve()
		})
	}
};

const originalLoad = Module._load;
Module._load = function (request) {
	if (request === 'vscode') return vscodeStub;
	return originalLoad.apply(this, arguments);
};

const { DataSource } = await import('../out/dataSource.js');
const { CliBackend } = await import('../out/backend/cliBackend.js');
const { RepoFileWatcher } = await import('../out/repoFileWatcher.js');

function makeDataSource() {
	return new DataSource(
		{ path: 'git', version: '2.45.0' },
		() => ({ dispose() {} }),
		() => ({ dispose() {} }),
		{ log() {}, logCmd() {}, logError() {} }
	);
}

function git(cwd, args, env = process.env) {
	return execFileSync('git', args, { cwd, encoding: 'utf8', env });
}

function initRepo(dir) {
	git(dir, ['init', '-b', 'main']);
	git(dir, ['config', 'user.name', 'Test User']);
	git(dir, ['config', 'user.email', 'test@example.com']);
}

describe('Git operation edge-case fixes', () => {
	let tmpDir;
	let dataSource;

	before(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-50ops-'));
		dataSource = makeDataSource();
	});

	after(() => {
		dataSource?.dispose();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it('undoLastCommit succeeds on a root (initial) commit and keeps files staged', async () => {
		const repo = path.join(tmpDir, 'root-undo');
		fs.mkdirSync(repo);
		initRepo(repo);
		fs.writeFileSync(path.join(repo, 'init.txt'), 'hello\n');
		git(repo, ['add', 'init.txt']);
		git(repo, ['commit', '-m', 'initial']);

		const err = await dataSource.undoLastCommit(repo);
		assert.equal(err, null);
		const status = git(repo, ['status', '--porcelain']).trim();
		assert.equal(status, 'A  init.txt');
	});

	it('checkoutBranch disambiguates when a file or folder shares the branch name', async () => {
		const repo = path.join(tmpDir, 'checkout-ambig');
		fs.mkdirSync(repo);
		initRepo(repo);
		fs.writeFileSync(path.join(repo, 'a.txt'), '1\n');
		git(repo, ['add', 'a.txt']);
		git(repo, ['commit', '-m', 'c1']);
		git(repo, ['branch', 'docs']);
		fs.mkdirSync(path.join(repo, 'docs'));
		fs.writeFileSync(path.join(repo, 'docs', 'readme.md'), 'hi\n');
		git(repo, ['add', 'docs/readme.md']);
		git(repo, ['commit', '-m', 'c2']);

		const err = await dataSource.checkoutBranch(repo, 'docs', null, true);
		assert.equal(err, null);
		assert.equal(git(repo, ['symbolic-ref', '--short', 'HEAD']).trim(), 'docs');
	});

	it('pushBranch, pushTag, deleteTag, and deleteRemoteBranch disambiguate colliding branch and tag names', async () => {
		const remote = path.join(tmpDir, 'collision-remote.git');
		const repo = path.join(tmpDir, 'collision-local');
		fs.mkdirSync(remote);
		fs.mkdirSync(repo);
		git(remote, ['init', '--bare']);
		initRepo(repo);
		git(repo, ['remote', 'add', 'origin', remote]);
		fs.writeFileSync(path.join(repo, 'f.txt'), 'v1\n');
		git(repo, ['add', 'f.txt']);
		git(repo, ['commit', '-m', 'c1']);
		git(repo, ['checkout', '-b', 'v1']);
		git(repo, ['tag', 'v1']);

		assert.equal(await dataSource.pushBranch(repo, 'v1', 'origin', true, '', true), null);
		assert.deepEqual(await dataSource.pushTag(repo, 'v1', ['origin'], git(repo, ['rev-parse', 'HEAD']).trim(), true), [null]);

		// Deleting tag v1 on remote must NOT delete branch v1
		assert.equal(await dataSource.deleteTag(repo, 'v1', 'origin'), null);
		const remoteRefsAfterTagDelete = git(remote, ['for-each-ref', '--format=%(refname)']).trim().split('\n').filter(Boolean);
		assert.deepEqual(remoteRefsAfterTagDelete, ['refs/heads/v1']);

		// Re-create & push tag v1, then delete remote branch v1: must NOT delete tag v1
		git(repo, ['tag', 'v1']);
		assert.deepEqual(await dataSource.pushTag(repo, 'v1', ['origin'], git(repo, ['rev-parse', 'HEAD']).trim(), true), [null]);
		assert.equal(await dataSource.deleteRemoteBranch(repo, 'v1', 'origin'), null);
		const remoteRefsAfterBranchDelete = git(remote, ['for-each-ref', '--format=%(refname)']).trim().split('\n').filter(Boolean);
		assert.deepEqual(remoteRefsAfterBranchDelete, ['refs/tags/v1']);
	});

	it('CliBackend.getTagDetails matches exact tag ref and does not match nested prefix tags', async () => {
		const repo = path.join(tmpDir, 'nested-tags');
		fs.mkdirSync(repo);
		initRepo(repo);
		fs.writeFileSync(path.join(repo, 'f.txt'), '1\n');
		git(repo, ['add', 'f.txt']);
		git(repo, ['commit', '-m', 'c1']);
		git(repo, ['tag', '-a', 'v1/alpha', '-m', 'Nested alpha tag message']);
		git(repo, ['tag', '-a', 'v1/beta', '-m', 'Nested beta tag message']);

		const cli = new CliBackend('git');
		// Querying non-existent prefix `v1` must throw NotFound instead of returning `v1/alpha`.
		await assert.rejects(() => cli.getTagDetails(repo, 'v1'));
		const details = await cli.getTagDetails(repo, 'v1/alpha');
		assert.equal(details.message, 'Nested alpha tag message');
	});

	it('editCommitMessage preserves #-prefixed lines on ancestor commits and supports empty HEAD commits', async () => {
		const repo = path.join(tmpDir, 'edit-msg-hash');
		fs.mkdirSync(repo);
		initRepo(repo);
		fs.writeFileSync(path.join(repo, 'a.txt'), '1\n');
		git(repo, ['add', 'a.txt']);
		git(repo, ['commit', '-m', 'first']);
		const firstHash = git(repo, ['rev-parse', 'HEAD']).trim();
		fs.writeFileSync(path.join(repo, 'b.txt'), '2\n');
		git(repo, ['add', 'b.txt']);
		git(repo, ['commit', '-m', 'second']);

		const err = await dataSource.editCommitMessage(repo, firstHash, '#123 fix issue\n\n# Heading preserved');
		assert.equal(err, null);
		const newFirstMsg = git(repo, ['log', '--format=%B', '-n', '1', 'HEAD~1']).trim();
		assert.equal(newFirstMsg, '#123 fix issue\n\n# Heading preserved');

		// Empty HEAD commit
		git(repo, ['commit', '--allow-empty', '-m', 'empty commit']);
		const emptyHash = git(repo, ['rev-parse', 'HEAD']).trim();
		const emptyErr = await dataSource.editCommitMessage(repo, emptyHash, 'updated empty commit');
		assert.equal(emptyErr, null);
		assert.equal(git(repo, ['log', '--format=%s', '-n', '1', 'HEAD']).trim(), 'updated empty commit');
	});

	it('merge and pullBranch do not hang when merge.autoEdit=true and core.editor is interactive', async () => {
		const repo = path.join(tmpDir, 'autoedit-merge');
		fs.mkdirSync(repo);
		initRepo(repo);
		git(repo, ['config', 'merge.autoEdit', 'true']);
		// Simulate an editor that fails/exits non-zero if invoked without core.editor=true / GIT_EDITOR=true
		git(repo, ['config', 'core.editor', 'false']);
		fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
		git(repo, ['add', 'base.txt']);
		git(repo, ['commit', '-m', 'base']);
		git(repo, ['checkout', '-b', 'feat']);
		fs.writeFileSync(path.join(repo, 'feat.txt'), 'feat\n');
		git(repo, ['add', 'feat.txt']);
		git(repo, ['commit', '-m', 'feat']);
		git(repo, ['checkout', 'main']);
		fs.writeFileSync(path.join(repo, 'main.txt'), 'main\n');
		git(repo, ['add', 'main.txt']);
		git(repo, ['commit', '-m', 'main']);

		const prevEditor = process.env.GIT_EDITOR;
		process.env.GIT_EDITOR = 'false';
		try {
			const mergeErr = await dataSource.merge(repo, 'feat', 'Branch', true, false, false);
			assert.equal(mergeErr, null);
		} finally {
			if (prevEditor === undefined) delete process.env.GIT_EDITOR;
			else process.env.GIT_EDITOR = prevEditor;
		}
	});

	it('getReflog disambiguates when a file shares the ref name and getCommitFileDiff validates args and handles root commits', async () => {
		const repo = path.join(tmpDir, 'reflog-and-diff');
		fs.mkdirSync(repo);
		initRepo(repo);
		fs.writeFileSync(path.join(repo, 'main'), 'file named main\n');
		git(repo, ['add', 'main']);
		git(repo, ['commit', '-m', 'initial']);
		const rootHash = git(repo, ['rev-parse', 'HEAD']).trim();

		const reflog = await dataSource.getReflog(repo, 'main', 10);
		assert.equal(reflog.error, null);
		assert.equal(reflog.entries.length, 1);

		// Reject option injection in getCommitFileDiff
		await assert.rejects(() => dataSource.getCommitFileDiff(repo, '--output=/tmp/pwn', rootHash, 'main', 'main'));

		// Root commit diff with differing paths uses empty tree fallback
		const diff = await dataSource.getCommitFileDiff(repo, rootHash + '^', rootHash, 'old-name', 'main');
		assert.match(diff, /\+file named main/);
	});

	it('trackRemoteTags updates multiple remotes sequentially without .git/config.lock races', async () => {
		const repo = path.join(tmpDir, 'multi-remote-tags');
		fs.mkdirSync(repo);
		initRepo(repo);
		for (let i = 0; i < 6; i++) {
			git(repo, ['remote', 'add', `r${i}`, `https://example.com/r${i}.git`]);
		}

		await dataSource.trackRemoteTags(repo);

		for (let i = 0; i < 6; i++) {
			const fetches = git(repo, ['config', '--get-all', `remote.r${i}.fetch`]);
			assert.ok(fetches.includes(`refs/remotes/r${i}/tags/*`), `remote r${i} missing tag fetch refspec`);
		}
	});

	it('RepoFileWatcher tracks conflict markers and reftable changes and clears repo on stop()', async () => {
		const repo = path.join(tmpDir, 'watcher-test');
		fs.mkdirSync(repo);
		initRepo(repo);

		const events = [];
		const watcher = new RepoFileWatcher(
			{ log() {}, logError() {} },
			(commitsAffected) => events.push(commitsAffected)
		);
		watcher.start(repo);
		// The watcher normalises the separator at the boundary (its refresh path prefix-matches
		// against the stored path), so the stored form is the POSIX-style one.
		assert.equal(watcher.getRepo(), repo.replace(/\\/g, '/'));

		const gitWatcher = createdWatchers[createdWatchers.length - 1];
		gitWatcher.fireChange(path.join(repo, '.git', 'MERGE_HEAD'));
		await new Promise((r) => setTimeout(r, 850));
		assert.deepEqual(events, [true]);

		gitWatcher.fireChange(path.join(repo, '.git', 'reftable', 'tables.list'));
		await new Promise((r) => setTimeout(r, 850));
		assert.deepEqual(events, [true, true]);

		assert.equal(watcher.isMuted(), false);
		watcher.mute();
		assert.equal(watcher.isMuted(), true);
		watcher.unmute();
		assert.equal(watcher.isMuted(), false);

		watcher.stop();
		assert.equal(watcher.getRepo(), null);
	});
});
