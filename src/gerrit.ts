import { createHash } from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as path from 'path';
import { URL } from 'url';
import { ErrorInfo, GerritChangeEvent, GerritChangeState, GerritChangeStatus, GerritPatchsetsMode } from './types';
import { AbortLike, createAbortController, evalPromises } from './utils/childProcess';
import { isSafeRefName } from './utils/git';

/**
 * A minimal structural interface for running Git commands (implemented by `DataSource`).
 */
export interface GitRunner {
	gitOutput: <T>(args: string[], repo: string, resolveValue: { (stdout: string): T }, signal?: AbortLike) => Promise<T>;
	runGitCommand: (args: string[], repo: string, extraEnv?: { [key: string]: string } | null, signal?: AbortLike) => Promise<ErrorInfo>;
	runGitCommandWithInput: (args: string[], repo: string, input: string) => Promise<ErrorInfo>;
	/**
	 * The Rust-engine NoteDb meta parser of a `DataSource`: one native call parses every requested
	 * meta history in-process. Optional (absent in stand-in runners, e.g. the tests'): without it —
	 * or when it resolves NULL — the `git log` pool below serves the parse.
	 */
	parseGerritMetas?: (repo: string, remote: string, changes: ReadonlyArray<number>, urlBase: string | null) => Promise<Map<number, GerritChangeState | null> | null>;
	/**
	 * The Rust-engine change-ref scan of a `DataSource`: one native call resolves every
	 * `refs/remotes/<remote>/changes/**` refname and hash in-process. Optional (absent in stand-in
	 * runners, e.g. the tests'): without it — or when it resolves NULL — the `git for-each-ref`
	 * commands below serve the listing.
	 */
	listChangeRefHashes?: (repo: string, remote: string) => Promise<Map<string, string> | null>;
}

export interface ParsedChangeRef {
	change: number;
	patchset?: number; // undefined => meta ref
	meta: boolean;
}

const CHANGE_REF_REGEX = /(?:^|\/)changes\/\d+\/(\d+)\/(meta|\d+)$/;
const CHANGE_ID_REGEX = /^Change-Id: (I[0-9a-f]{40})\s*$/m;
const LABEL_FOOTER_REGEX = /^Label: ([A-Za-z0-9-]+)\s*=\s*([+-]?\d+)\s*$/gm;

/**
 * The initial over-sampling factor of the Gerrit fetch: a change's status is only known once its
 * NoteDb meta has been fetched and parsed, so the fetch samples the most recent changes starting
 * at this multiple of the fetch limit, and deepens the sample (see `nextGerritSampleWindow`) while
 * too few of them pass the status filter, up to `GERRIT_FETCH_WINDOW_FACTOR_MAX`.
 */
export const GERRIT_FETCH_WINDOW_FACTOR = 4;

/**
 * The maximum over-sampling factor of the Gerrit fetch: the adaptive sampling may deepen the
 * window of most recent changes up to this multiple of the fetch limit, bounding the worst-case
 * cost on busy remotes (every sampled change costs a latest patchset and a NoteDb meta ref,
 * fetched and parsed on every refresh) of a status filter that few of the recent changes pass.
 */
export const GERRIT_FETCH_WINDOW_FACTOR_MAX = 16;

/** The maximum number of NoteDb meta histories parsed by concurrent Git commands. */
const META_PARSE_CONCURRENCY = 8;
/** The maximum number of parsed NoteDb states retained in the in-memory cache (LRU). */
const META_CACHE_LIMIT = 500;
/**
 * The refspec budget of one `git fetch` command line. Windows caps a process command line at
 * ~32k characters, which a few hundred change refspecs exceed (the `gerrit.fetchLimit` setting
 * allows up to 10000 changes = 20000 refspecs), so large fetches are split into batches that stay
 * well inside every platform's limit.
 */
const FETCH_REFSPEC_BUDGET = 8000;

/** The default timeout of remote Gerrit operations (ls-remote / fetch), in milliseconds (<= 0 => disabled). */
const DEFAULT_REMOTE_TIMEOUT_MS = 60000;
/** The Git hooks Gerrit serves under <origin>/tools/hooks/. */
const GERRIT_HOOK_FILES = ['commit-msg'];
/** The maximum number of HTTP redirects followed when downloading a file. */
const HTTP_REDIRECT_LIMIT = 3;
/** Maximum size of a downloaded Gerrit hook script (1 MiB). */
const MAX_HOOK_BYTES = 1024 * 1024;
// "Change has been successfully merged by <name>" / "cherry-picked as <hash> by <name>" - the
// submitter's name follows "by" (optionally after a "as <hash>" re-submit hash), with or without
// a trailing "<email>"
const MERGED_BY_REGEX = /^Change has been successfully (?:merged|cherry-picked|pushed)(?:\s+as\s+[0-9a-f]{4,64})?\s+by\s+(.+?)(?:\s*<[^>]*>)?\s*$/;

/**
 * Parse a Gerrit change reference (either a remote change ref such as
 * `refs/changes/24/41466/1` or `refs/remotes/origin/changes/24/41466/1`,
 * or a NoteDb meta ref such as `refs/changes/24/41466/meta`).
 * @param ref The reference to parse.
 * @returns The parsed change ref, or NULL if the reference isn't a change ref.
 */
export function parseChangeRef(ref: string): ParsedChangeRef | null {
	const match = CHANGE_REF_REGEX.exec(ref);
	if (match === null) return null;
	const change = parseInt(match[1], 10);
	if (!isFinite(change) || change <= 0) return null;
	return match[2] === 'meta'
		? { change: change, meta: true }
		: { change: change, patchset: parseInt(match[2], 10), meta: false };
}

/**
 * Get the two digit shard of a change number (e.g. 41466 -> "66", 5 -> "05").
 */
export function changeShard(change: number) {
	return ('0' + (change % 100)).slice(-2);
}

/**
 * Parse the output of `git ls-remote <remote> 'refs/changes/*'` into a map of change number -> patchset numbers.
 * @param output The ls-remote output.
 * @returns The map of changes to their patchsets.
 */
export function parseLsRemoteChanges(output: string) {
	const changes = new Map<number, number[]>();
	for (const line of output.split(/\r?\n/)) {
		const parts = line.split(/[ \t]/);
		if (parts.length < 2) continue;
		const parsed = parseChangeRef(parts[1]);
		if (parsed === null || parsed.meta || parsed.patchset === undefined) continue;
		const patchsets = changes.get(parsed.change);
		if (patchsets === undefined) {
			changes.set(parsed.change, [parsed.patchset]);
		} else if (!patchsets.includes(parsed.patchset)) {
			patchsets.push(parsed.patchset);
		}
	}
	for (const patchsets of changes.values()) patchsets.sort((a, b) => a - b);
	return changes;
}

/**
 * Select the changes to fetch, keeping only the latest `limit` changes (by change number).
 * @param changes The map of changes to their patchsets.
 * @param limit The maximum number of changes to keep (<= 0 => keep all).
 */
export function limitChanges(changes: Map<number, number[]>, limit: number) {
	if (limit <= 0 || changes.size <= limit) return changes;
	const numbers = Array.from(changes.keys()).sort((a, b) => b - a).slice(0, limit);
	const limited = new Map<number, number[]>();
	for (const change of numbers) limited.set(change, changes.get(change)!);
	return limited;
}

/**
 * Build the fetch refspecs for a set of changes (including their NoteDb meta refs).
 * @param changes The map of changes to their patchsets.
 * @param remote The remote to fetch from.
 * @param patchsetMode Should all patchsets be fetched, or only the latest per change.
 * @returns The array of refspecs.
 */
export function buildFetchRefspecs(changes: Map<number, number[]>, remote: string, patchsetMode: GerritPatchsetsMode) {
	const refspecs: string[] = [];
	for (const [change, patchsets] of changes) {
		const shard = changeShard(change);
		const keep = patchsetMode === 'all' ? patchsets : [patchsets[patchsets.length - 1]];
		for (const patchset of keep) {
			refspecs.push('+refs/changes/' + shard + '/' + change + '/' + patchset + ':refs/remotes/' + remote + '/changes/' + shard + '/' + change + '/' + patchset);
		}
		refspecs.push('+refs/changes/' + shard + '/' + change + '/meta:refs/remotes/' + remote + '/changes/' + shard + '/' + change + '/meta');
	}
	return refspecs;
}

/**
 * Compute the local ref prefixes (under `refs/remotes/<remote>/changes/`) that should be kept for a set of changes.
 */
export function buildKeepPatterns(changes: ReadonlyArray<number>, remote: string) {
	return changes.map((change) => 'refs/remotes/' + remote + '/changes/' + changeShard(change) + '/' + change + '/');
}

/**
 * Split fetch refspecs into batches whose command line stays well inside the platform limits.
 * @param refspecs The refspecs to batch.
 * @param budget The maximum total refspec length (plus separators) of one batch.
 * @returns The batches, in order; a single refspec longer than the budget still gets its own batch.
 */
export function chunkFetchRefspecs(refspecs: ReadonlyArray<string>, budget: number = FETCH_REFSPEC_BUDGET): string[][] {
	const max = Math.max(1, budget);
	const batches: string[][] = [];
	let current: string[] = [], length = 0;
	for (const refspec of refspecs) {
		if (current.length > 0 && length + refspec.length + 1 > max) {
			batches.push(current);
			current = [];
			length = 0;
		}
		current.push(refspec);
		length += refspec.length + 1;
	}
	if (current.length > 0) batches.push(current);
	return batches;
}

/* NoteDb Meta Parsing */

export interface MetaCommitRecord {
	/** the Gerrit user that performed the action (e.g. "Gerrit User 1000018") */
	committer: string;
	/** the commit timestamp (unix seconds) */
	timestamp: number;
	/** the full commit message */
	message: string;
}

interface ParsedMetaCommit {
	event: GerritChangeEvent;
	patchset: number;
	status: GerritChangeStatus | null;
	wip: boolean | null;
	commitHash: string | null;
}

/**
 * Parse a single NoteDb meta commit message into an event + state fields.
 * @param record The meta commit record.
 * @returns The parsed commit, or NULL if the message isn't a recognised review event.
 */
export function parseMetaCommit(record: MetaCommitRecord): ParsedMetaCommit | null {
	const message = record.message;
	const header = (message.split(/\r?\n/, 1)[0] || '').trim();
	const lines = message.split(/\r?\n/);

	const result: ParsedMetaCommit = {
		event: { type: 'comment', patchset: 0, timestamp: record.timestamp, raw: header, rawFull: message },
		patchset: 0,
		status: null,
		wip: null,
		commitHash: null
	};
	const event = result.event;
	event.reviewer = record.committer;

	// Footer fields (NoteDb metas use "Key: value" lines, often in a trailer block)
	for (const line of lines) {
		let match = /^Patch-set:\s*(\d+)\s*$/.exec(line.trim());
		if (match !== null) result.patchset = parseInt(match[1], 10);
		match = /^Status:\s*(new|merged|abandoned)\s*$/.exec(line.trim());
		if (match !== null) result.status = <GerritChangeStatus>match[1];
		match = /^Commit:\s*([0-9a-f]{4,64})\s*$/.exec(line.trim());
		if (match !== null) result.commitHash = match[1];
		match = /^Work-in-progress:\s*(true|false)\s*$/.exec(line.trim());
		if (match !== null) result.wip = match[1] === 'true';
	}

	let headerPatchset: number | null = null;
	let hm = /^Uploaded patch set (\d+)\./.exec(header);
	if (hm !== null) headerPatchset = parseInt(hm[1], 10);
	hm = /^Patch Set (\d+):/.exec(header);
	if (hm !== null) headerPatchset = parseInt(hm[1], 10);
	if (headerPatchset !== null) result.patchset = headerPatchset;

	// Submit events: Gerrit writes "Change has been successfully merged by <name>" into the BODY of
	// the meta commit (its subject is usually just "Update patch set N"), so scan every line for it
	let mergedBy: string | null = null;
	for (const line of lines) {
		const match = MERGED_BY_REGEX.exec(line.trim());
		if (match !== null) {
			mergedBy = match[1].trim();
			break;
		}
	}

	// Labels (votes): "Label: Code-Review=+2" footers, and/or "Patch Set N: Code-Review+2" headers
	const labels: { name: string; value: number }[] = [];
	let m: RegExpExecArray | null;
	const labelFooter = new RegExp(LABEL_FOOTER_REGEX.source, 'gm');
	while ((m = labelFooter.exec(message)) !== null) {
		labels.push({ name: m[1], value: parseInt(m[2], 10) });
	}
	const headerVote = /^Patch Set \d+:.*?\b([A-Za-z][A-Za-z0-9-]*)\s*([+-]\d)\b/.exec(header);
	if (headerVote !== null) {
		if (!labels.some((label) => label.name === headerVote![1])) {
			labels.push({ name: headerVote[1], value: parseInt(headerVote[2], 10) });
		}
	}

	if (labels.length > 0) {
		event.type = 'vote';
		event.labels = labels;
	} else if (/^Create change/.test(header)) {
		event.type = 'created';
		event.patchset = result.patchset = 1;
	} else if (/Start Work In Progress|^Uploaded patch set \d+ \(WIP\)/.test(header)) {
		// The WIP shapes of an upload must be classified before the generic "Uploaded patch set"
		// one, which would otherwise swallow them (the WIP flag itself comes from the footer).
		event.type = 'wip';
		result.wip = true;
	} else if (/^Uploaded patch set \d+/.test(header)) {
		event.type = 'patchset';
	} else if (/^Change has been successfully (merged|cherry-picked|pushed)/.test(header) || result.status === 'merged') {
		event.type = 'merged';
		result.status = 'merged';
	} else if (/^Abandoned$/.test(header) || result.status === 'abandoned') {
		event.type = 'abandoned';
		result.status = 'abandoned';
	} else if (/Restore Ready for Review|^Remove WIP|^Ready for review change/.test(header)) {
		// "Restore Ready for Review" readies the change in the same record that restores it, so
		// it must be classified BEFORE the plain "Restore" fallback — that branch's regex also
		// matches this header and would leave `wip` stuck at true, hiding the ready change.
		event.type = 'ready';
		result.wip = false;
		if (/^Restore/.test(header)) result.status = 'new';
	} else if (/Restore(d)?$/.test(header) || /^Restored$/.test(header) || (result.status === 'new' && /^Unabor/.test(header))) {
		event.type = 'restored';
		result.status = 'new';
	} else if (result.wip === true) {
		// A WIP transition carried only by the footer of an otherwise generic record
		event.type = 'wip';
	} else if (/^Rebase/.test(header) || /^Patch Set \d+: Rebase/.test(header) || /^Uploaded patch set/.test(header)) {
		event.type = 'patchset';
	} else if (header === '' && lines.every((line) => /^[A-Za-z-]+:/.test(line.trim()))) {
		return null; // not a recognised review event
	}

	// Resolve the submitter of a merge: prefer the name from the "Change has been successfully ...
	// by <name>" line (usually in the body rather than the subject), then the "Submitted-by: Name <email>"
	// footer, and only then the (often anonymous) meta commit committer. Applies to vote commits that
	// Gerrit batched with the submit into a single meta commit as well, so they show the submitter.
	if (mergedBy !== null) {
		event.reviewer = mergedBy;
	} else if (event.type === 'merged') {
		const submittedBy = /^Submitted-by:\s*([^<]+?)(?:\s*<[^>]*>)?\s*$/m.exec(message);
		if (submittedBy !== null) event.reviewer = submittedBy[1].trim();
	}

	event.patchset = result.patchset;
	if (result.patchset === 0) return null;
	return result;
}

/**
 * Parse the full NoteDb meta history of a change into its state.
 * @param change The change number.
 * @param records The meta commit records, newest first (as outputted by `git log`).
 * @returns The change state, or NULL if no records exist.
 */
export function parseMetaHistory(change: number, records: MetaCommitRecord[]): GerritChangeState | null {
	if (records.length === 0) return null;

	const events: GerritChangeEvent[] = [];
	let status: GerritChangeStatus = 'new';
	let wip = false;
	let latestPatchset = 0;
	let statusDetermined = false, wipDetermined = false;
	const crVotes: GerritChangeEvent[] = [];
	const vVotes: GerritChangeEvent[] = [];
	// The first-seen (i.e. newest) `Commit:` hash of each patchset. The head hash cannot be picked
	// in passing: a record referencing an OLDER patchset (a late vote on it) can be newer than the
	// latest patchset's upload, and must not win over the latest patchset's own hash.
	const commitByPatchset = new Map<number, string>();

	for (const record of records) {
		const parsed = parseMetaCommit(record);
		if (parsed === null) continue;

		events.push(parsed.event);
		if (parsed.patchset > latestPatchset) latestPatchset = parsed.patchset;
		// Records are iterated newest first: the first (i.e. most recent) status/wip transition wins
		if (parsed.status !== null && !statusDetermined) {
			status = parsed.status;
			statusDetermined = true;
		}
		if (parsed.wip !== null && !wipDetermined) {
			wip = parsed.wip;
			wipDetermined = true;
		}
		if (parsed.commitHash !== null && !commitByPatchset.has(parsed.patchset)) {
			commitByPatchset.set(parsed.patchset, parsed.commitHash);
		}
		if (parsed.event.type === 'vote' && parsed.event.labels !== undefined) {
			for (const label of parsed.event.labels) {
				if (label.name === 'Code-Review') crVotes.push(parsed.event);
				else if (label.name === 'Verified') vVotes.push(parsed.event);
			}
		}
	}

	// The head hash of the change is the newest `Commit:` referencing the latest patchset.
	let headHash: string | null = commitByPatchset.get(latestPatchset) ?? null;
	if (headHash === null) {
		// Fall back to any commit hash found in the history
		for (const record of records) {
			const match = /^Commit:\s*([0-9a-f]{4,64})\s*$/m.exec(record.message);
			if (match !== null) { headHash = match[1]; break; }
		}
		if (headHash === null) return null;
	}

	return {
		change: change,
		patchset: latestPatchset,
		codeReview: strongestVote(crVotes, 'Code-Review'),
		verified: strongestVote(vVotes, 'Verified'),
		status: status,
		wip: wip,
		headHash: headHash,
		events: events,
		url: null
	};
}

/**
 * Get the strongest vote for a label: the value with the greatest absolute value (ties broken by recency).
 */
function strongestVote(events: GerritChangeEvent[], label: string) {
	let best = 0;
	for (const event of events) { // events are newest first
		const vote = event.labels!.find((l) => l.name === label);
		if (vote === undefined) continue;
		if (Math.abs(vote.value) > Math.abs(best)) best = vote.value;
	}
	return best;
}

/* Status Filtering */

/**
 * Filter change states by the status filter.
 * @param states The change states.
 * @param filter The status filter.
 * @returns The states that pass the filter.
 */
export function filterChangeStates(states: GerritChangeState[], filter: { new: boolean; merged: boolean; abandoned: boolean; wip: boolean }) {
	return states.filter((state) => {
		if (state.wip) return filter.wip;
		return filter[state.status];
	});
}

/**
 * The Gerrit changes the fetch limit selects: the `limit` most recent changes (by change number)
 * that pass the status filter. Their latest patchset refs are injected into the graph, which pins
 * their commits onto the page — one badge per change number / patchset, so the number set is the
 * number of badges shown. The fetch itself over-samples the most recent changes and deepens the
 * sample adaptively (see `nextGerritSampleWindow`) precisely so that this post-filter selection
 * has `limit` changes to choose from.
 * @param states The change states (e.g. all states of a Gerrit cache entry).
 * @param filter The status filter.
 * @param limit The fetch limit (<= 0 => keep every passing change).
 * @returns The selected states, the most recent first.
 */
export function limitChangeStates(states: GerritChangeState[], filter: { new: boolean; merged: boolean; abandoned: boolean; wip: boolean }, limit: number): GerritChangeState[] {
	const passing = filterChangeStates(states, filter).sort((a, b) => b.change - a.change);
	return limit > 0 ? passing.slice(0, limit) : passing;
}

/**
 * The Gerrit changes whose badge IS displayed on a loaded page: the `limit` most recent changes
 * (by change number) that pass the status filter AND whose head commit has a row on the page —
 * the `limitChangeStates` selection, minus any change whose injected ref did not bring its commit
 * onto the page (a ref that does not resolve, a patchset commit missing locally). A change without
 * a row has nothing to carry its badge, so it must not claim one of the `limit` badge slots. The
 * extension (per loaded page) and the Webview (per render) apply this same selection, so they
 * always agree on the badges.
 * @param states The change states (e.g. all states of a Gerrit cache entry).
 * @param filter The status filter.
 * @param limit The fetch limit (<= 0 => keep every passing change on the page).
 * @param onPage Whether a head commit has a row on the page.
 * @returns The displayed states, the most recent first.
 */
export function selectDisplayedChangeStates(states: GerritChangeState[], filter: { new: boolean; merged: boolean; abandoned: boolean; wip: boolean }, limit: number, onPage: (headHash: string) => boolean): GerritChangeState[] {
	const displayed = limitChangeStates(states, filter, 0).filter((state) => onPage(state.headHash));
	return limit > 0 ? displayed.slice(0, limit) : displayed;
}

/**
 * The next window of the adaptive Gerrit sampling: while fewer than `fetchLimit` of the sampled
 * changes pass the status filter, the window of the most recent changes (by change number)
 * doubles — the changes worth displaying can only be discovered by sampling deeper, because a
 * change's status is only known once its NoteDb meta has been fetched and parsed.
 * @param window The number of most recent changes sampled so far.
 * @param passing The number of sampled changes passing the status filter.
 * @param fetchLimit The display limit: the number of passing changes the sampling aims for.
 * @param remoteCount The total number of changes the remote offers.
 * @returns The next window to sample, or NULL when sampling is complete (enough passing changes
 *          collected, the remote exhausted, or the `GERRIT_FETCH_WINDOW_FACTOR_MAX` cap reached).
 */
export function nextGerritSampleWindow(window: number, passing: number, fetchLimit: number, remoteCount: number): number | null {
	if (fetchLimit > 0 && passing >= fetchLimit) return null;
	if (window >= remoteCount) return null;
	const cap = fetchLimit > 0 ? fetchLimit * GERRIT_FETCH_WINDOW_FACTOR_MAX : GERRIT_FETCH_WINDOW_FACTOR_MAX;
	if (window >= cap) return null;
	return Math.min(remoteCount, cap, Math.max(window * 2, 1));
}


/* Change-Id Helpers */

/**
 * Extract the Gerrit Change-Id footer of a commit message.
 * @param message The commit message.
 * @returns The Change-Id (e.g. "I0123456789abcdef..."), or NULL if the message has no valid footer.
 */
export function extractChangeId(message: string) {
	const match = CHANGE_ID_REGEX.exec(message);
	return match === null ? null : match[1];
}

/**
 * Check if a commit message already contains a valid Change-Id footer.
 */
export function hasChangeId(message: string) {
	return extractChangeId(message) !== null;
}

/**
 * Generate a Gerrit Change-Id for a commit (same construction as the Gerrit commit-msg hook).
 * @param tree The tree hash of the commit.
 * @param parent The parent hash of the commit.
 * @param author The author string ("Name <email> timestamp").
 * @param committer The committer string ("Name <email> timestamp").
 * @param message The commit message (without Change-Id).
 * @param nonce An optional nonce (defaults to the current time in milliseconds).
 */
export function generateChangeId(tree: string, parent: string, author: string, committer: string, message: string, nonce: string = String(Date.now())) {
	const data = ['tree ' + tree, 'parent ' + parent, 'author ' + author, 'committer ' + committer, '', message, '', nonce, ''].join('\n');
	return 'I' + createHash('sha1').update(data).digest('hex');
}


/* Hook Installation */

/**
 * The Gerrit server a remote's URL names: the scheme its web interface is served over (NULL when
 * the remote itself doesn't say), the host (with its web port, if the remote gave one), and the
 * project path.
 *
 * Both of Git's ssh forms are understood — `ssh://[user@]host[:port]/project` on ANY port (29418
 * is only Gerrit's default; a deployment is free to move it) and the scp-style `[user@]host:project`
 * — and neither says anything about the web interface's scheme, so the caller picks it. Any
 * credentials in the URL are dropped: they belong to the Git transport, not to a web link or a
 * download. A local path (`/srv/git/repo`, `C:/repos/repo`) names no server.
 * @returns The parts of the server, or NULL if the remote is not an http(s) or ssh URL.
 */
export function gerritRemoteServer(remoteUrl: string): { scheme: string | null; host: string; project: string } | null {
	const url = remoteUrl.trim();
	const http = /^(https?):\/\/(?:[^\/@]*@)?([^\/]+)(?:\/(.*))?$/i.exec(url);
	if (http !== null) return { scheme: http[1].toLowerCase(), host: http[2], project: gerritProjectPath(http[3]) };

	const ssh = /^ssh:\/\/(?:[^\/@]*@)?([^\/:@]+)(?::\d+)?(?:\/(.*))?$/i.exec(url);
	if (ssh !== null) return { scheme: null, host: ssh[1], project: gerritProjectPath(ssh[2]) };

	// The scp-style form has no port, and a single-letter host is a Windows drive, not a host
	const scp = /^(?:[^\/@]*@)?([A-Za-z0-9_][A-Za-z0-9._-]*):(?!\/)(.*)$/.exec(url);
	if (scp !== null && scp[1].length > 1) return { scheme: null, host: scp[1], project: gerritProjectPath(scp[2]) };

	return null;
}

/** The project a remote URL's path names, without the surrounding slashes or the `.git` suffix. */
function gerritProjectPath(path: string | undefined): string {
	return (path === undefined ? '' : path).replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '');
}

/**
 * Download a file over HTTP(S), following up to HTTP_REDIRECT_LIMIT redirects.
 *
 * A redirect may not step down from https to http: the caller chose a channel that
 * authenticates the server, and the server's own answer cannot revoke that choice.
 * @param url The URL to download.
 * @param redirectsRemaining The remaining redirect budget.
 * @returns The file contents.
 */
function downloadFile(url: string, redirectsRemaining: number, expectedOrigin?: string): Promise<Buffer> {
	return new Promise<Buffer>((resolve, reject) => {
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch (_) {
			reject('invalid URL: ' + url);
			return;
		}
		if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
			reject('unsupported protocol: ' + parsed.protocol);
			return;
		}
		const origin = expectedOrigin ?? parsed.origin;
		let settled = false;
		const settle = (fn: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(deadline);
			fn();
		};
		const request = (parsed.protocol === 'https:' ? https : http).get(parsed.href, (response: http.IncomingMessage) => {
			const status = response.statusCode === undefined ? 0 : response.statusCode;
			if (status >= 300 && status < 400 && response.headers.location !== undefined) {
				response.resume(); // discard the body of the redirect response
				if (redirectsRemaining <= 0) {
					settle(() => reject('too many redirects'));
				} else {
					let targetUrl: URL;
					try {
						targetUrl = new URL(response.headers.location, parsed.href);
					} catch (_) {
						settle(() => reject('invalid redirect URL'));
						return;
					}
					if (parsed.protocol === 'https:' && targetUrl.protocol !== 'https:') {
						settle(() => reject('the server redirected the download off HTTPS (to ' + targetUrl.href + ')'));
						return;
					}
					if (targetUrl.origin !== origin) {
						settle(() => reject('the server redirected the download to a different origin (' + targetUrl.origin + ')'));
						return;
					}
					settle(() => {
						downloadFile(targetUrl.href, redirectsRemaining - 1, origin).then(resolve, reject);
					});
				}
				return;
			}
			if (status < 200 || status >= 300) {
				response.resume();
				settle(() => reject('HTTP ' + status));
				return;
			}
			const chunks: Buffer[] = [];
			let total = 0;
			response.on('data', (chunk: Buffer) => {
				total += chunk.length;
				if (total > MAX_HOOK_BYTES) {
					response.destroy();
					request.destroy();
					settle(() => reject('hook file exceeds size limit'));
					return;
				}
				chunks.push(chunk);
			});
			response.on('end', () => settle(() => resolve(Buffer.concat(chunks))));
			response.on('error', (err) => settle(() => reject(err)));
		});
		request.on('error', (err) => settle(() => reject(err)));
		const deadline = setTimeout(() => {
			request.destroy(new Error('request timed out'));
		}, DEFAULT_REMOTE_TIMEOUT_MS);
	});
}


/**
 * Provides Gerrit integration data (change refs + NoteDb meta refs), all obtained via the Git protocol.
 */
export class GerritDataSource {
	private readonly git: GitRunner;
	private readonly remoteTimeoutMs: number;
	private readonly metaCache = new Map<string, GerritChangeState>(); // key = <repo>|<metaRef>|<hash>

	constructor(git: GitRunner, remoteTimeoutMs: number = DEFAULT_REMOTE_TIMEOUT_MS) {
		this.git = git;
		this.remoteTimeoutMs = remoteTimeoutMs;
	}

	/**
	 * Race a remote Git operation against a timeout, so that a stalled SSH/HTTP connection to the
	 * Gerrit remote cannot block the Git Graph View in a loading state indefinitely. The timeout
	 * aborts the token the run carries, and the runner kills the Git child with it (the timeout
	 * resolving its fallback alone would leave the stalled children — an ssh of every timed-out
	 * refresh — running for the rest of the session).
	 * @param run The remote operation, receiving the run's abort token.
	 * @param fallback The value to resolve with if the operation times out or fails.
	 * @returns The promise of the operation, or the fallback after the timeout/failure.
	 */
	private async withTimeout<T>(run: (signal?: AbortLike) => Promise<T>, fallback: T): Promise<T> {
		if (this.remoteTimeoutMs <= 0) return run().catch(() => fallback);
		const controller = createAbortController();
		let timer: NodeJS.Timeout | undefined;
		try {
			return await Promise.race([
				run(controller.signal).then(
					(result) => (controller.signal.aborted ? fallback : result),
					() => fallback
				),
				new Promise<T>((resolve) => {
					timer = setTimeout(() => {
						controller.abort();
						resolve(fallback);
					}, this.remoteTimeoutMs);
				})
			]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	}

	/**
	 * Get a cached NoteDb meta state, refreshing the recency of the entry (the Map preserves
	 * insertion order, so recently used entries are evicted last).
	 */
	private getCachedMeta(cacheKey: string) {
		const cached = this.metaCache.get(cacheKey);
		if (cached !== undefined) {
			this.metaCache.delete(cacheKey);
			this.metaCache.set(cacheKey, cached);
		}
		return cached;
	}

	/**
	 * Cache a NoteDb meta state, evicting the least recently used entries when the cache is full.
	 */
	private setCachedMeta(cacheKey: string, state: GerritChangeState) {
		if (this.metaCache.size >= META_CACHE_LIMIT) {
			let toEvict = this.metaCache.size - META_CACHE_LIMIT + 1;
			for (const key of this.metaCache.keys()) {
				if (toEvict <= 0) break;
				this.metaCache.delete(key);
				toEvict--;
			}
		}
		this.metaCache.set(cacheKey, state);
	}

	/**
	 * List the open change refs on a remote (without fetching any objects).
	 */
	public listRemoteChanges(repo: string, remote: string) {
		if (!isSafeRefName(remote)) return Promise.resolve(new Map<number, number[]>());
		return this.withTimeout(
			(signal) => this.git.gitOutput(['ls-remote', remote, 'refs/changes/*'], repo, (stdout) => parseLsRemoteChanges(stdout), signal),
			new Map<number, number[]>()
		);
	}

	/**
	 * Fetch the specified change refspecs from a remote into `refs/remotes/<remote>/changes/`.
	 * The refspecs are fetched in command-line-sized batches (see [`chunkFetchRefspecs`]), stopping
	 * at the first batch that fails.
	 */
	public async fetchChanges(repo: string, remote: string, refspecs: string[]): Promise<ErrorInfo> {
		if (!isSafeRefName(remote)) return 'Invalid remote name: "' + remote + '".';
		if (refspecs.length === 0) return null;
		for (const batch of chunkFetchRefspecs(refspecs)) {
			const error = await this.withTimeout(
				(signal) => this.git.runGitCommand(['fetch', '--no-tags', remote].concat(batch), repo, null, signal),
				<ErrorInfo>'Fetching the Gerrit changes from the remote timed out.'
			);
			if (error !== null) return error;
		}
		return null;
	}

	/**
	 * List the local change refs (under `refs/remotes/<remote>/changes/`) of a repository.
	 *
	 * The Rust engine serves the refnames from a single in-process scan when available; the Git
	 * CLI (`git for-each-ref`) is only spawned as the fallback.
	 */
	public async listLocalChangeRefs(repo: string, remote: string): Promise<string[]> {
		if (!isSafeRefName(remote)) return [];
		const engine = this.git.listChangeRefHashes !== undefined ? await this.git.listChangeRefHashes(repo, remote) : null;
		if (engine !== null) return Array.from(engine.keys());
		return this.git.gitOutput(['for-each-ref', 'refs/remotes/' + remote + '/changes/', '--format=%(refname)'], repo, (stdout) =>
			stdout.split(/\r?\n/).map((ref) => ref.trim()).filter((ref) => ref !== '')
		).catch(() => <string[]>[]);
	}

	/**
	 * Resolve the current hash of every local change ref of a repository in a SINGLE Git command
	 * (used to look up NoteDb meta hashes in bulk, instead of one `rev-parse` process per ref).
	 *
	 * The Rust engine resolves them all in one in-process scan when available; the Git CLI
	 * (`git for-each-ref`) is only spawned as the fallback.
	 */
	public async listLocalChangeRefHashes(repo: string, remote: string): Promise<Map<string, string>> {
		if (!isSafeRefName(remote)) return new Map<string, string>();
		const engine = this.git.listChangeRefHashes !== undefined ? await this.git.listChangeRefHashes(repo, remote) : null;
		if (engine !== null) return engine;
		return this.git.gitOutput(['for-each-ref', 'refs/remotes/' + remote + '/changes/', '--format=%(refname)%00%(objectname)'], repo, (stdout) => {
			const hashes = new Map<string, string>();
			for (const line of stdout.split(/\r?\n/)) {
				const separator = line.indexOf('\0');
				if (separator === -1) continue;
				const ref = line.substring(0, separator);
				if (ref !== '') hashes.set(ref, line.substring(separator + 1));
			}
			return hashes;
		}).catch(() => new Map<string, string>());
	}

	/**
	 * Delete local change refs of changes that aren't in the keep list (keeps the repository at a
	 * constant size). All of the stale refs are deleted by a single batched `git update-ref --stdin`
	 * command (one process instead of one process per ref).
	 * @returns The ErrorInfo of the pruning (NULL => all refs were pruned successfully).
	 */
	public async pruneLocalChanges(repo: string, remote: string, keepChanges: ReadonlyArray<number>): Promise<ErrorInfo> {
		if (!isSafeRefName(remote)) return 'Invalid remote name: "' + remote + '".';
		const prefixes = buildKeepPatterns(keepChanges, remote);
		const refs = await this.listLocalChangeRefs(repo, remote);
		const staleRefs = refs.filter((ref) => !prefixes.some((prefix) => ref.startsWith(prefix)));
		if (staleRefs.length === 0) return null;
		return this.git.runGitCommandWithInput(['update-ref', '--stdin'], repo, staleRefs.map((ref) => 'delete ' + ref).join('\n') + '\n');
	}

	/**
	 * Delete ALL local change refs (under `refs/remotes/<remote>/changes/`) of a repository with a
	 * single batched `git update-ref --stdin` command (the batch is applied atomically by Git).
	 * @returns The number of refs deleted, and the ErrorInfo of the failure (NULL => all succeeded).
	 */
	public async clearLocalChanges(repo: string, remote: string): Promise<{ error: ErrorInfo; cleared: number }> {
		if (!isSafeRefName(remote)) return { error: 'Invalid remote name: "' + remote + '".', cleared: 0 };
		const refs = await this.listLocalChangeRefs(repo, remote);
		if (refs.length === 0) return { error: null, cleared: 0 };
		const error = await this.git.runGitCommandWithInput(['update-ref', '--stdin'], repo, refs.map((ref) => 'delete ' + ref).join('\n') + '\n');
		return { error: error, cleared: error === null ? refs.length : 0 };
	}

	/**
	 * Download a Git hook from the Gerrit server of the remote and install it into the repository's
	 * hooks directory (<git-dir>/hooks/<hook>).
	 * @param repo The path of the repository.
	 * @param remote The remote whose Gerrit server the hook is downloaded from.
	 * @param hook The hook file name to install (must be one of GERRIT_HOOK_FILES).
	 * @returns An error, or whether the hook was (re-)installed. TRUE => installed; FALSE => an identical hook was already present.
	 */
	public async installHook(repo: string, remote: string, hook: string): Promise<{ error: ErrorInfo; installed: boolean }> {
		if (!GERRIT_HOOK_FILES.includes(hook)) return { error: 'The hook "' + hook + '" cannot be downloaded from the Gerrit server.', installed: false };
		if (!isSafeRefName(remote)) return { error: 'Invalid remote name: "' + remote + '".', installed: false };

		// Derive the Gerrit server's base URL (e.g. "https://gerrit.example.com") from the remote's
		// URL. A hook is an executable script this extension installs into the repository, so for an
		// ssh remote — which says nothing about the web interface's scheme — it is downloaded over
		// HTTPS and never over plain HTTP: the ssh remote the user chose authenticates the server,
		// and a hook fetched in the clear could be anything a network attacker wanted to run. An
		// http remote keeps its own scheme: its repository contents already arrive over that channel.
		const origin = await this.git.gitOutput(['remote', 'get-url', remote], repo, (stdout) => {
			const server = gerritRemoteServer(stdout);
			if (server === null) return null;
			return (server.scheme !== null ? server.scheme : 'https') + '://' + server.host;
		}).catch(() => null);
		if (origin === null) return { error: 'Unable to derive the Gerrit server URL from the remote "' + remote + '" (only http(s) and ssh remotes are supported).', installed: false };

		const hookUrl = origin + '/tools/hooks/' + hook;
		let content: string;
		try {
			content = (await downloadFile(hookUrl, HTTP_REDIRECT_LIMIT)).toString('utf8');
		} catch (errorMessage) {
			return { error: 'Unable to download the ' + hook + ' hook from ' + hookUrl + ': ' + errorMessage, installed: false };
		}
		if (!/^#!/.test(content.replace(/^\s+/, ''))) return { error: 'The file downloaded from ' + hookUrl + ' is not a valid hook script.', installed: false };

		const hooksDir = await this.getHooksDir(repo);
		if (hooksDir === null) return { error: 'Unable to determine the Git directory of the repository.', installed: false };

		const hookPath = path.join(hooksDir, hook);
		try {
			try {
				if (fs.lstatSync(hookPath).isSymbolicLink()) {
					return { error: 'Refusing to overwrite symlink hook at ' + hookPath + '.', installed: false };
				}
			} catch (e) {
				if ((e as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw e;
			}
			const existing = fs.existsSync(hookPath) ? fs.readFileSync(hookPath, 'utf8') : null;
			if (existing === content) return { error: null, installed: false }; // an identical hook is already installed
			if (!fs.existsSync(hooksDir)) fs.mkdirSync(hooksDir, { recursive: true });
			fs.writeFileSync(hookPath, content, { mode: 0o755 });
			fs.chmodSync(hookPath, 0o755); // the mode above is only applied when the file is created
		} catch (errorMessage) {
			return { error: 'Unable to write the ' + hook + ' hook to ' + hookPath + ': ' + errorMessage, installed: false };
		}
		return { error: null, installed: true };
	}

	/**
	 * Resolve the hooks directory of a repository.
	 * @returns The absolute hooks directory path, or NULL if it couldn't be determined.
	 */
	private async getHooksDir(repo: string): Promise<string | null> {
		// `git rev-parse --git-path hooks` resolves where git will actually execute hooks from:
		// `core.hooksPath` when set, else the COMMON dir's hooks — `<git-dir>/hooks` alone points
		// into a linked worktree's private directory and misses both (the returned path may be
		// relative to the repository).
		return this.git.gitOutput(['rev-parse', '--git-path', 'hooks'], repo, (stdout) => path.resolve(repo, stdout.trim())).catch(() => null);
	}

	/**
	 * Parse the NoteDb meta refs of many changes into their states, concurrently.
	 *
	 * The Rust engine answers first when one is available: a single native call walks and parses
	 * every requested meta history in-process, over the repository handle the engine keeps warm.
	 * Otherwise — no engine binary, or it failed — the Git fallback runs: a single Git command
	 * resolves the hash of every local change ref (so already-parsed metas are served from the
	 * cache without any further Git command), and the meta histories of the remaining changes are
	 * each parsed by their own Git command, run by a pool of concurrent workers (each parse is an
	 * independent read-only Git operation). This avoids the cost of running 2 sequential Git
	 * processes per change, which dominated the Git Graph View load time on large Gerrit
	 * repositories.
	 * @param repo The repository.
	 * @param remote The remote the changes were fetched from.
	 * @param changes The change numbers to parse.
	 * @param urlBase The base URL of the Gerrit instance (or NULL).
	 * @returns A map of change number to its state (NULL => the meta ref isn't available locally),
	 *          in the order of the `changes` input.
	 */
	public async parseMetas(repo: string, remote: string, changes: ReadonlyArray<number>, urlBase: string | null): Promise<Map<number, GerritChangeState | null>> {
		const engine = this.git.parseGerritMetas;
		if (engine !== undefined) {
			const parsed = await engine.call(this.git, repo, remote, changes, urlBase);
			if (parsed !== null) return parsed;
		}

		const hashes = await this.listLocalChangeRefHashes(repo, remote);
		const results = new Map<number, GerritChangeState | null>();
		const pending: { change: number, metaRef: string, hash: string }[] = [];

		for (const change of changes) {
			const metaRef = 'refs/remotes/' + remote + '/changes/' + changeShard(change) + '/' + change + '/meta';
			const hash = hashes.get(metaRef);
			if (hash === undefined) {
				results.set(change, null); // meta ref not available locally
				continue;
			}
			const cached = this.getCachedMeta(this.metaCacheKey(repo, metaRef, hash, urlBase));
			if (cached !== undefined) {
				results.set(change, cached);
			} else {
				pending.push({ change: change, metaRef: metaRef, hash: hash });
			}
		}

		const parsed = await evalPromises(pending, META_PARSE_CONCURRENCY, (item) => this.parseMetaLog(repo, item.change, item.metaRef, item.hash, urlBase));
		pending.forEach((item, i) => results.set(item.change, parsed[i]));

		// Preserve the input order (the workers complete in a nondeterministic order)
		const ordered = new Map<number, GerritChangeState | null>();
		for (const change of changes) ordered.set(change, <GerritChangeState | null>results.get(change));
		return ordered;
	}

	/**
	 * The meta cache key: the meta ref's hash pins the parsed history, and the URL base is part
	 * of the key because the cached state carries the change's web URL — a base that changed
	 * mid-session (remote URL edited, previously unset) must not be served the stale entry.
	 */
	private metaCacheKey(repo: string, metaRef: string, hash: string, urlBase: string | null) {
		return repo + '|' + metaRef + '|' + hash + '|' + (urlBase === null ? '' : urlBase);
	}

	/**
	 * Parse the NoteDb meta history of a change into its state (cached by the meta ref's hash).
	 * @param repo The repository.
	 * @param change The change number.
	 * @param metaRef The full name of the NoteDb meta ref.
	 * @param hash The current hash of the meta ref (the cache key component).
	 * @param urlBase The base URL of the Gerrit instance (or NULL).
	 */
	private async parseMetaLog(repo: string, change: number, metaRef: string, hash: string, urlBase: string | null) {
		const cacheKey = this.metaCacheKey(repo, metaRef, hash, urlBase);
		const cached = this.getCachedMeta(cacheKey);
		if (cached !== undefined) return cached;

		const state = await this.git.gitOutput(
			['-c', 'log.showSignature=false', '-c', 'i18n.logOutputEncoding=UTF-8', 'log', metaRef, '--format=' + ['%cN', '%ct', '%B'].join('%x1f') + '%x1e'],
			repo,
			(stdout) => {
				const records: MetaCommitRecord[] = [];
				for (const record of stdout.split('\x1e')) {
					const parts = record.split('\x1f');
					if (parts.length < 3) continue;
					records.push({ committer: parts[0].trim(), timestamp: parseInt(parts[1], 10), message: parts.slice(2).join('\x1f') });
				}
				return parseMetaHistory(change, records);
			}
		).catch(() => null);

		if (state === null) return null;
		state.url = urlBase !== null ? urlBase + change : null;
		this.setCachedMeta(cacheKey, state);
		return state;
	}

	/**
	 * Derive the web URL of a Gerrit change from the remote's URL.
	 * @returns The base URL (ending with "/c/<project>/+/"), or NULL if the remote URL isn't an HTTP(S) URL.
	 */
	public getChangeUrlBase(repo: string, remote: string) {
		return this.git.gitOutput(['remote', 'get-url', remote], repo, (stdout) => {
			const server = gerritRemoteServer(stdout);
			if (server === null || server.project === '') return null;
			// Strip Gerrit's authenticated prefix ("a/") from the project path; it is not part of the web UI URL
			const project = server.project.replace(/^a\//, '');
			// An ssh remote names no web scheme: the link is followed by the user's browser, which an
			// http-serving Gerrit answers and an https-only one redirects, so http stays the guess it
			// has always been here (the hook download above cannot take that risk, and does not)
			return (server.scheme !== null ? server.scheme : 'http') + '://' + server.host + '/c/' + project + '/+/';
		}).catch(() => null);
	}
}
