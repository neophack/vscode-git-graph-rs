/* File Tree Helpers (commit details view file tree / file list rendering and state) */

function generateFileViewHtml(view: GitGraphView, expandedCommit: ExpandedCommit, folder: FileTreeFolder, gitFiles: ReadonlyArray<GG.GitFileChange>, lastViewedFile: string | null, fileContextMenuOpen: number, type: GG.FileViewType, isUncommitted: boolean, pendingCounts: ReadonlySet<string> | null) {
	if (type !== GG.FileViewType.List) {
		// The list-mode window cache belongs to the list render: dropping it on a tree render
		// keeps a tree-mode session from pinning the whole display-ordered row list in memory
		// (a list render rebuilds it from the model, so nothing needs to be preserved).
		expandedCommit.fileListRows = null;
		expandedCommit.fileListWindow = null;
		return generateFileTreeHtml(folder, gitFiles, lastViewedFile, fileContextMenuOpen, isUncommitted, pendingCounts, true);
	}
	return generateFileListHtml(view, expandedCommit, folder, gitFiles, lastViewedFile, fileContextMenuOpen, isUncommitted, pendingCounts);
}

/**
 * The rows one folder's <ul> contains. A folder's children are only generated when it is OPEN:
 * for a commit touching thousands of files, a fully-collapsed tree renders its top level only,
 * and each expansion fills one folder's <ul> on demand (see the fileTreeFolder click handler) —
 * the eagerly-built hidden subtrees of the old rendering were the dominant memory cost of
 * opening a large commit. Regeneration paths (a view refresh, expand/collapse all) re-enter
 * here for every open folder, so an open folder's <ul> is always the full one.
 */
function generateFolderChildrenHtml(folder: FileTreeFolder, gitFiles: ReadonlyArray<GG.GitFileChange>, lastViewedFile: string | null, fileContextMenuOpen: number, isUncommitted: boolean, pendingCounts: ReadonlySet<string> | null): string {
	return sortFolderKeys(folder).map((key) => {
		const cur = folder.contents[key];
		return cur.type === 'folder'
			? generateFileTreeHtml(cur, gitFiles, lastViewedFile, fileContextMenuOpen, isUncommitted, pendingCounts, false)
			: generateFileTreeLeafHtml(cur.name, cur, gitFiles, lastViewedFile, fileContextMenuOpen, isUncommitted, pendingCounts);
	}).join('');
}

function generateFileTreeHtml(folder: FileTreeFolder, gitFiles: ReadonlyArray<GG.GitFileChange>, lastViewedFile: string | null, fileContextMenuOpen: number, isUncommitted: boolean, pendingCounts: ReadonlySet<string> | null, topLevelFolder: boolean): string {
	const curFolderInfo = topLevelFolder || !initialState.config.commitDetailsView.fileTreeCompactFolders
		? { folder: folder, name: folder.name, pathSeg: folder.name }
		: getCurrentFolderInfo(folder, folder.name, folder.name);

	const children = curFolderInfo.folder.open ? generateFolderChildrenHtml(curFolderInfo.folder, gitFiles, lastViewedFile, fileContextMenuOpen, isUncommitted, pendingCounts) : '';

	return (topLevelFolder ? '' : '<li' + (curFolderInfo.folder.open ? '' : ' class="closed"') + ' data-pathseg="' + encodeURIComponent(curFolderInfo.pathSeg) + '"><span class="fileTreeFolder' + (curFolderInfo.folder.reviewed ? '' : ' pendingReview') + '" title="./' + escapeHtml(curFolderInfo.folder.folderPath) + '" data-folderpath="' + encodeURIComponent(curFolderInfo.folder.folderPath) + '"><span class="fileTreeFolderIcon">' + (curFolderInfo.folder.open ? SVG_ICONS.openFolder : SVG_ICONS.closedFolder) + '</span><span class="gitFolderName">' + escapeHtml(curFolderInfo.name) + '</span></span>') +
		'<ul class="fileTreeFolderContents' + (curFolderInfo.folder.open ? '' : ' hidden') + '">' + children + '</ul>' +
		(topLevelFolder ? '' : '</li>');
}

function getCurrentFolderInfo(folder: FileTreeFolder, name: string, pathSeg: string): { folder: FileTreeFolder, name: string, pathSeg: string } {
	const keys = Object.keys(folder.contents);
	let child: FileTreeNode;
	return keys.length === 1 && (child = folder.contents[keys[0]]).type === 'folder'
		? getCurrentFolderInfo(<FileTreeFolder>child, name + ' / ' + child.name, pathSeg + '/' + child.name)
		: { folder: folder, name: name, pathSeg: pathSeg };
}

/* ---------- Windowed list mode ---------- */

/**
 * How many rows beyond the viewport list mode still renders on each side, so a fast scroll does
 * not land on empty spacer space before the window catches up.
 */
const FILE_LIST_WINDOW_BUFFER = 30;

/**
 * The viewport height assumed while generating the list, before the scroll element can be
 * measured (it may not even exist yet on the first paint — the list is a string being built).
 * Scrolling immediately re-computes the window from the real metrics.
 */
const FILE_LIST_DEFAULT_VIEWPORT_PX = 600;

/**
 * The assumed distance from one list row to the next when no layout engine is available to
 * measure it (jsdom); rows are uniform, so once two rows exist their measured pitch is used.
 */
const FILE_LIST_ROW_PITCH = 20;

/** The tree's files in display order — folders recursive, each level sorted — the row list list mode renders from. */
function flattenFileList(folder: FileTreeFolder): FileListRow[] {
	const rows: FileListRow[] = [];
	const walk = (folder: FileTreeFolder, folderPath: string) => {
		const keys = sortFolderKeys(folder);
		for (let i = 0; i < keys.length; i++) {
			const cur = folder.contents[keys[i]];
			const relPath = (folderPath !== '' ? folderPath + '/' : '') + cur.name;
			if (cur.type === 'folder') walk(cur, relPath);
			else rows.push({ relPath: relPath, leaf: cur });
		}
	};
	walk(folder, '');
	return rows;
}

/** The filter query currently typed into the file list's filter box ('' when there is none). */
function cdvFileListFilterQuery(): string {
	const input = <HTMLInputElement | null>document.getElementById('cdvFilesFilter');
	return input !== null ? input.value.trim().toLowerCase() : '';
}

/** Whether a changed file matches the (lowercased, trimmed) filter query ('' matches everything). */
function fileMatchesQuery(file: GG.GitFileChange, query: string): boolean {
	return query === '' || file.newFilePath.toLowerCase().includes(query) || file.oldFilePath.toLowerCase().includes(query);
}

function fileListRowMatches(row: FileListRow, query: string, gitFiles: ReadonlyArray<GG.GitFileChange>): boolean {
	if (query === '') return true;
	if (row.leaf.type === 'repo') {
		return row.leaf.name.toLowerCase().includes(query) || row.relPath.toLowerCase().includes(query);
	}
	const file = gitFiles[row.leaf.index];
	return file !== undefined && fileMatchesQuery(file, query);
}

function fileListVisibleIndices(rows: ReadonlyArray<FileListRow>, query: string, gitFiles: ReadonlyArray<GG.GitFileChange>): number[] {
	const visible: number[] = [];
	for (let i = 0; i < rows.length; i++) if (fileListRowMatches(rows[i], query, gitFiles)) visible.push(i);
	return visible;
}

/**
 * The distance from one rendered row to the next — the li's own height plus its fixed top
 * margin, measured from two adjacent rows when possible. This pitch, not the bare height, is
 * what both the scroll→row arithmetic and the pixel-height spacers must use.
 */
function fileListRowPitch(): number {
	const records = document.querySelectorAll('#cdvFiles .fileTreeFileRecord');
	const liOf = (i: number) => records[i] !== undefined && records[i].parentElement !== null ? <HTMLElement>records[i].parentElement : null;
	const first = liOf(0);
	if (first !== null) {
		const second = liOf(1);
		if (second !== null) {
			const pitch = second.offsetTop - first.offsetTop;
			if (pitch > 0) return pitch;
		}
		const height = first.offsetHeight;
		if (height > 0) return height + 4; // the li's fixed margin-top (main.css `#cdvFiles li`)
	}
	return FILE_LIST_ROW_PITCH;
}

/**
 * The row range of the visible rows that belongs in the DOM: the viewport plus a buffer on both
 * sides. The mobile sheet scrolls the whole panel (#cdvContent) over mixed content, where spacer
 * arithmetic does not hold — there (and whenever nothing is measurable) every row renders.
 */
function fileListWindowFor(view: GitGraphView, visibleCount: number): { start: number, end: number, rowHeight: number } {
	const rowHeight = fileListRowPitch();
	const scrollElem = document.getElementById(getCdvFilesScrollElemId(view));
	const viewportHeight = scrollElem !== null && scrollElem.clientHeight > 0 ? scrollElem.clientHeight : FILE_LIST_DEFAULT_VIEWPORT_PX;
	const scrollTop = scrollElem !== null ? scrollElem.scrollTop : 0;
	if (view.isMobileLayout()) return { start: 0, end: visibleCount, rowHeight: rowHeight };
	const count = Math.ceil(viewportHeight / rowHeight) + 1 + 2 * FILE_LIST_WINDOW_BUFFER;
	const start = Math.max(0, Math.floor(scrollTop / rowHeight) - FILE_LIST_WINDOW_BUFFER);
	return { start: start, end: Math.min(visibleCount, start + count), rowHeight: rowHeight };
}

function fileListRowsHtml(rows: ReadonlyArray<FileListRow>, visible: ReadonlyArray<number>, win: { start: number, end: number, rowHeight: number }, gitFiles: ReadonlyArray<GG.GitFileChange>, lastViewedFile: string | null, fileContextMenuOpen: number, isUncommitted: boolean, pendingCounts: ReadonlySet<string> | null): string {
	let html = '';
	if (win.start > 0) html += '<li class="fileListSpacer" aria-hidden="true" style="height:' + (win.start * win.rowHeight) + 'px"></li>';
	for (let i = win.start; i < win.end; i++) {
		const row = rows[visible[i]];
		html += generateFileTreeLeafHtml(row.relPath, row.leaf, gitFiles, lastViewedFile, fileContextMenuOpen, isUncommitted, pendingCounts);
	}
	if (win.end < visible.length) html += '<li class="fileListSpacer" aria-hidden="true" style="height:' + ((visible.length - win.end) * win.rowHeight) + 'px"></li>';
	return html;
}

function generateFileListHtml(view: GitGraphView, expandedCommit: ExpandedCommit, folder: FileTreeFolder, gitFiles: ReadonlyArray<GG.GitFileChange>, lastViewedFile: string | null, fileContextMenuOpen: number, isUncommitted: boolean, pendingCounts: ReadonlySet<string> | null) {
	// The display-ordered rows depend only on the tree model, so they are reused across re-renders
	// of the same open commit (every background refresh re-enters here; re-flattening re-sorted
	// thousands of folders' keys each time). The cache is dropped whenever the tree itself is
	// replaced (the files-changed paths in showCommitDetails / showCommitComparison) or released
	// by a tree render, and every row attribute is still read fresh at generation time.
	if (expandedCommit.fileListRows === null) expandedCommit.fileListRows = flattenFileList(folder);
	const rows = expandedCommit.fileListRows;
	const filterQuery = cdvFileListFilterQuery();
	const visible = fileListVisibleIndices(rows, filterQuery, gitFiles);
	const win = fileListWindowFor(view, visible.length);
	expandedCommit.fileListWindow = { start: win.start, end: win.end, filterQuery: filterQuery };
	return '<ul class="fileTreeFolderContents">' + fileListRowsHtml(rows, visible, win, gitFiles, lastViewedFile, fileContextMenuOpen, isUncommitted, pendingCounts) + '</ul>';
}

/**
 * Rebuild the windowed list from the current scroll position and filter — the scroll and filter
 * handlers' update path. A window that did not change writes nothing, so a scroll inside the
 * rendered band costs one visibility computation and no DOM work.
 */
function updateFileListWindow(view: GitGraphView) {
	const expandedCommit = view.expandedCommit;
	// The mode guard matters after a list→tree switch: the cached rows of the list render must
	// not be written into the tree's top-level <ul> when it scrolls.
	if (expandedCommit === null || getFileViewType(view) !== GG.FileViewType.List || expandedCommit.fileChanges === null || expandedCommit.fileListRows === null) return;
	const filesElem = document.getElementById('cdvFiles');
	if (filesElem === null) return;
	const ul = <HTMLElement | null>filesElem.querySelector(':scope > ul.fileTreeFolderContents');
	if (ul === null) return;
	const rows = expandedCommit.fileListRows, gitFiles = expandedCommit.fileChanges;
	const filterQuery = cdvFileListFilterQuery();
	const visible = fileListVisibleIndices(rows, filterQuery, gitFiles);
	const win = fileListWindowFor(view, visible.length);
	if (expandedCommit.fileListWindow !== null && expandedCommit.fileListWindow.start === win.start && expandedCommit.fileListWindow.end === win.end && expandedCommit.fileListWindow.filterQuery === filterQuery) return;
	expandedCommit.fileListWindow = { start: win.start, end: win.end, filterQuery: filterQuery };
	const commitOrder = getCommitOrder(view, expandedCommit.commitHash, expandedCommit.compareWithHash === null ? expandedCommit.commitHash : expandedCommit.compareWithHash);
	ul.innerHTML = fileListRowsHtml(rows, visible, win, gitFiles, expandedCommit.lastViewedFile, expandedCommit.contextMenuOpen.fileView, commitOrder.to === UNCOMMITTED, expandedCommit.lineCounts.pending);
}

/** The "M (a → b)" message describing what happened to a file, shown in tooltips. Returns PLAIN text - escape it at the HTML interpolation sites. */
function fileChangeTypeMessage(file: GG.GitFileChange): string {
	return getGitFileChangeTypeName(file.type) + (file.type === GG.GitFileStatus.Renamed ? ' (' + file.oldFilePath + ' → ' + file.newFilePath + ')' : '');
}

/**
 * Whether a file's settled line counts mark it as binary (both null once counts are no longer
 * pending). Every file can be diffed — a binary one just opens the Binary Compare tab's hex or
 * picture view instead of the native text Diff View. Untracked files never carry counts (they
 * are diffed by opening the new file directly, so their content never needs to be known here).
 * A comparison against the working tree never has its counts computed at all (by design - see
 * initialiseLineCounts), so null counts there mean "never asked for", not "binary"; such files
 * fall back to the text Diff View, same as before the Binary Compare tab existed.
 */
function fileIsBinary(file: GG.GitFileChange, type: GG.GitFileStatus, pending: boolean, isUncommitted: boolean): boolean {
	return !isUncommitted && !pending && type !== GG.GitFileStatus.Untracked && file.additions === null && file.deletions === null;
}

/** The tooltip of a file row: what clicking it does, then what happened to it. Only ever called once a file's counts have settled, so it is never in the working-tree comparison case. */
function fileRowTitle(file: GG.GitFileChange): string {
	return strings.clickToViewDiff + (fileIsBinary(file, file.type, false, false) ? strings.binaryFileSuffix : '') + ' • ' + fileChangeTypeMessage(file);
}

/** The `(+N|-M)` counts chip of a modified or renamed text file. */
function fileCountsChipHtml(file: GG.GitFileChange): string {
	const additions = formatStr(file.additions !== 1 ? strings.additionPlural : strings.additionSingular, String(file.additions));
	const deletions = formatStr(file.deletions !== 1 ? strings.deletionPlural : strings.deletionSingular, String(file.deletions));
	return '<span class="fileTreeFileAddDel">(<span ' + helpTooltipAttrs(additions, 'fileTreeFileAdd') + '>+' + file.additions + '</span>|<span ' + helpTooltipAttrs(deletions, 'fileTreeFileDel') + '>-' + file.deletions + '</span>)</span>';
}

/** The placeholder shown in place of the counts chip while they are still being computed. */
const PENDING_COUNTS_CHIP_HTML = '<span class="fileTreeFileAddDel countsPending">(+…|-…)</span>';

function generateFileTreeLeafHtml(name: string, leaf: FileTreeLeaf, gitFiles: ReadonlyArray<GG.GitFileChange>, lastViewedFile: string | null, fileContextMenuOpen: number, isUncommitted: boolean, pendingCounts: ReadonlySet<string> | null) {
	let encodedName = encodeURIComponent(name), escapedName = escapeHtml(name);
	if (leaf.type === 'file') {
		const fileTreeFile: GG.GitFileChange = gitFiles[leaf.index];
		const type = fileTreeFile.type;
		const pending = pendingCounts !== null && pendingCounts.has(fileTreeFile.newFilePath);
		const isBinary = fileIsBinary(fileTreeFile, fileTreeFile.type, pending, isUncommitted);
		const changeTypeMessage = fileChangeTypeMessage(fileTreeFile);
		let countsChip = '';
		if (type !== GG.GitFileStatus.Added && type !== GG.GitFileStatus.Untracked && type !== GG.GitFileStatus.Deleted) {
			countsChip = fileTreeFile.additions !== null && fileTreeFile.deletions !== null
				? fileCountsChipHtml(fileTreeFile)
				: pending ? PENDING_COUNTS_CHIP_HTML : '';
		}
		return '<li data-pathseg="' + encodedName + '"><span class="fileTreeFileRecord' + (leaf.index === fileContextMenuOpen ? ' ' + CLASS_CONTEXT_MENU_ACTIVE : '') + '" data-index="' + leaf.index + '"><span class="fileTreeFile gitDiffPossible' + (leaf.reviewed ? '' : ' ' + CLASS_PENDING_REVIEW) + '" title="' + strings.clickToViewDiff + (isBinary ? strings.binaryFileSuffix : '') + ' • ' + escapeHtml(changeTypeMessage) + '"><span class="fileTreeFileIcon">' + SVG_ICONS.file + '</span><span class="gitFileName ' + type + '">' + escapedName + '</span></span>' +
			(initialState.config.enhancedAccessibility ? '<span ' + helpTooltipAttrs(changeTypeMessage, 'fileTreeFileType') + '>' + type + '</span>' : '') +
			countsChip +
			(fileTreeFile.newFilePath === lastViewedFile ? '<span ' + helpTooltipAttrs(strings.lastFileViewedTitle) + ' id="cdvLastFileViewed">' + SVG_ICONS.eyeOpen + '</span>' : '') +
			'<button type="button" class="copyGitFile fileTreeFileAction" title="' + strings.cdvMenuCopyAbsolutePath + '" aria-label="' + strings.cdvMenuCopyAbsolutePath + '">' + SVG_ICONS.copy + '</button>' +
			(type !== GG.GitFileStatus.Deleted
				? (!isBinary && !isUncommitted ? '<button type="button" class="viewGitFileAtRevision fileTreeFileAction" title="' + strings.cdvMenuViewFileAtRevision + '" aria-label="' + strings.cdvMenuViewFileAtRevision + '">' + SVG_ICONS.commit + '</button>' : '') +
				'<button type="button" class="openGitFile fileTreeFileAction" title="' + strings.cdvMenuOpenFile + '" aria-label="' + strings.cdvMenuOpenFile + '">' + SVG_ICONS.openFile + '</button>'
				: ''
			) + '</span></li>';
	} else {
		return '<li data-pathseg="' + encodedName + '"><span class="fileTreeRepo" data-path="' + encodeURIComponent(leaf.path) + '" title="' + strings.clickToViewRepo + '"><span class="fileTreeRepoIcon">' + SVG_ICONS.closedFolder + '</span>' + escapedName + '</span></li>';
	}
}

/**
 * Patch one rendered file row in place after its line counts arrived — the tooltip and the
 * counts chip — without rebuilding the list, so a background batch never disturbs the view.
 */
function patchFileRowCounts(record: HTMLElement, file: GG.GitFileChange) {
	const fileElem = <HTMLElement>record.children[0]; // span.fileTreeFile
	if (fileElem === null || !fileElem.classList.contains('fileTreeFile')) return;
	const pendingChip = record.querySelector(':scope > .countsPending');
	fileElem.setAttribute('title', fileRowTitle(file));
	if (fileIsBinary(file, file.type, false, false)) {
		const viewAtRevBtn = record.querySelector(':scope > .viewGitFileAtRevision');
		if (viewAtRevBtn !== null) viewAtRevBtn.remove();
	}
	if (pendingChip !== null) {
		if (file.type !== GG.GitFileStatus.Added && file.type !== GG.GitFileStatus.Untracked && file.type !== GG.GitFileStatus.Deleted && file.additions !== null && file.deletions !== null) {
			pendingChip.outerHTML = fileCountsChipHtml(file);
		} else {
			pendingChip.remove();
		}
	}
}

function alterFileTreeFolderOpen(folder: FileTreeFolder, folderPath: string, open: boolean) {
	let path = folderPath.split('/'), i, cur = folder;
	for (i = 0; i < path.length; i++) {
		if (Object.prototype.hasOwnProperty.call(cur.contents, path[i]) && cur.contents[path[i]].type === 'folder') {
			cur = <FileTreeFolder>cur.contents[path[i]];
			if (i === path.length - 1) cur.open = open;
		} else {
			return;
		}
	}
}

function alterFileTreeFileReviewed(folder: FileTreeFolder, filePath: string, reviewed: boolean) {
	let path = filePath.split('/'), i, cur = folder, folders = [folder];
	for (i = 0; i < path.length; i++) {
		if (Object.prototype.hasOwnProperty.call(cur.contents, path[i])) {
			if (i < path.length - 1) {
				if (cur.contents[path[i]].type !== 'folder') break;
				cur = <FileTreeFolder>cur.contents[path[i]];
				folders.push(cur);
			} else if (cur.contents[path[i]].type === 'file') {
				(<FileTreeFile>cur.contents[path[i]]).reviewed = reviewed;
			}
		} else {
			break;
		}
	}

	// Recalculate whether each of the folders leading to the file are now reviewed (deepest first).
	for (i = folders.length - 1; i >= 0; i--) {
		let keys = Object.keys(folders[i].contents), entireFolderReviewed = true;
		for (let j = 0; j < keys.length; j++) {
			let cur = folders[i].contents[keys[j]];
			if ((cur.type === 'folder' || cur.type === 'file') && !cur.reviewed) {
				entireFolderReviewed = false;
				break;
			}
		}
		folders[i].reviewed = entireFolderReviewed;
	}
}

function setFileTreeReviewed(folder: FileTreeFolder, reviewed: boolean) {
	folder.reviewed = reviewed;
	let keys = Object.keys(folder.contents);
	for (let i = 0; i < keys.length; i++) {
		let cur = folder.contents[keys[i]];
		if (cur.type === 'folder') {
			setFileTreeReviewed(cur, reviewed);
		} else if (cur.type === 'file') {
			cur.reviewed = reviewed;
		}
	}
}

function calcFileTreeFoldersReviewed(folder: FileTreeFolder) {
	const calc = (folder: FileTreeFolder) => {
		let reviewed = true;
		let keys = Object.keys(folder.contents);
		for (let i = 0; i < keys.length; i++) {
			let cur = folder.contents[keys[i]];
			if ((cur.type === 'folder' && !calc(cur)) || (cur.type === 'file' && !cur.reviewed)) reviewed = false;
		}
		folder.reviewed = reviewed;
		return reviewed;
	};
	calc(folder);
}

function updateFileTreeHtml(elem: HTMLElement, folder: FileTreeFolder) {
	let ul = getChildUl(elem);
	if (ul === null) return;

	for (let i = 0; i < ul.children.length; i++) {
		let li = <HTMLLIElement>ul.children[i];
		if (li.classList.contains('fileListSpacer') || typeof li.dataset.pathseg !== 'string') continue;
		let pathSeg = decodeURIComponent(li.dataset.pathseg);
		let child = getChildByPathSegment(folder, pathSeg);
		if (child === null) continue;
		if (child.type === 'folder') {
			alterClass(<HTMLSpanElement>li.children[0], CLASS_PENDING_REVIEW, !child.reviewed);
			updateFileTreeHtml(li, child);
		} else if (child.type === 'file') {
			alterClass(<HTMLSpanElement>li.children[0].children[0], CLASS_PENDING_REVIEW, !child.reviewed);
		}
	}
}

function updateFileTreeHtmlFileReviewed(elem: HTMLElement, folder: FileTreeFolder, filePath: string) {
	let path = filePath;
	const update = (elem: HTMLElement, folder: FileTreeFolder) => {
		let ul = getChildUl(elem);
		if (ul === null) return;

		for (let i = 0; i < ul.children.length; i++) {
			let li = <HTMLLIElement>ul.children[i];
			if (li.classList.contains('fileListSpacer') || typeof li.dataset.pathseg !== 'string') continue;
			let pathSeg = decodeURIComponent(li.dataset.pathseg);
			if (path === pathSeg || path.startsWith(pathSeg + '/')) {
				let child = getChildByPathSegment(folder, pathSeg);
				if (child === null) break;
				if (child.type === 'folder') {
					alterClass(<HTMLSpanElement>li.children[0], CLASS_PENDING_REVIEW, !child.reviewed);
					path = path.substring(pathSeg.length + 1);
					update(li, child);
				} else if (child.type === 'file') {
					alterClass(<HTMLSpanElement>li.children[0].children[0], CLASS_PENDING_REVIEW, !child.reviewed);
				}
				break;
			}
		}
	};
	update(elem, folder);
}

function getFilesInTree(folder: FileTreeFolder, gitFiles: ReadonlyArray<GG.GitFileChange>) {
	let files: string[] = [];
	const scanFolder = (folder: FileTreeFolder) => {
		let keys = Object.keys(folder.contents);
		for (let i = 0; i < keys.length; i++) {
			let cur = folder.contents[keys[i]];
			if (cur.type === 'folder') {
				scanFolder(cur);
			} else if (cur.type === 'file') {
				files.push(gitFiles[cur.index].newFilePath);
			}
		}
	};
	scanFolder(folder);
	return files;
}

/** Whether any file under the folder matches the filter query (empty query matches everything). Reads the model, so it also holds for subtrees whose rows are not rendered (lazy tree building). */
function folderContainsMatch(folder: FileTreeFolder, query: string, gitFiles: ReadonlyArray<GG.GitFileChange>): boolean {
	if (query === '') return true;
	const keys = Object.keys(folder.contents);
	for (let i = 0; i < keys.length; i++) {
		const cur = folder.contents[keys[i]];
		if (cur.type === 'folder') {
			if (folderContainsMatch(cur, query, gitFiles)) return true;
		} else if (cur.type === 'file') {
			const file = gitFiles[cur.index];
			if (file !== undefined && fileMatchesQuery(file, query)) return true;
		}
	}
	return false;
}

function sortFolderKeys(folder: FileTreeFolder) {
	let keys = Object.keys(folder.contents);
	keys.sort((a, b) => folder.contents[a].type !== 'file' && folder.contents[b].type === 'file' ? -1 : folder.contents[a].type === 'file' && folder.contents[b].type !== 'file' ? 1 : folder.contents[a].name.localeCompare(folder.contents[b].name));
	return keys;
}

function getChildByPathSegment(folder: FileTreeFolder, pathSeg: string): FileTreeNode | null {
	let cur: FileTreeNode = folder, comps = pathSeg.split('/');
	for (let i = 0; i < comps.length; i++) {
		if (cur.type !== 'folder' || !Object.prototype.hasOwnProperty.call(cur.contents, comps[i])) {
			return null;
		}
		cur = cur.contents[comps[i]];
	}
	return cur;
}

function haveFilesChanged(oldFiles: ReadonlyArray<GG.GitFileChange> | null, newFiles: ReadonlyArray<GG.GitFileChange> | null) {
	if ((oldFiles === null) !== (newFiles === null)) {
		return true;
	} else if (oldFiles === null && newFiles === null) {
		return false;
	} else {
		// Only the file identities take part: the line counts are served lazily (the host
		// reports additions/deletions as NULL and the counts settle per file afterwards), so
		// counting them here would declare every refresh response "changed" — rebuilding the
		// tree, dropping the user's folder expansion and resetting every settled count.
		return !arraysEqual(oldFiles!, newFiles!, (a, b) => a.newFilePath === b.newFilePath && a.oldFilePath === b.oldFilePath && a.type === b.type);
	}
}
