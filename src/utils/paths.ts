// Path utilities: normalisation across URI/string forms, workspace membership,
// realpath resolution, and repository naming.

import * as fs from 'fs';
import * as vscode from 'vscode';

const FS_REGEX = /\\/g;

/**
 * Get the normalised path of a URI.
 * @param uri The URI.
 * @returns The normalised path.
 */
export function getPathFromUri(uri: vscode.Uri) {
	return uri.fsPath.replace(FS_REGEX, '/');
}

/**
 * Get the normalised path of a string.
 * @param str The string.
 * @returns The normalised path.
 */
export function getPathFromStr(str: string) {
	return str.replace(FS_REGEX, '/');
}

/**
 * Get the path with a trailing slash.
 * @param path The path.
 * @returns The path with a trailing slash.
 */
export function pathWithTrailingSlash(path: string) {
	return path.endsWith('/') ? path : path + '/';
}

function normCase(p: string): string {
	return process.platform === 'win32' ? p.toLowerCase() : p;
}

/**
 * Check whether a path is within the current Visual Studio Code Workspace.
 * @param path The path to check.
 * @returns TRUE => Path is in workspace, FALSE => Path isn't in workspace.
 */
export function isPathInWorkspace(path: string) {
	const needle = normCase(path);
	const workspaceFolders = vscode.workspace.workspaceFolders;
	if (typeof workspaceFolders !== 'undefined') {
		for (let i = 0; i < workspaceFolders.length; i++) {
			const root = normCase(getPathFromUri(workspaceFolders[i].uri));
			if (needle === root || needle.startsWith(pathWithTrailingSlash(root))) {
				return true;
			}
		}
	}
	return false;
}

/**
 * Check whether a normalised path is the one folder the current Visual Studio Code window has open
 * (a folder window, not a `.code-workspace` or multi-root one). Unlike `isPathInWorkspace`, a
 * workspace folder that merely contains the path doesn't count: VS Code still gives such a path a
 * window of its own.
 * @param path The normalised path to check.
 * @returns TRUE => The path is the window's own folder, FALSE => It isn't.
 */
export function isWindowFolder(path: string) {
	const workspaceFolders = vscode.workspace.workspaceFolders;
	// Only a window opened on exactly this folder is "the window showing it": a workspace holding
	// it as one of several roots, or through a .code-workspace file, is not reused for it
	if (vscode.workspace.workspaceFile !== undefined || workspaceFolders === undefined || workspaceFolders.length !== 1) return false;
	const folderPath = getPathFromUri(workspaceFolders[0].uri);
	// Windows paths are case-insensitive, and the drive letter's case differs between Git and VS Code
	return process.platform === 'win32' ? folderPath.toLowerCase() === path.toLowerCase() : folderPath === path;
}

/**
 * Get the normalised canonical absolute path (i.e. resolves symlinks in `path`).
 * @param path The path.
 * @param native Use the native realpath.
 * @returns The normalised canonical absolute path.
 */
export function realpath(path: string, native: boolean = false) {
	return new Promise<string>((resolve) => {
		(native ? fs.realpath.native : fs.realpath)(path, (err, resolvedPath) => resolve(err !== null ? path : getPathFromUri(vscode.Uri.file(resolvedPath))));
	});
}

/**
 * Transform the path from a canonical absolute path to use symbolic links if the containing Visual Studio Code workspace folder has symbolic link(s).
 * @param path The canonical absolute path.
 * @returns The transformed path.
 */
export async function resolveToSymbolicPath(path: string) {
	let workspaceFolders = vscode.workspace.workspaceFolders;
	const needle = normCase(path);
	if (typeof workspaceFolders !== 'undefined') {
		for (let i = 0; i < workspaceFolders.length; i++) {
			let rootSymPath = getPathFromUri(workspaceFolders[i].uri);
			let rootCanonicalPath = await realpath(rootSymPath);
			const rootCanonNorm = normCase(rootCanonicalPath);
			if (needle === rootCanonNorm) {
				return rootSymPath;
			} else if (needle.startsWith(rootCanonNorm + '/')) {
				return rootSymPath + path.substring(rootCanonicalPath.length);
			} else if (rootCanonNorm.startsWith(needle + '/')) {
				let symPath = rootSymPath;
				let first = symPath.indexOf('/');
				while (true) {
					if (needle === normCase(symPath) || needle === normCase(await realpath(symPath))) return symPath;
					let next = symPath.lastIndexOf('/');
					if (first !== next && next > -1) {
						symPath = symPath.substring(0, next);
					} else {
						return path;
					}
				}
			}
		}
	}
	return path;
}

/**
 * Checks whether a file exists, and the user has access to read it.
 * @param path The path of the file.
 * @returns Promise resolving to a boolean: TRUE => File exists, FALSE => File doesn't exist.
 */
export function doesFileExist(path: string) {
	return new Promise<boolean>((resolve) => {
		fs.access(path, fs.constants.R_OK, (err) => resolve(err === null));
	});
}

/**
 * Get a short name for a repository.
 * @param path The path of the repository.
 * @returns The short name.
 */
export function getRepoName(path: string) {
	const firstSep = path.indexOf('/');
	if (firstSep === path.length - 1 || firstSep === -1) {
		return path; // Path has no slashes, or a single trailing slash ==> use the path
	} else {
		const p = path.endsWith('/') ? path.substring(0, path.length - 1) : path; // Remove trailing slash if it exists
		return p.substring(p.lastIndexOf('/') + 1);
	}
}
