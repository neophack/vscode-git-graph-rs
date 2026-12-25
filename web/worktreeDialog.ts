/**
 * Implements the Git Graph View's Worktree Widget: an overlay (matching the SettingsWidget /
 * ReflogView pattern) listing the repository's worktrees, with Add / Remove / Prune actions.
 * There is no sidebar TreeView in this project (unlike a Worktrees activity-bar view elsewhere) -
 * this stays consistent with how branches/remotes/tags/stashes are already only ever exposed as
 * dropdown filters and dialogs inside this single webview panel, not a second top-level surface.
 */
class WorktreeDialog {
	private readonly view: GitGraphView;
	private readonly widgetElem: HTMLElement;
	private readonly contentElem: HTMLElement;
	private isOpen: boolean = false;
	private worktrees: ReadonlyArray<GG.GitWorktree> = [];
	/** The listed worktrees that are the folder of the window showing this view (see renderWorktree). */
	private currentWindowPaths: ReadonlyArray<string> = [];

	constructor(view: GitGraphView) {
		this.view = view;

		this.widgetElem = document.createElement('div');
		this.widgetElem.id = 'worktreeWidget';
		this.widgetElem.innerHTML = '<h2>' + escapeHtml(strings.worktreeDialogTitle) + '</h2><div id="worktreeContent"></div><div id="worktreeClose"></div>';
		document.body.appendChild(this.widgetElem);

		this.contentElem = document.getElementById('worktreeContent')!;

		const closeBtn = document.getElementById('worktreeClose')!;
		closeBtn.innerHTML = SVG_ICONS.close;
		makeKeyboardActivatable(closeBtn);
		closeBtn.addEventListener('click', () => this.close());
	}

	public show() {
		if (this.isOpen) return;
		this.isOpen = true;
		// The slide-down overlays share the same screen region: opening one closes the others, so
		// they can never stack invisibly on top of each other
		this.view.settingsWidget.close();
		this.view.statisticsView.close();
		this.view.reflogView.close();
		this.view.submoduleDialog.close();
		this.widgetElem.classList.add(CLASS_ACTIVE);
		this.load();
	}

	public close() {
		if (!this.isOpen) return;
		this.isOpen = false;
		this.widgetElem.classList.remove(CLASS_ACTIVE);
		// The widget is hidden by sliding up to top:-158px: the content must be cleared so the
		// widget collapses below that offset, otherwise the lower part of a tall worktree list
		// stays visible on screen (the same approach SettingsWidget.close takes)
		this.contentElem.innerHTML = '';
	}

	public isVisible() {
		return this.isOpen;
	}

	/** Re-request the worktree list, e.g. after a refresh-triggering action. */
	public refresh() {
		if (this.isOpen) this.load();
	}

	private load() {
		this.contentElem.innerHTML = '<div class="worktreeLoading">' + SVG_ICONS.loading + '</div>';
		sendMessage({ command: 'worktreeList', repo: this.view.currentRepo });
	}

	public processListResponse(msg: GG.ResponseWorktreeList) {
		// A response for another repository is stale: the host serves requests concurrently, so
		// a slow answer for the previous repo can arrive after the switch — it must not replace
		// this (re-opened) dialog's list. A response without the repo echo (a mismatched build)
		// is accepted, like the conflict banner treats its omitted fields.
		if (!this.isOpen || (msg.repo !== undefined && msg.repo !== this.view.currentRepo)) return;
		this.worktrees = msg.worktrees;
		this.currentWindowPaths = msg.currentWindowPaths ?? [];
		this.render();
	}

	private render() {
		let html = '';
		if (this.worktrees.length === 0) {
			html = '<div class="worktreeEmpty">' + escapeHtml(strings.worktreeNoneFound) + '</div>';
		} else {
			html = '<div class="worktreeList">';
			for (const worktree of this.worktrees) {
				html += this.renderWorktree(worktree);
			}
			html += '</div>';
		}
		html += '<div id="worktreeAddBtn" class="roundedBtn" role="button" tabindex="0">' + escapeHtml(strings.worktreeAddTitle) + '</div>'
			+ '<div id="worktreePruneBtn" class="roundedBtn" role="button" tabindex="0">' + escapeHtml(strings.worktreePruneTitle) + '</div>';
		this.contentElem.innerHTML = html;

		const bindAction = (selector: string, handler: (wtPath: string) => void) => {
			const btns = this.contentElem.querySelectorAll(selector);
			for (let i = 0; i < btns.length; i++) {
				const btn = <HTMLElement>btns[i];
				const wtPath = (<HTMLElement>btn.closest('.worktreeRow'))!.getAttribute('data-path')!;
				makeKeyboardActivatable(btn);
				btn.addEventListener('click', (e) => {
					e.stopPropagation();
					handler(wtPath);
				});
			}
		};

		bindAction('.worktreeOpenBtn', (wtPath) => {
			sendMessage({ command: 'worktreeOpen', path: wtPath });
		});
		bindAction('.worktreeCopyBtn', (wtPath) => {
			sendMessage({ command: 'copyToClipboard', type: 'Worktree Path', data: wtPath });
		});
		bindAction('.worktreeLockBtn', (wtPath) => {
			dialog.showForm(strings.worktreeLockTitle, [
				{ type: DialogInputType.Text, name: strings.worktreeLockReasonLabel, default: '', placeholder: strings.worktreeLockReasonPlaceholder }
			], strings.worktreeLockTitle, (values) => {
				const reason = (<string>values[0]).trim();
				runAction({ command: 'worktreeLock', repo: this.view.currentRepo, path: wtPath, reason: reason === '' ? null : reason }, strings.worktreeLocking);
			}, null);
		});
		bindAction('.worktreeUnlockBtn', (wtPath) => {
			runAction({ command: 'worktreeUnlock', repo: this.view.currentRepo, path: wtPath }, strings.worktreeUnlocking);
		});
		bindAction('.worktreeRemoveBtn', (wtPath) => {
			this.removeWorktreeAction(wtPath);
		});

		const addBtn = document.getElementById('worktreeAddBtn')!;
		makeKeyboardActivatable(addBtn);
		addBtn.addEventListener('click', () => this.addWorktreeAction());

		const pruneBtn = document.getElementById('worktreePruneBtn')!;
		makeKeyboardActivatable(pruneBtn);
		pruneBtn.addEventListener('click', () => {
			dialog.showConfirmation(strings.worktreePruneConfirm, strings.worktreePruneTitle, () => {
				runAction({ command: 'worktreePrune', repo: this.view.currentRepo }, strings.worktreePruneTitle);
			}, null);
		});
	}

	/**
	 * Render one worktree with the same row anatomy as the Submodule Widget's nodes: a folder icon,
	 * the path with its badges above the branch and commit, and a bar of icon buttons on the right.
	 */
	private renderWorktree(worktree: GG.GitWorktree): string {
		const badges = (worktree.isMain ? '<span class="worktreeBadge worktreeBadgeMain">' + escapeHtml(strings.worktreeMainBadge) + '</span>' : '')
			+ (worktree.locked ? '<span class="worktreeBadge worktreeBadgeLocked">' + escapeHtml(strings.worktreeLocked) + '</span>' : '')
			+ (worktree.prunable ? '<span ' + helpTooltipAttrs(strings.worktreePrunableInfo, 'worktreeBadge worktreeBadgePrunable') + '>' + escapeHtml(strings.worktreePrunable) + '</span>' : '');
		// VS Code only focuses the window already showing a folder: it never opens a second one for
		// it, so the worktree this window has open has no "open in new window" action to offer
		const openBtn = this.currentWindowPaths.includes(worktree.path) ? ''
			: '<span ' + helpTooltipAttrs(strings.worktreeOpenTitle, 'worktreeActionBtn worktreeOpenBtn') + ' role="button">' + SVG_ICONS.openFile + '</span>';
		const lockBtn = worktree.isMain ? '' : (worktree.locked
			? '<span ' + helpTooltipAttrs(strings.worktreeUnlockTitle, 'worktreeActionBtn worktreeUnlockBtn') + ' role="button">' + SVG_ICONS.unlock + '</span>'
			: '<span ' + helpTooltipAttrs(strings.worktreeLockTitle, 'worktreeActionBtn worktreeLockBtn') + ' role="button">' + SVG_ICONS.lock + '</span>');
		const branchText = worktree.branch !== null
			? '<span class="worktreeBranchName">' + SVG_ICONS.branch + escapeHtml(worktree.branch) + '</span>'
			: '<i>' + escapeHtml(strings.worktreeDetached) + '</i>';
		return '<div class="worktreeRow" data-path="' + escapeHtml(worktree.path) + '">'
			+ '<span class="worktreeFolderIcon">' + SVG_ICONS.closedFolder + '</span>'
			+ '<div class="worktreeNodeMain">'
			+ '<div class="worktreeNodeHeader">'
			+ '<span class="worktreeNodePath" title="' + escapeHtml(worktree.path) + '">' + escapeHtml(worktree.path) + '</span>'
			+ badges
			+ '</div>'
			+ '<div class="worktreeNodeMeta">' + branchText + '<span class="worktreeCommitHash" title="' + escapeHtml(worktree.hash) + '">' + escapeHtml(abbrevCommit(worktree.hash)) + '</span></div>'
			+ '</div>'
			+ '<div class="worktreeNodeActions">'
			+ openBtn
			+ '<span ' + helpTooltipAttrs(strings.worktreeCopyPathTitle, 'worktreeActionBtn worktreeCopyBtn') + ' role="button">' + SVG_ICONS.copy + '</span>'
			+ lockBtn
			+ (worktree.isMain ? '' : '<span ' + helpTooltipAttrs(strings.worktreeRemoveTitle, 'worktreeActionBtn worktreeRemoveBtn') + ' role="button">' + SVG_ICONS.trash + '</span>')
			+ '</div>'
			+ '</div>';
	}

	private addWorktreeAction() {
		const view = this.view;
		const checkedOutBranches = new Set(this.worktrees.filter((w) => w.branch !== null).map((w) => w.branch));
		const branchOptions = view.gitBranches
			.filter((b) => !b.startsWith('remotes/'))
			.map((b) => ({ name: b + (checkedOutBranches.has(b) ? ' ' + strings.worktreeAlreadyCheckedOut : ''), value: b }));
		const defaultStartPoint = (branchOptions.find((option) => !checkedOutBranches.has(option.value)) ?? branchOptions[0] ?? { value: '' }).value;

		dialog.showForm(strings.worktreeAddTitle, [
			{ type: DialogInputType.Text, name: strings.worktreePathLabel, default: '', placeholder: strings.worktreePathPlaceholder },
			{ type: DialogInputType.Select, name: strings.worktreeStartPointLabel, options: branchOptions, default: defaultStartPoint },
			{ type: DialogInputType.Text, name: strings.worktreeNewBranchLabel, default: '', placeholder: strings.worktreeNewBranchPlaceholder, info: strings.worktreeNewBranchInfo },
			{ type: DialogInputType.Checkbox, name: strings.worktreeDetachCheckbox, value: false, info: strings.worktreeDetachInfo }
		], strings.worktreeAddTitle, (values) => {
			const wtPath = (<string>values[0]).trim(), startPoint = <string>values[1], newBranch = (<string>values[2]).trim(), detach = <boolean>values[3];
			if (wtPath === '') {
				dialog.showError(strings.worktreeAddTitle, strings.worktreePathEmptyError, null, null);
				return;
			}
			runAction({
				command: 'worktreeAdd',
				repo: view.currentRepo,
				path: wtPath,
				branch: startPoint,
				newBranch: detach || newBranch === '' ? null : newBranch,
				detach: detach
			}, strings.addingWorktree);
		}, null);
	}

	private removeWorktreeAction(path: string) {
		const view = this.view;
		dialog.showForm(formatStr(strings.worktreeRemoveConfirm, escapeHtml(path)), [
			{ type: DialogInputType.Checkbox, name: strings.worktreeForceCheckbox, value: false, info: strings.worktreeRemoveForceInfo }
		], strings.worktreeRemoveTitle, (values) => {
			runAction({ command: 'worktreeRemove', repo: view.currentRepo, path: path, force: <boolean>values[0] }, strings.removingWorktree);
		}, null);
	}
}
