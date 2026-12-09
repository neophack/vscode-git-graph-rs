/* File Tree Helpers (commit details view file tree / file list rendering and state) */

function generateFileViewHtml(folder: FileTreeFolder, gitFiles: ReadonlyArray<GG.GitFileChange>, lastViewedFile: string | null, fileContextMenuOpen: number, type: GG.FileViewType, isUncommitted: boolean, pendingCounts: ReadonlySet<string> | null) {
	return type === GG.FileViewType.List
		? generateFileListHtml(folder, gitFiles, lastViewedFile, fileContextMenuOpen, isUncommitted, pendingCounts)
		: generateFileTreeHtml(folder, gitFiles, lastViewedFile, fileContextMenuOpen, isUncommitted, pendingCounts, true);
}

function generateFileTreeHtml(folder: FileTreeFolder, gitFiles: ReadonlyArray<GG.GitFileChange>, lastViewedFile: string | null, fileContextMenuOpen: number, isUncommitted: boolean, pendingCounts: ReadonlySet<string> | null, topLevelFolder: boolean): string {
	const curFolderInfo = topLevelFolder || !initialState.config.commitDetailsView.fileTreeCompactFolders
		? { folder: folder, name: folder.name, pathSeg: folder.name }
		: getCurrentFolderInfo(folder, folder.name, folder.name);

	const children = sortFolderKeys(curFolderInfo.folder).map((key) => {
		const cur = curFolderInfo.folder.contents[key];
		return cur.type === 'folder'
			? generateFileTreeHtml(cur, gitFiles, lastViewedFile, fileContextMenuOpen, isUncommitted, pendingCounts, false)
			: generateFileTreeLeafHtml(cur.name, cur, gitFiles, lastViewedFile, fileContextMenuOpen, isUncommitted, pendingCounts);
	});

	return (topLevelFolder ? '' : '<li' + (curFolderInfo.folder.open ? '' : ' class="closed"') + ' data-pathseg="' + encodeURIComponent(curFolderInfo.pathSeg) + '"><span class="fileTreeFolder' + (curFolderInfo.folder.reviewed ? '' : ' pendingReview') + '" title="./' + escapeHtml(curFolderInfo.folder.folderPath) + '" data-folderpath="' + encodeURIComponent(curFolderInfo.folder.folderPath) + '"><span class="fileTreeFolderIcon">' + (curFolderInfo.folder.open ? SVG_ICONS.openFolder : SVG_ICONS.closedFolder) + '</span><span class="gitFolderName">' + escapeHtml(curFolderInfo.name) + '</span></span>') +
		'<ul class="fileTreeFolderContents' + (curFolderInfo.folder.open ? '' : ' hidden') + '">' + children.join('') + '</ul>' +
		(topLevelFolder ? '' : '</li>');
}

function getCurrentFolderInfo(folder: FileTreeFolder, name: string, pathSeg: string): { folder: FileTreeFolder, name: string, pathSeg: string } {
	const keys = Object.keys(folder.contents);
	let child: FileTreeNode;
	return keys.length === 1 && (child = folder.contents[keys[0]]).type === 'folder'
		? getCurrentFolderInfo(<FileTreeFolder>child, name + ' / ' + child.name, pathSeg + '/' + child.name)
		: { folder: folder, name: name, pathSeg: pathSeg };
}

function generateFileListHtml(folder: FileTreeFolder, gitFiles: ReadonlyArray<GG.GitFileChange>, lastViewedFile: string | null, fileContextMenuOpen: number, isUncommitted: boolean, pendingCounts: ReadonlySet<string> | null) {
	// One accumulator: `concat` per folder copied the whole array, quadratic on large commits.
	const items: { relPath: string, leaf: FileTreeLeaf }[] = [];
	const sortLeaves = (folder: FileTreeFolder, folderPath: string) => {
		let keys = sortFolderKeys(folder);
		for (let i = 0; i < keys.length; i++) {
			let cur = folder.contents[keys[i]];
			let relPath = (folderPath !== '' ? folderPath + '/' : '') + cur.name;
			if (cur.type === 'folder') {
				sortLeaves(cur, relPath);
			} else {
				items.push({ relPath: relPath, leaf: cur });
			}
		}
	};
	sortLeaves(folder, '');
	let html = '';
	for (let i = 0; i < items.length; i++) {
		html += generateFileTreeLeafHtml(items[i].relPath, items[i].leaf, gitFiles, lastViewedFile, fileContextMenuOpen, isUncommitted, pendingCounts);
	}
	return '<ul class="fileTreeFolderContents">' + html + '</ul>';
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
		if (typeof cur.contents[path[i]] !== 'undefined') {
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
		if (typeof cur.contents[path[i]] !== 'undefined') {
			if (i < path.length - 1) {
				cur = <FileTreeFolder>cur.contents[path[i]];
				folders.push(cur);
			} else {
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
		let pathSeg = decodeURIComponent(li.dataset.pathseg!);
		let child = getChildByPathSegment(folder, pathSeg);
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
			let pathSeg = decodeURIComponent(li.dataset.pathseg!);
			if (path === pathSeg || path.startsWith(pathSeg + '/')) {
				let child = getChildByPathSegment(folder, pathSeg);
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

function sortFolderKeys(folder: FileTreeFolder) {
	let keys = Object.keys(folder.contents);
	keys.sort((a, b) => folder.contents[a].type !== 'file' && folder.contents[b].type === 'file' ? -1 : folder.contents[a].type === 'file' && folder.contents[b].type !== 'file' ? 1 : folder.contents[a].name.localeCompare(folder.contents[b].name));
	return keys;
}

function getChildByPathSegment(folder: FileTreeFolder, pathSeg: string) {
	let cur: FileTreeNode = folder, comps = pathSeg.split('/');
	for (let i = 0; i < comps.length; i++) {
		cur = (<FileTreeFolder>cur).contents[comps[i]];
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
