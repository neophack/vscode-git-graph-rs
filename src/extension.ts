import * as path from 'path';
import * as vscode from 'vscode';
import { AvatarManager } from './avatarManager';
import { isAddonAvailable, platformKey } from './backend/addon';
import { BinaryCompareView } from './binaryCompareView';
import { CommandManager } from './commands';
import { CommitComparisonView } from './comparisonView';
import { getConfig } from './config';
import { DataSource } from './dataSource';
import { DiffDocProvider } from './diffDocProvider';
import { ExtensionState } from './extensionState';
import { GitGraphView } from './gitGraphView';
import { t } from './i18n';
import { Logger } from './logger';
import { RepoManager } from './repoManager';
import { StatusBarItem } from './statusBarItem';
import {
	GitExecutable,
	findGit,
	getGitExecutableFromPaths,
	unableToFindGitMsg,
} from './utils/findGit';
import { showErrorMessage, showInformationMessage } from './utils/actions';
import { toDisposable } from './utils/disposable';
import { EventEmitter } from './utils/event';

/**
 * Activate Git Graph.
 * @param context The context of the extension.
 */
export async function activate(context: vscode.ExtensionContext) {
	const storagePath = (context as { globalStorageUri?: vscode.Uri }).globalStorageUri?.fsPath ?? context.globalStoragePath;
	const logger = new Logger(path.join(storagePath, 'git-graph-rs.log'));
	logger.setEnabled(getConfig().enableLog);
	logger.log('Starting Git Graph ...');

	// Git Graph Studio defaults the narrow-window phone layout ON (its remote phone sessions are
	// the layout's audience), VS Code keeps it off — and the studio's own Settings dialog reads
	// the store, not this runtime default, so the very first activation under the studio seeds
	// the default into the store once. Only an UNSET value is seeded: a value the user set —
	// including an explicit off after resetting the row — is never touched again.
	if (vscode.env.uriScheme === 'ggs') {
		const inspected = vscode.workspace.getConfiguration('git-graph-rs').inspect<boolean>('mobileAdaptation');
		if ((inspected?.globalValue ?? inspected?.workspaceValue ?? inspected?.workspaceFolderValue) === undefined) {
			await vscode.workspace.getConfiguration('git-graph-rs').update('mobileAdaptation', true, vscode.ConfigurationTarget.Global)
				.then(() => logger.log('mobileAdaptation: seeded the studio default (enabled) into the global settings'), (reason) => logger.log('mobileAdaptation: seeding the studio default failed: ' + String(reason)));
		}
	}

	// No engine binary for this platform is not an error: everything runs over the `git` CLI
	// backend instead, with the full feature set. Say so once, quietly — the Settings widget's
	// backend section is where the per-capability split is shown.
	const engineAvailable = isAddonAvailable(context.extensionPath);
	if (!engineAvailable) {
		const msg = t('noEngineForPlatform', platformKey());
		showInformationMessage(msg);
		logger.log(msg);
	}

	const gitExecutableEmitter = new EventEmitter<GitExecutable>();
	const onDidChangeGitExecutable = gitExecutableEmitter.subscribe;

	const extensionState = new ExtensionState(context, onDidChangeGitExecutable);

	let gitExecutable: GitExecutable | null;
	try {
		gitExecutable = await findGit(extensionState);
		gitExecutableEmitter.emit(gitExecutable);
		logger.log('Using ' + gitExecutable.path + ' (version: ' + gitExecutable.version + ')');
	} catch (_) {
		gitExecutable = null;
		if (engineAvailable) {
			// No Git executable, but the engine can serve the whole read path in-process: the
			// extension is usable as-is, and write operations report that they need Git.
			const msg = t('noGitRunsOnEngine');
			showInformationMessage(msg);
			logger.log(msg);
		} else {
			showErrorMessage(unableToFindGitMsg());
			logger.logError(unableToFindGitMsg());
		}
	}

	const configurationEmitter = new EventEmitter<vscode.ConfigurationChangeEvent>();
	const onDidChangeConfiguration = configurationEmitter.subscribe;

	const dataSource = new DataSource(gitExecutable, onDidChangeConfiguration, onDidChangeGitExecutable, logger);
	const avatarManager = new AvatarManager(dataSource, extensionState, logger);
	const repoManager = new RepoManager(dataSource, extensionState, onDidChangeConfiguration, logger);
	const statusBarItem = new StatusBarItem(repoManager.getNumRepos(), repoManager.onDidChangeRepos, onDidChangeConfiguration, logger);
	const commandManager = new CommandManager(context, avatarManager, dataSource, extensionState, repoManager, gitExecutable, onDidChangeGitExecutable, onDidChangeConfiguration, logger);
	const diffDocProvider = new DiffDocProvider(dataSource);

	let gitPathUpdateSeq = 0;
	context.subscriptions.push(
		vscode.workspace.registerTextDocumentContentProvider(DiffDocProvider.scheme, diffDocProvider),
		vscode.window.registerWebviewPanelSerializer('git-graph-rs', {
			deserializeWebviewPanel: async (panel: vscode.WebviewPanel) => {
				GitGraphView.restore(panel, context.extensionPath, dataSource, extensionState, avatarManager, repoManager, logger);
			}
		}),
		GitGraphView.watchForOrphanedTabs(context.extensionPath, dataSource, extensionState, avatarManager, repoManager, logger),
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration('git-graph-rs')) {
				logger.setEnabled(getConfig().enableLog);
				configurationEmitter.emit(event);
			}
			if (event.affectsConfiguration('git.path')) {
				const paths = getConfig().gitPaths;
				if (paths.length === 0) return;

				const seq = ++gitPathUpdateSeq;
				getGitExecutableFromPaths(paths).then((gitExecutable) => {
					if (seq !== gitPathUpdateSeq) return;
					gitExecutableEmitter.emit(gitExecutable);
					const msg = t('nowUsingGit', gitExecutable.path, gitExecutable.version);
					showInformationMessage(msg);
					logger.log(msg);
					repoManager.searchWorkspaceForRepos();
				}, () => {
					if (seq !== gitPathUpdateSeq) return;
					const msg = t('gitPathInvalid', paths.join('", "'), paths.length > 1 ? t('gitPathInvalidContain') : t('gitPathInvalidMatch'));
					showErrorMessage(msg);
					logger.logError(msg);
				});
			}
		}),
		toDisposable(() => {
			CommitComparisonView.disposeAll();
			BinaryCompareView.disposeAll();
		}),
		diffDocProvider,
		commandManager,
		statusBarItem,
		repoManager,
		avatarManager,
		dataSource,
		configurationEmitter,
		extensionState,
		gitExecutableEmitter,
		logger
	);
	logger.log('Started Git Graph - Ready to use!');

	extensionState.expireOldCodeReviews();
	avatarManager.expireOldAvatars();
}

/**
 * Deactivate Git Graph.
 */
export function deactivate() { }
