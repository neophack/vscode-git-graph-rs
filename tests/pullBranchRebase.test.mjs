/**
 * Regression tests for GitHub Issue #16: offering `git pull --rebase` when checking out a
 * remote branch that already exists locally (both the real DataSource Git flow and the webview
 * branch-in-use dialog).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { Module } from 'node:module';
import os from 'node:os';
import path from 'node:path';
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
let DataSource;
try {
	({ DataSource } = await import('../out/dataSource.js'));
} finally {
	Module._load = originalLoad;
}

describe('pull --rebase on remote branch checkout (DataSource)', () => {
	let tmp;
	let remoteRepo;
	let localRepo;
	let dataSource;
	let savedNoSystem;
	let savedHome;
	let clock = 1_700_000_000;

	function git(cwd, args) {
		clock += 60;
		return execFileSync('git', args, {
			cwd,
			encoding: 'utf8',
			env: {
				...process.env,
				GIT_CONFIG_NOSYSTEM: '1',
				HOME: tmp,
				GIT_TERMINAL_PROMPT: '0',
				GIT_AUTHOR_DATE: `${clock} +0000`,
				GIT_COMMITTER_DATE: `${clock} +0000`
			}
		}).trim();
	}

	function commitFile(cwd, file, content, message) {
		fs.writeFileSync(path.join(cwd, file), content);
		git(cwd, ['add', file]);
		git(cwd, ['commit', '--quiet', '-m', message]);
		return git(cwd, ['rev-parse', 'HEAD']);
	}

	function parentHashes(cwd, ref = 'HEAD') {
		return git(cwd, ['rev-list', '--parents', '-n', '1', ref]).split(/\s+/).slice(1);
	}

	before(() => {
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'git-graph-rs-pull-rebase-'));
		savedNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
		savedHome = process.env.HOME;
		process.env.GIT_CONFIG_NOSYSTEM = '1';
		process.env.HOME = tmp;

		remoteRepo = path.join(tmp, 'remote.git');
		localRepo = path.join(tmp, 'local');
		git(tmp, ['init', '--bare', '--quiet', '-b', 'main', remoteRepo]);
		git(tmp, ['clone', '--quiet', remoteRepo, localRepo]);
		git(localRepo, ['config', 'user.name', 'Test User']);
		git(localRepo, ['config', 'user.email', 'test@example.com']);
		git(localRepo, ['config', 'commit.gpgsign', 'false']);
		git(localRepo, ['config', 'pull.rebase', 'false']);

		commitFile(localRepo, 'base.txt', 'base\n', 'A: base');
		git(localRepo, ['push', '--quiet', '-u', 'origin', 'main']);

		dataSource = new DataSource(
			{ path: 'git', version: '2.45.0' },
			() => ({ dispose() {} }),
			() => ({ dispose() {} }),
			{ log() {}, logCmd() {}, logError() {} }
		);
	});

	after(() => {
		dataSource?.dispose();
		if (savedNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
		else process.env.GIT_CONFIG_NOSYSTEM = savedNoSystem;
		if (savedHome === undefined) delete process.env.HOME;
		else process.env.HOME = savedHome;
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it('rebases an outdated local branch onto a rebased remote branch when rebase=true', async () => {
		git(localRepo, ['checkout', '--quiet', '-b', 'feat', 'main']);
		commitFile(localRepo, 'feat.txt', 'feat-v1\n', 'B: feat');
		git(localRepo, ['push', '--quiet', '-u', 'origin', 'feat']);

		// Advance main and force-push a rebased version of feat onto origin/feat
		git(localRepo, ['checkout', '--quiet', 'main']);
		const mainTip = commitFile(localRepo, 'main.txt', 'main-advance\n', 'D: main advance');
		git(localRepo, ['push', '--quiet', 'origin', 'main']);

		git(localRepo, ['checkout', '--quiet', '-b', 'feat-rebased', 'feat']);
		git(localRepo, ['rebase', '--quiet', 'main']);
		const rebasedHash = git(localRepo, ['rev-parse', 'HEAD']);
		git(localRepo, ['push', '--quiet', '--force', 'origin', 'feat-rebased:feat']);
		git(localRepo, ['checkout', '--quiet', 'main']);
		git(localRepo, ['branch', '-D', 'feat-rebased']);
		git(localRepo, ['fetch', '--quiet', 'origin']);

		assert.equal(await dataSource.checkoutBranch(localRepo, 'feat', null), null);
		assert.equal(await dataSource.pullBranch(localRepo, 'feat', 'origin', false, false, true), null);

		assert.equal(git(localRepo, ['rev-parse', 'HEAD']), rebasedHash);
		assert.deepEqual(parentHashes(localRepo, 'HEAD'), [mainTip]);
	});

	it('lets rebase=true override createNewCommit and squash without passing conflicting flags', async () => {
		git(localRepo, ['checkout', '--quiet', '-b', 'feat-flags', 'main']);
		commitFile(localRepo, 'flags.txt', 'flags\n', 'F1: feat-flags');
		git(localRepo, ['push', '--quiet', '-u', 'origin', 'feat-flags']);

		git(localRepo, ['checkout', '--quiet', 'main']);
		const newMainTip = commitFile(localRepo, 'main2.txt', 'main-advance-2\n', 'D2: main advance');
		git(localRepo, ['push', '--quiet', 'origin', 'main']);

		git(localRepo, ['checkout', '--quiet', '-b', 'feat-flags-rebased', 'feat-flags']);
		git(localRepo, ['rebase', '--quiet', 'main']);
		const rebasedFlagsHash = git(localRepo, ['rev-parse', 'HEAD']);
		git(localRepo, ['push', '--quiet', '--force', 'origin', 'feat-flags-rebased:feat-flags']);
		git(localRepo, ['checkout', '--quiet', 'main']);
		git(localRepo, ['branch', '-D', 'feat-flags-rebased']);
		git(localRepo, ['fetch', '--quiet', 'origin']);

		assert.equal(await dataSource.checkoutBranch(localRepo, 'feat-flags', null), null);
		assert.equal(await dataSource.pullBranch(localRepo, 'feat-flags', 'origin', true, true, true), null);

		assert.equal(git(localRepo, ['rev-parse', 'HEAD']), rebasedFlagsHash);
		assert.deepEqual(parentHashes(localRepo, 'HEAD'), [newMainTip]);
	});

	it('performs a regular merge pull when rebase=false and branches diverged', async () => {
		git(localRepo, ['checkout', '--quiet', '-b', 'feat-merge', 'main']);
		commitFile(localRepo, 'merge-base.txt', 'v1\n', 'M1: common');
		git(localRepo, ['push', '--quiet', '-u', 'origin', 'feat-merge']);

		git(localRepo, ['checkout', '--quiet', '-b', 'feat-merge-remote', 'feat-merge']);
		const remoteSide = commitFile(localRepo, 'remote-side.txt', 'remote\n', 'M2: remote');
		git(localRepo, ['push', '--quiet', 'origin', 'feat-merge-remote:feat-merge']);
		git(localRepo, ['checkout', '--quiet', 'feat-merge']);
		git(localRepo, ['branch', '-D', 'feat-merge-remote']);

		const localSide = commitFile(localRepo, 'local-side.txt', 'local\n', 'M3: local');

		assert.equal(await dataSource.pullBranch(localRepo, 'feat-merge', 'origin', true, false, false), null);
		assert.deepEqual(parentHashes(localRepo, 'HEAD'), [localSide, remoteSide]);
	});
});

describe('checkout existing branch dialog with pull --rebase option (webview)', () => {
	let h;
	const sent = [];

	before(async () => {
		h = await bootView(3);

		h.state.history[0] = {
			...h.state.history[0],
			heads: [],
			remotes: [{ name: 'origin/feat', remote: 'origin' }]
		};
		h.state.history[1] = {
			...h.state.history[1],
			heads: ['feat'],
			remotes: []
		};
		h.state.history[2] = {
			...h.state.history[2],
			heads: ['main'],
			remotes: []
		};
		h.state.head = h.state.history[2].hash;

		h.window.VSCODE_API.postMessage = (message) => {
			sent.push(message);
			setTimeout(() => {
				if (message.command === 'loadRepoInfo') {
					h.dispatch({
						command: 'loadRepoInfo',
						refreshId: message.refreshId,
						branches: ['main', 'feat'],
						head: 'main',
						remotes: ['origin'],
						stashes: [],
						isRepo: true,
						error: null,
						operationState: { type: null, conflictedFiles: [], progress: null }
					});
				} else if (message.command === 'loadCommits') {
					h.dispatch({
						command: 'loadCommits',
						refreshId: message.refreshId,
						commits: h.state.history,
						head: h.state.head,
						tags: [],
						moreCommitsAvailable: false,
						onlyFollowFirstParent: false,
						gerritStates: null,
						uncommittedPending: false,
						error: null
					});
				} else if (message.command === 'checkoutBranch') {
					h.dispatch({
						command: 'checkoutBranch',
						pullAfterwards: message.pullAfterwards === null
							? null
							: { branchName: message.pullAfterwards.branchName, remote: message.pullAfterwards.remote },
						errors: [null, null]
					});
				}
			}, 0);
		};

		h.dispatch({ command: 'refresh' });
		for (let i = 0; i < 40 && h.document.querySelector('.gitRef.remote[data-name="origin/feat"]') === null; i++) {
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		assert.ok(h.document.querySelector('.gitRef.remote[data-name="origin/feat"]') !== null, 'expected origin/feat label to render');
	});

	after(() => {
		h?.window?.close();
	});

	async function waitForDialog(predicate) {
		for (let i = 0; i < 40; i++) {
			const dialog = h.document.querySelector('.dialog:not(.closing)');
			if (dialog !== null && predicate(dialog)) return dialog;
			await new Promise((resolve) => setTimeout(resolve, 15));
		}
		throw new Error('Timed out waiting for dialog');
	}

	async function openBranchInUseDialog() {
		const remoteRef = h.document.querySelector('.gitRef.remote[data-name="origin/feat"] .gitRefName');
		assert.ok(remoteRef !== null);
		remoteRef.dispatchEvent(new h.window.MouseEvent('dblclick', { bubbles: true }));

		const nameDialog = await waitForDialog((d) => {
			const input = d.querySelector('#dialogInput0');
			return input !== null && input.type === 'text';
		});
		assert.equal(nameDialog.querySelector('#dialogInput0').value, 'feat');
		nameDialog.querySelector('#dialogAction').click();

		return waitForDialog((d) => {
			const input = d.querySelector('#dialogInput0');
			return input !== null && input.type === 'checkbox';
		});
	}

	it('sends rebase=false by default and rebase=true when the pull --rebase checkbox is checked, and preserves Choose another branch name', async () => {
		// 1) Unchecked (default regular pull)
		let conflictDialog = await openBranchInUseDialog();
		let checkbox = conflictDialog.querySelector('#dialogInput0');
		assert.equal(checkbox.checked, false);
		assert.ok(conflictDialog.querySelector('#dialogAction') !== null);
		assert.ok(conflictDialog.querySelector('#dialogSecondaryAction') !== null);

		sent.length = 0;
		conflictDialog.querySelector('#dialogSecondaryAction').click();
		for (let i = 0; i < 40 && !sent.some((m) => m.command === 'checkoutBranch'); i++) {
			await new Promise((resolve) => setTimeout(resolve, 15));
		}
		let checkoutMsg = sent.find((m) => m.command === 'checkoutBranch');
		assert.ok(checkoutMsg !== undefined);
		assert.deepStrictEqual({ ...checkoutMsg.pullAfterwards }, {
			branchName: 'feat',
			remote: 'origin',
			createNewCommit: false,
			squash: false,
			rebase: false
		});

		// Wait for the ActionRunning dialog to be closed by checkoutBranch response + refresh
		for (let i = 0; i < 40 && h.document.querySelector('.dialog:not(.closing)') !== null; i++) {
			await new Promise((resolve) => setTimeout(resolve, 15));
		}

		// 2) Checked (pull --rebase)
		conflictDialog = await openBranchInUseDialog();
		checkbox = conflictDialog.querySelector('#dialogInput0');
		checkbox.checked = true;
		sent.length = 0;
		conflictDialog.querySelector('#dialogSecondaryAction').click();
		for (let i = 0; i < 40 && !sent.some((m) => m.command === 'checkoutBranch'); i++) {
			await new Promise((resolve) => setTimeout(resolve, 15));
		}
		checkoutMsg = sent.find((m) => m.command === 'checkoutBranch');
		assert.ok(checkoutMsg !== undefined);
		assert.deepStrictEqual({ ...checkoutMsg.pullAfterwards }, {
			branchName: 'feat',
			remote: 'origin',
			createNewCommit: false,
			squash: false,
			rebase: true
		});

		for (let i = 0; i < 40 && h.document.querySelector('.dialog:not(.closing)') !== null; i++) {
			await new Promise((resolve) => setTimeout(resolve, 15));
		}

		// 3) Choose another branch name re-opens the ref input prefilled with 'feat'
		conflictDialog = await openBranchInUseDialog();
		conflictDialog.querySelector('#dialogAction').click();
		const rePromptDialog = await waitForDialog((d) => {
			const input = d.querySelector('#dialogInput0');
			return input !== null && input.type === 'text';
		});
		assert.equal(rePromptDialog.querySelector('#dialogInput0').value, 'feat');
		rePromptDialog.querySelector('#dialogSecondaryAction').click();
	});
});
