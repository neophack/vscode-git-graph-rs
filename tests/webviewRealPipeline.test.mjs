/**
 * End-to-end reproduction of the "viewport jumps while viewing the middle of the history": the
 * REAL compiled extension against a REAL throwaway git repository (400+ commits, so the
 * 300-commit loading window is truncated), wired to the REAL compiled webview inside jsdom -
 * the exact message pipeline of the editor, including the deferred "Uncommitted Changes" and
 * remote-refs follow-up responses.
 *
 * While the user is scrolled to the middle of the history, real `git` operations run in the
 * repository (a tracked file is modified, then everything is committed) and the webview is
 * refreshed the way the extension's background poll refreshes it. The on-screen Y coordinate of
 * every rendered row is re-measured after EVERY pipeline response: nothing the user is looking
 * at may move by a single pixel, not even transiently between two responses.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, after } from 'node:test';
import { VIEWPORT_HEIGHT, measureRowCoordinates } from './webviewHarness.mjs';
import { createRepo, bootRealView, setAfterDeliver, setOnExtensionMessage, fireRepoFileEvent, setGraphPanelVisible, setConfigurationValue, clearConfigurationValues, liveFileWatchers, sleep } from './webviewRealPipelineHarness.mjs';

const repoDir = path.join(os.tmpdir(), 'git-graph-rs-jump-repro');
const git = (...args) => execFileSync('git', args, { cwd: repoDir });

describe('the real extension pipeline keeps the viewport still in a long repository', () => {
	let context = null;

	it('file modifications and commits in the repository never move the row the user is looking at', async () => {
		createRepo(repoDir);
		const h = await bootRealView(repoDir);
		context = h;
		for (let i = 0; i < 200 && h.rows().length === 0; i++) await sleep(100);
		assert.ok(h.rows().length > 0, 'commits were rendered');

		await h.scrollTo(150);
		const anchor = h.rows().find((row) => row.dataset.id === '151');
		assert.ok(anchor !== undefined, 'the anchor row is rendered');
		const anchorKey = anchor.querySelector('.description .text').textContent; // e.g. 'commit 250'
		const anchorYStart = measureRowCoordinates(h).get(anchorKey);

		// Re-measured after EVERY extension response: transient jumps between two responses are
		// exactly as visible (and as unacceptable) as permanent ones.
		let reference = measureRowCoordinates(h);
		setAfterDeliver((message) => {
			if (message.command !== 'loadCommits') return;
			const now = measureRowCoordinates(h);
			const visible = [...reference].filter(([, y]) => y >= 0 && y < VIEWPORT_HEIGHT);
			for (const [key, y] of visible) {
				assert.ok(now.has(key), 'loadCommits response: ' + key + ' is still rendered');
				assert.equal(now.get(key), y, 'loadCommits response: ' + key + ' stays at on-screen y=' + y);
			}
		});

		/* The extension refreshes the webview exactly like its background poll / file watcher:
		 * a 'refresh' message, answered by the full multi-stage loadCommits pipeline. */
		// Count the extension's responses so each change only waits as long as the pipeline
		// actually runs: sleeping a fixed 8s per change used to be this test's dominant cost.
		let extensionResponses = 0;
		setOnExtensionMessage(() => { extensionResponses++; });
		const waitForPipelineQuiet = async () => {
			let seen = extensionResponses;
			for (let i = 0; i < 80; i++) {
				await sleep(100);
				const now = extensionResponses;
				if (now === seen && i >= 3) return; // no response for >= 400ms: the pipeline settled
				seen = now;
			}
		};
		const repositoryChange = async (label, mutate) => {
			reference = measureRowCoordinates(h);
			mutate();
			h.window.dispatchEvent(new h.window.MessageEvent('message', { data: { command: 'refresh' } }));
			await waitForPipelineQuiet();
			reference = measureRowCoordinates(h); // the settled state becomes the new reference
		};

		await repositoryChange('a tracked file is modified', () => {
			fs.appendFileSync(path.join(repoDir, 'tracked.txt'), 'more\n');
		});
		await repositoryChange('another edit', () => {
			fs.appendFileSync(path.join(repoDir, 'tracked.txt'), 'even more\n');
		});
		await repositoryChange('everything is committed', () => {
			git('add', '-A');
			git('commit', '-q', '-m', 'work');
		});
		await repositoryChange('idle refresh', () => {});

		const coords = measureRowCoordinates(h);
		assert.equal(coords.get(anchorKey), anchorYStart, anchorKey + ' ends exactly where the user scrolled it');
		setOnExtensionMessage(null); // the response counter must not fire into later tests
	}, 180000);

	after(async () => {
		if (context !== null) {
			context.dispose();
			context.window.close(); // drop the jsdom timers so the test process can exit
		}
		/* Disposing the panel does not wait for the extension's in-flight git spawns, which can
		 * still hold the repository's pack files open: on Windows that makes rmSync fail with
		 * EPERM. Retry for a while until every git child has exited and the files are unlocked. */
		let lastError = null;
		for (let i = 0; i < 40; i++) {
			try {
				fs.rmSync(repoDir, { recursive: true, force: true });
				lastError = null;
				break;
			} catch (error) {
				lastError = error;
				await sleep(250);
			}
		}
		if (lastError !== null) throw lastError;
	});
});

describe('a commit made while the view is a background tab still refreshes the view', () => {
	let context = null;
	const repoDir = path.join(os.tmpdir(), 'git-graph-rs-hidden-commit');
	const git = (...args) => execFileSync('git', args, { cwd: repoDir });

	it('the hidden view invalidates its commit cache and serves the commit on show', async () => {
		// The viewport test above leaves its message hook installed for the rest of the process;
		// clear it so its assertions cannot fire against this test's repository.
		setAfterDeliver(null);
		setOnExtensionMessage(null);
		createRepo(repoDir);
		const h = await bootRealView(repoDir);
		context = h;
		for (let i = 0; i < 200 && h.rows().length === 0; i++) await sleep(100);
		assert.ok(h.rows().length > 0, 'commits were rendered');

		// The repository key the extension actually watches (the resolved, forward-slash path).
		const repoKey = h.GitGraphView.currentPanel.automationState().currentRepo;
		assert.ok(repoKey !== null, 'the view has a current repository');

		// Everything the extension pushes to the page while the tab is hidden.
		const commandsWhileHidden = [];
		let hidden = false;
		setOnExtensionMessage((message) => { if (hidden) commandsWhileHidden.push(message.command); });

		// The tab loses the foreground - a background tab in its group, or an inactive editor
		// group the graph is still on screen in: panel.visible goes FALSE.
		hidden = true;
		setGraphPanelVisible(false);

		// A commit lands from outside this view (another tab's Source Control, a terminal),
		// producing exactly the .git events the watcher classifies as commit-affecting.
		git('commit', '-q', '--allow-empty', '-m', 'committed while hidden');
		fireRepoFileEvent('change', repoKey + '/.git/refs/heads/main');
		fireRepoFileEvent('change', repoKey + '/.git/index');

		// The watcher's 750 ms debounce must fire while STILL hidden: the refresh goes out and
		// the commit cache is invalidated. (The regression: both used to stop at the visibility
		// gate - the watcher was disposed on hide, the poll returned early - so the commit only
		// ever appeared after a manual refresh.)
		await sleep(2500);
		assert.ok(commandsWhileHidden.includes('refresh'), 'the file watcher delivered a refresh while the view was hidden, got: ' + JSON.stringify(commandsWhileHidden));

		// Back on the tab: the soft refresh serves the invalidated cache - the new commit is
		// rendered immediately, not after the background poll's next tick.
		hidden = false;
		setGraphPanelVisible(true);
		let appeared = false;
		for (let i = 0; i < 100 && !appeared; i++) {
			appeared = h.rows().some((row) => row.textContent.includes('committed while hidden'));
			if (!appeared) await sleep(100);
		}
		assert.ok(appeared, 'the commit made while hidden is rendered after the view is shown');
	}, 120000);

	after(async () => {
		setOnExtensionMessage(null);
		if (context !== null) {
			context.dispose();
			context.window.close();
		}
		let lastError = null;
		for (let i = 0; i < 40; i++) {
			try {
				fs.rmSync(repoDir, { recursive: true, force: true });
				lastError = null;
				break;
			} catch (error) {
				lastError = error;
				await sleep(250);
			}
		}
		if (lastError !== null) throw lastError;
	});
});

describe('a change the file watcher never reports is still caught by the background poll while hidden', () => {
	let context = null;
	const repoDir = path.join(os.tmpdir(), 'git-graph-rs-poll-hidden-commit');
	const git = (...args) => execFileSync('git', args, { cwd: repoDir });

	it('the poll invalidates the cache and refreshes the view while hidden, from a change no watcher event ever fired for', async () => {
		// The regression this pins is distinct from the file-watcher one above: before the fix,
		// checkForBackgroundChanges() itself returned early on `!panel.visible`, so even a repo
		// change the poll's own signature comparison would otherwise have caught stayed invisible
		// until a manual refresh, on top of the watcher being torn down on hide.
		setAfterDeliver(null);
		setOnExtensionMessage(null);
		createRepo(repoDir);
		const h = await bootRealView(repoDir);
		context = h;
		for (let i = 0; i < 200 && h.rows().length === 0; i++) await sleep(100);
		assert.ok(h.rows().length > 0, 'commits were rendered');

		// checkForBackgroundChanges is TypeScript-`private` only (no runtime enforcement): called
		// directly so the test does not have to wait out the real 5s poll interval. Its first call
		// records the baseline signature only - a NULL baseline never triggers a refresh.
		const view = h.GitGraphView.currentPanel;
		// A tick that lands inside the mute window of one of the boot's own still-in-flight
		// requests returns early without recording anything (by design - refs may be mid-read),
		// so wait for a tick that actually records the baseline before hiding the tab.
		for (let i = 0; i < 100 && view.lastRepoSignature === null; i++) {
			await view.checkForBackgroundChanges();
			if (view.lastRepoSignature === null) await sleep(100);
		}
		assert.ok(view.lastRepoSignature !== null, 'the poll recorded the baseline signature');

		const commandsWhileHidden = [];
		let hidden = false;
		setOnExtensionMessage((message) => { if (hidden) commandsWhileHidden.push(message.command); });

		hidden = true;
		setGraphPanelVisible(false);

		// A commit from outside this view, with no filesystem event fired for it at all: nothing
		// but the poll's own signature comparison can notice this change.
		git('commit', '-q', '--allow-empty', '-m', 'committed while hidden, no watcher event');

		// Same mute-window hazard for the detecting tick: retry until the refresh lands.
		for (let i = 0; i < 100 && !commandsWhileHidden.includes('refresh'); i++) {
			await view.checkForBackgroundChanges();
			if (!commandsWhileHidden.includes('refresh')) await sleep(100);
		}
		assert.ok(commandsWhileHidden.includes('refresh'), 'the background poll delivered a refresh while the view was hidden, got: ' + JSON.stringify(commandsWhileHidden));

		// Back on the tab: the soft refresh serves the poll's invalidated cache - the new commit
		// is rendered immediately, not after another poll tick.
		hidden = false;
		setGraphPanelVisible(true);
		let appeared = false;
		for (let i = 0; i < 100 && !appeared; i++) {
			appeared = h.rows().some((row) => row.textContent.includes('committed while hidden, no watcher event'));
			if (!appeared) await sleep(100);
		}
		assert.ok(appeared, 'the commit the poll caught while hidden is rendered after the view is shown');
	}, 60000);

	after(async () => {
		setOnExtensionMessage(null);
		if (context !== null) {
			context.dispose();
			context.window.close();
		}
		let lastError = null;
		for (let i = 0; i < 40; i++) {
			try {
				fs.rmSync(repoDir, { recursive: true, force: true });
				lastError = null;
				break;
			} catch (error) {
				lastError = error;
				await sleep(250);
			}
		}
		if (lastError !== null) throw lastError;
	});
});

describe('a refresh click during an in-flight load cycle is honoured, not dropped', () => {
	let context = null;
	const repoDir = path.join(os.tmpdir(), 'git-graph-rs-refresh-click-coalesce');

	it('a click while the spinner is on still reaches the host (coalesced) and the cycle completes', async () => {
		// The regression this pins: the refresh button's click handler used to ignore clicks while
		// a load cycle was in flight (the "refreshing" class), so an explicit click that raced the
		// background poll's own refresh was silently lost — no request, and an automation run
		// waiting for loadRepoInfo starved until its timeout (the Windows CI flake).
		setAfterDeliver(null);
		setOnExtensionMessage(null);
		createRepo(repoDir);
		const h = await bootRealView(repoDir);
		context = h;
		for (let i = 0; i < 200 && h.rows().length === 0; i++) await sleep(100);
		assert.ok(h.rows().length > 0, 'commits were rendered');
		await sleep(1000); // let the boot's initial load cycle fall quiet

		// Count the loadRepoInfo REQUESTS leaving the page (page -> host direction).
		let loadRepoInfoRequests = 0;
		const api = h.window.__api;
		const originalPost = api.postMessage;
		api.postMessage = (msg) => {
			if (msg && msg.command === 'loadRepoInfo') loadRepoInfoRequests++;
			return originalPost(msg);
		};

		const refreshBtn = h.document.getElementById('refreshBtn');
		const click = () => refreshBtn.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
		click(); // starts a hard refresh cycle
		click(); // lands while that cycle is still in flight (the spinner is on)
		await sleep(400); // the coalesced request goes out within the in-flight window
		assert.equal(loadRepoInfoRequests, 2, 'both clicks must produce a request, got ' + loadRepoInfoRequests);

		// The coalesced cycle completes cleanly: the button leaves the refreshing state.
		let settled = false;
		for (let i = 0; i < 100 && !settled; i++) {
			settled = !refreshBtn.classList.contains('refreshing');
			if (!settled) await sleep(100);
		}
		assert.ok(settled, 'the coalesced load cycle completes');
	}, 60000);

	after(async () => {
		setOnExtensionMessage(null);
		if (context !== null) {
			context.dispose();
			context.window.close();
		}
		let lastError = null;
		for (let i = 0; i < 40; i++) {
			try {
				fs.rmSync(repoDir, { recursive: true, force: true });
				lastError = null;
				break;
			} catch (error) {
				lastError = error;
				await sleep(250);
			}
		}
		if (lastError !== null) throw lastError;
	});
});

describe('with repository.autoRefresh disabled nothing watches the file system, and the view refreshes only on request', () => {
	let context = null;
	const repoDir = path.join(os.tmpdir(), 'git-graph-rs-manual-refresh');
	const git = (...args) => execFileSync('git', args, { cwd: repoDir });

	it('the booted extension holds no FileSystemWatcher, a tab switch back refreshes nothing, and the Refresh button does', async () => {
		// The contract of the setting: no file system watcher at all - the view's repo-level watcher,
		// the RepoManager's workspace folder watchers and its External Configuration File watcher
		// alike - and nothing refreshes the view on its own. The regression this pins on the
		// refresh side: the soft refresh that used to go out on every tab switch back is answered
		// from the commit cache, which nothing invalidates without the watcher and the background
		// poll, so the old commits came back under a freshly read branch list.
		// Watchers of earlier boots in this process are never disposed (the harness's dispose does
		// not dispose the RepoManager), so what is asserted is that this boot adds none.
		setAfterDeliver(null);
		setOnExtensionMessage(null);
		setConfigurationValue('repository.autoRefresh', false);
		createRepo(repoDir);
		const watchersBefore = liveFileWatchers().length;
		const h = await bootRealView(repoDir);
		context = h;
		for (let i = 0; i < 200 && h.rows().length === 0; i++) await sleep(100);
		assert.ok(h.rows().length > 0, 'commits were rendered');
		assert.equal(liveFileWatchers().length, watchersBefore,
			'no FileSystemWatcher was created for the repository, the workspace folder or the External Configuration Files');

		const commands = [];
		setOnExtensionMessage((message) => { commands.push(message.command); });
		const message = 'committed while hidden, manual refresh only';
		const rendered = () => h.rows().some((row) => row.textContent.includes(message));

		// A commit lands from outside this view while its tab is hidden, for well under the 30s
		// after which a hidden view drops its commit cache on its own
		setGraphPanelVisible(false);
		git('commit', '-q', '--allow-empty', '-m', message);
		await sleep(1500);
		commands.length = 0;
		setGraphPanelVisible(true);
		await sleep(2500);
		assert.ok(!commands.includes('refresh'), 'showing the tab again sends no refresh, got: ' + JSON.stringify(commands));
		assert.equal(rendered(), false, 'the commit made while hidden is not rendered on its own');

		// The Refresh button is the one thing that refreshes the view
		h.document.getElementById('refreshBtn').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
		let appeared = false;
		for (let i = 0; i < 100 && !appeared; i++) {
			appeared = rendered();
			if (!appeared) await sleep(100);
		}
		assert.ok(appeared, 'the commit made while hidden is rendered after the Refresh button');
	}, 120000);

	after(async () => {
		setOnExtensionMessage(null);
		clearConfigurationValues();
		if (context !== null) {
			context.dispose();
			context.window.close();
		}
		let lastError = null;
		for (let i = 0; i < 40; i++) {
			try {
				fs.rmSync(repoDir, { recursive: true, force: true });
				lastError = null;
				break;
			} catch (error) {
				lastError = error;
				await sleep(250);
			}
		}
		if (lastError !== null) throw lastError;
	});
});

describe('data-loss confirmation deduplication and confirmDataLoss = false end-to-end (issue #28)', () => {
	let context = null;
	const baseDir = path.join(os.tmpdir(), 'git-graph-rs-confirm-dataloss');
	const repoDir = path.join(baseDir, 'repo');
	const remoteDir = path.join(baseDir, 'remote.git');
	const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

	const waitForDialog = async (h, pred = () => true, timeoutMs = 4000) => {
		const start = Date.now();
		while (Date.now() - start < timeoutMs) {
			const d = h.document.querySelector('.dialog:not(.closing)');
			if (d && pred(d)) return d;
			await sleep(20);
		}
		return null;
	};
	const click = (h, el) => el.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));

	async function setupRepo() {
		fs.rmSync(baseDir, { recursive: true, force: true });
		createRepo(repoDir);
		fs.mkdirSync(remoteDir, { recursive: true });
		git(remoteDir, 'init', '--quiet', '--bare');
		git(repoDir, 'remote', 'add', 'origin', remoteDir);
		git(repoDir, 'push', '--quiet', '-u', 'origin', 'main');
		fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'uncommitted dirty edit\n');
	}

	async function tearDownBoot() {
		setOnExtensionMessage(null);
		setAfterDeliver(null);
		clearConfigurationValues();
		if (context !== null) {
			context.dispose();
			context.window.close();
			context = null;
		}
		let lastError = null;
		for (let i = 0; i < 40; i++) {
			try {
				fs.rmSync(baseDir, { recursive: true, force: true });
				lastError = null;
				break;
			} catch (error) {
				lastError = error;
				await sleep(250);
			}
		}
		if (lastError !== null) throw lastError;
	}

	it('with default confirmDataLoss = true, force push and dirty hard reset show only ONE mascot warning (no duplicate host lossWarning)', async () => {
		await setupRepo();
		const hostMessages = [];
		setOnExtensionMessage((msg) => hostMessages.push(msg));
		const h = await bootRealView(repoDir);
		context = h;
		for (let i = 0; i < 200 && h.rows().length === 0; i++) await sleep(50);
		assert.ok(h.rows().length > 0);

		// 1. Force push
		hostMessages.length = 0;
		const branchRef = h.document.querySelector('span.gitRef.head[data-name="main"]');
		branchRef.dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
		click(h, [...h.document.querySelectorAll('.contextMenuItem')].find((el) => el.textContent.includes('Push Branch')));
		const pushDialog = await waitForDialog(h, (d) => d.querySelector('#dialogAction'));
		pushDialog.querySelectorAll('input[type="radio"]')[2].checked = true; // Force
		click(h, pushDialog.querySelector('#dialogAction'));

		let mascotCount = 0;
		for (let round = 0; round < 3; round++) {
			const d = await waitForDialog(h, (el) => el.querySelector('.dataLossMascot') !== null, 800);
			if (!d) break;
			mascotCount++;
			click(h, d.querySelector('#dialogAction'));
			await sleep(200);
		}
		for (let i = 0; i < 100 && !hostMessages.some((m) => m.command === 'pushBranch'); i++) await sleep(50);
		assert.equal(mascotCount, 1, 'force push must show the mascot warning exactly once');
		assert.equal(hostMessages.filter((m) => m.command === 'lossWarning').length, 0, 'host must not raise a duplicate lossWarning');
		assert.deepEqual(hostMessages.find((m) => m.command === 'pushBranch').errors, [null]);

		// 2. Hard reset on dirty working tree
		hostMessages.length = 0;
		await sleep(250);
		const commitRow = h.document.querySelectorAll('#commitTable tr.commit[data-hash]')[1];
		commitRow.querySelector('.description').dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
		click(h, [...h.document.querySelectorAll('.contextMenuItem')].find((el) => el.textContent.includes('Reset current branch to this Commit')));
		const resetDialog = await waitForDialog(h, (d) => d.querySelector('#dialogAction'));
		click(h, resetDialog.querySelector('.customSelectCurrent'));
		click(h, [...resetDialog.querySelectorAll('.customSelectOption')].find((el) => el.textContent.includes('Hard')));
		click(h, resetDialog.querySelector('#dialogAction'));

		mascotCount = 0;
		for (let round = 0; round < 3; round++) {
			const d = await waitForDialog(h, (el) => el.querySelector('.dataLossMascot') !== null, 800);
			if (!d) break;
			mascotCount++;
			click(h, d.querySelector('#dialogAction'));
			await sleep(200);
		}
		for (let i = 0; i < 100 && !hostMessages.some((m) => m.command === 'resetToCommit'); i++) await sleep(50);
		assert.equal(mascotCount, 1, 'dirty hard reset must show the mascot warning exactly once');
		assert.equal(hostMessages.filter((m) => m.command === 'lossWarning').length, 0, 'host must not raise a duplicate lossWarning');
		assert.equal(hostMessages.find((m) => m.command === 'resetToCommit').error, null);
		assert.equal(git(repoDir, 'status', '--porcelain'), '', 'hard reset completed');
	}, 120000);

	it('with confirmDataLoss = false, force push and dirty hard reset complete with ZERO mascot warnings', async () => {
		await tearDownBoot();
		await setupRepo();
		setConfigurationValue('confirmDataLoss', false);
		const hostMessages = [];
		setOnExtensionMessage((msg) => hostMessages.push(msg));
		const h = await bootRealView(repoDir);
		context = h;
		for (let i = 0; i < 200 && h.rows().length === 0; i++) await sleep(50);
		assert.ok(h.rows().length > 0);

		// 1. Force push -> 0 mascot dialogs
		hostMessages.length = 0;
		const branchRef = h.document.querySelector('span.gitRef.head[data-name="main"]');
		branchRef.dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
		click(h, [...h.document.querySelectorAll('.contextMenuItem')].find((el) => el.textContent.includes('Push Branch')));
		const pushDialog = await waitForDialog(h, (d) => d.querySelector('#dialogAction'));
		pushDialog.querySelectorAll('input[type="radio"]')[2].checked = true; // Force
		click(h, pushDialog.querySelector('#dialogAction'));

		for (let i = 0; i < 100 && !hostMessages.some((m) => m.command === 'pushBranch'); i++) await sleep(50);
		assert.equal(h.document.querySelector('.dialog .dataLossMascot'), null, 'no mascot dialog on force push');
		assert.equal(hostMessages.filter((m) => m.command === 'lossWarning').length, 0);
		assert.deepEqual(hostMessages.find((m) => m.command === 'pushBranch').errors, [null]);

		// 2. Dirty hard reset -> 0 mascot dialogs
		hostMessages.length = 0;
		await sleep(250);
		const commitRow = h.document.querySelectorAll('#commitTable tr.commit[data-hash]')[1];
		commitRow.querySelector('.description').dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
		click(h, [...h.document.querySelectorAll('.contextMenuItem')].find((el) => el.textContent.includes('Reset current branch to this Commit')));
		const resetDialog = await waitForDialog(h, (d) => d.querySelector('#dialogAction'));
		click(h, resetDialog.querySelector('.customSelectCurrent'));
		click(h, [...resetDialog.querySelectorAll('.customSelectOption')].find((el) => el.textContent.includes('Hard')));
		click(h, resetDialog.querySelector('#dialogAction'));

		for (let i = 0; i < 100 && !hostMessages.some((m) => m.command === 'resetToCommit'); i++) await sleep(50);
		assert.equal(h.document.querySelector('.dialog .dataLossMascot'), null, 'no mascot dialog on dirty hard reset');
		assert.equal(hostMessages.filter((m) => m.command === 'lossWarning').length, 0);
		assert.equal(hostMessages.find((m) => m.command === 'resetToCommit').error, null);
		assert.equal(git(repoDir, 'status', '--porcelain'), '', 'hard reset completed without mascot prompt');
	}, 120000);

	after(tearDownBoot);
});
