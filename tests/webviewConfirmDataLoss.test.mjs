/**
 * The `confirmDataLoss` setting (issue #28) and deduplication of webview/host data-loss warnings:
 *  - Exposes a live checkbox in the Settings Widget's Global Settings column.
 *  - When disabled (`confirmDataLoss: false`), destructive actions skip the extra mascot warning
 *    dialog (`showDataLossWarning`), while `Clear All Stashes...` falls back to a single standard
 *    confirmation so it never wipes all stashes on a single click.
 *  - When enabled (`confirmDataLoss: true`), confirming the webview mascot warning for
 *    `pushBranch`, `resetToCommit` and `fetchIntoLocalBranch` sets `confirmed: true` on the
 *    request so the host does not raise a second identical mascot warning.
 *  - Confirming a host-originated `lossWarning` restores the action-running overlay while the
 *    retried request runs.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bootView } from './webviewHarness.mjs';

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

describe('the confirmDataLoss setting and data-loss warning flow', () => {
	it('exposes the switch in the Settings Widget Global Settings column and saves to User Settings', async () => {
		const h = await bootView(10);
		click(h, h.document.getElementById('settingsBtn'));

		const toggle = h.document.getElementById('settingsConfirmDataLossCheckbox');
		assert.ok(toggle !== null, 'the switch is rendered in the settings widget');
		assert.ok(toggle.closest('#settingsGlobalColumn') !== null, 'the switch lives in the Global Settings column');
		assert.equal(toggle.checked, true, 'the switch defaults to on');

		const requests = spyOnRequests(h);
		toggle.checked = false;
		toggle.dispatchEvent(new h.window.Event('change', { bubbles: true }));

		const save = requests.find((message) => message.command === 'setGlobalSetting');
		assert.ok(save !== undefined, 'toggling the switch sends a setGlobalSetting request');
		assert.equal(save.setting, 'confirmDataLoss');
		assert.equal(save.value, false);
	});

	it('sets confirmed: true after webview mascot confirmation on hard reset so host never warns twice', async () => {
		const h = await bootView(5);
		const requests = spyOnRequests(h);
		const commitRow = h.document.querySelectorAll('#commitTable tr.commit')[1];
		commitRow.querySelector('.description').dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
		const resetItem = [...h.document.querySelectorAll('.contextMenuItem')].find((el) => el.textContent.includes('Reset current branch to this Commit'));
		assert.ok(resetItem !== undefined);
		click(h, resetItem);

		// Choose Hard in the Reset dialog and submit
		click(h, h.document.querySelector('.customSelectCurrent'));
		const hardOpt = [...h.document.querySelectorAll('.customSelectOption')].find((el) => el.textContent.includes('Hard'));
		assert.ok(hardOpt !== undefined);
		click(h, hardOpt);
		click(h, h.document.getElementById('dialogAction'));

		// Mascot data-loss dialog appears once
		assert.ok(h.document.querySelector('.dialog .dataLossMascot') !== null, 'mascot warning shown when confirmDataLoss is true');
		assert.equal(requests.some((m) => m.command === 'resetToCommit'), false, 'request waits for mascot confirmation');

		click(h, h.document.getElementById('dialogAction'));
		const sent = requests.find((m) => m.command === 'resetToCommit');
		assert.ok(sent !== undefined, 'resetToCommit sent after confirming mascot dialog');
		assert.equal(sent.resetMode, 'hard');
		assert.equal(sent.confirmed, true, 'confirmed: true prevents a duplicate host-side LossWarning');
	});

	it('skips the mascot warning when confirmDataLoss is turned off live via configChanged', async () => {
		const h = await bootView(5);
		const requests = spyOnRequests(h);

		// Flip confirmDataLoss off via live configChanged message
		h.dispatch({
			command: 'configChanged',
			config: { ...h.window.initialState.config, confirmDataLoss: false }
		});
		await h.pump();

		const commitRow = h.document.querySelectorAll('#commitTable tr.commit')[1];
		commitRow.querySelector('.description').dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
		const resetItem = [...h.document.querySelectorAll('.contextMenuItem')].find((el) => el.textContent.includes('Reset current branch to this Commit'));
		click(h, resetItem);

		click(h, h.document.querySelector('.customSelectCurrent'));
		const hardOpt = [...h.document.querySelectorAll('.customSelectOption')].find((el) => el.textContent.includes('Hard'));
		click(h, hardOpt);
		click(h, h.document.getElementById('dialogAction'));

		assert.equal(h.document.querySelector('.dialog .dataLossMascot'), null, 'no mascot warning dialog when confirmDataLoss is false');
		const sent = requests.find((m) => m.command === 'resetToCommit');
		assert.ok(sent !== undefined, 'resetToCommit is sent immediately after the Reset form');
		assert.equal(sent.resetMode, 'hard');
	});

	it('keeps a single standard confirmation for Clear All Stashes when confirmDataLoss is false', async () => {
		const h = await bootView(1);
		h.state.history[0] = {
			...h.state.history[0],
			stash: { baseHash: h.state.history[0].hash, selector: 'stash@{0}', untrackedFilesHash: null }
		};
		h.dispatch({
			command: 'configChanged',
			config: { ...h.window.initialState.config, confirmDataLoss: false }
		});
		await h.pump();

		const requests = spyOnRequests(h);
		const description = h.document.querySelector('#commitTable tr.commit .description');
		description.dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
		const clearItem = [...h.document.querySelectorAll('.contextMenuItem')].find((item) => item.textContent.includes('Clear All Stashes'));
		assert.ok(clearItem !== undefined);
		click(h, clearItem);

		assert.equal(requests.some((m) => m.command === 'clearStashes'), false, 'Clear All Stashes still asks once before wiping');
		assert.equal(h.document.querySelector('.dialog .dataLossMascot'), null, 'uses standard confirmation rather than the mascot dialog');
		assert.ok(h.document.getElementById('dialogAction') !== null);

		click(h, h.document.getElementById('dialogAction'));
		assert.equal(requests.filter((m) => m.command === 'clearStashes').length, 1, 'one confirmation sends clearStashes');
	});

	it('shows the action-running overlay when confirming a host lossWarning retry', async () => {
		const h = await bootView(5);
		const requests = spyOnRequests(h);

		// Trigger Checkout Commit on commit 1 via context menu so runAction records pendingActionLabel
		const commitRow = h.document.querySelectorAll('#commitTable tr.commit')[1];
		commitRow.querySelector('.description').dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
		const checkoutItem = [...h.document.querySelectorAll('.contextMenuItem')].find((el) => el.textContent.startsWith('Checkout'));
		assert.ok(checkoutItem !== undefined, 'Checkout menu item found');
		click(h, checkoutItem);
		click(h, h.document.getElementById('dialogAction'));

		const firstReq = requests.find((m) => m.command === 'checkoutCommit');
		assert.ok(firstReq !== undefined, 'initial checkoutCommit request sent');

		// Host responds with a detached-HEAD lossWarning
		h.dispatch({
			command: 'lossWarning',
			message: 'Detached commits warning',
			retry: { ...firstReq, confirmed: true }
		});
		assert.ok(h.document.querySelector('.dialog .dataLossMascot') !== null, 'host lossWarning opens mascot dialog');

		// Confirm the host lossWarning -> sends retry AND restores the action-running overlay
		click(h, h.document.getElementById('dialogAction'));
		const sent = requests.find((m) => m.command === 'checkoutCommit' && m.confirmed === true);
		assert.ok(sent !== undefined, 'confirmed retry was sent');
		assert.ok(h.document.querySelector('.dialog .actionRunning') !== null, 'action-running overlay is shown while retry executes');
	});
});
