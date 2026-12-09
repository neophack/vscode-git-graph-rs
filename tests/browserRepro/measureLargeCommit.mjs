/* Real-browser (Chrome/Edge) memory / jank measurement for opening a commit whose details touch
 * thousands of files, against the REAL compiled webview bundle (media/out.min.js) in a REAL
 * layout engine. Run before AND after a rendering change to compare numbers.
 *
 * Measures, per scenario:
 *   - the Commit Details file list (tree / list mode, N files): DOM nodes under #cdvFiles,
 *     page-wide DOM Nodes metric, used JS heap, and the synchronous dispatch cost of the
 *     commitDetails response (the innerHTML render) as seen by the page's main thread;
 *   - the commit table with the CDV open: how many commit rows render once the table drops out
 *     of windowed rendering, at a given loaded-history size.
 *
 * Usage: node tests/browserRepro/measureLargeCommit.mjs [--keep]   (--keep: keep browser/server)
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';
import { Module } from 'node:module';
import puppeteer from 'puppeteer-core';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const keep = process.argv.includes('--keep');

/* config defaults come from the real config module, like browserRepro/generate.mjs does */
const vscodeStub = {
	Uri: { file: (p) => ({ fsPath: p, path: p }) },
	env: { language: 'en' },
	ViewColumn: { Active: 1, Beside: 2, One: 1, Two: 2 },
	window: { showWarningMessage: async () => undefined, showErrorMessage: async () => undefined },
	workspace: { getConfiguration: () => ({ get: (_s, d) => d, has: () => false, inspect: () => undefined, update: () => Promise.resolve() }) }
};
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
	if (request === 'vscode') return vscodeStub;
	return originalLoad.apply(this, arguments);
};
const { getConfig } = await import(pathToFileURL(rootDir + '/out/config.js'));
const { DEFAULT_REPO_STATE } = await import(pathToFileURL(rootDir + '/out/extensionState.js'));

const ROW_HEIGHT = 24;
const REPO = 'C:\\repo';
const configInstance = getConfig();
const settings = {};
for (const key of Object.getOwnPropertyNames(Object.getPrototypeOf(configInstance))) {
	if (key === 'constructor') continue;
	const value = configInstance[key];
	if (typeof value !== 'function') settings[key] = JSON.parse(JSON.stringify(value));
}
const config = { ...settings, commitOrdering: settings.commitOrder, mute: settings.muteCommits };
config.graph.rowHeight = ROW_HEIGHT;
config.fetchAvatars = false;
config.pullRequests.enabled = false;
config.showCommitBodyInline = false;
config.showBodyInline = false;

const mkHistory = (total) => {
	const h = (i) => 'c' + String(i).padStart(4, '0') + 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
	const history = [];
	for (let i = 0; i < total; i++) {
		history.push({
			hash: h(i), parents: i + 1 < total ? [h(i + 1)] : [],
			author: 'Author ' + i, email: 'author' + i + '@example.com',
			date: 1700000000 + (total - i) * 60, message: 'commit ' + i,
			heads: i === 0 ? ['main'] : [], tags: [], remotes: [], stash: null
		});
	}
	return { history, head: history[0].hash, h };
};
const history2000 = mkHistory(2000);

/* The page: stub host whose commitDetails response carries ?n= file changes; the view mode and
 * loaded-history size come from the query string so every scenario loads a fresh page. */
const hostScript = `
window.__state = { history: HISTORY_JSON, head: HEAD_JSON, nFiles: 0, remaining: null };
const state = window.__state;
const sent = [];
window.VSCODE_API = { getState: () => null, setState: () => {}, postMessage: (m) => { sent.push(m); } };
window.acquireVsCodeApi = () => window.VSCODE_API;
const params = new URLSearchParams(location.search);
const cfg = CONFIG_JSON;
const mode = params.get('mode') || 'tree';
cfg.commitDetailsView.fileViewType = mode === 'list' ? 2 : 1;
if (params.get('loc') === 'docked') cfg.commitDetailsView.location = 1; // DockedToBottom
window.initialState = { config: cfg, lastActiveRepo: REPO_JSON, loadViewTo: null,
	repos: { [REPO_JSON]: REPO_STATE_JSON }, loadRepoInfoRefreshId: 0, loadCommitsRefreshId: 0,
	backend: { platform: 'test', engineAvailable: true, engineVersion: 'test', gitCliAvailable: true, capabilities: [] } };
window.globalState = { alwaysAcceptCheckoutCommit: false, issueLinkingConfig: null, pushTagSkipRemoteCheck: false }; window.workspaceState = {};
const dispatchTimings = {};
const countsTimings = [];
window.__countsStats = () => ({ batches: countsTimings.length, totalMs: Math.round(countsTimings.reduce((a, b) => a + b, 0) * 10) / 10, maxMs: Math.round(Math.max(0, ...countsTimings) * 10) / 10 });
const dispatch = (message, tag) => { const t0 = performance.now(); window.dispatchEvent(new MessageEvent('message', { data: message })); dispatchTimings[tag || message.command] = performance.now() - t0; };
window.__dispatch = dispatch;
const mkCounts = (paths) => { const counts = {}; for (const p of paths) counts[p] = { additions: p.length % 97, deletions: p.length % 53 }; return counts; };
window.__respond = async function () {
	for (let round = 0; round < 30; round++) {
		const queue = sent.splice(0);
		for (const message of queue) {
			if (message.command === 'loadRepoInfo') {
				dispatch({ command: 'loadRepoInfo', refreshId: message.refreshId, branches: ['main'], head: state.head, remotes: [], stashes: [], isRepo: true, error: null, operationState: { type: null, conflictedFiles: [], progress: null } });
			} else if (message.command === 'loadCommits') {
				const commits = JSON.parse(JSON.stringify(state.history));
				dispatch({ command: 'loadCommits', refreshId: message.refreshId, commits, head: state.head, tags: [], moreCommitsAvailable: false, onlyFollowFirstParent: false, gerritStates: null, uncommittedPending: false, error: null, uncommittedCount: null });
			} else if (message.command === 'commitDetails') {
				const c = state.history.find((x) => x.hash === message.commitHash);
				const files = fileChangesOf(state.nFiles);
				dispatch({
					command: 'commitDetails', repo: REPO_JSON, error: null, avatar: null,
					codeReview: state.remaining === null ? null : { id: 'review0', lastActive: 0, lastViewedFile: null, remainingFiles: state.remaining },
					refresh: !!message.refresh,
					commitDetails: {
						hash: message.commitHash, parents: c ? c.parents : [],
						author: c ? c.author : 'Author', authorEmail: c ? c.email : '', authorDate: c ? c.date : 0,
						committer: c ? c.author : 'Author', committerEmail: c ? c.email : '', committerDate: c ? c.date : 0,
						signature: null, body: 'Body of ' + (c ? c.message : ''),
						fileChanges: files
					}
				}, message.refresh ? 'commitDetailsRefreshRender' : 'commitDetailsRender');
			} else if (message.command === 'commitFileCounts') {
				const t0 = performance.now();
				dispatch({ command: 'commitFileCounts', commitHash: message.commitHash, compareWithHash: message.compareWithHash, counts: mkCounts(message.paths) });
				countsTimings.push(performance.now() - t0);
			} else if (message.command === 'setRepoState' || message.command === 'loadConfig') {
				/* acknowledged; not part of the measured pipeline */
			}
		}
		if (sent.length === 0 && document.querySelectorAll('#commitTable tr.commit').length > 0) return;
		await new Promise((r) => setTimeout(r, 20));
	}
};
window.addEventListener('load', async () => { await window.__respond(); });
setInterval(() => { if (sent.length > 0) window.__respond(); }, 400);

window.__openCdv = async function (nFiles, commitMessage) {
	state.nFiles = nFiles;
	const row = Array.from(document.querySelectorAll('#commitTable tr.commit'))
		.find((r) => { const t = r.querySelector('.description .text'); return t !== null && t.textContent === commitMessage; });
	if (row === undefined) return { error: 'commit row not found' };
	row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
	await window.__respond();
	await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
	return { commitDetailsRenderMs: dispatchTimings.commitDetailsRender };
};

/* Open with a code review in progress over half the files: the tree build looks every file up
 * against the review's remaining list. */
window.__openCdvWithReview = async function (nFiles, commitMessage) {
	state.nFiles = nFiles;
	const files = fileChangesOf(nFiles);
	state.remaining = files.filter((_, i) => i % 2 === 0).map((f) => f.newFilePath);
	const open = await window.__openCdv(nFiles, commitMessage);
	state.remaining = null;
	return open;
};

/* A background-refresh re-render of the same open commit (same file changes, refresh=true):
 * the cost every auto-refresh / file-save pays while the Commit Details View stays open. */
window.__refreshCdvRender = function (commitMessage) {
	const row = Array.from(document.querySelectorAll('#commitTable tr.commit'))
		.find((r) => { const t = r.querySelector('.description .text'); return t !== null && t.textContent === commitMessage; });
	if (row === undefined) return { error: 'commit row not found' };
	const c = window.__state.history[0];
	window.__dispatch({
		command: 'commitDetails', repo: REPO_JSON, error: null, avatar: null, codeReview: null, refresh: true,
		commitDetails: {
			hash: c.hash, parents: c.parents, author: c.author, authorEmail: c.email, authorDate: c.date,
			committer: c.author, committerEmail: c.email, committerDate: c.date,
			signature: null, body: 'Body of ' + c.message, fileChanges: fileChangesOf(window.__state.nFiles)
		}
	}, 'commitDetailsRefreshRender');
	return { refreshRenderMs: dispatchTimings.commitDetailsRefreshRender };
};

/* Expand every folder, then let the line-counts batches drain; reports the expand-all render
 * cost and the per-batch DOM patching cost of the counts responses. */
window.__expandAllAndDrain = async function () {
	const t0 = performance.now();
	document.getElementById('cdvExpand').click();
	const expandMs = performance.now() - t0;
	const t1 = performance.now();
	let stats = window.__countsStats(), quiet = 0;
	while (quiet < 4) {
		await new Promise((r) => setTimeout(r, 400));
		const next = window.__countsStats();
		if (next.batches === stats.batches) quiet++; else { quiet = 0; stats = next; }
	}
	return { expandMs: Math.round(expandMs * 10) / 10, drainMs: Math.round((performance.now() - t1) * 10) / 10, counts: stats };
};
window.__cdvStats = function () {
	const files = document.getElementById('cdvFiles');
	return {
		open: document.getElementById('cdv') !== null,
		cdvNodes: files !== null ? files.getElementsByTagName('*').length : 0,
		fileRows: files !== null ? files.querySelectorAll('.fileTreeFileRecord').length : 0,
		folderRows: files !== null ? files.querySelectorAll('.fileTreeFolder').length : 0,
		commitRows: document.querySelectorAll('#commitTable tr.commit').length,
		windowed: document.getElementById('virtSpacerTop') !== null
	};
};
const fileChangesOf = (n) => Array.from({ length: n }, (_, i) => ({
	oldFilePath: 'dir' + (i % 60) + '/file' + i + '.ts', newFilePath: 'dir' + (i % 60) + '/file' + i + '.ts',
	type: 'M', additions: null, deletions: null
}));
`;

const mkHtml = ({ historyJson, headJson }) => `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1.0"><link rel="stylesheet" href="/media/out.min.css">
<style>
:root{
	--vscode-foreground:#cccccc;--vscode-descriptionForeground:#9d9d9d;--vscode-editor-background:#1e1e1e;--vscode-editor-foreground:#cccccc;
	--vscode-editorWidget-background:#252526;--vscode-editorWidget-foreground:#cccccc;--vscode-menu-background:#252526;--vscode-menu-foreground:#cccccc;
	--vscode-menu-selectionBackground:#04395e;--vscode-menu-selectionForeground:#cccccc;--vscode-menu-separatorBackground:#454545;
	--vscode-textLink-foreground:#3794ff;--vscode-button-background:#0e639c;--vscode-button-foreground:#ffffff;--vscode-focusBorder:#007fd4;
	--vscode-widget-shadow:rgba(0,0,0,0.36);--vscode-gitDecoration-addedResourceForeground:#81b88b;
	--vscode-gitDecoration-deletedResourceForeground:#c74e39;--vscode-gitDecoration-modifiedResourceForeground:#e2c08d;
	--vscode-gitDecoration-renamedResourceForeground:#73c991;
}
html,body{margin:0;padding:0;background-color:var(--vscode-editor-background)}#view{height:100vh}
</style></head><body>
<div id="view" tabindex="-1">
	<div id="headerRow">
		<div id="controls">
			<span id="repoControl"><span id="repoControlLabel" class="unselectable"></span><div id="repoDropdown" class="dropdown"></div></span>
			<span id="branchControl"><span id="branchControlLabel" class="unselectable"></span><div id="branchDropdown" class="dropdown"></div></span>
			<span id="authorControl"><span id="authorControlLabel" class="unselectable"></span><div id="authorDropdown" class="dropdown"></div></span>
			<label id="showRemoteBranchesControl"><input type="checkbox" id="showRemoteBranchesCheckbox" tabindex="-1"><span class="customCheckbox"></span><span id="showRemoteBranchesLabel"></span></label>
			<span id="controlBtns"><div id="currentBtn"></div><div id="findBtn"></div><div id="filterBtn"></div><div id="statisticsBtn"></div><div id="terminalBtn"></div><div id="settingsBtn"></div><div id="fetchBtn"></div><div id="refreshBtn"></div></span>
		</div>
		<div id="prStatus" style="display:none"></div>
		<div id="pinnedControls" style="display:none"></div>
	</div>
	<div id="conflictBanner" style="display:none"></div>
	<div id="content">
		<div id="commitGraph"></div>
		<div id="commitTable"></div>
	</div>
</div>
<div id="footer"></div>
<script>REPLACED_HOST</script>
<script src="/media/out.min.js"></script>
</body></html>`;

/* The two histories differ only in size; build one page per size and inline everything. */
const pageHtmlFor = (history) => {
	const host = hostScript
		.replace('HISTORY_JSON', JSON.stringify(history.history))
		.replace('HEAD_JSON', JSON.stringify(history.head))
		.replace('CONFIG_JSON', JSON.stringify(config))
		.replace(/REPO_JSON/g, JSON.stringify(REPO))
		.replace('REPO_STATE_JSON', JSON.stringify(DEFAULT_REPO_STATE));
	return mkHtml({}).replace('REPLACED_HOST', () => host);
};

const HISTORY_300 = mkHistory(300);
const PAGES = { 300: pageHtmlFor(HISTORY_300), 2000: pageHtmlFor(history2000) };
const pageMime = (p) => ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.map': 'application/json' }[p] || 'application/octet-stream');
const server = http.createServer((req, res) => {
	const urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
	if (urlPath === '/measure.html') {
		const size = new URL(req.url, 'http://localhost').searchParams.get('commits') === '2000' ? 2000 : 300;
		res.writeHead(200, { 'Content-Type': 'text/html' });
		res.end(PAGES[size]);
		return;
	}
	const file = path.join(rootDir, urlPath);
	if (!file.startsWith(rootDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
	res.writeHead(200, { 'Content-Type': pageMime(path.extname(file)) });
	fs.createReadStream(file).pipe(res);
});
const port = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

const BROWSERS = [
	process.env.CHROME_PATH,
	'C:/Users/nn/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe',
	'C:/Program Files/Google/Chrome/Application/chrome.exe',
	'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
	'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
	'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
].filter(Boolean);
const executablePath = BROWSERS.find((p) => fs.existsSync(p));
if (executablePath === undefined) { console.error('ERROR: no Chrome/Edge executable found'); server.close(); process.exit(1); }

const browser = await puppeteer.launch({ executablePath, headless: 'new', args: ['--window-size=1280,760'] });

const settle = (ms) => new Promise((r) => setTimeout(r, ms));
const metricsSnapshot = (page) => page.metrics().then((m) => ({ domNodes: Math.round(m.Nodes), jsHeapMB: Math.round((m.JSHeapUsedSize / 1024 / 1024) * 10) / 10, listeners: Math.round(m.JSEventListeners) }));
const openMeasurePage = async (commits, mode) => {
	const page = await browser.newPage();
	page.on('pageerror', (e) => console.log('PAGEERROR:', e.message));
	await page.goto(`http://127.0.0.1:${port}/measure.html?commits=${commits}${mode !== undefined ? '&mode=' + mode : ''}`, { waitUntil: 'load' });
	await page.waitForSelector('#commitTable tr.commit');
	await settle(500);
	return page;
};

const results = [];

/* --- file list scenarios: N files, tree / list mode --- */
for (const n of [1000, 3000, 5000]) {
	for (const mode of ['tree', 'list']) {
		const page = await openMeasurePage(300, mode);
		const before = await metricsSnapshot(page);
		const open = await page.evaluate((files) => window.__openCdv(files, 'commit 0'), n);
		const stats = await page.evaluate(() => window.__cdvStats());
		await settle(1200); // let the counts batches and any post-render layout settle
		const after = await metricsSnapshot(page);
		results.push({ scenario: `file list ${mode} N=${n}`, renderMs: Math.round((open.commitDetailsRenderMs || 0) * 10) / 10, cdvNodes: stats.cdvNodes, fileRows: stats.fileRows, folderRows: stats.folderRows, commitRows: stats.commitRows, domNodesBefore: before.domNodes, domNodes: after.domNodes, heapBeforeMB: before.jsHeapMB, heapMB: after.jsHeapMB });
		await page.close();
	}
}

/* --- code review scenarios: an active review makes the tree build look every file up against
 * the review's remaining files (createFileTree's per-file lookup) --- */
for (const n of [1000, 5000]) {
	const page = await openMeasurePage(300, 'tree');
	const open = await page.evaluate((files) => window.__openCdvWithReview(files, 'commit 0'), n);
	const stats = await page.evaluate(() => window.__cdvStats());
	results.push({ scenario: `tree N=${n} + code review`, renderMs: Math.round((open.commitDetailsRenderMs || 0) * 10) / 10, cdvNodes: stats.cdvNodes, fileRows: stats.fileRows, folderRows: stats.folderRows, commitRows: stats.commitRows, domNodesBefore: 0, domNodes: 0, heapBeforeMB: 0, heapMB: 0 });
	await page.close();
}

/* --- background refresh re-render of the same open commit (list mode): the cost every
 * auto-refresh pays while the Commit Details View stays open --- */
{
	const page = await openMeasurePage(300, 'list');
	await page.evaluate(() => window.__openCdv(3000, 'commit 0'));
	await settle(1200);
	const refresh = await page.evaluate(() => window.__refreshCdvRender('commit 0'));
	const stats = await page.evaluate(() => window.__cdvStats());
	results.push({ scenario: 'list N=3000 refresh render', renderMs: Math.round((refresh.refreshRenderMs || 0) * 10) / 10, cdvNodes: stats.cdvNodes, fileRows: stats.fileRows, folderRows: 0, commitRows: stats.commitRows, domNodesBefore: 0, domNodes: 0, heapBeforeMB: 0, heapMB: 0 });
	await page.close();
}

/* --- expand all, then the line-counts batches drain: the per-batch DOM patching cost over a
 * fully rendered tree --- */
for (const n of [1000, 3000]) {
	const page = await openMeasurePage(300, 'tree');
	await page.evaluate((files) => window.__openCdv(files, 'commit 0'), n);
	const drain = await page.evaluate(() => window.__expandAllAndDrain());
	const stats = await page.evaluate(() => window.__cdvStats());
	results.push({ scenario: `tree N=${n} expand-all + counts drain`, renderMs: drain.expandMs, cdvNodes: stats.cdvNodes, fileRows: stats.fileRows, folderRows: stats.folderRows, commitRows: stats.commitRows, domNodesBefore: 0, domNodes: 0, heapBeforeMB: 0, heapMB: 0, countsBatches: drain.counts.batches, countsTotalMs: drain.counts.totalMs, countsMaxMs: drain.counts.maxMs, drainMs: drain.drainMs });
	await page.close();
}

/* --- commit table scenario: 2000 commits loaded. Opening the CDV keeps the table windowed,
 * but a refresh while it is open re-renders the WHOLE loaded history (canVirtualize is false
 * while an INLINE expandedCommit is set) - the amplifier a file-save triggers on every cycle. --- */
{
	const page = await openMeasurePage(2000);
	const tableClosed = { ...(await page.evaluate(() => window.__cdvStats())), ...(await metricsSnapshot(page)) };
	const open2 = await page.evaluate(() => window.__openCdv(2, 'commit 0'));
	const tableOpen = await page.evaluate(() => window.__cdvStats());
	await settle(800);
	const tableOpenSettled = { ...(await page.evaluate(() => window.__cdvStats())), ...(await metricsSnapshot(page)) };
	results.push({ scenario: 'table 2000 commits, CDV closed', renderMs: 0, cdvNodes: 0, fileRows: 0, folderRows: 0, commitRows: tableClosed.commitRows, domNodesBefore: tableClosed.domNodes, domNodes: tableClosed.domNodes, heapBeforeMB: tableClosed.jsHeapMB, heapMB: tableClosed.jsHeapMB, windowed: tableClosed.windowed });
	results.push({ scenario: 'table 2000 commits, CDV open', renderMs: Math.round((open2.commitDetailsRenderMs || 0) * 10) / 10, cdvNodes: tableOpen.cdvNodes, fileRows: tableOpen.fileRows, folderRows: tableOpen.folderRows, commitRows: tableOpenSettled.commitRows, domNodesBefore: tableClosed.domNodes, domNodes: tableOpenSettled.domNodes, heapBeforeMB: tableClosed.jsHeapMB, heapMB: tableOpenSettled.jsHeapMB, windowed: tableOpenSettled.windowed });
	/* refresh with the CDV open: the table re-renders out of windowing */
	const refreshStats = await page.evaluate(async () => {
		window.__dispatch({ command: 'refresh' });
		const t0 = performance.now();
		await window.__respond();
		await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
		return { refreshMs: performance.now() - t0, ...window.__cdvStats() };
	});
	await settle(800);
	const refreshSettled = { ...(await page.evaluate(() => window.__cdvStats())), ...(await metricsSnapshot(page)) };
	results.push({ scenario: 'table 2000 commits, CDV open + refresh', renderMs: Math.round(refreshStats.refreshMs * 10) / 10, cdvNodes: refreshStats.cdvNodes, fileRows: refreshStats.fileRows, folderRows: refreshStats.folderRows, commitRows: refreshSettled.commitRows, domNodesBefore: tableOpenSettled.domNodes, domNodes: refreshSettled.domNodes, heapBeforeMB: tableOpenSettled.jsHeapMB, heapMB: refreshSettled.jsHeapMB, windowed: refreshSettled.windowed });
	/* a changed commit list while the CDV is open: renderedRange is dropped, the next render is
	 * FULL (canVirtualize is false while expandedCommit is set) and stays full until the CDV closes */
	const changedStats = await page.evaluate(async () => {
		const s = window.__state;
		const nc = { ...s.history[0], hash: 'new00aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', message: 'commit NEW', heads: ['main'] };
		s.history[0].heads = [];
		s.history = [nc, ...s.history];
		s.head = nc.hash;
		window.__dispatch({ command: 'refresh' });
		const t0 = performance.now();
		await window.__respond();
		await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
		return { refreshMs: performance.now() - t0, ...window.__cdvStats() };
	});
	await settle(800);
	const changedSettled = { ...(await page.evaluate(() => window.__cdvStats())), ...(await metricsSnapshot(page)) };
	results.push({ scenario: 'table 2000 commits, CDV open + changed list', renderMs: Math.round(changedStats.refreshMs * 10) / 10, cdvNodes: changedStats.cdvNodes, fileRows: changedStats.fileRows, folderRows: changedStats.folderRows, commitRows: changedSettled.commitRows, domNodesBefore: refreshSettled.domNodes, domNodes: changedSettled.domNodes, heapBeforeMB: refreshSettled.jsHeapMB, heapMB: changedSettled.jsHeapMB, windowed: changedSettled.windowed });
	await page.close();
}

/* --- same, but with the CDV DOCKED to the bottom: the table must stay windowed across a
 * changed-list refresh now (canVirtualize no longer bails on an open docked CDV) --- */
{
	const page = await browser.newPage();
	page.on('pageerror', (e) => console.log('PAGEERROR:', e.message));
	await page.goto(`http://127.0.0.1:${port}/measure.html?commits=2000&loc=docked`, { waitUntil: 'load' });
	await page.waitForSelector('#commitTable tr.commit');
	await settle(500);
	await page.evaluate(() => window.__openCdv(2, 'commit 0'));
	const dockedStats = await page.evaluate(async () => {
		const s = window.__state;
		const nc = { ...s.history[0], hash: 'new00aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', message: 'commit NEW', heads: ['main'] };
		s.history[0].heads = [];
		s.history = [nc, ...s.history];
		s.head = nc.hash;
		window.__dispatch({ command: 'refresh' });
		const t0 = performance.now();
		await window.__respond();
		await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
		return { refreshMs: performance.now() - t0, ...window.__cdvStats() };
	});
	await settle(800);
	const dockedSettled = { ...(await page.evaluate(() => window.__cdvStats())), ...(await metricsSnapshot(page)) };
	results.push({ scenario: 'table 2000 commits, DOCKED CDV open + changed list', renderMs: Math.round(dockedStats.refreshMs * 10) / 10, cdvNodes: dockedStats.cdvNodes, fileRows: dockedStats.fileRows, folderRows: dockedStats.folderRows, commitRows: dockedSettled.commitRows, domNodesBefore: 0, domNodes: dockedSettled.domNodes, heapBeforeMB: 0, heapMB: dockedSettled.jsHeapMB, windowed: dockedSettled.windowed });
	await page.close();
}

console.log('\n===== Large-commit open cost (real Chromium layout engine) =====');
for (const r of results) {
	console.log(`${r.scenario.padEnd(34)} render=${String(r.renderMs).padStart(6)}ms  cdvNodes=${String(r.cdvNodes).padStart(6)}  fileRows=${String(r.fileRows).padStart(5)}  folderRows=${String(r.folderRows).padStart(4)}  commitRows=${String(r.commitRows).padStart(5)}  pageDomNodes=${String(r.domNodes).padStart(7)}  heap=${String(r.heapMB).padStart(5)}MB` + (r.windowed !== undefined ? `  windowed=${r.windowed}` : '') + (r.countsBatches !== undefined ? `  countsBatches=${r.countsBatches} countsTotalMs=${r.countsTotalMs} countsMaxMs=${r.countsMaxMs} drainMs=${r.drainMs}` : ''));
}
console.log('(heap is used JS heap after a 1.2s settle, same-page before-value in the driver output above; numbers are comparable run-to-run, not absolute)');

if (!keep) { await browser.close(); server.close(); }
process.exit(0);
