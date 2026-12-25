/*---------------------------------------------------------------------------------------------
 *  This code is based on the askpass implementation in the Microsoft Visual Studio Code Git Extension
 *  https://github.com/microsoft/vscode/blob/473af338e1bd9ad4d9853933da1cd9d5d9e07dc9/extensions/git/src/askpass.ts,
 *  which has the following copyright notice & license:
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See ./licenses/LICENSE_MICROSOFT for license information.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { Logger } from '../logger';
import { getNonce } from '../utils/format';
import { Disposable, toDisposable } from '../utils/disposable';

const MAX_ASKPASS_BODY_BYTES = 8 * 1024;

export interface AskpassEnvironment {
	GIT_ASKPASS: string;
	SSH_ASKPASS?: string;
	SSH_ASKPASS_REQUIRE?: string;
	ELECTRON_RUN_AS_NODE?: string;
	VSCODE_GIT_GRAPH_ASKPASS_NODE?: string;
	VSCODE_GIT_GRAPH_ASKPASS_MAIN?: string;
	VSCODE_GIT_GRAPH_ASKPASS_HANDLE?: string;
	VSCODE_GIT_GRAPH_ASKPASS_TOKEN?: string;
}

export interface AskpassRequest {
	host: string;
	request: string;
}

export class AskpassManager extends Disposable {
	private ipcHandlePath: string;
	private ipcTempDir: string | null = null;
	private authToken: string;
	private server: http.Server;
	private enabled = true;

	constructor(logger?: Logger) {
		super();
		const nonce = getNonce();
		this.authToken = crypto.randomBytes(32).toString('hex');
		const handle = createIPCHandle(nonce);
		this.ipcHandlePath = handle.handlePath;
		this.ipcTempDir = handle.tempDir;
		this.server = http.createServer((req, res) => this.onRequest(req, res));
		// Register the error listener before `listen` so synchronous/immediate bind failures are caught.
		this.server.on('error', (err) => {
			this.enabled = false;
			logger?.logError?.('Askpass IPC server error (' + this.ipcHandlePath + '): ' + errorMessage(err));
		});
		try {
			this.server.listen(this.ipcHandlePath, () => {
				if (process.platform !== 'win32') {
					try {
						fs.chmodSync(this.ipcHandlePath, 0o600);
					} catch (err) {
						this.enabled = false;
						logger?.logError?.('Failed to restrict Askpass socket permissions (' + this.ipcHandlePath + '): ' + errorMessage(err));
					}
				}
			});
		} catch (err) {
			this.enabled = false;
			logger?.logError?.('Failed to start Askpass IPC server (' + this.ipcHandlePath + '): ' + errorMessage(err));
		}
		if (!this.ensureScriptExecutable(path.join(__dirname, 'askpass.sh'), logger)) {
			this.enabled = false;
		}
		this.ensureScriptExecutable(path.join(__dirname, 'askpass-empty.sh'), logger);

		this.registerDisposable(
			// Close the Askpass Server
			toDisposable(() => {
				try {
					const srv = this.server as http.Server & { closeAllConnections?: () => void };
					srv.closeAllConnections?.();
					this.server.close();
				} catch (e) { }
				if (process.platform !== 'win32') {
					try {
						fs.unlinkSync(this.ipcHandlePath);
					} catch (e) { }
					if (this.ipcTempDir !== null) {
						try {
							fs.rmdirSync(this.ipcTempDir);
						} catch (e) { }
					}
				}
			})
		);
	}

	private ensureScriptExecutable(scriptPath: string, logger?: Logger): boolean {
		try {
			fs.chmodSync(scriptPath, 0o755);
			return true;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | null)?.code;
			if (code !== 'ENOENT') {
				// On read-only filesystems (e.g. NixOS or system-wide extension installs), chmod fails
				// with EROFS/EACCES even when the VSIX already shipped the script with mode 0755.
				try {
					fs.accessSync(scriptPath, fs.constants.X_OK);
					return true;
				} catch (_) { }
			}
			logger?.logError?.('Unable to make askpass script executable (' + scriptPath + '): ' + errorMessage(err));
			return false;
		}
	}

	private hasValidToken(req: http.IncomingMessage): boolean {
		const header = req.headers['x-askpass-token'];
		if (typeof header !== 'string') return false;
		const provided = Buffer.from(header, 'utf8');
		const expected = Buffer.from(this.authToken, 'utf8');
		return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
	}

	private onRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
		if (!this.hasValidToken(req)) {
			req.resume();
			res.writeHead(403);
			res.end();
			return;
		}
		const chunks: Buffer[] = [];
		let totalBytes = 0;
		let tooLarge = false;
		req.on('data', (chunk: Buffer | string) => {
			if (tooLarge) return;
			const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
			totalBytes += buf.length;
			if (totalBytes > MAX_ASKPASS_BODY_BYTES) {
				tooLarge = true;
				res.writeHead(413);
				res.end();
				req.destroy();
				return;
			}
			chunks.push(buf);
		});
		req.on('end', () => {
			if (tooLarge) return;
			let data: AskpassRequest;
			try {
				data = JSON.parse(Buffer.concat(chunks).toString('utf8')) as AskpassRequest;
			} catch (e) {
				// Malformed request: respond with an error instead of crashing the server callback
				res.writeHead(400);
				res.end();
				return;
			}
			if (data === null || typeof data !== 'object' || typeof data.request !== 'string' || typeof data.host !== 'string') {
				res.writeHead(400);
				res.end();
				return;
			}
			// A SSH key's passphrase prompt ("Enter passphrase for key ...") must be masked too.
			vscode.window.showInputBox({ placeHolder: data.request, prompt: 'Git Graph RS: ' + data.host, password: /password|passphrase/i.test(data.request), ignoreFocusOut: true }).then(result => {
				res.writeHead(200);
				res.end(JSON.stringify(result || ''));
			}, () => {
				res.writeHead(500);
				res.end();
			});
		});
	}

	public getEnv(): AskpassEnvironment {
		const askpassPath = path.join(__dirname, 'askpass.sh');
		return this.enabled
			? {
				ELECTRON_RUN_AS_NODE: '1',
				GIT_ASKPASS: askpassPath,
				SSH_ASKPASS: askpassPath,
				SSH_ASKPASS_REQUIRE: 'force',
				VSCODE_GIT_GRAPH_ASKPASS_NODE: process.execPath,
				VSCODE_GIT_GRAPH_ASKPASS_MAIN: path.join(__dirname, 'askpassMain.js'),
				VSCODE_GIT_GRAPH_ASKPASS_HANDLE: this.ipcHandlePath,
				VSCODE_GIT_GRAPH_ASKPASS_TOKEN: this.authToken
			}
			: {
				GIT_ASKPASS: path.join(__dirname, 'askpass-empty.sh'),
				SSH_ASKPASS: path.join(__dirname, 'askpass-empty.sh'),
				SSH_ASKPASS_REQUIRE: 'force'
			};
	}
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function createIPCHandle(nonce: string): { handlePath: string; tempDir: string | null } {
	if (process.platform === 'win32') {
		return { handlePath: '\\\\.\\pipe\\git-graph-askpass-' + nonce + '-sock', tempDir: null };
	}
	const base = process.env['XDG_RUNTIME_DIR'] || os.tmpdir();
	const tempDir = fs.mkdtempSync(path.join(base, 'git-graph-askpass-'));
	fs.chmodSync(tempDir, 0o700);
	return { handlePath: path.join(tempDir, nonce + '.sock'), tempDir };
}
