/**
 * The path filter of the Commit Details View's file list (the input above the list that hides
 * every file whose path does not match the typed query) is OPT-IN: the
 `commitDetailsView.fileListPathFilter` Extension Setting is off by default, so the filter bar
 * is not rendered until it is switched on - in the VS Code settings or in the Settings Widget's
 * Global Settings column (which writes the same setting, whitelisted in
 * WRITABLE_GLOBAL_SETTINGS).
 *
 * These tests boot the full webview (see webviewHarness.mjs), open a commit whose details carry
 * a couple of files, and assert on the rendered files area.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bootView } from './webviewHarness.mjs';

function clonedConfig(h) {
	return JSON.parse(JSON.stringify(h.window.initialState.config));
}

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

/** Open the Commit Details View of the first row, answering it with two changed files. */
async function openCommitWithFiles(h) {
	const row = h.rows()[0];
	const hash = h.state.history[0].hash;
	row.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
	await h.pump(); // the harness answers the request with an empty file list; the real one follows
	h.dispatch({
		command: 'commitDetails', repo: 'C:\\repo', error: null, avatar: null, codeReview: null, refresh: false,
		commitDetails: {
			hash: hash, parents: [], author: 'Author 0', authorEmail: 'a@example.com', authorDate: 0,
			committer: 'Author 0', committerEmail: 'a@example.com', committerDate: 0,
			signature: null, body: '',
			fileChanges: [
				{ oldFilePath: 'src/main.ts', newFilePath: 'src/main.ts', type: 'M', additions: null, deletions: null },
				{ oldFilePath: 'docs/readme.md', newFilePath: 'docs/readme.md', type: 'M', additions: null, deletions: null }
			]
		}
	});
}

const fileRecords = (h) => Array.from(h.document.querySelectorAll('#cdvFiles .fileTreeFileRecord'));
// The filter hides a file by hiding the <li> the record span sits in; the file's name is its
// rendered leaf (the tree view shows 'main.ts' for 'src/main.ts')
const isRecordVisible = (record) => record.parentElement.style.display !== 'none';
const recordName = (record) => record.querySelector('.gitFileName').textContent;

describe('the Commit Details View file list path filter', () => {
	it('is absent by default - the file list shows every file unfiltered', async () => {
		const h = await bootView(20);
		await openCommitWithFiles(h);

		assert.ok(h.document.getElementById('cdv') !== null, 'the Commit Details View is open');
		assert.equal(h.document.getElementById('cdvFilesFilterBar'), null, 'no filter bar is rendered');
		assert.equal(h.document.getElementById('cdvFilesFilter'), null, 'no filter input is rendered');
		assert.equal(fileRecords(h).length, 2, 'both files are listed');
	});

	it('appears once the setting is enabled, filters by path, and disappears when it is disabled again', async () => {
		const h = await bootView(20);
		await openCommitWithFiles(h);

		const config = clonedConfig(h);
		config.commitDetailsView.fileListPathFilter = true;
		h.dispatch({ command: 'configChanged', config: config });
		await h.pump();
		// A settings change re-renders the open view when its data next arrives (as the host's
		// refresh does); re-deliver the details to run that render
		const hash = h.state.history[0].hash;
		h.dispatch({
			command: 'commitDetails', repo: 'C:\\repo', error: null, avatar: null, codeReview: null, refresh: true,
			commitDetails: {
				hash: hash, parents: [], author: 'Author 0', authorEmail: 'a@example.com', authorDate: 0,
				committer: 'Author 0', committerEmail: 'a@example.com', committerDate: 0,
				signature: null, body: '',
				fileChanges: [
					{ oldFilePath: 'src/main.ts', newFilePath: 'src/main.ts', type: 'M', additions: null, deletions: null },
					{ oldFilePath: 'docs/readme.md', newFilePath: 'docs/readme.md', type: 'M', additions: null, deletions: null }
				]
			}
		});

		const filter = h.document.getElementById('cdvFilesFilter');
		assert.ok(filter !== null, 'the filter input is rendered');
		assert.equal(fileRecords(h).length, 2, 'both files are listed');

		// Typing a query hides the files whose path does not match and reports the remainder
		filter.value = 'src';
		filter.dispatchEvent(new h.window.Event('input', { bubbles: true }));
		const visible = fileRecords(h).filter(isRecordVisible);
		assert.deepEqual(visible.map(recordName), ['main.ts'], 'only the matching file stays visible');
		assert.equal(h.document.getElementById('cdvFilesFilterCount').textContent, '1/2', 'the match count is reported');

		// Clearing the query restores the full list
		filter.value = '';
		filter.dispatchEvent(new h.window.Event('input', { bubbles: true }));
		assert.ok(fileRecords(h).every(isRecordVisible), 'every file is visible again');
		assert.equal(h.document.getElementById('cdvFilesFilterCount').textContent, '', 'no count while the query is empty');

		// Disabling the setting removes the bar again (and its filtering with it)
		const offConfig = clonedConfig(h);
		offConfig.commitDetailsView.fileListPathFilter = false;
		h.dispatch({ command: 'configChanged', config: offConfig });
		await h.pump();
		h.dispatch({
			command: 'commitDetails', repo: 'C:\\repo', error: null, avatar: null, codeReview: null, refresh: true,
			commitDetails: {
				hash: hash, parents: [], author: 'Author 0', authorEmail: 'a@example.com', authorDate: 0,
				committer: 'Author 0', committerEmail: 'a@example.com', committerDate: 0,
				signature: null, body: '',
				fileChanges: [
					{ oldFilePath: 'src/main.ts', newFilePath: 'src/main.ts', type: 'M', additions: null, deletions: null },
					{ oldFilePath: 'docs/readme.md', newFilePath: 'docs/readme.md', type: 'M', additions: null, deletions: null }
				]
			}
		});

		assert.equal(h.document.getElementById('cdvFilesFilter'), null, 'the filter bar is gone');
		assert.equal(fileRecords(h).length, 2, 'both files are listed again');
	});

	it('is exposed in the Settings Widget\'s Global Settings column, saving to the User Settings', async () => {
		const h = await bootView(20);
		h.document.getElementById('settingsBtn').click();

		const toggle = h.document.getElementById('settingsCdvFileListPathFilterCheckbox');
		assert.ok(toggle !== null, 'the switch is rendered in the settings widget');
		assert.ok(toggle.closest('#settingsGlobalColumn') !== null, 'the switch lives in the Global Settings column');
		assert.equal(toggle.checked, false, 'the switch defaults to off');
		assert.match(toggle.closest('#settingsCdvFileListPathFilter').textContent, /Filter files by path in the Commit Details View/, 'the switch is labelled');

		// Toggling it sends a setGlobalSetting request, which the extension host writes to the
		// VS Code User Settings (WRITABLE_GLOBAL_SETTINGS whitelists the setting)
		const requests = spyOnRequests(h);
		toggle.checked = true;
		toggle.dispatchEvent(new h.window.Event('change', { bubbles: true }));

		const save = requests.find((message) => message.command === 'setGlobalSetting');
		assert.ok(save !== undefined, 'toggling the switch sends a setGlobalSetting request');
		assert.equal(save.setting, 'commitDetailsView.fileListPathFilter');
		assert.equal(save.value, true);
	});
});
