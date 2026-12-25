/**
 * The automation-testing capability is a packaging variant, not a runtime setting: the default
 * build (the default, `npm run package`) ships WITHOUT it, the automation build
 * (`build-and-install.bat automation`, `npm run package:automation`) ships WITH it.
 *
 * This module is the shared mechanism both wrappers and scripts/package-platforms.mjs use:
 *   - withAutomationExcluded(task): moves out/automation/ and resources/automation/ aside for
 *     the duration of a vsce run, then restores them (the extension host never loads them in
 *     the default build — extension.ts/commands.ts gate their requires, and the view page
 *     tolerates the shim's absence).
 *   - withAutomationContributions(task): temporarily adds the automation contributions (the
 *     Run Automation Test command + editor-title button, and the nls titles) to package.json /
 *     package.nls.json / package.nls.zh-cn.json, then restores the originals.
 *
 * Both are self-healing: a leftover backup from a killed previous run is restored first.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

/** Directories whose absence defines the default (no-automation) build. */
const AUTOMATION_DIRS = ['out/automation', 'resources/automation'];
/** Files the automation build's contributions patch (restored from <file>.automation-bak). */
const CONTRIBUTION_FILES = ['package.json', 'package.nls.json', 'package.nls.zh-cn.json'];

const CONTRIBUTIONS = {
	command: {
		category: 'Git Graph RS',
		command: 'git-graph-rs.runAutomationTest',
		title: '%command.git-graph-rs.runAutomationTest.title%',
		icon: '$(beaker)',
		enablement: 'git-graph-rs:codiconsSupported'
	},
	menu: {
		command: 'git-graph-rs.runAutomationTest',
		when: 'activeWebviewPanelId == git-graph-rs && git-graph-rs:codiconsSupported',
		group: 'navigation'
	},
	nls: {
		'package.nls.json': {
			'command.git-graph-rs.runAutomationTest.title': 'Run Automation Test'
		},
		'package.nls.zh-cn.json': {
			'command.git-graph-rs.runAutomationTest.title': '运行自动化测试'
		}
	}
};

function backupPath(root, file) {
	return path.join(root, file + '.automation-bak');
}

/** Restore any backup a killed run left behind; returns TRUE when one existed. */
export function restoreLeftoverBackups(root = rootDir) {
	let restored = false;
	for (const file of CONTRIBUTION_FILES) {
		const bak = backupPath(root, file);
		if (fs.existsSync(bak)) {
			fs.copyFileSync(bak, path.join(root, file));
			fs.rmSync(bak, { force: true });
			restored = true;
		}
	}
	return restored;
}

function moveDir(source, target) {
	try {
		fs.renameSync(source, target);
	} catch (_) {
		// Cross-volume fallback: copy then remove.
		fs.cpSync(source, target, { recursive: true });
		fs.rmSync(source, { recursive: true, force: true });
	}
}

/** Run `task` with the automation modules absent from the working tree (restored after). */
export async function withAutomationExcluded(task, root = rootDir) {
	const stashRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-automation-stash-'));
	const stashed = [];
	let restored = false;
	const restore = () => {
		if (restored) return;
		restored = true;
		for (const { abs, aside } of stashed.reverse()) {
			if (fs.existsSync(abs)) {
				fs.rmSync(abs, { recursive: true, force: true });
			}
			if (fs.existsSync(aside)) {
				moveDir(aside, abs);
			}
		}
		fs.rmSync(stashRoot, { recursive: true, force: true });
	};
	const onSigInt = () => { restore(); process.exit(130); };
	const onSigTerm = () => { restore(); process.exit(143); };
	process.on('SIGINT', onSigInt);
	process.on('SIGTERM', onSigTerm);
	try {
		for (const dir of AUTOMATION_DIRS) {
			const abs = path.join(root, dir);
			if (fs.existsSync(abs)) {
				const aside = path.join(stashRoot, dir.replace(/\//g, '_'));
				moveDir(abs, aside);
				stashed.push({ abs, aside });
			}
		}
		return await task();
	} finally {
		process.off('SIGINT', onSigInt);
		process.off('SIGTERM', onSigTerm);
		restore();
	}
}

function applyContributions(root) {
	const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
	pkg.contributes.commands.push({ ...CONTRIBUTIONS.command });
	pkg.contributes.menus = pkg.contributes.menus ?? {};
	pkg.contributes.menus['editor/title'] = [
		...(pkg.contributes.menus['editor/title'] ?? []),
		{ ...CONTRIBUTIONS.menu }
	];
	fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg, null, '\t') + '\n');
	for (const [file, keys] of Object.entries(CONTRIBUTIONS.nls)) {
		const nls = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
		Object.assign(nls, keys);
		fs.writeFileSync(path.join(root, file), JSON.stringify(nls, null, '\t') + '\n');
	}
}

/** Run `task` with the automation contributions present in package.json / nls (restored after). */
export async function withAutomationContributions(task, root = rootDir) {
	restoreLeftoverBackups(root);
	let restored = false;
	const restore = () => {
		if (restored) return;
		restored = true;
		restoreLeftoverBackups(root);
	};
	const onSigInt = () => { restore(); process.exit(130); };
	const onSigTerm = () => { restore(); process.exit(143); };
	process.on('SIGINT', onSigInt);
	process.on('SIGTERM', onSigTerm);
	for (const file of CONTRIBUTION_FILES) {
		fs.copyFileSync(path.join(root, file), backupPath(root, file));
	}
	try {
		applyContributions(root);
		return await task();
	} finally {
		process.off('SIGINT', onSigInt);
		process.off('SIGTERM', onSigTerm);
		restore();
	}
}

/** Run vsce the same way on every OS (no shell shim dependence) with the given args. */
export function runVsce(args) {
	const vsceEntry = require.resolve('@vscode/vsce/vsce');
	const { execFileSync } = require('node:child_process');
	execFileSync(process.execPath, [vsceEntry, ...args], { cwd: rootDir, stdio: 'inherit' });
}
