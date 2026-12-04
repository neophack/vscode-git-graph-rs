/*---------------------------------------------------------------------------------------------
 *  This code is based on the askpass implementation in the Microsoft Visual Studio Code Git Extension
 *  https://github.com/microsoft/vscode/blob/473af338e1bd9ad4d9853933da1cd9d5d9e07dc9/extensions/git/src/askpass.ts,
 *  which has the following copyright notice & license:
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See ./licenses/LICENSE_MICROSOFT for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { Logger } from '../logger';
import { getNonce } from '../utils/format';
import { Disposable, toDisposable } from '../utils/disposable';

export interface AskpassEnvironment {
	GIT_ASKPASS: string;
	ELECTRON_RUN_AS_NODE?: string;
	VSCODE_GIT_GRAPH_ASKPASS_NODE?: string;
	VSCODE_GIT_GRAPH_ASKPASS_MAIN?: string;
	VSCODE_GIT_GRAPH_ASKPASS_HANDLE?: string;
}

export interface AskpassRequest {
	host: string;
	request: string;
}

export class AskpassManager extends Disposable {
	private ipcHandlePath: string;
	private server: http.Server;
	private enabled = true;

	constructor(logger?: Logger) {
		super();
		this.ipcHandlePath = getIPCHandlePath(getNonce());
		this.server = http.createServer((req, res) => this.onRequest(req, res));
		try {
			this.server.listen(this.ipcHandlePath);
			// `listen` fails asynchronously, so this handler (not the try/catch) is what sees a
			// bind failure — with `enabled` left true, git would be handed an askpass script that
			// cannot connect and every credential prompt would fail with git's raw error
			this.server.on('error', (err) => {
				this.enabled = false;
				logger?.logError?.('Askpass IPC server error (' + this.ipcHandlePath + '): ' + errorMessage(err));
			});
		} catch (err) {
			this.enabled = false;
			logger?.logError?.('Failed to start Askpass IPC server (' + this.ipcHandlePath + '): ' + errorMessage(err));
		}
		this.ensureScriptExecutable(path.join(__dirname, 'askpass.sh'), logger);
		this.ensureScriptExecutable(path.join(__dirname, 'askpass-empty.sh'), logger);

		this.registerDisposable(
			// Close the Askpass Server
			toDisposable(() => {
				try {
					this.server.close();
					if (process.platform !== 'win32') {
						fs.unlinkSync(this.ipcHandlePath);
					}
				} catch (e) { }
			})
		);
	}

	private ensureScriptExecutable(scriptPath: string, logger?: Logger): void {
		try {
			fs.chmodSync(scriptPath, 0o755);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | null)?.code;
			if (code !== 'ENOENT') {
				// On read-only filesystems (e.g. NixOS or system-wide extension installs), chmod fails
				// with EROFS/EACCES even when the VSIX already shipped the script with mode 0755.
				try {
					fs.accessSync(scriptPath, fs.constants.X_OK);
					return;
				} catch (_) { }
			}
			logger?.logError('Unable to make askpass script executable (' + scriptPath + '): ' + errorMessage(err));
		}
	}

	private onRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
		let reqData = '';
		req.setEncoding('utf8');
		req.on('data', (d) => reqData += d);
		req.on('end', () => {
			let data: AskpassRequest;
			try {
				data = JSON.parse(reqData) as AskpassRequest;
			} catch (e) {
				// Malformed request: respond with an error instead of crashing the server callback
				res.writeHead(400);
				res.end();
				return;
			}
			if (typeof data.request !== 'string' || typeof data.host !== 'string') {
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
		return this.enabled
			? {
				ELECTRON_RUN_AS_NODE: '1',
				GIT_ASKPASS: path.join(__dirname, 'askpass.sh'),
				VSCODE_GIT_GRAPH_ASKPASS_NODE: process.execPath,
				VSCODE_GIT_GRAPH_ASKPASS_MAIN: path.join(__dirname, 'askpassMain.js'),
				VSCODE_GIT_GRAPH_ASKPASS_HANDLE: this.ipcHandlePath
			}
			: {
				GIT_ASKPASS: path.join(__dirname, 'askpass-empty.sh')
			};
	}
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function getIPCHandlePath(nonce: string): string {
	if (process.platform === 'win32') {
		return '\\\\.\\pipe\\git-graph-askpass-' + nonce + '-sock';
	} else if (process.env['XDG_RUNTIME_DIR']) {
		return path.join(process.env['XDG_RUNTIME_DIR'] as string, 'git-graph-askpass-' + nonce + '.sock');
	} else {
		return path.join(os.tmpdir(), 'git-graph-askpass-' + nonce + '.sock');
	}
}
