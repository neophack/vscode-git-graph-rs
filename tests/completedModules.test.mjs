import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import esbuild from 'esbuild';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Module } from 'node:module';
import { after, before, describe, it } from 'node:test';
import MarkdownIt from 'markdown-it';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const vscodeStub = {
	Uri: { file: (p) => ({ fsPath: p, path: p, toString: () => 'file://' + p }) },
	env: { language: 'en' },
	ViewColumn: { Active: 1, Beside: 2 },
	window: {
		showWarningMessage: async () => undefined,
		showInformationMessage: async () => undefined,
		showErrorMessage: async () => undefined,
		showSaveDialog: async () => undefined,
		showTextDocument: async () => undefined
	},
	workspace: {
		openTextDocument: async (uri) => ({ uri }),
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
const { createPatch, defaultPatchFileName } = await import('../out/utils/actions.js');

function makeDataSource() {
	return new DataSource(
		{ path: 'git', version: '2.45.0' },
		() => ({ dispose() {} }),
		() => ({ dispose() {} }),
		{ log() {}, logCmd() {}, logError() {} }
	);
}

function git(cwd, args) {
	return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function initRepo(dir) {
	git(dir, ['init', '-b', 'main']);
	git(dir, ['config', 'user.name', 'Test User']);
	git(dir, ['config', 'user.email', 'test@example.com']);
	// Pin the line-ending behaviour: the machine's global/system `core.autocrlf` would otherwise
	// leak in (e.g. an autostash pop re-checks-out a dirty file, converting LF to CRLF), making
	// byte-exact working-tree assertions machine-dependent.
	git(dir, ['config', 'core.autocrlf', 'false']);
}

/**
 * Poll `getWorktrees` until the worktree at `wtPath` satisfies `predicate`, and return it.
 *
 * A single read is not assumed conclusive: `getWorktrees` maps a failed read to `[]` by design
 * (gits without worktree support report no worktrees), so a transient empty read is
 * indistinguishable from a genuine miss and is simply retried. An entry whose own path can no
 * longer be resolved (e.g. pruned while polling) is skipped rather than aborting the search.
 * On expiry, fail with the paths the last read actually returned, so a persistent mismatch is
 * diagnosable from the CI log alone.
 */
async function findWorktree(dataSource, repo, wtPath, predicate, description) {
	const wanted = path.resolve(wtPath);
	let lastPaths = [];
	for (let i = 0; i < 100; i++) {
		const worktrees = await dataSource.getWorktrees(repo);
		lastPaths = worktrees.map((w) => w.path);
		const found = worktrees.find((w) => {
			try {
				return path.resolve(w.path) === wanted && predicate(w);
			} catch (_) {
				return false;
			}
		});
		if (found !== undefined) return found;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	assert.ok(false, `${description}, got: ${JSON.stringify(lastPaths)}`);
}

describe('Completed 20 modules - DataSource Git operations', () => {
	let tmpDir;
	let dataSource;

	before(() => {
		// realpathSync immediately after creation: on Windows, os.tmpdir() can come back in the
		// short (8.3) path form (e.g. C:\Users\RUNNER~1\... on the CI runners) while `git worktree
		// list` always reports the long form for the same directory, so every path this suite
		// compares against git output must carry the resolved long form (see worktree.test.mjs).
		tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gg-20mods-')));
		dataSource = makeDataSource();
	});

	after(() => {
		dataSource?.dispose();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it('skipOperation skips a conflicting cherry-pick commit and rejects Merge', async () => {
		const repo = path.join(tmpDir, 'skip-op');
		fs.mkdirSync(repo);
		initRepo(repo);
		fs.writeFileSync(path.join(repo, 'f.txt'), 'base\n');
		git(repo, ['add', 'f.txt']);
		git(repo, ['commit', '-m', 'base']);

		git(repo, ['checkout', '-b', 'feat']);
		fs.writeFileSync(path.join(repo, 'f.txt'), 'feat\n');
		git(repo, ['add', 'f.txt']);
		git(repo, ['commit', '-m', 'feat change']);
		const featHash = git(repo, ['rev-parse', 'HEAD']).trim();

		git(repo, ['checkout', 'main']);
		fs.writeFileSync(path.join(repo, 'f.txt'), 'main\n');
		git(repo, ['add', 'f.txt']);
		git(repo, ['commit', '-m', 'main change']);

		// Trigger cherry-pick conflict
		const cpErrs = await dataSource.cherrypickCommit(repo, featHash, 0, false, false);
		assert.notEqual(cpErrs[0], null);

		// Merge skip is rejected cleanly
		const mergeSkipErr = await dataSource.skipOperation(repo, 'merge');
		assert.notEqual(mergeSkipErr, null);

		// Cherry-pick skip succeeds and clears CHERRY_PICK_HEAD
		const skipErr = await dataSource.skipOperation(repo, 'cherry-pick');
		assert.equal(skipErr, null);
		assert.equal(fs.existsSync(path.join(repo, '.git', 'CHERRY_PICK_HEAD')), false);
	});

	it('addWorktree supports detach mode, lockWorktree with reason, and unlockWorktree', async () => {
		const repo = path.join(tmpDir, 'wt-repo');
		const wtPath = path.join(tmpDir, 'wt-detached');
		fs.mkdirSync(repo);
		initRepo(repo);
		fs.writeFileSync(path.join(repo, 'a.txt'), '1\n');
		git(repo, ['add', 'a.txt']);
		git(repo, ['commit', '-m', 'c1']);

		assert.equal(await dataSource.addWorktree(repo, wtPath, 'HEAD', null, true), null);
		assert.equal(fs.existsSync(path.join(wtPath, 'a.txt')), true);

		assert.equal(await dataSource.lockWorktree(repo, wtPath, 'testing lock'), null);
		const lockedWt = await findWorktree(dataSource, repo, wtPath, (w) => w.locked === true, 'the locked detached worktree should appear in getWorktrees');
		assert.equal(lockedWt.locked, true);

		assert.equal(await dataSource.unlockWorktree(repo, wtPath), null);
		const unlockedWt = await findWorktree(dataSource, repo, wtPath, (w) => w.locked === false, 'the unlocked detached worktree should appear in getWorktrees');
		assert.equal(unlockedWt.locked, false);
	});

	it('formatPatch generates a valid patch for a commit and rejects option injection', async () => {
		const repo = path.join(tmpDir, 'patch-repo');
		fs.mkdirSync(repo);
		initRepo(repo);
		fs.writeFileSync(path.join(repo, 'hello.txt'), 'hello world\n');
		git(repo, ['add', 'hello.txt']);
		git(repo, ['commit', '-m', 'add hello']);
		const hash = git(repo, ['rev-parse', 'HEAD']).trim();

		const patch = await dataSource.formatPatch(repo, hash);
		assert.match(patch, /Subject: \[PATCH\] add hello/);
		assert.match(patch, /\+hello world/);

		await assert.rejects(() => dataSource.formatPatch(repo, '--output=/tmp/evil'));

		assert.equal(defaultPatchFileName(hash, patch), '0001-add-hello.patch');
		assert.equal(defaultPatchFileName(hash, 'no subject header'), hash.substring(0, 8) + '.patch');

		// createPatch writes the formatted patch to the user-selected file and opens it
		const outFile = path.join(tmpDir, 'saved.patch');
		let openedUri = null;
		vscodeStub.window.showSaveDialog = async (opts) => {
			assert.equal(path.basename(opts.defaultUri.fsPath), '0001-add-hello.patch');
			return vscodeStub.Uri.file(outFile);
		};
		vscodeStub.workspace.openTextDocument = async (uri) => { openedUri = uri; return { uri }; };
		assert.equal(await createPatch(repo, hash, dataSource), null);
		assert.equal(fs.readFileSync(outFile, 'utf8'), patch);
		assert.equal(openedUri?.fsPath, outFile);

		// Cancelling the save dialog returns null without error
		vscodeStub.window.showSaveDialog = async () => undefined;
		assert.equal(await createPatch(repo, hash, dataSource), null);
	});

	it('stageAndCommit stages all changes, commits, and supports amend', async () => {
		const repo = path.join(tmpDir, 'stage-commit');
		fs.mkdirSync(repo);
		initRepo(repo);
		fs.writeFileSync(path.join(repo, 'first.txt'), 'v1\n');
		assert.equal(await dataSource.stageAndCommit(repo, 'initial commit', true, false), null);
		assert.equal(git(repo, ['log', '--format=%s', '-n', '1']).trim(), 'initial commit');

		fs.writeFileSync(path.join(repo, 'second.txt'), 'v2\n');
		assert.equal(await dataSource.stageAndCommit(repo, 'amended commit', true, true), null);
		assert.equal(git(repo, ['log', '--format=%s', '-n', '1']).trim(), 'amended commit');
		assert.equal(git(repo, ['rev-list', '--count', 'HEAD']).trim(), '1');
	});

	it('pushStash supports --staged and clearStashes removes all stash entries', async () => {
		const repo = path.join(tmpDir, 'stash-ops');
		fs.mkdirSync(repo);
		initRepo(repo);
		fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
		git(repo, ['add', 'a.txt']);
		git(repo, ['commit', '-m', 'base']);

		fs.writeFileSync(path.join(repo, 'a.txt'), 'staged\n');
		git(repo, ['add', 'a.txt']);
		fs.writeFileSync(path.join(repo, 'b.txt'), 'unstaged\n');

		assert.equal(await dataSource.pushStash(repo, 'only staged', false, true), null);
		assert.equal(git(repo, ['stash', 'list']).trim().split('\n').filter(Boolean).length, 1);
		assert.equal(fs.existsSync(path.join(repo, 'b.txt')), true);

		assert.equal(await dataSource.clearStashes(repo), null);
		assert.equal(git(repo, ['stash', 'list']).trim(), '');
	});

	it('pushAllTags pushes all local tags to the specified remote', async () => {
		const remote = path.join(tmpDir, 'tags-remote.git');
		const repo = path.join(tmpDir, 'tags-local');
		fs.mkdirSync(remote);
		fs.mkdirSync(repo);
		git(remote, ['init', '--bare']);
		initRepo(repo);
		git(repo, ['remote', 'add', 'origin', remote]);
		fs.writeFileSync(path.join(repo, 'a.txt'), '1\n');
		git(repo, ['add', 'a.txt']);
		git(repo, ['commit', '-m', 'c1']);
		git(repo, ['tag', 'v1.0.0']);
		git(repo, ['tag', 'v1.1.0']);

		assert.equal(await dataSource.pushAllTags(repo, 'origin'), null);
		const remoteTags = git(remote, ['tag', '-l']).trim().split('\n').sort();
		assert.deepEqual(remoteTags, ['v1.0.0', 'v1.1.0']);
	});

	it('rebase with autostash succeeds with a dirty working tree and preserves local edits', async () => {
		const repo = path.join(tmpDir, 'rebase-autostash');
		fs.mkdirSync(repo);
		initRepo(repo);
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

		git(repo, ['checkout', 'feat']);
		// Dirty tracked file
		fs.writeFileSync(path.join(repo, 'feat.txt'), 'feat-dirty\n');

		const err = await dataSource.rebase(repo, 'main', 'Branch', false, false, false, true);
		assert.equal(err, null);
		assert.equal(fs.readFileSync(path.join(repo, 'feat.txt'), 'utf8'), 'feat-dirty\n');
		assert.equal(fs.existsSync(path.join(repo, 'main.txt')), true);
	});
});

describe('Completed 20 modules - Markdown renderer enhancements', () => {
	const markdownit = new MarkdownIt({ html: false, linkify: false, breaks: true });
	const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#x27;', '/': '&#x2F;' };
	const escapeHtml = (str) => str.replace(/[&<>"'/]/g, (match) => HTML_ESCAPES[match]);
	const source = fs.readFileSync(path.join(root, 'web', 'markdownRenderer.ts'), 'utf8');
	const { code } = esbuild.transformSync(source, { loader: 'ts' });
	const { renderMarkdown } = new Function('escapeHtml', 'CLASS_EXTERNAL_URL', 'markdownit', code + '\nreturn { renderMarkdown };')(escapeHtml, 'externalUrl', markdownit);

	it('renders GFM task lists with disabled checkboxes', () => {
		const html = renderMarkdown('- [x] Done task\n- [ ] Pending task');
		assert.match(html, /class="mdTaskItem"/);
		assert.match(html, /<input type="checkbox" class="mdTaskCheckbox" disabled checked> Done task/);
		assert.match(html, /<input type="checkbox" class="mdTaskCheckbox" disabled> Pending task/);
	});

	it('adds language-* class to fenced code blocks', () => {
		const html = renderMarkdown('```typescript\nconst x = 1;\n```');
		assert.equal(html, '<pre><code class="language-typescript">const x = 1;\n</code></pre>');
	});

	it('allows mailto: links while continuing to block javascript: links', () => {
		const mailHtml = renderMarkdown('[email](mailto:dev@example.com)');
		assert.match(mailHtml, /href="mailto:dev@example.com"/);
		const xssHtml = renderMarkdown('[bad](javascript:alert(1))');
		assert.ok(!xssHtml.includes('<a '));
	});
});
