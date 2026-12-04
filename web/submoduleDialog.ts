/**
 * Implements the Git Graph View's Submodule Management Widget: an overlay (matching the
 * SettingsWidget / ReflogView / WorktreeDialog pattern) that displays and manages a repository's
 * submodules in a hierarchical tree structure, supporting arbitrarily nested submodules
 * (main repo -> submodule -> nested submodules ...).
 */
class SubmoduleDialog {
	private readonly view: GitGraphView;
	private readonly widgetElem: HTMLElement;
	private readonly toolbarElem: HTMLElement;
	private readonly contentElem: HTMLElement;
	private isOpen: boolean = false;
	private submodules: ReadonlyArray<GG.GitSubmoduleNode> = [];
	private error: GG.ErrorInfo = null;
	private filterText: string = '';
	private readonly collapsedPaths = new Set<string>();
	private readonly nodeLookup = new Map<string, GG.GitSubmoduleNode>();

	constructor(view: GitGraphView) {
		this.view = view;

		this.widgetElem = document.createElement('div');
		this.widgetElem.id = 'submoduleWidget';
		this.widgetElem.innerHTML = '<h2>' + escapeHtml(strings.submoduleDialogTitle) + '</h2><div id="submoduleToolbar"></div><div id="submoduleContent"></div><div id="submoduleClose"></div>';
		document.body.appendChild(this.widgetElem);

		this.toolbarElem = document.getElementById('submoduleToolbar')!;
		this.contentElem = document.getElementById('submoduleContent')!;

		const closeBtn = document.getElementById('submoduleClose')!;
		closeBtn.innerHTML = SVG_ICONS.close;
		makeKeyboardActivatable(closeBtn);
		closeBtn.addEventListener('click', () => this.close());
	}

	public show() {
		if (this.isOpen) return;
		this.isOpen = true;
		this.filterText = '';
		this.collapsedPaths.clear();
		// The slide-down overlays share the same screen region: opening one closes the others, so
		// they can never stack invisibly on top of each other
		this.view.settingsWidget.close();
		this.view.statisticsView.close();
		this.view.reflogView.close();
		this.view.worktreeDialog.close();
		this.widgetElem.classList.add(CLASS_ACTIVE);
		this.load();
	}

	public close() {
		if (!this.isOpen) return;
		this.isOpen = false;
		this.widgetElem.classList.remove(CLASS_ACTIVE);
		// Clear content so the widget collapses below the off-screen top offset on close
		this.toolbarElem.innerHTML = '';
		this.contentElem.innerHTML = '';
		this.nodeLookup.clear();
	}

	public isVisible() {
		return this.isOpen;
	}

	/** Re-request the submodule tree, e.g. after a mutating submodule action completes. */
	public refresh() {
		if (this.isOpen) this.load();
	}

	private load() {
		this.contentElem.innerHTML = '<div class="submoduleLoading">' + SVG_ICONS.loading + '</div>';
		sendMessage({ command: 'submoduleList', repo: this.view.currentRepo });
	}

	public processListResponse(msg: GG.ResponseSubmoduleList) {
		if (!this.isOpen || (msg.repo !== undefined && msg.repo !== this.view.currentRepo)) return;
		this.submodules = msg.submodules;
		this.error = msg.error;
		this.render();
	}

	private render() {
		this.nodeLookup.clear();
		const stats = this.collectStats(this.submodules);
		this.renderToolbar(stats);

		if (this.error !== null) {
			this.contentElem.innerHTML = '<div class="submoduleError">' + escapeHtml(this.error) + '</div>';
			return;
		}

		if (this.submodules.length === 0) {
			this.contentElem.innerHTML = '<div class="submoduleEmpty">' + escapeHtml(strings.submoduleNoneFound) + '</div>';
			return;
		}

		const query = this.filterText.trim().toLowerCase();
		const filtered = query === '' ? this.submodules : this.filterTree(this.submodules, query);

		const repoState = this.view.getRepoState(this.view.currentRepo);
		const rootName = (repoState !== null && repoState.name !== null ? repoState.name : null) || getRepoName(this.view.currentRepo);

		let html = '<div class="submoduleSummaryBar">'
			+ '<span>' + escapeHtml(formatStr(strings.submoduleSummaryTotal, String(stats.total))) + '</span>'
			+ (stats.nested > 0 ? '<span>' + escapeHtml(formatStr(strings.submoduleSummaryNested, String(stats.nested))) + '</span>' : '')
			+ (stats.uninitialized > 0 ? '<span class="submoduleSummaryWarn">' + escapeHtml(formatStr(strings.submoduleSummaryUninit, String(stats.uninitialized))) + '</span>' : '')
			+ (stats.modified > 0 ? '<span class="submoduleSummaryWarn">' + escapeHtml(formatStr(strings.submoduleSummaryModified, String(stats.modified))) + '</span>' : '')
			+ (stats.dirty > 0 ? '<span class="submoduleSummaryDirty">' + escapeHtml(formatStr(strings.submoduleSummaryDirty, String(stats.dirty))) + '</span>' : '')
			+ '</div>';

		if (filtered.length === 0) {
			html += '<div class="submoduleEmpty">' + escapeHtml(strings.submoduleFilterNoMatch) + '</div>';
			this.contentElem.innerHTML = html;
			return;
		}

		html += '<div class="submoduleTree">'
			+ '<div class="submoduleRootRow">'
			+ '<span class="submoduleRootIcon">' + SVG_ICONS.package + '</span>'
			+ '<span class="submoduleRootName" title="' + escapeHtml(this.view.currentRepo) + '">' + escapeHtml(rootName) + '</span>'
			+ '<span class="submoduleBadge submoduleBadgeRoot">' + escapeHtml(strings.submoduleRootBadge) + '</span>'
			+ '<span class="submoduleBadge submoduleBadgeChildren">' + escapeHtml(formatStr(strings.submoduleChildCountBadge, String(this.submodules.length))) + '</span>'
			+ '</div>'
			+ '<ul class="submoduleTreeList">';

		for (const node of filtered) {
			html += this.renderNode(node, 0, query !== '');
		}
		html += '</ul></div>';

		this.contentElem.innerHTML = html;
		this.bindTreeEvents();
	}

	private renderToolbar(stats: { total: number, hasExpandable: boolean }) {
		const hasSubmodules = stats.total > 0;
		this.toolbarElem.innerHTML = '<div class="submoduleControlsBar">'
			+ '<input id="submoduleFilterInput" type="text" value="' + escapeHtml(this.filterText) + '" placeholder="' + escapeHtml(strings.submoduleFilterPlaceholder) + '"/>'
			+ (stats.hasExpandable
				? '<span id="submoduleExpandAllBtn" ' + helpTooltipAttrs(strings.submoduleExpandAllTitle, 'submoduleIconBtn') + ' role="button" tabindex="0">' + SVG_ICONS.expandAll + '</span>'
				+ '<span id="submoduleCollapseAllBtn" ' + helpTooltipAttrs(strings.submoduleCollapseAllTitle, 'submoduleIconBtn') + ' role="button" tabindex="0">' + SVG_ICONS.collapseAll + '</span>'
				: '')
			+ '<span id="submoduleRefreshBtn" ' + helpTooltipAttrs(strings.refreshTitle, 'submoduleIconBtn') + ' role="button" tabindex="0">' + SVG_ICONS.refresh + '</span>'
			+ '</div>'
			+ '<div class="submoduleToolbarActions">'
			+ '<div id="submoduleAddBtn" class="roundedBtn" role="button" tabindex="0">' + escapeHtml(strings.submoduleAddTitle) + '</div>'
			+ (hasSubmodules
				? '<div id="submoduleUpdateAllBtn" class="roundedBtn" role="button" tabindex="0">' + escapeHtml(strings.submoduleUpdateAllTitle) + '</div>'
				+ '<div id="submoduleSyncAllBtn" class="roundedBtn" role="button" tabindex="0">' + escapeHtml(strings.submoduleSyncAllTitle) + '</div>'
				: '')
			+ '</div>';

		const filterInput = <HTMLInputElement>document.getElementById('submoduleFilterInput')!;
		filterInput.addEventListener('input', () => {
			this.filterText = filterInput.value;
			this.renderTreeOnly();
		});

		const expandAllBtn = document.getElementById('submoduleExpandAllBtn');
		if (expandAllBtn !== null) {
			makeKeyboardActivatable(expandAllBtn);
			expandAllBtn.addEventListener('click', () => {
				this.collapsedPaths.clear();
				this.renderTreeOnly();
			});
		}

		const collapseAllBtn = document.getElementById('submoduleCollapseAllBtn');
		if (collapseAllBtn !== null) {
			makeKeyboardActivatable(collapseAllBtn);
			collapseAllBtn.addEventListener('click', () => {
				this.collectExpandablePaths(this.submodules, this.collapsedPaths);
				this.renderTreeOnly();
			});
		}

		const refreshBtn = document.getElementById('submoduleRefreshBtn')!;
		makeKeyboardActivatable(refreshBtn);
		refreshBtn.addEventListener('click', () => this.load());

		const addBtn = document.getElementById('submoduleAddBtn')!;
		makeKeyboardActivatable(addBtn);
		addBtn.addEventListener('click', () => this.addSubmoduleAction(this.view.currentRepo, null));

		const updateAllBtn = document.getElementById('submoduleUpdateAllBtn');
		if (updateAllBtn !== null) {
			makeKeyboardActivatable(updateAllBtn);
			updateAllBtn.addEventListener('click', () => this.updateSubmoduleAction(this.view.currentRepo, null, null));
		}

		const syncAllBtn = document.getElementById('submoduleSyncAllBtn');
		if (syncAllBtn !== null) {
			makeKeyboardActivatable(syncAllBtn);
			syncAllBtn.addEventListener('click', () => {
				dialog.showForm(strings.submoduleSyncAllConfirm, [
					{ type: DialogInputType.Checkbox, name: strings.submoduleRecursiveCheckbox, value: true, info: strings.submoduleRecursiveInfo }
				], strings.submoduleSyncAction, (values) => {
					runAction({
						command: 'submoduleSync',
						repo: this.view.currentRepo,
						targetRepo: this.view.currentRepo,
						submodulePath: null,
						recursive: <boolean>values[0]
					}, strings.submoduleSyncing);
				}, null);
			});
		}
	}

	/** Re-render only the tree body (keeping filter input focus intact while typing). */
	private renderTreeOnly() {
		this.nodeLookup.clear();
		const stats = this.collectStats(this.submodules);
		if (this.error !== null) {
			this.contentElem.innerHTML = '<div class="submoduleError">' + escapeHtml(this.error) + '</div>';
			return;
		}
		if (this.submodules.length === 0) {
			this.contentElem.innerHTML = '<div class="submoduleEmpty">' + escapeHtml(strings.submoduleNoneFound) + '</div>';
			return;
		}
		const query = this.filterText.trim().toLowerCase();
		const filtered = query === '' ? this.submodules : this.filterTree(this.submodules, query);
		const repoState = this.view.getRepoState(this.view.currentRepo);
		const rootName = (repoState !== null && repoState.name !== null ? repoState.name : null) || getRepoName(this.view.currentRepo);

		let html = '<div class="submoduleSummaryBar">'
			+ '<span>' + escapeHtml(formatStr(strings.submoduleSummaryTotal, String(stats.total))) + '</span>'
			+ (stats.nested > 0 ? '<span>' + escapeHtml(formatStr(strings.submoduleSummaryNested, String(stats.nested))) + '</span>' : '')
			+ (stats.uninitialized > 0 ? '<span class="submoduleSummaryWarn">' + escapeHtml(formatStr(strings.submoduleSummaryUninit, String(stats.uninitialized))) + '</span>' : '')
			+ (stats.modified > 0 ? '<span class="submoduleSummaryWarn">' + escapeHtml(formatStr(strings.submoduleSummaryModified, String(stats.modified))) + '</span>' : '')
			+ (stats.dirty > 0 ? '<span class="submoduleSummaryDirty">' + escapeHtml(formatStr(strings.submoduleSummaryDirty, String(stats.dirty))) + '</span>' : '')
			+ '</div>';

		if (filtered.length === 0) {
			html += '<div class="submoduleEmpty">' + escapeHtml(strings.submoduleFilterNoMatch) + '</div>';
			this.contentElem.innerHTML = html;
			return;
		}

		html += '<div class="submoduleTree">'
			+ '<div class="submoduleRootRow">'
			+ '<span class="submoduleRootIcon">' + SVG_ICONS.package + '</span>'
			+ '<span class="submoduleRootName" title="' + escapeHtml(this.view.currentRepo) + '">' + escapeHtml(rootName) + '</span>'
			+ '<span class="submoduleBadge submoduleBadgeRoot">' + escapeHtml(strings.submoduleRootBadge) + '</span>'
			+ '<span class="submoduleBadge submoduleBadgeChildren">' + escapeHtml(formatStr(strings.submoduleChildCountBadge, String(this.submodules.length))) + '</span>'
			+ '</div>'
			+ '<ul class="submoduleTreeList">';

		for (const node of filtered) {
			html += this.renderNode(node, 0, query !== '');
		}
		html += '</ul></div>';
		this.contentElem.innerHTML = html;
		this.bindTreeEvents();
	}

	private renderNode(node: GG.GitSubmoduleNode, depth: number, forceExpand: boolean): string {
		this.nodeLookup.set(node.fullRelativePath, node);
		const hasChildren = node.children.length > 0;
		const isCollapsed = hasChildren && !forceExpand && this.collapsedPaths.has(node.fullRelativePath);
		const isInitialized = node.status !== GG.GitSubmoduleStatus.Uninitialized;
		const isInGraphRepos = typeof this.view.gitRepos[node.absolutePath] !== 'undefined';

		const toggleHtml = hasChildren
			? '<span class="submoduleToggleBtn' + (isCollapsed ? ' collapsed' : '') + '" role="button" tabindex="0" aria-expanded="' + (!isCollapsed ? 'true' : 'false') + '" title="' + escapeHtml(isCollapsed ? strings.submoduleExpandNodeTitle : strings.submoduleCollapseNodeTitle) + '">' + SVG_ICONS.chevronDown + '</span>'
			: '<span class="submoduleToggleSpacer"></span>';

		const statusBadge = node.status === GG.GitSubmoduleStatus.Uninitialized
			? '<span ' + helpTooltipAttrs(strings.submoduleStatusUninitInfo, 'submoduleBadge submoduleBadgeUninit') + '>' + escapeHtml(strings.submoduleStatusUninit) + '</span>'
			: node.status === GG.GitSubmoduleStatus.Modified
				? '<span ' + helpTooltipAttrs(strings.submoduleStatusModifiedInfo, 'submoduleBadge submoduleBadgeModified') + '>' + escapeHtml(strings.submoduleStatusModified) + '</span>'
				: node.status === GG.GitSubmoduleStatus.Conflict
					? '<span ' + helpTooltipAttrs(strings.submoduleStatusConflictInfo, 'submoduleBadge submoduleBadgeConflict') + '>' + escapeHtml(strings.submoduleStatusConflict) + '</span>'
					: '<span class="submoduleBadge submoduleBadgeClean">' + escapeHtml(strings.submoduleStatusClean) + '</span>';

		const dirtyBadge = node.dirty
			? '<span ' + helpTooltipAttrs(strings.submoduleDirtyInfo, 'submoduleBadge submoduleBadgeDirty') + '>' + escapeHtml(strings.submoduleDirtyBadge) + '</span>'
			: '';

		const childBadge = hasChildren
			? '<span class="submoduleBadge submoduleBadgeChildren">' + escapeHtml(formatStr(strings.submoduleChildCountBadge, String(node.children.length))) + '</span>'
			: '';

		const branchText = !isInitialized
			? '<i>' + escapeHtml(strings.submoduleStatusUninit) + '</i>'
			: node.currentBranch !== null
				? '<span class="submoduleBranchName">' + SVG_ICONS.branch + escapeHtml(node.currentBranch) + '</span>'
				: '<i>' + escapeHtml(strings.worktreeDetached) + '</i>';

		const commitText = '<span class="submoduleCommitHash" title="' + escapeHtml(node.hash) + '">' + escapeHtml(abbrevCommit(node.hash)) + '</span>';
		const trackBranchText = node.configuredBranch !== null
			? '<span class="submoduleTrackBranch" title="' + escapeHtml(strings.submoduleConfiguredBranchTitle) + '">→ ' + escapeHtml(node.configuredBranch) + '</span>'
			: '';
		const urlHtml = node.url !== null
			? '<div class="submoduleUrl" title="' + escapeHtml(node.url) + '">' + escapeHtml(node.url) + '</div>'
			: '';

		const actionsHtml = '<div class="submoduleNodeActions">'
			+ '<span ' + helpTooltipAttrs(strings.submoduleUpdateNodeTitle, 'submoduleActionBtn submoduleUpdateBtn') + ' role="button" tabindex="0">' + SVG_ICONS.download + '</span>'
			+ '<span ' + helpTooltipAttrs(strings.submoduleSyncNodeTitle, 'submoduleActionBtn submoduleSyncBtn') + ' role="button" tabindex="0">' + SVG_ICONS.refresh + '</span>'
			+ (isInitialized
				? '<span ' + helpTooltipAttrs(strings.submoduleAddChildTitle, 'submoduleActionBtn submoduleAddChildBtn') + ' role="button" tabindex="0">' + SVG_ICONS.plus + '</span>'
				: '')
			+ (isInGraphRepos
				? '<span ' + helpTooltipAttrs(strings.submoduleSwitchRepoTitle, 'submoduleActionBtn submoduleViewGraphBtn') + ' role="button" tabindex="0">' + SVG_ICONS.branch + '</span>'
				: '')
			+ (isInitialized
				? '<span ' + helpTooltipAttrs(strings.submoduleOpenTitle, 'submoduleActionBtn submoduleOpenBtn') + ' role="button" tabindex="0">' + SVG_ICONS.openFile + '</span>'
				: '')
			+ '<span ' + helpTooltipAttrs(strings.submoduleCopyPathTitle, 'submoduleActionBtn submoduleCopyBtn') + ' role="button" tabindex="0">' + SVG_ICONS.copy + '</span>'
			+ (isInitialized
				? '<span ' + helpTooltipAttrs(strings.submoduleDeinitTitle, 'submoduleActionBtn submoduleDeinitBtn') + ' role="button" tabindex="0">' + SVG_ICONS.eyeClosed + '</span>'
				: '')
			+ '<span ' + helpTooltipAttrs(strings.submoduleRemoveTitle, 'submoduleActionBtn submoduleRemoveBtn') + ' role="button" tabindex="0">' + SVG_ICONS.trash + '</span>'
			+ '</div>';

		let html = '<li class="submoduleTreeItem" data-full-path="' + escapeHtml(node.fullRelativePath) + '">'
			+ '<div class="submoduleNodeRow" style="--depth:' + depth + '">'
			+ toggleHtml
			+ '<span class="submoduleFolderIcon">' + (hasChildren && !isCollapsed ? SVG_ICONS.openFolder : SVG_ICONS.closedFolder) + '</span>'
			+ '<div class="submoduleNodeMain">'
			+ '<div class="submoduleNodeHeader">'
			+ '<span class="submoduleNodePath" title="' + escapeHtml(node.fullRelativePath) + '">' + escapeHtml(node.path) + '</span>'
			+ statusBadge + dirtyBadge + childBadge
			+ '</div>'
			+ '<div class="submoduleNodeMeta">' + branchText + ' ' + commitText + trackBranchText + '</div>'
			+ urlHtml
			+ '</div>'
			+ actionsHtml
			+ '</div>';

		if (hasChildren && !isCollapsed) {
			html += '<ul class="submoduleTreeList submoduleChildren">';
			for (const child of node.children) {
				html += this.renderNode(child, depth + 1, forceExpand);
			}
			html += '</ul>';
		}

		html += '</li>';
		return html;
	}

	private bindTreeEvents() {
		const getNodeForElem = (elem: HTMLElement): GG.GitSubmoduleNode | null => {
			const item = <HTMLElement | null>elem.closest('.submoduleTreeItem');
			if (item === null) return null;
			const key = item.getAttribute('data-full-path');
			if (key === null) return null;
			return this.nodeLookup.get(key) ?? null;
		};

		const toggles = this.contentElem.querySelectorAll('.submoduleToggleBtn');
		for (let i = 0; i < toggles.length; i++) {
			const btn = <HTMLElement>toggles[i];
			makeKeyboardActivatable(btn);
			btn.addEventListener('click', (e) => {
				e.stopPropagation();
				const node = getNodeForElem(btn);
				if (node === null) return;
				if (this.collapsedPaths.has(node.fullRelativePath)) {
					this.collapsedPaths.delete(node.fullRelativePath);
				} else {
					this.collapsedPaths.add(node.fullRelativePath);
				}
				this.renderTreeOnly();
			});
		}

		const bindAction = (selector: string, handler: (node: GG.GitSubmoduleNode) => void) => {
			const btns = this.contentElem.querySelectorAll(selector);
			for (let i = 0; i < btns.length; i++) {
				const btn = <HTMLElement>btns[i];
				makeKeyboardActivatable(btn);
				btn.addEventListener('click', (e) => {
					e.stopPropagation();
					const node = getNodeForElem(btn);
					if (node !== null) handler(node);
				});
			}
		};

		bindAction('.submoduleUpdateBtn', (node) => {
			this.updateSubmoduleAction(node.parentRepoPath, node.path, node.fullRelativePath);
		});
		bindAction('.submoduleSyncBtn', (node) => {
			runAction({
				command: 'submoduleSync',
				repo: this.view.currentRepo,
				targetRepo: node.parentRepoPath,
				submodulePath: node.path,
				recursive: node.children.length > 0
			}, strings.submoduleSyncing);
		});
		bindAction('.submoduleAddChildBtn', (node) => {
			this.addSubmoduleAction(node.absolutePath, node.fullRelativePath);
		});
		bindAction('.submoduleViewGraphBtn', (node) => {
			this.close();
			this.view.repoDropdown.selectOption(node.absolutePath);
		});
		bindAction('.submoduleOpenBtn', (node) => {
			sendMessage({ command: 'submoduleOpen', path: node.absolutePath });
		});
		bindAction('.submoduleCopyBtn', (node) => {
			sendMessage({ command: 'copyToClipboard', type: strings.submoduleCopyPathType, data: node.absolutePath });
		});
		bindAction('.submoduleDeinitBtn', (node) => {
			dialog.showForm(formatStr(strings.submoduleDeinitConfirm, escapeHtml(node.fullRelativePath)), [
				{ type: DialogInputType.Checkbox, name: strings.submoduleForceCheckbox, value: false, info: strings.submoduleDeinitForceInfo }
			], strings.submoduleDeinitTitle, (values) => {
				runAction({
					command: 'submoduleDeinit',
					repo: this.view.currentRepo,
					targetRepo: node.parentRepoPath,
					submodulePath: node.path,
					force: <boolean>values[0]
				}, strings.submoduleDeiniting);
			}, null);
		});
		bindAction('.submoduleRemoveBtn', (node) => {
			dialog.showForm(formatStr(strings.submoduleRemoveConfirm, escapeHtml(node.fullRelativePath)), [
				{ type: DialogInputType.Checkbox, name: strings.submoduleForceCheckbox, value: false, info: strings.submoduleRemoveForceInfo }
			], strings.submoduleRemoveTitle, (values) => {
				runAction({
					command: 'submoduleRemove',
					repo: this.view.currentRepo,
					targetRepo: node.parentRepoPath,
					submodulePath: node.path,
					force: <boolean>values[0]
				}, strings.submoduleRemoving);
			}, null);
		});
	}

	private updateSubmoduleAction(targetRepo: string, submodulePath: string | null, displayPath: string | null) {
		const message = displayPath !== null
			? formatStr(strings.submoduleUpdateNodeConfirm, escapeHtml(displayPath))
			: strings.submoduleUpdateAllConfirm;
		dialog.showForm(message, [
			{ type: DialogInputType.Checkbox, name: strings.submoduleInitCheckbox, value: true, info: strings.submoduleInitInfo },
			{ type: DialogInputType.Checkbox, name: strings.submoduleRecursiveCheckbox, value: true, info: strings.submoduleRecursiveInfo },
			{ type: DialogInputType.Checkbox, name: strings.submoduleRemoteCheckbox, value: false, info: strings.submoduleRemoteInfo }
		], strings.submoduleUpdateAction, (values) => {
			runAction({
				command: 'submoduleUpdate',
				repo: this.view.currentRepo,
				targetRepo,
				submodulePath,
				init: <boolean>values[0],
				recursive: <boolean>values[1],
				remote: <boolean>values[2]
			}, strings.updatingSubmodules);
		}, null);
	}

	private addSubmoduleAction(targetRepo: string, parentDisplayPath: string | null) {
		const title = parentDisplayPath !== null
			? formatStr(strings.submoduleAddChildHeader, escapeHtml(parentDisplayPath))
			: strings.submoduleAddTitle;
		dialog.showForm(title, [
			{ type: DialogInputType.Text, name: strings.submoduleUrlLabel, default: '', placeholder: strings.submoduleUrlPlaceholder },
			{ type: DialogInputType.Text, name: strings.submodulePathLabel, default: '', placeholder: strings.submodulePathPlaceholder },
			{ type: DialogInputType.Text, name: strings.submoduleBranchLabel, default: '', placeholder: strings.submoduleBranchPlaceholder }
		], strings.submoduleAddTitle, (values) => {
			const url = (<string>values[0]).trim();
			const subPath = (<string>values[1]).trim();
			const branch = (<string>values[2]).trim();
			if (url === '') {
				dialog.showError(strings.submoduleAddTitle, strings.submoduleUrlEmptyError, null, null);
				return;
			}
			if (subPath === '') {
				dialog.showError(strings.submoduleAddTitle, strings.submodulePathEmptyError, null, null);
				return;
			}
			runAction({
				command: 'submoduleAdd',
				repo: this.view.currentRepo,
				targetRepo,
				url,
				path: subPath,
				branch: branch === '' ? null : branch
			}, strings.submoduleAdding);
		}, null);
	}

	private collectStats(nodes: ReadonlyArray<GG.GitSubmoduleNode>) {
		let total = 0, nested = 0, uninitialized = 0, modified = 0, dirty = 0, hasExpandable = false;
		const walk = (list: ReadonlyArray<GG.GitSubmoduleNode>, depth: number) => {
			for (const node of list) {
				total++;
				if (depth > 0) nested++;
				if (node.status === GG.GitSubmoduleStatus.Uninitialized) uninitialized++;
				if (node.status === GG.GitSubmoduleStatus.Modified) modified++;
				if (node.dirty) dirty++;
				if (node.children.length > 0) {
					hasExpandable = true;
					walk(node.children, depth + 1);
				}
			}
		};
		walk(nodes, 0);
		return { total, nested, uninitialized, modified, dirty, hasExpandable };
	}

	private collectExpandablePaths(nodes: ReadonlyArray<GG.GitSubmoduleNode>, out: Set<string>) {
		for (const node of nodes) {
			if (node.children.length > 0) {
				out.add(node.fullRelativePath);
				this.collectExpandablePaths(node.children, out);
			}
		}
	}

	private filterTree(nodes: ReadonlyArray<GG.GitSubmoduleNode>, query: string): GG.GitSubmoduleNode[] {
		const result: GG.GitSubmoduleNode[] = [];
		for (const node of nodes) {
			const matchedChildren = this.filterTree(node.children, query);
			const selfMatches = node.name.toLowerCase().includes(query)
				|| node.path.toLowerCase().includes(query)
				|| node.fullRelativePath.toLowerCase().includes(query)
				|| (node.url !== null && node.url.toLowerCase().includes(query))
				|| (node.currentBranch !== null && node.currentBranch.toLowerCase().includes(query));
			if (selfMatches || matchedChildren.length > 0) {
				result.push({
					...node,
					children: selfMatches ? node.children : matchedChildren
				});
			}
		}
		return result;
	}
}
