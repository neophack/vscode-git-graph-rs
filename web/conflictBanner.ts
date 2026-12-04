/**
 * Implements the Git Graph View's Conflict Banner: shown whenever a merge, rebase, cherry-pick
 * or revert is left in progress in the repository (most commonly because it hit a conflict),
 * offering Continue / Abort actions and listing the files still needing resolution.
 *
 * The banner's visibility is driven entirely by `GG.GitOperationState`, which rides along every
 * `loadRepoInfo` response (see `GitGraphView.processLoadRepoInfoResponse`), so it reflects the
 * repository's real state on every view load, periodic refresh, and after every action.
 */
class ConflictBanner {
	private readonly view: GitGraphView;
	private readonly elem: HTMLElement;
	private type: GG.GitOperationType | null = null;

	constructor(view: GitGraphView) {
		this.view = view;
		this.elem = document.getElementById('conflictBanner')!;
	}

	/**
	 * Update the banner to reflect the repository's current Git operation state.
	 * @param state The operation state from the last `loadRepoInfo` response.
	 */
	public update(state: GG.GitOperationState) {
		// A response from an older/mismatched build (or a test double) may omit any of these
		// fields entirely — default them before reading, the same version-skew case the guard
		// below already anticipates for `state` itself.
		const type = state != null ? (state.type ?? null) : null;
		const progress = state != null && state.progress != null ? state.progress : null;
		const conflictedFiles = state != null && state.conflictedFiles != null ? state.conflictedFiles : [];
		this.type = type;

		if (type === null) {
			this.elem.style.display = 'none';
			this.elem.innerHTML = '';
			return;
		}

		const title = this.titleFor(type) + (progress !== null
			? ' (' + formatStr(strings.conflictBannerRebaseProgress, progress.step.toString(), progress.total.toString()) + ')'
			: '');

		let html = '<span class="conflictBannerIcon">' + SVG_ICONS.alert + '</span>';
		html += '<span class="conflictBannerTitle">' + escapeHtml(title) + '</span>';
		if (conflictedFiles.length > 0) {
			html += '<span class="conflictBannerFiles"><b>' + escapeHtml(strings.conflictBannerFilesLabel) + '</b> '
				+ conflictedFiles.map((file) => '<a class="conflictBannerFileLink" data-file="' + escapeHtml(file) + '" title="' + escapeHtml(formatStr(strings.conflictBannerOpenFileTitle, file)) + '" role="button" tabindex="0">' + escapeHtml(file) + '</a>').join(', ')
				+ '</span>';
		}
		html += '<div id="conflictBannerContinueBtn" class="roundedBtn" role="button" tabindex="0">' + escapeHtml(strings.conflictBannerContinue) + '</div>';
		if (type !== GG.GitOperationType.Merge) {
			html += '<div id="conflictBannerSkipBtn" class="roundedBtn" role="button" tabindex="0">' + escapeHtml(strings.conflictBannerSkip) + '</div>';
		}
		html += '<div id="conflictBannerAbortBtn" class="roundedBtn" role="button" tabindex="0">' + escapeHtml(strings.conflictBannerAbort) + '</div>';
		html += '<div id="conflictBannerScmBtn" class="roundedBtn" role="button" tabindex="0">' + escapeHtml(strings.conflictBannerOpenScm) + '</div>';
		this.elem.innerHTML = html;
		this.elem.style.display = 'flex';

		const fileLinks = this.elem.querySelectorAll('.conflictBannerFileLink');
		for (let i = 0; i < fileLinks.length; i++) {
			const link = <HTMLElement>fileLinks[i];
			const filePath = link.getAttribute('data-file')!;
			makeKeyboardActivatable(link);
			link.addEventListener('click', () => {
				sendMessage({ command: 'openFile', repo: this.view.currentRepo, filePath: filePath, hash: UNCOMMITTED });
			});
		}

		const continueBtn = document.getElementById('conflictBannerContinueBtn')!;
		const skipBtn = document.getElementById('conflictBannerSkipBtn');
		const abortBtn = document.getElementById('conflictBannerAbortBtn')!;
		const scmBtn = document.getElementById('conflictBannerScmBtn')!;
		makeKeyboardActivatable(continueBtn);
		makeKeyboardActivatable(abortBtn);
		makeKeyboardActivatable(scmBtn);
		continueBtn.addEventListener('click', () => this.continueOperation());
		if (skipBtn !== null) {
			makeKeyboardActivatable(skipBtn);
			skipBtn.addEventListener('click', () => this.skipOperation());
		}
		abortBtn.addEventListener('click', () => this.abortOperation());
		scmBtn.addEventListener('click', () => sendMessage({ command: 'viewScm' }));
	}

	/**
	 * The height the banner currently occupies (0 while hidden): it sits in normal flow between
	 * the sticky header row and the commit table, so `getHeaderHeight` must add it or every
	 * scroll-to-commit lands one banner short.
	 */
	public getHeight() {
		return this.type !== null ? this.elem.clientHeight : 0;
	}

	private continueOperation() {
		if (this.type === null) return;
		runAction({ command: 'continueOperation', repo: this.view.currentRepo, type: this.type }, strings.conflictBannerContinue);
	}

	private skipOperation() {
		if (this.type === null || this.type === GG.GitOperationType.Merge) return;
		const type = this.type;
		dialog.showConfirmation(formatStr(strings.conflictBannerSkipConfirm, this.titleFor(type)), strings.conflictBannerSkip, () => {
			runAction({ command: 'skipOperation', repo: this.view.currentRepo, type: type }, strings.conflictBannerSkip);
		}, null);
	}

	private abortOperation() {
		if (this.type === null) return;
		const type = this.type;
		dialog.showConfirmation(formatStr(strings.conflictBannerAbortConfirm, this.titleFor(type)), strings.conflictBannerAbort, () => {
			runAction({ command: 'abortOperation', repo: this.view.currentRepo, type: type }, strings.conflictBannerAbort);
		}, null);
	}

	private titleFor(type: GG.GitOperationType) {
		switch (type) {
			case GG.GitOperationType.Merge: return strings.conflictBannerTitleMerge;
			case GG.GitOperationType.Rebase: return strings.conflictBannerTitleRebase;
			case GG.GitOperationType.CherryPick: return strings.conflictBannerTitleCherryPick;
			default: return strings.conflictBannerTitleRevert;
		}
	}
}
