/**
 * Expanding or collapsing every folder of the Commit Details View is a bulk walk
 * (`openFolders`, web/commitDetailsView.ts). The original implementation iterated a LIVE
 * HTMLCollection while replacing folder icons inside the loop, so every index read re-scanned
 * the whole tree - quadratic, freezing the view for seconds to minutes on a commit with many
 * folders. The walk is now model-driven: the flags are set on the tree data and the view is
 * regenerated from it (the same lazy-rendering model that keeps a many-file commit cheap to
 * open - see webviewLargeFileTree.test.mjs).
 *
 * These tests pin down the behaviour that must survive any rewrite of that walk:
 *   - Expand All / Collapse All flip every folder's state, and nothing else;
 *   - each folder ends up with exactly one icon (a second icon nested inside the <svg> is the
 *     classic symptom of writing one level too deep);
 *   - repeating the action is idempotent;
 *   - collapsing releases the rows below the top level again, and the list view renders a
 *     bounded window in which no file appears twice.
 *
 * Adapted from the original bulk-walk regression tests (PR #20), whose collapse and list-view
 * invariants described the old eager rendering: under the current model a collapsed tree only
 * renders its top level, and the list renders the viewport window, both by design.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bootView, REPO } from './webviewHarness.mjs';

/**
 * Folder-heavy commit details: 12 packages x 3 modules x 7 units, plus two root files. The extra
 * level keeps every folder from having a single child, so `fileTreeCompactFolders` cannot collapse
 * the tree into a handful of rows. 182 files sit below the eager threshold, so the tree still
 * opens fully expanded (see FILE_TREE_EAGER_MAX in web/commitDetailsView.ts).
 */
function folderHeavyFileChanges() {
	const files = [];
	for (let i = 0; i < 180; i++) {
		const path = `pkg${i % 12}/mod${i % 3}/unit${i % 7}/file${i}.ts`;
		files.push({ oldFilePath: path, newFilePath: path, type: 'M', additions: null, deletions: null });
	}
	for (const path of ['README.md', 'package.json']) {
		files.push({ oldFilePath: path, newFilePath: path, type: 'M', additions: null, deletions: null });
	}
	return files;
}

/** Open the Commit Details View of the first row, answering it with the given file changes. */
async function openCommitWithFiles(h, fileChanges) {
	h.rows()[0].dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
	await h.pump();
	h.dispatch({
		command: 'commitDetails', repo: REPO, error: null, avatar: null, codeReview: null, refresh: false,
		commitDetails: {
			hash: h.state.history[0].hash, parents: [], author: 'Author 0', authorEmail: 'a@example.com', authorDate: 0,
			committer: 'Author 0', committerEmail: 'a@example.com', committerDate: 0, signature: null, body: '',
			fileChanges: fileChanges
		}
	});
}

const folderSpans = (h) => Array.from(h.document.querySelectorAll('#cdvFiles .fileTreeFolder'));
const fileRecords = (h) => h.document.querySelectorAll('#cdvFiles .fileTreeFileRecord');

function clickControl(h, id) {
	const button = h.document.getElementById(id);
	assert.ok(button !== null, `#${id} is rendered`);
	button.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
}

/** Every folder row must be well-formed and its icon must carry the expected icon. */
function assertFolderState(h, open, label) {
	const spans = folderSpans(h);
	assert.ok(spans.length > 0, `${label}: folders are rendered`);
	for (const span of spans) {
		const li = span.parentElement;
		const icon = span.children[0];
		assert.equal(li.tagName, 'LI', `${label}: the folder row sits in its <li>`);
		assert.equal(icon.className, 'fileTreeFolderIcon', `${label}: children[0] is the icon span`);
		assert.equal(icon.children.length, 1, `${label}: each folder has exactly ONE icon`);
		assert.equal(icon.firstElementChild.tagName.toLowerCase(), 'svg', `${label}: the icon is an <svg>`);
		assert.equal(icon.firstElementChild.classList.contains(open ? 'openFolderIcon' : 'closedFolderIcon'), true, `${label}: ${open ? 'open' : 'closed'} icon`);
		assert.equal(li.classList.contains('closed'), !open, `${label}: row state`);
		assert.equal(li.children[1].classList.contains('hidden'), !open, `${label}: contents visibility`);
	}
}

describe('the Commit Details View file tree, when every folder is expanded at once', () => {
	it('opens every folder, keeping one icon per folder and every file', async () => {
		const h = await bootView(5);
		const files = folderHeavyFileChanges();
		await openCommitWithFiles(h, files);

		const folders = folderSpans(h).length;
		const records = fileRecords(h).length;
		assert.ok(folders > 20, `a folder-heavy commit renders many folders (got ${folders})`);
		assert.equal(records, files.length, 'every changed file is rendered');

		clickControl(h, 'cdvExpand');
		assertFolderState(h, true, 'expanded');
		assert.equal(folderSpans(h).length, folders, 'expanding adds no folder rows');
		assert.equal(fileRecords(h).length, records, 'expanding adds no file rows');

		// Collapse All regenerates from the model: everything below the top level (12 merged
		// package/module rows) is released - that is the lazy-rendering memory win, not a bug.
		clickControl(h, 'cdvCollapse');
		assertFolderState(h, false, 'collapsed');
		assert.equal(folderSpans(h).length, 12, 'collapsing leaves exactly the top level');
		assert.equal(fileRecords(h).length, 2, 'collapsing releases every file below the top level (the two root files stay - the root is always open)');
	});

	it('is idempotent - repeating Expand All or Collapse All changes nothing', async () => {
		const h = await bootView(5);
		await openCommitWithFiles(h, folderHeavyFileChanges());
		const folders = folderSpans(h).length;
		const records = fileRecords(h).length;

		clickControl(h, 'cdvExpand');
		clickControl(h, 'cdvExpand');
		assertFolderState(h, true, 'expanded twice');
		assert.equal(folderSpans(h).length, folders, 'a second Expand All adds no folder rows');
		assert.equal(fileRecords(h).length, records, 'a second Expand All adds no file rows');

		clickControl(h, 'cdvCollapse');
		clickControl(h, 'cdvCollapse');
		assertFolderState(h, false, 'collapsed twice');
		assert.equal(folderSpans(h).length, 12, 'a second Collapse All leaves the same top level');
		assert.equal(fileRecords(h).length, 2, 'a second Collapse All keeps the state (root files stay, the rest released)');
	});

	it('leaves the folder state tracker in sync with the DOM', async () => {
		const h = await bootView(5);
		await openCommitWithFiles(h, folderHeavyFileChanges());

		clickControl(h, 'cdvExpand');
		clickControl(h, 'cdvCollapse');

		// A single folder toggle must still work after the bulk walk: the tracker was updated by
		// the collapse, so clicking the folder again has to open it - building its rows lazily.
		const span = folderSpans(h)[0];
		span.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
		assert.equal(span.parentElement.classList.contains('closed'), false, 'the folder opens on click');
		assert.equal(span.children[0].children.length, 1, 'the toggled folder still has exactly one icon');
		assert.ok(fileRecords(h).length > 0, 'the opened folder builds its rows');
	});
});

describe('the Commit Details View file list', () => {
	it('renders a window of files without duplicates', async () => {
		const h = await bootView(5);
		const files = folderHeavyFileChanges();
		await openCommitWithFiles(h, files);

		clickControl(h, 'cdvFileViewTypeList');
		assert.equal(folderSpans(h).length, 0, 'the list view renders no folder rows');

		// The list is windowed: only the rows near the viewport exist, and no file appears twice.
		const names = Array.from(h.document.querySelectorAll('#cdvFiles .gitFileName')).map((elem) => elem.textContent);
		assert.ok(names.length > 0 && names.length < files.length, `a window of rows renders, not every file (got ${names.length} of ${files.length})`);
		assert.equal(new Set(names).size, names.length, 'no file is rendered twice');
		assert.ok(h.document.querySelectorAll('#cdvFiles .fileListSpacer').length >= 1, 'spacers stand in for the rows outside the window');
	});
});
