import assert from 'node:assert/strict';
import { it } from 'node:test';
import { bootView } from './webviewHarness.mjs';

/* The file tree of a commit above FILE_TREE_EAGER_MAX (200) renders collapsed and builds each
 * folder's rows on first expansion. Those rows are created after the view was rendered, so their
 * handlers must not depend on being attached at render time: these tests click rows that did not
 * exist when the view was generated. */

const click = (h, el) => el.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
const folderElems = (h) => Array.from(h.document.querySelectorAll('#cdvFiles .fileTreeFolder'));
const folderByPath = (h, p) => folderElems(h).find((el) => el.dataset.folderpath === encodeURIComponent(p));
const folderState = (span) => {
	const li = span.parentElement;
	return { closed: li.classList.contains('closed'), rows: li.children[1].children.length };
};

function fileChanges(paths) {
	return paths.map((p) => ({ oldFilePath: p, newFilePath: p, type: 'M', additions: null, deletions: null }));
}

/* 4 top folders x 5 sub folders x 20 files = 400 files */
function bigCommit() {
	const paths = [];
	for (let d = 0; d < 4; d++) for (let s = 0; s < 5; s++) for (let i = 0; i < 20; i++) paths.push(`d${d}/s${s}/f${i}.ts`);
	return fileChanges(paths);
}

async function openCommit(h, changes) {
	click(h, h.rows()[0]);
	await h.pump();
	h.dispatch({
		command: 'commitDetails', repo: 'C:\\repo', error: null, avatar: null, codeReview: null, refresh: false,
		commitDetails: {
			hash: h.state.history[0].hash, parents: [], author: 'A', authorEmail: 'a@e.com', authorDate: 0,
			committer: 'A', committerEmail: 'a@e.com', committerDate: 0, signature: null, body: '', fileChanges: changes
		}
	});
	await h.pump();
}

it('a subfolder built on demand opens, and toggles once per click', async () => {
	const h = await bootView(20);
	await openCommit(h, bigCommit());

	click(h, folderByPath(h, 'd0'));
	const sub = folderByPath(h, 'd0/s0');
	assert.equal(folderState(sub).rows, 0, 'its rows are not built yet');

	click(h, sub);
	assert.equal(folderState(sub).closed, false, 'the subfolder is open');
	assert.equal(folderState(sub).rows, 20, 'its file rows were built');

	click(h, sub);
	assert.equal(folderState(sub).closed, true, 'a second click closes it again (exactly one handler ran)');
	assert.equal(folderState(sub).rows, 20, 'closing keeps the built rows');
});

it('a subfolder is openable after Expand All followed by Collapse All', async () => {
	const h = await bootView(20);
	await openCommit(h, bigCommit());

	click(h, h.document.getElementById('cdvExpand'));
	click(h, h.document.getElementById('cdvCollapse'));

	click(h, folderByPath(h, 'd0'));
	const sub = folderByPath(h, 'd0/s0');
	click(h, sub);
	assert.equal(folderState(sub).closed, false, 'the subfolder is open');
	assert.equal(folderState(sub).rows, 20, 'its file rows were built');
});

it('a file row built on demand opens its diff', async () => {
	const h = await bootView(20);
	const changes = [];
	for (let i = 0; i < 250; i++) changes.push({ oldFilePath: `big/f${i}.ts`, newFilePath: `big/f${i}.ts`, type: 'M', additions: null, deletions: null });
	await openCommit(h, changes);

	const posted = [];
	h.window.VSCODE_API.postMessage = (m) => posted.push(m);

	click(h, folderByPath(h, 'big'));
	const record = h.document.querySelector('#cdvFiles .fileTreeFileRecord');
	assert.ok(record !== null, 'a file row was built on demand');
	click(h, record.querySelector('.fileTreeFile'));
	await h.pump();
	// The debounced visible-line-count request may add a commitFileCounts message; only the diff matters.
	assert.ok(posted.some((m) => m.command === 'viewDiff'), 'the row opened its diff');
});

it('a file row built on demand has a context menu', async () => {
	const h = await bootView(20);
	const changes = [];
	for (let i = 0; i < 250; i++) changes.push({ oldFilePath: `big/f${i}.ts`, newFilePath: `big/f${i}.ts`, type: 'M', additions: null, deletions: null });
	await openCommit(h, changes);
	click(h, folderByPath(h, 'big'));

	const record = h.document.querySelector('#cdvFiles .fileTreeFileRecord');
	assert.ok(record !== null, 'a file row was built on demand');

	const ev = new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
	record.querySelector('.fileTreeFile').dispatchEvent(ev);
	await h.pump();

	assert.equal(ev.defaultPrevented, true, 'the row handles the event');
	const menu = h.document.querySelector('.contextMenu');
	assert.ok(menu !== null && menu.parentElement !== null, 'the context menu was created');
	assert.ok(menu.querySelectorAll('.contextMenuItem').length > 0, 'it has its actions');
});
