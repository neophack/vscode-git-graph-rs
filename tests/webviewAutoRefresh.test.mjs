/**
 * The `repository.autoRefresh` opt-out (fork-only setting): with it enabled (the default, the
 * upstream watching behaviour) the extension watches the repository and the workspace folders
 * with VS Code file system watchers and refreshes the view automatically; with it disabled no
 * watcher is created and the view only refreshes on a manual Refresh. These tests pin the
 * Settings Widget row of the switch (the host-side gating is pinned by repoManagerAutoRefresh
 * and repoFileWatcher tests).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bootView } from './webviewHarness.mjs';

describe('the repository.autoRefresh switch in the Settings Widget', () => {
	it('exposes the switch in the Global Settings column, saving to the User Settings', async () => {
		const h = await bootView(30);
		h.document.getElementById('settingsBtn').click();

		const toggle = h.document.getElementById('settingsAutoRefreshCheckbox');
		assert.ok(toggle !== null, 'the switch is rendered in the settings widget');
		assert.ok(toggle.closest('#settingsGlobalColumn') !== null, 'the switch lives in the Global Settings column');
		assert.equal(toggle.checked, true, 'the switch defaults to on (the upstream watching behaviour)');
		assert.match(toggle.closest('#settingsAutoRefresh').textContent, /Automatically refresh on repository changes/, 'the switch is labelled');

		// Toggling it sends a setGlobalSetting request, which the extension host writes to the
		// VS Code User Settings (WRITABLE_GLOBAL_SETTINGS whitelists 'repository.autoRefresh')
		const requests = [];
		const originalPostMessage = h.window.VSCODE_API.postMessage;
		h.window.VSCODE_API.postMessage = (message) => { requests.push(message); originalPostMessage(message); };
		toggle.checked = false;
		toggle.dispatchEvent(new h.window.Event('change', { bubbles: true }));

		const save = requests.find((message) => message.command === 'setGlobalSetting');
		assert.ok(save !== undefined, 'toggling the switch sends a setGlobalSetting request');
		assert.equal(save.setting, 'repository.autoRefresh');
		assert.equal(save.value, false);
	});
});
