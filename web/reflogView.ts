/**
 * Implements the Git Graph View's Reflog Widget: an overlay (matching the SettingsWidget /
 * FindWidget pattern) that browses the reflog of `HEAD`, colour-codes entries by a client-side
 * classification of the reflog message (no extra Git call), and flags dangling (unreachable)
 * commits. Per-row actions (checkout, reset, copy) are hand-built here rather than reusing
 * `getCommitContextMenuActions`, because that function looks the commit up in the currently
 * loaded/filtered commit graph (`view.commitLookup`) - which a reflog entry, especially a
 * dangling one, is frequently NOT part of.
 */

const REFLOG_PAGE_SIZE = 200;

/**
 * Classify a reflog message into a colour group, purely by string matching (no extra Git call) -
 * mirroring the "semantic colour grouping" idea, simplified to the leading action verb and any
 * `(sub-action)` in parentheses.
 */
function classifyReflogAction(message: string): string {
	const verbMatch = message.match(/^([a-zA-Z-]+)/);
	const verb = verbMatch !== null ? verbMatch[1].toLowerCase() : '';
	const subMatch = message.match(/\(([^)]+)\)/);
	const sub = subMatch !== null ? subMatch[1].toLowerCase() : '';

	if (sub === 'amend') return 'reflogEdit';
	if (sub === 'squash' || sub === 'fixup') return 'reflogCombine';
	if (sub === 'abort') return 'reflogAbort';
	if (verb === 'reset') return 'reflogAbort';
	if (verb === 'rebase' || verb === 'branch') return 'reflogFlow';
	if (verb === 'merge' || verb === 'pull' || verb === 'checkout' || verb === 'cherry-pick' || verb === 'revert') return 'reflogIntegrate';
	return 'reflogDefault';
}

class ReflogView {
	private readonly view: GitGraphView;
	private readonly widgetElem: HTMLElement;
	private readonly contentElem: HTMLElement;
	private isOpen: boolean = false;
	private ref: string = 'HEAD';
	private filterText: string = '';
	private lastEntries: ReadonlyArray<GG.GitReflogEntry> = [];
	private lastMoreAvailable: boolean = false;
	private limit: number = REFLOG_PAGE_SIZE;
	private nextRequestId: number = 0;
	private activeRequestId: number = 0;

	constructor(view: GitGraphView) {
		this.view = view;

		this.widgetElem = document.createElement('div');
		this.widgetElem.id = 'reflogWidget';
		this.widgetElem.innerHTML = '<h2>' + escapeHtml(strings.reflogTitle) + '</h2><div id="reflogControls"></div><div id="reflogContent"></div><div id="reflogClose"></div>';
		document.body.appendChild(this.widgetElem);

		this.contentElem = document.getElementById('reflogContent')!;

		const closeBtn = document.getElementById('reflogClose')!;
		closeBtn.innerHTML = SVG_ICONS.close;
		makeKeyboardActivatable(closeBtn);
		closeBtn.addEventListener('click', () => this.close());
	}

	public isVisible() {
		return this.isOpen;
	}

	public show() {
		if (this.isOpen) return;
		this.isOpen = true;
		this.ref = 'HEAD';
		this.filterText = '';
		this.limit = REFLOG_PAGE_SIZE;
		this.view.settingsWidget.close();
		this.view.statisticsView.close();
		this.view.worktreeDialog.close();
		this.view.submoduleDialog.close();
		this.widgetElem.classList.add(CLASS_ACTIVE);
		this.renderControls();
		this.load();
	}

	public close() {
		if (!this.isOpen) return;
		this.isOpen = false;
		this.widgetElem.classList.remove(CLASS_ACTIVE);
		this.contentElem.innerHTML = '';
		const controls = document.getElementById('reflogControls');
		if (controls !== null) controls.innerHTML = '';
	}

	/** Re-request the currently shown page, e.g. after a refresh-triggering action. */
	public refresh() {
		if (this.isOpen) {
			this.refreshRefSelect();
			this.load();
		}
	}

	private refreshRefSelect() {
		const refSelect = <HTMLSelectElement | null>document.getElementById('reflogRefSelect');
		if (refSelect === null) return;
		const refs = ['HEAD', ...this.view.gitBranches.filter((b) => !b.startsWith('remotes/'))];
		if (!refs.includes(this.ref)) refs.push(this.ref);
		refSelect.innerHTML = refs.map((r) => '<option value="' + escapeHtml(r) + '"' + (r === this.ref ? ' selected' : '') + '>' + escapeHtml(r) + '</option>').join('');
	}

	private renderControls() {
		const controls = document.getElementById('reflogControls');
		if (controls === null) return;
		const refs = ['HEAD', ...this.view.gitBranches.filter((b) => !b.startsWith('remotes/'))];
		if (!refs.includes(this.ref)) refs.push(this.ref);
		controls.innerHTML = '<div class="reflogControlsBar">'
			+ '<label class="reflogRefLabel">' + escapeHtml(strings.reflogRefLabel) + ' <select id="reflogRefSelect">'
			+ refs.map((r) => '<option value="' + escapeHtml(r) + '"' + (r === this.ref ? ' selected' : '') + '>' + escapeHtml(r) + '</option>').join('')
			+ '</select></label>'
			+ '<input id="reflogFilterInput" type="text" value="' + escapeHtml(this.filterText) + '" placeholder="' + escapeHtml(strings.reflogFilterPlaceholder) + '"/>'
			+ '</div>';

		const refSelect = <HTMLSelectElement>document.getElementById('reflogRefSelect')!;
		refSelect.addEventListener('change', () => {
			this.ref = refSelect.value;
			this.limit = REFLOG_PAGE_SIZE;
			this.load();
		});
		const filterInput = <HTMLInputElement>document.getElementById('reflogFilterInput')!;
		filterInput.addEventListener('input', () => {
			this.filterText = filterInput.value;
			this.render(this.lastEntries, this.lastMoreAvailable);
		});
	}

	private load() {
		this.contentElem.innerHTML = '<div class="reflogLoading">' + SVG_ICONS.loading + '</div>';
		this.activeRequestId = ++this.nextRequestId;
		sendMessage({ command: 'reflog', repo: this.view.currentRepo, ref: this.ref, limit: this.limit, requestId: this.activeRequestId });
	}

	public processResponse(msg: GG.ResponseReflog) {
		if (!this.isOpen || (msg.repo !== undefined && msg.repo !== this.view.currentRepo) || msg.ref !== this.ref) return;
		if (msg.requestId !== undefined && msg.requestId !== this.activeRequestId) return;
		if (msg.error !== null) {
			this.contentElem.innerHTML = '<div class="reflogError">' + escapeHtml(msg.error) + '</div>';
			return;
		}
		this.lastEntries = msg.entries;
		this.lastMoreAvailable = msg.moreAvailable;
		this.render(msg.entries, msg.moreAvailable);
	}

	private render(entries: ReadonlyArray<GG.GitReflogEntry>, moreAvailable: boolean) {
		const query = this.filterText.trim().toLowerCase();
		const filtered = query === ''
			? entries
			: entries.filter((e) => e.message.toLowerCase().includes(query) || e.hash.toLowerCase().includes(query) || e.selector.toLowerCase().includes(query));

		if (filtered.length === 0) {
			this.contentElem.innerHTML = '<div class="reflogEmpty">' + escapeHtml(strings.reflogEmpty) + '</div>';
			return;
		}

		let html = '<table class="reflogTable"><tbody>';
		for (let i = 0; i < filtered.length; i++) {
			const entry = filtered[i];
			const colourClass = classifyReflogAction(entry.message);
			html += '<tr class="reflogRow" tabindex="0" data-index="' + i + '">'
				+ '<td class="reflogDotCol"><span class="reflogDot ' + colourClass + '"></span></td>'
				+ '<td class="reflogHashCol">' + entry.abbrevHash + '</td>'
				+ '<td class="reflogMessageCol">' + escapeHtml(entry.message)
				+ (entry.dangling ? ' <span ' + helpTooltipAttrs(strings.reflogDangling) + '>' + SVG_ICONS.alert + '</span>' : '')
				+ '</td>'
				+ '<td class="reflogDateCol" title="' + escapeHtml(formatShortDate(entry.date).title) + '">' + escapeHtml(formatShortDate(entry.date).formatted) + '</td>'
				+ '</tr>';
		}
		html += '</tbody></table>';
		if (moreAvailable) {
			html += '<div id="reflogLoadMoreBtn" class="roundedBtn" role="button" tabindex="0">' + escapeHtml(strings.reflogLoadMore) + '</div>';
		}
		this.contentElem.innerHTML = html;

		const rows = this.contentElem.querySelectorAll('.reflogRow');
		for (let i = 0; i < rows.length; i++) {
			const row = <HTMLElement>rows[i];
			const entry = filtered[i];
			makeKeyboardActivatable(row);
			row.addEventListener('click', (e) => {
				e.stopPropagation();
				this.showRowActions(entry, row, <MouseEvent>e);
			});
		}

		if (moreAvailable) {
			const loadMoreBtn = document.getElementById('reflogLoadMoreBtn')!;
			makeKeyboardActivatable(loadMoreBtn);
			loadMoreBtn.addEventListener('click', () => {
				this.limit += REFLOG_PAGE_SIZE;
				this.load();
			});
		}
	}

	private showRowActions(entry: GG.GitReflogEntry, row: HTMLElement, e: MouseEvent) {
		const hash = entry.hash, selector = entry.selector, view = this.view;
		const inGraph = typeof view.commitLookup[hash] === 'number';
		const actions: ContextMenuActions = [[
			{
				title: strings.reflogMenuCreateBranch + ELLIPSIS,
				visible: true,
				onClick: () => createBranchAction(view, hash, '', true, { type: TargetType.Commit, elem: row, hash: hash })
			}, {
				title: strings.menuCheckout + ELLIPSIS,
				visible: true,
				onClick: () => {
					const checkoutCommit = () => runAction({ command: 'checkoutCommit', repo: view.currentRepo, commitHash: hash }, strings.checkingOutCommit);
					if (globalState.alwaysAcceptCheckoutCommit) {
						checkoutCommit();
					} else {
						dialog.showCheckbox(formatStr(strings.checkoutCommitConfirm, abbrevCommit(hash)), strings.alwaysAcceptCheckbox, false, strings.yesCheckout, (alwaysAccept) => {
							if (alwaysAccept) updateGlobalViewState('alwaysAcceptCheckoutCommit', true);
							checkoutCommit();
						}, null);
					}
				}
			}, {
				title: strings.reflogMenuCherryPick,
				visible: true,
				onClick: () => runAction({ command: 'cherrypickCommit', repo: view.currentRepo, commitHash: hash, parentIndex: 0, recordOrigin: false, noCommit: false }, strings.cherryPickingCommit)
			}, {
				title: strings.reflogMenuReset + ELLIPSIS,
				visible: true,
				onClick: () => {
					dialog.showSelect(formatStr(strings.resetToCommitConfirm, view.gitBranchHead !== null ? '<b><i>' + escapeHtml(view.gitBranchHead) + '</i></b>' + strings.currentBranchSuffix : strings.currentBranchPlain, abbrevCommit(hash)), view.config.dialogDefaults.resetCommit.mode, [
						{ name: strings.resetModeSoft, value: GG.GitResetMode.Soft },
						{ name: strings.resetModeMixed, value: GG.GitResetMode.Mixed },
						{ name: strings.resetModeHard, value: GG.GitResetMode.Hard }
					], strings.yesReset, (mode) => {
						runAction({ command: 'resetToCommit', repo: view.currentRepo, commit: hash, resetMode: <GG.GitResetMode>mode }, strings.resettingToCommit);
					}, null);
				}
			}, {
				title: strings.reflogMenuJumpToCommit,
				visible: inGraph,
				onClick: () => {
					this.close();
					view.scrollToCommit(hash, true);
				}
			}
		], [
			{
				title: strings.menuCopyCommitHash,
				visible: true,
				onClick: () => sendMessage({ command: 'copyToClipboard', type: 'Commit Hash', data: hash })
			}, {
				title: strings.reflogMenuCopySelector,
				visible: true,
				onClick: () => sendMessage({ command: 'copyToClipboard', type: 'Reflog Selector', data: selector })
			}
		]];
		contextMenu.show(actions, false, null, e, document.body);
		row.focus();
	}
}
