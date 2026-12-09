/**
 * The Commit Details View's file list for a commit touching THOUSANDS of files. Two rendering
 * changes keep it bounded:
 *
 *  - Tree mode opens a large commit COLLAPSED (above FILE_TREE_EAGER_MAX files) and generates a
 *    folder's rows only when it is expanded; small commits keep the old all-expanded behavior.
 *  - List mode is windowed: only the rows near the viewport exist, pixel-height spacer <li>s
 *    preserve the scroll geometry, and the window follows scroll and filter changes.
 *
 * These tests boot the full webview (see webviewHarness.mjs) and assert the rendered DOM.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bootView } from './webviewHarness.mjs';

function clonedConfig(h) {
	return JSON.parse(JSON.stringify(h.window.initialState.config));
}

/** `dirs` top-level folders, each holding n/dirs uniquely named files (`file<dir>_<seq>.ts`). */
function mkFileChanges(n, dirs) {
	return Array.from({ length: n }, (_, i) => {
		const dir = i % dirs, seq = Math.floor(i / dirs);
		const p = 'dir' + dir + '/file' + dir + '_' + seq + '.ts';
		return { oldFilePath: p, newFilePath: p, type: 'M', additions: null, deletions: null };
	});
}

/** Open the Commit Details View of the first row, answering it with the given file changes. */
async function openCommitWithFiles(h, fileChanges, refresh) {
	const hash = h.state.history[0].hash;
	if (!refresh) {
		const row = h.rows()[0];
		row.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
		await h.pump(); // the harness answers the request with an empty file list; the real one follows
	}
	h.dispatch({
		command: 'commitDetails', repo: 'C:\\repo', error: null, avatar: null, codeReview: null, refresh: refresh === true,
		commitDetails: {
			hash: hash, parents: [], author: 'Author 0', authorEmail: 'a@example.com', authorDate: 0,
			committer: 'Author 0', committerEmail: 'a@example.com', committerDate: 0,
			signature: null, body: '',
			fileChanges: fileChanges
		}
	});
}

const fileRecords = (h) => Array.from(h.document.querySelectorAll('#cdvFiles .fileTreeFileRecord'));
const folderElems = (h) => Array.from(h.document.querySelectorAll('#cdvFiles .fileTreeFolder'));
const cdvNodeCount = (h) => h.document.getElementById('cdvFiles').getElementsByTagName('*').length;
const isRecordVisible = (record) => record.parentElement.style.display !== 'none';
const isFolderVisible = (folder) => folder.parentElement.style.display !== 'none';
const expandFolder = (h, folder) => {
	const isOpen = !folder.parentElement.classList.contains('closed');
	folder.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
	return !isOpen;
};

describe('the Commit Details View file list of a many-file commit', () => {

	it('opens COLLAPSED in tree mode with a bounded DOM (above the eager threshold)', async () => {
		const h = await bootView(20);
		await openCommitWithFiles(h, mkFileChanges(1000, 20));

		assert.ok(h.document.getElementById('cdv') !== null, 'the Commit Details View is open');
		assert.equal(folderElems(h).length, 20, 'only the top-level folders render');
		assert.equal(fileRecords(h).length, 0, 'no file rows are built while everything is collapsed');
		assert.ok(cdvNodeCount(h) < 250, 'the file list DOM stays tiny however many files the commit has, got ' + cdvNodeCount(h));
	});

	it('keeps small commits fully expanded in tree mode', async () => {
		const h = await bootView(20);
		await openCommitWithFiles(h, mkFileChanges(6, 3));

		assert.equal(folderElems(h).length, 3, 'the folders render');
		assert.equal(fileRecords(h).length, 6, 'every file row is built and visible');
	});

	it('builds a collapsed folder\'s rows when it is expanded, and only then', async () => {
		const h = await bootView(20);
		await openCommitWithFiles(h, mkFileChanges(1000, 20));

		const folders = folderElems(h);
		assert.ok(expandFolder(h, folders[2]), 'the folder was collapsed before the click');

		const ul = folders[2].parentElement.children[1];
		assert.equal(ul.children.length, 50, 'the expanded folder now contains exactly its own 50 rows');
		assert.equal(fileRecords(h).length, 50, 'no other folder built rows');
		assert.ok(!folders[2].parentElement.classList.contains('closed') && !ul.classList.contains('hidden'), 'the folder shows as expanded');
		assert.equal(fileRecords(h).filter(isRecordVisible).length, 50, 'the built rows are visible');
	});

	it('expanding all builds every row, collapsing all drops back to the top level', async () => {
		const h = await bootView(20);
		await openCommitWithFiles(h, mkFileChanges(1000, 20));

		h.document.getElementById('cdvExpand').click();
		assert.equal(fileRecords(h).length, 1000, 'expand all built every file row');
		assert.equal(folderElems(h).length, 20, 'the folders are all rendered');

		h.document.getElementById('cdvCollapse').click();
		assert.equal(fileRecords(h).length, 0, 'collapse all released the rows again');
		assert.equal(folderElems(h).length, 20, 'the top level remains');
		assert.ok(cdvNodeCount(h) < 250, 'the DOM is bounded again, got ' + cdvNodeCount(h));
	});

	it('tolerates line-count batches for rows that are not rendered, and shows settled counts when they are built', async () => {
		const h = await bootView(20);
		const files = mkFileChanges(1000, 20);
		await openCommitWithFiles(h, files);

		const counts = {};
		for (const f of files) counts[f.newFilePath] = { additions: 5, deletions: 2 };
		h.dispatch({ command: 'commitFileCounts', commitHash: h.state.history[0].hash, compareWithHash: null, counts: counts });
		await h.pump();

		const folders = folderElems(h);
		expandFolder(h, folders[2]);
		const chips = fileRecords(h).map((r) => r.querySelector('.fileTreeFileAddDel'));
		assert.ok(chips.every((c) => c !== null), 'every built row carries its settled counts chip');
		assert.ok(chips.every((c) => !c.classList.contains('countsPending')), 'none is still the pending placeholder');
		assert.match(chips[0].textContent, /\+5/, 'the chip shows the count from the batch');
	});

	it('the filter works from the model: matched folders stay visible while collapsed, and an expansion under an active query applies it to the built rows', async () => {
		const h = await bootView(20);
		const files = mkFileChanges(1000, 20);
		await openCommitWithFiles(h, files);

		const config = clonedConfig(h);
		config.commitDetailsView.fileListPathFilter = true;
		h.dispatch({ command: 'configChanged', config: config });
		await h.pump();
		await openCommitWithFiles(h, files, true); // a settings change re-renders on the next data arrival

		const filter = h.document.getElementById('cdvFilesFilter');
		assert.ok(filter !== null, 'the filter bar is rendered');

		// 'file3_4' matches file3_4 and file3_40 .. file3_49 — eleven files, all under dir3
		filter.value = 'file3_4';
		filter.dispatchEvent(new h.window.Event('input', { bubbles: true }));
		await h.pump();

		assert.equal(h.document.getElementById('cdvFilesFilterCount').textContent, '11/1000', 'the match count covers the whole model, not just rendered rows');
		// Folder rows sort lexicographically (dir0, dir1, dir10, ...), so match them by name
		const folderNamed = (name) => folderElems(h).find((f) => f.querySelector('.gitFolderName').textContent === name);
		const dir3 = folderNamed('dir3'), dir4 = folderNamed('dir4');
		assert.ok(dir3 !== undefined && dir4 !== undefined, 'the top-level folders rendered');
		assert.ok(isFolderVisible(dir3), 'the folder holding every match stays visible');
		assert.ok(!isFolderVisible(dir4), 'folders without matches are hidden (their rows are not even built)');
		assert.equal(fileRecords(h).length, 0, 'the collapsed tree still has no file rows');

		assert.ok(expandFolder(h, dir3), 'dir3 was collapsed');
		const records = fileRecords(h);
		assert.equal(records.length, 50, 'the expansion built all of dir3\'s rows');
		assert.equal(records.filter(isRecordVisible).length, 11, 'the query hides the non-matching built rows');
	});

	it('list mode is windowed: bounded rows plus spacers, following the scroll position', async () => {
		const h = await bootView(20);
		const files = mkFileChanges(1000, 20);
		await openCommitWithFiles(h, files);

		const config = clonedConfig(h);
		config.commitDetailsView.fileViewType = 2; // File List
		h.dispatch({ command: 'configChanged', config: config });
		await h.pump();
		await openCommitWithFiles(h, files, true);

		const records = fileRecords(h);
		assert.ok(records.length > 0 && records.length < 200, 'only a window of rows exists, got ' + records.length);
		const spacers = h.document.querySelectorAll('#cdvFiles .fileListSpacer');
		assert.equal(spacers.length, 1, 'at the top of the list only the bottom spacer stands in for the rows below');

		// Scrolling moves the window: the top spacer grows by the rows scrolled past (the tests
		// have no layout engine, so the assumed 20px row pitch applies)
		const scroller = h.document.getElementById('cdvFiles');
		scroller.scrollTop = 2000; // row 100 — the buffer reaches back to row 70
		scroller.dispatchEvent(new h.window.Event('scroll', { bubbles: false }));
		await new Promise((resolve) => setTimeout(resolve, 60)); // the update is rAF-coalesced

		const scrolledRecords = fileRecords(h);
		assert.equal(scrolledRecords.length, records.length, 'the window size stays constant');
		assert.notEqual(scrolledRecords[0], records[0], 'different rows are rendered after scrolling');
		assert.equal(h.document.querySelectorAll('#cdvFiles .fileListSpacer').length, 2, 'scrolled into the middle, spacers stand in on both sides');
		const topSpacer = h.document.querySelector('#cdvFiles .fileListSpacer');
		assert.equal(topSpacer.style.height, (70 * 20) + 'px', 'the top spacer now stands in for the 70 rows above the window');
	});

	it('switching between tree and list keeps each mode\'s rendering sane', async () => {
		const h = await bootView(20);
		const files = mkFileChanges(1000, 20);
		await openCommitWithFiles(h, files); // tree mode, collapsed

		// to list: a bounded window, no folders
		h.document.getElementById('cdvFileViewTypeList').click();
		await h.pump();
		assert.ok(fileRecords(h).length > 0 && fileRecords(h).length < 200, 'list mode renders its window');
		assert.equal(folderElems(h).length, 0, 'list mode has no folder rows');

		// back to tree: collapsed again (the model was untouched), and scrolling the tree pane
		// must not drop list rows into it
		h.document.getElementById('cdvFileViewTypeTree').click();
		await h.pump();
		assert.equal(folderElems(h).length, 20, 'tree mode restored its collapsed top level');
		assert.equal(fileRecords(h).length, 0, 'tree mode shows no file rows while collapsed');

		const scroller = h.document.getElementById('cdvFiles');
		scroller.scrollTop = 2000;
		scroller.dispatchEvent(new h.window.Event('scroll', { bubbles: false }));
		await new Promise((resolve) => setTimeout(resolve, 60));
		assert.equal(folderElems(h).length, 20, 'a scroll in tree mode leaves the tree intact');
		assert.equal(fileRecords(h).length, 0, 'a scroll in tree mode does not inject list rows');
	});
});
