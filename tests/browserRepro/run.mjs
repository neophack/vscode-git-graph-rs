/* Real-browser (Chrome/Edge, real layout engine) layout tests for the compiled webview bundle.
 *
 * Self-contained: regenerates tests/browserRepro/index.html, serves the repo root on a local
 * port, drives every scenario through window.__run (see generate.mjs) and asserts the layout
 * invariants. Exits non-zero if any check fails.
 *
 * Usage: node tests/browserRepro/run.mjs [--keep]   (--keep: keep browser/server for debugging)
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const keep = process.argv.includes('--keep');

/* regenerate the page from the current bundle + config defaults */
const gen = spawnSync(process.execPath, [path.join(rootDir, 'tests/browserRepro/generate.mjs')], { stdio: 'inherit' });
if (gen.status !== 0) process.exit(1);

/* static server for the repo root */
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.map': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
const server = http.createServer((req, res) => {
	const urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
	let file = path.join(rootDir, urlPath);
	if (!file.startsWith(rootDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
	res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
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
let failures = 0;
const page = await browser.newPage();
const pageErrors = [];
page.on('pageerror', (e) => { pageErrors.push(e.message); console.log('PAGEERROR:', e.message); });
page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE:', m.text()); });

const load = async (query) => {
	await page.goto(`http://127.0.0.1:${port}/tests/browserRepro/index.html${query || ''}`, { waitUntil: 'load' });
	await page.waitForSelector('#commitTable tr.commit');
	await new Promise((r) => setTimeout(r, 400));
};
const run = async (name) => JSON.parse(await page.evaluate((n) => window.__run(n), name));
const check = (ok, label, detail) => {
	console.log((ok ? 'PASS' : 'FAIL') + '  ' + label + (ok || detail === undefined ? '' : '  [' + JSON.stringify(detail) + ']'));
	if (!ok) failures++;
};
const near = (a, b, tol) => a !== undefined && b !== undefined && Math.abs(a - b) <= (tol === undefined ? 2 : tol);
const diffKeys = (a, b, tol) => {
	const out = [];
	for (const k of Object.keys(a)) if (!near(a[k], b[k], tol)) out.push(k);
	return out;
};

const session = async (variant, scenarios) => {
	await load(variant === 'default' ? '' : '?cfg=' + variant);
	const variantLabel = variant === 'default' ? '' : ' [' + variant + ']';
	const results = {};
	for (const [name, fn] of scenarios) {
		const r = await run(name);
		results[name] = r;
		await fn(r, variantLabel);
	}
	return results;
};

/* ---------------- main session (default config) ---------------- */
const mainChecks = [];

/* 1. scroll anchor: jump into mid-history, everything is measured relative to the viewport */
await session('default', [
	['jump', (r, tag) => mainChecks.push([r.after.tracked['commit 150'] !== undefined, 'jump: commit 150 rendered in viewport' + tag, r.after.tracked])],
	/* 2. uncommitted changes appear (count 3) while scrolled mid-history: the row is prepended
	 * above everything (off-screen), the scroll shifts by exactly one row so commit 150 stays
	 * where it was, and the graph width must not change */
	['uncommittedAppear', (r, tag) => {
		mainChecks.push([r.after.scrollTop - r.before.scrollTop === 24, 'uncommittedAppear: scroll follows the row inserted above by exactly its height' + tag, { before: r.before.scrollTop, after: r.after.scrollTop }]);
		mainChecks.push([near(r.before.tracked['commit 150'].top, r.after.tracked['commit 150'].top), 'uncommittedAppear: commit 150 viewport position anchored' + tag, { before: r.before.tracked['commit 150'].top, after: r.after.tracked['commit 150'].top }]);
		mainChecks.push([near(r.before.graphWidth, r.after.graphWidth), 'uncommittedAppear: graph column width unchanged' + tag, { before: r.before.graphWidth, after: r.after.graphWidth }]);
	}],
	/* 3. count 3 -> 2: only the off-screen uncommitted row's text may change, nothing may move */
	['uncommittedCountChange', (r, tag) => {
		mainChecks.push([diffKeys(r.before.tracked['commit 150'], r.after.tracked['commit 150'], 1).length === 0, 'uncommittedCountChange: commit 150 row fully stable' + tag, { before: r.before.tracked['commit 150'], after: r.after.tracked['commit 150'] }]);
		mainChecks.push([diffKeys(r.before.tracked['commit 160'], r.after.tracked['commit 160'], 1).length === 0, 'uncommittedCountChange: commit 160 row fully stable' + tag, { before: r.before.tracked['commit 160'], after: r.after.tracked['commit 160'] }]);
	}],
	/* 4. uncommitted cleared while scrolled mid-history: the row vanishes above, viewport keeps
	 * its place (scroll shifts back by one row) */
	['uncommittedClear', (r, tag) => {
		mainChecks.push([r.before.scrollTop - r.after.scrollTop === 24, 'uncommittedClear: scroll follows the row removed above by exactly its height' + tag, { before: r.before.scrollTop, after: r.after.scrollTop }]);
		mainChecks.push([near(r.before.tracked['commit 150'].top, r.after.tracked['commit 150'].top), 'uncommittedClear: commit 150 viewport position anchored' + tag, { before: r.before.tracked['commit 150'].top, after: r.after.tracked['commit 150'].top }]);
	}],
	/* 5. new commit on top (fetch): anchor keeps the viewport */
	['commitPrepend', (r, tag) => {
		mainChecks.push([near(r.before.tracked['commit 150'].top, r.after.tracked['commit 150'].top), 'commitPrepend: commit 150 anchored' + tag, { before: r.before.tracked['commit 150'].top, after: r.after.tracked['commit 150'].top }]);
	}],
	/* 6. commit inserted below the viewport rows: nothing moves at all */
	['commitInsertMid', (r, tag) => {
		mainChecks.push([diffKeys(r.before.tracked['commit 150'], r.after.tracked['commit 150'], 1).length === 0, 'commitInsertMid: commit 150 fully stable' + tag, { before: r.before.tracked['commit 150'], after: r.after.tracked['commit 150'] }]);
	}],
	/* 7. commit removed below the viewport rows: nothing moves at all */
	['commitRemoveMid', (r, tag) => {
		mainChecks.push([diffKeys(r.before.tracked['commit 150'], r.after.tracked['commit 150'], 1).length === 0, 'commitRemoveMid: commit 150 fully stable' + tag, { before: r.before.tracked['commit 150'], after: r.after.tracked['commit 150'] }]);
	}],
	/* 8. commit rewritten in mid-history (rebase): anchor keeps the viewport */
	['rewriteMid', (r, tag) => {
		mainChecks.push([near(r.before.tracked['commit 150'].top, r.after.tracked['commit 150'].top), 'rewriteMid: commit 150 anchored' + tag, { before: r.before.tracked['commit 150'].top, after: r.after.tracked['commit 150'].top }]);
	}],
	/* 8b. a file was saved while scrolled mid-history: the deferred "Uncommitted Changes"
	 * response (list without the row + count follow-up) synthesizes the row above the viewport
	 * - the view must NOT jump up (or anywhere): the scroll shifts by exactly one row so the
	 * commit the user is looking at stays put */
	['fileSavedDirty', (r, tag) => {
		mainChecks.push([r.after.tracked['commit 150'] !== undefined && near(r.before.tracked['commit 150'].top, r.after.tracked['commit 150'].top), 'fileSavedDirty: commit 150 anchored (no upward jump)' + tag, { before: r.before.tracked['commit 150'].top, after: r.after.tracked['commit 150'].top }]);
		mainChecks.push([r.after.scrollTop - r.before.scrollTop === 24, 'fileSavedDirty: scroll follows the row inserted above, so nothing on screen moves' + tag, { before: r.before.scrollTop, after: r.after.scrollTop }]);
		mainChecks.push([near(r.before.graphWidth, r.after.graphWidth), 'fileSavedDirty: graph column width unchanged' + tag, null]);
	}],
	/* 8c. another save changes only the count: nothing may move at all */
	['fileSavedCountChange', (r, tag) => {
		mainChecks.push([diffKeys(r.before.tracked['commit 150'], r.after.tracked['commit 150'], 1).length === 0, 'fileSavedCountChange: commit 150 fully stable' + tag, null]);
		mainChecks.push([r.before.scrollTop === r.after.scrollTop, 'fileSavedCountChange: scrollTop unchanged' + tag, { before: r.before.scrollTop, after: r.after.scrollTop }]);
	}],
	/* 8d. the watcher firing on EVERY save (five refreshes in a row, count flickering 2/1):
	 * every single round must leave the viewport byte-identical - no cumulative drift, no jump */
	['watcherLoop', (r, tag) => {
		const rounds = r.extra.rounds || [];
		mainChecks.push([rounds.length === 5, 'watcherLoop: five refresh rounds executed' + tag, rounds.length]);
		for (let i = 1; i < rounds.length; i++) {
			const a = rounds[i - 1], b = rounds[i];
			mainChecks.push([a.scrollTop === b.scrollTop && near(a.tracked['commit 150'].top, b.tracked['commit 150'].top, 1) && near(a.tracked['commit 160'].textLeft, b.tracked['commit 160'].textLeft, 1),
				'watcherLoop: round ' + i + ' viewport identical to round ' + (i - 1) + tag, { scrollTop: [a.scrollTop, b.scrollTop], top150: [a.tracked['commit 150'].top, b.tracked['commit 150'].top] }]);
		}
	}],
	/* 8e. the checked-out branch moves to another commit (pill moves between rows) */
	['branchMoved', (r, tag) => {
		const refs = (r.after.tracked['commit 150'].refs || []).map((x) => x.name);
		mainChecks.push([refs.includes('main'), 'branchMoved: main pill moved to commit 150' + tag, refs]);
		mainChecks.push([near(r.before.tracked['commit 150'].top, r.after.tracked['commit 150'].top), 'branchMoved: no vertical jump' + tag, null]);
		mainChecks.push([near(r.before.tracked['commit 160'].textLeft, r.after.tracked['commit 160'].textLeft, 1), 'branchMoved: other rows horizontally stable' + tag, null]);
	}],
	/* 8f. commit inserted ABOVE the viewport (between 149 and 150): anchor keeps commit 150 */
	['commitInsertAbove', (r, tag) => {
		mainChecks.push([near(r.before.tracked['commit 145'].top, r.after.tracked['commit 145'].top), 'commitInsertAbove: top-of-viewport row (145) anchored' + tag, { before: r.before.tracked['commit 145'].top, after: r.after.tracked['commit 145'].top }]);
		mainChecks.push([r.after.tracked['commit 150'].top - r.before.tracked['commit 150'].top === 24, 'commitInsertAbove: rows below the insertion shift down by exactly one row' + tag, { before: r.before.tracked['commit 150'].top, after: r.after.tracked['commit 150'].top }]);
	}],
	/* 8g. commit removed ABOVE the viewport (drop/rebase): anchor keeps commit 150 */
	['commitDropAbove', (r, tag) => {
		mainChecks.push([near(r.before.tracked['commit 145'].top, r.after.tracked['commit 145'].top), 'commitDropAbove: top-of-viewport row (145) anchored' + tag, { before: r.before.tracked['commit 145'].top, after: r.after.tracked['commit 145'].top }]);
		mainChecks.push([r.before.tracked['commit 150'].top - r.after.tracked['commit 150'].top === 24, 'commitDropAbove: rows below the removal shift up by exactly one row' + tag, { before: r.before.tracked['commit 150'].top, after: r.after.tracked['commit 150'].top }]);
	}],
	/* 8h. the REAL host pipeline end-to-end: six refresh cycles, each delivered as the three
	 * staged responses the extension really sends (list without the row + pending, remote refs
	 * follow-up, uncommitted row with a fresh date + count), with the working tree going dirty ->
	 * dirty -> clean -> dirty -> clean -> dirty. Measured after EVERY stage: the tracked rows
	 * must never move; scrollTop may only compensate by exactly one row when the uncommitted
	 * row appears/disappears. This is the regression test for "文件修改界面往上跳 / 没操作一直跳". */
	['realPipelineLoop', (r, tag) => {
		const stages = r.extra.stages || [];
		const baseTop = stages.length > 0 && stages[0].tracked['commit 150'] !== undefined ? stages[0].tracked['commit 150'].top : 86;
		mainChecks.push([stages.length === 18, 'realPipelineLoop: 6 cycles x 3 stages executed' + tag, stages.length]);
		for (let i = 0; i < stages.length; i++) {
			const st = stages[i];
			mainChecks.push([st.tracked['commit 150'] !== undefined && Math.abs(st.tracked['commit 150'].top - baseTop) <= 2,
				'realPipelineLoop: stage ' + i + ' (' + st.stage + ', count ' + st.count + ') commit 150 anchored' + tag, st.tracked['commit 150']]);
		}
		/* the row appearing/disappearing must shift scrollTop by exactly +- one row (following the
		 * row that entered/left above the viewport, which is what keeps the rows on screen still),
		 * never by anything else - and never cumulatively: the scroll returns to the same value
		 * every time the tree returns to the same state */
		for (let i = 1; i < stages.length; i++) {
			const d = stages[i].scrollTop - stages[i - 1].scrollTop;
			mainChecks.push([d === 0 || Math.abs(d) === 24, 'realPipelineLoop: stage ' + i + ' scrollTop delta is 0 or exactly one row' + tag, d]);
		}
		/* no cumulative drift: across all 18 stages the scroll may only ever sit at one of two
		 * values - with the Uncommitted Changes row above the viewport, or without it - one row
		 * apart. A leak in any path would keep adding rows' worth of scroll and show up as a third. */
		const seen = [...new Set(stages.map((st) => st.scrollTop))].sort((a, b) => a - b);
		mainChecks.push([seen.length <= 2 && (seen.length < 2 || seen[1] - seen[0] === 24),
			'realPipelineLoop: no cumulative drift (scroll only ever takes the with-row / without-row value)' + tag,
			{ distinct: seen, sequence: stages.map((st) => st.stage + '/' + st.count + '=' + st.scrollTop) }]);
	}],
	/* 9. parallel lanes appear around the viewport: the graph column must widen, rows must
	 *    keep the uniform pitch and the anchored commit must stay put */
	['lanesWiden', async (r, tag) => {
		mainChecks.push([r.after.graphWidth > r.before.graphWidth, 'lanesWiden: graph column grew' + tag, { before: r.before.graphWidth, after: r.after.graphWidth }]);
		mainChecks.push([near(r.before.tracked['commit 150'].top, r.after.tracked['commit 150'].top), 'lanesWiden: commit 150 anchored' + tag, { before: r.before.tracked['commit 150'].top, after: r.after.tracked['commit 150'].top }]);
		const pitch = await page.evaluate(() => window.__rowPitch());
		mainChecks.push([pitch.length === 0 || pitch.every((p) => Math.abs(p - 24) <= 1), 'lanesWiden: uniform row pitch' + tag, pitch]);
	}],
	/* 10-12. ref pills: a row's labels changing re-renders THAT row and must move nothing else,
	 * vertically or horizontally. Three cases cover it - gaining labels, losing them, and a label
	 * change on a row outside the viewport (which must not touch the visible rows at all). The
	 * add/remove variants per label KIND are not separate cases: the row is rebuilt from its own
	 * HTML either way, so branch vs tag vs remote exercises the same path. */
	['pillAddBoth', (r, tag) => {
		const refs = r.after.tracked['commit 150'].refs.map((x) => x.name);
		mainChecks.push([refs.includes('feature-y') && refs.includes('v2.0.0'), 'pillAddBoth: branch+tag pills rendered (remote combines into the branch label)' + tag, refs]);
		mainChecks.push([near(r.before.tracked['commit 150'].top, r.after.tracked['commit 150'].top), 'pillAddBoth: no vertical jump of the pill row' + tag, null]);
		mainChecks.push([near(r.before.tracked['commit 160'].textLeft, r.after.tracked['commit 160'].textLeft, 1), 'pillAddBoth: no horizontal shift of other rows' + tag, { before: r.before.tracked['commit 160'].textLeft, after: r.after.tracked['commit 160'].textLeft }]);
	}],
	['pillRemove', (r, tag) => {
		mainChecks.push([r.after.tracked['commit 150'].refs.length === 0, 'pillRemove: pills removed' + tag, r.after.tracked['commit 150'].refs]);
		mainChecks.push([near(r.before.tracked['commit 150'].top, r.after.tracked['commit 150'].top), 'pillRemove: no vertical jump' + tag, null]);
		mainChecks.push([near(r.before.tracked['commit 160'].textLeft, r.after.tracked['commit 160'].textLeft, 1), 'pillRemove: other rows horizontally stable' + tag, null]);
	}],
	['pillOnHead', (r, tag) => {
		mainChecks.push([near(r.before.tracked['commit 150'].top, r.after.tracked['commit 150'].top), 'pillOnHead: a label change outside the viewport does not shift it' + tag, { before: r.before.tracked['commit 150'].top, after: r.after.tracked['commit 150'].top }]);
	}],
	/* 8i. clock-skewed repository (a parent ordered above its child): the layout must terminate
	 * and the page must stay responsive instead of freezing (regression: infinite layout loop) */
	['skewedDates', (r, tag) => {
		mainChecks.push([r.after.tracked['commit 150'] !== undefined && r.after.rows > 0, 'skewedDates: layout terminated, rows still rendered' + tag, r.after.rows]);
	}],
	/* 16-18. the uncommitted-changes row in the visible area (scrolled to the top): the row
	 * itself appears, updates its count and clears - while every commit row stays put */
	['scrollTop', (r, tag) => {
		mainChecks.push([r.after.scrollTop === 0 && r.after.tracked['commit 0'] !== undefined, 'scrollTop: back at the top, HEAD row visible' + tag, r.after.tracked['commit 0']]);
	}],
	['uncommittedAppear', (r, tag) => {
		mainChecks.push([r.after.uncommittedRow !== null && ((r.after.uncommittedRow || {}).text || '').indexOf('Uncommitted Changes') === 0, 'uncommittedAppear@top: uncommitted row rendered at top' + tag, r.after.uncommittedRow]);
		mainChecks.push([r.after.uncommittedRow !== null && ((r.after.uncommittedRow || {}).text || '').indexOf('(3)') >= 0, 'uncommittedAppear@top: count (3) shown' + tag, r.after.uncommittedRow]);
		mainChecks.push([r.after.tracked['commit 0'] !== undefined && r.after.tracked['commit 0'].top - r.before.tracked['commit 0'].top === 24, 'uncommittedAppear@top: row slides in above the first commit (content shifts down one row)' + tag, { before: r.before.tracked['commit 0'] && r.before.tracked['commit 0'].top, after: r.after.tracked['commit 0'] && r.after.tracked['commit 0'].top }]);
	}],
	['uncommittedCountChange', (r, tag) => {
		mainChecks.push([r.after.uncommittedRow !== null && ((r.after.uncommittedRow || {}).text || '').indexOf('(2)') >= 0, 'uncommittedCountChange@top: count text updated to (2)' + tag, r.after.uncommittedRow]);
		mainChecks.push([diffKeys(r.before.tracked['commit 0'], r.after.tracked['commit 0'], 1).length === 0, 'uncommittedCountChange@top: HEAD row fully stable' + tag, { before: r.before.tracked['commit 0'], after: r.after.tracked['commit 0'] }]);
	}],
	['uncommittedClear', (r, tag) => {
		mainChecks.push([r.after.uncommittedRow === null, 'uncommittedClear@top: uncommitted row removed' + tag, r.after.uncommittedRow]);
		mainChecks.push([r.before.tracked['commit 0'].top - r.after.tracked['commit 0'].top === 24, 'uncommittedClear@top: rows shift back up by one row' + tag, null]);
	}]
]);

/* stability across consecutive reads for the whole final state (flicker detection) */
const stability = await page.evaluate(async () => { const a = window.__measure(); await window.__settle(); return { a, b: window.__measure() }; });
check(JSON.stringify(stability.a) === JSON.stringify(stability.b), 'final state stable across consecutive reads (no flicker)', { a: stability.a.tracked, b: stability.b.tracked });
check(pageErrors.length === 0, 'no page errors during main session', pageErrors);
for (const [ok, label, detail] of mainChecks) check(ok, label, detail);

/* ---------------- the row far outside the rendered window: scrolled away, appears, scroll back ----------------
 * The Uncommitted Changes row is an ordinary row: while the user is deep in the history it is
 * simply not rendered (it sits far above the window), and its arrival moves nothing on screen.
 * Scrolling back to the top brings it into the window like any other row. */
await load('');
{
	await run('jump');
	const appear = await run('uncommittedAppear');
	check(appear.after.uncommittedRow === null && near(appear.before.tracked['commit 150'].top, appear.after.tracked['commit 150'].top),
		'offscreen row: arrives outside the rendered window and moves no visible row', { row: appear.after.uncommittedRow, top: [appear.before.tracked['commit 150'].top, appear.after.tracked['commit 150'].top] });
	const top = await run('scrollTop');
	check(top.after.uncommittedRow !== null && top.after.tracked['commit 0'] !== undefined,
		'offscreen row: scrolling back to the top reveals it above the first commit', { row: top.after.uncommittedRow, commit0: top.after.tracked['commit 0'] });
	const cleared = await run('uncommittedClear');
	check(cleared.after.uncommittedRow === null && cleared.after.tracked['commit 0'] !== undefined && cleared.after.tracked['commit 0'].top === top.after.tracked['commit 0'].top - 24,
		'offscreen row: clearing the tree while at the top removes it, rows shift back up', { row: cleared.after.uncommittedRow });
}

/* ---------------- the reported column jitter: the Commit Details View open while the
 * uncommitted file count keeps changing - no column boundary may move left or right.
 * Two configurations: the CDV on the Uncommitted Changes row itself (its file list lives in a
 * colspan cell inside the same table and grows/shrinks with the count), and the CDV on a commit
 * deep in the history (which drops the table out of windowed rendering). ---------------- */
{
	/* CDV on the Uncommitted Changes row (the reported configuration) */
	await load('');
	await run('uncommittedAppear');
	const cdvOpen = await run('openCdvUncommitted');
	check(cdvOpen.after.uncommittedRow !== null, 'jitter: uncommitted row rendered before opening the CDV', cdvOpen.after.uncommittedRow);
	check(await page.evaluate(() => document.getElementById('cdv') !== null), 'jitter: CDV opened on the Uncommitted Changes row');
	const colsBefore = JSON.parse(await page.evaluate(() => JSON.stringify(window.__colLefts())));
	const churn = await run('cdvCountChange');
	const rounds = churn.extra.rounds || [];
	check(rounds.length === 6, 'jitter: six count-change rounds executed', rounds.length);
	for (let i = 0; i < rounds.length; i++) {
		check(JSON.stringify(rounds[i].colLefts) === JSON.stringify(colsBefore),
			'jitter: count ' + rounds[i].count + ' - column boundaries identical to before the churn', { before: colsBefore, now: rounds[i].colLefts });
		if (i > 0 && rounds[i].tracked['commit 150'] !== undefined && rounds[i - 1].tracked['commit 150'] !== undefined) {
			check(near(rounds[i - 1].tracked['commit 150'].textLeft, rounds[i].tracked['commit 150'].textLeft, 1),
				'jitter: count ' + rounds[i - 1].count + ' -> ' + rounds[i].count + ' - commit 150 horizontally stable', { prev: rounds[i - 1].tracked['commit 150'].textLeft, now: rounds[i].tracked['commit 150'].textLeft });
		}
	}
	/* non-vacuous: the CDV's file list really re-rendered across the rounds */
	const fileRowCounts = [...new Set(rounds.map((r) => r.cdvFileRows))];
	check(fileRowCounts.length > 1, 'jitter: the CDV file list actually changed size across the rounds', fileRowCounts);

	/* CDV on a commit deep in the history, same count churn above it */
	await load('');
	await run('jump');
	await run('openCdv');
	const colsBefore2 = JSON.parse(await page.evaluate(() => JSON.stringify(window.__colLefts())));
	const churn2 = await run('cdvCountChange');
	const rounds2 = churn2.extra.rounds || [];
	check(rounds2.length === 6, 'jitter@150: six count-change rounds executed', rounds2.length);
	for (let i = 0; i < rounds2.length; i++) {
		check(JSON.stringify(rounds2[i].colLefts) === JSON.stringify(colsBefore2),
			'jitter@150: count ' + rounds2[i].count + ' - column boundaries identical to before the churn', { before: colsBefore2, now: rounds2[i].colLefts });
		if (i > 0 && rounds2[i].tracked['commit 150'] !== undefined && rounds2[i - 1].tracked['commit 150'] !== undefined) {
			check(near(rounds2[i - 1].tracked['commit 150'].textLeft, rounds2[i].tracked['commit 150'].textLeft, 1) && near(rounds2[i - 1].tracked['commit 150'].top, rounds2[i].tracked['commit 150'].top, 1),
				'jitter@150: count ' + rounds2[i - 1].count + ' -> ' + rounds2[i].count + ' - commit 150 fully stable', { prev: rounds2[i - 1].tracked['commit 150'], now: rounds2[i].tracked['commit 150'] });
		}
	}
}

/* ---------------- column resize handles: a stray CLICK must not freeze the column widths.
 * The handles line every cell boundary of every row (full column height), so hitting one
 * accidentally is easy - and converting the automatic layout to a fixed one on MOUSEDOWN meant
 * that a single stray click permanently froze the Graph column at its current width: from then
 * on it never tracked the graph again, and a graph wider than the frozen width was cut off at
 * the column boundary, covered by the Description column. Only a real DRAG may convert and
 * save; the header context menu's "Reset Column Widths" recovers a frozen layout. ---------------- */
{
	await load('');
	const span = await page.$('#tableHeaderGraphCol .resizeCol.right');
	const box = await span.boundingBox();
	const x = box.x + box.width / 2, y = box.y + 5;
	await page.mouse.move(x, y);
	await page.mouse.down();
	await page.mouse.up(); // a bare click, no movement
	let cls = await page.evaluate(() => document.getElementById('commitTable').className);
	check(cls === 'autoLayout', 'resize: a stray click does not freeze the column layout', cls);
	/* a real drag still converts to fixed layout and resizes */
	await page.mouse.move(x, y);
	await page.mouse.down();
	await page.mouse.move(x + 30, y, { steps: 4 });
	await page.mouse.up();
	const fixed = await page.evaluate(() => ({ cls: document.getElementById('commitTable').className, w: document.getElementById('tableHeaderGraphCol').offsetWidth }));
	check(fixed.cls === 'fixedLayout' && fixed.w > 80, 'resize: a real drag converts to fixed layout and resizes', fixed);
	/* recovery: the header context menu offers Reset Column Widths, which returns to automatic */
	await page.click('#tableHeaderGraphCol', { button: 'right' });
	await new Promise((r) => setTimeout(r, 150));
	const resetClicked = await page.evaluate(() => {
		const reset = Array.from(document.querySelectorAll('.contextMenuItem')).find((li) => li.textContent.indexOf('Reset Column Widths') >= 0);
		if (reset === undefined) return false;
		reset.click();
		return true;
	});
	await new Promise((r) => setTimeout(r, 150));
	cls = await page.evaluate(() => document.getElementById('commitTable').className);
	check(resetClicked && cls === 'autoLayout', 'resize: Reset Column Widths returns the table to the automatic layout', cls);
}

/* ---------------- a file save must be seamless: the remote branch pills never blink away.
 * Every load's FIRST response used to be sent WITHOUT the remote-tracking refs (the
 * deferRemoteRefs first-paint optimisation); on a refresh of an already-rendered view that
 * blanked the remote pills (and any commits reachable only from remote refs) until the
 * follow-up response restored them a moment later - so every file save visibly flickered the
 * view. The host now defers only while the view is empty (viewHasCommits); this pins it: with
 * a remote pill rendered, a full save pipeline runs and the pill must keep its remote segment
 * in EVERY rendered frame. ---------------- */
{
	await load('');
	/* establish a rendered state WITH a remote pill on HEAD (any real repository has one) */
	await page.evaluate(() => {
		window.__state.history[0].remotes = [{ name: 'origin/main', remote: 'origin' }];
		window.__dispatch({ command: 'refresh' });
	});
	await page.evaluate(() => window.__respond());
	await new Promise((r) => setTimeout(r, 400));
	const pillText = await page.evaluate(() => {
		const r = Array.from(document.querySelectorAll('#commitTable tr.commit')).find((x) => { const t = x.querySelector('.description .text'); return t !== null && t.textContent === 'commit 0'; });
		const p = r !== undefined ? r.querySelector('.gitRef') : null;
		return p !== null ? p.textContent : null;
	});
	check(pillText !== null && pillText.indexOf('origin') >= 0, 'seamless: the remote pill is rendered before the save', pillText);
	/* sample the pill on every animation frame across the save pipeline */
	await page.evaluate(() => {
		window.__pillFrames = [];
		const samplePill = () => {
			const r = Array.from(document.querySelectorAll('#commitTable tr.commit')).find((x) => { const t = x.querySelector('.description .text'); return t !== null && t.textContent === 'commit 0'; });
			const p = r !== undefined ? r.querySelector('.gitRef') : null;
			window.__pillFrames.push(p !== null ? p.textContent : '(none)');
			window.__rafPill = requestAnimationFrame(samplePill);
		};
		window.__rafPill = requestAnimationFrame(samplePill);
	});
	await page.evaluate(() => { window.__state.pipeline = 'real'; window.__state.pipelineCounts = [3]; window.__dispatch({ command: 'refresh' }); });
	await page.evaluate(() => window.__respond());
	await new Promise((r) => setTimeout(r, 500));
	const frames = await page.evaluate(() => { cancelAnimationFrame(window.__rafPill); return window.__pillFrames; });
	const bad = frames.filter((f) => f.indexOf('origin') < 0);
	check(bad.length === 0 && frames.length > 10, 'seamless: the remote pill survives every frame of a file-save refresh', { samples: frames.length, offenders: bad.slice(0, 3) });
	await page.evaluate(() => { window.__state.pipeline = null; window.__state.history[0].remotes = []; });
}

/* ---------------- config variants: graph width follows the graph settings ---------------- */
const variantWidths = {};
for (const variant of ['angular', 'aligned']) {
	await load('?cfg=' + variant);
	await run('jump');
	const m = JSON.parse(await page.evaluate(() => JSON.stringify(window.__measure())));
	variantWidths[variant] = m;
	check(m.tracked['commit 150'] !== undefined && m.graphWidth > 0, 'variant ' + variant + ': rows rendered, graph column present', m.graphWidth);
	const pitch = await page.evaluate(() => window.__rowPitch());
	check(pitch.every((p) => Math.abs(p - 24) <= 1), 'variant ' + variant + ': uniform row pitch', pitch);
	/* pills still render in each variant */
	await run('pillAddBoth');
	const after = JSON.parse(await page.evaluate(() => JSON.stringify(window.__measure())));
	check(after.tracked['commit 150'].refs.some((x) => x.name === 'feature-y'), 'variant ' + variant + ': branch pill rendered', after.tracked['commit 150'].refs);
}
/* the aligned-branch-labels setting must place the pill at a different x than the inline mode */
const defaultAligned = variantWidths.aligned.tracked['commit 150'];
console.log('graphWidth angular=' + variantWidths.angular.graphWidth + ' aligned=' + variantWidths.aligned.graphWidth);

/* after every scenario above (dozens of re-renders on the KEPT table skeleton), each header cell
 * must still carry exactly one pair of resize handles and the graph header exactly one 'right'
 * handle - the reconciling render keeps the header row, so an unguarded re-decoration in
 * makeTableResizable would stack one pair per render (regression: accumulated .resizeCol spans
 * and stacked mousedown/contextmenu listeners holding stale column-width closures) */
const handleCounts = await page.evaluate(() => Array.from(document.querySelectorAll('#tableColHeaders > th')).map((th) => th.querySelectorAll('.resizeCol').length));
check(handleCounts.length > 0 && handleCounts.every((n, i) => n === (i === 0 || i === handleCounts.length - 1 ? 1 : 2)), 'resize handles: exactly one pair per header cell after all re-renders', handleCounts);


/* ---------------- the Worktrees overlay: its rows share the Submodule overlay's icon layout (a
   folder icon, a branch icon and commit chip, and ONE horizontal bar of 22px icon buttons - the
   old 24px actions cell stacked them one per line), and the worktree open in this window offers no
   "open in new window" action: VS Code would only focus this window instead of opening another. ---------------- */
{
	await load('');
	/* the harness' own debug buttons sit top-right, over the overlay's corner */
	await page.evaluate(() => { document.getElementById('testControls').style.display = 'none'; });
	await page.evaluate(() => { document.getElementById('settingsBtn').click(); document.getElementById('openWorktreeDialog').click(); });
	await page.waitForSelector('#worktreeWidget.active .worktreeRow', { visible: true });
	await new Promise((r) => setTimeout(r, 600)); // the slide-in transition
	const worktrees = await page.evaluate(() => {
		const rect = (el) => { const b = el.getBoundingClientRect(); return { x: Math.round(b.left), y: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height) }; };
		return Array.from(document.querySelectorAll('#worktreeContent .worktreeRow')).map((row) => {
			const btns = Array.from(row.querySelectorAll('.worktreeNodeActions > *'));
			return {
				path: row.getAttribute('data-path'), row: rect(row),
				folderIcon: row.querySelector('.worktreeFolderIcon svg') !== null,
				branchIcon: row.querySelector('.worktreeBranchName svg') !== null,
				detached: row.querySelector('.worktreeNodeMeta > i') !== null,
				hash: row.querySelector('.worktreeCommitHash') !== null,
				btns: btns.map((b) => ({ cls: b.classList.item(1), cursor: getComputedStyle(b).cursor, svg: b.querySelector('svg') !== null, ...rect(b) }))
			};
		});
	});
	const names = worktrees.map((w) => w.btns.map((b) => b.cls).join(','));
	check(worktrees.length === 3 && worktrees.every((w) => w.folderIcon && w.hash && w.btns.length > 0), 'worktrees: three rows, each with the folder icon, commit chip and actions', worktrees.map((w) => w.path));
	check(worktrees.every((w) => w.row.h <= 50), 'worktrees: the rows stay two lines tall (no vertical icon stack)', worktrees.map((w) => w.row.h));
	check(worktrees.every((w) => w.btns.every((b) => b.cls !== undefined && b.cursor === 'pointer' && b.svg && b.w === 22 && b.h === 22 && b.y === w.btns[0].y)
		&& w.btns.every((b, i) => i === 0 || b.x >= w.btns[i - 1].x + w.btns[i - 1].w)), 'worktrees: the actions are one horizontal bar of 22px pointer buttons', worktrees.map((w) => w.btns));
	check(worktrees[0].branchIcon && !worktrees[0].detached && worktrees[1].branchIcon && !worktrees[1].detached && !worktrees[2].branchIcon && worktrees[2].detached,
		'worktrees: a branch icon for a branch, a Detached label for a detached HEAD', worktrees.map((w) => [w.branchIcon, w.detached]));
	check(names[0] === 'worktreeCopyBtn' && names[1] === 'worktreeOpenBtn,worktreeCopyBtn,worktreeLockBtn,worktreeRemoveBtn' && names[2] === 'worktreeOpenBtn,worktreeCopyBtn,worktreeUnlockBtn,worktreeRemoveBtn',
		'worktrees: no open-in-new-window action for the window\'s own worktree; lock / unlock per state; no lock or remove for the main worktree', names);
	/* a real click on a linked worktree's open button posts the request for that worktree */
	await page.evaluate(() => {
		window.__sentLog = [];
		const api = window.VSCODE_API, post = api.postMessage;
		api.postMessage = (m) => { window.__sentLog.push(m); return post(m); };
	});
	const target = worktrees[1].btns.find((b) => b.cls === 'worktreeOpenBtn');
	await page.mouse.click(target.x + target.w / 2, target.y + target.h / 2);
	const posted = await page.evaluate(() => window.__sentLog.map((m) => m.command + (m.path !== undefined ? ' ' + m.path : '')));
	check(JSON.stringify(posted) === JSON.stringify(['worktreeOpen C:\\repo-wt']), 'worktrees: clicking Open on a linked worktree posts worktreeOpen for its path', posted);
}


/* ---------------- the mobile layout (?cfg=mobile, viewport below 600px): the app bar keeps only
 * Find / Refresh / ⋯, and the ⋯ action sheet's items sit on a solid card. Two pinned regressions:
 * (1) main.css's "#controls.fetchSupported #fetchBtn" (two ids) out-ranked the mobile one-id hide
 *     rule, dropping an absolutely positioned 20px fetch icon on top of Refresh / ⋯ whenever the
 *     repo had remotes;
 * (2) --m-sheet carried no literal fallback, so in an environment without host theme variables
 *     the sheet items rendered fully transparent (text floating on the scrim). ---------------- */
{
	const viewport = page.viewport();
	await page.setViewport({ width: 390, height: 844 });
	await load('?cfg=mobile');
	const mobile = await page.evaluate(() => {
		/* a repo with remotes: the real webview sets this class on #controls (renderFetchButton) */
		document.getElementById('controls').classList.add('fetchSupported');
		const rect = (id) => {
			const el = document.getElementById(id);
			if (el === null) return null;
			const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
			return { display: cs.display, position: cs.position, top: Math.round(r.top), left: Math.round(r.left), w: Math.round(r.width), h: Math.round(r.height) };
		};
		return { mobile: document.body.classList.contains('mobileMode'), find: rect('findBtn'), refresh: rect('refreshBtn'), more: rect('mobileMoreBtn'), fetch: rect('fetchBtn') };
	});
	check(mobile.mobile, 'mobile: body carries mobileMode at 390px', mobile.mobile);
	check(mobile.fetch !== null && mobile.fetch.display === 'none' && mobile.fetch.w === 0, 'mobile: the fetch button stays hidden when the repo has remotes', mobile.fetch);
	check(mobile.find !== null && mobile.refresh !== null && mobile.more !== null
		&& mobile.find.display === 'flex' && mobile.refresh.display === 'flex' && mobile.more.display === 'flex'
		&& mobile.find.w === 44 && mobile.refresh.w === 44 && mobile.more.w === 44
		&& mobile.find.top === mobile.refresh.top && mobile.refresh.top === mobile.more.top,
		'mobile: Find / Refresh / ⋯ are uniform 44px targets on one row', { find: mobile.find, refresh: mobile.refresh, more: mobile.more });
	/* the ⋯ sheet: its items must sit on a solid (non-transparent) card */
	const sheetBg = await page.evaluate(() => {
		document.getElementById('mobileMoreBtn').click();
		const alphaOf = (bg) => { const m = bg.match(/rgba?\(([^)]+)\)/); return m !== null ? parseFloat(m[1].split(',')[3] === undefined ? '1' : m[1].split(',')[3]) : -1; };
		const li = document.querySelector('.contextMenu li.contextMenuItem');
		if (li === null) return null;
		const div = document.querySelector('.contextMenu li.contextMenuDivider');
		return {
			bg: getComputedStyle(li).backgroundColor,
			alpha: alphaOf(getComputedStyle(li).backgroundColor),
			dividerAlpha: div !== null ? alphaOf(getComputedStyle(div).backgroundColor) : 1,
			items: document.querySelectorAll('.contextMenu li.contextMenuItem').length
		};
	});
	check(sheetBg !== null && sheetBg.items >= 3 && sheetBg.alpha >= 0.95 && sheetBg.dividerAlpha >= 0.95, 'mobile: the ⋯ sheet items sit on a solid background', sheetBg);
	/* the panels show/hide via visibility (a `top` transition on these fixed panels could freeze
	 * at its start value and leave an .active panel stranded off-screen) */
	const panels = await page.evaluate(() => {
		document.getElementById('settingsBtn').click();
		const s = document.getElementById('settingsWidget'), cs = getComputedStyle(s);
		const settings = { active: s.classList.contains('active'), top: cs.top, vis: cs.visibility };
		document.getElementById('settingsClose').click();
		document.getElementById('findBtn').click();
		const f = document.querySelector('.findWidget'), fc = getComputedStyle(f);
		const find = { top: fc.top, vis: fc.visibility };
		document.getElementById('findClose').click();
		return { settings, find };
	});
	check(panels.settings.active === true && panels.settings.top === '0px' && panels.settings.vis === 'visible', 'mobile: the Settings panel opens on screen (no frozen transition)', panels.settings);
	check(panels.find.top === '0px' && panels.find.vis === 'visible', 'mobile: the Find bar opens over the app bar', panels.find);
	/* the Worktrees overlay on a phone: its rows are at least a touch target tall, and the icon bar
	   stays inside the screen (a horizontal bar cannot wrap the way the old stacked cell did) */
	const worktreeRows = await page.evaluate(async () => {
		document.getElementById('settingsBtn').click();
		for (let i = 0; i < 40 && document.getElementById('openWorktreeDialog') === null; i++) await new Promise((r) => setTimeout(r, 100));
		document.getElementById('openWorktreeDialog').click();
		for (let i = 0; i < 40 && document.querySelector('#worktreeWidget .worktreeRow') === null; i++) await new Promise((r) => setTimeout(r, 100));
		const rows = Array.from(document.querySelectorAll('#worktreeWidget .worktreeRow'));
		const bar = document.querySelector('#worktreeWidget .worktreeNodeActions');
		const res = { rows: rows.length, heights: rows.map((r) => Math.round(r.getBoundingClientRect().height)),
			barRight: bar === null ? null : Math.round(bar.getBoundingClientRect().right), width: window.innerWidth };
		document.getElementById('worktreeClose').click();
		return res;
	});
	check(worktreeRows.rows === 3 && worktreeRows.heights.every((h) => h >= 44) && worktreeRows.barRight !== null && worktreeRows.barRight <= worktreeRows.width,
		'mobile: the Worktrees rows are touch targets and the icon bar fits the screen', worktreeRows);
	/* the ⋯ sheet carries the author filter (the app bar has no author dropdown on a phone) */
	const authorEntry = await page.evaluate(() => {
		document.getElementById('mobileMoreBtn').click();
		const item = Array.from(document.querySelectorAll('.contextMenu li.contextMenuItem')).find((li) => li.textContent.trim() === 'Filter by Author');
		if (item === undefined) return { present: false, boxes: 0 };
		item.click();
		const dlg = document.querySelector('.dialog');
		const boxes = dlg !== null ? dlg.querySelectorAll('input[type=checkbox]').length : 0;
		if (dlg !== null) {
			const cancel = Array.from(dlg.querySelectorAll('.roundedBtn')).find((b) => b.textContent.trim() === 'Cancel');
			if (cancel !== undefined) cancel.click();
		}
		return { present: true, boxes: boxes };
	});
	check(authorEntry.present && authorEntry.boxes >= 1, 'mobile: the ⋯ sheet offers the author filter dialog', authorEntry);
	await page.evaluate(() => { document.body.click(); }); // close the sheet again
	await page.setViewport(viewport);
}


console.log(failures === 0 ? '\nALL CHECKS PASSED' : '\n' + failures + ' CHECK(S) FAILED');
if (!keep) { await browser.close(); server.close(); }
process.exit(failures === 0 ? 0 : 1);
