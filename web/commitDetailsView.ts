/* Commit Details View (expanded commit details & comparison views, file tree, code review) */

function loadCommitDetails(view: GitGraphView, commitElem: HTMLElement) {

	const commit = view.getCommitOfElem(commitElem);

	if (commit === null) return;



	closeCommitDetails(view, false);

	view.saveExpandedCommitLoading(parseInt(commitElem.dataset.id!), commit.hash, commitElem, null, null);

	commitElem.classList.add(CLASS_COMMIT_DETAILS_OPEN);

	renderCommitDetailsView(view, false);

	view.requestCommitDetails(commit.hash, false);

}


function closeCommitDetails(view: GitGraphView, saveAndRender: boolean) {

	const expandedCommit = view.expandedCommit;

	if (expandedCommit === null) return;



	const elem = document.getElementById('cdv'), isDocked = isCdvDocked(view);
	const wasDocked = isDocked || (elem !== null && elem.classList.contains('docked'));

	if (elem !== null) {

		elem.remove();

	}

	if (wasDocked) {

		view.viewElem.style.bottom = '0px';

	}

	if (expandedCommit.commitElem !== null) {

		expandedCommit.commitElem.classList.remove(CLASS_COMMIT_DETAILS_OPEN);

	}

	if (expandedCommit.compareWithElem !== null) {

		expandedCommit.compareWithElem.classList.remove(CLASS_COMMIT_DETAILS_OPEN);

	}

	closeCdvContextMenuIfOpen(expandedCommit);

	if (expandedCommit.lineCounts.scrollTimer !== 0) {
		window.clearTimeout(expandedCommit.lineCounts.scrollTimer);
		expandedCommit.lineCounts.scrollTimer = 0;
	}
	if (expandedCommit.lineCounts.chunkTimer !== 0) {
		window.clearTimeout(expandedCommit.lineCounts.chunkTimer);
		expandedCommit.lineCounts.chunkTimer = 0;
	}

	view.expandedCommit = null;

	if (saveAndRender) {

		view.saveState();

		if (!isDocked) {

			view.renderGraph();

		}

	}

}


function showCommitDetails(view: GitGraphView, commitDetails: GG.GitCommitDetails, fileTree: FileTreeFolder, avatar: string | null, codeReview: GG.CodeReview | null, lastViewedFile: string | null, refresh: boolean) {

	const expandedCommit = view.expandedCommit;

	if (expandedCommit === null || (!isCdvDocked(view) && expandedCommit.commitElem === null) || expandedCommit.commitHash !== commitDetails.hash || expandedCommit.compareWithHash !== null) return;



	expandedCommit.commitDetails = commitDetails;

	if (haveFilesChanged(expandedCommit.fileChanges, commitDetails.fileChanges)) {

		expandedCommit.fileChanges = commitDetails.fileChanges;

		expandedCommit.fileTree = fileTree;

		expandedCommit.fileListRows = null; // the cached list rows embed the old tree's leaves

		closeCdvContextMenuIfOpen(expandedCommit);

		initialiseLineCounts(view);

	}

	expandedCommit.avatar = avatar;

	expandedCommit.codeReview = codeReview;

	if (!refresh) {

		expandedCommit.lastViewedFile = lastViewedFile;

	}

	if (expandedCommit.commitElem !== null) expandedCommit.commitElem.classList.add(CLASS_COMMIT_DETAILS_OPEN);

	expandedCommit.loading = false;

	view.saveState();



	renderCommitDetailsView(view, refresh);

}


/**
 * Above this many files, a commit's tree opens COLLAPSED: only the top level renders, and each
 * folder's children are generated on demand when it is expanded (see generateFolderChildrenHtml).
 * A fully-expanded tree of thousands of rows was the dominant cost of opening a large commit —
 * every row was built and laid out up front. Small commits keep the old all-expanded behavior.
 */
const FILE_TREE_EAGER_MAX = 200;

function createFileTree(view: GitGraphView, gitFiles: ReadonlyArray<GG.GitFileChange>, codeReview: GG.CodeReview | null) {

	let contents: FileTreeFolderContents = Object.create(null), i, j, path, absPath, cur: FileTreeFolder;

	let files: FileTreeFolder = { type: 'folder', name: '', folderPath: '', contents: contents, open: true, reviewed: true };

	const expandedFolders = gitFiles.length <= FILE_TREE_EAGER_MAX;

	// Set lookup: remainingFiles is an array, and a per-file .includes over it made the build
	// O(files × remaining) — the dominant cost of opening a many-file commit under an active
	// code review (hundreds of ms at a few thousand files).
	const remainingFiles = codeReview !== null ? new Set(codeReview.remainingFiles) : null;

	for (i = 0; i < gitFiles.length; i++) {

		cur = files;

		path = gitFiles[i].newFilePath.split('/');

		absPath = view.currentRepo;

		for (j = 0; j < path.length; j++) {

			absPath += '/' + path[j];

			if (Object.prototype.hasOwnProperty.call(view.gitRepos, absPath)) {

				if (typeof cur.contents[path[j]] === 'undefined') {

					cur.contents[path[j]] = { type: 'repo', name: path[j], path: absPath };

				}

				break;

			} else if (j < path.length - 1) {

				if (typeof cur.contents[path[j]] === 'undefined') {

					contents = Object.create(null);

					cur.contents[path[j]] = { type: 'folder', name: path[j], folderPath: absPath.substring(view.currentRepo.length + 1), contents: contents, open: expandedFolders, reviewed: true };

				} else if (cur.contents[path[j]].type !== 'folder') {
					// Guard against file-vs-folder path collisions in malformed or history-rewritten diffs.
					break;
				}

				cur = <FileTreeFolder>cur.contents[path[j]];

			} else if (path[j] !== '') {

				if (typeof cur.contents[path[j]] !== 'undefined' && cur.contents[path[j]].type === 'folder') {
					continue;
				}

				cur.contents[path[j]] = { type: 'file', name: path[j], index: i, reviewed: remainingFiles === null || !remainingFiles.has(gitFiles[i].newFilePath) };

			}

		}

	}

	if (codeReview !== null) calcFileTreeFoldersReviewed(files);

	return files;

}


function loadCommitComparison(view: GitGraphView, commitElem: HTMLElement, compareWithElem: HTMLElement) {

	const commit = view.getCommitOfElem(commitElem);

	const compareWithCommit = view.getCommitOfElem(compareWithElem);



	if (commit !== null && compareWithCommit !== null) {

		if (view.expandedCommit !== null) {

			if (view.expandedCommit.commitHash !== commit.hash) {

				closeCommitDetails(view, false);

			} else if (view.expandedCommit.compareWithHash !== compareWithCommit.hash) {

				closeCommitComparison(view, false);

			}

		}



		view.saveExpandedCommitLoading(parseInt(commitElem.dataset.id!), commit.hash, commitElem, compareWithCommit.hash, compareWithElem);

		commitElem.classList.add(CLASS_COMMIT_DETAILS_OPEN);

		compareWithElem.classList.add(CLASS_COMMIT_DETAILS_OPEN);

		renderCommitDetailsView(view, false);

		view.requestCommitComparison(commit.hash, compareWithCommit.hash, false);

	}

}


function closeCommitComparison(view: GitGraphView, saveAndRequestCommitDetails: boolean) {

	const expandedCommit = view.expandedCommit;

	if (expandedCommit === null || expandedCommit.compareWithHash === null) return;



	if (expandedCommit.compareWithElem !== null) {

		expandedCommit.compareWithElem.classList.remove(CLASS_COMMIT_DETAILS_OPEN);

	}

	closeCdvContextMenuIfOpen(expandedCommit);

	if (saveAndRequestCommitDetails) {

		if (expandedCommit.commitElem !== null) {

			view.saveExpandedCommitLoading(expandedCommit.index, expandedCommit.commitHash, expandedCommit.commitElem, null, null);

			renderCommitDetailsView(view, false);

			view.requestCommitDetails(expandedCommit.commitHash, false);

		} else {

			closeCommitDetails(view, true);

		}

	}

}


function showCommitComparison(view: GitGraphView, commitHash: string, compareWithHash: string, fileChanges: ReadonlyArray<GG.GitFileChange>, fileTree: FileTreeFolder, codeReview: GG.CodeReview | null, lastViewedFile: string | null, refresh: boolean) {

	const expandedCommit = view.expandedCommit;

	if (expandedCommit === null || (!isCdvDocked(view) && (expandedCommit.commitElem === null || expandedCommit.compareWithElem === null)) || expandedCommit.commitHash !== commitHash || expandedCommit.compareWithHash !== compareWithHash) return;



	if (haveFilesChanged(expandedCommit.fileChanges, fileChanges)) {

		expandedCommit.fileChanges = fileChanges;

		expandedCommit.fileTree = fileTree;

		expandedCommit.fileListRows = null; // the cached list rows embed the old tree's leaves

		closeCdvContextMenuIfOpen(expandedCommit);

		initialiseLineCounts(view);

	}

	expandedCommit.codeReview = codeReview;

	if (!refresh) {

		expandedCommit.lastViewedFile = lastViewedFile;

	}

	if (expandedCommit.commitElem !== null) expandedCommit.commitElem.classList.add(CLASS_COMMIT_DETAILS_OPEN);

	if (expandedCommit.compareWithElem !== null) expandedCommit.compareWithElem.classList.add(CLASS_COMMIT_DETAILS_OPEN);

	expandedCommit.loading = false;

	view.saveState();



	renderCommitDetailsView(view, refresh);

}


/* ---------- Deferred file line counts ---------- */

/**
 * How far beyond the visible rows counts are still settled eagerly when scrolling, so a fast
 * scroll does not land on empty `( +… | … )` placeholders.
 */
const LINE_COUNTS_VIEWPORT_BUFFER = 400;

/**
 * How many paths one background batch asks for. Bounded so a batch stays quick to compute and to
 * apply, and (for the git CLI backend, where the paths travel on the command line) so the command
 * stays comfortably within the platform's process creation limits.
 */
const LINE_COUNTS_CHUNK_SIZE = 200;

/**
 * The grace period before the background batches start, letting the viewport's own request land
 * first — the rows the user is looking at settle before any of the rest are computed.
 */
const LINE_COUNTS_CHUNK_DELAY = 300;

/**
 * Reset the deferred-counts state for the file list that has just arrived: every path that can
 * carry counts becomes pending, and the viewport's paths are asked for immediately.
 */
function initialiseLineCounts(view: GitGraphView) {

	const expandedCommit = view.expandedCommit;

	if (expandedCommit === null || expandedCommit.fileChanges === null) return;

	const commitOrder = getCommitOrder(view, expandedCommit.commitHash, expandedCommit.compareWithHash === null ? expandedCommit.commitHash : expandedCommit.compareWithHash);

	const state = expandedCommit.lineCounts;

	state.requested = new Set<string>();

	state.byPath = new Map<string, number>();

	state.chunkInFlight = false;
	state.chunkFirstPath = null;

	if (commitOrder.to === UNCOMMITTED) {

		// A comparison against the working tree reports no counts by design, so there is nothing
		// to settle and no request to make — pending stays null (counts inactive), which every
		// scheduler and renderer treats as "no counts exist", instead of an empty set (which the
		// schedulers would read as "counts active, nothing requested yet" and re-request per file).

		state.pending = null;

		state.queue = [];
		state.queueIndex = 0;

		return;

	}

	const pending = new Set<string>(), queue: string[] = [];

	for (let i = 0; i < expandedCommit.fileChanges.length; i++) {

		const path = expandedCommit.fileChanges[i].newFilePath;

		// Untracked files never carry counts; the rest are pending until asked for.

		if (expandedCommit.fileChanges[i].type !== GG.GitFileStatus.Untracked && !pending.has(path)) {

			pending.add(path);

			queue.push(path);

			state.byPath.set(path, i);

		}

	}

	state.pending = pending;

	state.queue = queue;
	state.queueIndex = 0;

	if (state.chunkTimer !== 0) {
		window.clearTimeout(state.chunkTimer);
		state.chunkTimer = 0;
	}

	scheduleVisibleLineCounts(view);

	state.chunkTimer = window.setTimeout(() => {
		if (view.expandedCommit !== null) view.expandedCommit.lineCounts.chunkTimer = 0;
		pumpLineCountsChunk(view);
	}, LINE_COUNTS_CHUNK_DELAY);

}

/** The diff the open view's counts belong to: a comparison's two sides, a stash's base, or a commit's first parent. */
function lineCountsFromTo(view: GitGraphView): { from: string | null, to: string } | null {

	const expandedCommit = view.expandedCommit;

	if (expandedCommit === null) return null;

	if (expandedCommit.compareWithHash !== null) {

		const commitOrder = getCommitOrder(view, expandedCommit.commitHash, expandedCommit.compareWithHash);

		return { from: commitOrder.from, to: commitOrder.to };

	}

	const commit = view.commits[view.commitLookup[expandedCommit.commitHash]];

	if (commit !== undefined && commit.stash !== null) {

		return { from: commit.stash.baseHash, to: expandedCommit.commitHash };

	}

	return { from: null, to: expandedCommit.commitHash };

}

function requestLineCounts(view: GitGraphView, paths: string[]) {

	const expandedCommit = view.expandedCommit, fromTo = lineCountsFromTo(view);

	if (expandedCommit === null || fromTo === null || paths.length === 0) return;

	for (let i = 0; i < paths.length; i++) expandedCommit.lineCounts.requested.add(paths[i]);

	sendMessage({

		command: 'commitFileCounts',

		repo: view.currentRepo,

		commitHash: expandedCommit.commitHash,

		compareWithHash: expandedCommit.compareWithHash,

		from: fromTo.from,

		to: fromTo.to,

		paths: paths

	});

}

/** Ask for the counts of the rows in (or near) the viewport, debounced so scrolling stays cheap. */
function scheduleVisibleLineCounts(view: GitGraphView) {

	const expandedCommit = view.expandedCommit;

	if (expandedCommit === null || expandedCommit.lineCounts.pending === null) return;

	window.clearTimeout(expandedCommit.lineCounts.scrollTimer);

	expandedCommit.lineCounts.scrollTimer = window.setTimeout(() => {

		if (view.expandedCommit === null) return; // the view closed while debouncing

		requestLineCounts(view, collectVisiblePendingPaths(view));

	}, 120);

}

function collectVisiblePendingPaths(view: GitGraphView): string[] {

	const expandedCommit = view.expandedCommit;

	if (expandedCommit === null || expandedCommit.lineCounts.pending === null || expandedCommit.fileChanges === null) return [];

	const filesElem = document.getElementById('cdvFiles');

	const scrollElem = document.getElementById(getCdvFilesScrollElemId(view));

	if (filesElem === null || scrollElem === null) return [];

	// The viewport is the file list's scroll container: #cdvFiles itself, or in the mobile sheet
	// #cdvContent (#cdvFiles is unclipped there, so its own rect would count every file as visible)
	const visible = scrollElem.getBoundingClientRect();

	const paths: string[] = [];

	const records = filesElem.getElementsByClassName('fileTreeFileRecord');

	for (let i = 0; i < records.length; i++) {

		const record = <HTMLElement>records[i];

		const rect = record.getBoundingClientRect();

		// A zero-height row sits inside a closed folder; a row outside the buffered viewport will
		// be settled by a later batch.

		if (rect.height === 0 || rect.bottom < visible.top - LINE_COUNTS_VIEWPORT_BUFFER || rect.top > visible.bottom + LINE_COUNTS_VIEWPORT_BUFFER) continue;

		const path = expandedCommit.fileChanges[parseInt(record.dataset.index!)].newFilePath;

		if (!expandedCommit.lineCounts.requested.has(path)) paths.push(path);

	}

	return paths;

}

/** Send the next background batch, one batch in flight at a time so the host is never queued up. */
function pumpLineCountsChunk(view: GitGraphView) {

	const expandedCommit = view.expandedCommit;

	if (expandedCommit === null || expandedCommit.lineCounts.pending === null || expandedCommit.lineCounts.chunkInFlight) return;

	const state = expandedCommit.lineCounts;
	const queue = state.queue;
	const batch: string[] = [];

	while (state.queueIndex < queue.length && batch.length < LINE_COUNTS_CHUNK_SIZE) {
		const path = queue[state.queueIndex++];
		if (!state.requested.has(path)) batch.push(path);
	}

	if (state.queueIndex >= queue.length) {
		state.queue = [];
		state.queueIndex = 0;
	}

	if (batch.length === 0) return;

	state.chunkInFlight = true;
	state.chunkFirstPath = batch[0];

	requestLineCounts(view, batch);

}

/**
 * Settle one batch of counts into the open view: the records, and the rendered rows, are patched
 * in place; the placeholder of a binary file is dropped and its row stops being diffable, exactly
 * as it would have rendered had the counts been known from the start.
 */
function applyLineCounts(view: GitGraphView, msg: GG.ResponseCommitFileCounts) {

	const expandedCommit = view.expandedCommit;

	if (expandedCommit === null || expandedCommit.fileChanges === null || expandedCommit.lineCounts.pending === null) return;

	if ((msg.repo !== undefined && msg.repo !== view.currentRepo) || expandedCommit.commitHash !== msg.commitHash || expandedCommit.compareWithHash !== msg.compareWithHash) return; // a stale reply for a view that is no longer open

	if (msg.error !== null || !Array.isArray(msg.paths) || msg.paths.length === 0 || msg.paths[0] === expandedCommit.lineCounts.chunkFirstPath) {
		expandedCommit.lineCounts.chunkInFlight = false;
		expandedCommit.lineCounts.chunkFirstPath = null;
	}

	const filesElem = document.getElementById('cdvFiles');

	// One index→record snapshot per batch instead of one DOM scan per path: patching a batch over
	// a fully rendered tree (expand-all) walked every row once per path, stalling the main thread
	// for hundreds of milliseconds on the largest batches. Nothing mutates the rows during this
	// synchronous loop, so a snapshot stays valid throughout.
	const recordsByIndex = new Map<number, HTMLElement>();

	if (filesElem !== null) {

		const records = filesElem.querySelectorAll<HTMLElement>('.fileTreeFileRecord[data-index]');

		for (let i = 0; i < records.length; i++) recordsByIndex.set(parseInt(records[i].dataset.index!), records[i]);

	}

	for (const path in msg.counts) {

		if (!expandedCommit.lineCounts.pending.has(path)) continue;

		expandedCommit.lineCounts.pending.delete(path);

		const index = expandedCommit.lineCounts.byPath !== null ? expandedCommit.lineCounts.byPath.get(path) : undefined;

		if (index === undefined || index >= expandedCommit.fileChanges.length) continue;

		const file = expandedCommit.fileChanges[index] as { additions: number | null, deletions: number | null };

		file.additions = msg.counts[path].additions;

		file.deletions = msg.counts[path].deletions;

		const record = recordsByIndex.get(index);

		if (record !== undefined) patchFileRowCounts(record, expandedCommit.fileChanges[index]);

	}

	const clearPendingPath = (path: string) => {

		if (!expandedCommit.lineCounts.pending!.delete(path)) return;

		const index = expandedCommit.lineCounts.byPath !== null ? expandedCommit.lineCounts.byPath.get(path) : undefined;

		if (index === undefined || index >= expandedCommit.fileChanges!.length) return;

		const record = recordsByIndex.get(index);

		if (record !== undefined) patchFileRowCounts(record, expandedCommit.fileChanges![index]);

	};

	// The batch failed (or a path was dropped from it - e.g. a binary file): clear only the
	// pending entries this batch covered (never paths still queued or in flight from another
	// batch), and patch their DOM rows so `(+…|-…)` placeholders disappear cleanly
	if (msg.error !== null) {

		expandedCommit.lineCounts.queue = [];
		expandedCommit.lineCounts.queueIndex = 0;

		for (const path of Array.from(expandedCommit.lineCounts.pending)) clearPendingPath(path);

	} else if (Array.isArray(msg.paths)) {

		for (const path of msg.paths) {

			if (!(path in msg.counts)) clearPendingPath(path);

		}

	}

	const statElem = document.querySelector('#cdvFilesHeader .cdvmFilesStat');
	if (statElem !== null) statElem.innerHTML = getMobileFilesStatHtml(expandedCommit.fileChanges, expandedCommit.lineCounts.pending);

	pumpLineCountsChunk(view);

}


function renderCommitDetailsView(view: GitGraphView, refresh: boolean) {

	const expandedCommit = view.expandedCommit;

	if (expandedCommit === null || (!isCdvDocked(view) && expandedCommit.commitElem === null)) return;



	const expandedCommitLoaded = typeof view.commitLookup[expandedCommit.commitHash] === 'number';

	if (!expandedCommit.loading && !expandedCommitLoaded) return; // The commit is no longer loaded (e.g. after a refresh)



	let elem = document.getElementById('cdv'), html = '<div id="cdvContent">', isDocked = isCdvDocked(view);

	const commitOrder = getCommitOrder(view, expandedCommit.commitHash, expandedCommit.compareWithHash === null ? expandedCommit.commitHash : expandedCommit.compareWithHash);

	const codeReviewPossible = !expandedCommit.loading && commitOrder.to !== UNCOMMITTED;

	const isMobile = view.isMobileLayout();
	const mobileActionsPossible = isMobile && !expandedCommit.loading && expandedCommit.compareWithHash === null && expandedCommitLoaded;
	const externalDiffPossible = !expandedCommit.loading && (expandedCommit.compareWithHash !== null || (expandedCommitLoaded && view.commits[view.commitLookup[expandedCommit.commitHash]].parents.length > 0));


	// The file view controls: in the toolbar, or in the mobile sheet's "Files" section header
	const fileViewBtnsHtml = '<button type="button" id="cdvFileViewTypeList" class="cdvControlBtn cdvFileViewTypeBtn" title="' + strings.fileListViewTitle + '" aria-label="' + strings.fileListViewTitle + '">' + SVG_ICONS.fileList + '</button><button type="button" id="cdvFileViewTypeTree" class="cdvControlBtn cdvFileViewTypeBtn" title="' + strings.fileTreeViewTitle + '" aria-label="' + strings.fileTreeViewTitle + '">' + SVG_ICONS.fileTree + '</button><button type="button" id="cdvCollapse" class="cdvControlBtn cdvFolderBtn" title="' + strings.collapseFoldersTitle + '" aria-label="' + strings.collapseFoldersTitle + '">' + SVG_ICONS.collapseAll + '</button><button type="button" id="cdvExpand" class="cdvControlBtn cdvFolderBtn" title="' + strings.expandFoldersTitle + '" aria-label="' + strings.expandFoldersTitle + '">' + SVG_ICONS.expandAll + '</button>';



	if (elem === null) {

		elem = document.createElement(isDocked ? 'div' : 'tr');

		elem.id = 'cdv';

		elem.className = isDocked ? 'docked' : 'inline';

		setCdvHeight(view, elem, isDocked);

		if (isDocked) {

			document.body.appendChild(elem);

		} else if (expandedCommit.commitElem !== null) {

			insertAfter(elem, expandedCommit.commitElem);

		}

	} else if (!isDocked && expandedCommit.commitElem !== null && elem.previousElementSibling !== expandedCommit.commitElem) {

		// The row identity changed under it (e.g. a table rebuild elsewhere) - move the EXISTING
		// element to sit after the (possibly new) commit row instead of destroying and recreating
		// it: a plain refresh of the same open commit (unrelated data elsewhere changing) never hits
		// this branch, so its scroll position, event listeners and DOM identity are left completely
		// untouched - what used to look like the commit "reopening" on every background refresh.

		insertAfter(elem, expandedCommit.commitElem);

	}



	// The fade-in animation (see #cdv.inline / #cdv.docked in main.css) restarts whenever the
	// element is disconnected and reconnected to the document - which happens even when its DOM
	// reference is carefully preserved and reinserted (a table rebuild replaces the WHOLE table
	// element the row used to belong to). Let it play once, on the render that actually opens the
	// commit; every later render of the same open commit explicitly disables it, so no amount of
	// background refreshing can make the panel visibly flash again.
	elem.style.animation = expandedCommit.entered ? 'none' : '';

	expandedCommit.entered = true;



	if (expandedCommit.loading) {

		html += '<div id="cdvLoading">' + SVG_ICONS.loading + ' ' + (expandedCommit.compareWithHash === null ? expandedCommit.commitHash !== UNCOMMITTED ? strings.loadingCommitDetails : strings.loadingUncommittedChanges : strings.loadingCommitComparison) + '</div>';

	} else {

		html += '<div id="cdvSummary">';

		if (expandedCommit.compareWithHash === null) {

			// Commit details should be shown

			if (expandedCommit.commitHash !== UNCOMMITTED) {

				const textFormatter = new TextFormatter(view.commits, view.gitRepos[view.currentRepo].issueLinkingConfig, {

					commits: true,

					emoji: true,

					issueLinking: true,

					markdown: view.config.markdown,

					multiline: true,

					urls: true

				});

				const commitDetails = expandedCommit.commitDetails!;

				if (view.isMobileLayout()) {
					html += renderMobileCommitSummary(view, expandedCommit, commitDetails, textFormatter);
				} else {

					const parents = commitDetails.parents.length > 0

						? commitDetails.parents.map((parent: string) => {

							const escapedParent = escapeHtml(parent);

							return typeof view.commitLookup[parent] === 'number'

								? '<span class="' + CLASS_INTERNAL_URL + '" data-type="commit" data-value="' + escapedParent + '" tabindex="-1">' + escapedParent + '</span>'

								: escapedParent;

						}).join(', ')

						: strings.noneValue;

					const safeAvatar = expandedCommit.avatar !== null && isSafeAvatarSrc(expandedCommit.avatar) ? expandedCommit.avatar : null;
					html += '<span class="cdvSummaryTop' + (safeAvatar !== null ? ' withAvatar' : '') + '"><span class="cdvSummaryTopRow"><span class="cdvSummaryKeyValues">'

						+ strings.cdvCommitLabel + escapeHtml(commitDetails.hash) + '<br>'

						+ strings.cdvParentsLabel + parents + '<br>'

						+ strings.cdvAuthorLabel + escapeHtml(commitDetails.author) + (commitDetails.authorEmail !== '' ? ' &lt;<a class="' + CLASS_EXTERNAL_URL + '" href="mailto:' + escapeHtml(commitDetails.authorEmail) + '" tabindex="-1">' + escapeHtml(commitDetails.authorEmail) + '</a>&gt;' : '') + '<br>'

						+ (commitDetails.authorDate !== commitDetails.committerDate ? strings.cdvAuthorDateLabel + formatLongDate(commitDetails.authorDate) + '<br>' : '')

						+ strings.cdvCommitterLabel + escapeHtml(commitDetails.committer) + (commitDetails.committerEmail !== '' ? ' &lt;<a class="' + CLASS_EXTERNAL_URL + '" href="mailto:' + escapeHtml(commitDetails.committerEmail) + '" tabindex="-1">' + escapeHtml(commitDetails.committerEmail) + '</a>&gt;' : '') + (commitDetails.signature !== null ? generateSignatureHtml(commitDetails.signature) : '') + '<br>'

						+ (commitDetails.authorDate !== commitDetails.committerDate ? strings.cdvCommitterDateLabel : strings.cdvDateLabel) + formatLongDate(commitDetails.committerDate)

						+ '</span>'

						+ (safeAvatar !== null ? '<span class="cdvSummaryAvatar"><img src="' + escapeHtml(safeAvatar) + '"></span>' : '')

						+ '</span></span><br><br>' + renderCommitMessageBody(view, expandedCommit, commitDetails.body, textFormatter);

				}

			} else {

				html += mobileNote(view, strings.displayingUncommitted);

			}

		} else {

			// Commit comparison should be shown

			html += mobileNote(view, formatStr(strings.displayingChangesFromTo, commitOrder.from, commitOrder.to !== UNCOMMITTED ? commitOrder.to : strings.uncommittedChangesLabel));

		}

		const filesFilterHtml = view.config.commitDetailsView.fileListPathFilter && expandedCommit.fileChanges!.length > 0 ? '<div id="cdvFilesFilterBar"><input id="cdvFilesFilter" type="text" placeholder="' + escapeHtml(strings.cdvFilterFilesPlaceholder) + '" autocomplete="off"><span id="cdvFilesFilterCount"></span></div>' : '';
		html += '</div>' + (isMobile ? renderMobileFilesHeader(expandedCommit.fileChanges!, expandedCommit.lineCounts.pending, fileViewBtnsHtml) : '') + '<div id="cdvFiles">' + filesFilterHtml + generateFileViewHtml(view, expandedCommit, expandedCommit.fileTree!, expandedCommit.fileChanges!, expandedCommit.lastViewedFile, expandedCommit.contextMenuOpen.fileView, getFileViewType(view), commitOrder.to === UNCOMMITTED, expandedCommit.lineCounts.pending) + '</div><div id="cdvDivider"></div>';

	}

		html += '</div><div id="cdvControls"><button type="button" id="cdvClose" class="cdvControlBtn" title="' + strings.dialogClose + '" aria-label="' + strings.dialogClose + '">' + SVG_ICONS.close + '</button>' +

		// The mobile sheet's toolbar is a title bar: close, the commit's name, then its actions
		(isMobile ? '<span id="cdvMobileTitle">' + escapeHtml(getMobileCdvTitle(expandedCommit, commitOrder)) + '</span>' : '') +


			(codeReviewPossible ? '<button type="button" id="cdvCodeReview" class="cdvControlBtn">' + SVG_ICONS.review + '</button>' : '') +

			(!expandedCommit.loading && !isMobile ? fileViewBtnsHtml : '') +

		(externalDiffPossible ? '<button type="button" id="cdvExternalDiff" class="cdvControlBtn">' + SVG_ICONS.linkExternal + '</button>' : '') +

		// The mobile layout has no right click: the sheet carries the commit's context menu actions
		(mobileActionsPossible ? '<button type="button" id="cdvMobileActions" class="cdvControlBtn" title="' + strings.mobileMoreActions + '" aria-label="' + strings.mobileMoreActions + '">' + SVG_ICONS.ellipsis + '</button>' : '') +

		'</div><div class="cdvHeightResize"></div>';



	elem.innerHTML = isDocked ? html : '<td><div class="cdvHeightResize"></div></td><td colspan="' + (view.getNumColumns() - 1) + '">' + html + '</td>';

	if (!expandedCommit.loading) setCdvDivider(view);

	if (!isDocked) view.renderGraph();



	if (!refresh) {

		if (isDocked && expandedCommit.commitElem !== null) {

			let elemTop = view.getHeaderHeight() + expandedCommit.commitElem.offsetTop;

			if (elemTop - 8 < view.viewElem.scrollTop) {

				// Commit is above what is visible on screen

				view.viewElem.scroll(0, elemTop - 8);

			} else if (elemTop - view.viewElem.clientHeight + 32 > view.viewElem.scrollTop) {

				// Commit is below what is visible on screen

				view.viewElem.scroll(0, elemTop - view.viewElem.clientHeight + 32);

			}

		} else {

			let elemTop = view.getHeaderHeight() + elem.offsetTop, cdvHeight = view.gitRepos[view.currentRepo].cdvHeight;

			if (view.config.commitDetailsView.autoCenter) {

				// Center Commit Detail View setting is enabled

				// elemTop - commit height [24px] + (commit details view height + commit height [24px]) / 2 - (view height) / 2

				view.viewElem.scroll(0, elemTop - 12 + (cdvHeight - view.viewElem.clientHeight) / 2);

			} else if (elemTop - 32 < view.viewElem.scrollTop) {

				// Commit Detail View is opening above what is visible on screen

				// elemTop - commit height [24px] - desired gap from top [8px] < view scroll offset

				view.viewElem.scroll(0, elemTop - 32);

			} else if (elemTop + cdvHeight - view.viewElem.clientHeight + 8 > view.viewElem.scrollTop) {

				// Commit Detail View is opening below what is visible on screen

				// elemTop + commit details view height + desired gap from bottom [8px] - view height > view scroll offset

				view.viewElem.scroll(0, elemTop + cdvHeight - view.viewElem.clientHeight + 8);

			}

		}

	}



	makeCdvResizable(view);

	const markdownToggle = document.getElementById('cdvMarkdownToggle');
	if (markdownToggle !== null) {
		makeKeyboardActivatable(markdownToggle);
		markdownToggle.addEventListener('click', () => toggleCommitMessageMarkdown(view));
	}

	document.getElementById('cdvClose')!.addEventListener('click', () => {

		closeCommitDetails(view, true);

	});

	const mobileActionsBtn = document.getElementById('cdvMobileActions');
	if (mobileActionsBtn !== null) {
		mobileActionsBtn.addEventListener('click', (e) => {
			// Open the commit row's own context menu (the table's contextmenu handler builds it), as
			// the bottom action sheet of the mobile stylesheet. The click must not reach the
			// document listener that closes any open context menu.
			e.stopPropagation();
			const commitElem = view.expandedCommit !== null ? view.expandedCommit.commitElem : null;
			if (commitElem === null || !commitElem.isConnected) return;
			const rect = mobileActionsBtn.getBoundingClientRect();
			commitElem.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left, clientY: rect.bottom }));
		});
	}



	if (!expandedCommit.loading) {

		makeCdvFileViewInteractive(view);

		renderCdvFileViewTypeBtns(view);

		renderCdvExternalDiffBtn(view);

		makeCdvDividerDraggable(view);



		observeElemScroll('cdvSummary', expandedCommit.scrollTop.summary, (scrollTop) => {

			if (view.expandedCommit === null) return;

			view.expandedCommit.scrollTop.summary = scrollTop;

			if (view.expandedCommit.contextMenuOpen.summary) {

				view.expandedCommit.contextMenuOpen.summary = false;

				contextMenu.close();

			}

		}, () => view.saveState());



		observeElemScroll(getCdvFilesScrollElemId(view), expandedCommit.scrollTop.fileView, (scrollTop) => {

			if (view.expandedCommit === null) return;

			view.expandedCommit.scrollTop.fileView = scrollTop;

			scheduleVisibleLineCounts(view);

			if (view.expandedCommit.contextMenuOpen.fileView > -1) {

				view.expandedCommit.contextMenuOpen.fileView = -1;

				contextMenu.close();

			}

		}, () => view.saveState());



		document.getElementById('cdvFileViewTypeTree')!.addEventListener('click', () => {

			changeFileViewType(view, GG.FileViewType.Tree);

		});



		document.getElementById('cdvFileViewTypeList')!.addEventListener('click', () => {

			changeFileViewType(view, GG.FileViewType.List);

		});

		document.getElementById('cdvCollapse')!.addEventListener('click', () => {

			openFolders(view, false);

		});

		document.getElementById('cdvExpand')!.addEventListener('click', () => {

			openFolders(view, true);

		});



		if (codeReviewPossible) {

			renderCodeReviewBtn(view);

			document.getElementById('cdvCodeReview')!.addEventListener('click', (e) => {

				const expandedCommit = view.expandedCommit;

				if (expandedCommit === null || e.target === null) return;

				let sourceElem = <HTMLElement>(<Element>e.target).closest('#cdvCodeReview')!;

				if (sourceElem.classList.contains(CLASS_ACTIVE)) {

					sendMessage({ command: 'endCodeReview', repo: view.currentRepo, id: expandedCommit.codeReview!.id });

					endCodeReview(view);

				} else {

					const commitOrder = getCommitOrder(view, expandedCommit.commitHash, expandedCommit.compareWithHash === null ? expandedCommit.commitHash : expandedCommit.compareWithHash);

					const id = expandedCommit.compareWithHash !== null ? commitOrder.from + '-' + commitOrder.to : expandedCommit.commitHash;

					sendMessage({

						command: 'startCodeReview',

						repo: view.currentRepo,

						id: id,

						commitHash: expandedCommit.commitHash,

						compareWithHash: expandedCommit.compareWithHash,

						files: getFilesInTree(expandedCommit.fileTree!, expandedCommit.fileChanges!),

						lastViewedFile: expandedCommit.lastViewedFile

					});

				}

			});

		}



		if (externalDiffPossible) {

			document.getElementById('cdvExternalDiff')!.addEventListener('click', () => {

				const expandedCommit = view.expandedCommit;

				if (expandedCommit === null || view.gitConfig === null || (view.gitConfig.diffTool === null && view.gitConfig.guiDiffTool === null)) return;

				const commitOrder = getCommitOrder(view, expandedCommit.commitHash, expandedCommit.compareWithHash === null ? expandedCommit.commitHash : expandedCommit.compareWithHash);

				runAction({

					command: 'openExternalDirDiff',

					repo: view.currentRepo,

					fromHash: commitOrder.from,

					toHash: commitOrder.to,

					isGui: view.gitConfig.guiDiffTool !== null

				}, strings.openingExternalDirDiff);

			});

		}

	}

}


function setCdvHeight(view: GitGraphView, elem: HTMLElement, isDocked: boolean) {

	let height = view.gitRepos[view.currentRepo].cdvHeight, windowHeight = window.innerHeight;

	if (height > windowHeight - 40) {

		height = Math.max(windowHeight - 40, 100);

		if (height !== view.gitRepos[view.currentRepo].cdvHeight) {

			view.gitRepos[view.currentRepo].cdvHeight = height;

			view.saveRepoState();

		}

	}



	let heightPx = height + 'px';

	elem.style.height = heightPx;

	if (isDocked) view.viewElem.style.bottom = heightPx;

}


function setCdvDivider(view: GitGraphView) {

	let percent = (view.gitRepos[view.currentRepo].cdvDivider * 100).toFixed(2) + '%';

	let summaryElem = document.getElementById('cdvSummary'), dividerElem = document.getElementById('cdvDivider'), filesElem = document.getElementById('cdvFiles');

	if (summaryElem !== null) summaryElem.style.width = percent;

	if (dividerElem !== null) dividerElem.style.left = percent;

	if (filesElem !== null) filesElem.style.left = percent;

}


function makeCdvResizable(view: GitGraphView) {

	let prevY = -1;



	const processResizingCdvHeight: EventListener = (e) => {

		if (prevY < 0) return;

		let delta = (<MouseEvent>e).pageY - prevY, isDocked = isCdvDocked(view), windowHeight = window.innerHeight;

		prevY = (<MouseEvent>e).pageY;

		let height = view.gitRepos[view.currentRepo].cdvHeight + (isDocked ? -delta : delta);

		if (height < 100) height = 100;

		else if (height > 600) height = 600;

		if (height > windowHeight - 40) height = Math.max(windowHeight - 40, 100);



		if (view.gitRepos[view.currentRepo].cdvHeight !== height) {

			view.gitRepos[view.currentRepo].cdvHeight = height;

			let elem = document.getElementById('cdv');

			if (elem !== null) setCdvHeight(view, elem, isDocked);

			if (!isDocked) view.renderGraph();

		}

	};

	const stopResizingCdvHeight: EventListener = (e) => {

		if (prevY < 0) return;

		processResizingCdvHeight(e);

		view.saveRepoState();

		prevY = -1;

		eventOverlay.remove();

	};



	addListenerToClass('cdvHeightResize', 'mousedown', (e) => {

		prevY = (<MouseEvent>e).pageY;

		eventOverlay.create('rowResize', processResizingCdvHeight, stopResizingCdvHeight);

	});

}


function makeCdvDividerDraggable(view: GitGraphView) {

	let minX = -1, width = -1;



	const processDraggingCdvDivider: EventListener = (e) => {

		if (minX < 0) return;

		let percent = ((<MouseEvent>e).clientX - minX) / width;

		if (percent < 0.2) percent = 0.2;

		else if (percent > 0.8) percent = 0.8;



		if (view.gitRepos[view.currentRepo].cdvDivider !== percent) {

			view.gitRepos[view.currentRepo].cdvDivider = percent;

			setCdvDivider(view);

		}

	};

	const stopDraggingCdvDivider: EventListener = (e) => {

		if (minX < 0) return;

		processDraggingCdvDivider(e);

		view.saveRepoState();

		minX = -1;

		eventOverlay.remove();

	};



	document.getElementById('cdvDivider')!.addEventListener('mousedown', () => {

		const contentElem = document.getElementById('cdvContent');

		if (contentElem === null) return;



		const bounds = contentElem.getBoundingClientRect();

		minX = bounds.left;

		width = bounds.width;

		eventOverlay.create('colResize', processDraggingCdvDivider, stopDraggingCdvDivider);

	});

}


function cdvUpdateFileState(view: GitGraphView, file: GG.GitFileChange, fileElem: HTMLElement, isReviewed: boolean | null, fileWasViewed: boolean) {

	const expandedCommit = view.expandedCommit, filesElem = document.getElementById('cdvFiles'), filePath = file.newFilePath;

	if (expandedCommit === null || expandedCommit.fileTree === null || filesElem === null) return;



	if (fileWasViewed) {

		expandedCommit.lastViewedFile = filePath;

		let lastViewedElem = document.getElementById('cdvLastFileViewed');

		if (lastViewedElem !== null) lastViewedElem.remove();

		lastViewedElem = document.createElement('span');

		lastViewedElem.id = 'cdvLastFileViewed';

		lastViewedElem.className = 'gg-helpTooltip';
		lastViewedElem.dataset.tooltip = strings.lastFileViewedTitle;
		lastViewedElem.setAttribute('aria-label', strings.lastFileViewedTitle);
		lastViewedElem.tabIndex = 0;
		lastViewedElem.innerHTML = SVG_ICONS.eyeOpen;

		insertBeforeFirstChildWithClass(lastViewedElem, fileElem, 'fileTreeFileAction');

	}



	if (expandedCommit.codeReview !== null) {

		if (isReviewed !== null) {

			if (isReviewed) {

				expandedCommit.codeReview.remainingFiles = expandedCommit.codeReview.remainingFiles.filter((path: string) => path !== filePath);

			} else {

				expandedCommit.codeReview.remainingFiles.push(filePath);

			}



			alterFileTreeFileReviewed(expandedCommit.fileTree, filePath, isReviewed);

			updateFileTreeHtmlFileReviewed(filesElem, expandedCommit.fileTree, filePath);

		}



		sendMessage({

			command: 'updateCodeReview',

			repo: view.currentRepo,

			id: expandedCommit.codeReview.id,

			remainingFiles: expandedCommit.codeReview.remainingFiles,

			lastViewedFile: expandedCommit.lastViewedFile

		});



		if (expandedCommit.codeReview.remainingFiles.length === 0) {

			expandedCommit.codeReview = null;

			renderCodeReviewBtn(view);

		}

	}



	view.saveState();

}


function isCdvDocked(view: GitGraphView) {

	// The mobile layout always docks it: there it is a full-screen sheet over the commit list,
	// not a panel expanded between two rows of a table a phone screen can barely show
	return view.config.commitDetailsView.location === GG.CommitDetailsViewLocation.DockedToBottom || view.isMobileLayout();

}


function isCdvOpen(view: GitGraphView, commitHash: string, compareWithHash: string | null) {

	return view.expandedCommit !== null && view.expandedCommit.commitHash === commitHash && view.expandedCommit.compareWithHash === compareWithHash;

}


function getCommitOrder(view: GitGraphView, hash1: string, hash2: string) {

	if (view.commitLookup[hash1] > view.commitLookup[hash2]) {

		return { from: hash1, to: hash2 };

	} else {

		return { from: hash2, to: hash1 };

	}

}


function getFileViewType(view: GitGraphView) {

	return view.gitRepos[view.currentRepo].fileViewType === GG.FileViewType.Default

		? view.config.commitDetailsView.fileViewType

		: view.gitRepos[view.currentRepo].fileViewType;

}


function setFileViewType(view: GitGraphView, type: GG.FileViewType) {

	view.gitRepos[view.currentRepo].fileViewType = type;

	view.saveRepoState();

}


/**
 * Render a commit message body: as block-level Markdown (with a toggle to switch to the plain
 * inline-formatted view) when the `git-graph-rs.markdown` setting is on and the message looks
 * like it contains Markdown, otherwise exactly as before (inline formatting only).
 */
function renderCommitMessageBody(view: GitGraphView, expandedCommit: ExpandedCommit, body: string, textFormatter: TextFormatter): string {
	const offerToggle = view.config.markdown && hasMarkdown(body);
	const showMarkdown = offerToggle && expandedCommit.showMarkdown;
	return '<span id="cdvMessageBody">' + (showMarkdown ? renderMarkdown(body) : textFormatter.format(body)) + '</span>'
		+ (offerToggle ? '<span id="cdvMarkdownToggle" class="cdvMarkdownToggle" role="button" tabindex="0">' + escapeHtml(showMarkdown ? strings.plainTextToggleLabel : strings.markdownToggleLabel) + '</span>' : '');
}

/**
 * The commit message as the message block shows it: whole in the wide layout; in the mobile
 * sheet without its subject, which is the sheet's title there.
 */
function getCdvMessageBody(view: GitGraphView, body: string) {
	if (!view.isMobileLayout()) return body;
	const newline = body.indexOf('\n');
	return newline < 0 ? '' : body.substring(newline + 1).replace(/^\s*\n/, '').replace(/\s+$/, '');
}

/**
 * The element the file list scrolls in: #cdvFiles in the wide layout; in the mobile sheet the
 * whole #cdvContent scrolls (summary and files together), and #cdvFiles never does. Its scroll
 * position is kept in `scrollTop.fileView`, so a re-render (every background refresh rebuilds the
 * sheet) restores it instead of jumping back to the top.
 */
function getCdvFilesScrollElemId(view: GitGraphView) {
	return view.isMobileLayout() ? 'cdvContent' : 'cdvFiles';
}

/** The mobile sheet's title bar text: the abbreviated commit, or what is being compared. */
function getMobileCdvTitle(expandedCommit: ExpandedCommit, commitOrder: { from: string, to: string }) {
	if (expandedCommit.compareWithHash !== null) return abbrevCommit(commitOrder.from) + ' → ' + (commitOrder.to !== UNCOMMITTED ? abbrevCommit(commitOrder.to) : strings.mobileUncommittedTitle);
	return expandedCommit.commitHash !== UNCOMMITTED ? abbrevCommit(expandedCommit.commitHash) : strings.mobileUncommittedTitle;
}

/** A sentence standing in for the commit summary (uncommitted changes, a comparison): a card in the mobile sheet. */
function mobileNote(view: GitGraphView, html: string) {
	return view.isMobileLayout() ? '<div class="cdvmNote">' + html + '</div>' : html;
}

/**
 * The commit summary of the mobile sheet, laid out like a message in a phone app: the subject as
 * the title, a byline (avatar, author, date), the rest of the message, then the commit's facts as
 * a grouped list. The parents keep the internal links of the wide layout (tapping one opens it).
 */
function renderMobileCommitSummary(view: GitGraphView, expandedCommit: ExpandedCommit, commitDetails: GG.GitCommitDetails, textFormatter: TextFormatter) {
	const label = (labelHtml: string) => labelHtml.replace(/<[^>]*>/g, '').replace(/\s*[:：]\s*$/, '');
	const fact = (labelHtml: string, valueHtml: string, className: string = '') => '<div class="cdvmFact"><span class="cdvmFactLabel">' + label(labelHtml) + '</span><span class="cdvmFactValue' + (className !== '' ? ' ' + className : '') + '">' + valueHtml + '</span></div>';
	const person = (name: string, email: string) => escapeHtml(name) + (email !== '' ? '<a class="cdvmEmail ' + CLASS_EXTERNAL_URL + '" href="mailto:' + escapeHtml(email) + '" tabindex="-1">' + escapeHtml(email) + '</a>' : '');

	const subject = commitDetails.body.split(/\r?\n/)[0];
	const body = getCdvMessageBody(view, commitDetails.body);
	const parents = commitDetails.parents.length > 0
		? commitDetails.parents.map((parent) => {
			const escapedParent = escapeHtml(parent);
			return typeof view.commitLookup[parent] === 'number'
				? '<span class="cdvmChip ' + CLASS_INTERNAL_URL + '" data-type="commit" data-value="' + escapedParent + '" tabindex="-1" title="' + escapedParent + '">' + abbrevCommit(parent) + '</span>'
				: '<span class="cdvmChip" title="' + escapedParent + '">' + abbrevCommit(parent) + '</span>';
		}).join('')
		: strings.noneValue;
	const sameCommitter = commitDetails.committer === commitDetails.author && commitDetails.committerEmail === commitDetails.authorEmail;

	return '<div class="cdvmHeader">'
		+ '<div class="cdvmTitle">' + textFormatter.format(subject) + '</div>'
		+ '<div class="cdvmByline">' + getMobileAvatarHtml(commitDetails.author, expandedCommit.avatar)
		+ '<span class="cdvmByText"><span class="cdvmAuthor">' + escapeHtml(commitDetails.author) + '</span><span class="cdvmDate" title="' + escapeHtml(formatLongDate(commitDetails.authorDate)) + '">' + formatMediumDate(commitDetails.authorDate) + '</span></span></div>'
		+ '</div>'
		+ (body !== '' || (view.config.markdown && hasMarkdown(commitDetails.body)) ? '<div class="cdvmMessage">' + renderCommitMessageBody(view, expandedCommit, body, textFormatter) + '</div>' : '')
		+ '<div class="cdvmFacts">'
		+ fact(strings.cdvCommitLabel, escapeHtml(commitDetails.hash), 'cdvmMono')
		+ fact(strings.cdvParentsLabel, parents)
		+ fact(strings.cdvAuthorLabel, person(commitDetails.author, commitDetails.authorEmail))
		+ (!sameCommitter || commitDetails.signature !== null ? fact(strings.cdvCommitterLabel, person(commitDetails.committer, commitDetails.committerEmail) + (commitDetails.signature !== null ? generateSignatureHtml(commitDetails.signature) : '')) : '')
		+ (commitDetails.authorDate !== commitDetails.committerDate ? fact(strings.cdvCommitterDateLabel, formatMediumDate(commitDetails.committerDate)) : '')
		+ '</div>';
}

/** A round avatar: the fetched one, else the author's initials on a colour derived from the name. */
function getMobileAvatarHtml(name: string, avatar: string | null) {
	if (avatar !== null && isSafeAvatarSrc(avatar)) return '<span class="cdvmAvatar"><img src="' + escapeHtml(avatar) + '"></span>';
	const words = name.trim().split(/\s+/).filter((w) => w !== '');
	// A CJK name is written without spaces: its first character stands for it. (Code point ranges
	// rather than a regex: the minifier would turn a regex's escapes into literal characters,
	// which break the bundle wherever it is not decoded as UTF-8.)
	const isCjk = Array.from(name).some((ch) => {
		const cp = ch.codePointAt(0)!;
		return (cp >= 0x3040 && cp <= 0x30FF) || (cp >= 0x3400 && cp <= 0x9FFF) || (cp >= 0xAC00 && cp <= 0xD7AF);
	});
	const initials = words.length === 0 ? '?'
		: isCjk ? Array.from(words[0])[0]
			: words.slice(0, 2).map((w) => Array.from(w)[0]).join('').toUpperCase();
	let hash = 0;
	for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) | 0;
	return '<span class="cdvmAvatar" style="--cdvm-avatar-hue:' + (Math.abs(hash) % 360) + '">' + escapeHtml(initials) + '</span>';
}

/** The mobile sheet's "Files" section header: how many files changed, the line totals, the file view controls. */
function renderMobileFilesHeader(fileChanges: ReadonlyArray<GG.GitFileChange>, pendingCounts: ReadonlySet<string> | null, fileViewBtnsHtml: string) {
	return '<div id="cdvFilesHeader"><span class="cdvmFilesCount">' + (fileChanges.length === 1 ? strings.mobileFileChanged : formatStr(strings.mobileFilesChanged, fileChanges.length.toLocaleString())) + '</span>'
		+ '<span class="cdvmFilesStat">' + getMobileFilesStatHtml(fileChanges, pendingCounts) + '</span>'
		+ '<span class="cdvmFileViewBtns">' + fileViewBtnsHtml + '</span></div>';
}

/** The "+A −D" line totals of the mobile "Files" header: empty until every file's counts have arrived. */
function getMobileFilesStatHtml(fileChanges: ReadonlyArray<GG.GitFileChange>, pendingCounts: ReadonlySet<string> | null) {
	if (pendingCounts !== null && pendingCounts.size > 0) return '';
	let additions = 0, deletions = 0;
	for (const file of fileChanges) {
		if (file.additions !== null) additions += file.additions;
		if (file.deletions !== null) deletions += file.deletions;
	}
	return additions + deletions > 0 ? '<span class="cdvmAdd">+' + additions.toLocaleString() + '</span><span class="cdvmDel">\u2212' + deletions.toLocaleString() + '</span>' : '';
}

/** Flips the Markdown/Plain toggle for the currently open commit, re-rendering only the message body and its toggle control (no full panel re-render, so nothing scrolls or flashes). */
function toggleCommitMessageMarkdown(view: GitGraphView) {
	const expandedCommit = view.expandedCommit;
	if (expandedCommit === null || expandedCommit.commitDetails === null || expandedCommit.commitHash === UNCOMMITTED) return;

	expandedCommit.showMarkdown = !expandedCommit.showMarkdown;

	const textFormatter = new TextFormatter(view.commits, view.gitRepos[view.currentRepo].issueLinkingConfig, {
		commits: true,
		emoji: true,
		issueLinking: true,
		markdown: view.config.markdown,
		multiline: true,
		urls: true
	});
	const bodyElem = document.getElementById('cdvMessageBody'), toggleElem = document.getElementById('cdvMarkdownToggle');
	if (bodyElem === null || toggleElem === null) return;

	const body = getCdvMessageBody(view, expandedCommit.commitDetails.body);
	bodyElem.innerHTML = expandedCommit.showMarkdown ? renderMarkdown(body) : textFormatter.format(body);
	toggleElem.textContent = expandedCommit.showMarkdown ? strings.plainTextToggleLabel : strings.markdownToggleLabel;
}

function changeFileViewType(view: GitGraphView, type: GG.FileViewType) {

	const expandedCommit = view.expandedCommit;

	if (expandedCommit === null || expandedCommit.fileTree === null || expandedCommit.fileChanges === null) return;

	setFileViewType(view, type);

	regenerateFileView(view, type);

}


/**
 * Re-generate the file view's HTML in place (a view-type switch, expand/collapse all). This is
 * the one path that must rebuild every OPEN folder from the model, so it also restores the
 * previous scroll position and re-applies an active filter query afterwards.
 */
function regenerateFileView(view: GitGraphView, type: GG.FileViewType) {

	const expandedCommit = view.expandedCommit, filesElem = document.getElementById('cdvFiles');

	if (expandedCommit === null || expandedCommit.fileTree === null || expandedCommit.fileChanges === null || filesElem === null) return;

	const prevFilterInput = <HTMLInputElement | null>document.getElementById('cdvFilesFilter');
	const prevQuery = prevFilterInput !== null ? prevFilterInput.value : '';

	const scrollElemId = getCdvFilesScrollElemId(view), scrollElem = document.getElementById(scrollElemId);
	const scrollTop = scrollElem !== null ? scrollElem.scrollTop : 0;

	closeCdvContextMenuIfOpen(expandedCommit);

	const commitOrder = getCommitOrder(view, expandedCommit.commitHash, expandedCommit.compareWithHash === null ? expandedCommit.commitHash : expandedCommit.compareWithHash);

	const filesFilterHtml = view.config.commitDetailsView.fileListPathFilter && expandedCommit.fileChanges.length > 0 ? '<div id="cdvFilesFilterBar"><input id="cdvFilesFilter" type="text" placeholder="' + escapeHtml(strings.cdvFilterFilesPlaceholder) + '" autocomplete="off"><span id="cdvFilesFilterCount"></span></div>' : '';
	filesElem.innerHTML = filesFilterHtml + generateFileViewHtml(view, expandedCommit, expandedCommit.fileTree, expandedCommit.fileChanges, expandedCommit.lastViewedFile, expandedCommit.contextMenuOpen.fileView, type, commitOrder.to === UNCOMMITTED, expandedCommit.lineCounts.pending);

	if (scrollElem !== null) scrollElem.scrollTop = scrollTop;

	makeCdvFileViewInteractive(view);

	if (prevQuery !== '') {
		const newFilterInput = <HTMLInputElement | null>document.getElementById('cdvFilesFilter');
		if (newFilterInput !== null) {
			newFilterInput.value = prevQuery;
			newFilterInput.dispatchEvent(new Event('input'));
		}
	}

	renderCdvFileViewTypeBtns(view);

	scheduleVisibleLineCounts(view);

}


function openFolders(view: GitGraphView, open: boolean) {

	const expandedCommit = view.expandedCommit;

	if (expandedCommit === null || expandedCommit.fileTree === null) return;

	// Model-driven rather than a walk of the rendered rows: a large commit's collapsed folders
	// have no rendered rows to walk, and expanding all of them is exactly the case where every
	// row must be built (explicitly asked for), while collapsing all drops the view back to its
	// top level. The invisible root folder always stays open — only its entries are toggled.
	const setOpen = (folder: FileTreeFolder) => {

		folder.open = open;

		const keys = Object.keys(folder.contents);

		for (let i = 0; i < keys.length; i++) {

			const cur = folder.contents[keys[i]];

			if (cur.type === 'folder') setOpen(cur);

		}

	};

	const keys = Object.keys(expandedCommit.fileTree.contents);

	for (let i = 0; i < keys.length; i++) {

		const cur = expandedCommit.fileTree.contents[keys[i]];

		if (cur.type === 'folder') setOpen(cur);

	}

	regenerateFileView(view, getFileViewType(view));

	view.saveState();

}


/**
 * Apply the path filter to the rendered file view, decided from the MODEL: a file row is shown
 * iff its path matches, and a folder is shown iff any file under it matches — including files
 * whose rows are not rendered (a large commit's collapsed folders are built only when expanded),
 * so filtering behaves the same whether a subtree was built eagerly or is still lazy. Also
 * refreshes the match counter with the model-wide totals.
 */
function applyCdvFileListFilter(view: GitGraphView) {

	const expandedCommit = view.expandedCommit, filesElem = document.getElementById('cdvFiles');

	if (expandedCommit === null || expandedCommit.fileChanges === null || expandedCommit.fileTree === null || filesElem === null) return;

	const query = cdvFileListFilterQuery();

	const records = filesElem.querySelectorAll<HTMLElement>('.fileTreeFileRecord');

	for (let i = 0; i < records.length; i++) {

		const file = expandedCommit.fileChanges[parseInt(records[i].dataset.index!)];

		const match = file !== undefined && fileMatchesQuery(file, query);

		const li = records[i].parentElement;

		if (li !== null) li.style.display = match ? '' : 'none';

	}

	const folders = filesElem.querySelectorAll<HTMLElement>('.fileTreeFolder');

	for (let i = 0; i < folders.length; i++) {

		const li = folders[i].parentElement;

		if (li === null) continue;

		const folder = getChildByPathSegment(expandedCommit.fileTree, decodeURIComponent(folders[i].dataset.folderpath!));

		li.style.display = folder !== null && folder.type === 'folder' && folderContainsMatch(folder, query, expandedCommit.fileChanges) ? '' : 'none';

	}

	const countElem = document.getElementById('cdvFilesFilterCount');

	if (countElem !== null) {

		let matchCount = 0;

		for (let i = 0; i < expandedCommit.fileChanges.length; i++) {

			if (fileMatchesQuery(expandedCommit.fileChanges[i], query)) matchCount++;

		}

		countElem.textContent = query === '' ? '' : matchCount + '/' + expandedCommit.fileChanges.length;

	}

}


/**
 * Attach one delegated handler per event + row class, scoped to the file view. The tree builds a
 * folder's rows on first expansion, so rows appear long after makeCdvFileViewInteractive() ran;
 * adding a listener to each element at that point misses them (a large commit's subfolder, file
 * and context menu stayed dead). The handlers read the row from e.target themselves.
 */
const cdvDelegatedHandlers = new Set<string>();
function addCdvDelegatedListener(event: string, className: string, listener: EventListener) {
	const key = event + ' ' + className;
	if (cdvDelegatedHandlers.has(key)) return;
	cdvDelegatedHandlers.add(key);
	document.addEventListener(event, (e) => {
		const target = e.target;
		if (target === null || !(target instanceof Element)) return;
		const row = target.closest('.' + className);
		if (row === null || row.closest('#cdvFiles') === null) return;
		listener(e);
	});
}

function makeCdvFileViewInteractive(view: GitGraphView) {

	const filterInput = <HTMLInputElement | null>document.getElementById('cdvFilesFilter');
	if (filterInput !== null) {
		filterInput.addEventListener('input', () => {
			applyCdvFileListFilter(view);
			// In list mode the visible row set itself changes with the query, so the window is
			// rebuilt from it (tree mode's rows just toggle their display above).
			if (getFileViewType(view) === GG.FileViewType.List) updateFileListWindow(view);
		});
	}

	// List mode's windowed rendering follows the file list's own scroll position. The scroll
	// element survives a regeneration (only its contents are replaced), so the guard keeps the
	// wiring to one listener per element across repeated re-wirings of the interactions.
	const fileListScrollElem = document.getElementById(getCdvFilesScrollElemId(view));
	if (fileListScrollElem !== null && fileListScrollElem.dataset.fileListWindowWired === undefined) {
		fileListScrollElem.dataset.fileListWindowWired = '1';
		let fileListWindowRaf = 0;
		fileListScrollElem.addEventListener('scroll', () => {
			if (fileListWindowRaf !== 0) return;
			fileListWindowRaf = window.requestAnimationFrame(() => {
				fileListWindowRaf = 0;
				updateFileListWindow(view);
			});
		});
	}

	const getFileElemOfEventTarget = (target: EventTarget) => <HTMLElement>(<Element>target).closest('.fileTreeFileRecord');

	const getFileOfFileElem = (fileChanges: ReadonlyArray<GG.GitFileChange>, fileElem: HTMLElement) => fileChanges[parseInt(fileElem.dataset.index!)];

	// Whether this file's line counts have not settled yet — a still-loading file must be treated
	// as (optimistically) text, exactly like the file tree's own row rendering does, so a click
	// racing the background batch never mistakes "not known yet" for "known to be binary".
	const isFileCountsPending = (file: GG.GitFileChange, expandedCommit: ExpandedCommit) => expandedCommit.lineCounts.pending !== null && expandedCommit.lineCounts.pending.has(file.newFilePath);



	const getCommitHashForFile = (file: GG.GitFileChange, expandedCommit: ExpandedCommit) => {

		const commit = view.commits[view.commitLookup[expandedCommit.commitHash]];

		if (expandedCommit.compareWithHash !== null) {

			return getCommitOrder(view, expandedCommit.commitHash, expandedCommit.compareWithHash).to;

		} else if (commit.stash !== null && file.type === GG.GitFileStatus.Untracked) {

			return commit.stash.untrackedFilesHash!;

		} else {

			return expandedCommit.commitHash;

		}

	};



	// A stash's untracked file is diffed as though it were freshly Added against the stash's
	// synthetic untracked-files commit (see triggerViewFileDiff below), rather than taking
	// viewDiff's "just open the file" shortcut for Untracked - so binary detection must key off
	// that effective status, not the file's own Untracked type, or a binary untracked file in a
	// stash slips past fileIsBinary's Untracked exclusion and opens a garbled native diff.
	const effectiveDiffFileType = (expandedCommit: ExpandedCommit, file: GG.GitFileChange): GG.GitFileStatus => {
		if (file.type !== GG.GitFileStatus.Untracked || expandedCommit.compareWithHash !== null) return file.type;
		const commit = view.commits[view.commitLookup[expandedCommit.commitHash]];
		return commit !== undefined && commit.stash !== null ? GG.GitFileStatus.Added : file.type;
	};

	const triggerViewFileDiff = (file: GG.GitFileChange, fileElem: HTMLElement) => {

		const expandedCommit = view.expandedCommit;

		if (expandedCommit === null) return;



		let commit = view.commits[view.commitLookup[expandedCommit.commitHash]], fromHash: string, toHash: string, fileStatus = file.type;

		// A stash's untracked files are diffed against the stash's untracked-files tree, which
		// no line counts are ever requested for (Untracked files never carry counts): the
		// counts-based binary heuristic below can never decide them, so it must not be asked.
		let isStashUntracked = false;

		if (expandedCommit.compareWithHash !== null) {

			// Commit Comparison

			const commitOrder = getCommitOrder(view, expandedCommit.commitHash, expandedCommit.compareWithHash);

			fromHash = commitOrder.from;

			toHash = commitOrder.to;

		} else if (commit !== undefined && commit.stash !== null) {

			// Stash Commit

			if (fileStatus === GG.GitFileStatus.Untracked) {

				fromHash = commit.stash.untrackedFilesHash!;

				toHash = commit.stash.untrackedFilesHash!;

				fileStatus = GG.GitFileStatus.Added;

				isStashUntracked = true;

			} else {

				fromHash = commit.stash.baseHash;

				toHash = expandedCommit.commitHash;

			}

		} else {

			// Single Commit

			fromHash = expandedCommit.commitHash;

			toHash = expandedCommit.commitHash;

		}



		cdvUpdateFileState(view, file, fileElem, true, true);

		// A binary/image file has no textual diff for the native Diff View: it opens the
		// standalone Binary Compare tab instead (the same one the Commit Comparison View uses).
		// Checked against `fileStatus` (not `file.type`): a stash's untracked file is remapped to
		// Added above and no longer takes viewDiff's "just open the file" shortcut for Untracked.
		// A stash's untracked file skips the heuristic entirely — its counts never settle, so
		// "counts are null" would misroute every one of them (text files included) into the hex
		// comparison, which cannot show a text diff.
		if (!isStashUntracked && fileIsBinary(file, fileStatus, isFileCountsPending(file, expandedCommit), toHash === UNCOMMITTED)) {

			sendMessage({ command: 'viewDiffBinary', repo: view.currentRepo, fromHash: fromHash, toHash: toHash, oldFilePath: file.oldFilePath, newFilePath: file.newFilePath, type: fileStatus });

		} else {

			sendMessage({ command: 'viewDiff', repo: view.currentRepo, fromHash: fromHash, toHash: toHash, oldFilePath: file.oldFilePath, newFilePath: file.newFilePath, type: fileStatus });

		}

	};



	const triggerCopyFilePath = (file: GG.GitFileChange, absolute: boolean) => {

		sendMessage({ command: 'copyFilePath', repo: view.currentRepo, filePath: file.newFilePath, absolute: absolute });

	};



	const triggerResetFileToRevision = (file: GG.GitFileChange, fileElem: HTMLElement) => {

		const expandedCommit = view.expandedCommit;

		if (expandedCommit === null) return;



		const commitHash = getCommitHashForFile(file, expandedCommit);

		dialog.showConfirmation(formatStr(strings.resetFileConfirm, escapeHtml(file.newFilePath), abbrevCommit(commitHash)), strings.yesResetFile, () => {

			runAction({ command: 'resetFileToRevision', repo: view.currentRepo, commitHash: commitHash, filePath: file.newFilePath }, strings.resettingFile);

		}, {

			type: TargetType.CommitDetailsView,

			hash: commitHash,

			elem: fileElem

		});

	};



	const triggerViewFileAtRevision = (file: GG.GitFileChange, fileElem: HTMLElement) => {

		const expandedCommit = view.expandedCommit;

		if (expandedCommit === null) return;



		cdvUpdateFileState(view, file, fileElem, true, true);

		sendMessage({ command: 'viewFileAtRevision', repo: view.currentRepo, hash: getCommitHashForFile(file, expandedCommit), filePath: file.newFilePath });

	};



	const triggerViewFileDiffWithWorkingFile = (file: GG.GitFileChange, fileElem: HTMLElement) => {

		const expandedCommit = view.expandedCommit;

		if (expandedCommit === null) return;



		cdvUpdateFileState(view, file, fileElem, null, true);

		sendMessage({ command: 'viewDiffWithWorkingFile', repo: view.currentRepo, hash: getCommitHashForFile(file, expandedCommit), filePath: file.newFilePath });

	};



	const triggerOpenFile = (file: GG.GitFileChange, fileElem: HTMLElement) => {

		const expandedCommit = view.expandedCommit;

		if (expandedCommit === null) return;



		cdvUpdateFileState(view, file, fileElem, true, true);

		sendMessage({ command: 'openFile', repo: view.currentRepo, hash: getCommitHashForFile(file, expandedCommit), filePath: file.newFilePath });

	};



	addCdvDelegatedListener('click', 'fileTreeFolder', (e) => {

		let expandedCommit = view.expandedCommit;

		if (expandedCommit === null || expandedCommit.fileTree === null || expandedCommit.fileChanges === null || e.target === null) return;



		let sourceElem = <HTMLElement>(<Element>e.target).closest('.fileTreeFolder');

		let parent = sourceElem.parentElement!;

		parent.classList.toggle('closed');

		let isOpen = !parent.classList.contains('closed');

		parent.children[0].children[0].innerHTML = isOpen ? SVG_ICONS.openFolder : SVG_ICONS.closedFolder;

		parent.children[1].classList.toggle('hidden');

		alterFileTreeFolderOpen(expandedCommit.fileTree, decodeURIComponent(sourceElem.dataset.folderpath!), isOpen);

		if (isOpen && parent.children[1].children.length === 0) {

			// The folder was collapsed when the view was generated (a large commit opens collapsed
			// and builds each folder's rows on demand): its rows exist only in the model, so this
			// expansion generates them. The folder is resolved through the full path recorded on
			// the folder header span; a rebuilt row must also respect an active filter query.
			const folder = getChildByPathSegment(expandedCommit.fileTree, decodeURIComponent(sourceElem.dataset.folderpath!));

			if (folder !== null && folder.type === 'folder') {

				const commitOrder = getCommitOrder(view, expandedCommit.commitHash, expandedCommit.compareWithHash === null ? expandedCommit.commitHash : expandedCommit.compareWithHash);

				parent.children[1].innerHTML = generateFolderChildrenHtml(folder, expandedCommit.fileChanges, expandedCommit.lastViewedFile, expandedCommit.contextMenuOpen.fileView, commitOrder.to === UNCOMMITTED, expandedCommit.lineCounts.pending);

				// Freshly built rows are visible by default and every row around them already
				// carries its display state from the last input event, so only an active query
				// gives this walk anything to do.
				if (cdvFileListFilterQuery() !== '') applyCdvFileListFilter(view);

			}

		}

		view.saveState();

		scheduleVisibleLineCounts(view);

	});



	addCdvDelegatedListener('click', 'fileTreeRepo', (e) => {

		if (e.target === null) return;

		view.loadRepos(view.gitRepos, null, {

			repo: decodeURIComponent((<HTMLElement>(<Element>e.target).closest('.fileTreeRepo')).dataset.path!)

		});

	});



	addCdvDelegatedListener('click', 'fileTreeFile', (e) => {

		const expandedCommit = view.expandedCommit;

		if (expandedCommit === null || expandedCommit.fileChanges === null || e.target === null) return;



		const sourceElem = <HTMLElement>(<Element>e.target).closest('.fileTreeFile'), fileElem = getFileElemOfEventTarget(e.target);

		if (!sourceElem.classList.contains('gitDiffPossible')) return;

		triggerViewFileDiff(getFileOfFileElem(expandedCommit.fileChanges, fileElem), fileElem);

	});



	addCdvDelegatedListener('click', 'copyGitFile', (e) => {

		const expandedCommit = view.expandedCommit;

		if (expandedCommit === null || expandedCommit.fileChanges === null || e.target === null) return;



		const fileElem = getFileElemOfEventTarget(e.target);

		triggerCopyFilePath(getFileOfFileElem(expandedCommit.fileChanges, fileElem), true);

	});



	addCdvDelegatedListener('click', 'viewGitFileAtRevision', (e) => {

		const expandedCommit = view.expandedCommit;

		if (expandedCommit === null || expandedCommit.fileChanges === null || e.target === null) return;



		const fileElem = getFileElemOfEventTarget(e.target);

		triggerViewFileAtRevision(getFileOfFileElem(expandedCommit.fileChanges, fileElem), fileElem);

	});



	addCdvDelegatedListener('click', 'openGitFile', (e) => {

		const expandedCommit = view.expandedCommit;

		if (expandedCommit === null || expandedCommit.fileChanges === null || e.target === null) return;



		const fileElem = getFileElemOfEventTarget(e.target);

		triggerOpenFile(getFileOfFileElem(expandedCommit.fileChanges, fileElem), fileElem);

	});



	addCdvDelegatedListener('contextmenu', 'fileTreeFileRecord', (e: Event) => {

		handledEvent(e);

		const expandedCommit = view.expandedCommit;

		if (expandedCommit === null || expandedCommit.fileChanges === null || e.target === null) return;

		const fileElem = getFileElemOfEventTarget(e.target);

		const file = getFileOfFileElem(expandedCommit.fileChanges, fileElem);

		const commitOrder = getCommitOrder(view, expandedCommit.commitHash, expandedCommit.compareWithHash === null ? expandedCommit.commitHash : expandedCommit.compareWithHash);

		const isUncommitted = commitOrder.to === UNCOMMITTED;



		closeCdvContextMenuIfOpen(expandedCommit);

		expandedCommit.contextMenuOpen.fileView = parseInt(fileElem.dataset.index!);



		const target: ContextMenuTarget & CommitTarget = {

			type: TargetType.CommitDetailsView,

			hash: expandedCommit.commitHash,

			index: view.commitLookup[expandedCommit.commitHash],

			elem: fileElem

		};

		// "View Diff" now covers every file (as a text or a binary/image comparison); the other
		// two actions below still only understand text, so they stay hidden for a binary file.
		const isBinary = fileIsBinary(file, effectiveDiffFileType(expandedCommit, file), isFileCountsPending(file, expandedCommit), isUncommitted);

		const fileExistsAtThisRevision = file.type !== GG.GitFileStatus.Deleted && !isUncommitted;

		const fileExistsAtThisRevisionAndDiffPossible = fileExistsAtThisRevision && !isBinary;

		const codeReviewInProgressAndNotReviewed = expandedCommit.codeReview !== null && expandedCommit.codeReview.remainingFiles.includes(file.newFilePath);

		const visibility = view.config.contextMenuActionsVisibility.commitDetailsViewFile;



		contextMenu.show([

			[

				{

					title: strings.cdvMenuViewDiff,

					visible: visibility.viewDiff,

					onClick: () => triggerViewFileDiff(file, fileElem)

				},

				{

					title: strings.cdvMenuViewFileAtRevision,

					visible: visibility.viewFileAtThisRevision && fileExistsAtThisRevisionAndDiffPossible,

					onClick: () => triggerViewFileAtRevision(file, fileElem)

				},

				{

					title: strings.cdvMenuViewDiffWithWorkingFile,

					visible: visibility.viewDiffWithWorkingFile && fileExistsAtThisRevisionAndDiffPossible,

					onClick: () => triggerViewFileDiffWithWorkingFile(file, fileElem)

				},

				{

					title: strings.cdvMenuOpenFile,

					visible: visibility.openFile && file.type !== GG.GitFileStatus.Deleted,

					onClick: () => triggerOpenFile(file, fileElem)

				}

			],

			[

				{

					title: strings.cdvMenuMarkReviewed,

					visible: visibility.markAsReviewed && codeReviewInProgressAndNotReviewed,

					onClick: () => cdvUpdateFileState(view, file, fileElem, true, false)

				},

				{

					title: strings.cdvMenuMarkNotReviewed,

					visible: visibility.markAsNotReviewed && expandedCommit.codeReview !== null && !codeReviewInProgressAndNotReviewed,

					onClick: () => cdvUpdateFileState(view, file, fileElem, false, false)

				}

			],

			[

				{

					title: strings.cdvMenuResetFileToRevision + ELLIPSIS,

					visible: visibility.resetFileToThisRevision && fileExistsAtThisRevision && expandedCommit.compareWithHash === null,

					onClick: () => triggerResetFileToRevision(file, fileElem)

				}

			],

			[

				{

					title: strings.cdvMenuCopyAbsolutePath,

					visible: visibility.copyAbsoluteFilePath,

					onClick: () => triggerCopyFilePath(file, true)

				},

				{

					title: strings.cdvMenuCopyRelativePath,

					visible: visibility.copyRelativeFilePath,

					onClick: () => triggerCopyFilePath(file, false)

				}

			]

		], false, target, <MouseEvent>e, isCdvDocked(view) ? document.body : view.viewElem, () => {

			expandedCommit.contextMenuOpen.fileView = -1;

		});

	});

}


function renderCdvFileViewTypeBtns(view: GitGraphView) {

	if (view.expandedCommit === null) return;

	let treeBtnElem = document.getElementById('cdvFileViewTypeTree'), listBtnElem = document.getElementById('cdvFileViewTypeList');

	if (treeBtnElem === null || listBtnElem === null) return;



	let listView = getFileViewType(view) === GG.FileViewType.List;

	alterClass(treeBtnElem, CLASS_ACTIVE, !listView);

	alterClass(listBtnElem, CLASS_ACTIVE, listView);

	setFolderBtns();

	function setFolderBtns() {

		let btns = document.getElementsByClassName('cdvFolderBtn');

		for (let i = 0; i < btns.length; i++) {

			if (listView)

				btns[i].classList.add('hidden');

			else

				btns[i].classList.remove('hidden');

		}

	}

}


function renderCdvExternalDiffBtn(view: GitGraphView) {

	if (view.expandedCommit === null) return;

	const externalDiffBtnElem = document.getElementById('cdvExternalDiff');

	if (externalDiffBtnElem === null) return;



	alterClass(externalDiffBtnElem, CLASS_ENABLED, view.gitConfig !== null && (view.gitConfig.diffTool !== null || view.gitConfig.guiDiffTool !== null));

	const toolName = view.gitConfig !== null

		? view.gitConfig.guiDiffTool !== null

			? view.gitConfig.guiDiffTool

			: view.gitConfig.diffTool

		: null;

	externalDiffBtnElem.title = strings.externalDiffTitle + (toolName !== null ? formatStr(strings.externalDiffWithTool, toolName) : '');
	externalDiffBtnElem.setAttribute('aria-label', externalDiffBtnElem.title);

}


function closeCdvContextMenuIfOpen(expandedCommit: ExpandedCommit) {

	if (expandedCommit.contextMenuOpen.summary || expandedCommit.contextMenuOpen.fileView > -1) {

		expandedCommit.contextMenuOpen.summary = false;

		expandedCommit.contextMenuOpen.fileView = -1;

		contextMenu.close();

	}

}


function startCodeReview(view: GitGraphView, commitHash: string, compareWithHash: string | null, codeReview: GG.CodeReview) {

	if (view.expandedCommit === null || view.expandedCommit.commitHash !== commitHash || view.expandedCommit.compareWithHash !== compareWithHash) return;

	saveAndRenderCodeReview(view, codeReview);

}


function endCodeReview(view: GitGraphView) {

	if (view.expandedCommit === null || view.expandedCommit.codeReview === null) return;

	saveAndRenderCodeReview(view, null);

}


function saveAndRenderCodeReview(view: GitGraphView, codeReview: GG.CodeReview | null) {

	let filesElem = document.getElementById('cdvFiles');

	if (view.expandedCommit === null || view.expandedCommit.fileTree === null || filesElem === null) return;



	view.expandedCommit.codeReview = codeReview;

	setFileTreeReviewed(view.expandedCommit.fileTree, codeReview === null);

	view.saveState();

	renderCodeReviewBtn(view);

	updateFileTreeHtml(filesElem, view.expandedCommit.fileTree);

}


function renderCodeReviewBtn(view: GitGraphView) {

	if (view.expandedCommit === null) return;

	let btnElem = document.getElementById('cdvCodeReview');

	if (btnElem === null) return;



	let active = view.expandedCommit.codeReview !== null;

	alterClass(btnElem, CLASS_ACTIVE, active);

	btnElem.title = active ? strings.endCodeReviewTitle : strings.startCodeReviewTitle;
	btnElem.setAttribute('aria-label', btnElem.title);

}
