/**
 * The first-use prompt for `git-graph-rs.repository.autoRefresh` (issue #25): background watching
 * should be an explicit choice. The prompt runs once per installation — when a Git Graph View is
 * first opened and the setting has never been written. Both buttons write the setting (Global
 * target); dismissing the notification keeps the default (enabled) but marks the prompt shown, so
 * it never reappears. A user who already wrote the setting (or has it in workspace settings) is
 * never asked.
 */

import assert from 'node:assert/strict';
import { Module } from 'node:module';
import { describe, it, beforeEach } from 'node:test';

let inspectResult;        // what vscode's inspect('repository.autoRefresh') returns
let notificationCount;    // how many notifications were shown
let notificationItems;    // the items the last notification offered
let notificationAnswer;   // 'first' | 'second' | 'dismiss' (undefined choice)
const updates = [];       // the settings writes the module performed

const vscodeStub = {
	ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
	env: { language: 'en' },
	ViewColumn: { Active: 1, Beside: 2, One: 1, Two: 2, Three: 3, Four: 4, Five: 5, Six: 6, Seven: 7, Eight: 8, Nine: 9 },
	window: {
		createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
		showInformationMessage: (_message, ...items) => {
			notificationCount++;
			notificationItems = items;
			return Promise.resolve(notificationAnswer === 'first' ? items[0] : notificationAnswer === 'second' ? items[1] : undefined);
		}
	},
	workspace: {
		getConfiguration: () => ({
			get: (_section, defaultValue) => defaultValue,
			has: () => false,
			inspect: (section) => (section === 'repository.autoRefresh' ? inspectResult : undefined),
			update: (section, value, target) => {
				updates.push({ section, value, target });
				return Promise.resolve();
			}
		})
	}
};
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
	if (request === 'vscode') return vscodeStub;
	return originalLoad.apply(this, arguments);
};

const { promptAutoRefreshOnFirstUse } = await import('../out/autoRefreshPrompt.js');
const { t } = await import('../out/i18n.js');

/** A fresh ExtensionState stand-in: the prompt is once per installation, so each scenario starts unmarked. */
function makeExtensionState() {
	const state = { shown: false };
	return {
		get shown() { return state.shown; },
		set shown(value) { state.shown = value; },
		getAutoRefreshPromptShown() { return state.shown; },
		setAutoRefreshPromptShown() { state.shown = true; }
	};
}

const extensionState = makeExtensionState();
const logger = { log() {}, logError() {} };

/** Let the prompt's async tail (notification resolution, setting write) settle. */
async function settle() {
	await new Promise((resolve) => setTimeout(resolve, 10));
}

describe('the repository.autoRefresh first-use prompt', () => {
	beforeEach(() => {
		inspectResult = undefined;
		notificationCount = 0;
		notificationItems = null;
		notificationAnswer = undefined;
		updates.length = 0;
		extensionState.shown = false;
	});

	it('asks once, and both buttons write the setting to the user settings', async () => {
		for (const answer of ['first', 'second']) {
			notificationAnswer = answer;
			notificationCount = 0;
			updates.length = 0;
			const state = makeExtensionState();
			promptAutoRefreshOnFirstUse(state, logger);
			await settle();

			assert.equal(notificationCount, 1, 'the prompt was shown');
			assert.deepEqual(notificationItems, [t('autoRefreshPromptEnable'), t('autoRefreshPromptDisable')], 'it offers enable and manual-refresh-only');
			assert.equal(updates.length, 1, 'the choice was written');
			assert.equal(updates[0].section, 'repository.autoRefresh');
			assert.equal(updates[0].value, answer === 'first', answer === 'first' ? 'enable writes true' : 'manual-refresh-only writes false');
			assert.equal(updates[0].target, vscodeStub.ConfigurationTarget.Global, 'the choice is written to the user settings');
			assert.equal(state.shown, true, 'the prompt is marked shown');
		}
	});

	it('never asks again after being dismissed once (the enabled default stays in effect)', async () => {
		notificationAnswer = 'dismiss';
		promptAutoRefreshOnFirstUse(extensionState, logger);
		await settle();

		assert.equal(notificationCount, 1, 'the prompt was shown');
		assert.deepEqual(updates, [], 'no setting was written');
		assert.equal(extensionState.shown, true, 'the prompt is marked shown');

		promptAutoRefreshOnFirstUse(extensionState, logger);
		await settle();
		assert.equal(notificationCount, 1, 'it does not ask again');
	});

	it('does not ask when the setting was already written (globally or per workspace)', async () => {
		for (const written of [{ globalValue: false }, { workspaceValue: true }, { workspaceFolderValue: true }]) {
			inspectResult = written;
			promptAutoRefreshOnFirstUse(extensionState, logger);
			await settle();

			assert.equal(notificationCount, 0, 'no prompt for ' + JSON.stringify(written));
			assert.deepEqual(updates, [], 'and nothing was written');
			assert.equal(extensionState.shown, true, 'the prompt is marked shown');
		}
	});
});
