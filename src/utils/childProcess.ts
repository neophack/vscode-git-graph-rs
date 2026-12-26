// Child-process helpers: bounded-parallelism promise evaluation, spawned-output
// resolution, and the integrated git terminal.

import * as cp from 'child_process';
import * as path from 'path';
import * as vscode from 'vscode';
import { getConfig } from '../config';
import { t } from '../i18n';

/**
 * Cancellation, structurally: any `AbortSignal` fits, and tests can pass a minimal object.
 * Kept structural because `src/tsconfig.json` compiles against `lib: ["es6"]` only.
 */
export interface AbortLike {
	readonly aborted: boolean;
	addEventListener(type: 'abort', listener: () => void): void;
	removeEventListener(type: 'abort', listener: () => void): void;
}

/** The writable side of {@link AbortLike}: what a run's owner holds and aborts. */
export interface AbortControllerLike {
	readonly signal: AbortLike;
	abort(): void;
}

/**
 * A run token: the real `AbortController` where the runtime has one, the structural minimum
 * where it does not — an extension host older than the class makes `new AbortController()` a
 * ReferenceError that kills every read. Consumers read the signal structurally (the
 * {@link AbortLike} parameters of the spawn helpers), so either form satisfies them.
 */
export function createAbortController(): AbortControllerLike {
	if (typeof AbortController === 'function') return new AbortController();
	let aborted = false;
	const listeners: Array<() => void> = [];
	const signal: AbortLike = {
		get aborted() { return aborted; },
		addEventListener(_type: 'abort', listener: () => void): void {
			if (!aborted) listeners.push(listener);
		},
		removeEventListener(_type: 'abort', listener: () => void): void {
			const at = listeners.indexOf(listener);
			if (at >= 0) listeners.splice(at, 1);
		}
	};
	return {
		signal,
		abort(): void {
			if (aborted) return;
			aborted = true;
			for (const listener of listeners.splice(0)) listener();
		}
	};
}

/**
 * Check whether `dir` is already listed in a PATH-style environment variable string.
 * On Windows, entries are compared case-insensitively with optional surrounding quotes and
 * slash direction normalised.
 */
export function isDirInPath(dir: string, envPath: string, windows: boolean = isWindows()): boolean {
	const sep = windows ? ';' : ':';
	const normalise = (p: string): string => {
		let s = p.trim();
		if (windows && s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
			s = s.slice(1, -1).trim();
		}
		if (windows) s = s.replace(/\//g, '\\');
		while (s.length > 1 && (s.endsWith('/') || (windows && s.endsWith('\\')))) {
			if (windows && /^[a-zA-Z]:\\$/.test(s)) break;
			s = s.slice(0, -1);
		}
		return windows ? s.toLowerCase() : s;
	};
	const target = normalise(dir);
	if (target === '') return false;
	return envPath.split(sep).some((entry) => entry !== '' && normalise(entry) === target);
}

/**
 * Open a new terminal, set up the Git executable, and optionally run a command.
 * @param cwd The working directory for the terminal.
 * @param gitPath The path of the Git executable.
 * @param command The command to run.
 * @param name The name for the terminal.
 */
export function openGitTerminal(cwd: string, gitPath: string, command: string | null, name: string) {
	const options: vscode.TerminalOptions = {
		cwd: cwd,
		name: t('terminalName', name)
	};

	// Only override PATH when gitPath is an absolute path whose directory is not already in PATH.
	// Unconditionally passing `env: { PATH: process.env.PATH }` replaces the terminal's own PATH,
	// stripping VS Code Server's `bin/remote-cli` in Dev Containers / Remote-SSH / WSL as well as
	// any `terminal.integrated.env.*` entries.
	if (path.isAbsolute(gitPath)) {
		const windows = isWindows();
		const sep = windows ? ';' : ':';
		const dir = path.dirname(gitPath);
		const currentPath = process.env['PATH'] || '';
		if (!isDirInPath(dir, currentPath, windows)) {
			const remoteName = (<{ remoteName?: string }>(<unknown>vscode.env)).remoteName;
			if (typeof remoteName === 'string' && remoteName !== '') {
				// In remote windows (Dev Containers / SSH / WSL), `${env:PATH}` expands against
				// the remote terminal's baseEnv, which already includes `bin/remote-cli`.
				options.env = { 'PATH': '${env:PATH}' + sep + dir };
			} else {
				const p = currentPath === '' ? dir : (currentPath.endsWith(sep) ? currentPath + dir : currentPath + sep + dir);
				options.env = { 'PATH': p };
			}
		}
	}

	const shell = getConfig().integratedTerminalShell;
	if (shell !== '') options.shellPath = shell;

	const terminal = vscode.window.createTerminal(options);
	if (command !== null) {
		terminal.sendText('git ' + command);
	}
	terminal.show();
}

/**
 * Check whether Git Graph is running on a Windows-based platform.
 * @returns TRUE => Windows-based platform, FALSE => Not a Windows-based platform.
 */
function isWindows() {
	return process.platform === 'win32' || process.env.OSTYPE === 'cygwin' || process.env.OSTYPE === 'msys';
}

/** The integrated-terminal shell kinds that need distinct argument quoting. */
export type ShellKind = 'cmd' | 'powershell' | 'fish' | 'posix';

/**
 * Identify the shell kind of the terminal that openGitTerminal creates: the configured
 * `integratedTerminalShell`, falling back to the profile default VS Code reports (only
 * available in newer versions — otherwise the platform default is assumed).
 */
export function detectTerminalShellKind(): ShellKind {
	const configured = getConfig().integratedTerminalShell;
	const shellPath = configured !== '' ? configured : String((<{ shell?: string }>(<unknown>vscode.env)).shell ?? '');
	return shellKindFromPath(shellPath);
}

function shellKindFromPath(shellPath: string): ShellKind {
	const base = shellPath.replace(/\\/g, '/').split('/').pop()!.toLowerCase();
	if (base === 'cmd.exe' || base === 'command.com') return 'cmd';
	if (base === 'powershell.exe' || base === 'pwsh.exe' || base === 'powershell' || base === 'pwsh') return 'powershell';
	if (base === 'fish' || base === 'fish.exe') return 'fish';
	if (/^(ba|z|k|da|mk)?sh(\.exe)?$|^wsl(-?(bash|\d+))?(\.exe)?$|^busybox(\.exe)?$/.test(base)) return 'posix';
	return isWindows() ? 'powershell' : 'posix';
}

/**
 * Quote a value so that it arrives at `git` as a single argument in the given shell.
 * @param value The value to quote.
 * @param kind The shell the quoted value will be interpreted by.
 * @returns The quoted value, or NULL if no quoting can make the value safe in that shell.
 */
export function quoteForShell(value: string, kind: ShellKind): string | null {
	if (/[\r\n]/.test(value)) return null;
	switch (kind) {
		case 'cmd':
			// cmd.exe only honours double quotes; reject quote, `%…%`, delayed expansion `!`, and `\`.
			return /["%!\\]/.test(value) ? null : '"' + value + '"';
		case 'powershell':
			// Inside double quotes PowerShell expands `$…`, executes `$(…)` and honours backtick
			// escapes; each of those, and the quote itself, is neutralised with a backtick. PowerShell
			// also ends a double-quoted string at the typographic quotes “ ” „, which ref names may contain.
			return '"' + value.replace(/[`$"“”„]/g, '`$&') + '"';
		case 'fish':
			// Inside single quotes fish interprets both `\\` and `\'`, so escape backslashes first.
			return '\'' + value.replace(/\\/g, '\\\\').replace(/'/g, '\\\'') + '\'';
		default:
			// POSIX (sh/bash/zsh/ksh): nothing is special inside single quotes.
			return '\'' + value.replace(/'/g, '\'\\\'\'') + '\'';
	}
}

/**
 * Evaluate promises in parallel, with at most `maxParallel` running at any point in time.
 * @param data The array of elements to be mapped via promises.
 * @param maxParallel The maximum number of promises to run at any point in time.
 * @param createPromise A function that creates a promise from an element of `data`.
 * @returns A result array evaluated by mapping promises generated from `data`.
 */
export function evalPromises<X, Y>(data: X[], maxParallel: number, createPromise: (val: X) => Promise<Y>) {
	return new Promise<Y[]>((resolve, reject) => {
		// Fall back to sequential evaluation if an invalid maximum parallelism was provided, so
		// that the returned promise always settles
		if (maxParallel < 1 || !isFinite(maxParallel)) {
			maxParallel = 1;
		}
		if (data.length === 1) {
			try {
				createPromise(data[0]).then(v => resolve([v]), err => reject(err));
			} catch (err) {
				reject(err);
			}
		} else if (data.length === 0) {
			resolve([]);
		} else {
			let results: Y[] = new Array(data.length), nextPromise = 0, rejected = false, completed = 0;
			function startNext() {
				let cur = nextPromise;
				nextPromise++;
				let promise: Promise<Y>;
				try {
					promise = createPromise(data[cur]);
				} catch (err) {
					if (!rejected) {
						rejected = true;
						reject(err);
					}
					return;
				}
				promise.then(result => {
					if (!rejected) {
						results[cur] = result;
						completed++;
						if (nextPromise < data.length) startNext();
						else if (completed === data.length) resolve(results);
					}
				}, err => {
					if (!rejected) {
						rejected = true;
						reject(err);
					}
				});
			}
			for (let i = 0; i < maxParallel && i < data.length; i++) startNext();
		}
	});
}

const MAX_STDERR_BYTES = 10 * 1024 * 1024;

/**
 * Resolve the output of a spawned child process.
 * @param cmd The Child Process.
 * @returns Promise that resolves to [{code, error}, stdout, stderr]
 */
export function resolveSpawnOutput(cmd: cp.ChildProcess) {
	return Promise.all([
		new Promise<{ code: number, error: Error | null }>((resolve) => {
			// status promise
			let resolved = false;
			cmd.on('error', (error: Error) => {
				if (resolved) return;
				resolve({ code: -1, error: error });
				resolved = true;
			});
			cmd.on('exit', (code: number | undefined) => {
				if (resolved) return;
				resolve({ code: code ?? -1, error: null });
				resolved = true;
			});
		}),
		new Promise<Buffer>((resolve) => {
			// stdout promise
			if (cmd.stdout === null) return resolve(Buffer.alloc(0));
			let buffers: Buffer[] = [];
			cmd.stdout.on('data', (b: Buffer) => { buffers.push(b); });
			cmd.stdout.on('close', () => resolve(Buffer.concat(buffers)));
		}),
		new Promise<string>((resolve) => {
			// stderr promise (buffered as raw bytes to preserve multibyte UTF-8 across chunk boundaries)
			if (cmd.stderr === null) return resolve('');
			let buffers: Buffer[] = [];
			let total = 0;
			cmd.stderr.on('data', (d: Buffer | string) => {
				const buf = typeof d === 'string' ? Buffer.from(d, 'utf8') : d;
				if (total >= MAX_STDERR_BYTES) return;
				const remaining = MAX_STDERR_BYTES - total;
				buffers.push(buf.length > remaining ? buf.subarray(0, remaining) : buf);
				total += Math.min(buf.length, remaining);
			});
			cmd.stderr.on('close', () => resolve(Buffer.concat(buffers).toString('utf8')));
		})
	]);
}
