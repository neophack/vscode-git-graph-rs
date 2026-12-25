/*---------------------------------------------------------------------------------------------
 *  This code is based on the askpass implementation in the Microsoft Visual Studio Code Git Extension
 *  https://github.com/microsoft/vscode/blob/473af338e1bd9ad4d9853933da1cd9d5d9e07dc9/extensions/git/src/askpass-main.ts,
 *  which has the following copyright notice & license:
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See ./licenses/LICENSE_MICROSOFT for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as http from 'http';

function fatal(err: any): void {
	console.error('Missing or invalid credentials.');
	console.error(err);
	process.exit(1);
}

function parsePrompt(prompt: string): { request: string; host: string } {
	const match = prompt.match(/^(.*?)\s+'([^']+)'\s*:?\s*$/);
	if (match) {
		return { request: match[1], host: match[2] };
	}
	return { request: prompt.trim(), host: '' };
}

function main(argv: string[]): void {
	let request: string;
	let host: string;
	if (argv.length === 3 && process.env['VSCODE_GIT_GRAPH_ASKPASS_RAW'] === '1') {
		const parsed = parsePrompt(argv[2]);
		request = parsed.request;
		host = parsed.host;
	} else if (argv.length === 4) {
		request = argv[2];
		host = argv[3].substring(1, argv[3].length - 2);
	} else {
		return fatal('Wrong number of arguments');
	}
	if (!process.env['VSCODE_GIT_GRAPH_ASKPASS_HANDLE']) return fatal('Missing handle');
	if (!process.env['VSCODE_GIT_GRAPH_ASKPASS_PIPE']) return fatal('Missing pipe');

	const output = process.env['VSCODE_GIT_GRAPH_ASKPASS_PIPE']!;
	const socketPath = process.env['VSCODE_GIT_GRAPH_ASKPASS_HANDLE']!;
	const token = process.env['VSCODE_GIT_GRAPH_ASKPASS_TOKEN'] || '';

	const headers: http.OutgoingHttpHeaders = { 'Content-Type': 'application/json' };
	if (token !== '') {
		headers['X-Askpass-Token'] = token;
	}

	const req = http.request({ socketPath, path: '/', method: 'POST', headers }, res => {
		res.on('error', () => fatal('Error in response'));
		if (res.statusCode !== 200) return fatal('Bad status code: ' + res.statusCode);

		let resData = '';
		res.setEncoding('utf8');
		res.on('data', (d) => resData += d);
		res.on('end', () => {
			try {
				const response = JSON.parse(resData);
				fs.writeFileSync(output, response + '\n');
			} catch (err) {
				return fatal('Error parsing response');
			}
			setTimeout(() => process.exit(0), 0);
		});
	});

	req.on('error', () => fatal('Error in request'));
	req.write(JSON.stringify({ request, host }));
	req.end();
}

main(process.argv);
