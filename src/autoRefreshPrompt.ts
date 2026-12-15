import * as vscode from 'vscode';
import { ExtensionState } from './extensionState';
import { t } from './i18n';
import { Logger } from './logger';

/**
 * The first-use prompt for the `git-graph-rs.repository.autoRefresh` setting (issue #25: the
 * background watching should be an explicit choice). It is shown once per installation — when
 * the user first opens a Git Graph View and the setting has never been written: both buttons
 * write the setting, and dismissing the notification keeps the default (enabled) while still
 * marking the prompt shown, so it never reappears. The config-change handlers apply the answer
 * live (the view's repo-level watcher and the RepoManager's folder watchers both listen), so no
 * further wiring is needed here.
 * @param extensionState The ExtensionState instance (records whether the prompt already ran).
 * @param logger The Git Graph Logger instance.
 */
export function promptAutoRefreshOnFirstUse(extensionState: ExtensionState, logger: Logger): void {
	if (extensionState.getAutoRefreshPromptShown()) return;
	const inspected = vscode.workspace.getConfiguration('git-graph-rs').inspect<boolean>('repository.autoRefresh');
	if ((inspected?.globalValue ?? inspected?.workspaceValue ?? inspected?.workspaceFolderValue) !== undefined) {
		// The user (or their workspace settings) already made the choice: never ask
		extensionState.setAutoRefreshPromptShown();
		return;
	}
	extensionState.setAutoRefreshPromptShown();
	const items = [t('autoRefreshPromptEnable'), t('autoRefreshPromptDisable')];
	void vscode.window.showInformationMessage(t('autoRefreshPromptMessage'), ...items).then((choice) => {
		if (choice === undefined) return; // dismissed: the default (enabled) stays in effect
		const enable = choice === items[0];
		vscode.workspace.getConfiguration('git-graph-rs').update('repository.autoRefresh', enable, vscode.ConfigurationTarget.Global)
			.then(
				() => logger.log('autoRefresh first-use prompt: the user chose to ' + (enable ? 'enable' : 'disable') + ' automatic refreshing'),
				(reason) => logger.logError('autoRefresh first-use prompt: writing the choice failed: ' + String(reason))
			);
	}, (reason) => logger.logError('autoRefresh first-use prompt: ' + String(reason)));
}
