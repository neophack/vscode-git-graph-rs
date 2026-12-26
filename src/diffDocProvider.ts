import * as path from 'path';
import * as vscode from 'vscode';
import { DataSource } from './dataSource';
import { t } from './i18n';
import { GitFileStatus } from './types';
import { UNCOMMITTED } from './utils/git';
import { getPathFromStr } from './utils/paths';
import { Disposable, toDisposable } from './utils/disposable';

export const enum DiffSide {
	Old,
	New
}

function getDiffDocCacheKey(uri: vscode.Uri): string {
	const scheme = uri.scheme ?? '';
	const authority = uri.authority ?? '';
	const uriPath = uri.path ?? '';
	const query = uri.query ?? '';
	const fragment = uri.fragment ?? '';
	if (scheme || authority || uriPath || query || fragment) {
		return `${scheme}\0${authority}\0${uriPath}\0${query}\0${fragment}`;
	}
	return uri.toString();
}

/**
 * Manages providing a specific revision of a repository file for use in the Visual Studio Code Diff View.
 */
export class DiffDocProvider extends Disposable implements vscode.TextDocumentContentProvider {
	public static scheme = 'git-graph-rs';
	private static readonly MAX_CACHED_DOCS = 64;
	private static readonly MAX_CACHED_DOC_BYTES = 32 * 1024 * 1024;
	private static readonly MAX_SINGLE_CACHED_DOC_BYTES = 16 * 1024 * 1024;
	private readonly dataSource: DataSource;
	private readonly docs = new Map<string, DiffDocument>();
	private cachedBytes = 0;
	private readonly onDidChangeEventEmitter = new vscode.EventEmitter<vscode.Uri>();

	/**
	 * Creates the Git Graph Diff Document Provider.
	 * @param dataSource The Git Graph DataSource instance.
	 */
	constructor(dataSource: DataSource) {
		super();
		this.dataSource = dataSource;

		this.registerDisposables(
			vscode.workspace.onDidCloseTextDocument((doc) => this.deleteDoc(getDiffDocCacheKey(doc.uri))),
			this.onDidChangeEventEmitter,
			toDisposable(() => {
				this.docs.clear();
				this.cachedBytes = 0;
			})
		);
	}

	private deleteDoc(cacheKey: string) {
		const existing = this.docs.get(cacheKey);
		if (existing !== undefined) {
			this.docs.delete(cacheKey);
			this.cachedBytes = Math.max(0, this.cachedBytes - existing.byteLength);
		}
	}

	private cacheDoc(cacheKey: string, document: DiffDocument) {
		if (document.byteLength > DiffDocProvider.MAX_SINGLE_CACHED_DOC_BYTES) {
			return;
		}
		this.deleteDoc(cacheKey);
		this.docs.set(cacheKey, document);
		this.cachedBytes += document.byteLength;
		while (
			this.docs.size > DiffDocProvider.MAX_CACHED_DOCS ||
			(this.docs.size > 1 && this.cachedBytes > DiffDocProvider.MAX_CACHED_DOC_BYTES)
		) {
			const oldest = this.docs.keys().next();
			if (oldest.done) break;
			this.deleteDoc(oldest.value);
		}
	}

	/**
	 * An event to signal a resource has changed.
	 */
	get onDidChange() {
		return this.onDidChangeEventEmitter.event;
	}

	/**
	 * Provides the content of a text document at a specific Git revision.
	 * @param uri The `git-graph-rs://file.ext?encoded-data` URI.
	 * @returns The content of the text document.
	 */
	public async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
		try {
			const cacheKey = getDiffDocCacheKey(uri);
			const document = this.docs.get(cacheKey);
			if (document) {
				// Refresh LRU position on hit.
				this.docs.delete(cacheKey);
				this.docs.set(cacheKey, document);
				return document.value;
			}

			const request = decodeDiffDocUri(uri);
			if (!request.exists) {
				return '';
			}

			return await this.dataSource.getCommitFile(request.repo, request.commit, request.filePath).then(
				(contents) => {
					const document = new DiffDocument(contents);
					this.cacheDoc(cacheKey, document);
					return document.value;
				},
				(errorMessage) => {
					return t('unableToRetrieveFile', errorMessage);
				}
			);
		} catch (err) {
			return `Error inside provideTextDocumentContent: ${err instanceof Error ? err.message : err}`;
		}
	}
}

/**
 * Represents the content of a Diff Document.
 */
class DiffDocument {
	private readonly body: string;
	public readonly byteLength: number;

	/**
	 * Creates a Diff Document with the specified content.
	 * @param body The content of the document.
	 */
	constructor(body: string) {
		this.body = body;
		// Estimate JS UTF-16 string storage (2 bytes per code unit).
		this.byteLength = body.length * 2;
	}

	/**
	 * Get the content of the Diff Document.
	 */
	get value() {
		return this.body;
	}
}


/* Encoding and decoding URI's */

/**
 * Represents the data passed through `git-graph-rs://file.ext?encoded-data` URI's by the DiffDocProvider.
 */
type DiffDocUriData = {
	filePath: string;
	commit: string;
	repo: string;
	exists: boolean;
};

/**
 * Produce the URI of a file to be used in the Visual Studio Diff View.
 * @param repo The repository the file is within.
 * @param filePath The path of the file.
 * @param commit The commit hash specifying the revision of the file.
 * @param type The Git file status of the change.
 * @param diffSide The side of the Diff View that this URI will be displayed on.
 * @returns A URI of the form `git-graph-rs://file.ext?encoded-data` or `file://path/file.ext`
 */
export function encodeDiffDocUri(repo: string, filePath: string, commit: string, type: GitFileStatus, diffSide: DiffSide): vscode.Uri {
	if (commit === UNCOMMITTED && type !== GitFileStatus.Deleted) {
		return vscode.Uri.file(path.join(repo, filePath));
	}

	const fileDoesNotExist = (diffSide === DiffSide.Old && type === GitFileStatus.Added) || (diffSide === DiffSide.New && type === GitFileStatus.Deleted);
	const data: DiffDocUriData = {
		filePath: getPathFromStr(filePath),
		commit: commit,
		repo: repo,
		exists: !fileDoesNotExist
	};

	return vscode.Uri.file(data.filePath + (fileDoesNotExist ? ' (non-existent)' : '')).with({
		scheme: DiffDocProvider.scheme,
		query: Buffer.from(JSON.stringify(data)).toString('base64url')
	});
}

/**
 * Decode the data from a `git-graph-rs://file.ext?encoded-data` URI.
 * @param uri The URI to decode data from.
 * @returns The decoded DiffDocUriData.
 */
export function decodeDiffDocUri(uri: vscode.Uri): DiffDocUriData {
	let query = uri.query;
	try {
		// In VS Code > 1.38 (and especially 1.80+), URI query parameters may be URL encoded automatically.
		// We must decode the URI component before decoding the base64 string to prevent padding errors.
		if (query.includes('%')) {
			query = decodeURIComponent(query);
		}
		const encoding = query.includes('-') || query.includes('_') ? 'base64url' : 'base64';
		const parsed = JSON.parse(Buffer.from(query, encoding).toString());
		if (
			typeof parsed !== 'object' || parsed === null ||
			typeof parsed.filePath !== 'string' ||
			typeof parsed.commit !== 'string' ||
			typeof parsed.repo !== 'string' ||
			typeof parsed.exists !== 'boolean'
		) {
			throw new Error(t('malformedDiffDocUri'));
		}
		return parsed as DiffDocUriData;
	} catch (e) {
		throw new Error(t('malformedDiffDocUri'));
	}
}



/* Native `git:` URI's (Visual Studio Code's built-in Git extension) */

/**
 * The URI scheme used by Visual Studio Code's built-in Git extension for file revisions.
 */
export const NATIVE_GIT_SCHEME = 'git';

/**
 * Produce a URI of a file revision in the format understood by Visual Studio Code's built-in Git
 * extension (mirroring its `toGitUri`). Editors (and Diff Views) of these URI's are recognised by
 * the native Git Blame decorations and by third-party extensions such as GitLens.
 * @param repo The repository the file is within.
 * @param filePath The path of the file, relative to the repository.
 * @param ref The revision of the file (any revision Git accepts, e.g. a commit hash, `HEAD`, `abc^`).
 * @returns A URI of the form `git:/abs/path/file.ext?{"path":"/abs/path/file.ext","ref":"<ref>"}`.
 */
export function encodeNativeGitUri(repo: string, filePath: string, ref: string): vscode.Uri {
	const fileUri = vscode.Uri.file(path.join(repo, getPathFromStr(filePath)));
	return fileUri.with({
		scheme: NATIVE_GIT_SCHEME,
		path: fileUri.path,
		query: JSON.stringify({ path: fileUri.fsPath, ref: ref })
	});
}

/**
 * Determine whether Visual Studio Code's built-in Git extension is enabled, and has the specified
 * repository open - a prerequisite for it to be able to provide the content of `git:` URI's.
 * @param repo The path of the repository.
 * @returns TRUE => the built-in Git extension can resolve `git:` URI's in the repository, FALSE => it can't.
 */
export async function isRepoOpenInNativeGit(repo: string): Promise<boolean> {
	try {
		const extension = vscode.extensions.getExtension<any>('vscode.git');
		if (!extension) return false;
		const gitExtension = extension.isActive ? extension.exports : await extension.activate();
		if (!gitExtension || gitExtension.enabled === false || typeof gitExtension.getAPI !== 'function') return false;
		const api = gitExtension.getAPI(1);
		if (!api || typeof api.getRepository !== 'function') return false;
		const nativeRepo = api.getRepository(vscode.Uri.file(repo));
		if (nativeRepo === null || nativeRepo === undefined) return false;
		if (nativeRepo.rootUri) {
			const norm = (p: string) => process.platform === 'win32' ? getPathFromStr(p).toLowerCase() : getPathFromStr(p);
			return norm(nativeRepo.rootUri.fsPath) === norm(path.resolve(repo));
		}
		return true;
	} catch (_) {
		return false;
	}
}
