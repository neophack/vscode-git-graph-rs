/* Gerrit View (badge + review info dialog) */

const CLASS_REF_GERRIT = 'gerrit';

const GERRIT_EVENT_ICONS: { [type: string]: string } = { 'created': '✎', 'patchset': '○', 'vote': '✓', 'merged': '⏹', 'abandoned': '⊘', 'restored': '↺', 'wip': '⏸', 'ready': '▶', 'comment': '•' };

/** Format a Gerrit vote/score value with an explicit '+' sign for positive values (e.g. "+2", "-1", "0"). */
function formatGerritScore(value: number) {
	return (value > 0 ? '+' : '') + value;
}

/** Format a Gerrit event's summary text, with its labels (if any) appended (e.g. "Patch Set 2: (Code-Review+2)"). */
function formatGerritEventText(event: GG.GerritChangeEvent) {
	return escapeHtml(event.raw) + (event.labels !== undefined ? ' (' + event.labels.map((label) => escapeHtml(label.name) + formatGerritScore(label.value)).join(', ') + ')' : '');
}

function gerritChangeEventsEqual(a: ReadonlyArray<GG.GerritChangeEvent>, b: ReadonlyArray<GG.GerritChangeEvent>) {
	return arraysEqual(a, b, (x, y) =>
		x.type === y.type && x.patchset === y.patchset && x.reviewer === y.reviewer &&
		x.timestamp === y.timestamp && x.raw === y.raw && x.rawFull === y.rawFull &&
		(x.labels === undefined || y.labels === undefined
			? x.labels === y.labels
			: arraysEqual(x.labels, y.labels, (p, q) => p.name === q.name && p.value === q.value))
	);
}

/**
 * Are two Gerrit change state maps equal. Short-circuits on the first difference found, avoiding
 * the cost of JSON.stringify-ing the full (potentially large) event history of every change just
 * to detect whether anything actually changed.
 *
 * The event timelines can be left out of the comparison (`compareEvents` FALSE): the staged Gerrit
 * load delivers them separately from the light part the badges render, and a timeline-only change
 * must not re-render the commit table.
 */
function gerritStatesEqual(a: { [hash: string]: GG.GerritChangeState }, b: { [hash: string]: GG.GerritChangeState }, compareEvents: boolean = true) {
	const aHashes = Object.keys(a);
	if (aHashes.length !== Object.keys(b).length) return false;
	return aHashes.every((hash) => {
		const x = a[hash], y = b[hash];
		return typeof y !== 'undefined' &&
			x.change === y.change && x.patchset === y.patchset && x.codeReview === y.codeReview &&
			x.verified === y.verified && x.status === y.status && x.wip === y.wip &&
			x.headHash === y.headHash && x.url === y.url &&
			(!compareEvents || gerritChangeEventsEqual(x.events, y.events));
	});
}

/**
 * The Gerrit change badge of a commit: the change number / patchset, the Code-Review and Verified
 * scores (when enabled), and the merged / abandoned / WIP status. Clicking the badge opens the
 * review information dialog of the change.
 */
function getGerritBadgeHtml(view: GitGraphView, state: GG.GerritChangeState) {
	const score = formatGerritScore;
	let progress = '';
	if (view.config.gerrit.showReviewProgress) {
		progress = '<span class="gg-label cr' + state.codeReview + '">CR' + score(state.codeReview) + '</span>';
		if (state.verified !== 0) progress += '<span class="gg-label v' + state.verified + '">V' + score(state.verified) + '</span>';
	}
	let status = '';
	if (state.status === 'merged') status = '<span class="gg-status merged">' + strings.gerritStatusMerged + '</span>';
	else if (state.status === 'abandoned') status = '<span class="gg-status abandoned">' + strings.gerritStatusAbandoned + '</span>';
	else if (state.wip) status = '<span class="gg-status wip">' + strings.gerritStatusWip + '</span>';

	const name = '#' + state.change + '/' + state.patchset;
	const title = escapeHtml(formatStr(strings.gerritBadgeTitle, String(state.change), String(state.patchset)) + (state.url !== null ? ' — ' + state.url : ''));
	return '<span class="gitRef gerrit" data-name="' + escapeHtml(name) + '" data-change="' + state.change + '" data-ps="' + state.patchset + '" data-hash="' + escapeHtml(state.headHash) + '" title="' + title + '">' + SVG_ICONS.review + '<span class="gitRefName" data-fullref="' + escapeHtml(name) + '">' + escapeHtml(name) + '</span>' + progress + status + '</span>';
}

/**
 * Show the review information dialog of the Gerrit change whose head commit is `hash` (the badge
 * click target). Only commits of changes whose meta ref was parsed have review information.
 */
function showGerritReviewInfo(view: GitGraphView, hash: string) {
	const state = view.gerritStates[hash];
	if (state === undefined) {
		dialog.showError(strings.gerritReviewDialogTitle, strings.gerritNoReviewInfo, null, null);
		return;
	}
	showGerritDialog(view, state);
}

function showGerritDialog(view: GitGraphView, state: GG.GerritChangeState) {
	const score = formatGerritScore;
	const statusClass = state.status === 'merged' ? 'st-merged' : state.status === 'abandoned' ? 'st-abandoned' : (state.wip ? 'st-wip' : 'st-open');
	const statusText = statusClass === 'st-merged' ? strings.gerritStatusMerged : statusClass === 'st-abandoned' ? strings.gerritStatusAbandoned : (statusClass === 'st-wip' ? strings.gerritStatusWip : strings.gerritStatusOpen);
	const icons = GERRIT_EVENT_ICONS;

	const createdEvent = state.events.slice().reverse().find((event) => event.type === 'created');
	const owner = createdEvent !== undefined && createdEvent.reviewer !== undefined ? createdEvent.reviewer : null;

	let timeline = '', hasDetails = false;
	for (const event of state.events) {
		const hasFull = typeof event.rawFull === 'string' && event.rawFull.trim() !== '';
		if (hasFull) hasDetails = true;
		const detail = hasFull ? '<pre class="gg-event-detail">' + escapeHtml(event.rawFull) + '</pre>' : '';
		timeline += '<div class="gg-event' + (hasFull ? ' gg-event-expandable' : '') + '" data-event-type="' + escapeHtml(event.type) + '"' + (hasFull ? ' title="' + strings.gerritToggleNoteDb + '"' : '') + '>' +
			'<div class="gg-event-row">' +
			(detail !== '' ? '<span class="gg-event-toggle">' + SVG_ICONS.chevronDown + '</span>' : '') +
			'<span class="gg-event-icon">' + (icons[event.type] || '•') + '</span>' +
			'<span class="gg-event-text">' + formatGerritEventText(event) + '</span>' +
			(event.reviewer !== undefined ? '<span class="gg-event-reviewer">' + escapeHtml(event.reviewer) + '</span>' : '') +
			'<span class="gg-event-date">' + formatShortDate(event.timestamp).formatted + '</span>' +
			'</div>' +
			detail +
			'</div>';
	}
	const timelinePending = state.events.length === 0 && state.eventsPending === true;

	dialog.showMessage(
		'<div class="gg-dialog" data-change="' + state.change + '">' +
		'<div class="gg-head">' +
		'<span class="gg-head-icon">' + SVG_ICONS.review + '</span>' +
		'<div class="gg-head-main">' +
		'<div class="gg-title">' + formatStr(strings.gerritChangeHeader, String(state.change)) + '</div>' +
		'<div class="gg-meta">' +
		'<span class="gg-pill ' + statusClass + '">' + statusText + '</span>' +
		'<span class="gg-meta-item">' + formatStr(strings.gerritPatchSetLabel, String(state.patchset)) + '</span>' +
		(owner !== null ? '<span class="gg-meta-item">' + formatStr(strings.gerritOwnerLabel, escapeHtml(owner)) + '</span>' : '') +
		'</div>' +
		'</div>' +
		(state.url !== null && isSafeHttpUrl(state.url)
			? '<a class="gg-open-btn ' + CLASS_EXTERNAL_URL + '" href="' + escapeHtml(state.url) + '" tabindex="-1">' + SVG_ICONS.linkExternal + strings.gerritOpenInGerrit + '</a>'
			: '') +
		'</div>' +
		'<div class="gg-scores">' +
		'<div class="gg-score"><span class="gg-score-name">' + strings.gerritCodeReviewLabel + '</span><span class="gg-score-value cr' + state.codeReview + '">' + score(state.codeReview) + '</span></div>' +
		'<div class="gg-score"><span class="gg-score-name">' + strings.gerritVerifiedLabel + '</span><span class="gg-score-value v' + state.verified + '">' + score(state.verified) + '</span></div>' +
		'</div>' +
		'<div style="display:flex;gap:6px;flex-wrap:wrap;margin:8px 0;">' +
		'<span class="roundedBtn gerritCheckoutBtn" role="button" tabindex="0">' + escapeHtml(strings.gerritCheckoutAction) + '</span>' +
		'<span class="roundedBtn gerritCherryPickBtn" role="button" tabindex="0">' + escapeHtml(strings.gerritCherryPickAction) + '</span>' +
		'<span class="roundedBtn gerritCopyChangeBtn" role="button" tabindex="0">' + escapeHtml(strings.gerritCopyChangeAction) + '</span>' +
		'</div>' +
		'<div style="display:flex;align-items:center;justify-content:space-between;">' +
		'<div class="gg-section">' + strings.gerritTimelineLabel + '</div>' +
		'<div class="gerritEventFilters" style="display:flex;gap:4px;font-size:11px;">' +
		'<span class="roundedBtn gerritFilterBtn active" data-filter="all" role="button" tabindex="0">' + escapeHtml(strings.gerritFilterAll) + '</span>' +
		'<span class="roundedBtn gerritFilterBtn" data-filter="vote" role="button" tabindex="0">' + escapeHtml(strings.gerritFilterVotes) + '</span>' +
		'<span class="roundedBtn gerritFilterBtn" data-filter="comment" role="button" tabindex="0">' + escapeHtml(strings.gerritFilterComments) + '</span>' +
		'<span class="roundedBtn gerritFilterBtn" data-filter="patchset" role="button" tabindex="0">' + escapeHtml(strings.gerritFilterPatchsets) + '</span>' +
		'</div></div>' +
		'<div class="gg-timeline">' + (timelinePending ? '<span class="gg-hint">' + SVG_ICONS.loading + strings.gerritEventsPending + '</span>' : timeline) + '</div>' +
		(hasDetails && !timelinePending ? '<span class="gg-hint">' + strings.gerritEventsHint + '</span>' : '') +
		'</div>'
	);

	dialog.useCloseIcon();
	dialog.onClick('.gg-event-expandable', (elem) => elem.classList.toggle('expanded'));
	dialog.onClick('.gerritCheckoutBtn', () => {
		dialog.close();
		runAction({ command: 'checkoutCommit', repo: view.currentRepo, commitHash: state.headHash }, strings.checkingOutCommit);
	});
	dialog.onClick('.gerritCherryPickBtn', () => {
		dialog.close();
		runAction({ command: 'cherrypickCommit', repo: view.currentRepo, commitHash: state.headHash, parentIndex: 0, recordOrigin: false, noCommit: false }, strings.cherryPickingCommit);
	});
	dialog.onClick('.gerritCopyChangeBtn', () => {
		sendMessage({ command: 'copyToClipboard', type: 'Gerrit Change', data: state.url !== null ? state.url : String(state.change) });
	});
	dialog.onClick('.gerritFilterBtn', (btn) => {
		const filter = btn.getAttribute('data-filter') || 'all';
		const allBtns = document.querySelectorAll('.gerritFilterBtn');
		for (let i = 0; i < allBtns.length; i++) alterClass(<HTMLElement>allBtns[i], 'active', allBtns[i] === btn);
		const events = document.querySelectorAll('.gg-timeline .gg-event');
		for (let i = 0; i < events.length; i++) {
			const ev = <HTMLElement>events[i];
			const evType = ev.getAttribute('data-event-type') || '';
			ev.style.display = filter === 'all' || evType === filter ? '' : 'none';
		}
	});
}

function refreshGerritReviewDialog(view: GitGraphView) {
	const elem = document.querySelector<HTMLElement>('.dialog .gg-dialog[data-change]');
	if (elem === null) return;
	const change = parseInt(elem.dataset.change!, 10);
	for (const hash of Object.keys(view.gerritStates)) {
		const state = view.gerritStates[hash];
		if (state.change === change && !state.eventsPending) {
			showGerritDialog(view, state);
			return;
		}
	}
}
