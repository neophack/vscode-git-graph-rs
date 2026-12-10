/**
 * The Repository Tools (the Reflog / Worktrees overlays, opened from the Settings Widget's
 * Repository column) and the Statistics toolbar button (between the path filter and the
 * terminal buttons).
 *
 * The overlays are hidden by sliding up to top:-158px, so their content must be CLEARED on close
 * to collapse the widget below that offset - otherwise the lower part of a tall list stays
 * visible on screen. These tests pin that close() clears the content, that the Settings
 * Widget entries open the Reflog / Worktrees overlays (closing the Settings Widget first, so
 * the two overlays never stack), and that the Statistics button opens its overlay.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bootView } from './webviewHarness.mjs';

/** Record the requests the view sends from now on (without breaking the harness's pump). */
function spyOnRequests(h) {
	const requests = [];
	const originalPostMessage = h.window.VSCODE_API.postMessage;
	h.window.VSCODE_API.postMessage = (message) => {
		requests.push(message);
		originalPostMessage(message);
	};
	return requests;
}

function click(h, elem) {
	elem.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
}

/** A minimal reflog page the extension host could have answered with. */
function reflogResponse(entries, moreAvailable = false) {
	return {
		command: 'reflog',
		ref: 'HEAD',
		entries: entries.map((i) => ({
			hash: 'c' + String(i).padStart(4, '0') + 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
			abbrevHash: 'c' + String(i).padStart(4, '0'),
			selector: 'HEAD@{' + i + '}',
			date: 1700000000 - i,
			message: i === 0 ? 'checkout: moving from main to feature' : 'commit: message ' + i,
			dangling: false
		})),
		moreAvailable: moreAvailable,
		error: null
	};
}

describe('the Repository Tools entries in the Settings Widget', () => {
	it('renders them as section buttons in the Repository column', async () => {
		const h = await bootView(5);
		click(h, h.document.getElementById('settingsBtn'));
		assert.ok(h.document.getElementById('settingsWidget').classList.contains('active'));

		for (const id of ['openReflogView', 'openWorktreeDialog']) {
			const btn = h.document.getElementById(id);
			assert.ok(btn !== null, id + ' exists');
			assert.match(btn.className, /(^| )toolBtn( |$)/, id + ' is styled like the other section buttons');
			assert.equal(btn.parentElement.className, 'settingsSectionButtons');
		}
	});

	it('opens the tool overlay and closes the Settings Widget instead of stacking both', async () => {
		const h = await bootView(5);
		const requests = spyOnRequests(h);
		click(h, h.document.getElementById('settingsBtn'));
		click(h, h.document.getElementById('openReflogView'));

		assert.ok(!h.document.getElementById('settingsWidget').classList.contains('active'), 'the Settings Widget closed');
		assert.ok(h.document.getElementById('reflogWidget').classList.contains('active'), 'the Reflog overlay opened');
		assert.ok(requests.some((m) => m.command === 'reflog' && m.ref === 'HEAD'), 'a reflog request was sent');

		// The same handoff applies to the other two tools
		click(h, h.document.getElementById('reflogClose'));
		click(h, h.document.getElementById('settingsBtn'));
		click(h, h.document.getElementById('openWorktreeDialog'));
		assert.ok(!h.document.getElementById('settingsWidget').classList.contains('active'));
		assert.ok(h.document.getElementById('worktreeWidget').classList.contains('active'));
		click(h, h.document.getElementById('worktreeClose'));
	});

	it('leaves no toolbar buttons behind for the Settings Widget entries (Statistics excepted)', async () => {
		const h = await bootView(5);
		for (const id of ['reflogBtn', 'worktreeBtn']) {
			assert.equal(h.document.getElementById(id), null, id + ' was removed from the toolbar');
		}
	});

	it('renders the Statistics button in the toolbar, between the filter and terminal buttons', async () => {
		const h = await bootView(5);
		const btn = h.document.getElementById('statisticsBtn');
		assert.ok(btn !== null, 'statisticsBtn exists');
		assert.equal(btn.previousElementSibling && btn.previousElementSibling.id, 'filterBtn', 'it follows the filter button');
		assert.equal(btn.nextElementSibling && btn.nextElementSibling.id, 'terminalBtn', 'it precedes the terminal button');
		assert.ok(btn.querySelector('svg') !== null, 'it renders the statistics icon');
	});

	it('opens the Statistics overlay from the toolbar button', async () => {
		const h = await bootView(5);
		const requests = spyOnRequests(h);
		click(h, h.document.getElementById('statisticsBtn'));

		assert.ok(h.document.getElementById('statisticsWidget').classList.contains('active'), 'the Statistics overlay opened');
		assert.ok(requests.some((m) => m.command === 'repoStatistics'), 'a repoStatistics request was sent');

		click(h, h.document.getElementById('statisticsClose'));
		assert.ok(!h.document.getElementById('statisticsWidget').classList.contains('active'), 'the Statistics overlay closed');
	});
});

describe('closing a tool overlay clears its content', () => {
	it('clears rendered reflog entries, not just the active class', async () => {
		const h = await bootView(5);
		click(h, h.document.getElementById('settingsBtn'));
		click(h, h.document.getElementById('openReflogView'));

		h.dispatch(reflogResponse([0, 1, 2]));
		assert.equal(h.document.querySelectorAll('#reflogContent .reflogRow').length, 3, 'the entries rendered');

		click(h, h.document.getElementById('reflogClose'));
		assert.ok(!h.document.getElementById('reflogWidget').classList.contains('active'));
		assert.equal(h.document.getElementById('reflogContent').innerHTML, '', 'the content was cleared so the widget collapses off-screen');
	});

	it('clears the Worktrees and Statistics overlays as well', async () => {
		const h = await bootView(5);
		// Worktrees opens from the Settings Widget, Statistics from its toolbar button
		click(h, h.document.getElementById('settingsBtn'));
		click(h, h.document.getElementById('openWorktreeDialog'));
		const worktreeContent = h.document.getElementById('worktreeContent');
		assert.notEqual(worktreeContent.innerHTML, '', 'the loading state rendered');
		click(h, h.document.getElementById('worktreeClose'));
		assert.ok(!h.document.getElementById('worktreeWidget').classList.contains('active'));
		assert.equal(worktreeContent.innerHTML, '', 'the content was cleared so the widget collapses off-screen');

		click(h, h.document.getElementById('statisticsBtn'));
		const statisticsContent = h.document.getElementById('statisticsContent');
		assert.notEqual(statisticsContent.innerHTML, '', 'the loading state rendered');
		click(h, h.document.getElementById('statisticsClose'));
		assert.ok(!h.document.getElementById('statisticsWidget').classList.contains('active'));
		assert.equal(statisticsContent.innerHTML, '', 'the content was cleared so the widget collapses off-screen');
	});
});

describe('new repository tool actions', () => {
	it('selects only the clicked statistics author instead of leaving All Authors active', async () => {
		const h = await bootView(5);
		const requests = spyOnRequests(h);
		click(h, h.document.getElementById('settingsBtn'));
		const configRequest = requests.filter((message) => message.command === 'loadConfig').at(-1);
		assert.ok(configRequest !== undefined);
		h.dispatch({
			command: 'loadConfig', repo: configRequest.repo, refreshId: configRequest.refreshId, error: null,
			config: {
				branches: {}, authors: [{ name: 'Alice', email: 'alice@example.com' }, { name: 'Bob', email: 'bob@example.com' }],
				diffTool: null, guiDiffTool: null, pushDefault: null, remotes: [],
				user: { name: { local: null, global: null }, email: { local: null, global: null } }
			}
		});
		click(h, h.document.getElementById('settingsClose'));
		click(h, h.document.getElementById('statisticsBtn'));
		h.dispatch({
			command: 'repoStatistics',
			authors: [{ name: 'Alice', email: 'alice@example.com', commits: 3 }, { name: 'Bob', email: 'bob@example.com', commits: 2 }],
			activity: []
		});
		requests.length = 0;

		click(h, h.document.querySelector('.statisticsAuthorRow[data-author="Alice"]'));
		const reload = requests.find((message) => message.command === 'loadCommits');
		assert.ok(reload !== undefined, 'clicking an author reloads the graph');
		assert.deepEqual(Array.from(reload.authors), ['Alice']);
	});

	it('asks only once before clearing all stashes', async () => {
		const h = await bootView(1);
		h.state.history[0] = {
			...h.state.history[0],
			stash: { baseHash: h.state.history[0].hash, selector: 'stash@{0}', untrackedFilesHash: null }
		};
		h.dispatch({ command: 'refresh' });
		await h.pump();
		const requests = spyOnRequests(h);
		const description = h.document.querySelector('#commitTable tr.commit .description');
		description.dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
		const clearItem = [...h.document.querySelectorAll('.contextMenuItem')].find((item) => item.textContent.includes('Clear All Stashes'));
		assert.ok(clearItem !== undefined);
		click(h, clearItem);
		assert.equal(requests.some((message) => message.command === 'clearStashes'), false, 'the action waits for confirmation');

		click(h, h.document.getElementById('dialogAction'));
		assert.equal(requests.filter((message) => message.command === 'clearStashes').length, 1, 'one confirmation sends the action');
	});
});

describe('the Statistics heatmap tooltips', () => {
	/** Boot the view and render the overlay with one active cell (Mon 09:00, 4 commits). */
	async function bootWithHeatmap() {
		const h = await bootView(5);
		click(h, h.document.getElementById('statisticsBtn'));
		h.dispatch({
			command: 'repoStatistics',
			authors: [{ name: 'Alice', email: 'alice@example.com', commits: 4 }],
			activity: [{ weekday: 1, hour: 9, count: 4 }]
		});
		return h;
	}

	function heatmapCell(h, weekday, hour) {
		const row = h.document.querySelectorAll('#statisticsContent .statisticsHeatmapRow')[weekday];
		return row.querySelectorAll('.statisticsHeatmapCell')[hour];
	}

	it('gives every cell (empty ones included) the date and commit count as tooltip', async () => {
		const h = await bootWithHeatmap();

		const cells = h.document.querySelectorAll('#statisticsContent .statisticsHeatmapCell');
		assert.equal(cells.length, 7 * 24, 'the grid is weekday x hour');
		for (const cell of cells) {
			assert.match(cell.className, /(^| )gg-helpTooltip( |$)/, 'the tooltip hook is on the single class attribute');
			assert.notEqual(cell.getAttribute('data-tooltip'), '', 'every cell has tooltip text');
			assert.equal(cell.getAttribute('tabindex'), null, 'the 168 cells stay out of the tab order');
		}

		assert.match(heatmapCell(h, 1, 9).getAttribute('data-tooltip'), /Mon/);
		assert.match(heatmapCell(h, 1, 9).getAttribute('data-tooltip'), /\b4\b/);
		assert.match(heatmapCell(h, 0, 0).getAttribute('data-tooltip'), /\b0\b/, 'empty cells report zero commits');
	});

	it('pops the shared tooltip when the mouse enters a cell', async () => {
		const h = await bootWithHeatmap();
		const cell = heatmapCell(h, 1, 9);
		cell.dispatchEvent(new h.window.MouseEvent('mouseover', { bubbles: true }));

		const popup = h.document.getElementById('ggHelpTooltip');
		assert.ok(popup !== null, 'the tooltip popup rendered');
		assert.equal(popup.textContent, cell.getAttribute('data-tooltip'));

		cell.dispatchEvent(new h.window.MouseEvent('mouseout', { bubbles: true }));
		assert.equal(h.document.getElementById('ggHelpTooltip'), null, 'the tooltip popup closed');
	});
});

describe('the Worktrees overlay tooltips', () => {
	/** Boot the view and render the Worktrees overlay with a prunable, locked secondary worktree. */
	async function bootWithWorktrees() {
		const h = await bootView(5);
		click(h, h.document.getElementById('settingsBtn'));
		click(h, h.document.getElementById('openWorktreeDialog'));
		h.dispatch({
			command: 'worktreeList',
			worktrees: [
				{ path: '/repo', hash: 'c0000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', branch: 'main', detached: false, locked: false, prunable: false, isMain: true },
				{ path: '/repo-wt', hash: 'c0001aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', branch: 'feature', detached: false, locked: true, prunable: true, isMain: false }
			]
		});
		return h;
	}

	it('keeps the prunable badge and remove button tooltips on the single class attribute', async () => {
		const h = await bootWithWorktrees();

		// The badges and the remove button carry their own classes, which must ride inside the
		// tooltip attributes: a preceding class attribute would win over the tooltip's, and the
		// parser would drop the latter - silently disabling the tooltip (as it did for the
		// Statistics heatmap cells before they were fixed)
		for (const selector of ['.worktreeBadgePrunable', '.worktreeRemoveBtn']) {
			const elem = h.document.querySelector(selector);
			assert.ok(elem !== null, selector + ' rendered');
			assert.match(elem.className, /(^| )gg-helpTooltip( |$)/, selector + ' keeps the tooltip hook on the single class attribute');
			assert.notEqual(elem.getAttribute('data-tooltip'), '', selector + ' has tooltip text');
		}
	});

	// The popup itself is document-level delegation and is pinned generically by the Statistics
	// test above ("pops the shared tooltip when the mouse enters a cell"); here only the badge
	// wiring needs proving, which the test above does.
});

describe('the Worktrees overlay actions', () => {
	/** Boot the view and render the Worktrees overlay over a main, a plain, a locked and a detached worktree. */
	async function bootWithWorktrees(currentWindowPaths) {
		const h = await bootView(5);
		click(h, h.document.getElementById('settingsBtn'));
		click(h, h.document.getElementById('openWorktreeDialog'));
		const worktree = (path, i, extra) => Object.assign({ path, hash: 'c000' + i + 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', branch: 'feature', detached: false, locked: false, prunable: false, isMain: false }, extra);
		h.dispatch({
			command: 'worktreeList',
			worktrees: [
				worktree('/repo', 0, { branch: 'main', isMain: true }),
				worktree('/repo-wt', 1),
				worktree('/repo-locked', 2, { locked: true }),
				worktree('/repo-detached', 3, { branch: null, detached: true })
			],
			currentWindowPaths
		});
		return h;
	}

	const row = (h, path) => h.document.querySelector('.worktreeRow[data-path="' + path + '"]');
	const actionsOf = (h, path) => Array.from(row(h, path).querySelectorAll('.worktreeNodeActions > *')).map((btn) => btn.classList.item(1));

	it('lays every row out like a Submodule one: a folder icon, the path over a branch icon and commit chip, and one bar of SVG icon buttons', async () => {
		const h = await bootWithWorktrees(['/repo']);
		const rows = Array.from(h.document.querySelectorAll('#worktreeContent .worktreeRow'));
		assert.equal(rows.length, 4, 'the rows rendered');
		for (const r of rows) {
			assert.ok(r.querySelector('.worktreeFolderIcon svg') !== null, r.getAttribute('data-path') + ' has the folder icon');
			assert.equal(r.querySelector('.worktreeNodePath').textContent, r.getAttribute('data-path'), 'the path is the row title');
			assert.ok(r.querySelector('.worktreeNodeMeta .worktreeCommitHash') !== null, 'the commit chip');
			for (const btn of r.querySelectorAll('.worktreeNodeActions > *')) {
				assert.ok(btn.classList.contains('worktreeActionBtn'), btn.className + ' is an icon button');
				assert.ok(btn.querySelector('svg') !== null, btn.className + ' is an SVG icon, not an emoji');
			}
		}
		// The main worktree can be neither locked nor removed; a locked one offers Unlock instead of Lock
		assert.deepEqual(actionsOf(h, '/repo'), ['worktreeCopyBtn']);
		assert.deepEqual(actionsOf(h, '/repo-wt'), ['worktreeOpenBtn', 'worktreeCopyBtn', 'worktreeLockBtn', 'worktreeRemoveBtn']);
		assert.deepEqual(actionsOf(h, '/repo-locked'), ['worktreeOpenBtn', 'worktreeCopyBtn', 'worktreeUnlockBtn', 'worktreeRemoveBtn']);
		assert.deepEqual(actionsOf(h, '/repo-detached'), ['worktreeOpenBtn', 'worktreeCopyBtn', 'worktreeLockBtn', 'worktreeRemoveBtn']);
	});

	it('shows the branch with its icon, and a detached HEAD without one', async () => {
		const h = await bootWithWorktrees([]);
		assert.ok(row(h, '/repo-wt').querySelector('.worktreeBranchName svg') !== null, 'a branch carries the branch icon');
		assert.equal(row(h, '/repo-wt').querySelector('.worktreeBranchName').textContent, 'feature');
		const detached = row(h, '/repo-detached').querySelector('.worktreeNodeMeta');
		assert.equal(detached.querySelector('.worktreeBranchName'), null, 'a detached HEAD has no branch icon');
		assert.ok(detached.querySelector('i') !== null, 'a detached HEAD is labelled as such');
	});

	it('offers "open in new window" for every worktree except the one the window itself shows', async () => {
		const h = await bootWithWorktrees(['/repo-locked']);
		assert.deepEqual(actionsOf(h, '/repo'), ['worktreeOpenBtn', 'worktreeCopyBtn']);
		assert.deepEqual(actionsOf(h, '/repo-locked'), ['worktreeCopyBtn', 'worktreeUnlockBtn', 'worktreeRemoveBtn']);

		// A host that does not report the window's worktrees keeps the action everywhere
		const legacy = await bootWithWorktrees(undefined);
		assert.deepEqual(actionsOf(legacy, '/repo'), ['worktreeOpenBtn', 'worktreeCopyBtn']);
	});

	it('posts worktreeOpen for the worktree whose open button was clicked', async () => {
		const h = await bootWithWorktrees(['/repo']);
		const requests = spyOnRequests(h);
		click(h, row(h, '/repo-wt').querySelector('.worktreeOpenBtn'));
		assert.deepEqual(requests.map((m) => m.command), ['worktreeOpen']);
		assert.equal(requests[0].path, '/repo-wt');
	});
});
