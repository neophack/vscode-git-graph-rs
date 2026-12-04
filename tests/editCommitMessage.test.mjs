/**
 * Editing the commit message (and, since the dialog grew author fields, the commit's author) of
 * any local unpushed commit: HEAD is amended directly, an earlier commit is rewritten through the
 * fully automated `git rebase -i` whose editor scripts dataSource.ts embeds as string literals
 * (a message-only edit rewords the commit; an author change inserts an `exec git commit --amend`
 * line after its pick). Those scripts run standalone under plain Node, so the bundle's own
 * requireWithFallback rewrite (scripts/package-src.js) must never reach into their sources — the
 * bundle once shipped `requireWithFallback(...)` inside them and every reword died with
 * "ReferenceError: requireWithFallback is not defined". These tests drive the real compiled
 * DataSource against real repositories, so a regressed bundle fails them exactly the way the
 * extension failed.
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

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* The stand-in for the extension host (src/dataSource.ts only transitively requires 'vscode'). */
const vscodeStub = {
	Uri: { file: (p) => ({ fsPath: p, path: p }) },
	env: { language: 'en' },
	ViewColumn: { Active: 1, Beside: 2, One: 1, Two: 2, Three: 3, Four: 4, Five: 5, Six: 6, Seven: 7, Eight: 8, Nine: 9 },
	window: {
		showWarningMessage: async () => undefined, // the native dialog must never be used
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

// `node --test` runs every file as its own process, concurrently, while the gg-amend-* files the
// rebase path writes land in the one shared system temp directory. The suites below assert on the
// exact set of those files (they must all be cleaned up), so the transient files of the concurrent
// gitOperationsAndRaces.test.mjs — which drives the same editCommitMessage rebase path — get
// counted into a baseline here and vanish mid-test when their owning process unlinks them. Point
// this process's temp directory at a private directory so a baseline can only ever contain files
// this suite created itself (os.tmpdir() re-reads the environment on every call, so the compiled
// DataSource picks the private directory up too).
const privateTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'git-graph-rs-tmp-'));
const originalTmpEnv = [process.env.TMPDIR, process.env.TMP, process.env.TEMP];
process.env.TMPDIR = process.env.TMP = process.env.TEMP = privateTmp;
after(() => {
	if (originalTmpEnv[0] === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = originalTmpEnv[0];
	if (originalTmpEnv[1] === undefined) delete process.env.TMP; else process.env.TMP = originalTmpEnv[1];
	if (originalTmpEnv[2] === undefined) delete process.env.TEMP; else process.env.TEMP = originalTmpEnv[2];
	fs.rmSync(privateTmp, { recursive: true, force: true });
});

const { DataSource } = await import('../out/dataSource.js');

function makeDataSource() {
	return new DataSource(
		{ path: 'git', version: '2.45.0' },
		() => ({ dispose() {} }),
		() => ({ dispose() {} }),
		{ log() {}, logCmd() {} }
	);
}

/** The gg-amend-* temporary files currently present in this suite's private temp directory. */
const amendTempFiles = () => fs.readdirSync(os.tmpdir()).filter((name) => /^gg-amend-(seq|msg|message)-/.test(name));

/** Wait until no gg-amend-* file beyond the ones in `before` is left (unlink is asynchronous). */
async function waitForTempCleanup(before) {
	for (let i = 0; i < 500; i++) {
		if (amendTempFiles().every((name) => before.includes(name))) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

/**
 * Assert that the operation left no gg-amend-* file behind. The files present *before* the
 * operation are exempt: this suite's own earlier tests unlink theirs asynchronously, and under
 * load that deletion completes seconds later — mid-way through a later test — so a file counted
 * into a baseline may legitimately be gone by the assertion, while a file that is still beyond
 * the baseline is one this operation failed to clean up.
 */
function assertTempCleaned(before, message) {
	assert.deepEqual(
		amendTempFiles().filter((name) => !before.includes(name)),
		[],
		message
	);
}

/** Initialise a repository with the given commit subjects, each commit adding its own file. */
function initRepo(directory, subjects) {
	const git = (args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' });
	git(['init', '--quiet', '--initial-branch=main']);
	git(['config', 'user.name', 'Test User']);
	git(['config', 'user.email', 'test@example.com']);
	git(['config', 'commit.gpgsign', 'false']);
	subjects.forEach((subject, i) => {
		fs.writeFileSync(path.join(directory, `file-${i}.txt`), `${subject}\n`);
		git(['add', '-A']);
		git(['commit', '--quiet', '-m', subject]);
	});
	return git;
}

describe('editing the message of an earlier commit', () => {
	let dataSource;
	let repoPath;
	let git;

	const subject = (ref) => git(['log', '-1', '--format=%s', ref]).trim();
	const body = (ref) => git(['log', '-1', '--format=%b', ref]).trim();
	const author = (ref) => git(['log', '-1', '--format=%an <%ae>', ref]).trim();
	const hash = (ref) => git(['rev-parse', ref]).trim();
	const rootHash = () => git(['rev-list', '--max-parents=0', 'HEAD']).trim();
	const commitCount = () => parseInt(git(['rev-list', '--count', 'HEAD']).trim(), 10);

	before(() => {
		repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'git-graph-rs-edit-'));
		// The DataSource spawns git with this process's environment: isolate it the same way the
		// fixture's own git calls are, so the user's global configuration cannot leak in.
		process.env.GIT_CONFIG_NOSYSTEM = '1';
		process.env.HOME = repoPath;
		git = initRepo(repoPath, ['first', 'second', 'third']);
		dataSource = makeDataSource();
	});

	after(() => {
		dataSource?.dispose();
		if (repoPath) fs.rmSync(repoPath, { recursive: true, force: true });
	});

	it('rewords a commit in the middle of the history, keeping everything around it', async () => {
		const tempFilesBefore = amendTempFiles();
		const target = hash('HEAD~1');

		const error = await dataSource.editCommitMessage(repoPath, target, 'second, reworded\n\na body line for the reworded commit');

		assert.equal(error, null, `the reword must succeed, got: ${error}`);
		assert.equal(subject('HEAD~1'), 'second, reworded');
		assert.equal(body('HEAD~1'), 'a body line for the reworded commit');
		assert.equal(subject('HEAD'), 'third', 'the later commits are rewritten, not re-messaged');
		assert.equal(subject(rootHash()), 'first', 'the earlier history is untouched');
		assert.equal(commitCount(), 3, 'no commit is lost or added');
		await waitForTempCleanup(tempFilesBefore);
		assertTempCleaned(tempFilesBefore, 'the temporary editor and message files are cleaned up');
	});

	it('rewords the root commit', async () => {
		const tempFilesBefore = amendTempFiles();
		const error = await dataSource.editCommitMessage(repoPath, rootHash(), 'first, reworded at the root\n\nroot body');

		assert.equal(error, null, `the root reword must succeed, got: ${error}`);
		assert.equal(subject(rootHash()), 'first, reworded at the root');
		assert.equal(body(rootHash()), 'root body');
		assert.equal(subject('HEAD'), 'third');
		assert.equal(commitCount(), 3);
		await waitForTempCleanup(tempFilesBefore);
		assertTempCleaned(tempFilesBefore, 'the temporary editor and message files are cleaned up');
	});

	it('amends the HEAD commit directly', async () => {
		const error = await dataSource.editCommitMessage(repoPath, hash('HEAD'), 'third, amended\n\namended body');

		assert.equal(error, null, `the amend must succeed, got: ${error}`);
		assert.equal(subject('HEAD'), 'third, amended');
		assert.equal(body('HEAD'), 'amended body');
		assert.equal(commitCount(), 3);
	});

	it('amends the HEAD message without absorbing the staged changes', async () => {
		// The regression the --only guards: a bare `git commit --amend` folds the index into the
		// rewritten commit, silently consuming the user's staged work.
		fs.appendFileSync(path.join(repoPath, 'file-2.txt'), 'staged but not committed\n');
		git(['add', 'file-2.txt']);

		const error = await dataSource.editCommitMessage(repoPath, hash('HEAD'), 'third, amended over staged work');

		assert.equal(error, null, `the amend must succeed, got: ${error}`);
		assert.equal(subject('HEAD'), 'third, amended over staged work');
		// The staged change stayed staged and never entered the rewritten commit.
		assert.equal(git(['status', '--porcelain']).trim(), 'M  file-2.txt');
		assert.match(git(['diff', '--cached']), /staged but not committed/);
		assert.doesNotMatch(git(['show', 'HEAD', '--', 'file-2.txt']), /staged but not committed/);

		// Leave the fixture as the later tests expect it: clean.
		git(['reset', '--quiet', '--hard', 'HEAD']);
	});

	it('keeps uncommitted changes across the reword (autostash)', async () => {
		const tempFilesBefore = amendTempFiles();
		fs.writeFileSync(path.join(repoPath, 'uncommitted.txt'), 'work in progress\n');

		const error = await dataSource.editCommitMessage(repoPath, hash('HEAD~1'), 'second, reworded around a dirty tree');

		assert.equal(error, null, `the reword must succeed, got: ${error}`);
		assert.equal(fs.readFileSync(path.join(repoPath, 'uncommitted.txt'), 'utf8'), 'work in progress\n');
		assert.equal(git(['status', '--porcelain']).trim(), '?? uncommitted.txt');
		await waitForTempCleanup(tempFilesBefore);
		assertTempCleaned(tempFilesBefore, 'the temporary editor and message files are cleaned up');
	});

	it('changes the author of the HEAD commit, keeping its message and author date', async () => {
		const target = hash('HEAD');
		const subjectBefore = subject('HEAD');
		const authorDateBefore = git(['log', '-1', '--format=%at', target]).trim();

		const error = await dataSource.editCommitMessage(repoPath, target, subjectBefore, 'Head Author', 'head@example.com');

		assert.equal(error, null, `the author amend must succeed, got: ${error}`);
		assert.equal(subject('HEAD'), subjectBefore, 'the message is untouched');
		assert.equal(author('HEAD'), 'Head Author <head@example.com>');
		assert.equal(git(['log', '-1', '--format=%at', 'HEAD']).trim(), authorDateBefore, 'the author date is preserved');
		assert.equal(author('HEAD~1'), 'Test User <test@example.com>', 'earlier commits keep their author');
	});

	it('changes the author of a commit in the middle of the history', async () => {
		const tempFilesBefore = amendTempFiles();
		const target = hash('HEAD~1');
		const subjectBefore = subject('HEAD~1');

		const error = await dataSource.editCommitMessage(repoPath, target, subjectBefore, 'Mid Author', 'mid@example.com');

		assert.equal(error, null, `the author rewrite must succeed, got: ${error}`);
		assert.equal(author('HEAD~1'), 'Mid Author <mid@example.com>');
		assert.equal(subject('HEAD~1'), subjectBefore, 'the message is untouched');
		assert.equal(author(rootHash()), 'Test User <test@example.com>', 'the root commit keeps its author');
		assert.equal(author('HEAD'), 'Head Author <head@example.com>', 'the re-created descendant keeps its rewritten author');
		assert.equal(commitCount(), 3, 'no commit is lost or added');
		await waitForTempCleanup(tempFilesBefore);
		assertTempCleaned(tempFilesBefore, 'the temporary editor and message files are cleaned up');
	});

	it('changes the author of the root commit', async () => {
		const error = await dataSource.editCommitMessage(repoPath, rootHash(), subject(rootHash()), 'Root Author', 'root@example.com');

		assert.equal(error, null, `the root author rewrite must succeed, got: ${error}`);
		assert.equal(author(rootHash()), 'Root Author <root@example.com>');
		assert.equal(author('HEAD~1'), 'Mid Author <mid@example.com>', 'the other re-authored commit is untouched');
	});

	it('records a name-only author when no email is given', async () => {
		const error = await dataSource.editCommitMessage(repoPath, hash('HEAD'), subject('HEAD'), 'No Email');

		assert.equal(error, null, `the name-only author amend must succeed, got: ${error}`);
		assert.equal(git(['log', '-1', '--format=%an', 'HEAD']).trim(), 'No Email');
		assert.equal(git(['log', '-1', '--format=%ae', 'HEAD']).trim(), '');
	});

	it('still cleans up the temp files when writing one of them fails', async () => {
		const tempFilesBefore = amendTempFiles();
		const target = hash('HEAD~1'); // the rebase path is the one that writes the temp files
		const subjectBefore = subject('HEAD~1');

		// Make the second write (the message editor script) fail like a full disk: the sequence
		// editor script written just before it must not be left behind in the temp directory.
		const originalWriteFileSync = fs.writeFileSync;
		let writes = 0;
		fs.writeFileSync = function (...args) {
			writes++;
			if (writes === 2) {
				const error = new Error('ENOSPC: no space left on device, write');
				error.code = 'ENOSPC';
				throw error;
			}
			return originalWriteFileSync.apply(this, args);
		};
		let error;
		try {
			error = await dataSource.editCommitMessage(repoPath, target, 'must not happen');
		} finally {
			fs.writeFileSync = originalWriteFileSync;
		}

		assert.match(String(error), /ENOSPC/);
		assert.equal(subject('HEAD~1'), subjectBefore, 'the failed edit changes nothing');
		await waitForTempCleanup(tempFilesBefore);
		assertTempCleaned(tempFilesBefore, 'the temp files written before the failure are cleaned up');
	});
});

describe('the commits whose message cannot be edited', () => {
	let dataSource;
	let repoPath;
	let gitPath;
	let originPath;
	let midCommit;
	let mergeCommit;
	let foreignCommit;

	const subject = (ref) => execFileSync('git', ['log', '-1', '--format=%s', ref], { cwd: repoPath, encoding: 'utf8' }).trim();

	before(() => {
		repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'git-graph-rs-editno-'));
		originPath = repoPath + '-origin.git';
		process.env.GIT_CONFIG_NOSYSTEM = '1';
		process.env.HOME = repoPath;
		gitPath = initRepo(repoPath, ['first', 'second', 'third']);
		midCommit = gitPath(['rev-parse', 'HEAD~1']).trim();

		// A merge commit on main (mb carries one commit so the merge is a real merge), with a
		// commit on top so the merge is not HEAD — HEAD would take the plain --amend path
		gitPath(['checkout', '--quiet', '-b', 'mb']);
		fs.writeFileSync(path.join(repoPath, 'mb.txt'), 'branch work\n');
		gitPath(['add', '-A']);
		gitPath(['commit', '--quiet', '-m', 'on mb']);
		gitPath(['checkout', '--quiet', 'main']);
		gitPath(['merge', '--quiet', '--no-ff', '-m', 'merge mb into main', 'mb']);
		mergeCommit = gitPath(['rev-parse', 'HEAD']).trim();
		fs.writeFileSync(path.join(repoPath, 'after-merge.txt'), 'after the merge\n');
		gitPath(['add', '-A']);
		gitPath(['commit', '--quiet', '-m', 'after the merge']);

		// A commit on a branch main never merged: outside the current branch's history
		gitPath(['checkout', '--quiet', '-b', 'side', midCommit]);
		fs.writeFileSync(path.join(repoPath, 'side.txt'), 'side work\n');
		gitPath(['add', '-A']);
		gitPath(['commit', '--quiet', '-m', 'on the side branch']);
		foreignCommit = gitPath(['rev-parse', 'HEAD']).trim();
		gitPath(['checkout', '--quiet', 'main']);

		dataSource = makeDataSource();
	});

	after(() => {
		dataSource?.dispose();
		if (repoPath) fs.rmSync(repoPath, { recursive: true, force: true });
		if (originPath) fs.rmSync(originPath, { recursive: true, force: true });
	});

	it('refuses a merge commit and changes nothing', async () => {
		const error = await dataSource.editCommitMessage(repoPath, mergeCommit, 'must not happen');

		assert.match(String(error), /merge commit cannot be edited/);
		assert.equal(subject(mergeCommit), 'merge mb into main');
	});

	it('refuses a commit outside the current branch\'s history', async () => {
		const error = await dataSource.editCommitMessage(repoPath, foreignCommit, 'must not happen');

		assert.match(String(error), /current branch's history/);
		assert.equal(subject(foreignCommit), 'on the side branch');
	});

	it('refuses a commit a remote already contains, naming the remote', async () => {
		execFileSync('git', ['init', '--quiet', '--bare', originPath]);
		gitPath(['remote', 'add', 'origin', originPath]);
		gitPath(['push', '--quiet', 'origin', 'main']);

		const error = await dataSource.editCommitMessage(repoPath, midCommit, 'must not happen');

		assert.match(String(error), /already been pushed/);
		assert.match(String(error), /origin/);
		assert.equal(subject(midCommit), 'second');
		assert.equal(subject('HEAD'), 'after the merge', 'HEAD has not moved');
	});
});


/**
 * The webview half of the feature: the dialog fetches the commit's full message body through the
 * commitBodies request/response pair before opening. These tests drive the real compiled bundle
 * in jsdom and answer its commitBodies requests like the extension host would, covering the
 * failure bookkeeping: a failed fetch must not permanently block a commit (a later attempt
 * re-requests), must not resolve waiters of unrelated in-flight requests (a dialog prefilled
 * with the subject would silently truncate the body on confirm), and a body arriving late must
 * not replace a dialog the user is already editing. The request itself must also carry the
 * author only when it changed, so a message-only edit takes the reword path (no pre-commit
 * hooks) on the host.
 */

describe('the Edit Message dialog\'s body fetch (webview)', () => {
	let h;
	let sent = [];

	const hashOf = (i) => 'c' + String(i).padStart(4, '0') + 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

	/** Open the commit's context menu and click "Edit Message...". */
	const openEditMessage = (hash) => {
		const cell = h.document.querySelector(`#commitTable tr.commit[data-hash="${hash}"] .description`);
		cell.dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
		const item = [...h.document.querySelectorAll('.contextMenuItem')]
			.find((li) => li.textContent.includes('Edit Message'));
		assert.ok(item, 'the commit context menu should offer "Edit Message..."');
		item.click();
	};

	const commitBodiesRequests = () => sent.filter((m) => m.command === 'commitBodies');

	/** Cancel the open dialog (if any) and let the closing dialog leave the DOM. */
	const closeDialog = async () => {
		const secondary = h.document.getElementById('dialogSecondaryAction');
		if (secondary !== null) secondary.click();
		await new Promise((resolve) => setTimeout(resolve, 200));
	};

	before(async () => {
		h = await bootView(4);
		h.window.Element.prototype.scrollIntoView = function () {};
		// The bundle holds the VSCODE_API object it acquired at boot; wrapping its postMessage
		// captures everything the view sends from here on (the harness keeps working through it).
		const originalPostMessage = h.window.VSCODE_API.postMessage;
		h.window.VSCODE_API.postMessage = (message) => {
			sent.push(message);
			return originalPostMessage.call(h.window.VSCODE_API, message);
		};
	});

	it('re-requests the body after a failed fetch instead of never opening the dialog again', async () => {
		const hash = hashOf(0);
		openEditMessage(hash);
		const request = commitBodiesRequests().at(-1);
		assert.ok(request, 'the dialog fetches the body before opening');
		assert.deepEqual([...request.commitHashes], [hash]);

		// The fetch fails: the dialog still opens, prefilled with the subject as a fallback.
		h.dispatch({ command: 'commitBodies', bodies: {}, requestId: request.requestId });
		const fallback = h.document.getElementById('dialogInput0');
		assert.ok(fallback !== null, 'the dialog opens with the subject when the fetch fails');
		assert.equal(fallback.value, 'commit 0');
		await closeDialog();

		// A second attempt on the same commit sends a fresh request (the failed hash is not stuck
		// in the requested set) and opens the dialog with the fetched body.
		openEditMessage(hash);
		const retried = commitBodiesRequests().at(-1);
		assert.ok(retried !== request, 'a failed fetch is re-requested on the next attempt');
		assert.deepEqual([...retried.commitHashes], [hash]);
		h.dispatch({ command: 'commitBodies', bodies: { [hash]: 'commit 0\n\nthe full body' }, requestId: retried.requestId });
		const textarea = h.document.getElementById('dialogInput0');
		assert.ok(textarea !== null, 'the dialog opens again once the retry succeeds');
		assert.equal(textarea.value, 'commit 0\n\nthe full body');
		await closeDialog();
	});

	it('omits the author from the request when it is unchanged, so a message-only edit rewords', async () => {
		const hash = hashOf(0); // the body is cached by the previous test: the dialog opens synchronously
		openEditMessage(hash);
		assert.equal(h.document.getElementById('dialogInput0').value, 'commit 0\n\nthe full body');
		h.document.getElementById('dialogInput0').value = 'commit 0, reworded';
		h.document.getElementById('dialogAction').click();

		const edit = sent.filter((m) => m.command === 'editCommitMessage').at(-1);
		assert.ok(edit, 'the update is sent');
		assert.equal(edit.message, 'commit 0, reworded');
		assert.ok(!('authorName' in edit) && !('authorEmail' in edit), 'an unchanged author must be omitted, so the host rewords instead of amending (no pre-commit hooks)');
		await closeDialog(); // dismisses the action-running dialog
	});

	it('sends the author when it changed', async () => {
		const hash = hashOf(0);
		openEditMessage(hash);
		h.document.getElementById('dialogInput1').value = 'A New Author';
		h.document.getElementById('dialogAction').click();

		const edit = sent.filter((m) => m.command === 'editCommitMessage').at(-1);
		assert.ok(edit, 'the update is sent');
		assert.equal(edit.authorName, 'A New Author');
		assert.equal(edit.authorEmail, 'author0@example.com', 'the email is sent along even when only the name changed');
		await closeDialog();
	});

	it('does not resolve another commit\'s pending dialog when a fetch fails', async () => {
		const bHash = hashOf(1), cHash = hashOf(2);
		openEditMessage(bHash);
		openEditMessage(cHash);
		const requests = commitBodiesRequests().slice(-2);
		assert.deepEqual([...requests[0].commitHashes], [bHash]);
		assert.deepEqual([...requests[1].commitHashes], [cHash]);

		// B's fetch fails (the native backend fails the whole call when one hash is unresolvable):
		// only B's waiter is resolved - with null, so B's dialog opens with the subject fallback.
		// C's waiter must stay pending, or C's dialog would open here with the subject only and a
		// confirm would silently truncate the body.
		h.dispatch({ command: 'commitBodies', bodies: {}, requestId: requests[0].requestId });
		const bDialog = h.document.getElementById('dialogInput0');
		assert.ok(bDialog !== null);
		assert.equal(bDialog.value, 'commit 1', 'B opens with the subject; C must not open from B\'s failure');
		await closeDialog();

		// C's own fetch succeeds: the dialog opens with the full body.
		h.dispatch({ command: 'commitBodies', bodies: { [cHash]: 'commit 2\n\nthe full body of C' }, requestId: requests[1].requestId });
		const cDialog = h.document.getElementById('dialogInput0');
		assert.ok(cDialog !== null, 'C\'s dialog opens once its own fetch lands');
		assert.equal(cDialog.value, 'commit 2\n\nthe full body of C');
		await closeDialog();
	});

	it('does not replace a dialog the user is already editing when a late body arrives', async () => {
		const bHash = hashOf(1), cHash = hashOf(2); // C's body is cached by the previous test

		// B's body fetch is in flight when the user right-clicks C, whose dialog opens
		// synchronously from the cache.
		openEditMessage(bHash);
		assert.equal(h.document.querySelector('.dialog'), null, 'B\'s dialog waits for its fetch');
		openEditMessage(cHash);
		const textarea = h.document.getElementById('dialogInput0');
		assert.equal(textarea.value, 'commit 2\n\nthe full body of C', 'C\'s dialog opens synchronously from the cache');
		textarea.value = 'commit 2\n\nthe full body of C, being edited';

		// B's late response must not close and replace the dialog mid-edit.
		const bRequest = commitBodiesRequests().at(-1);
		assert.deepEqual([...bRequest.commitHashes], [bHash]);
		h.dispatch({ command: 'commitBodies', bodies: { [bHash]: 'commit 1\n\nthe full body of B' }, requestId: bRequest.requestId });
		assert.equal(h.document.querySelectorAll('.dialog').length, 1, 'the late body must not open a second dialog');
		assert.equal(h.document.getElementById('dialogInput0').value, 'commit 2\n\nthe full body of C, being edited', 'the in-progress edits survive the late body');
		await closeDialog();
	});

	it('discards pending body waiters on a hard refresh, so a stale response cannot open a dialog', async () => {
		// The fourth commit's body was never fetched, so its dialog sends a request.
		const hash = hashOf(3);
		openEditMessage(hash);
		const stale = commitBodiesRequests().at(-1);
		assert.ok(stale && stale.commitHashes[0] === hash, 'a body fetch is in flight');
		assert.equal(h.document.querySelector('.dialog'), null, 'the dialog waits for the fetch');

		// The toolbar refresh button hard-refreshes: clearCommits() drops the commits, the cache
		// and the waiter registry.
		h.document.getElementById('refreshBtn').click();
		await h.pump();

		// The late response to the pre-refresh request arrives: it must not resolve anything.
		h.dispatch({ command: 'commitBodies', bodies: {}, requestId: stale.requestId });
		assert.equal(h.document.querySelector('.dialog'), null, 'a stale response cannot open a dialog after a hard refresh');

		// The dialog still works normally afterwards: the cache was cleared with everything else,
		// so the body is fetched again.
		openEditMessage(hash);
		const fresh = commitBodiesRequests().at(-1);
		assert.ok(fresh !== stale, 'a fresh request is sent after the refresh');
		h.dispatch({ command: 'commitBodies', bodies: { [hash]: 'commit 0\n\nfresh body' }, requestId: fresh.requestId });
		assert.equal(h.document.getElementById('dialogInput0').value, 'commit 0\n\nfresh body');
		await closeDialog();
	});
});

describe('continuing a stopped operation inside the headless extension host', () => {
	let repoPath;
	let dataSource;

	before(() => {
		repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'git-graph-rs-continue-'));
		const git = (args) => execFileSync('git', args, { cwd: repoPath, encoding: 'utf8' });
		git(['init', '--quiet', '--initial-branch=main']);
		git(['config', 'user.name', 'Test User']);
		git(['config', 'user.email', 'test@example.com']);
		git(['config', 'commit.gpgsign', 'false']);

		const writeAndCommit = (contents, message, branch) => {
			fs.writeFileSync(path.join(repoPath, 'file.txt'), contents);
			git(['add', '-A']);
			git(['commit', '--quiet', '-m', message]);
		};
		writeAndCommit('one\n', 'base');
		git(['checkout', '--quiet', '-b', 'feature']);
		writeAndCommit('feature\n', 'the picked change');
		git(['checkout', '--quiet', 'main']);
		writeAndCommit('main\n', 'the local change');

		// Stop on the conflict, then resolve it: the next `cherry-pick --continue` wants to create
		// the commit, which is exactly the step git opens an editor for.
		try {
			execFileSync('git', ['cherry-pick', 'feature'], { cwd: repoPath, stdio: 'ignore' });
			assert.fail('the cherry-pick was expected to stop on a conflict');
		} catch { /* the conflict */ }
		fs.writeFileSync(path.join(repoPath, 'file.txt'), 'resolved\n');
		git(['add', 'file.txt']);

		dataSource = makeDataSource();
	});

	after(() => {
		// The DataSource's askpass server holds the event loop open; the test process would
		// otherwise never exit once its tests are done.
		dataSource.dispose();
	});

	it('neutralises git\'s editor (GIT_EDITOR included), so the continue cannot hang the host', async () => {
		// A user's exported editor: if the continue ran it, the marker would appear (and the
		// editor's non-zero exit would fail the cherry-pick). GIT_EDITOR outranks core.editor in
		// git's resolution, so BOTH spellings must be neutralised per-run.
		const editorScript = path.join(repoPath, 'editor-ran.mjs');
		fs.writeFileSync(editorScript, [
			"import fs from 'node:fs';",
			"fs.writeFileSync(new URL('./editor-ran', import.meta.url), '');",
			'process.exit(1);'
		].join('\n'));
		const marker = path.join(repoPath, 'editor-ran');
		fs.rmSync(marker, { force: true });
		const toPosix = (p) => p.split(path.sep).join('/');
		const poisoned = `"${toPosix(process.execPath)}" "${toPosix(editorScript)}"`;

		const savedEditor = process.env.GIT_EDITOR;
		process.env.GIT_EDITOR = poisoned;
		let error;
		try {
			error = await dataSource.continueOperation(repoPath, 'cherry-pick');
		} finally {
			if (savedEditor === undefined) delete process.env.GIT_EDITOR;
			else process.env.GIT_EDITOR = savedEditor;
		}

		assert.equal(error, null, `the continue must succeed: ${error}`);
		assert.equal(fs.existsSync(marker), false, 'git\'s editor must never run inside the extension host');
		const subject = execFileSync('git', ['log', '-1', '--format=%s'], { cwd: repoPath, encoding: 'utf8' }).trim();
		assert.equal(subject, 'the picked change', 'the stopped cherry-pick completed, reusing its message');
	});
});
