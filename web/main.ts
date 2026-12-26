class GitGraphView {
	public gitRepos: GG.GitRepoSet;
	public gitBranches: ReadonlyArray<string> = [];
	public gitBranchHead: string | null = null;
	public gitConfig: GG.GitRepoConfig | null = null;
	public gitRemotes: ReadonlyArray<string> = [];
	private gitStashes: ReadonlyArray<GG.GitStash> = [];
	public gitTags: ReadonlyArray<string> = [];
	public commits: GG.GitCommit[] = [];
	public commitHead: string | null = null;
	public commitLookup: { [hash: string]: number } = {};
	public onlyFollowFirstParent: boolean = false;
	private avatars: AvatarImageCollection = {};
	/**
	 * The "Uncommitted Changes" file count the view last knew about (NULL => not known yet, no
	 * final follow-up has arrived). Kept as view state so the row can be kept rendered (and its
	 * number updated in place) across responses whose commit list doesn't carry the row.
	 */
	private uncommittedCount: number | null = null;
	private currentBranches: string[] | null = null;
	private currentAuthors: string[] | null = null;

	public currentRepo!: string;
	private currentRepoLoading: boolean = true;
	public currentRepoRefreshState: {
		inProgress: boolean;
		hard: boolean;
		loadRepoInfoRefreshId: number;
		loadCommitsRefreshId: number;
		loadConfigRefreshId: number;
		repoInfoChanges: boolean;
		configChanges: boolean;
		requestingRepoInfo: boolean;
		requestingConfig: boolean;
	};
	private loadViewTo: GG.LoadGitGraphViewTo = null;
	private pendingScrollCommitHash: string | null = null;
	// TRUE between sending a countCommitsBefore request and its response: the response (not
	// checkPendingScrollCommit) decides how the pending scroll commit is loaded, so the checks run
	// on intervening loadCommits responses must not error out or start paging on their own
	private countCommitsBeforePending: boolean = false;

	public readonly graph: Graph;
	/** The Extension Settings the view runs on - swapped live by applyConfig (a `configChanged` message). */
	public config: Config;
	/** Which backend serves each area on this platform — shown by the Settings widget. */
	public readonly backend: GG.BackendReport;

	public moreCommitsAvailable: boolean = false;
	public expandedCommit: ExpandedCommit | null = null;
	/** The Gerrit change states of the current repository, keyed by the head commit hash of each change. */
	public gerritStates: { [hash: string]: GG.GerritChangeState } = {};
	/** TRUE when the Gerrit states changed in a way the rendered rows don't reflect yet (forces a re-render). */
	private gerritStatesDirty: boolean = false;
	/** The debounce timer of the background reload triggered by a Gerrit status filter change. */
	private gerritFilterRefreshTimer: number | null = null;
	private maxCommits: number;
	public scrollTop = 0;
	private renderedGitBranchHead: string | null = null;
	/**
	 * Full commit message bodies, fetched on demand (the commit list only carries subjects, so the
	 * bodies are only requested for the rows that are actually rendered with "Show Commit Body
	 * Inline" enabled). Keyed by commit hash.
	 */
	private commitBodies: { [hash: string]: string } = {};
	private readonly commitBodiesRequested = new Set<string>(); // hashes already requested (avoids re-requesting)
	/** Callbacks waiting for a commit's body to arrive, keyed by commit hash (see getCommitBody). */
	private commitBodyWaiters: { [hash: string]: ((body: string | null) => void)[] } = {};
	/** The hashes each outstanding commitBodies request asked for, keyed by the request id the view assigned it. */
	private commitBodiesRequests: { [id: number]: string[] } = {};
	private nextCommitBodiesRequestId = 1;
	private static readonly COMMIT_BODIES_BATCH_LIMIT = 200;
	/** Cap on cached inline commit bodies so long scroll sessions do not grow unboundedly. */
	private static readonly COMMIT_BODIES_CACHE_LIMIT = 2000;
	/** Cap on in-memory base64 avatar data URIs per webview window. */
	private static readonly AVATAR_CACHE_LIMIT = 150;

	/**
	 * Windowed ("virtualized") rendering: when the loaded commit list is large, only the rows in
	 * and near the viewport are rendered, with spacer rows above and below preserving the scroll
	 * height and the graph alignment. NULL => all rows are rendered (small lists, or any state
	 * with variable row heights: an INLINE Commit Details View, whose row sits inside the
	 * table, or an active find query).
	 */
	private renderedRange: { start: number, end: number } | null = null;
	/**
	 * The last positive `viewElem.clientHeight` observed while the view was visible. When a
	 * retained webview (`retainContextWhenHidden`) is hidden, `clientHeight` drops to 0; reusing
	 * the last measured height keeps background refreshes tightly windowed instead of falling back
	 * to a full render of every commit row and SVG vertex in the hidden tab.
	 */
	private lastMeasuredClientHeight = 0;
	/**
	 * The viewport anchor captured just BEFORE a table-collapsing update (a hard refresh, an error
	 * clearing the view) clears the rendered rows. Collapsing the table collapses the scroll height
	 * with it, the browser clamps scrollTop to 0, and the anchor the next loadCommits would capture
	 * live is then "at the very top" - pinning the view there even though the same commit list
	 * reloads. This pre-collapse anchor is preferred over the live capture when the data renders
	 * again; its hash lookup drops it naturally when the commits genuinely changed (a repository or
	 * branch switch), which is exactly when a reset to the top is wanted. NULL => nothing pending.
	 */
	private pendingViewportAnchor: { hash: string, offset: number, atTop: boolean } | null = null;
	/**
	 * The scroll motion tracker behind the windowed render's velocity lead: the last scroll
	 * position/time pair and an exponentially smoothed velocity (px per ms, positive downwards).
	 * Fast scrolling - a wheel fling, a scrollbar drag - moves the viewport further per frame than
	 * the fixed row buffer covers, and the rows only appear after the main thread re-renders; the
	 * lead extends the rendered window in the direction of travel so the exposure stays covered.
	 */
	private readonly scrollMotion = { lastTop: 0, lastTime: 0, velocity: 0 };
	/**
	 * The HTML each rendered row was built from, minus the parts that are patched in place (its
	 * index, its lane colour, the checked-out marker). A row is rebuilt only when this changes, so
	 * an update that does not affect a row leaves its DOM node completely alone. Held outside the
	 * elements themselves so the nodes stay pristine.
	 */
	private readonly rowSignatures = new WeakMap<HTMLElement, string>();
	/** Which columns the rendered header row was built for (see renderTable). */
	private renderedHeaderKey: string | null = null;
	/**
	 * Whether the last render used the narrow window (mobile) column layout: the `mobileAdaptation`
	 * Extension Setting hides the Date, Author and Commit columns below NARROW_WINDOW_MAX_WIDTH.
	 * The resize observer re-renders exactly when a resize crosses that breakpoint.
	 */
	private renderedNarrowWindow = false;
	private static readonly NARROW_WINDOW_MAX_WIDTH = 600;
	/** The two-line commit row of the mobile layout: subject + meta line, above the 48px touch minimum. */
	private static readonly MOBILE_ROW_HEIGHT = 52;
	private static readonly VIRTUAL_ROW_BUFFER = 10;
	/** The velocity lead's cap, in rows (~2 viewports at the default row height). */
	private static readonly VIRTUAL_ROW_MAX_LEAD = 50;
	/** The scroll speed (px/ms) at which the velocity lead saturates: 4 px/ms = 4000 px/s. */
	private static readonly VIRTUAL_LEAD_FULL_SPEED = 4;
	/** How long (ms) after the last scroll event the lead keeps decaying before it is gone. */
	private static readonly VIRTUAL_LEAD_DECAY_MS = 250;

	/**
	 * The scroll position saved before a webview reload, to be re-applied after the repository's
	 * commits have been rendered (the view is still empty when the state is restored, so applying
	 * it immediately would be clamped to 0). NULL => no scroll position is pending restoration.
	 */
	private restoreScrollTop: number | null = null;
	/** The pending (debounced) report of the view state to the extension (see saveState). */
	private viewSnapshotTimer: number | null = null;

	/** The repositories whose pull requests were already requested (one request per repository). */
	public prStatusRepos: Set<string> = new Set();
	/** The pull requests of the current repository's remote, keyed by the commit each one points at. */
	public pullRequestsByHead: { [hash: string]: GG.PullRequestInfo } = {};
	public compareSourceHash: string | null = null; // the commit selected via "Select for Compare" (persisted with the webview state)
	private commitPathFilter: string | null = null; // the path filter applied to the loaded commits (persisted with the webview state)

	private lastScrollToStash: {
		time: number,
		hash: string | null
	} = { time: 0, hash: null };

	public readonly findWidget: FindWidget;
	public readonly settingsWidget: SettingsWidget;
	public readonly conflictBanner: ConflictBanner;
	public readonly reflogView: ReflogView;
	public readonly worktreeDialog: WorktreeDialog;
	public readonly submoduleDialog: SubmoduleDialog;
	public readonly statisticsView: StatisticsView;
	public readonly repoDropdown: Dropdown;
	public readonly branchDropdown: Dropdown;
	public readonly authorDropdown: Dropdown;

	public readonly viewElem: HTMLElement;
	public readonly controlsElem: HTMLElement;
	private readonly pinnedControlsElem: HTMLElement | null;
	public readonly tableElem: HTMLElement;
	private readonly footerElem: HTMLElement;
	/** The innerHTML the footer was last set to (see setFooter): unchanged content is never swapped. */
	private footerHtml: string | null = null;
	private readonly showRemoteBranchesElem: HTMLInputElement;
	private readonly refreshBtnElem: HTMLElement;

	constructor(viewElem: HTMLElement, prevState: WebViewState | null) {
		this.gitRepos = initialState.repos;
		this.config = initialState.config;
		this.backend = initialState.backend;
		observeHelpTooltips();
		setInterfaceLanguage(this.config.interfaceLanguage);
		this.renderToolbarText();
		this.maxCommits = this.config.initialLoadCommits;
		this.viewElem = viewElem;
		this.currentRepoRefreshState = {
			inProgress: false,
			hard: true,
			loadRepoInfoRefreshId: initialState.loadRepoInfoRefreshId,
			loadCommitsRefreshId: initialState.loadCommitsRefreshId,
			loadConfigRefreshId: initialState.loadConfigRefreshId,
			repoInfoChanges: false,
			configChanges: false,
			requestingRepoInfo: false,
			requestingConfig: false
		};

		this.controlsElem = document.getElementById('controls')!;
		this.pinnedControlsElem = document.getElementById('pinnedControls');
		if (this.pinnedControlsElem !== null) {
			this.pinnedControlsElem.addEventListener('click', (e) => this.onPinnedChipClick(<HTMLElement>e.target));
		}
		this.tableElem = document.getElementById('commitTable')!;
		this.footerElem = document.getElementById('footer')!;

		viewElem.focus();

		this.graph = new Graph('commitGraph', viewElem, this.config.graph, this.config.mute);

		this.repoDropdown = new Dropdown('repoDropdown', true, false, strings.dropdownRepos, (values) => {
			this.loadRepo(values[0]);
		}, (option) => {
			dialog.showMessage('<strong>' + escapeHtml(strings.repoInfoTitle) + '</strong><br>' + escapeHtml(formatStr(strings.repoInfoPath, option.value)));
		});

		this.branchDropdown = new Dropdown('branchDropdown', false, true, strings.dropdownBranches, (values) => {
			this.currentBranches = values;
			this.maxCommits = this.config.initialLoadCommits;
			this.saveState();
			this.clearCommits();
			this.requestLoadRepoInfoAndCommits(true, true);
		});
		this.authorDropdown = new Dropdown('authorDropdown', false, true, strings.dropdownAuthors, (values) => {
			this.currentAuthors = values;
			this.maxCommits = this.config.initialLoadCommits;
			this.saveState();
			this.clearCommits();
			this.requestLoadRepoInfoAndCommits(true, true);
		});
		this.showRemoteBranchesElem = <HTMLInputElement>document.getElementById('showRemoteBranchesCheckbox')!;
		this.showRemoteBranchesElem.addEventListener('change', () => {
			this.saveRepoStateValue(this.currentRepo, 'showRemoteBranchesV2', this.showRemoteBranchesElem.checked ? GG.BooleanOverride.Enabled : GG.BooleanOverride.Disabled);
			// The hard refresh clears the table while the commit query stays the same: keep the
			// reading position (see the refresh button's capture)
			this.capturePendingViewportAnchor();
			this.refresh(true);
		});

		this.refreshBtnElem = document.getElementById('refreshBtn')!;
		this.refreshBtnElem.tabIndex = 0;
		this.refreshBtnElem.setAttribute('role', 'button');
		makeKeyboardActivatable(this.refreshBtnElem);
		this.refreshBtnElem.addEventListener('click', () => {
			// An explicit click is honoured even while a load cycle is in flight (e.g. one the
			// background poll or a repository switch triggered): requestLoadRepoInfoAndCommits
			// coalesces it — invalidating the in-flight cycle and requesting a fresh loadRepoInfo —
			// the same treatment the branch and author dropdowns' direct reloads already get. A
			// refreshing-class guard here silently lost the click whenever the spinner was on.
			// The hard refresh below clears the table (the scroll height collapses with it, and
			// the browser clamps scrollTop to 0): remember where the user was reading, so the
			// reloaded same-query list renders back around it instead of resetting to the top
			this.capturePendingViewportAnchor();
			// An explicit refresh must also re-query the pull request states: prStatusRepos is a
			// one-shot cache per repository, so without dropping the entry a request merged since
			// the view loaded keeps its badge showing "open" until the webview is reloaded.
			this.prStatusRepos.delete(this.currentRepo);
			this.refresh(true, true);
		});
		this.renderRefreshButton();
		if (prevState) {
			if (prevState.commitPathFilter !== null && prevState.commitPathFilter !== undefined) this.commitPathFilter = prevState.commitPathFilter;
		}

		this.findWidget = new FindWidget(this);
		this.settingsWidget = new SettingsWidget(this);
		this.conflictBanner = new ConflictBanner(this);
		this.reflogView = new ReflogView(this);
		this.worktreeDialog = new WorktreeDialog(this);
		this.submoduleDialog = new SubmoduleDialog(this);
		this.statisticsView = new StatisticsView(this);

		alterClass(document.body, CLASS_BRANCH_LABELS_ALIGNED_TO_GRAPH, this.config.referenceLabels.branchLabelsAlignedToGraph);
		alterClass(document.body, CLASS_TAG_LABELS_RIGHT_ALIGNED, this.config.referenceLabels.tagLabelsOnRight);
		document.body.style.setProperty('--git-graph-fontSize', this.config.graph.fontSize + 'px');
		document.body.style.setProperty('--git-graph-rowHeight', this.config.graph.rowHeight + 'px');

		observeWindowSizeChanges(this);
		observeWebviewStyleChanges(this);
		observeViewScroll(this);
		observeKeyboardEvents(this);
		observeUrls(this);
		observeLongPress(this);
		observeFastScroller(this);
		observeTableEvents(this);

		if (prevState) {
			// Only the lightweight state is restored directly (find widget, settings widget): the
			// commit list is NOT persisted, so after a webview reload the repository is always
			// reloaded (via the loadViewTo path below)
			this.findWidget.restoreState(prevState.findWidget);
			this.settingsWidget.restoreState(prevState.settingsWidget);
		}

		let loadViewTo = initialState.loadViewTo;
		if (loadViewTo === null && prevState && typeof prevState.currentRepo !== 'undefined') {
			// Reload the previously open repository after a webview reload, re-applying its path filter
			loadViewTo = prevState.commitPathFilter !== null && prevState.commitPathFilter !== undefined
				? { repo: prevState.currentRepo, filterPath: prevState.commitPathFilter }
				: { repo: prevState.currentRepo };
			// Restore the scroll position after the repository's commits have been rendered (the view
			// is still empty at this point, so scrolling immediately would be clamped to 0)
			this.scrollTop = prevState.scrollTop;
			this.restoreScrollTop = prevState.scrollTop;
		}

		if (!this.loadRepos(this.gitRepos, initialState.lastActiveRepo, loadViewTo)) {
			this.requestLoadRepoInfoAndCommits(false, false);
		}
		if (prevState && prevState.compareSourceHash !== null && prevState.compareSourceHash !== undefined
			&& prevState.currentRepo === this.currentRepo) {
			// Restore the "Select for Compare" selection after a webview reload, so it survives
			// switching away from the panel and back (loadRepo above clears it when the repo changes)
			this.compareSourceHash = prevState.compareSourceHash;
			this.saveState();
		}

		const currentBtn = document.getElementById('currentBtn')!, fetchBtn = document.getElementById('fetchBtn')!, findBtn = document.getElementById('findBtn')!, settingsBtn = document.getElementById('settingsBtn')!, terminalBtn = document.getElementById('terminalBtn')!;
		currentBtn.title = strings.scrollToHeadTitle;
		currentBtn.innerHTML = SVG_ICONS.current;
		currentBtn.addEventListener('click', () => {
			if (this.commitHead) {
				this.scrollToCommit(this.commitHead, true, true);
			}
		});
		fetchBtn.title = this.config.fetchAndPrune ? strings.fetchAndPruneTitle : strings.fetchTitle;
		fetchBtn.innerHTML = SVG_ICONS.download;
		fetchBtn.addEventListener('click', () => fetchFromRemotesAction(this));
		findBtn.title = strings.findTitle;
		findBtn.innerHTML = SVG_ICONS.search;
		findBtn.addEventListener('click', () => this.findWidget.show(true));
		settingsBtn.title = strings.settingsTitle;
		settingsBtn.innerHTML = SVG_ICONS.gear;
		settingsBtn.addEventListener('click', () => this.settingsWidget.show(this.currentRepo));
		terminalBtn.title = strings.terminalTitle;
		terminalBtn.innerHTML = SVG_ICONS.terminal;
		terminalBtn.addEventListener('click', () => {
			runAction({
				command: 'openTerminal',
				repo: this.currentRepo,
				name: this.gitRepos[this.currentRepo].name || getRepoName(this.currentRepo)
			}, strings.openingTerminal);
		});
		const filterBtn = document.getElementById('filterBtn');
		if (filterBtn !== null) {
			filterBtn.addEventListener('click', () => this.showPathFilterDialog());
			this.renderFilterButton();
		}
		const statisticsBtn = document.getElementById('statisticsBtn');
		if (statisticsBtn !== null) {
			statisticsBtn.title = strings.statisticsTitle;
			statisticsBtn.innerHTML = SVG_ICONS.graph;
			statisticsBtn.addEventListener('click', () => this.statisticsView.show());
		}
		// The mobile layout's app bar keeps only Find and Refresh: every other control (and the
		// "Show Remote Branches" checkbox) moves into this overflow menu. Hidden in the wide layout.
		const controlBtns = document.getElementById('controlBtns');
		let moreBtn: HTMLElement | null = null;
		if (controlBtns !== null) {
			moreBtn = document.createElement('div');
			moreBtn.id = 'mobileMoreBtn';
			moreBtn.title = strings.mobileMoreActions;
			moreBtn.innerHTML = SVG_ICONS.ellipsis;
			controlBtns.appendChild(moreBtn);
			moreBtn.addEventListener('click', (e) => {
				e.stopPropagation(); // the document listener would close the menu as it opens
				this.showMobileOverflowMenu(e);
			});
		}

		// These toolbar icons are styled <div>s rather than native <button>s, so they need to be
		// wired into the tab order and given Enter/Space activation manually (the CSS already has
		// :focus-visible rules for them, they just weren't reachable by keyboard)
		[currentBtn, fetchBtn, findBtn, settingsBtn, terminalBtn, filterBtn, statisticsBtn, moreBtn].forEach((btn) => {
			if (btn === null) return;
			btn.tabIndex = 0;
			btn.setAttribute('role', 'button');
			makeKeyboardActivatable(btn);
		});
	}


	/* Loading Data */

	public loadRepos(repos: GG.GitRepoSet, lastActiveRepo: string | null, loadViewTo: GG.LoadGitGraphViewTo) {
		this.gitRepos = repos;
		this.saveState();

		let newRepo: string;
		if (loadViewTo !== null && this.currentRepo !== loadViewTo.repo && typeof repos[loadViewTo.repo] !== 'undefined') {
			newRepo = loadViewTo.repo;
		} else if (typeof repos[this.currentRepo] === 'undefined') {
			newRepo = lastActiveRepo !== null && typeof repos[lastActiveRepo] !== 'undefined'
				? lastActiveRepo
				: getSortedRepositoryPaths(repos, this.config.repoDropdownOrder)[0];
		} else {
			newRepo = this.currentRepo;
		}

		alterClass(this.controlsElem, 'singleRepo', Object.keys(repos).length === 1);
		this.renderRepoDropdownOptions(newRepo);

		if (loadViewTo !== null) {
			if (loadViewTo.repo === newRepo) {
				this.loadViewTo = loadViewTo;
			} else {
				this.loadViewTo = null;
				showErrorMessage(formatStr(strings.unableToLoadRepo, loadViewTo.repo));
			}
		} else {
			this.loadViewTo = null;
		}

		let filterChanged = false;
		if (loadViewTo !== null && loadViewTo.repo === newRepo && typeof loadViewTo.filterPath === 'string') {
			// Apply the file path filter the view was requested to be loaded with
			const newFilter = loadViewTo.filterPath !== '' ? loadViewTo.filterPath : null;
			filterChanged = newFilter !== this.commitPathFilter;
		}

		if (this.currentRepo !== newRepo) {
			this.loadRepo(newRepo);
			// loadRepo resets the path filter, so re-apply it before the commits are requested
			if (loadViewTo !== null && loadViewTo.repo === newRepo && typeof loadViewTo.filterPath === 'string') {
				this.commitPathFilter = loadViewTo.filterPath !== '' ? loadViewTo.filterPath : null;
				this.renderFilterButton();
			}
			return true;
		} else if (filterChanged) {
			// The repository is already loaded, but the path filter changed: reload the commits
			this.commitPathFilter = loadViewTo !== null && typeof loadViewTo.filterPath === 'string' && loadViewTo.filterPath !== '' ? loadViewTo.filterPath : null;
			this.renderFilterButton();
			this.viewElem.scrollTop = 0;
			this.refresh(false);
			return false;
		} else {
			this.finaliseRepoLoad(false);
			return false;
		}
	}

	private loadRepo(repo: string) {
		// Only a switch between known repositories closes the widgets: on the very first load
		// (no repository yet) the settings widget holds the state restored for this webview
		// reload — closing it here would undo that restore before the first paint, making the
		// persisted settings-widget state dead.
		const switchingRepo = this.currentRepo !== undefined && this.currentRepo !== repo;
		this.currentRepo = repo;
		this.currentRepoLoading = true;
		// A repository switch/reload wants its own start position (the webview-reload path restores
		// via restoreScrollTop): a pre-collapse anchor belonging to the previous repository must
		// not leak into the first render of the new one
		this.pendingViewportAnchor = null;
		this.showRemoteBranchesElem.checked = getShowRemoteBranches(this.gitRepos[this.currentRepo].showRemoteBranchesV2);
		this.maxCommits = this.config.initialLoadCommits;
		this.gitConfig = null;
		this.gitRemotes = [];
		this.gitStashes = [];
		this.gitTags = [];
		this.currentBranches = null;
		this.currentAuthors = null;
		this.commitPathFilter = null;
		this.compareSourceHash = null;
		// The pull requests of the previous repository don't apply to the new one: drop them and
		// forget which repositories were already requested, so switching back re-requests them
		// (otherwise the badges would never come back after the switch cleared them)
		this.pullRequestsByHead = {};
		this.prStatusRepos.clear();
		this.renderFetchButton();
		this.renderFilterButton();
		closeCommitDetails(this, false);
		if (switchingRepo) this.settingsWidget.close();
		this.reflogView.close();
		this.worktreeDialog.close();
		this.submoduleDialog.close();
		this.statisticsView.close();
		this.saveState();
		this.refresh(true);
	}

	private loadRepoInfo(branchOptions: ReadonlyArray<string>, branchHead: string | null, remotes: ReadonlyArray<string>, stashes: ReadonlyArray<GG.GitStash>, isRepo: boolean, remoteRefsPending: boolean = false) {
		// Changes to this.gitStashes are reflected as changes to the commits when loadCommits is run
		this.gitStashes = stashes;

		if (!isRepo || (!this.currentRepoRefreshState.hard && arraysStrictlyEqual(this.gitBranches, branchOptions) && this.gitBranchHead === branchHead && arraysStrictlyEqual(this.gitRemotes, remotes))) {
			this.saveState();
			this.finaliseLoadRepoInfo(false, isRepo);
			return;
		}

		// Changes to these properties must be indicated as a repository info change
		this.gitBranches = branchOptions;
		this.gitBranchHead = branchHead;
		this.gitRemotes = remotes;

		// Update the state of the fetch button
		this.renderFetchButton();

		// While the remote-tracking refs are still being scanned, a `remotes/...` name cannot be
		// validated against the (local-only) branch list — such selections and configured branches
		// are kept until the complete list arrives with a loadCommits response.
		const keepRemoteSelections = (branch: string) => remoteRefsPending && branch.startsWith('remotes/');
		const filterCurrentBranches = () => {
			// Configure current branches
			if (this.currentBranches !== null && !(this.currentBranches.length === 1 && this.currentBranches[0] === SHOW_ALL_BRANCHES)) {
				// Filter any branches that are currently selected, but no longer exist
				const globPatterns = this.config.customBranchGlobPatterns.map((pattern: { glob: string; }) => pattern.glob);
				this.currentBranches = this.currentBranches.filter((branch) =>
					this.gitBranches.includes(branch) || globPatterns.includes(branch) || branch === 'HEAD' || keepRemoteSelections(branch)
				);
			}
		};

		filterCurrentBranches();
		if (this.currentBranches === null || this.currentBranches.length === 0) {
			// No branches are currently selected
			const onRepoLoadShowCheckedOutBranch = getOnRepoLoadShowCheckedOutBranch(this.gitRepos[this.currentRepo].onRepoLoadShowCheckedOutBranch);
			const onRepoLoadShowSpecificBranches = getOnRepoLoadShowSpecificBranches(this.gitRepos[this.currentRepo].onRepoLoadShowSpecificBranches);
			this.currentBranches = [];
			if (onRepoLoadShowSpecificBranches.length > 0) {
				// Show specific branches if they exist in the repository
				const globPatterns = this.config.customBranchGlobPatterns.map((pattern: { glob: string; }) => pattern.glob);
				this.currentBranches.push(...onRepoLoadShowSpecificBranches.filter((branch) =>
					this.gitBranches.includes(branch) || globPatterns.includes(branch) || keepRemoteSelections(branch)
				));
			}
			if (onRepoLoadShowCheckedOutBranch && this.gitBranchHead !== null && !this.currentBranches.includes(this.gitBranchHead)) {
				// Show the checked-out branch, and it hasn't already been added as a specific branch
				this.currentBranches.push(this.gitBranchHead);
			}
			if (this.currentBranches.length === 0) {
				this.currentBranches.push(SHOW_ALL_BRANCHES);
			}
		}
		filterCurrentBranches();

		this.saveState();
		if (this.currentAuthors === null || this.currentAuthors.length === 0) {
			this.currentAuthors = [SHOW_ALL_BRANCHES];
		}

		// Set up branch dropdown options
		this.branchDropdown.setOptions(this.getBranchOptions(true), this.currentBranches);
		this.authorDropdown.setOptions(this.getAuthorOptions(), this.currentAuthors);

		// Remove hidden remotes that no longer exist
		let hiddenRemotes = this.gitRepos[this.currentRepo].hideRemotes;
		let hideRemotes = hiddenRemotes.filter((hiddenRemote: string) => remotes.includes(hiddenRemote));
		if (hiddenRemotes.length !== hideRemotes.length) {
			this.saveRepoStateValue(this.currentRepo, 'hideRemotes', hideRemotes);
		}

		this.finaliseLoadRepoInfo(true, isRepo);
	}

	/**
	 * Apply a branch list that arrived with a `loadCommits` response (the complete list, once the
	 * remote-tracking refs have been scanned): update the dropdown in place and drop selections
	 * that no longer exist — the same validation the `loadRepoInfo` response performs, arriving
	 * late. This never re-triggers the load chain: the commits of the same response are already it.
	 */
	private applyBranches(branchOptions: ReadonlyArray<string>) {
		if (arraysStrictlyEqual(this.gitBranches, branchOptions)) return;
		this.gitBranches = branchOptions;
		let selectionReset = false;
		if (this.currentBranches !== null && !(this.currentBranches.length === 1 && this.currentBranches[0] === SHOW_ALL_BRANCHES)) {
			const globPatterns = this.config.customBranchGlobPatterns.map((pattern: { glob: string; }) => pattern.glob);
			this.currentBranches = this.currentBranches.filter((branch) =>
				this.gitBranches.includes(branch) || globPatterns.includes(branch) || branch === 'HEAD'
			);
			if (this.currentBranches.length === 0) {
				this.currentBranches = [SHOW_ALL_BRANCHES];
				selectionReset = true;
			}
		}
		this.branchDropdown.setOptions(this.getBranchOptions(true), this.currentBranches);
		this.saveState();
		if (selectionReset) {
			// The commits of this response were loaded with the now-dropped selection: reload so the
			// graph matches the "Show All Branches" the dropdown now shows.
			this.requestLoadRepoInfoAndCommits(false, true);
		}
	}

	private finaliseLoadRepoInfo(repoInfoChanges: boolean, isRepo: boolean) {
		const refreshState = this.currentRepoRefreshState;
		if (refreshState.inProgress) {
			if (isRepo) {
				refreshState.repoInfoChanges = refreshState.repoInfoChanges || repoInfoChanges;
				refreshState.requestingRepoInfo = false;
				this.requestLoadCommits();
			} else {
				dialog.closeActionRunning();
				refreshState.inProgress = false;
				this.loadViewTo = null;
				this.renderRefreshButton();
				sendMessage({ command: 'loadRepos', check: true });
			}
		}
	}

	private loadCommits(commits: GG.GitCommit[], commitHead: string | null, tags: ReadonlyArray<string>, moreAvailable: boolean, onlyFollowFirstParent: boolean, uncommittedPending: boolean = false) {
		// This list of tags is just used to provide additional information in the dialogs. Tag information included in commits is used for all other purposes (e.g. rendering, context menus)
		const tagsChanged = !arraysStrictlyEqual(this.gitTags, tags);
		this.gitTags = tags;

		if (uncommittedPending && commits.length > 0 && commits[0].hash !== UNCOMMITTED && commitHead !== null
			&& this.uncommittedCount !== null && this.uncommittedCount > 0) {
			// Deferred response: the "Uncommitted Changes" status arrives in a follow-up response.
			// Keep the row rendered so it never flickers away and back on a refresh - the follow-up
			// just updates its number in place. The row is reused when it is already rendered, and
			// synthesized from the last known count otherwise: any response of the load pipeline
			// (initial, remote refs, Gerrit stages) carries a list without the row, and none of
			// them may drop it.
			commits = [this.commits.length > 0 && this.commits[0].hash === UNCOMMITTED
				? { ...this.commits[0], parents: [commitHead] }
				: {
					hash: UNCOMMITTED,
					parents: [commitHead],
					author: '*',
					email: '',
					date: Math.round(Date.now() / 1000),
					message: formatStr(strings.uncommittedChangesRow, String(this.uncommittedCount)),
					heads: [],
					tags: [],
					remotes: [],
					stash: null
				}, ...commits];
		}

		if (!this.currentRepoLoading && !this.currentRepoRefreshState.hard && this.moreCommitsAvailable === moreAvailable && this.onlyFollowFirstParent === onlyFollowFirstParent && this.commitHead === commitHead && commits.length > 0 && arraysEqual(this.commits, commits, (a, b) =>
			a.hash === b.hash &&
			arraysStrictlyEqual(a.heads, b.heads) &&
			arraysEqual(a.tags, b.tags, (a: GG.GitCommitTag, b: GG.GitCommitTag) => a.name === b.name && a.annotated === b.annotated) &&
			arraysEqual(a.remotes, b.remotes, (a: GG.GitCommitRemote, b: GG.GitCommitRemote) => a.name === b.name && a.remote === b.remote) &&
			arraysStrictlyEqual(a.parents, b.parents) &&
			((a.stash === null && b.stash === null) || (a.stash !== null && b.stash !== null && a.stash.selector === b.stash.selector))
		) && this.renderedGitBranchHead === this.gitBranchHead && !this.gerritStatesDirty) {

			if (this.commits[0].hash === UNCOMMITTED) {
				this.commits[0] = commits[0];
				this.saveState();
				this.renderUncommittedChanges();
				if (this.expandedCommit !== null && this.expandedCommit.commitElem !== null) {
					if (this.expandedCommit.compareWithHash === null) {
						// Commit Details View is open
						if (this.expandedCommit.commitHash === UNCOMMITTED) {
							this.requestCommitDetails(this.expandedCommit.commitHash, true);
						}
					} else {
						// Commit Comparison is open
						if (this.expandedCommit.compareWithElem !== null && (this.expandedCommit.commitHash === UNCOMMITTED || this.expandedCommit.compareWithHash === UNCOMMITTED)) {
							this.requestCommitComparison(this.expandedCommit.commitHash, this.expandedCommit.compareWithHash, true);
						}
					}
				}
			} else if (tagsChanged) {
				this.saveState();
			}
			this.finaliseLoadCommits();
			return;
		}

		// Everything else - a commit landing at the top, the Uncommitted Changes row appearing or
		// vanishing, a "Load More Commits" page arriving at the bottom, a background fetch moving a
		// label deep in the history, a rebase rewriting the middle - goes through this one path.
		// There used to be three hand-written incremental paths here (append / prepend / patch
		// metadata), each with a predicate deciding whether it was safe to take: they existed only
		// because rendering rebuilt the whole table, so anything that could avoid a rebuild was
		// worth a special case. Rendering now reconciles rows by commit identity and rebuilds only
		// the rows that actually differ (see syncCommitRows), which is strictly better than any of
		// them - and correct for every shape of change, not three enumerated ones.
		const currentRepoLoading = this.currentRepoLoading;
		// A background refresh reaching this full re-render changes the table's shape under the
		// user (a commit inserted/removed anywhere, a rebase rewriting mid-history, the Gerrit
		// states arriving). Anchor the rebuild on the commit the user is looking at, exactly like
		// every other update path does. A pre-collapse anchor (a hard refresh or an error cleared
		// the table while the user was scrolled into the history) outranks the live capture: the
		// collapse already clamped scrollTop to 0, so the live capture would read "at the very
		// top" and pin the view there once the same commits render again.
		const anchorFromPending = this.pendingViewportAnchor !== null;
		const anchor = currentRepoLoading ? null
			: (anchorFromPending ? this.pendingViewportAnchor : this.captureViewportAnchor());
		this.pendingViewportAnchor = null; // one shot: consumed here, or dropped with its hash lookup
		this.currentRepoLoading = false;
		this.moreCommitsAvailable = moreAvailable;
		this.onlyFollowFirstParent = onlyFollowFirstParent;
		this.commits = commits;
		this.commitHead = commitHead;
		this.commitLookup = {};

		let i: number, expandedCommitVisible = false, expandedCompareWithCommitVisible = false, avatarsNeeded: { [email: string]: string[] } = {}, commit;
		for (i = 0; i < this.commits.length; i++) {
			commit = this.commits[i];
			this.commitLookup[commit.hash] = i;
			if (this.expandedCommit !== null) {
				if (this.expandedCommit.commitHash === commit.hash) {
					expandedCommitVisible = true;
				} else if (this.expandedCommit.compareWithHash === commit.hash) {
					expandedCompareWithCommitVisible = true;
				}
			}
			if (this.config.fetchAvatars && typeof this.avatars[commit.email] !== 'string' && commit.email !== '') {
				if (typeof avatarsNeeded[commit.email] === 'undefined') {
					avatarsNeeded[commit.email] = [commit.hash];
				} else {
					avatarsNeeded[commit.email].push(commit.hash);
				}
			}
		}

		if (this.expandedCommit !== null && (!expandedCommitVisible || (this.expandedCommit.compareWithHash !== null && !expandedCompareWithCommitVisible))) {
			closeCommitDetails(this, false);
		}

		this.saveState();

		this.graph.loadCommits(this.commits, this.commitHead, this.commitLookup, this.onlyFollowFirstParent);

		// Put the scroll where the anchored commit needs it BEFORE rendering, so the window is
		// computed at its final position and every row in it is reconciled exactly once. (Rendering
		// first and correcting afterwards would window the list at the stale position, then move -
		// destroying and rebuilding the rows at both edges of the window for nothing.)
		this.applyViewportAnchor(anchor);
		this.render();
		this.gerritStatesDirty = false;
		// A full render has variable row heights, so its anchor can only be measured now that the
		// rows are on screen. Windowed rendering already landed exactly, and this is a no-op.
		// A pre-collapse anchor additionally could not hold before the render: it was clamped away
		// by the collapsed scroll height of the cleared table, so it is re-applied now that the
		// reloaded rows give the view its full height back (absolute, never a delta - applying it
		// twice cannot accumulate).
		if (this.renderedRange === null || anchorFromPending) this.applyViewportAnchor(anchor);
		// The second application can move the scroll AFTER the window was rendered around the
		// first one: re-render the window around the final position, or the rows at the new
		// viewport would not exist yet (a no-op when the window already covers it)
		if (this.renderedRange !== null) this.updateVirtualWindow();

		if (currentRepoLoading) {
			if (this.config.onRepoLoad.scrollToHead && this.commitHead !== null) {
				this.scrollToCommit(this.commitHead, true);
			} else if (this.restoreScrollTop !== null) {
				// Webview reload: re-apply the scroll position saved before the reload
				this.viewElem.scrollTop = this.restoreScrollTop;
				this.updateVirtualWindow(); // re-render the window around the restored position
			}
			this.restoreScrollTop = null;
		}

		this.finaliseLoadCommits();
		this.requestAvatars(avatarsNeeded);
	}

	private finaliseLoadCommits() {
		const refreshState = this.currentRepoRefreshState;
		if (refreshState.inProgress) {
			dialog.closeActionRunning();

			if (dialog.isTargetDynamicSource()) {
				if (refreshState.repoInfoChanges) {
					dialog.close();
				} else {
					dialog.refresh(this.getCommits());
				}
			}

			if (contextMenu.isTargetDynamicSource()) {
				if (refreshState.repoInfoChanges) {
					contextMenu.close();
				} else {
					contextMenu.refresh(this.getCommits());
				}
			}

			refreshState.inProgress = false;
			this.renderRefreshButton();
		}

		this.checkPendingScrollCommit();
		this.finaliseRepoLoad(true);
	}

	/**
	 * Continue (or finish) an auto-load triggered by clicking a pinned commit chip that is not in
	 * the view: scroll to it once loaded, keep paging while more commits are available, or show an
	 * error once the whole repository history has been loaded without finding it.
	 */
	private checkPendingScrollCommit() {
		if (this.pendingScrollCommitHash === null) return;
		if (this.countCommitsBeforePending) return; // the count response drives the jump (or reports "not found")
		const hash = this.pendingScrollCommitHash;
		if (this.commitLookup[hash] !== undefined) {
			this.pendingScrollCommitHash = null;
			this.scrollToCommit(hash, true, true);
		} else if (this.moreCommitsAvailable) {
			this.loadMoreCommits();
		} else {
			this.pendingScrollCommitHash = null;
			dialog.showError(strings.pinnedCommitTitle, strings.pinnedCommitNotInLoadedHistory, null, null);
		}
	}

	/**
	 * Handle the response of a countCommitsBefore request (made when jumping to a pinned commit
	 * that is not in the view): load enough commits to include it in a single request.
	 */
	public processCountCommitsBefore(msg: GG.ResponseCountCommitsBefore) {
		if (msg.repo !== undefined && msg.repo !== this.currentRepo) return;
		this.countCommitsBeforePending = false;
		if (this.pendingScrollCommitHash !== msg.hash) return;
		if (msg.count === null) {
			this.pendingScrollCommitHash = null;
			dialog.showError(strings.pinnedCommitTitle, strings.pinnedCommitNotInRepo, null, null);
			return;
		}
		// Jump straight to the commit: load everything up to it (plus a margin), then
		// checkPendingScrollCommit scrolls to it once the load completes
		this.maxCommits = Math.max(this.maxCommits, msg.count + this.config.loadMoreCommits);
		this.setFooter('<h2 id="loadingHeader">' + SVG_ICONS.loading + strings.loading + '</h2>');
		this.saveState();
		this.requestLoadRepoInfoAndCommits(false, true);
	}

	private finaliseRepoLoad(didLoadRepoData: boolean) {
		if (this.loadViewTo !== null && this.currentRepo === this.loadViewTo.repo) {
			if (this.loadViewTo.findCommitHash) {
				const commitIndex = this.getCommitId(this.loadViewTo.findCommitHash);
				if (commitIndex !== null) {
					// Windowed rendering may not have the row in the DOM at all: scroll first
					// (which re-renders the window around the target), then resolve the row the
					// window now holds. Resolving before scrolling silently dropped the jump for
					// any commit outside the initially rendered window.
					this.scrollToCommit(this.loadViewTo.findCommitHash, true, true);
					const commitElem = findCommitElemWithId(commitIndex);
					if (commitElem !== null) {
						loadCommitDetails(this, commitElem);
					}
					this.loadViewTo = null;
				} else if (this.moreCommitsAvailable) {
					this.loadMoreCommits();
					return; // Wait for next load
				} else {
					showErrorMessage(strings.commitNotFound);
					this.loadViewTo = null;
				}
			} else if (this.loadViewTo.commitDetails && (this.expandedCommit === null || this.expandedCommit.commitHash !== this.loadViewTo.commitDetails.commitHash || this.expandedCommit.compareWithHash !== this.loadViewTo.commitDetails.compareWithHash)) {
				const commitIndex = this.getCommitId(this.loadViewTo.commitDetails.commitHash);
				const compareWithIndex = this.loadViewTo.commitDetails.compareWithHash !== null ? this.getCommitId(this.loadViewTo.commitDetails.compareWithHash) : null;
				// Resuming a comparison needs BOTH rows in the DOM at the same time: windowed
				// rendering can only hold one of them at a time (the second scrollToCommit re-renders
				// the window around its own target, unmounting the first), so leave windowed mode
				// and render every row first.
				if (compareWithIndex !== null) this.exitWindowedRender(true);
				// Bring both rows into the rendered window first (as above), then resolve their
				// elements — under windowed rendering the elements only exist once the window
				// covers their indices.
				if (commitIndex !== null) this.scrollToCommit(this.loadViewTo.commitDetails.commitHash, true, true);
				if (compareWithIndex !== null) this.scrollToCommit(this.loadViewTo.commitDetails.compareWithHash!, false, false);
				const commitElem = findCommitElemWithId(commitIndex);
				const compareWithElem = findCommitElemWithId(compareWithIndex);

				if (commitElem !== null && (this.loadViewTo.commitDetails.compareWithHash === null || compareWithElem !== null)) {
					if (compareWithElem !== null) {
						loadCommitComparison(this, commitElem, compareWithElem);
					} else {
						loadCommitDetails(this, commitElem);
					}
				} else {
					showErrorMessage(formatStr(strings.unableToResumeCodeReview, String(this.maxCommits)));
				}
			} else if (this.loadViewTo.runCommandOnLoad) {
				switch (this.loadViewTo.runCommandOnLoad) {
					case 'fetch':
						fetchFromRemotesAction(this);
						break;
				}
			}
		}
		this.loadViewTo = null;

		if (this.gitConfig === null || (didLoadRepoData && this.currentRepoRefreshState.configChanges)) {
			this.requestLoadConfig();
		}
	}

	private clearCommits() {
		closeDialogAndContextMenu();
		this.moreCommitsAvailable = false;
		this.pendingScrollCommitHash = null;
		this.countCommitsBeforePending = false;
		this.commits = [];
		this.commitHead = null;
		this.commitLookup = {};
		this.uncommittedCount = null;
		this.renderedGitBranchHead = null;
		this.gerritStates = {};
		this.gerritStatesDirty = false;
		this.commitBodies = {};
		this.commitBodiesRequested.clear();
		this.commitBodyWaiters = {};
		this.commitBodiesRequests = {};
		this.renderedRange = null;
		closeCommitDetails(this, false);
		this.saveState();
		this.graph.loadCommits(this.commits, this.commitHead, this.commitLookup, this.onlyFollowFirstParent);
		this.tableElem.innerHTML = '';
		this.setFooter('');
		this.renderGraph();
		this.findWidget.refresh();
	}

	/**
	 * Does a Gerrit change pass the repository's status filter (the checkboxes of the Repository
	 * Settings)? Mirrors the extension's `filterChangeStates`, which selects the change refs
	 * injected into the commit graph: a WIP change is shown iff "Work in Progress" is checked,
	 * any other change iff its status is checked.
	 */
	public gerritPassesFilter(state: GG.GerritChangeState): boolean {
		const filter = this.gitRepos[this.currentRepo].gerritStatusFilter;
		if (state.wip) return filter.wip;
		return filter[state.status];
	}

	/**
	 * The Gerrit changes whose badge is rendered: the `gerrit.fetchLimit` (or the repository's own
	 * override) most recent changes passing the status filter whose head commit has a row on the
	 * page (the extension injects their change refs, which pins their commits onto the page; a
	 * change without a row has nothing to carry its badge, so it claims none of the limit's badge
	 * slots). Mirrors the extension's `selectDisplayedChangeStates` selection on the same page, so
	 * the fetch limit counts the badges DISPLAYED: the number set is the number of pills shown -
	 * one per change number / patchset.
	 */
	private getGerritVisibleChanges(): Set<number> {
		const limit = this.gitRepos[this.currentRepo].gerritFetchLimit;
		const effective = typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 && limit <= 10000 ? limit : this.config.gerrit.fetchLimit;
		const passing = Object.values(this.gerritStates)
			.filter((state) => this.gerritPassesFilter(state) && typeof this.commitLookup[state.headHash] === 'number')
			.sort((a, b) => b.change - a.change);
		return new Set((effective > 0 ? passing.slice(0, effective) : passing).map((state) => state.change));
	}

	/**
	 * Apply a change of the Gerrit status filter (the Repository Settings checkboxes): the badges
	 * re-render immediately from the already-loaded states (the fetch limit re-applied under the
	 * new filter), and the commit graph is reloaded in the background (debounced, so toggling
	 * several checkboxes triggers a single load): only the extension knows which change refs to
	 * inject for the new filter, and its response also carries the event timelines of the changes
	 * that became visible — they ride along the visible states only (see gerritPageStates).
	 */
	public applyGerritFilterChange() {
		this.render();
		if (this.gerritFilterRefreshTimer !== null) window.clearTimeout(this.gerritFilterRefreshTimer);
		this.gerritFilterRefreshTimer = window.setTimeout(() => {
			this.gerritFilterRefreshTimer = null;
			this.requestLoadRepoInfoAndCommits(false, true);
		}, 120);
	}

	public processLoadRepoInfoResponse(msg: GG.ResponseLoadRepoInfo) {
		// A response superseded by a newer loadRepoInfo request (e.g. the repository changed while
		// this one was in flight) must not apply the old repository's branches/head/remotes to the
		// current view.
		if (this.currentRepoRefreshState.loadRepoInfoRefreshId !== msg.refreshId) return;
		this.conflictBanner.update(msg.operationState);
		if (msg.error === null) {
			this.loadRepoInfo(msg.branches, msg.head, msg.remotes, msg.stashes, msg.isRepo, msg.remoteRefsPending === true);
			this.requestPullRequests();
		} else {
			this.displayLoadDataError(strings.errLoadRepoInfo, msg.error);
		}
	}

	/**
	 * Request the pull/merge requests of the current repository from the extension host (only
	 * when the pull request integration is enabled). One request per repository: the requests
	 * drive the badges on the commit rows, which don't depend on the checked-out branch.
	 */
	private requestPullRequests() {
		if (!this.config.pullRequests.enabled) return;
		if (this.prStatusRepos.has(this.currentRepo)) return;
		this.prStatusRepos.add(this.currentRepo);
		sendMessage({ command: 'fetchPullRequest', repo: this.currentRepo });
	}

	/**
	 * Process a pull request response (ignored for other repositories): index the requests by the
	 * commit each one points at and re-render, so the loaded commits carrying a pull request get
	 * their badge. A NULL list (the status couldn't be determined) keeps the current badges.
	 */
	public processPullRequestStatus(msg: GG.ResponsePullRequestStatus) {
		if (this.currentRepo !== msg.repo || msg.prs === null) return;
		const pullRequestsByHead: { [hash: string]: GG.PullRequestInfo } = {};
		for (const pr of msg.prs) {
			if (pr.headHash !== '') pullRequestsByHead[pr.headHash] = pr;
		}
		if (pullRequestMapsEqual(this.pullRequestsByHead, pullRequestsByHead)) return;
		this.pullRequestsByHead = pullRequestsByHead;
		this.render();
	}

	public processLoadCommitsResponse(msg: GG.ResponseLoadCommits) {
		const refreshState = this.currentRepoRefreshState;
		if (msg.error === null) {
			// A loadCommits request can be answered by MULTIPLE responses with the same refresh id:
			// the deferred "Uncommitted Changes" follow-up of a cold-cache load arrives after the
			// first response finalised the refresh (inProgress === false). The refresh id alone
			// identifies whether the response belongs to the current view state: every new request
			// increments it.
			if (refreshState.loadCommitsRefreshId === msg.refreshId) {
				// The Gerrit states ride along every loadCommits response: swap the map in and force
				// a re-render when it changed (the extension serves the fetched states of the cache
				// entry — the event timelines of the visible ones only — so the status filter and
				// the fetch limit of the Repository Settings are applied locally by this view). The
				// array is checked (not merely non-null): a response from a mismatched extension
				// build that omits the field entirely (undefined) must keep the current states,
				// never crash.
				//
				// The staged Gerrit load delivers the states in two parts: the light part the badges
				// render (arriving with the change refs), then the event timelines (which only the
				// review dialog reads). A change confined to the timelines therefore swaps the map
				// without re-rendering the commit table, refreshing an open review dialog in place.
				if (Array.isArray(msg.gerritStates)) {
					const newStates: { [hash: string]: GG.GerritChangeState } = {};
					for (const state of msg.gerritStates) newStates[state.headHash] = state;
					const changed = !gerritStatesEqual(this.gerritStates, newStates);
					const badgesChanged = !gerritStatesEqual(this.gerritStates, newStates, false);
					this.gerritStatesDirty = badgesChanged;
					this.gerritStates = newStates;
					if (changed) refreshGerritReviewDialog(this);
				} else if (Object.keys(this.gerritStates).length > 0) {
					this.gerritStatesDirty = true;
					this.gerritStates = {};
				}
				// The branch list of the ref scan this page was built from: the deferred view load
				// delivers the remote-tracking entries here (they are the same scan the remote
				// pills come from), completing the branch dropdown without another request.
				if (Array.isArray(msg.branches)) this.applyBranches(msg.branches);
				// The exact "Uncommitted Changes" count arrives with the final follow-up: record it
				// as view state so subsequent deferred responses can keep the row rendered
				if (typeof msg.uncommittedCount === 'number') this.uncommittedCount = msg.uncommittedCount;
				this.loadCommits(msg.commits, msg.head, msg.tags, msg.moreCommitsAvailable, msg.onlyFollowFirstParent, msg.uncommittedPending === true);
			}
		} else if (refreshState.loadCommitsRefreshId === msg.refreshId) {
			// A stale error response (superseded by a newer load whose data is already rendered)
			// must not clear the view or abort the in-flight sequence - the same guard the success
			// path applies above.
			const error = this.gitBranches.length === 0 && msg.error.indexOf('bad revision \'HEAD\'') > -1
				? strings.noCommitsInRepo
				: msg.error;
			this.displayLoadDataError(strings.errLoadCommits, error);
		}
	}

	public processLoadConfig(msg: GG.ResponseLoadConfig) {
		if (this.currentRepo === msg.repo) {
			// A response superseded by a newer loadConfig request must not apply: two requests can
			// be in flight at once (the settings widget's open and a load cycle's own reload), and
			// the older read — served from a pre-change snapshot — landing after the newer one
			// would otherwise overwrite the fresh configuration with stale data (the author
			// dropdown would go back to "All Authors" and nothing would ever re-request).
			if (this.currentRepoRefreshState.loadConfigRefreshId !== msg.refreshId) return;
			this.currentRepoRefreshState.requestingConfig = false;
			if (msg.config !== null) {
				this.gitConfig = msg.config;
				this.saveState();

				renderCdvExternalDiffBtn(this);
			}
			this.settingsWidget.refresh();
			this.authorDropdown.setOptions(this.getAuthorOptions(), this.currentAuthors);
		}
	}

	private displayLoadDataError(message: string, reason: string) {
		// A transient load failure (e.g. git index contention) clears the table while the user may
		// be scrolled deep into the history: remember the reading position so the retry renders
		// back around it - the collapse below already clamps the browser's scrollTop to 0, which
		// without the captured anchor would pin the reloaded view to the top
		this.capturePendingViewportAnchor();
		this.clearCommits();
		this.currentRepoRefreshState.inProgress = false;
		this.loadViewTo = null;
		this.renderRefreshButton();
		dialog.showError(message, reason, strings.retryAction, () => {
			this.refresh(true);
		});
	}

	public loadAvatar(email: string, image: string) {
		if (!isSafeAvatarSrc(image)) return;
		delete this.avatars[email];
		this.avatars[email] = image;
		const avatarKeys = Object.keys(this.avatars);
		if (avatarKeys.length > GitGraphView.AVATAR_CACHE_LIMIT) {
			const excess = avatarKeys.length - GitGraphView.AVATAR_CACHE_LIMIT;
			for (let i = 0; i < excess; i++) delete this.avatars[avatarKeys[i]];
		}
		this.saveState();
		// Scope the update to the rows of this author (attribute selector) instead of scanning
		// every avatar element of the (potentially very large) table
		const escapedEmail = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
			? CSS.escape(email)
			: email.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
		const escapedSrc = escapeHtml(image);
		const avatarElems = document.querySelectorAll<HTMLElement>('.avatar[data-email="' + escapedEmail + '"]');
		for (let i = 0; i < avatarElems.length; i++) {
			avatarElems[i].innerHTML = '<img class="avatarImg" decoding="sync" src="' + escapedSrc + '">';
		}
	}


	/* Getters */

	public getBranches(): ReadonlyArray<string> {
		return this.gitBranches;
	}

	public getBranchOptions(includeShowAll?: boolean): ReadonlyArray<DialogSelectInputOption> {
		const options: DialogSelectInputOption[] = [];
		if (includeShowAll) {
			options.push({ name: strings.settingsShowAll, value: SHOW_ALL_BRANCHES });
		}
		options.push({ name: 'HEAD', value: 'HEAD' });
		for (let i = 0; i < this.config.customBranchGlobPatterns.length; i++) {
			options.push({ name: formatStr(strings.globPrefix, this.config.customBranchGlobPatterns[i].name), value: this.config.customBranchGlobPatterns[i].glob });
		}
		for (let i = 0; i < this.gitBranches.length; i++) {
			options.push({ name: this.gitBranches[i].indexOf('remotes/') === 0 ? this.gitBranches[i].substring(8) : this.gitBranches[i], value: this.gitBranches[i] });
		}
		return options;
	}
	public getAuthorOptions(): ReadonlyArray<DialogSelectInputOption> {
		const options: DialogSelectInputOption[] = [];
		options.push({ name: strings.authorsAll, value: SHOW_ALL_BRANCHES });
		if (this.gitConfig && this.gitConfig.authors) {
			for (let i = 0; i < this.gitConfig.authors.length; i++) {
				const author = this.gitConfig.authors[i];
				options.push({ name: author.name, value: author.name });
			}
		}
		return options;
	}
	public getCommitId(hash: string) {
		return typeof this.commitLookup[hash] === 'number' ? this.commitLookup[hash] : null;
	}

	public getCommitOfElem(elem: HTMLElement) {
		let id = parseInt(elem.dataset.id!);
		return id < this.commits.length ? this.commits[id] : null;
	}

	public getCommits(): ReadonlyArray<GG.GitCommit> {
		return this.commits;
	}

	public getPushRemote(branch: string | null = null) {
		const possibleRemotes = [];
		if (this.gitConfig !== null) {
			if (branch !== null && typeof this.gitConfig.branches[branch] !== 'undefined') {
				possibleRemotes.push(this.gitConfig.branches[branch].pushRemote, this.gitConfig.branches[branch].remote);
			}
			possibleRemotes.push(this.gitConfig.pushDefault);
		}
		possibleRemotes.push('origin');
		return possibleRemotes.find((remote) => remote !== null && this.gitRemotes.includes(remote)) || this.gitRemotes[0];
	}

	public getRepoConfig(): Readonly<GG.GitRepoConfig> | null {
		return this.gitConfig;
	}

	public getRepoState(repo: string): Readonly<GG.GitRepoState> | null {
		return typeof this.gitRepos[repo] !== 'undefined'
			? this.gitRepos[repo]
			: null;
	}

	public isConfigLoading(): boolean {
		return this.currentRepoRefreshState.requestingConfig;
	}


	/* Refresh */

	/**
	 * Apply a changed Extension Configuration to the running view (a `configChanged` message):
	 * everything the generated HTML would have baked in is re-applied in place, then the commits
	 * are reloaded with a soft refresh - the page keeps its rendered content, scroll position and
	 * open Commit Details View instead of being regenerated (which flashed the whole view).
	 */
	public applyConfig(config: Config) {
		const previousColours = this.config.graph.colours.length;
		const prevUncommittedChanges = this.config.graph.uncommittedChanges;
		const prevMobileAdaptation = this.config.mobileAdaptation;
		const prevCdvDocked = isCdvDocked(this);
		this.config = config;
		initialState.config = config;
		TextFormatter.registerCustomEmojiMappings(config.customEmojiShortcodeMappings);
		this.formattedTextCache.clear();
		this.saveState();
		this.graph.setConfig(config.graph, config.mute);
		// The graph bakes the uncommitted-changes marker (an open circle at the uncommitted row or
		// at HEAD) into its vertices when the commits are loaded into it: re-run the layout when
		// the setting changes, so the next render draws it in the right place.
		if (prevUncommittedChanges !== config.graph.uncommittedChanges) {
			this.graph.loadCommits(this.commits, this.commitHead, this.commitLookup, this.onlyFollowFirstParent);
		}

		// What the constructor applies from the configuration (see there)
		alterClass(document.body, CLASS_BRANCH_LABELS_ALIGNED_TO_GRAPH, config.referenceLabels.branchLabelsAlignedToGraph);
		alterClass(document.body, CLASS_TAG_LABELS_RIGHT_ALIGNED, config.referenceLabels.tagLabelsOnRight);
		document.body.style.setProperty('--git-graph-fontSize', config.graph.fontSize + 'px');
		// A fresh configuration carries the configured grid: re-apply the mobile row pitch over it
		if (this.renderedNarrowWindow) this.resetGraphRowGrid();
		document.body.style.setProperty('--git-graph-rowHeight', this.getRowHeight() + 'px');
		for (let i = 0; i < config.graph.colours.length; i++) {
			document.body.style.setProperty('--git-graph-color' + i, config.graph.colours[i]);
		}
		for (let i = config.graph.colours.length; i < previousColours; i++) {
			document.body.style.removeProperty('--git-graph-color' + i);
		}
		// The page's inline <style> was generated with one [data-color] rule per colour present at
		// load: a configuration with a different number of colours needs the rules rebuilt, or rows
		// using the new indices keep the fallback colour. They are regenerated into a dedicated
		// style element, so a repeated update never duplicates rules or leaves stale ones behind.
		if (config.graph.colours.length !== previousColours) {
			let colourRules = '';
			for (let i = 0; i < config.graph.colours.length; i++) {
				colourRules += '[data-color="' + i + '"]{--git-graph-color:var(--git-graph-color' + i + ');} ';
			}
			let colourStyleElem = document.getElementById('dataColourRules') as HTMLStyleElement | null;
			if (colourStyleElem === null) {
				colourStyleElem = document.createElement('style');
				colourStyleElem.id = 'dataColourRules';
				document.head.appendChild(colourStyleElem);
			}
			colourStyleElem.textContent = colourRules;
		}
		alterClass(document.getElementById('headerRow')!, 'sticky', config.stickyHeader);
		document.getElementById('fetchBtn')!.title = config.fetchAndPrune ? strings.fetchAndPruneTitle : strings.fetchTitle;

		// The repo state defaults derive from the configuration, and the dropdowns carry
		// configuration-derived options (glob patterns, repository order)
		const repoState = this.gitRepos[this.currentRepo];
		if (repoState !== undefined) {
			this.showRemoteBranchesElem.checked = getShowRemoteBranches(repoState.showRemoteBranchesV2);
		}
		this.repoDropdown.setOptions(getRepoDropdownOptions(this.gitRepos, config.repoDropdownOrder), [this.currentRepo]);
		this.branchDropdown.setOptions(this.getBranchOptions(true), this.currentBranches);
		this.settingsWidget.refresh();

		// The Commit Details View's docked placement derives from the configuration (the view
		// location, or mobileAdaptation flipping the rendered layout): when the update changes it,
		// close the open view first, so its docked element is never inserted into the other
		// container (the same guard updateNarrowWindowLayout applies on a resize).
		if (this.expandedCommit !== null
			&& (prevCdvDocked !== isCdvDocked(this)
				|| (prevMobileAdaptation !== config.mobileAdaptation && this.isNarrowWindow() !== this.renderedNarrowWindow))) {
			closeCommitDetails(this, false);
		}

		// Settings that shape the rendered output but not the commit data (graph style, date
		// format, column visibility, ...) would otherwise wait for the next render: run one now.
		// It reconciles, so unchanged rows keep their DOM nodes and the viewport its position.
		this.render();

		// Reload the commits under the new settings (the extension host dropped its commit cache
		// for the change): a soft refresh, answered with the complete data in one response (see
		// `viewHasCommits` there), so the view updates in place
		this.refresh(false);
	}

	public refresh(hard: boolean, configChanges: boolean = false) {
		if (hard) {
			this.clearCommits();
		}
		this.requestLoadRepoInfoAndCommits(hard, false, configChanges);
	}


	/* Requests */

	private requestLoadRepoInfo() {
		const repoState = this.gitRepos[this.currentRepo];
		sendMessage({
			command: 'loadRepoInfo',
			repo: this.currentRepo,
			refreshId: ++this.currentRepoRefreshState.loadRepoInfoRefreshId,
			showRemoteBranches: getShowRemoteBranches(repoState.showRemoteBranchesV2),
			showStashes: getShowStashes(repoState.showStashes),
			hideRemotes: repoState.hideRemotes
		});
	}

	private requestCountCommitsBefore(hash: string) {
		const repoState = this.gitRepos[this.currentRepo];
		sendMessage({
			command: 'countCommitsBefore',
			repo: this.currentRepo,
			hash: hash,
			branches: this.currentBranches === null || (this.currentBranches.length === 1 && this.currentBranches[0] === SHOW_ALL_BRANCHES) ? null : this.currentBranches,
			showRemoteBranches: getShowRemoteBranches(repoState.showRemoteBranchesV2),
			includeCommitsMentionedByReflogs: getIncludeCommitsMentionedByReflogs(repoState.includeCommitsMentionedByReflogs)
		});
	}

	private requestLoadCommits() {
		const repoState = this.gitRepos[this.currentRepo];
		sendMessage({
			command: 'loadCommits',
			repo: this.currentRepo,
			refreshId: ++this.currentRepoRefreshState.loadCommitsRefreshId,
			hard: this.currentRepoRefreshState.hard,
			branches: this.currentBranches === null || (this.currentBranches.length === 1 && this.currentBranches[0] === SHOW_ALL_BRANCHES) ? null : this.currentBranches,
			authors: this.currentAuthors === null || (this.currentAuthors.length === 1 && this.currentAuthors[0] === SHOW_ALL_BRANCHES) ? null : this.currentAuthors,
			maxCommits: this.maxCommits,
			showTags: getShowTags(repoState.showTags),
			showRemoteBranches: getShowRemoteBranches(repoState.showRemoteBranchesV2),
			includeCommitsMentionedByReflogs: getIncludeCommitsMentionedByReflogs(repoState.includeCommitsMentionedByReflogs),
			onlyFollowFirstParent: getOnlyFollowFirstParent(repoState.onlyFollowFirstParent),
			commitOrdering: getCommitOrdering(repoState.commitOrdering),
			remotes: this.gitRemotes,
			hideRemotes: repoState.hideRemotes,
			stashes: this.gitStashes,
			showStashes: getShowStashes(repoState.showStashes),
			gerritFetchRefs: repoState.gerritFetchRefs,
			gerritFetchLimit: repoState.gerritFetchLimit ?? null,
			gerritStatusFilter: repoState.gerritStatusFilter,
			filterPath: this.commitPathFilter
		});
	}

	public requestLoadRepoInfoAndCommits(hard: boolean, skipRepoInfo: boolean, configChanges: boolean = false) {
		const refreshState = this.currentRepoRefreshState;
		if (refreshState.inProgress) {
			refreshState.hard = refreshState.hard || hard;
			refreshState.configChanges = refreshState.configChanges || configChanges;
			if (!skipRepoInfo) {
				// This request will trigger a loadCommit request after the loadRepoInfo request has completed.
				// Invalidate any previous commit requests in progress.
				refreshState.loadCommitsRefreshId++;
			}
		} else {
			// A deferred load's follow-ups (remote refs, Gerrit, "Uncommitted Changes") can still be
			// in flight carrying the previous refresh id even though inProgress is false: the first
			// response already finalised the sequence. Invalidate them before the new sequence starts,
			// otherwise they would render the previous repository's data over the new one and
			// finalise it, leaving the new repository's commits never requested.
			refreshState.loadCommitsRefreshId++;
			refreshState.hard = hard;
			refreshState.inProgress = true;
			refreshState.repoInfoChanges = false;
			refreshState.configChanges = configChanges;
			refreshState.requestingRepoInfo = false;
		}

		this.renderRefreshButton();
		if (this.commits.length === 0) {
			this.tableElem.innerHTML = '<h2 id="loadingHeader">' + SVG_ICONS.loading + strings.loading + '</h2><div class="skeletonRows">' + '<div class="skeletonRow"></div>'.repeat(10) + '</div>';
		}

		if (skipRepoInfo) {
			if (!refreshState.requestingRepoInfo) {
				this.requestLoadCommits();
			}
		} else {
			refreshState.requestingRepoInfo = true;
			this.requestLoadRepoInfo();
		}
	}

	public requestLoadConfig() {
		this.currentRepoRefreshState.requestingConfig = true;
		sendMessage({ command: 'loadConfig', repo: this.currentRepo, refreshId: ++this.currentRepoRefreshState.loadConfigRefreshId, remotes: this.gitRemotes });
		this.settingsWidget.refresh();
	}

	public requestCommitDetails(hash: string, refresh: boolean) {
		let commit = this.commits[this.commitLookup[hash]];
		if (commit === undefined) return; // The commit is no longer loaded (e.g. after a refresh)
		sendMessage({
			command: 'commitDetails',
			repo: this.currentRepo,
			commitHash: hash,
			hasParents: commit.parents.length > 0,
			stash: commit.stash,
			avatarEmail: this.config.fetchAvatars && hash !== UNCOMMITTED ? commit.email : null,
			refresh: refresh
		});
	}

	public requestCommitComparison(hash: string, compareWithHash: string, refresh: boolean) {
		let commitOrder = getCommitOrder(this, hash, compareWithHash);
		sendMessage({
			command: 'compareCommits',
			repo: this.currentRepo,
			commitHash: hash, compareWithHash: compareWithHash,
			fromHash: commitOrder.from, toHash: commitOrder.to,
			refresh: refresh
		});
	}

	/**
	 * Open the changes between two commits in a dedicated Commit Comparison View tab
	 * (instead of expanding the inline comparison in the commit table). When `singleCommit`
	 * is set (the "Open Changes" action), the view presents the changes as belonging to one
	 * commit instead of a comparison between two.
	 */
	public openCompareTab(hash: string, compareWithHash: string, singleCommit: boolean = false) {
		// "Open Changes" diffs the commit against the given parent (hash is always the newer side):
		// the order must not be "corrected" by list position, or a skewed committer date / ordering
		// mode would invert the diff and present the parent's changes as the commit's own
		let commitOrder = singleCommit ? { from: compareWithHash, to: hash } : getCommitOrder(this, hash, compareWithHash);
		sendMessage({
			command: 'openCompareTab',
			repo: this.currentRepo,
			fromHash: commitOrder.from, toHash: commitOrder.to,
			singleCommit: singleCommit
		});
	}

	private requestAvatars(avatars: { [email: string]: string[] }) {
		let emails = Object.keys(avatars), remote = this.gitRemotes.length > 0 ? this.gitRemotes.includes('origin') ? 'origin' : this.gitRemotes[0] : null;
		for (let i = 0; i < emails.length; i++) {
			sendMessage({ command: 'fetchAvatar', repo: this.currentRepo, remote: remote, email: emails[i], commits: avatars[emails[i]] });
		}
	}


	/* State */

	public saveState() {
		// The persisted state is a LIGHTWEIGHT snapshot: the commit list (even subject-only),
		// avatars are deliberately NOT included - cloning them into the webview
		// state on every save (which fires on every scroll, toggle and paging load) is O(n) per
		// interaction on large repositories. After a webview reload the repository is simply
		// reloaded (the extension's commit cache makes that fast), restoring the scroll target via
		// the loadViewTo path.
		VSCODE_API.setState({
			currentRepo: this.currentRepo,
			currentRepoLoading: true, // always reload the repo data after a webview reload
			gitRepos: this.gitRepos,
			gitBranches: this.gitBranches,
			gitBranchHead: this.gitBranchHead,
			gitConfig: this.gitConfig,
			gitRemotes: this.gitRemotes,
			gitStashes: this.gitStashes,
			gitTags: this.gitTags,
			commitHead: this.commitHead,
			currentBranches: this.currentBranches,
			currentAuthors: this.currentAuthors,
			moreCommitsAvailable: this.moreCommitsAvailable,
			maxCommits: this.maxCommits,
			onlyFollowFirstParent: this.onlyFollowFirstParent,
			scrollTop: this.scrollTop,
			findWidget: this.findWidget.getState(),
			settingsWidget: this.settingsWidget.getState(),
			commitPathFilter: this.commitPathFilter,
			compareSourceHash: this.compareSourceHash
		});

		// Mirror the part of the state a page reload restores to the extension: an Extension Host
		// restart leaves this page behind unreachable, and the page replacing it reopens on this
		// snapshot. Debounced - the state is saved on every scroll.
		if (this.viewSnapshotTimer !== null) window.clearTimeout(this.viewSnapshotTimer);
		this.viewSnapshotTimer = window.setTimeout(() => {
			this.viewSnapshotTimer = null;
			sendMessage({
				command: 'setViewSnapshot',
				snapshot: {
					currentRepo: this.currentRepo,
					scrollTop: this.scrollTop,
					findWidget: this.findWidget.getState(),
					settingsWidget: this.settingsWidget.getState(),
					commitPathFilter: this.commitPathFilter,
					compareSourceHash: this.compareSourceHash
				}
			});
		}, 1000);
	}

	public saveRepoState() {
		sendMessage({ command: 'setRepoState', repo: this.currentRepo, state: this.gitRepos[this.currentRepo] });
	}

	public saveColumnWidths(columnWidths: GG.ColumnWidth[]) {
		this.gitRepos[this.currentRepo].columnWidths = [columnWidths[0], columnWidths[2], columnWidths[3], columnWidths[4]];
		this.saveRepoState();
	}

	public saveExpandedCommitLoading(index: number, commitHash: string, commitElem: HTMLElement, compareWithHash: string | null, compareWithElem: HTMLElement | null) {
		this.expandedCommit = {
			index: index,
			commitHash: commitHash,
			commitElem: commitElem,
			compareWithHash: compareWithHash,
			compareWithElem: compareWithElem,
			commitDetails: null,
			fileChanges: null,
			fileTree: null,
			avatar: null,
			codeReview: null,
			lastViewedFile: null,
			loading: true,
			entered: false,
			showMarkdown: true,
			lineCounts: {
				pending: null,
				requested: new Set<string>(),
				queue: [],
				queueIndex: 0,
				byPath: null,
				chunkInFlight: false,
				chunkFirstPath: null,
				scrollTimer: 0,
				chunkTimer: 0
			},
			fileListRows: null,
			fileListWindow: null,
			scrollTop: {
				summary: 0,
				fileView: 0
			},
			contextMenuOpen: {
				summary: false,
				fileView: -1
			}
		};
		this.saveState();
	}

	public saveRepoStateValue<K extends keyof GG.GitRepoState>(repo: string, key: K, value: GG.GitRepoState[K]) {
		if (repo === this.currentRepo) {
			this.gitRepos[this.currentRepo][key] = value;
			this.saveRepoState();
		}
	}


	/* Pinned Commits & Branches */

	private getPinnedCommits(): GG.PinnedCommit[] {
		const repo = this.gitRepos[this.currentRepo];
		return repo !== undefined && repo.pinnedCommits !== undefined ? repo.pinnedCommits : [];
	}

	public getPinnedBranches(): string[] {
		const repo = this.gitRepos[this.currentRepo];
		return repo !== undefined && repo.pinnedBranches !== undefined ? repo.pinnedBranches : [];
	}

	public isCommitPinned(hash: string) {
		return this.getPinnedCommits().some((pinned) => pinned.hash === hash);
	}

	public togglePinCommit(hash: string, commit: GG.GitCommit | null) {
		if (hash === UNCOMMITTED) return;
		const wasPinned = this.isCommitPinned(hash);
		const pinned = this.getPinnedCommits().filter((pinned) => pinned.hash !== hash);
		if (!wasPinned && commit !== null) {
			// The author and date are captured alongside the subject, so the chip's tooltip keeps
			// describing the commit even once it has scrolled out of the loaded page.
			pinned.push({
				hash: hash,
				summary: commit.message.split(/\r?\n/)[0],
				author: commit.author,
				email: commit.email,
				date: commit.date
			});
		}
		this.saveRepoStateValue(this.currentRepo, 'pinnedCommits', pinned);
		this.render();
	}

	public togglePinBranch(branch: string) {
		const wasPinned = this.getPinnedBranches().includes(branch);
		const pinned = this.getPinnedBranches().filter((pinnedBranch) => pinnedBranch !== branch);
		if (!wasPinned) pinned.push(branch);
		this.saveRepoStateValue(this.currentRepo, 'pinnedBranches', pinned);
		this.render();
	}

	/**
	 * The tooltip of a pinned commit chip: what clicking it does, followed by the commit's own
	 * details — subject, author and date. A commit that is in the loaded page is described from
	 * the page (always current); one that has scrolled out falls back to what was captured at pin
	 * time, so the chip never degrades to a bare hash.
	 */
	private pinnedCommitChipTitle(pinned: GG.PinnedCommit): string {
		const index = this.commitLookup[pinned.hash];
		const commit = typeof index === 'number' ? this.commits[index] : undefined;
		const summary = commit !== undefined ? commit.message.split(/\r?\n/)[0] : pinned.summary;
		const author = commit !== undefined ? commit.author : pinned.author;
		const email = commit !== undefined ? commit.email : pinned.email;
		const date = commit !== undefined ? commit.date : pinned.date;

		let title = formatStr(strings.pinnedCommitChipTitle, pinned.hash);
		if (typeof summary === 'string' && summary !== '') title += '\n' + summary;
		if (typeof author === 'string' && author !== '') {
			title += '\n' + author + (typeof email === 'string' && email !== '' ? ' <' + email + '>' : '');
		}
		if (typeof date === 'number') title += '\n' + formatLongDate(date);
		return title;
	}

	/**
	 * Render the Pinned row at the top of the graph, listing the pinned branches and commits of the
	 * current repository as chips (click to jump, click the ✕ to unpin).
	 */
	private renderPinnedControls() {
		const controls = this.pinnedControlsElem;
		if (controls === null) return;
		if (typeof this.currentRepo === 'undefined') {
			controls.style.display = 'none';
			return;
		}

		const pinnedBranches = this.getPinnedBranches();
		const pinnedCommits = this.getPinnedCommits();

		let html = '<span class="unselectable pinnedRowLabel">' + strings.pinnedLabel + '</span>';
		for (const branch of pinnedBranches) {
			const name = escapeHtml(branch);
			html += '<span class="pinnedChip" data-type="branch" data-value="' + name + '" title="' + formatStr(strings.pinnedBranchChipTitle, name) + '">\uD83D\uDCCC ' + name +
				'<span class="pinnedChipRemove" data-type="branch" data-value="' + name + '" title="' + formatStr(strings.pinnedUnpinBranch, name) + '">&times;</span></span>';
		}
		for (const pinned of pinnedCommits) {
			const hash = escapeHtml(pinned.hash);
			const summary = escapeHtml(pinned.summary.length > 30 ? pinned.summary.substring(0, 30) + '…' : pinned.summary);
			html += '<span class="pinnedChip" data-type="commit" data-value="' + hash + '" title="' + escapeHtml(this.pinnedCommitChipTitle(pinned)) + '">\uD83D\uDCCC <b>' + escapeHtml(abbrevCommit(pinned.hash)) + '</b>' + (summary !== '' ? ' ' + summary : '') +
				'<span class="pinnedChipRemove" data-type="commit" data-value="' + hash + '" title="' + formatStr(strings.pinnedUnpinCommit, hash) + '">&times;</span></span>';
		}
		controls.innerHTML = html;
		controls.style.display = pinnedBranches.length + pinnedCommits.length > 0 ? 'block' : 'none';
	}

	private onPinnedChipClick(target: HTMLElement) {
		const remove = <HTMLElement | null>target.closest('.pinnedChipRemove');
		if (remove !== null && remove.dataset.value !== undefined) {
			if (remove.dataset.type === 'commit') this.togglePinCommit(remove.dataset.value, null);
			else this.togglePinBranch(remove.dataset.value);
			return;
		}

		const chip = <HTMLElement | null>target.closest('.pinnedChip');
		if (chip === null || chip.dataset.value === undefined) return;
		if (chip.dataset.type === 'commit') {
			if (this.commitLookup[chip.dataset.value] === undefined) {
				if (!this.moreCommitsAvailable) {
					dialog.showError(strings.pinnedCommitTitle, strings.pinnedCommitNotInView, null, null);
					return;
				}
				// The pinned commit is beyond the currently loaded commits: ask the extension how
				// many commits precede it, so the view can jump straight to it in one load
				this.pendingScrollCommitHash = chip.dataset.value;
				this.countCommitsBeforePending = true;
				this.requestCountCommitsBefore(chip.dataset.value);
				return;
			}
			this.scrollToCommit(chip.dataset.value, true, true);
		} else {
			this.branchDropdown.selectOnlyOption(chip.dataset.value);
		}
	}


	/* Renderers */

	public render(forceFullRender: boolean = false) {
		this.renderPinnedControls();
		this.renderTable(forceFullRender);
		this.renderGraph();
		// The graph column's automatic width follows the lanes the graph just drew, so it can only
		// be measured once renderGraph() has run - makeTableResizable() applies it from inside
		// renderTable(), which is one step too early to see newly opened branch lanes.
		applyGraphColumnAutoLayout(this);
	}

	public renderGraph() {
		if (typeof this.currentRepo === 'undefined') {
			// Only render the graph if a repo is loaded (or a repo is currently being loaded)
			return;
		}

		const colHeadersElem = document.getElementById('tableColHeaders');
		const cdvHeight = this.gitRepos[this.currentRepo].cdvHeight;
		// (+1 for its bottom border; the mobile layout hides the header row, which then adds nothing)
		const headerHeight = colHeadersElem !== null && colHeadersElem.clientHeight > 0 ? colHeadersElem.clientHeight + 1 : 0;
		const expandedCommit = isCdvDocked(this) ? null : this.expandedCommit;
		const expandedCommitElem = expandedCommit !== null ? document.getElementById('cdv') : null;

		// Extra in-table row expansions (e.g. meta event rows) are no longer produced; the graph
		// API still accepts them for the inline Commit Details View
		const metaExpansions: { index: number, height: number }[] = [];
		const metaRowsHeight = 0;

		// Update the graphs grid dimensions
		this.config.graph.grid.expandY = expandedCommitElem !== null
			? expandedCommitElem.getBoundingClientRect().height
			: cdvHeight;
		// The row height is MEASURED from the rendered table (real rows can deviate from the
		// configured graph.rowHeight), but a layout reporting no height - a hidden view
		// (a backgrounded tab measures every clientHeight as 0) or a table not yet laid out -
		// must not overwrite the last good grid: the graph's total height is reconstructed from
		// these values, and reconstructing it from a zero measurement leaves floating point noise
		// around zero, which SVG rejects outright once it tips negative. Keep the current grid
		// (the configured one before the first measurable render) until a real layout is seen.
		const measuredRowHeight = this.commits.length > 0 && this.tableElem.children.length > 0
			? (this.tableElem.children[0].clientHeight - headerHeight - (expandedCommit !== null ? cdvHeight : 0) - metaRowsHeight) / this.commits.length
			: 0;
		if (measuredRowHeight > 0) {
			this.config.graph.grid.y = measuredRowHeight;
			this.config.graph.grid.offsetY = headerHeight + measuredRowHeight / 2;
		}

		this.graph.render(expandedCommit, metaExpansions, this.renderedRange);
	}

	/**
	 * Cache of formatted message texts (keyed by the raw text): commit subjects repeat heavily in
	 * large repositories (merges, reverts, chores), and the regex-heavy formatting is a major
	 * per-row render cost. Bounded, and simply cleared when the bound is exceeded.
	 */
	private readonly formattedTextCache = new Map<string, string>();
	private formattedTextCacheSignature = '';
	private static readonly FORMATTED_TEXT_CACHE_LIMIT = 5000;

	private formatText(textFormatter: TextFormatter, text: string): string {
		// The cache is only valid for the current formatting configuration (markdown setting and
		// the effective issue linking configuration - the repository's, or the global fallback):
		// bust it when either changes
		const issueLinkingConfig = this.gitRepos[this.currentRepo].issueLinkingConfig ?? globalState.issueLinkingConfig;
		const formatSignature = (this.config.markdown ? '1' : '0')
			+ '|' + (issueLinkingConfig === null ? '' : issueLinkingConfig.issue + '|' + issueLinkingConfig.url);
		if (formatSignature !== this.formattedTextCacheSignature) {
			this.formattedTextCache.clear();
			this.formattedTextCacheSignature = formatSignature;
		}
		const cached = this.formattedTextCache.get(text);
		if (cached !== undefined) return cached;
		const formatted = textFormatter.format(text);
		if (this.formattedTextCache.size >= GitGraphView.FORMATTED_TEXT_CACHE_LIMIT) {
			this.formattedTextCache.clear();
		}
		this.formattedTextCache.set(text, formatted);
		return formatted;
	}

	/**
	 * Context shared by the commit row rendering: computed once per render (full or incremental)
	 * and consumed once per rendered commit row.
	 */
	private createRowRenderingContext() {
		const currentHash = this.commits.length > 0 && this.commits[0].hash === UNCOMMITTED ? UNCOMMITTED : this.commitHead;
		return {
			colVisibility: this.getColumnVisibility(),
			currentHash: currentHash,
			vertexColours: this.graph.getVertexColours(),
			widthsAtVertices: this.config.referenceLabels.branchLabelsAlignedToGraph ? this.graph.getWidthsAtVertices() : [],
			mutedCommits: this.graph.getMutedCommits(currentHash),
			pinnedCommitHashes: new Set(this.getPinnedCommits().map((pinned) => pinned.hash)),
			// The Gerrit badges displayable under the fetch limit: computed once per render, so the
			// rows built and the rows reconciled during the same render check the same set
			gerritVisibleChanges: this.getGerritVisibleChanges(),
			textFormatter: new TextFormatter(this.commits, this.gitRepos[this.currentRepo].issueLinkingConfig, {
				emoji: true,
				issueLinking: true,
				markdown: this.config.markdown
			})
		};
	}

	private getCommitRowHtml(i: number, ctx: ReturnType<GitGraphView['createRowRenderingContext']>) {
		function getResizeColHtml(col: number) {
			return (col > 0 ? '<span class="resizeCol left" data-col="' + (col - 1) + '"></span>' : '') + (col < 4 ? '<span class="resizeCol right" data-col="' + col + '"></span>' : '');
		}

		const colVisibility = ctx.colVisibility, currentHash = ctx.currentHash, vertexColours = ctx.vertexColours, widthsAtVertices = ctx.widthsAtVertices, mutedCommits = ctx.mutedCommits, pinnedCommitHashes = ctx.pinnedCommitHashes, textFormatter = ctx.textFormatter;

		let commit = this.commits[i];
		let subject = commit.message.split(/\r?\n/)[0];
		let body = '';

		if (this.config.showBodyInline) {
			// The full body is fetched on demand (the commit list only carries subjects)
			const fullMessage = this.commitBodies[commit.hash];
			if (typeof fullMessage === 'string') {
				let splitMessage = fullMessage.split(/\r?\n/);
				if (splitMessage.length > 1) {
					subject = splitMessage[0];
					splitMessage.shift();
					body = splitMessage.join(' ').replace(/\s+/g, ' ').trim();
				}
			}
		}

		let message = '<span class="text">' + this.formatText(textFormatter, subject);
		if (body !== '' && this.config.showBodyInline) {
			message += ' <span class="commitbody">' + this.formatText(textFormatter, body) + '</span>';
		}
		message += '</span>';
		let date = formatShortDate(commit.date);
		let branchLabels = getBranchLabels(commit.heads, commit.remotes);
		let refBranches = '', refTags = '', j, k, refName, remoteName, refActive, refHtml, branchCheckedOutAtCommit: string | null = null;

		for (j = 0; j < branchLabels.heads.length; j++) {
			refName = escapeHtml(branchLabels.heads[j].name);
			refActive = branchLabels.heads[j].name === this.gitBranchHead;
			refHtml = '<span class="gitRef head' + (refActive ? ' active' : '') + '" data-name="' + refName + '">' + SVG_ICONS.branch + '<span class="gitRefName" data-fullref="' + refName + '">' + refName + '</span>';
			for (k = 0; k < branchLabels.heads[j].remotes.length; k++) {
				remoteName = escapeHtml(branchLabels.heads[j].remotes[k]);
				refHtml += '<span class="gitRefHeadRemote" data-remote="' + remoteName + '" data-fullref="' + escapeHtml(branchLabels.heads[j].remotes[k] + '/' + branchLabels.heads[j].name) + '">' + remoteName + '</span>';
			}
			refHtml += '</span>';
			refBranches = refActive ? refHtml + refBranches : refBranches + refHtml;
			if (refActive) branchCheckedOutAtCommit = this.gitBranchHead;
		}
		for (j = 0; j < branchLabels.remotes.length; j++) {
			refName = escapeHtml(branchLabels.remotes[j].name);
			refBranches += '<span class="gitRef remote" data-name="' + refName + '" data-remote="' + (branchLabels.remotes[j].remote !== null ? escapeHtml(branchLabels.remotes[j].remote!) : '') + '">' + SVG_ICONS.branch + '<span class="gitRefName" data-fullref="' + refName + '">' + refName + '</span></span>';
		}

		let tagMap: { [name: string]: { name: string, remotes: string[], annotated: boolean, local: boolean } } = Object.create(null);
		for (j = 0; j < commit.tags.length; j++) {
			let parts = commit.tags[j].name.split('/');
			const hasRemote = parts.length > 1 && this.gitRemotes.includes(parts[0]);
			let tName = hasRemote ? parts.slice(1).join('/') : commit.tags[j].name;
			let tRemote = hasRemote ? parts[0] : null;
			if (!Object.prototype.hasOwnProperty.call(tagMap, tName)) { tagMap[tName] = { name: tName, remotes: [], annotated: commit.tags[j].annotated, local: false }; }
			if (tRemote) { tagMap[tName].remotes.push(tRemote); } else { tagMap[tName].local = true; }
		}
		for (let tName in tagMap) {
			let tag = tagMap[tName];
			refName = escapeHtml(tag.name);
			let refHtml = '<span class="gitRef tag" data-name="' + refName + '" data-tagtype="' + (tag.annotated ? 'annotated' : 'lightweight') + '">' + SVG_ICONS.tag + '<span class="gitRefName" data-fullref="' + refName + '">' + refName + '</span>';
			for (k = 0; k < tag.remotes.length; k++) {
				remoteName = escapeHtml(tag.remotes[k]);
				refHtml += '<span class="gitRefHeadRemote" data-remote="' + remoteName + '" data-fullref="' + escapeHtml(tag.remotes[k] + '/tags/' + tag.name) + '">' + remoteName + '</span>';
			}
			refHtml += '</span>';
			refTags += refHtml;
		}

		let refGerrit = '';
		const gerritState = this.gerritStates[commit.hash];
		if (typeof gerritState !== 'undefined' && ctx.gerritVisibleChanges.has(gerritState.change)) {
			refGerrit = getGerritBadgeHtml(this, gerritState);
		}

		const pullRequest = this.pullRequestsByHead[commit.hash];
		const refPullRequest = typeof pullRequest !== 'undefined' ? getPullRequestBadgeHtml(pullRequest) : '';

		if (commit.stash !== null) {
			refName = escapeHtml(commit.stash.selector);
			refBranches = '<span class="gitRef stash" data-name="' + refName + '">' + SVG_ICONS.stash + '<span class="gitRefName" data-fullref="' + refName + '">' + escapeHtml(commit.stash.selector.substring(5)) + '</span></span>' + refBranches;
		}

		const commitDot = commit.hash === this.commitHead
			? '<span ' + helpTooltipAttrs(branchCheckedOutAtCommit !== null
				? formatStr(strings.checkedOutBranchAtCommit, branchCheckedOutAtCommit)
				: strings.commitCurrentlyCheckedOut, 'commitHeadDot') + '></span>'
			: '';
		const pinnedBadge = pinnedCommitHashes.has(commit.hash)
			? '<span ' + helpTooltipAttrs(strings.pinnedBadgeTitle, 'pinnedBadge') + '>\uD83D\uDCCC</span>'
			: '';
		// The "Open Changes" action shown at the end of the description: it opens the commit's
		// changes (diffed against its first parent) in a Commit Comparison View tab. Root commits
		// have nothing to diff against, so they don't get the button. The tooltip carries the
		// commit's subject, capped at 32 characters, so the target of the action is identifiable.
		const openChangesSubject = subject.length > 32 ? subject.substring(0, 32) + '\u2026' : subject;
		const openChangesBtn = commit.parents.length > 0
			? '<span class="openChangesBtn" title="' + escapeHtml(formatStr(strings.openChangesTitleWithSubject, openChangesSubject)) + '">' + SVG_ICONS.openChanges + '</span>'
			: '';
		const rowOpenHtml = '<tr class="commit' + (commit.hash === currentHash ? ' current' : '') + (mutedCommits[i] ? ' mute' : '') + '"' + (commit.hash !== UNCOMMITTED ? '' : ' id="uncommittedChanges"') + ' data-id="' + i + '" data-hash="' + escapeHtml(commit.hash) + '" data-color="' + vertexColours[i] + '">';
		if (this.renderedNarrowWindow) {
			// The mobile layout drops the Date, Author and Commit columns. Its two-line row reads
			// like a mail list: the subject with a compact date on the right, then the refs, the
			// author and the abbreviated hash. Refs moved off the first line keep the subject
			// readable on a phone; the full date stays in the date's tooltip.
			const refs = refBranches + refTags + refGerrit + refPullRequest;
			return rowOpenHtml + '<td>' + getResizeColHtml(0) + '</td><td>' + getResizeColHtml(1) +
				'<span class="description">' + commitDot + pinnedBadge + message + '<span class="mobileMetaDate" title="' + date.title + '">' + formatCompactDate(commit.date) + '</span></span>' +
				'<span class="mobileMeta">' + (refs !== '' ? '<span class="mobileRefs">' + refs + '</span>' : '') +
				(commit.hash !== UNCOMMITTED ? '<span class="mobileMetaAuthor">' + escapeHtml(commit.author) + '</span><span class="mobileMetaHash">' + escapeHtml(abbrevCommit(commit.hash)) + '</span>' : '') +
				'</span></td></tr>';
		}
		let html = rowOpenHtml +
			(this.config.referenceLabels.branchLabelsAlignedToGraph ? '<td>' + getResizeColHtml(0) + (refBranches !== '' ? '<span style="margin-left:' + (widthsAtVertices[i] - 4) + 'px"' + refBranches.substring(5) : '') + '</td><td>' + getResizeColHtml(1) + '<span class="description">' + commitDot + pinnedBadge : '<td>' + getResizeColHtml(0) + '</td><td>' + getResizeColHtml(1) + '<span class="description">' + commitDot + pinnedBadge + refBranches) + (this.config.referenceLabels.tagLabelsOnRight ? refGerrit + refPullRequest + message + openChangesBtn + (refTags !== '' ? '<span class="tagsWrapper">' + refTags + '</span>' : '') : refTags + refGerrit + refPullRequest + message + openChangesBtn) + '</span></td>' +
			(colVisibility.date ? '<td class="dateCol text" title="' + date.title + '">' + getResizeColHtml(2) + date.formatted + '</td>' : '') +
			(colVisibility.author ? '<td class="authorCol text" title="' + escapeHtml(commit.author + ' <' + commit.email + '>') + '">' + getResizeColHtml(3) + (this.config.fetchAvatars ? '<span class="avatar" data-email="' + escapeHtml(commit.email) + '">' + (typeof this.avatars[commit.email] === 'string' && isSafeAvatarSrc(this.avatars[commit.email]) ? '<img class="avatarImg" decoding="sync" src="' + escapeHtml(this.avatars[commit.email]) + '">' : '') + '</span>' : '') + escapeHtml(commit.author) + '</td>' : '') +
			(colVisibility.commit ? '<td class="text" title="' + escapeHtml(commit.hash) + '">' + getResizeColHtml(4) + escapeHtml(abbrevCommit(commit.hash)) + '</td>' : '') +
			'</tr>';

		return html;
	}

	/**
	 * Should the commit table be rendered windowed (only the rows in and near the viewport, with
	 * spacer rows preserving the scroll height)? Requires uniform row heights, so any state with
	 * variable-height rows (open Commit Details View) or that needs
	 * every row in the DOM (an active find query) falls back to a full render.
	 */
	private getEffectiveClientHeight() {
		if (this.viewElem.clientHeight > 0) {
			this.lastMeasuredClientHeight = this.viewElem.clientHeight;
			return this.viewElem.clientHeight;
		}
		return this.lastMeasuredClientHeight;
	}

	private canVirtualize() {
		if (this.commits.length <= 100) return false; // small lists: not worth the window churn
		if (!(this.getRowHeight() > 0)) return false; // no uniform row height available
		// An open Commit Details View normally breaks the uniform-row arithmetic: inline it is a
		// variable-height <tr> inside the table, shifting every row below it. Docked (or mobile),
		// it is a fixed-position overlay OUTSIDE the table — the rows stay uniform, and keeping
		// the window active is what stops every refresh with the view open from full-rendering
		// the whole (potentially thousands of rows) loaded history.
		if (this.expandedCommit !== null && !isCdvDocked(this)) return false;
		if (this.findWidget.isSearching()) return false;
		if (this.getEffectiveClientHeight() <= 0) return false; // never measured yet: keep a full render
		return true;
	}

	/**
	 * Compute the range of commit rows to render (viewport plus a buffer). The base is exact -
	 * `getRowTop(0)` is where row 0's top actually sits, sticky column headers included - and the
	 * buffer is extended in the direction of travel by the scroll velocity lead, so a fast wheel
	 * fling or scrollbar drag keeps the newly exposed region covered with rendered rows instead of
	 * showing the spacers until the main thread catches up.
	 */
	private computeVisibleRange() {
		const rowHeight = this.getRowHeight();
		const clientHeight = this.getEffectiveClientHeight();
		let start = Math.max(0, Math.floor((this.viewElem.scrollTop - this.getRowTop(0)) / rowHeight) - GitGraphView.VIRTUAL_ROW_BUFFER);
		const count = Math.ceil(clientHeight / rowHeight) + 1 + 2 * GitGraphView.VIRTUAL_ROW_BUFFER;
		let end = Math.min(this.commits.length, start + count);
		const lead = this.getScrollLeadRows();
		if (lead > 0) {
			if (this.scrollMotion.velocity >= 0) end = Math.min(this.commits.length, end + lead);
			else start = Math.max(0, start - lead); // scrolling upwards: extend above (end keeps covering the viewport)
		}
		return { start: start, end: end };
	}

	/**
	 * Record a scroll position from the scroll listener to keep the velocity estimate current.
	 * Events closer than 8 ms apart are folded into the next one (browsers can fire several scroll
	 * events per frame); after a pause of 200 ms the estimate restarts from the instantaneous
	 * value, so a fresh gesture never inherits the previous one's direction.
	 */
	public recordScrollMotion(scrollTop: number) {
		const now = performance.now();
		const motion = this.scrollMotion;
		const dt = now - motion.lastTime;
		if (dt < 8) return;
		const instantaneous = (scrollTop - motion.lastTop) / dt;
		motion.velocity = dt > 200 ? instantaneous : motion.velocity * 0.6 + instantaneous * 0.4;
		motion.lastTop = scrollTop;
		motion.lastTime = now;
	}

	/**
	 * How many rows the rendered window should extend beyond the fixed buffer in the direction of
	 * travel: proportional to the (decaying) scroll speed, saturating at VIRTUAL_ROW_MAX_LEAD and
	 * reaching zero VIRTUAL_LEAD_DECAY_MS after the last scroll event - an idle view keeps the
	 * tight window, so ordinary re-renders stay cheap.
	 */
	private getScrollLeadRows() {
		const idleMs = performance.now() - this.scrollMotion.lastTime;
		if (idleMs > GitGraphView.VIRTUAL_LEAD_DECAY_MS) return 0;
		const speed = Math.abs(this.scrollMotion.velocity) * Math.max(0, 1 - idleMs / GitGraphView.VIRTUAL_LEAD_DECAY_MS);
		return Math.min(GitGraphView.VIRTUAL_ROW_MAX_LEAD, Math.ceil(speed / GitGraphView.VIRTUAL_LEAD_FULL_SPEED * GitGraphView.VIRTUAL_ROW_MAX_LEAD));
	}

	/**
	 * Has a scroll jump already carried the viewport outside the rows the windowed render
	 * currently holds? Re-rendering then cannot wait for the next animation frame: the browser
	 * paints the newly exposed region from the DOM as it is, and the spacers standing in for the
	 * unrendered rows are empty - the "blank content while scrolling" of a fast fling or a
	 * scrollbar drag. The caller re-renders synchronously, inside the scroll event itself.
	 */
	public viewportOutsideRenderedWindow() {
		if (this.renderedRange === null || !this.canVirtualize()) return false;
		const base = this.getRowTop(0), rowHeight = this.getRowHeight();
		const firstVisible = Math.floor((this.viewElem.scrollTop - base) / rowHeight);
		const lastVisible = Math.ceil((this.viewElem.scrollTop + this.viewElem.clientHeight - base) / rowHeight);
		return firstVisible < this.renderedRange.start || lastVisible > this.renderedRange.end;
	}


	/**
	 * The scroll position at which commit row `index` sits exactly at the top of the viewport,
	 * while windowed rendering is active: rows then have a uniform height, so the position is pure
	 * arithmetic and holds whether or not that row is currently in the DOM. Unlike
	 * `computeVisibleRange` - which only has to pick a window and is deliberately generous - this
	 * is exact, and includes the sticky table column headers `getHeaderHeight()` leaves out.
	 */
	private getRowTop(index: number) {
		const colHeadersElem = document.getElementById('tableColHeaders');
		return this.getHeaderHeight()
			+ (colHeadersElem !== null ? colHeadersElem.offsetHeight : this.getRowHeight())
			+ index * this.getRowHeight();
	}

	/**
	 * The commit the user is currently looking at: the topmost commit row intersecting the
	 * viewport, plus how far it is scrolled past the top edge.
	 *
	 * This - not `scrollTop` - is the thing that must survive an update. `scrollTop` is a pixel
	 * offset into a document whose shape changes underneath it: insert or remove k rows above the
	 * viewport and the same `scrollTop` points k rows away from what the user was reading, which
	 * is exactly what "the view jumps" means. An anchor is immune to that by construction, because
	 * it names a commit rather than a distance.
	 */
	private captureViewportAnchor(): { hash: string, offset: number, atTop: boolean } | null {
		if (this.viewElem.clientHeight <= 0 || this.commits.length === 0) return null;
		const atTop = this.viewElem.scrollTop <= 0;

		if (this.canVirtualize()) {
			// Windowed rendering: row heights are uniform (that is its precondition), so which
			// commit sits at the top of the viewport is exact arithmetic - the inverse of
			// getRowTop(). Preferred over measuring the DOM because it also holds for a row that
			// windowing left out of the DOM entirely.
			const index = Math.min(this.commits.length - 1, Math.max(0, Math.floor((this.viewElem.scrollTop - this.getRowTop(0)) / this.getRowHeight())));
			return { hash: this.commits[index].hash, offset: this.viewElem.scrollTop - this.getRowTop(index), atTop: atTop };
		}

		// Full render: rows may have any height (an open Commit Details View), so the topmost
		// visible row has to be found by measuring
		const viewTop = this.viewElem.getBoundingClientRect().top;
		for (const elem of <HTMLElement[]><any>this.tableElem.querySelectorAll('tr.commit')) {
			const rect = elem.getBoundingClientRect();
			if (rect.bottom > viewTop + 1) { // the first row intersecting the viewport
				const index = parseInt(elem.dataset.id!);
				if (isNaN(index) || index < 0 || index >= this.commits.length) return null;
				return { hash: this.commits[index].hash, offset: viewTop - rect.top, atTop: atTop };
			}
		}
		return null;
	}

	/**
	 * Capture the current viewport anchor as the pending one, for an update that is about to clear
	 * the rendered table while the commit query stays the same (the refresh button, the "Show
	 * Remote Branches" toggle, a load error awaiting retry). The collapse clamps the browser's
	 * scrollTop to 0, so the anchor the eventual re-render would capture live is "at the very
	 * top" - this pre-collapse capture is what lets loadCommits put the user back where they were
	 * reading once the same commits render again. A null capture (nothing measurable) keeps the
	 * anchor already pending: a hard refresh that fails to load reaches displayLoadDataError with
	 * the table already cleared, and must not overwrite the refresh's own capture with nothing.
	 */
	public capturePendingViewportAnchor() {
		const anchor = this.captureViewportAnchor();
		if (anchor !== null) this.pendingViewportAnchor = anchor;
	}

	/**
	 * Put the anchored commit back at the exact on-screen position it had, whatever the update did
	 * to the list: rows inserted or removed above it, history rewritten, the "Uncommitted Changes"
	 * row appearing or vanishing, even the header growing by a Pinned row. Rows below the viewport
	 * cannot affect it by construction.
	 *
	 * Nothing here is a delta, so nothing can accumulate: the position is restored absolutely,
	 * measured from the DOM where the row is rendered (correct with variable row heights, e.g. an
	 * open Commit Details View) and computed arithmetically where windowed rendering left it out
	 * of the DOM. Must run once the DOM already represents the new list.
	 */
	private applyViewportAnchor(anchor: { hash: string, offset: number, atTop: boolean } | null) {
		if (anchor === null) return;

		if (anchor.atTop) {
			// At the very top of the history the user is following the newest commits, so rows
			// arriving above must be SEEN: the list stays pinned to the top and the content below
			// slides down, rather than the view scrolling to keep the old first row still. Pinning
			// to the edge IS the anchor here - the same rule the browser's own scroll anchoring
			// applies, and the only place where the visible rows are expected to move.
			this.viewElem.scrollTop = 0;
			return;
		}

		const index = this.commitLookup[anchor.hash];
		if (typeof index !== 'number') return; // the anchored commit is gone (e.g. it was rewritten)

		let target: number;
		if (this.canVirtualize()) {
			// Windowed: exact arithmetic, needing neither layout nor the row to be in the DOM -
			// which is what lets this run BEFORE the rows are rendered, so the window is computed
			// at the final scroll position and the rows in it are reconciled exactly once.
			target = this.getRowTop(index) + anchor.offset;
		} else {
			// Full render: measured, so it is correct with variable row heights too (the Commit
			// Details View inserts a <tr> of its own height above the rows below it). Only valid
			// once the DOM already shows the new list.
			const elem = findCommitElemWithId(index);
			if (elem === null) return;
			target = this.viewElem.scrollTop + (elem.getBoundingClientRect().top - this.viewElem.getBoundingClientRect().top) + anchor.offset;
		}

		this.viewElem.scrollTop = Math.max(0, Math.round(target));
	}

	/**
	 * Build a single `<tr>` from its HTML. Rows have to be parsed in table context or the browser
	 * drops them, which `<template>` does correctly.
	 */
	private createRowElem(html: string) {
		const tpl = document.createElement('template');
		tpl.innerHTML = '<table><tbody>' + html + '</tbody></table>';
		return <HTMLElement>tpl.content.querySelector('tr')!;
	}

	/**
	 * Make the rendered commit rows match `commits[from..to)` exactly, reusing the existing DOM
	 * node of every row that has not changed.
	 *
	 * This is what makes the virtual table's contract true: rows are matched by COMMIT HASH, not
	 * by index, and re-rendered only when their own HTML actually differs. A commit inserted or
	 * removed outside the window therefore touches nothing inside it - the rows keep their very
	 * DOM nodes, and with them the column widths the browser already laid out, the find-widget
	 * highlights and the open Commit Details View. Only the `data-id` index label is restamped.
	 *
	 * Doing it here, once, is what replaces the hand-written "can I take a fast path?" predicates
	 * this used to need (append / prepend / patch-metadata), each of which had to re-derive that
	 * same conclusion for one particular shape of change - and got it wrong at the edges.
	 */
	private syncCommitRows(ctx: ReturnType<GitGraphView['createRowRenderingContext']>, from: number, to: number) {
		// Rows live inside the <tbody> (implicit or explicit), not directly under the <table>
		const tableBody = <HTMLElement | null>(this.tableElem.querySelector('table > tbody') || this.tableElem.querySelector('table'));
		if (tableBody === null) return;

		const existing = new Map<string, HTMLElement>();
		for (const row of <HTMLElement[]><any>tableBody.querySelectorAll('tr.commit')) {
			const hash = row.dataset.hash;
			if (typeof hash === 'string' && !existing.has(hash)) existing.set(hash, row);
		}

		// Walk the desired rows in order, keeping a cursor on the node each one should sit before
		const headerRow = tableBody.querySelector('#tableColHeaders');
		const topSpacer = tableBody.querySelector('#tableColHeaders + tr.virtSpacer');
		let cursor: Node | null = (topSpacer !== null ? topSpacer : headerRow) as Node | null;
		cursor = cursor !== null ? cursor.nextSibling : tableBody.firstChild;

		const kept = new Set<HTMLElement>();
		for (let i = from; i < to; i++) {
			const html = this.getCommitRowHtml(i, ctx);
			// Three things change without the ROW changing - its index label, its graph lane colour
			// and whether it is the checked-out commit - and all three can be applied to an existing
			// node in place. Keeping them out of the comparison is what lets a row survive a commit
			// arriving above it, or HEAD moving elsewhere, as the very same DOM node.
			const signature = html
				.replace(/ data-id="\d+"/, '')
				.replace(/ data-color="\d+"/, '')
				.replace(/^<tr class="commit current/, '<tr class="commit');
			const hash = this.commits[i].hash;
			let row = existing.get(hash);

			if (row === undefined || this.rowSignatures.get(row) !== signature) {
				// The row's own content changed (or it was not rendered at all): build it, put it in
				// place, and only then drop the stale node - which may be the very node `cursor`
				// points at, so it must not be detached while the cursor still needs it.
				const fresh = this.createRowElem(html);
				this.rowSignatures.set(fresh, signature);
				tableBody.insertBefore(fresh, cursor);
				if (row !== undefined && row.parentNode !== null) row.remove();
				row = fresh;
			} else {
				// Unchanged: keep the node, restamping only what is allowed to differ. Moving it is
				// what absorbs rows inserted or removed above without rebuilding anything.
				if (row.dataset.id !== String(i)) row.dataset.id = String(i);
				if (row.dataset.color !== String(ctx.vertexColours[i])) row.dataset.color = String(ctx.vertexColours[i]);
				row.classList.toggle('current', hash === ctx.currentHash);
				if (row !== cursor) tableBody.insertBefore(row, cursor);
			}

			// The next row goes immediately after this one, whatever just happened to the nodes
			cursor = row.nextSibling;
			kept.add(row);
			existing.delete(hash);
		}

		// Whatever is left is no longer in the window (scrolled out, or the commit is gone)
		for (const row of <HTMLElement[]><any>tableBody.querySelectorAll('tr.commit')) {
			if (!kept.has(row)) row.remove();
		}
	}

	/**
	 * Keep the spacer row that stands in for the `rows` unrendered commit rows above (`top`) or
	 * below the window, so the scroll height - and with it the scroll bar and the "Load More
	 * Commits" bottom detection - stays proportional to the whole commit list. The element is
	 * created once and afterwards only resized, so the rows around it are never disturbed.
	 */
	private syncSpacerRow(tableBody: HTMLElement, top: boolean, rows: number) {
		let spacer = <HTMLElement | null>tableBody.querySelector(top ? '#virtSpacerTop' : '#virtSpacerBottom');
		if (this.renderedRange === null) {
			// Full render: every row is in the DOM, nothing to stand in for
			if (spacer !== null) spacer.remove();
			return;
		}
		if (spacer === null) {
			spacer = this.createRowElem('<tr id="' + (top ? 'virtSpacerTop' : 'virtSpacerBottom') + '" class="virtSpacer" aria-hidden="true"><td style="height:0;padding:0"></td></tr>');
			if (top) {
				tableBody.querySelector('#tableColHeaders')!.insertAdjacentElement('afterend', spacer);
			}
		}
		if (!top) tableBody.appendChild(spacer); // always the last row, whatever was appended before it
		const td = <HTMLElement | null>spacer.querySelector('td');
		if (td !== null) {
			const height = Math.max(0, rows) * this.getRowHeight() + 'px';
			if (td.style.height !== height) td.style.height = height;
			const colspan = String(this.getNumColumns());
			if (td.getAttribute('colspan') !== colspan) td.setAttribute('colspan', colspan);
		}
	}

	/**
	 * Re-render the visible window after the view was scrolled (no-op unless windowed rendering is
	 * active and the window actually moved).
	 */
	public updateVirtualWindow() {
		if (this.renderedRange === null) {
			// No windowed render is active — but it may have become ALLOWED again since (e.g.
			// the find query that forced the full render was just cleared): re-render, which
			// re-arms windowed rendering when canVirtualize() now holds. Without this, the
			// whole commit list stays in the DOM until the next data change re-renders it.
			if (this.canVirtualize()) this.render();
			return;
		}
		if (!this.canVirtualize()) {
			// Windowed rendering is no longer allowed (e.g. a find query became active): fall back
			// to a full render, otherwise scrolling would keep swapping the windowed rows in and out
			this.render();
			return;
		}
		const range = this.computeVisibleRange();
		if (range.start === this.renderedRange.start && range.end === this.renderedRange.end) return;
		this.renderTable();
		this.renderGraph();
		if (this.getScrollLeadRows() > 0) this.scheduleLeadRetighten();
	}

	/** The pending one-shot timer that shrinks the window back once the scroll motion rests. */
	private leadRetightenTimer: number | null = null;

	/**
	 * A lead-extended window must not stay extended forever: once the scrolling rests and the
	 * velocity lead has decayed, re-render the tight window so ordinary updates stay cheap. Each
	 * lead render re-arms this, so the shrink only ever runs after the motion truly ended.
	 */
	private scheduleLeadRetighten() {
		if (this.leadRetightenTimer !== null) window.clearTimeout(this.leadRetightenTimer);
		this.leadRetightenTimer = window.setTimeout(() => {
			this.leadRetightenTimer = null;
			if (this.renderedRange !== null && this.getScrollLeadRows() === 0) this.updateVirtualWindow();
		}, GitGraphView.VIRTUAL_LEAD_DECAY_MS + 60);
	}

	/**
	 * Switch from windowed rendering to a full render if it is currently active. Used by the Find
	 * Widget before scanning for matches: matching only sees rows that are in the DOM, so every
	 * commit row must be rendered (see `canVirtualize`).
	 */
	public exitWindowedRender(force: boolean = false) {
		if (this.renderedRange === null) return;
		this.render(force);
	}

	private renderTable(forceFullRender: boolean = false) {
		// The expanded Commit Details View is a <tr> living inside this table (non-docked layout).
		// Detach it while the rows are reconciled and put it back afterwards: it must not be
		// treated as one of the commit rows, and re-creating it would discard its scroll position,
		// its file-tree open/closed state and every event listener - which is what makes an
		// unrelated background refresh look like the commit "closing and reopening".
		const cdvElem = this.expandedCommit !== null && !isCdvDocked(this) ? document.getElementById('cdv') : null;
		if (cdvElem !== null && cdvElem.parentNode !== null) cdvElem.parentNode.removeChild(cdvElem);

		// The narrow window (mobile) layout is re-evaluated on every render, before any row is
		// built; the resize observer compares against this record to re-render exactly when a
		// resize crosses the breakpoint
		this.applyNarrowWindowLayout(this.isNarrowWindow());

		const ctx = this.createRowRenderingContext();
		const colVisibility = ctx.colVisibility;

		const headerHtml = '<tr id="tableColHeaders"><th id="tableHeaderGraphCol" class="tableColHeader" data-col="0">' + strings.columnGraph + '</th><th class="tableColHeader" data-col="1">' + strings.columnDescription + '</th>' +
			(colVisibility.date ? '<th class="tableColHeader dateCol" data-col="2">' + strings.columnDate + '</th>' : '') +
			(colVisibility.author ? '<th class="tableColHeader authorCol" data-col="3">' + strings.columnAuthor + '</th>' : '') +
			(colVisibility.commit ? '<th class="tableColHeader commitCol" data-col="4">' + strings.columnCommit + '</th>' : '') +
			'</tr>';

		// A full re-render can shrink the commit list (e.g. applying a path filter). A stale scroll
		// position beyond the shrunken list is clamped BEFORE the rendered window is computed,
		// otherwise it selects an empty window (start beyond the list) and no rows or graph vertices
		// are rendered at all. The clamp only acts in that case: the #footer ("Load More Commits")
		// also contributes to the scrollable height, so clamping to the table's height alone would
		// nudge the view up on every re-render while the user is scrolled to the very bottom.
		const virtualize = !forceFullRender && this.canVirtualize();
		if (virtualize && this.computeVisibleRange().start >= this.commits.length) {
			const maxScroll = Math.max(0, this.getHeaderHeight() + this.commits.length * this.getRowHeight() - this.getEffectiveClientHeight());
			if (this.viewElem.scrollTop > maxScroll) this.viewElem.scrollTop = maxScroll;
		}
		this.renderedRange = virtualize ? this.computeVisibleRange() : null;
		const from = this.renderedRange !== null ? this.renderedRange.start : 0;
		const to = this.renderedRange !== null ? this.renderedRange.end : this.commits.length;

		// The table skeleton (<tbody>, the column header row, and the two spacers standing in for
		// the rows outside the window) is created once and then kept - never rebuilt - so that
		// reconciling the rows below can reuse the DOM nodes that did not change.
		let tableBody = <HTMLElement | null>this.tableElem.querySelector('table > tbody');
		if (tableBody === null) {
			this.tableElem.innerHTML = '<table><tbody></tbody></table>';
			tableBody = <HTMLElement>this.tableElem.querySelector('table > tbody')!;
		}
		// Rebuild the header row only when the set of visible columns actually changes - never by
		// comparing its HTML, which the column-resizing code decorates with inline widths, so it
		// would never match what is generated here and the header (and the widths on it) would be
		// thrown away on every single refresh.
		const headerKey = String(colVisibility.date) + String(colVisibility.author) + String(colVisibility.commit);
		const headerElem = tableBody.querySelector('#tableColHeaders');
		if (headerElem === null) {
			tableBody.insertAdjacentHTML('afterbegin', headerHtml);
			this.renderedHeaderKey = headerKey;
		} else if (this.renderedHeaderKey !== headerKey) {
			headerElem.outerHTML = headerHtml;
			this.renderedHeaderKey = headerKey;
		}
		this.syncSpacerRow(tableBody, true, this.renderedRange !== null ? from : 0);
		this.syncCommitRows(ctx, from, to);
		this.syncSpacerRow(tableBody, false, this.renderedRange !== null ? this.commits.length - to : 0);

		if (cdvElem !== null) {
			// Re-attach it now, before the expandedCommit handling below runs: showCommitDetails()
			// / renderCommitDetailsView() find it via document.getElementById('cdv') and reuse it in
			// place (only repositioning it if its row moved) instead of creating a new one.
			const commitElem = findCommitElemWithId(this.getCommitId(this.expandedCommit!.commitHash));
			if (commitElem !== null) insertAfter(cdvElem, commitElem);
		}
		const footerSwapped = this.setFooter(this.moreCommitsAvailable ? '<div id="loadMoreCommitsBtn" class="roundedBtn">' + strings.loadMoreCommits + '</div>' : '');
		makeTableResizable(this);
		this.findWidget.refresh();
		this.renderedGitBranchHead = this.gitBranchHead;

		if (this.moreCommitsAvailable && footerSwapped) {
			// Only a freshly swapped footer needs the listener: an untouched button keeps the one
			// attached when it was created
			document.getElementById('loadMoreCommitsBtn')!.addEventListener('click', () => {
				this.loadMoreCommits();
			});
		}

		if (this.expandedCommit !== null) {
			const expandedCommit = this.expandedCommit;
			const commitId = this.getCommitId(expandedCommit.commitHash);
			const compareWithId = expandedCommit.compareWithHash !== null ? this.getCommitId(expandedCommit.compareWithHash) : null;
			const commitElem = findCommitElemWithId(commitId);
			const compareWithElem = compareWithId !== null ? findCommitElemWithId(compareWithId) : null;
			const isDocked = isCdvDocked(this);
			const missingFromData = commitId === null || (expandedCommit.compareWithHash !== null && compareWithId === null);
			const missingInlineElem = !isDocked && (commitElem === null || (expandedCommit.compareWithHash !== null && compareWithElem === null));

			if (missingFromData || missingInlineElem) {
				closeCommitDetails(this, false);
				this.saveState();
			} else {
				expandedCommit.index = commitId!;
				expandedCommit.commitElem = commitElem;
				expandedCommit.compareWithElem = compareWithElem;
				this.saveState();
				if (isDocked && (commitElem === null || (expandedCommit.compareWithHash !== null && compareWithElem === null))) {
					// Docked view survives virtual scrolling: keep its DOM intact while the anchor row is outside the window.
				} else if (expandedCommit.compareWithHash === null) {
					// Commit Details View is open
					if (!expandedCommit.loading && expandedCommit.commitDetails !== null && expandedCommit.fileTree !== null) {
						showCommitDetails(this, expandedCommit.commitDetails, expandedCommit.fileTree, expandedCommit.avatar, expandedCommit.codeReview, expandedCommit.lastViewedFile, true);
						if (expandedCommit.commitHash === UNCOMMITTED) {
							this.requestCommitDetails(expandedCommit.commitHash, true);
						}
					} else if (commitElem !== null) {
						loadCommitDetails(this, commitElem);
					}
				} else {
					// Commit Comparison is open
					if (!expandedCommit.loading && expandedCommit.fileChanges !== null && expandedCommit.fileTree !== null) {
						showCommitComparison(this, expandedCommit.commitHash, expandedCommit.compareWithHash, expandedCommit.fileChanges, expandedCommit.fileTree, expandedCommit.codeReview, expandedCommit.lastViewedFile, true);
						if (expandedCommit.commitHash === UNCOMMITTED || expandedCommit.compareWithHash === UNCOMMITTED) {
							this.requestCommitComparison(expandedCommit.commitHash, expandedCommit.compareWithHash, true);
						}
					} else if (commitElem !== null && compareWithElem !== null) {
						loadCommitComparison(this, commitElem, compareWithElem);
					}
				}
			}
		}

		this.requestCommitBodiesForRows(from, to);
	}

	/**
	 * Send a commitBodies request, remembering which hashes it asked for so its response resolves
	 * only the waiters of those hashes (the channel is single-ordered, so responses arrive in
	 * request order and the echoed request id always identifies the request they answer).
	 */
	private requestCommitBodies(commitHashes: string[]) {
		const requestId = this.nextCommitBodiesRequestId++;
		this.commitBodiesRequests[requestId] = commitHashes;
		sendMessage({ command: 'commitBodies', repo: this.currentRepo, commitHashes: commitHashes, requestId: requestId });
	}

	/**
	 * Request the full message bodies of the commits in the given (rendered) row range, on demand:
	 * the commit list only carries subjects, and bodies are only displayed when "Show Commit Body
	 * Inline" is enabled (no-op otherwise).
	 */
	private requestCommitBodiesForRows(from: number, to: number) {
		if (!this.config.showBodyInline) return;
		const missing: string[] = [];
		for (let i = from; i < to && missing.length < GitGraphView.COMMIT_BODIES_BATCH_LIMIT; i++) {
			const commit = this.commits[i];
			if (commit.hash === UNCOMMITTED || commit.stash !== null) continue;
			if (typeof this.commitBodies[commit.hash] !== 'string' && !this.commitBodiesRequested.has(commit.hash)) {
				this.commitBodiesRequested.add(commit.hash);
				missing.push(commit.hash);
			}
		}
		if (missing.length > 0) this.requestCommitBodies(missing);
	}

	/**
	 * Get the full message body of one commit, fetching it on demand (the commit list only carries
	 * subjects). The callback is invoked with the body once it is available - immediately when it
	 * is already cached, otherwise after it has been fetched - or with null when the fetch fails,
	 * in which case the caller can fall back to the commit's subject.
	 * @param hash The hash of the commit.
	 * @param received Invoked with the commit's full message body, or null when it is unavailable.
	 */
	public getCommitBody(hash: string, received: (body: string | null) => void) {
		const cached = this.commitBodies[hash];
		if (typeof cached === 'string') {
			received(cached);
			return;
		}
		(this.commitBodyWaiters[hash] || (this.commitBodyWaiters[hash] = [])).push(received);
		if (!this.commitBodiesRequested.has(hash)) {
			this.commitBodiesRequested.add(hash);
			this.requestCommitBodies([hash]);
		}
	}

	/**
	 * Store a batch of commit message bodies fetched on demand, and re-render the rows so the
	 * inline bodies ("Show Commit Body Inline") become visible.
	 */
	public processCommitBodies(msg: GG.ResponseCommitBodies) {
		if (msg.repo !== undefined && msg.repo !== this.currentRepo) return;
		let received = false;
		for (const hash in msg.bodies) {
			this.commitBodies[hash] = msg.bodies[hash];
			received = true;
		}
		const bodyKeys = Object.keys(this.commitBodies);
		if (bodyKeys.length > GitGraphView.COMMIT_BODIES_CACHE_LIMIT) {
			const excess = bodyKeys.length - GitGraphView.COMMIT_BODIES_CACHE_LIMIT;
			for (let i = 0; i < excess; i++) {
				delete this.commitBodies[bodyKeys[i]];
				this.commitBodiesRequested.delete(bodyKeys[i]);
			}
		}
		// The response answers exactly one request: only the waiters of the hashes that request
		// asked for are settled, so a failed batch (the native backend fails the whole call when
		// one hash is unresolvable) cannot null-resolve a dialog's in-flight waiter for a
		// different hash. A response with an unknown request id (a late answer to a request a
		// hard refresh discarded) only ever resolves the waiters of the hashes it actually
		// carries. Requested hashes a successful response does not carry failed individually:
		// their waiters fall back to the subject instead of waiting forever.
		const requested = this.commitBodiesRequests[msg.requestId];
		if (requested !== undefined) delete this.commitBodiesRequests[msg.requestId];
		const settled = received
			? requested !== undefined ? requested : Object.keys(msg.bodies)
			: requested !== undefined ? requested : [];
		this.resolveCommitBodyWaiters(settled);
		if (!received) return;
		this.renderTable();
		this.renderGraph();
	}

	/**
	 * Resolve the callbacks waiting for commit bodies: every waiter registered for one of the given
	 * hashes is invoked with its body and removed. A hash whose body could not be fetched resolves
	 * its waiters with null (the caller falls back to the subject) and is dropped from the
	 * requested set, so a later getCommitBody for the same commit sends a fresh request instead of
	 * waiting on a response that already failed.
	 */
	private resolveCommitBodyWaiters(hashes: string[]) {
		const resolved: Array<[string, string | null]> = [];
		for (const hash of hashes) {
			const body = this.commitBodies[hash];
			resolved.push([hash, typeof body === 'string' ? body : null]);
		}
		for (const [hash, body] of resolved) {
			if (body === null) this.commitBodiesRequested.delete(hash);
			const waiters = this.commitBodyWaiters[hash];
			if (waiters === undefined) continue;
			delete this.commitBodyWaiters[hash];
			for (const waiter of waiters) waiter(body);
		}
	}





	private renderUncommittedChanges() {
		const uncommittedElem = document.getElementById('uncommittedChanges');
		if (uncommittedElem === null) return; // not rendered (e.g. outside the windowed render range)
		const date = formatShortDate(this.commits[0].date);
		// Patch the rendered cells in place: the row was built by the table's row builder, so only
		// the two things a working-tree status can change are touched - the count in the message
		// and the date. A background refresh with an identical status leaves the row's DOM
		// (structure, resize handles, find highlights) completely alone.
		let patched = false;
		const messageElem = uncommittedElem.querySelector('.description .text');
		if (messageElem !== null && messageElem.textContent !== this.commits[0].message) {
			messageElem.textContent = this.commits[0].message;
			patched = true;
		}
		const mobileDateElem = <HTMLElement | null>uncommittedElem.querySelector('.mobileMetaDate');
		if (mobileDateElem !== null) {
			const compact = formatCompactDate(this.commits[0].date);
			if (mobileDateElem.title !== date.title) { mobileDateElem.title = date.title; patched = true; }
			if (mobileDateElem.textContent !== compact) { mobileDateElem.textContent = compact; patched = true; }
		}
		const dateElem = <HTMLElement | null>uncommittedElem.querySelector('.dateCol');
		if (dateElem !== null) {
			if (dateElem.title !== date.title) { dateElem.title = date.title; patched = true; }
			// The formatted date is the trailing text node after the column-resize handle
			const dateText = dateElem.lastChild;
			if (dateText !== null && dateText.nodeType === 3 && dateText.textContent !== date.formatted) {
				dateText.textContent = date.formatted;
				patched = true;
			}
		}
		if (patched) {
			// The row's DOM no longer matches the HTML it was originally built from: drop the
			// stored signature so the next render reconciles the row from the builder's output
			// instead of trusting a signature the in-place patch invalidated
			this.rowSignatures.delete(uncommittedElem);
		}
	}

	/**
	 * The mobile app bar's overflow menu (a bottom action sheet): the toolbar buttons the app bar
	 * has no room for, each triggering its hidden button so the two can never disagree, and the
	 * "Show Remote Branches" checkbox as a switch.
	 */
	private showMobileOverflowMenu(event: MouseEvent) {
		const click = (id: string) => () => { const btn = document.getElementById(id); if (btn !== null) btn.click(); };
		const item = (icon: string, label: string) => '<span class="mobileMenuIcon">' + icon + '</span><span class="mobileMenuLabel">' + label + '</span>';
		const filterLabel = this.commitPathFilter !== null ? escapeHtml(formatStr(strings.filterTitleActive, this.commitPathFilter)) : strings.filterTitle;
		contextMenu.show([
			[
				{ title: item(SVG_ICONS.current, strings.mobileGoToHead), visible: this.commitHead !== null, onClick: click('currentBtn') },
				{ title: item(SVG_ICONS.download, this.config.fetchAndPrune ? strings.fetchAndPruneTitle : strings.fetchTitle), visible: this.gitRemotes.length > 0, onClick: click('fetchBtn') },
				{ title: item(SVG_ICONS.filter, filterLabel), visible: document.getElementById('filterBtn') !== null, onClick: click('filterBtn') },
				{ title: item(SVG_ICONS.person, strings.mobileFilterAuthors), visible: this.gitConfig !== null && this.gitConfig.authors.length > 0, onClick: () => this.showMobileAuthorFilter() }
			],
			[
				{
					title: item(SVG_ICONS.branch, strings.mobileShowRemoteBranches) + '<span class="mobileMenuSwitch' + (this.showRemoteBranchesElem.checked ? ' on' : '') + '"></span>',
					visible: true,
					onClick: () => this.showRemoteBranchesElem.click()
				}
			],
			[
				{ title: item(SVG_ICONS.graph, strings.statisticsTitle), visible: document.getElementById('statisticsBtn') !== null, onClick: click('statisticsBtn') },
				{ title: item(SVG_ICONS.terminal, strings.terminalTitle), visible: true, onClick: click('terminalBtn') },
				{ title: item(SVG_ICONS.gear, strings.settingsTitle), visible: true, onClick: click('settingsBtn') }
			]
		], false, null, event, this.viewElem, null, 'mobileOverflowMenu');
	}

	/**
	 * The mobile ⋯ sheet's author filter: the app bar has no room for the author dropdown, so its
	 * multi-select is offered as a checkbox dialog that applies the same reload the dropdown does.
	 */
	private showMobileAuthorFilter() {
		const options = this.getAuthorOptions();
		const selected = new Set(this.currentAuthors !== null ? this.currentAuthors : []);
		dialog.showForm(strings.mobileFilterAuthors, options.map((option) => ({
			type: DialogInputType.Checkbox,
			name: option.name,
			value: selected.size === 0 ? option.value === SHOW_ALL_BRANCHES : selected.has(option.value)
		})), strings.dialogApply, (values) => {
			// The same rules as the dropdown's multi-select: "All Authors" is exclusive (dropped once
			// any author is checked), and checking nothing means all authors
			const chosen = options.filter((_option, i) => <boolean>values[i]).map((option) => option.value);
			const authors = chosen.filter((value) => value !== SHOW_ALL_BRANCHES);
			this.currentAuthors = authors.length > 0 ? authors : [SHOW_ALL_BRANCHES];
			// Keep the (desktop) author dropdown's options and selection in sync with the choice
			// made here - the same refresh applyConfig and the loadRepoInfo response apply
			this.authorDropdown.setOptions(this.getAuthorOptions(), this.currentAuthors);
			this.maxCommits = this.config.initialLoadCommits;
			this.saveState();
			this.clearCommits();
			this.requestLoadRepoInfoAndCommits(true, true);
		}, null);
	}

	private renderFetchButton() {
		alterClass(this.controlsElem, CLASS_FETCH_SUPPORTED, this.gitRemotes.length > 0);
	}

	/**
	 * Set the footer's content, leaving the DOM untouched when it is already showing exactly this
	 * (a re-render that swaps identical nodes would only reset whatever the user is doing with
	 * them - e.g. hovering the "Load More Commits" button). Every footer write goes through here,
	 * so the cached content can never go stale.
	 * @returns Whether the footer was actually swapped.
	 */
	private setFooter(html: string) {
		if (this.footerHtml === html) return false;
		this.footerHtml = html;
		this.footerElem.innerHTML = html;
		return true;
	}

	/**
	 * Update the filter button to reflect the active path filter.
	 */
	private renderFilterButton() {
		const filterBtn = document.getElementById('filterBtn');
		if (filterBtn === null) return;
		filterBtn.innerHTML = SVG_ICONS.filter;
		filterBtn.title = this.commitPathFilter !== null
			? formatStr(strings.filterTitleActive, this.commitPathFilter)
			: strings.filterTitle;
		alterClass(filterBtn, 'active', this.commitPathFilter !== null);
	}

	/**
	 * Show the dialog used to filter the loaded commits by a file path.
	 */
	private showPathFilterDialog() {
		dialog.showForm(strings.filterByPathMessage, [{
			type: DialogInputType.Text,
			name: strings.filterPathName,
			default: this.commitPathFilter !== null ? this.commitPathFilter : '',
			placeholder: strings.filterPathPlaceholder
		}], strings.dialogApply, (values) => {
			// Normalise the comma-separated paths: trim whitespace around each path and drop
			// empty segments, so git receives clean pathspecs
			const filterPath = (<string>values[0]).split(',').map((path) => path.trim()).filter((path) => path !== '').join(',');
			this.commitPathFilter = filterPath !== '' ? filterPath : null;
			this.renderFilterButton();
			// The filtered list is unrelated to the scrolled position in the full list
			this.viewElem.scrollTop = 0;
			this.requestLoadRepoInfoAndCommits(true, true);
		}, null, strings.dialogClearFilter, () => {
			this.commitPathFilter = null;
			this.renderFilterButton();
			this.viewElem.scrollTop = 0;
			this.requestLoadRepoInfoAndCommits(true, true);
		});
	}

	public renderToolbarText() {
		const setText = (id: string, text: string) => {
			const elem = document.getElementById(id);
			if (elem !== null) elem.textContent = text;
		};
		setText('repoControlLabel', strings.repoLabel);
		setText('branchControlLabel', strings.branchesLabel);
		setText('authorControlLabel', strings.authorsLabel);
		setText('showRemoteBranchesLabel', strings.showRemoteBranchesLabel);
		const showRemoteBranchesControl = document.getElementById('showRemoteBranchesControl');
		if (showRemoteBranchesControl !== null) showRemoteBranchesControl.title = strings.showRemoteBranchesTitle;
		const filterBtn = document.getElementById('filterBtn');
		if (filterBtn !== null) {
			filterBtn.title = this.commitPathFilter !== null
				? formatStr(strings.filterTitleActive, this.commitPathFilter)
				: strings.filterTitle;
		}
		setText('pinnedRowLabel', strings.pinnedLabel);
	}

	public renderRefreshButton() {
		const enabled = !this.currentRepoRefreshState.inProgress;
		this.refreshBtnElem.title = enabled ? strings.refreshTitle : strings.refreshingTitle;
		this.refreshBtnElem.innerHTML = enabled ? SVG_ICONS.refresh : SVG_ICONS.loading;
		alterClass(this.refreshBtnElem, CLASS_REFRESHING, !enabled);
	}

	public renderTagDetails(tagName: string, commitHash: string, details: GG.GitTagDetails) {
		const textFormatter = new TextFormatter(this.commits, this.gitRepos[this.currentRepo].issueLinkingConfig, {
			commits: true,
			emoji: true,
			issueLinking: true,
			markdown: this.config.markdown,
			multiline: true,
			urls: true
		});
		dialog.showMessage(
			formatStr(strings.tagDetailsTitle, escapeHtml(tagName)) + '<br><span class="messageContent">' +
			strings.tagDetailsObject + escapeHtml(details.hash) + '<br>' +
			strings.tagDetailsCommit + escapeHtml(commitHash) + '<br>' +
			// A lightweight tag has no tagger of its own, so there is no tagger or date to show.
			(details.taggerName !== '' || details.taggerEmail !== ''
				? strings.tagDetailsTagger + escapeHtml(details.taggerName) + ' &lt;<a class="' + CLASS_EXTERNAL_URL + '" href="mailto:' + escapeHtml(details.taggerEmail) + '" tabindex="-1">' + escapeHtml(details.taggerEmail) + '</a>&gt;' + (details.signature !== null ? generateSignatureHtml(details.signature) : '') + '<br>' +
				  strings.tagDetailsDate + formatLongDate(details.taggerDate) + '<br>'
				: '') +
			'<br>' +
			textFormatter.format(details.message) +
			'</span>'
		);
	}

	public renderRepoDropdownOptions(repo?: string) {
		this.repoDropdown.setOptions(getRepoDropdownOptions(this.gitRepos, this.config.repoDropdownOrder), [repo || this.currentRepo]);
	}


	/* Context Menu Generation */



	/**
	 * Build the "Fixup into HEAD" / "Squash into HEAD" commit context menu item.
	 * @param mode Fold the uncommitted changes into the commit preserving its Change-Id (fixup), or combining messages (squash).
	 * @param hash The hash of the commit to autosquash into.
	 * @param target The context menu's target.
	 */







	/* Actions */









	/* Table Utils */


	public getColumnVisibility() {
		if (this.isNarrowWindow()) {
			// Narrow window (mobile) layout: the Date, Author and Commit columns are hidden so the
			// graph and the commit messages fit a phone-width view; the wide layout is unchanged
			return { date: false, author: false, commit: false };
		}
		let colWidths = this.gitRepos[this.currentRepo].columnWidths;
		if (colWidths !== null) {
			return { date: colWidths[1] !== COLUMN_HIDDEN, author: colWidths[2] !== COLUMN_HIDDEN, commit: colWidths[3] !== COLUMN_HIDDEN };
		} else {
			let defaults = this.config.defaultColumnVisibility;
			return { date: defaults.date, author: defaults.author, commit: defaults.commit };
		}
	}

	/**
	 * Should the commit table use the narrow window (mobile) layout? Active only while the
	 * `mobileAdaptation` Extension Setting is enabled and the view is at most
	 * NARROW_WINDOW_MAX_WIDTH pixels wide. An unmeasured view (width 0: a hidden background tab)
	 * keeps the wide layout, so the columns don't flash away and back on the next show.
	 */
	public isNarrowWindow() {
		if (!this.config.mobileAdaptation) return false;
		const width = this.viewElem.clientWidth || document.documentElement.clientWidth;
		return width > 0 && width <= GitGraphView.NARROW_WINDOW_MAX_WIDTH;
	}

	/**
	 * Re-render when a resize crossed the narrow window breakpoint: the Date, Author and Commit
	 * columns are hidden below it and restored above it. Called by the resize observer, where a
	 * plain render would never run (ordinary resizes only reflow the graph).
	 */
	public updateNarrowWindowLayout() {
		if (this.isNarrowWindow() === this.renderedNarrowWindow) return;
		if (this.expandedCommit !== null && this.config.commitDetailsView.location !== GG.CommitDetailsViewLocation.DockedToBottom) {
			// The mobile layout always shows the Commit Details View as a full-screen sheet (docked),
			// the wide layout inline in the table (as configured): the open view's element is of the
			// other kind, so close it rather than leave a docked <div> in the table or vice versa
			closeCommitDetails(this, false);
		}
		this.render();
	}

	/**
	 * Is the mobile layout currently rendered? It is decided once per render (see renderTable),
	 * so everything that reasons about the rows in the DOM - their height, the Commit Details View
	 * placement - agrees with what is actually on screen, even mid-resize.
	 */
	public isMobileLayout() {
		return this.renderedNarrowWindow;
	}

	/**
	 * The uniform height of a commit row in the current layout: the configured graph.rowHeight,
	 * or the taller two-line row of the mobile layout (a 48px+ touch target, see MOBILE-DESIGN.md).
	 */
	public getRowHeight() {
		return this.renderedNarrowWindow ? GitGraphView.MOBILE_ROW_HEIGHT : this.config.graph.rowHeight;
	}

	/** The index of the commit row at the top of the viewport (arithmetic, so it holds for rows windowing left out of the DOM), or -1 with no commits. */
	public getTopVisibleCommitIndex() {
		if (this.commits.length === 0) return -1;
		return Math.min(this.commits.length - 1, Math.max(0, Math.floor((this.viewElem.scrollTop - this.getRowTop(0)) / this.getRowHeight())));
	}

	/**
	 * Switch the rendered layout between the wide and the mobile one: the <body> classes that the
	 * mobile stylesheet keys on, the row height CSS variable, and - when the layout actually
	 * changes - the graph grid, so the vertices line up with the new rows before the next render
	 * gets to measure them.
	 */
	private applyNarrowWindowLayout(narrow: boolean) {
		const changed = narrow !== this.renderedNarrowWindow;
		this.renderedNarrowWindow = narrow;
		alterClass(document.body, 'narrowWindow', narrow);
		alterClass(document.body, CLASS_MOBILE_MODE, narrow);
		document.body.style.setProperty('--git-graph-rowHeight', this.getRowHeight() + 'px');
		if (changed) this.resetGraphRowGrid();
	}

	/** Set the graph grid's row pitch to the current layout's row height (until a render measures it). */
	private resetGraphRowGrid() {
		const rowHeight = this.getRowHeight();
		this.config.graph.grid.y = rowHeight;
		this.config.graph.grid.offsetY = rowHeight / 2;
	}

	public getNumColumns() {
		let colVisibility = this.getColumnVisibility();
		return 2 + (colVisibility.date ? 1 : 0) + (colVisibility.author ? 1 : 0) + (colVisibility.commit ? 1 : 0);
	}

	/**
	 * Scroll the view to the previous or next stash.
	 * @param next TRUE => Jump to the next stash, FALSE => Jump to the previous stash.
	 */
	public scrollToStash(next: boolean) {
		const stashCommits = this.commits.filter((commit) => commit.stash !== null);
		if (stashCommits.length > 0) {
			const curTime = (new Date()).getTime();
			if (this.lastScrollToStash.time < curTime - 5000) {
				// Reset the lastScrollToStash hash if it was more than 5 seconds ago
				this.lastScrollToStash.hash = null;
			}

			const lastScrollToStashCommitIndex = this.lastScrollToStash.hash !== null
				? stashCommits.findIndex((commit) => commit.hash === this.lastScrollToStash.hash)
				: -1;
			let scrollToStashCommitIndex = lastScrollToStashCommitIndex + (next ? 1 : -1);
			if (scrollToStashCommitIndex >= stashCommits.length) {
				scrollToStashCommitIndex = 0;
			} else if (scrollToStashCommitIndex < 0) {
				scrollToStashCommitIndex = stashCommits.length - 1;
			}
			this.scrollToCommit(stashCommits[scrollToStashCommitIndex].hash, true, true);
			this.lastScrollToStash.time = curTime;
			this.lastScrollToStash.hash = stashCommits[scrollToStashCommitIndex].hash;
		}
	}

	/**
	 * Scroll the view to a commit (if it exists).
	 * @param hash The hash of the commit to scroll to.
	 * @param alwaysCenterCommit TRUE => Always scroll the view to be centered on the commit. FALSE => Don't scroll the view if the commit is already within the visible portion of commits.
	 * @param flash Should the commit flash after it has been scrolled to.
	 */
	public scrollToCommit(hash: string, alwaysCenterCommit: boolean, flash: boolean = false) {
		const id = this.getCommitId(hash);
		if (id === null) return;

		if (this.renderedRange !== null) {
			// Windowed rendering: the row's position derives from its index (uniform row heights),
			// then the window is re-rendered around the new scroll position so the row exists
			const elemTop = this.getRowTop(id);
			// The half-row / row+margin offsets derive from the row height: hardcoding them (they
			// matched the default 24px row) mis-centres commits in the mobile layout and any custom
			// graph.rowHeight
			if (alwaysCenterCommit || elemTop - 8 < this.viewElem.scrollTop || elemTop + this.getRowHeight() + 8 - this.viewElem.clientHeight > this.viewElem.scrollTop) {
				this.viewElem.scroll(0, Math.max(0, elemTop + this.getRowHeight() / 2 - this.viewElem.clientHeight / 2));
			}
			this.updateVirtualWindow();
			const virtualElem = findCommitElemWithId(id);
			if (flash && virtualElem !== null && !virtualElem.classList.contains('flash')) {
				virtualElem.classList.add('flash');
				setTimeout(() => {
					virtualElem.classList.remove('flash');
				}, 850);
			}
			return;
		}

		const elem = findCommitElemWithId(id);
		if (elem === null) return;

		let elemTop = this.getHeaderHeight() + elem.offsetTop;
		if (alwaysCenterCommit || elemTop - 8 < this.viewElem.scrollTop || elemTop + this.getRowHeight() + 8 - this.viewElem.clientHeight > this.viewElem.scrollTop) {
			this.viewElem.scroll(0, this.getHeaderHeight() + elem.offsetTop + this.getRowHeight() / 2 - this.viewElem.clientHeight / 2);
		}

		if (flash && !elem.classList.contains('flash')) {
			elem.classList.add('flash');
			setTimeout(() => {
				elem.classList.remove('flash');
			}, 850);
		}
	}

	public loadMoreCommits() {
		this.setFooter('<h2 id="loadingHeader">' + SVG_ICONS.loading + strings.loading + '</h2>');
		this.maxCommits += this.config.loadMoreCommits;
		this.saveState();
		this.requestLoadRepoInfoAndCommits(false, true);
	}

	/**
	 * Get the height of the sticky header rows (the main controls row + the Pinned row), excluding
	 * normal-flow banners that scroll away with the table.
	 */
	public getStickyHeaderHeight() {
		return this.controlsElem.clientHeight
			+ (this.pinnedControlsElem !== null && this.pinnedControlsElem.style.display !== 'none' ? this.pinnedControlsElem.clientHeight : 0);
	}

	/**
	 * Get the total height of the header rows (the main controls row + the Pinned row), plus the
	 * Conflict Banner when it is visible: it sits in normal flow between the sticky header and the
	 * commit table, so leaving it out lands every scroll-to-commit one banner short.
	 */
	public getHeaderHeight() {
		return this.getStickyHeaderHeight() + this.conflictBanner.getHeight();
	}


	/* Observers */


	/**
	 * Apply the automatic graph column layout, limiting the graph column width relative to the
	 * current view width. Called when the table is rendered, and when the view is resized while the
	 * graph column has an automatic width.
	 */







	/* Commit Details View */






	/* Commit Comparison View */





	/* Render Commit Details / Comparison View */






	/**
	 * Updates the state of a file in the Commit Details View.
	 * @param file The file that was affected.
	 * @param fileElem The HTML Element of the file.
	 * @param isReviewed TRUE/FALSE => Set the files reviewed state accordingly, NULL => Don't update the files reviewed state.
	 * @param fileWasViewed Was the file viewed - if so, set it to be the last viewed file.
	 */














	/* Code Review */
}


/* Main */

const contextMenu = new ContextMenu(), dialog = new Dialog(), eventOverlay = new EventOverlay();
let loaded = false;

window.addEventListener('load', () => {
	if (loaded) return;
	loaded = true;

	TextFormatter.registerCustomEmojiMappings(initialState.config.customEmojiShortcodeMappings);

	const viewElem = document.getElementById('view');
	if (viewElem === null) return;

	// A page replacing one left behind by an Extension Host restart has no state of its own yet:
	// it reopens on the snapshot the old page reported (only the fields a reload restores)
	const gitGraph = new GitGraphView(viewElem, VSCODE_API.getState() || initialState.restoredSnapshot as WebViewState | null);
	const imageResizer = new ImageResizer();

	/* Command Processing */
	window.addEventListener('message', event => {
		const msg: GG.ResponseMessage = event.data;
		try {
			handleResponseMessage(msg);
		} catch (error) {
			// Isolate handler errors so that a malformed message cannot break the handling of
			// subsequent messages
			dialog.showError('Git Graph RS', formatStr(strings.unexpectedErrorHandlingMessage, String(error)), null, null);
		}
	});

	/**
	 * Handle a response message sent by the extension.
	 * @param msg The message that was received.
	 */
	function handleResponseMessage(msg: GG.ResponseMessage) {
		switch (msg.command) {
			case 'abortOperation':
				refreshOrDisplayError(msg.error, strings.errAbortOperation, false, true);
				break;
			case 'addRemote':
				refreshOrDisplayError(msg.error, strings.errAddRemote, true);
				break;
			case 'addTag':
				if (msg.pushToRemote !== null && msg.errors.length === 2 && msg.errors[0] === null && isExtensionErrorInfo(msg.errors[1], GG.ErrorInfoExtensionPrefix.PushTagCommitNotOnRemote)) {
					gitGraph.refresh(false);
					handleResponsePushTagCommitNotOnRemote(msg.repo, msg.tagName, [msg.pushToRemote], msg.commitHash, msg.errors[1]!);
				} else {
					refreshAndDisplayErrors(msg.errors, strings.errAddTag);
				}
				break;
			case 'applyStash':
				refreshOrDisplayError(msg.error, strings.errApplyStash, false, true);
				break;
			case 'branchFromStash':
				refreshOrDisplayError(msg.error, strings.errBranchFromStash);
				break;
			case 'checkoutBranch':
				refreshAfterCheckout(msg.errors, msg.pullAfterwards !== null ? strings.errCheckoutBranchPull : strings.errCheckoutBranch);
				break;
			case 'checkoutCommit':
				refreshAfterCheckout([msg.error], strings.errCheckoutCommit);
				break;
			case 'cherrypickCommit':
				refreshAndDisplayErrors(msg.errors, strings.errCherryPick, false, true);
				break;
			case 'cleanUntrackedFiles':
				refreshOrDisplayError(msg.error, strings.errCleanUntracked);
				break;
			case 'commitFixup':
				refreshOrDisplayError(msg.error, strings.errCommitFixup);
				break;
			case 'commitSquash':
				refreshOrDisplayError(msg.error, strings.errCommitSquash);
				break;
			case 'continueOperation':
				refreshOrDisplayError(msg.error, strings.errContinueOperation, false, true);
				break;
			case 'skipOperation':
				refreshOrDisplayError(msg.error, strings.errSkipOperation, false, true);
				break;
			case 'clearStashes':
				refreshOrDisplayError(msg.error, strings.errClearAllStashes);
				break;
			case 'createPatch':
				finishOrDisplayError(msg.error, strings.errCreatePatch, true);
				break;
			case 'stageAndCommit':
				refreshOrDisplayError(msg.error, strings.errStageAndCommit);
				break;
			case 'updateSubmodules':
				refreshOrDisplayError(msg.error, strings.errUpdateSubmodules);
				break;
			case 'pushAllTags':
				refreshOrDisplayError(msg.error, strings.errPushAllTags);
				break;
			case 'predictConflicts': {
				if (msg.repo !== undefined && msg.repo !== gitGraph.currentRepo) break;
				// Only patches the dialog if it is still showing (or fading out) for the same
				// ours/theirs pair the prediction was requested for - a stale response for a
				// dialog the user has since replaced with a different one must not patch it. A
				// NULL prediction (git too old, or the probe itself failed) leaves the placeholder
				// hidden, and a clean prediction never surfaces to the user.
				const box = document.getElementById('predictedConflicts');
				if (box !== null && box.getAttribute('data-ours') === msg.ours && box.getAttribute('data-theirs') === msg.theirs && msg.prediction !== null && msg.prediction.conflicted) {
					box.style.display = '';
					box.innerHTML = '<br><span class="dialogAlert warning">' + SVG_ICONS.alert + escapeHtml(strings.conflictPredictedTitle) + '</span>'
						+ '<span class="messageContent"><b>' + escapeHtml(strings.conflictBannerFilesLabel) + '</b> ' + msg.prediction.files.map((file) => escapeHtml(file)).join(', ') + '</span>';
				}
				break;
			}
			case 'commitDetails':
				if (msg.repo !== undefined && msg.repo !== gitGraph.currentRepo) break;
				if (msg.commitDetails !== null) {
					showCommitDetails(gitGraph, msg.commitDetails, createFileTree(gitGraph, msg.commitDetails.fileChanges, msg.codeReview), msg.avatar, msg.codeReview, msg.codeReview !== null ? msg.codeReview.lastViewedFile : null, msg.refresh);
				} else {
					closeCommitDetails(gitGraph, true);
					dialog.showError(strings.errCommitDetails, msg.error, null, null);
				}
				break;
			case 'compareCommits':
				if (msg.repo !== undefined && msg.repo !== gitGraph.currentRepo) break;
				if (msg.error === null) {
					showCommitComparison(gitGraph, msg.commitHash, msg.compareWithHash, msg.fileChanges, createFileTree(gitGraph, msg.fileChanges, msg.codeReview), msg.codeReview, msg.codeReview !== null ? msg.codeReview.lastViewedFile : null, msg.refresh);
				} else {
					closeCommitComparison(gitGraph, true);
					dialog.showError(strings.errCommitComparison, msg.error, null, null);
				}
				break;
			case 'copyFilePath':
				finishOrDisplayError(msg.error, strings.errCopyFilePath);
				break;
			case 'copyToClipboard':
				finishOrDisplayError(msg.error, formatStr(strings.errCopyToClipboard, msg.type));
				break;
			case 'createArchive':
				finishOrDisplayError(msg.error, strings.errCreateArchive, true);
				break;
			case 'createBranch':
				refreshAndDisplayErrors(msg.errors, strings.errCreateBranch);
				break;
			case 'createPullRequest':
				finishOrDisplayErrors(msg.errors, strings.errCreatePullRequest, () => {
					if (msg.push) {
						gitGraph.refresh(false);
					}
				}, true);
				break;
			case 'deleteBranch':
				handleResponseDeleteBranch(msg);
				break;
			case 'deleteRemote':
				refreshOrDisplayError(msg.error, strings.errDeleteRemote, true);
				break;
			case 'deleteRemoteBranch':
				refreshOrDisplayError(msg.error, strings.errDeleteRemoteBranch);
				break;
			case 'deleteTag':
				refreshOrDisplayError(msg.error, strings.errDeleteTag);
				break;
			case 'deleteUserDetails':
				finishOrDisplayErrors(msg.errors, strings.errDeleteUserDetails, () => gitGraph.requestLoadConfig(), true);
				break;
			case 'dropCommit':
				refreshOrDisplayError(msg.error, strings.errDropCommit, false, true);
				break;
			case 'dropStash':
				refreshOrDisplayError(msg.error, strings.errDropStash);
				break;
			case 'editRemote':
				refreshOrDisplayError(msg.error, strings.errEditRemote, true);
				break;
			case 'editUserDetails':
				finishOrDisplayErrors(msg.errors, strings.errEditUserDetails, () => gitGraph.requestLoadConfig(), true);
				break;
			case 'exportRepoConfig':
				refreshOrDisplayError(msg.error, strings.errExportRepoConfig);
				break;
			case 'fetch':
				refreshOrDisplayError(msg.error, strings.errFetch, false);
				break;
			case 'gerritSetFetchRefs':
				// The extension cleared its commit cache and (when disabling) deleted the local
				// change refs, so the reload below re-renders without the change commits and badges
				refreshOrDisplayError(msg.error, strings.errGerritSetFetchRefs, true);
				break;
			case 'fetchAvatar':
				imageResizer.resize(msg.image, (resizedImage) => {
					gitGraph.loadAvatar(msg.email, resizedImage);
				});
				break;
			case 'fetchIntoLocalBranch':
				refreshOrDisplayError(msg.error, strings.errFetchIntoLocalBranch);
				break;
			case 'commitBodies':
				gitGraph.processCommitBodies(msg);
				break;
			case 'commitFileCounts':
				applyLineCounts(gitGraph, msg);
				break;
			case 'lossWarning': {
				const retryAction = pendingActionLabel;
				// The standard data-loss warning: confirm re-sends the original request with its
				// confirmed flag set, so the action runs without asking again
				dialog.showDataLossWarning(msg.message, () => {
					if (retryAction !== null) dialog.showActionRunning(retryAction);
					sendMessage(msg.retry);
				});
				break;
			}
			case 'countCommitsBefore':
				gitGraph.processCountCommitsBefore(msg);
				break;
			case 'loadCommits':
				gitGraph.processLoadCommitsResponse(msg);
				break;
			case 'loadConfig':
				gitGraph.processLoadConfig(msg);
				break;
			case 'loadRepoInfo':
				gitGraph.processLoadRepoInfoResponse(msg);
				break;
			case 'reflog':
				gitGraph.reflogView.processResponse(msg);
				break;
			case 'worktreeList':
				gitGraph.worktreeDialog.processListResponse(msg);
				break;
			case 'submoduleList':
				gitGraph.submoduleDialog.processListResponse(msg);
				break;
			case 'submoduleUpdate':
				refreshOrDisplayError(msg.error, strings.errSubmoduleUpdate);
				gitGraph.submoduleDialog.refresh();
				break;
			case 'submoduleSync':
				refreshOrDisplayError(msg.error, strings.errSubmoduleSync);
				gitGraph.submoduleDialog.refresh();
				break;
			case 'submoduleAdd':
				refreshOrDisplayError(msg.error, strings.errSubmoduleAdd);
				gitGraph.submoduleDialog.refresh();
				break;
			case 'submoduleDeinit':
				refreshOrDisplayError(msg.error, strings.errSubmoduleDeinit);
				gitGraph.submoduleDialog.refresh();
				break;
			case 'submoduleRemove':
				refreshOrDisplayError(msg.error, strings.errSubmoduleRemove);
				gitGraph.submoduleDialog.refresh();
				break;
			case 'submoduleOpen':
				finishOrDisplayError(msg.error, strings.errSubmoduleOpen, true);
				break;
			case 'repoStatistics':
				gitGraph.statisticsView.processResponse(msg);
				break;
			case 'worktreeAdd':
				refreshOrDisplayError(msg.error, strings.errWorktreeAdd);
				gitGraph.worktreeDialog.refresh();
				break;
			case 'worktreeRemove':
				refreshOrDisplayError(msg.error, strings.errWorktreeRemove);
				gitGraph.worktreeDialog.refresh();
				break;
			case 'worktreePrune':
				refreshOrDisplayError(msg.error, strings.errWorktreePrune);
				gitGraph.worktreeDialog.refresh();
				break;
			case 'worktreeLock':
				refreshOrDisplayError(msg.error, strings.errWorktreeLock);
				gitGraph.worktreeDialog.refresh();
				break;
			case 'worktreeUnlock':
				refreshOrDisplayError(msg.error, strings.errWorktreeUnlock);
				gitGraph.worktreeDialog.refresh();
				break;
			case 'worktreeOpen':
				finishOrDisplayError(msg.error, strings.errWorktreeOpen, true);
				break;
			case 'loadRepos':
				gitGraph.loadRepos(msg.repos, msg.lastActiveRepo, msg.loadViewTo);
				break;
			case 'pullRequestStatus':
				gitGraph.processPullRequestStatus(msg);
				break;
			case 'setInterfaceLanguage':
				finishOrDisplayError(msg.error, strings.settingsUnableToSaveLanguage);
				break;
			case 'setGlobalSetting':
				finishOrDisplayError(msg.error, strings.settingsUnableToSaveSetting);
				// Saving commitAuthors also wrote the global Git configuration (the global
				// author was defaulted or cleared): reload the repository configuration from
				// the post-save state, so the Settings Widget's "Use Global Author" row shows
				// what Git really holds now instead of the pre-save snapshot
				if (msg.authorConfigTouched) gitGraph.requestLoadConfig();
				break;
			case 'merge':
				refreshOrDisplayError(msg.error, formatStr(strings.errMergeActionOn, getMergeActionOnName(msg.actionOn)), false, true);
				break;
			case 'openExtensionSettings':
				finishOrDisplayError(msg.error, strings.errOpenExtensionSettings);
				break;
			case 'openLogFile':
				finishOrDisplayError(msg.error, strings.errOpenLogFile);
				break;
			case 'openExternalDirDiff':
				finishOrDisplayError(msg.error, strings.errOpenExternalDirDiff, true);
				break;
			case 'openExternalUrl':
				finishOrDisplayError(msg.error, strings.errOpenExternalUrl);
				break;
			case 'openFile':
				finishOrDisplayError(msg.error, strings.errOpenFile);
				break;
			case 'openTerminal':
				finishOrDisplayError(msg.error, strings.errOpenTerminal, true);
				break;
			case 'popStash':
				refreshOrDisplayError(msg.error, strings.errPopStash, false, true);
				break;
			case 'pruneRemote':
				refreshOrDisplayError(msg.error, strings.errPruneRemote);
				break;
			case 'pullBranch':
				refreshOrDisplayError(msg.error, strings.errPullBranch, false, true);
				break;
			case 'pushBranch':
				refreshAndDisplayErrors(msg.errors, strings.errPushBranch, msg.willUpdateBranchConfig);
				break;
			case 'pushStash':
				refreshOrDisplayError(msg.error, strings.errPushStash);
				break;
			case 'pushTag':
				if (msg.errors.length === 1 && isExtensionErrorInfo(msg.errors[0], GG.ErrorInfoExtensionPrefix.PushTagCommitNotOnRemote)) {
					handleResponsePushTagCommitNotOnRemote(msg.repo, msg.tagName, msg.remotes, msg.commitHash, msg.errors[0]!);
				} else {
					refreshAndDisplayErrors(msg.errors, strings.errPushTag);
				}
				break;
			case 'rebase':
				if (msg.error === null) {
					if (msg.interactive) {
						dialog.closeActionRunning();
					} else {
						gitGraph.refresh(false);
					}
				} else {
					// A failed rebase can leave the operation in progress (a conflict): refresh in the
					// background so the conflict banner and uncommitted changes show while the error
					// dialog stays open
					gitGraph.refresh(false);
					dialog.showError(formatStr(strings.errRebaseActionOn, getRebaseActionOnName(msg.actionOn)), msg.error, null, null);
				}
				break;
			case 'refresh':
				gitGraph.refresh(false);
				break;
			case 'configChanged':
				gitGraph.applyConfig(msg.config);
				break;
			case 'renameBranch':
				refreshOrDisplayError(msg.error, strings.errRenameBranch);
				break;
			case 'resetFileToRevision':
				refreshOrDisplayError(msg.error, strings.errResetFileToRevision);
				break;
			case 'resetToCommit':
				refreshOrDisplayError(msg.error, strings.errResetToCommit);
				break;
			case 'undoLastCommit':
				refreshOrDisplayError(msg.error, strings.errResetLastCommit);
				break;

			case 'revertCommit':
				refreshOrDisplayError(msg.error, strings.errRevertCommit, false, true);
				break;
			case 'editCommitMessage':
				refreshOrDisplayError(msg.error, strings.errEditCommitMessage);
				break;

			case 'setGlobalViewState':
				finishOrDisplayError(msg.error, strings.errSaveGlobalViewState);
				break;
			case 'setWorkspaceViewState':
				finishOrDisplayError(msg.error, strings.errSaveWorkspaceViewState);
				break;
			case 'startCodeReview':
				if (msg.error === null) {
					startCodeReview(gitGraph, msg.commitHash, msg.compareWithHash, msg.codeReview);
				} else {
					dialog.showError(strings.errStartCodeReview, msg.error, null, null);
				}
				break;
			case 'tagDetails':
				if (msg.details !== null) {
					gitGraph.renderTagDetails(msg.tagName, msg.commitHash, msg.details);
				} else {
					dialog.showError(strings.errTagDetails, msg.error, null, null);
				}
				break;
			case 'updateCodeReview':
				if (msg.error !== null) {
					dialog.showError(strings.errUpdateCodeReview, msg.error, null, null);
				}
				break;
			case 'viewDiff':
				finishOrDisplayError(msg.error, strings.errViewDiff);
				break;
			case 'viewDiffWithWorkingFile':
				finishOrDisplayError(msg.error, strings.errViewDiffWithWorkingFile);
				break;
			case 'viewFileAtRevision':
				finishOrDisplayError(msg.error, strings.errViewFileAtRevision);
				break;
			case 'viewScm':
				finishOrDisplayError(msg.error, strings.errViewScm);
				break;
		}
	}

	function handleResponseDeleteBranch(msg: GG.ResponseDeleteBranch) {
		if (msg.errors.length > 0 && msg.errors[0] !== null && msg.errors[0].includes('git branch -D')) {
			dialog.showConfirmation(formatStr(strings.branchNotFullyMerged, escapeHtml(msg.branchName)), strings.yesForceDeleteBranch, () => {
				runAction({ command: 'deleteBranch', repo: msg.repo, branchName: msg.branchName, forceDelete: true, deleteOnRemotes: msg.deleteOnRemotes }, strings.deletingBranch);
			}, { type: TargetType.Repo });
		} else {
			refreshAndDisplayErrors(msg.errors, strings.errDeleteBranch);
		}
	}

	function handleResponsePushTagCommitNotOnRemote(repo: string, tagName: string, remotes: string[], commitHash: string, error: string) {
		const remotesNotContainingCommit: string[] = parseExtensionErrorInfo(error, GG.ErrorInfoExtensionPrefix.PushTagCommitNotOnRemote);
		const plural = remotesNotContainingCommit.length > 1;

		const html = '<span class="dialogAlert">' + SVG_ICONS.alert + (plural ? strings.warnCommitNotOnRemotes : strings.warnCommitNotOnRemote) + '</span><br>' +
			'<span class="messageContent">' +
			'<p style="margin:0 0 6px 0;">' + formatStr(plural ? strings.tagCommitNotOnRemotePlural : strings.tagCommitNotOnRemoteSingular, escapeHtml(tagName), formatCommaSeparatedList(remotesNotContainingCommit.map((remote) => '<b><i>' + escapeHtml(remote) + '</i></b>'))) + '</p>' +
			'<p style="margin:0;">' + formatStr(remotes.length > 1 ? strings.proceedPushTagPlural : strings.proceedPushTagSingular, formatCommaSeparatedList(remotes.map((remote) => '<b><i>' + escapeHtml(remote) + '</i></b>'))) + '</p>' +
			'</span>';

		dialog.showForm(html, [{ type: DialogInputType.Checkbox, name: strings.alwaysProceedCheckbox, value: false }], strings.proceedToPushAction, (values) => {
			if (<boolean>values[0]) {
				updateGlobalViewState('pushTagSkipRemoteCheck', true);
			}
			runAction({
				command: 'pushTag',
				repo: repo,
				tagName: tagName,
				remotes: remotes,
				commitHash: commitHash,
				skipRemoteCheck: true
			}, strings.pushingTag);
		}, { type: TargetType.Repo }, strings.dialogCancel, null, true);
	}

	function refreshOrDisplayError(error: GG.ErrorInfo, errorMessage: string, configChanges: boolean = false, refreshOnError: boolean = false) {
		if (error === null) {
			gitGraph.refresh(false, configChanges);
		} else {
			// The failed operation may still have changed the repository (a merge, rebase,
			// cherry-pick or revert stopped on a conflict leaves the operation in progress, the
			// conflicted files and uncommitted changes behind): refresh in the background while the
			// error dialog stays open, so the conflict banner and the Uncommitted Changes row show
			// the real state without waiting for a manual refresh
			if (refreshOnError) gitGraph.refresh(false, configChanges);
			dialog.showError(errorMessage, error, null, null);
		}
	}

	function refreshAndDisplayErrors(errors: GG.ErrorInfo[], errorMessage: string, configChanges: boolean = false, refreshOnError: boolean = false) {
		const reducedErrors = reduceErrorInfos(errors);
		if (reducedErrors.error !== null) {
			dialog.showError(errorMessage, reducedErrors.error, null, null);
		}
		if (reducedErrors.partialOrCompleteSuccess || (reducedErrors.error !== null && refreshOnError)) {
			gitGraph.refresh(false, configChanges);
		} else if (configChanges) {
			gitGraph.requestLoadConfig();
		}
	}

	/**
	 * A checkout moved HEAD, so the current-position marker must follow immediately. The refresh is
	 * SOFT on purpose: the rendered table stays on screen (no loading state) while fresh data is
	 * fetched in the background — the extension drops its commit cache when the checkout command
	 * completes, so the reloaded data is always post-checkout, and the changed HEAD defeats the
	 * unchanged-commit-list render dedupe, re-rendering in place once the data arrives.
	 */
	function refreshAfterCheckout(errors: GG.ErrorInfo[], errorMessage: string) {
		const reducedErrors = reduceErrorInfos(errors);
		if (reducedErrors.error !== null) {
			dialog.showError(errorMessage, reducedErrors.error, null, null);
		}
		if (reducedErrors.partialOrCompleteSuccess) {
			gitGraph.refresh(false);
		}
	}

	function finishOrDisplayError(error: GG.ErrorInfo, errorMessage: string, dismissActionRunning: boolean = false) {
		if (error !== null) {
			dialog.showError(errorMessage, error, null, null);
		} else if (dismissActionRunning) {
			dialog.closeActionRunning();
		}
	}

	function finishOrDisplayErrors(errors: GG.ErrorInfo[], errorMessage: string, partialOrCompleteSuccessCallback: () => void, dismissActionRunning: boolean = false) {
		const reducedErrors = reduceErrorInfos(errors);
		finishOrDisplayError(reducedErrors.error, errorMessage, dismissActionRunning);
		if (reducedErrors.partialOrCompleteSuccess) {
			partialOrCompleteSuccessCallback();
		}
	}

	function reduceErrorInfos(errors: GG.ErrorInfo[]) {
		let error: GG.ErrorInfo = null, partialOrCompleteSuccess = false;
		for (let i = 0; i < errors.length; i++) {
			if (errors[i] !== null) {
				error = error !== null ? error + '\n\n' + errors[i] : errors[i];
			} else {
				partialOrCompleteSuccess = true;
			}
		}

		return {
			error: error,
			partialOrCompleteSuccess: partialOrCompleteSuccess
		};
	}

	/**
	 * Checks whether the given ErrorInfo has an ErrorInfoExtensionPrefix.
	 * @param error The ErrorInfo to check.
	 * @param prefix The ErrorInfoExtensionPrefix to test.
	 * @returns TRUE => ErrorInfo has the ErrorInfoExtensionPrefix, FALSE => ErrorInfo doesn\'t have the ErrorInfoExtensionPrefix
	 */
	function isExtensionErrorInfo(error: GG.ErrorInfo, prefix: GG.ErrorInfoExtensionPrefix) {
		return error !== null && error.startsWith(prefix);
	}

	/**
	 * Parses the JSON data from an ErrorInfo prefixed by the provided ErrorInfoExtensionPrefix.
	 * @param error The ErrorInfo to parse.
	 * @param prefix The ErrorInfoExtensionPrefix used by `error`.
	 * @returns The parsed JSON data.
	 */
	function parseExtensionErrorInfo(error: string, prefix: GG.ErrorInfoExtensionPrefix) {
		return JSON.parse(error.substring(prefix.length));
	}
});




/* Miscellaneous Helper Methods */


function abbrevCommit(commitHash: string) {
	return commitHash.substring(0, 8);
}


function getRepoDropdownOptions(repos: Readonly<GG.GitRepoSet>, repoDropdownOrder: GG.RepoDropdownOrder) {
	const repoPaths = getSortedRepositoryPaths(repos, repoDropdownOrder);
	const paths: string[] = [], names: string[] = [], distinctNames: string[] = [], firstSep: number[] = [];
	const resolveAmbiguous = (indexes: number[]) => {
		// Find ambiguous names within indexes
		let firstOccurrence: { [name: string]: number } = Object.create(null), ambiguous: { [name: string]: number[] } = Object.create(null);
		for (let i = 0; i < indexes.length; i++) {
			let name = distinctNames[indexes[i]];
			if (typeof firstOccurrence[name] === 'number') {
				// name is ambiguous
				if (typeof ambiguous[name] === 'undefined') {
					// initialise ambiguous array with the first occurrence
					ambiguous[name] = [firstOccurrence[name]];
				}
				ambiguous[name].push(indexes[i]); // append current ambiguous index
			} else {
				firstOccurrence[name] = indexes[i]; // set the first occurrence of the name
			}
		}

		let ambiguousNames = Object.keys(ambiguous);
		for (let i = 0; i < ambiguousNames.length; i++) {
			// For each ambiguous name, resolve the ambiguous indexes
			let ambiguousIndexes = ambiguous[ambiguousNames[i]], retestIndexes = [];
			for (let j = 0; j < ambiguousIndexes.length; j++) {
				let ambiguousIndex = ambiguousIndexes[j];
				let nextSep = paths[ambiguousIndex].lastIndexOf('/', paths[ambiguousIndex].length - distinctNames[ambiguousIndex].length - 2);
				if (firstSep[ambiguousIndex] < nextSep) {
					// prepend the addition path and retest
					distinctNames[ambiguousIndex] = paths[ambiguousIndex].substring(nextSep + 1);
					retestIndexes.push(ambiguousIndex);
				} else {
					distinctNames[ambiguousIndex] = paths[ambiguousIndex];
				}
			}
			if (retestIndexes.length > 1) {
				// If there are 2 or more indexes that may be ambiguous
				resolveAmbiguous(retestIndexes);
			}
		}
	};

	// Initialise recursion
	const indexes = [];
	for (let i = 0; i < repoPaths.length; i++) {
		firstSep.push(repoPaths[i].indexOf('/'));
		const repo = repos[repoPaths[i]];
		if (repo.name) {
			// A name has been set for the repository
			paths.push(repoPaths[i]);
			names.push(repo.name);
			distinctNames.push(repo.name);
		} else if (firstSep[i] === repoPaths[i].length - 1 || firstSep[i] === -1) {
			// Path has no slashes, or a single trailing slash ==> use the path as the name
			paths.push(repoPaths[i]);
			names.push(repoPaths[i]);
			distinctNames.push(repoPaths[i]);
		} else {
			paths.push(repoPaths[i].endsWith('/') ? repoPaths[i].substring(0, repoPaths[i].length - 1) : repoPaths[i]); // Remove trailing slash if it exists
			let name = paths[i].substring(paths[i].lastIndexOf('/') + 1);
			names.push(name);
			distinctNames.push(name);
			indexes.push(i);
		}
	}
	resolveAmbiguous(indexes);

		// A sub-repository is shown by its short name like every other repository, with its path
		// relative to the closest containing repository as the tooltip of the option
		const subRepoPaths = repoPaths.map((path) => getSubRepoPath(path.endsWith('/') ? path.substring(0, path.length - 1) : path, repos));

		const options: DropdownOption[] = [];
		for (let i = 0; i < repoPaths.length; i++) {
			let hint;
			if (names[i] === distinctNames[i]) {
				// Name is distinct, no hint needed
				hint = '';
			} else {
				// Hint path is the prefix of the distinctName before the common suffix with name
				let hintPath = distinctNames[i].substring(0, distinctNames[i].length - names[i].length - 1);

				// Keep two informative directories
				let hintComps = hintPath.split('/');
				let keepDirs = hintComps[0] !== '' ? 2 : 3;
				if (hintComps.length > keepDirs) hintComps.splice(keepDirs, hintComps.length - keepDirs, '...');

				// Construct the hint
				hint = (distinctNames[i] !== paths[i] ? '.../' : '') + hintComps.join('/');
			}
			options.push({ name: names[i], value: repoPaths[i], hint: hint, title: subRepoPaths[i] !== null ? subRepoPaths[i]! : undefined });
		}
		return options;
	}

/**
 * Assess whether an action can cause the user to lose data, and if so describe the risk.
 * Covers every write operation performed via runAction, so operations that bypass the
 * per-action confirmation dialogs are still guarded.
 * @param msg The request message describing the action that is about to be performed.
 * @returns The HTML describing the data loss risk, or null if the action cannot lose data.
 */
function getDataLossRisk(msg: GG.RequestMessage): string | null {
	switch (msg.command) {
		case 'resetToCommit':
			return msg.resetMode === GG.GitResetMode.Hard ? strings.riskResetHard : null;
		case 'cleanUntrackedFiles':
			return (msg.directories ? strings.riskCleanUntrackedDirectories : strings.riskCleanUntrackedFiles) + ' ' + strings.riskCleanUntrackedSuffix;
		case 'deleteBranch': {
			const risks: string[] = [];
			if (msg.forceDelete) risks.push(formatStr(strings.riskDeleteBranchForce, escapeHtml(msg.branchName)));
			if (msg.deleteOnRemotes.length > 0) risks.push(formatStr(strings.riskDeleteBranchRemote, escapeHtml(formatCommaSeparatedList(msg.deleteOnRemotes.map((remote) => '"' + remote + '"')))));
			return risks.length > 0 ? risks.join('<br>') : null;
		}
		case 'deleteRemoteBranch':
			return formatStr(strings.riskDeleteRemoteBranch, escapeHtml(msg.remote + '/' + msg.branchName));
		case 'pushBranch': {
			const target = escapeHtml(formatCommaSeparatedList(msg.remotes.map((remote) => remote + '/' + msg.branchName)));
			return msg.mode === GG.GitPushBranchMode.Force
				? formatStr(strings.riskPushForce, target)
				: msg.mode === GG.GitPushBranchMode.ForceWithLease
					? formatStr(strings.riskPushForceWithLease, target)
					: null;
		}
		case 'fetchIntoLocalBranch':
			return msg.force ? formatStr(strings.riskFetchIntoLocalBranchForce, escapeHtml(msg.localBranch)) : null;
		case 'dropCommit':
			return strings.riskDropCommit;
		case 'dropStash':
			return strings.riskDropStash;
		case 'resetFileToRevision':
			return formatStr(strings.riskResetFile, escapeHtml(msg.filePath));
		case 'worktreeRemove':
			return msg.force ? formatStr(strings.riskWorktreeRemoveForce, escapeHtml(msg.path)) : null;
		case 'submoduleDeinit':
			return msg.force ? formatStr(strings.riskSubmoduleDeinitForce, escapeHtml(msg.submodulePath)) : null;
		case 'submoduleRemove':
			return formatStr(strings.riskSubmoduleRemove, escapeHtml(msg.submodulePath));
		case 'createBranch':
			return msg.force ? formatStr(strings.riskCreateBranchForce, escapeHtml(msg.branchName)) : null;
		case 'addTag':
			return msg.force ? formatStr(strings.riskAddTagForce, escapeHtml(msg.tagName)) : null;
		case 'deleteTag':
			return msg.deleteOnRemote !== null ? formatStr(strings.riskDeleteTagRemote, escapeHtml(msg.tagName), escapeHtml(msg.deleteOnRemote)) : null;
		case 'abortOperation':
			return strings.riskAbortOperation;
		case 'clearStashes':
			return strings.clearAllStashesConfirm;
		default:
			return null;
	}
}

let pendingActionLabel: string | null = null;

/**
 * Mark requests whose host-side `LossWarning` covers the exact same hazard already confirmed
 * in the webview's `getDataLossRisk` dialog so the user is never shown the mascot warning twice
 * for one action. (`createBranch` is excluded: its webview risk is `force` replacing a branch,
 * while its host risk is `checkout` stranding detached-HEAD commits.)
 */
function markConfirmedIfCoveredByWebviewRisk(msg: GG.RequestMessage): GG.RequestMessage {
	switch (msg.command) {
		case 'pushBranch':
		case 'resetToCommit':
		case 'fetchIntoLocalBranch':
			return { ...msg, confirmed: true };
		default:
			return msg;
	}
}

function runAction(msg: GG.RequestMessage, action: string) {
	if (initialState.config.confirmDataLoss) {
		const risk = getDataLossRisk(msg);
		if (risk !== null) {
			dialog.showDataLossWarning(risk, () => {
				pendingActionLabel = action;
				dialog.showActionRunning(action);
				sendMessage(markConfirmedIfCoveredByWebviewRisk(msg));
			});
			return;
		}
	}
	pendingActionLabel = action;
	dialog.showActionRunning(action);
	sendMessage(msg);
}

function getBranchLabels(heads: ReadonlyArray<string>, remotes: ReadonlyArray<GG.GitCommitRemote>) {
	let headLabels: { name: string; remotes: string[] }[] = [], headLookup: { [name: string]: number } = {}, remoteLabels: ReadonlyArray<GG.GitCommitRemote>;
	for (let i = 0; i < heads.length; i++) {
		headLabels.push({ name: heads[i], remotes: [] });
		headLookup[heads[i]] = i;
	}
	if (initialState.config.referenceLabels.combineLocalAndRemoteBranchLabels) {
		let remainingRemoteLabels = [];
		for (let i = 0; i < remotes.length; i++) {
			if (remotes[i].remote !== null) { // If the remote of the remote branch ref is known
				let branchName = remotes[i].name.substring(remotes[i].remote!.length + 1);
				if (typeof headLookup[branchName] === 'number') {
					headLabels[headLookup[branchName]].remotes.push(remotes[i].remote!);
					continue;
				}
			}
			remainingRemoteLabels.push(remotes[i]);
		}
		remoteLabels = remainingRemoteLabels;
	} else {
		remoteLabels = remotes;
	}
	return { heads: headLabels, remotes: remoteLabels };
}

function findCommitElemWithId(id: number | null) {
	if (id === null) return null;
	// Use an attribute selector (backed by the browser's query engine) instead of scanning every
	// commit row: with many loaded commits this lookup runs on every vertex hover / interaction
	return document.querySelector('tr.commit[data-id="' + id.toString() + '"]') as HTMLElement | null;
}

/** Whether two pull request indexes (keyed by the commit each request points at) carry the same requests. */
function pullRequestMapsEqual(a: { [hash: string]: GG.PullRequestInfo }, b: { [hash: string]: GG.PullRequestInfo }) {
	const aHashes = Object.keys(a), bHashes = Object.keys(b);
	return aHashes.length === bHashes.length && aHashes.every((hash) => {
		const x = a[hash], y = b[hash];
		// every field, not only the badge's: the details dialog reads the map too, and must not
		// keep showing a stale description, author or branches after the request was updated
		return typeof y !== 'undefined' && x.number === y.number && x.state === y.state && x.title === y.title &&
			x.author === y.author && x.url === y.url && x.sourceBranch === y.sourceBranch && x.targetBranch === y.targetBranch && x.body === y.body;
	});
}

function generateSignatureHtml(signature: GG.GitSignature) {
	const status: GG.GitSignatureStatus = signature.status;
	const tooltip = getGitSignatureStatusDescription(status) + strings.signatureDescColon
		+ strings.signatureSignedBy + (signature.signer !== '' ? signature.signer : strings.signatureUnknown)
		+ strings.signatureGpgKeyIdPrefix + (signature.key !== '' ? signature.key : strings.signatureUnknown) + strings.signatureGpgKeyIdSuffix;
	return '<span ' + helpTooltipAttrs(tooltip, 'signatureInfo ' + status) + '>'
		+ (status === GG.GitSignatureStatus.GoodAndValid
			? SVG_ICONS.passed
			: status === GG.GitSignatureStatus.Bad
				? SVG_ICONS.failed
				: SVG_ICONS.inconclusive)
		+ '</span>';
}

function closeDialogAndContextMenu() {
	if (dialog.isOpen()) dialog.close();
	if (contextMenu.isOpen()) contextMenu.close();
}
