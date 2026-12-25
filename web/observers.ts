/* Observers (DOM wiring: resize, scroll, keyboard, urls, table events, resizable table/columns) */

function observeWindowSizeChanges(view: GitGraphView) {

	// Track the view element's own size, not the browser window's: the webview is resized by its
	// host (a VS Code split or sidebar moving, another editor group resizing) without the window
	// itself changing, and only a change of the view's size affects the layout.
	let viewWidth = view.viewElem.clientWidth, viewHeight = view.viewElem.clientHeight, resizeRafId: number | null = null;

	window.addEventListener('resize', () => {

		// Coalesce bursts of resize events into a single render per animation frame: with many

		// loaded commits, each renderGraph call rebuilds the entire SVG graph

		if (resizeRafId !== null) cancelAnimationFrame(resizeRafId);

		resizeRafId = requestAnimationFrame(() => {

			resizeRafId = null;

			// A resize that crossed the narrow window (mobileAdaptation) breakpoint changes which
			// columns are rendered: re-render so the Date/Author/Commit columns appear or disappear
			view.updateNarrowWindowLayout();

			// The visible row count of a windowed render derives from the view height, so a resize
			// must recompute the window (otherwise rows below the old window end are missing until
			// the user scrolls)

			view.updateVirtualWindow();

			if (viewWidth === view.viewElem.clientWidth && viewHeight === view.viewElem.clientHeight) {

				view.renderGraph();

			} else {

				viewWidth = view.viewElem.clientWidth;

				viewHeight = view.viewElem.clientHeight;

				// The view was resized: recompute the automatic graph column layout so that the

				// graph width limit tracks the new view size, re-draw the graph for it, and keep a

				// docked Commit Details View clamped to the new view height

				applyGraphColumnAutoLayout(view);

				view.renderGraph();

				const cdvElem = document.getElementById('cdv');

				if (viewHeight > 0 && window.innerHeight > 0 && view.expandedCommit !== null && isCdvDocked(view) && cdvElem !== null) setCdvHeight(view, cdvElem, true);

			}

		});

	});

}


function applyGraphColumnAutoLayout(view: GitGraphView) {

	if (typeof view.currentRepo === 'undefined' || view.tableElem.className.indexOf('autoLayout') === -1) return; // only the automatic layout depends on the view width

	// A hidden view (a background tab) measures every size as 0: deriving column padding from it
	// would collapse the graph column, so leave the layout untouched until the view is measured.
	if (view.viewElem.clientWidth <= 0) return;



	// Only the Graph column header is needed here: look it up directly by id (its class-based
	// collection is scanned separately - and more expensively, on a large table - by makeTableResizable).
	const graphColElem = document.getElementById('tableHeaderGraphCol');

	if (graphColElem === null) return;



	// Reset any padding this function applied on a previous call before measuring: otherwise
	// colWidth reflects that stale, JS-inflated padding instead of the column's base CSS
	// padding, and deriving new padding from it makes the graph column width oscillate between
	// calls while the window is being resized.
	graphColElem.style.padding = '';

	let colWidth = graphColElem.offsetWidth, graphWidth = view.graph.getContentWidth();

	let maxWidth = Math.round(view.viewElem.clientWidth * 0.333);

	if (Math.max(graphWidth, colWidth) > maxWidth) {

		view.graph.limitMaxWidth(maxWidth);

		graphWidth = maxWidth;

		view.tableElem.className = 'autoLayout limitGraphWidth';

		view.tableElem.style.setProperty(CSS_PROP_LIMIT_GRAPH_WIDTH, maxWidth + 'px');

	} else {

		view.graph.limitMaxWidth(-1);

		view.tableElem.className = 'autoLayout';

		view.tableElem.style.removeProperty(CSS_PROP_LIMIT_GRAPH_WIDTH);

	}



	// The mobile layout has no column header text to fit, so a single-lane graph keeps its own width
	const minWidth = view.isMobileLayout() ? 32 : 64;

	if (colWidth < Math.max(graphWidth, minWidth)) {

		graphColElem.style.padding = '6px ' + Math.floor((Math.max(graphWidth, minWidth) - (colWidth - COLUMN_LEFT_RIGHT_PADDING)) / 2) + 'px';

	} else {

		graphColElem.style.padding = '';

	}

}


/**
 * Touch screens have no right click: in the mobile layout a long press - one finger held still for
 * LONG_PRESS_MS - dispatches a `contextmenu` event at the pressed element, so every context menu
 * the view offers (commits, refs, files, the column headers) opens from a long press exactly as it
 * does from a right click, and the mobile stylesheet shows it as a bottom action sheet.
 *
 * Mobile browsers differ: Android raises its own `contextmenu` for a long press (possibly before
 * this timer), iOS Safari never does. Whichever comes first wins and the other is suppressed, and
 * the click the browser would deliver when the finger lifts is cancelled, so a long press never
 * also opens the Commit Details View (or taps the action sheet item under the finger).
 */
function observeLongPress(view: GitGraphView) {
	const LONG_PRESS_MS = 500, MOVE_TOLERANCE_PX = 10;
	let timer: number | null = null, touchActive = false, menuOpened = false, startX = 0, startY = 0, target: Element | null = null;

	const cancelTimer = () => {
		if (timer !== null) {
			clearTimeout(timer);
			timer = null;
		}
	};

	document.addEventListener('touchstart', (e: TouchEvent) => {
		cancelTimer();
		touchActive = true;
		menuOpened = false;
		if (!view.isMobileLayout() || e.touches.length !== 1) return;
		if (e.target instanceof Element && e.target.closest('#fastScroller') !== null) return; // holding the scroller still is not a long press
		startX = e.touches[0].clientX;
		startY = e.touches[0].clientY;
		// Touch targets can be text nodes: normalise to the enclosing element, so the dispatched
		// contextmenu event always reaches the view's handlers with an Element target (they all
		// cast e.target to Element)
		target = e.target instanceof Element ? e.target : (e.target !== null ? (<Node>e.target).parentElement : null);
		timer = window.setTimeout(() => {
			timer = null;
			if (!touchActive || target === null || !target.isConnected) return;
			menuOpened = true;
			target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: startX, clientY: startY, screenX: startX, screenY: startY }));
		}, LONG_PRESS_MS);
	}, { passive: true });

	document.addEventListener('touchmove', (e: TouchEvent) => {
		// Scrolling (or any drag) is not a long press
		if (timer === null || e.touches.length === 0) return;
		if (Math.abs(e.touches[0].clientX - startX) > MOVE_TOLERANCE_PX || Math.abs(e.touches[0].clientY - startY) > MOVE_TOLERANCE_PX) cancelTimer();
	}, { passive: true });

	const endTouch = (e: TouchEvent) => {
		cancelTimer();
		touchActive = false;
		target = null;
		// The menu opened while the finger was down: the click this touch would turn into must not
		// select the row or the action sheet item that is now under the finger
		if (menuOpened && e.cancelable) e.preventDefault();
	};
	document.addEventListener('touchend', endTouch, { passive: false });
	document.addEventListener('touchcancel', endTouch, { passive: false });

	document.addEventListener('contextmenu', (e: MouseEvent) => {
		if (!e.isTrusted || !touchActive) return; // a right click, or the event dispatched above
		if (menuOpened) {
			// The browser's own long press menu, after this one already opened the view's
			e.preventDefault();
			e.stopImmediatePropagation();
		} else {
			// The browser raised it first: let it through to the view's handlers, and drop the timer
			cancelTimer();
			menuOpened = true;
		}
	}, true);
}


/**
 * The mobile layout's fast scroller: flicking through tens of thousands of commits a screen at a
 * time is hopeless on a phone, so - as in a phone's contacts or photos app - a thumb appears on the
 * right edge while the list scrolls, and dragging it maps its position straight onto the scroll
 * range. While dragging, a bubble beside it names the day of the commit at the top of the screen
 * and its position in the list. Only offered when the list is at least MIN_PAGES screens long; the
 * windowed rendering keeps every jump cheap (only the rows around the new position are built).
 */
function observeFastScroller(view: GitGraphView) {
	const MIN_PAGES = 6, HIDE_AFTER_MS = 1500, THUMB_HEIGHT = 44, EDGE_GAP = 8;
	const scroller = document.createElement('div');
	scroller.id = 'fastScroller';
	scroller.innerHTML = '<div id="fastScrollerBubble"></div><div id="fastScrollerThumb"></div>';
	document.body.appendChild(scroller);
	const thumb = <HTMLElement>scroller.lastChild, bubble = <HTMLElement>scroller.firstChild;
	let hideTimer: number | null = null, dragging = false, grabOffset = 0;

	const enabled = () => view.isMobileLayout() && view.viewElem.scrollHeight > MIN_PAGES * view.viewElem.clientHeight;
	// The track runs from below the sticky app bar to the bottom of the view
	const track = () => {
		const headerHeight = view.getStickyHeaderHeight();
		const top = view.viewElem.getBoundingClientRect().top + headerHeight + EDGE_GAP;
		return { top: top, length: Math.max(1, view.viewElem.clientHeight - headerHeight - THUMB_HEIGHT - 2 * EDGE_GAP), max: Math.max(1, view.viewElem.scrollHeight - view.viewElem.clientHeight) };
	};
	const place = () => {
		const t = track();
		const y = t.top + Math.min(1, view.viewElem.scrollTop / t.max) * t.length;
		thumb.style.transform = 'translateY(' + y + 'px)';
		bubble.style.transform = 'translateY(' + (y + THUMB_HEIGHT / 2) + 'px) translateY(-50%)';
	};
	const updateBubble = () => {
		const index = view.getTopVisibleCommitIndex();
		if (index < 0) return;
		const commit = view.commits[index];
		bubble.innerHTML = '<span class="fastScrollerDate">' + (commit.hash === UNCOMMITTED ? strings.mobileUncommittedTitle : formatDayDate(commit.date, true)) + '</span>' +
			'<span class="fastScrollerPos">' + formatStr(strings.mobileCommitPosition, (index + 1).toLocaleString(), view.commits.length.toLocaleString()) + '</span>';
	};
	const scheduleHide = () => {
		if (hideTimer !== null) clearTimeout(hideTimer);
		hideTimer = window.setTimeout(() => {
			hideTimer = null;
			if (!dragging) scroller.classList.remove('visible');
		}, HIDE_AFTER_MS);
	};

	view.viewElem.addEventListener('scroll', () => {
		if (!enabled()) {
			scroller.classList.remove('visible');
			return;
		}
		place();
		if (dragging) updateBubble();
		scroller.classList.add('visible');
		scheduleHide();
	}, { passive: true });

	thumb.addEventListener('pointerdown', (e: PointerEvent) => {
		if (!scroller.classList.contains('visible') || !enabled()) return;
		e.preventDefault();
		e.stopPropagation();
		dragging = true;
		grabOffset = e.clientY - thumb.getBoundingClientRect().top;
		if (thumb.setPointerCapture) thumb.setPointerCapture(e.pointerId);
		scroller.classList.add('dragging');
		updateBubble();
	});
	thumb.addEventListener('pointermove', (e: PointerEvent) => {
		if (!dragging) return;
		e.preventDefault();
		const t = track();
		const offset = Math.min(t.length, Math.max(0, e.clientY - grabOffset - t.top));
		view.viewElem.scrollTop = Math.round(offset / t.length * t.max);
	});
	const endDrag = () => {
		if (!dragging) return;
		dragging = false;
		scroller.classList.remove('dragging');
		scheduleHide();
	};
	thumb.addEventListener('pointerup', endDrag);
	thumb.addEventListener('pointercancel', endDrag);
	// The thumb's own taps must not reach the table (or the document listener closing menus)
	scroller.addEventListener('click', (e) => e.stopPropagation());
}


function observeWebviewStyleChanges(view: GitGraphView) {

	let fontFamily = getVSCodeStyle(CSS_PROP_FONT_FAMILY),

		editorFontFamily = getVSCodeStyle(CSS_PROP_EDITOR_FONT_FAMILY),

		findMatchColour = getVSCodeStyle(CSS_PROP_FIND_MATCH_HIGHLIGHT_BACKGROUND),

		selectionBackgroundColor = !!getVSCodeStyle(CSS_PROP_SELECTION_BACKGROUND);



	const setFlashColour = (colour: string) => {

		document.body.style.setProperty('--git-graph-flashPrimary', modifyColourOpacity(colour, 0.7));

		document.body.style.setProperty('--git-graph-flashSecondary', modifyColourOpacity(colour, 0.5));

	};

	const setSelectionBackgroundColorExists = () => {

		alterClass(document.body, 'selection-background-color-exists', selectionBackgroundColor);

	};



	view.findWidget.setColour(findMatchColour);

	setFlashColour(findMatchColour);

	setSelectionBackgroundColorExists();



	(new MutationObserver(() => {

		let ff = getVSCodeStyle(CSS_PROP_FONT_FAMILY),

			eff = getVSCodeStyle(CSS_PROP_EDITOR_FONT_FAMILY),

			fmc = getVSCodeStyle(CSS_PROP_FIND_MATCH_HIGHLIGHT_BACKGROUND),

			sbc = !!getVSCodeStyle(CSS_PROP_SELECTION_BACKGROUND);



		if (ff !== fontFamily || eff !== editorFontFamily) {

			fontFamily = ff;

			editorFontFamily = eff;

			view.repoDropdown.refresh();

			view.branchDropdown.refresh();

			view.authorDropdown.refresh();



		}

		if (fmc !== findMatchColour) {

			findMatchColour = fmc;

			view.findWidget.setColour(findMatchColour);

			setFlashColour(findMatchColour);

		}

		if (selectionBackgroundColor !== sbc) {

			selectionBackgroundColor = sbc;

			setSelectionBackgroundColorExists();

		}

	})).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });

}


function observeViewScroll(view: GitGraphView) {

	let timeout: number | null = null;

	let virtualRafId: number | null = null;

	view.viewElem.addEventListener('scroll', () => {

		const scrollTop = view.viewElem.scrollTop;

		// Track the scroll velocity for the windowed render's direction-aware lead (see
		// GitGraphView.getScrollLeadRows)
		view.recordScrollMotion(scrollTop);

		// Windowed rendering: re-render the visible commit rows (and the graph vertices) around the
		// new scroll position, coalesced into one update per animation frame
		if (view.viewportOutsideRenderedWindow()) {
			// A jump already carried the viewport past the rendered rows (a fast fling, a scrollbar
			// drag): the browser paints the newly exposed region from the DOM as it is, so the rows
			// must exist NOW - waiting for the next animation frame paints the empty spacers first
			// (the "unloaded content" flash of a fast scroll)
			if (virtualRafId !== null) {
				cancelAnimationFrame(virtualRafId);
				virtualRafId = null;
			}
			view.updateVirtualWindow();
		}
		if (virtualRafId !== null) cancelAnimationFrame(virtualRafId);
		virtualRafId = requestAnimationFrame(() => {
			virtualRafId = null;
			view.updateVirtualWindow();
		});

		if (view.config.loadMoreCommitsAutomatically && view.moreCommitsAvailable && !view.currentRepoRefreshState.inProgress) {

			const viewHeight = view.viewElem.clientHeight, contentHeight = view.viewElem.scrollHeight;

			if (scrollTop > 0 && viewHeight > 0 && contentHeight > 0 && (scrollTop + viewHeight) >= contentHeight - 25) {

				// If the user has scrolled such that the bottom of the visible view is within 25px of the end of the content, load more commits.

				view.loadMoreCommits();

			}

		}



		if (timeout !== null) clearTimeout(timeout);

		timeout = window.setTimeout(() => {

			view.scrollTop = scrollTop;

			view.saveState();

			timeout = null;

		}, 250);

	});

}


function observeKeyboardEvents(view: GitGraphView) {

	document.addEventListener('keydown', (e) => {

		if (contextMenu.isOpen()) {

			if (e.key === 'Escape') {

				contextMenu.close();

				handledEvent(e);

			}

		} else if (dialog.isOpen()) {

			if (e.key === 'Escape') {

				dialog.close();

				handledEvent(e);

			} else if (e.keyCode ? e.keyCode === 13 : e.key === 'Enter') {

				if (e.isComposing || e.keyCode === 229) return;

				// Use keyCode === 13 to detect 'Enter' events if available (for compatibility with IME Keyboards used by Chinese / Japanese / Korean users)

				const target = <HTMLElement>e.target;

				if (target && target.tagName === 'TEXTAREA' && !e.ctrlKey && !e.metaKey) {

					// Let Enter insert a newline in multi-line inputs; require Ctrl/Cmd+Enter to submit from a textarea

					return;

				}

				if (target && target.id === 'dialogSecondaryAction') {

					// The Cancel / secondary action button is focused: activate it, don't submit the primary action

					target.click();

				} else {

					dialog.submit();

				}

				handledEvent(e);

			} else if (e.key === ' ' && (<HTMLElement>e.target).getAttribute('role') === 'button') {

				// Space activates a focused dialog button (divs don't get this behaviour natively, and would otherwise scroll the page)

				(<HTMLElement>e.target).click();

				handledEvent(e);

			}

		} else if (view.expandedCommit !== null && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {

			// Leave the arrow keys to the focused control (a text input's caret, a select's
			// options), an open dropdown, or a visible slide-down widget - never navigate commits
			// underneath them.
			const activeElem = document.activeElement;
			if ((activeElem !== null && (activeElem.tagName === 'INPUT' || activeElem.tagName === 'TEXTAREA' || activeElem.tagName === 'SELECT'))
				|| view.repoDropdown.isOpen() || view.branchDropdown.isOpen() || view.authorDropdown.isOpen()
				|| view.settingsWidget.isVisible() || view.statisticsView.isVisible() || view.reflogView.isVisible() || view.worktreeDialog.isVisible() || view.submoduleDialog.isVisible()) {
				return;
			}

			const curHashIndex = view.commitLookup[view.expandedCommit.commitHash];
			if (typeof curHashIndex !== 'number') return;

			let newHashIndex = -1;



			if (e.ctrlKey || e.metaKey) {

				// Up / Down navigates according to the order of commits on the branch

				if (e.shiftKey) {

					// Follow commits on alternative branches when possible

					if (e.key === 'ArrowUp') {

						newHashIndex = view.graph.getAlternativeChildIndex(curHashIndex);

					} else if (e.key === 'ArrowDown') {

						newHashIndex = view.graph.getAlternativeParentIndex(curHashIndex);

					}

				} else {

					// Follow commits on the same branch

					if (e.key === 'ArrowUp') {

						newHashIndex = view.graph.getFirstChildIndex(curHashIndex);

					} else if (e.key === 'ArrowDown') {

						newHashIndex = view.graph.getFirstParentIndex(curHashIndex);

					}

				}

			} else {

				// Up / Down navigates according to the order of commits in the table

				if (e.key === 'ArrowUp' && curHashIndex > 0) {

					newHashIndex = curHashIndex - 1;

				} else if (e.key === 'ArrowDown' && curHashIndex < view.commits.length - 1) {

					newHashIndex = curHashIndex + 1;

				}

			}



			if (newHashIndex > -1) {

				handledEvent(e);

				// Bring the target row into the rendered window first: under windowed rendering the
				// row may not exist in the DOM yet, and resolving it first would silently drop the
				// navigation (the same scroll-first order the loadViewTo resume paths use)
				view.scrollToCommit(view.commits[newHashIndex].hash, false);

				const elem = findCommitElemWithId(newHashIndex);

				if (elem !== null) loadCommitDetails(view, elem);

			}

		} else if (e.key && (e.ctrlKey || e.metaKey) && !e.altKey) {

			// Do not hijack shortcuts while typing in an input, textarea, or select (e.g. Find Widget or Settings inputs)
			const activeElem = document.activeElement;
			if (activeElem !== null && (activeElem.tagName === 'INPUT' || activeElem.tagName === 'TEXTAREA' || activeElem.tagName === 'SELECT')) {
				return;
			}

			// AltGr is reported as Ctrl+Alt on Windows: a Ctrl+Alt keypress is a character
			// AltGr produces, never a shortcut, so ignore it here (a real shortcut never needs Alt).

			const key = e.key.toLowerCase(), keybindings = view.config.keybindings;

			if (key === keybindings.scrollToStash) {

				view.scrollToStash(!e.shiftKey);

				handledEvent(e);

			} else if (!e.shiftKey) {

				if (key === keybindings.refresh) {

					// Behave exactly like a click on the refresh button: hold the reading position
					// across the hard refresh, and re-query the pull request states (prStatusRepos
					// is a one-shot cache per repository)
					view.capturePendingViewportAnchor();
					view.prStatusRepos.delete(view.currentRepo);
					view.refresh(true, true);

					handledEvent(e);

				} else if (key === keybindings.find) {

					view.findWidget.show(true);

					handledEvent(e);

				} else if (key === keybindings.scrollToHead && view.commitHead !== null) {

					view.scrollToCommit(view.commitHead, true, true);

					handledEvent(e);

				}

			}

		} else if (e.key === 'Escape') {

			if (view.repoDropdown.isOpen()) {

				view.repoDropdown.close();

				handledEvent(e);

			} else if (view.branchDropdown.isOpen()) {

				view.branchDropdown.close();

				handledEvent(e);

			} else if (view.authorDropdown.isOpen()) {

				view.authorDropdown.close();

				handledEvent(e);

			} else if (view.settingsWidget.isVisible()) {

				view.settingsWidget.close();

				handledEvent(e);

			} else if (view.findWidget.isVisible()) {

				view.findWidget.close();

				handledEvent(e);

			} else if (view.reflogView.isVisible()) {

				view.reflogView.close();

				handledEvent(e);

			} else if (view.worktreeDialog.isVisible()) {

				view.worktreeDialog.close();

				handledEvent(e);

			} else if (view.submoduleDialog.isVisible()) {

				view.submoduleDialog.close();

				handledEvent(e);

			} else if (view.statisticsView.isVisible()) {

				view.statisticsView.close();

				handledEvent(e);

			} else if (view.expandedCommit !== null) {

				closeCommitDetails(view, true);

				handledEvent(e);

			}

		}

	});

}


function observeUrls(view: GitGraphView) {

	const followInternalLink = (e: MouseEvent) => {

		const urlElem = e.target !== null ? <HTMLElement | null>(<Element>e.target).closest('.' + CLASS_INTERNAL_URL) : null;
		if (urlElem !== null) {

			const value = urlElem.dataset.value!;

			switch (urlElem.dataset.type!) {
				case 'commit':

					if (typeof view.commitLookup[value] === 'number' && (view.expandedCommit === null || view.expandedCommit.commitHash !== value || view.expandedCommit.compareWithHash !== null)) {

						// Bring the target row into the rendered window before resolving it - under
						// windowed rendering an off-window commit has no element yet (see also the
						// keyboard navigation above)
						view.scrollToCommit(value, false);

						const elem = findCommitElemWithId(view.commitLookup[value]);

						if (elem !== null) loadCommitDetails(view, elem);

					}

					break;
			}

		}

	};



	document.body.addEventListener('click', followInternalLink);



	document.body.addEventListener('contextmenu', (e: MouseEvent) => {

		if (e.target === null) return;

		const eventTarget = <Element>e.target;



		const externalUrlElem = <HTMLAnchorElement | null>eventTarget.closest('.' + CLASS_EXTERNAL_URL);
		const internalUrlElem = <HTMLElement | null>eventTarget.closest('.' + CLASS_INTERNAL_URL);
		const isExternalUrl = externalUrlElem !== null, isInternalUrl = internalUrlElem !== null;

		if (isExternalUrl || isInternalUrl) {

			const urlElem: HTMLElement = externalUrlElem !== null ? externalUrlElem : internalUrlElem!;
			const viewElem: HTMLElement | null = eventTarget.closest('#view');

			let eventElem: HTMLElement | null;



			let target: (ContextMenuTarget & CommitTarget) | RepoTarget, isInDialog = false;

			if (view.expandedCommit !== null && eventTarget.closest('#cdv') !== null) {

				// URL is in the Commit Details View

				target = {

					type: TargetType.CommitDetailsView,

					hash: view.expandedCommit.commitHash,

					index: view.commitLookup[view.expandedCommit.commitHash],

					elem: urlElem

				};

				closeCdvContextMenuIfOpen(view.expandedCommit);

				view.expandedCommit.contextMenuOpen.summary = true;

			} else if ((eventElem = eventTarget.closest('.commit')) !== null) {

				// URL is in the Commits

				const commit = view.getCommitOfElem(eventElem);

				if (commit === null) return;

				target = {

					type: TargetType.Commit,

					hash: commit.hash,

					index: parseInt(eventElem.dataset.id!),

					elem: urlElem

				};

			} else {

				// URL is in a dialog

				target = {

					type: TargetType.Repo

				};

				isInDialog = true;

			}



			handledEvent(e);

			contextMenu.show([

				[

					{

						title: strings.menuOpenUrl,

						visible: isExternalUrl,

						onClick: () => {

							sendMessage({ command: 'openExternalUrl', url: externalUrlElem!.href });

						}

					},

					{

						title: strings.menuFollowInternalLink,

						visible: isInternalUrl,

						onClick: () => followInternalLink(e)

					},

					{

						title: strings.menuCopyUrl,

						visible: isExternalUrl,

						onClick: () => {

							sendMessage({ command: 'copyToClipboard', type: strings.copyTypeExternalUrl, data: externalUrlElem!.href });

						}

					}

				]

			], false, target, e, viewElem || document.body, () => {

				if (target.type === TargetType.CommitDetailsView && view.expandedCommit !== null) {

					view.expandedCommit.contextMenuOpen.summary = false;

				}

			}, isInDialog ? 'dialogContextMenu' : null);

		}

	});

}


function observeTableEvents(view: GitGraphView) {



	// Register Click Event Handler

	view.tableElem.addEventListener('click', (e: MouseEvent) => {

		if (e.target === null) return;

		const eventTarget = <Element>e.target;

		if (isUrlElem(eventTarget)) return;

		let eventElem: HTMLElement | null;



		if ((eventElem = eventTarget.closest('.openChangesBtn')) !== null) {

			// The "Open Changes" button at the end of the description was clicked: open the commit's
			// changes (diffed against its first parent) in a Commit Comparison View tab

			e.stopPropagation();

			if (contextMenu.isOpen()) {

				contextMenu.close();

			}

			const commitElem = <HTMLElement | null>eventTarget.closest('.commit');

			const commit = commitElem !== null ? view.getCommitOfElem(commitElem) : null;

			if (commit !== null && commit.parents.length > 0) {

				view.openCompareTab(commit.hash, commit.parents[0], true);

			}

			return;

		} else if ((eventElem = eventTarget.closest('.gitRef')) !== null) {

			// .gitRef was clicked

			e.stopPropagation();

			if (contextMenu.isOpen()) {

				contextMenu.close();

			}

			if (eventElem.classList.contains(CLASS_REF_GERRIT)) {

				// The Gerrit change badge was clicked: show the review information of the change

				showGerritReviewInfo(view, eventElem.dataset.hash!);

				return;

			}

			if (eventElem.classList.contains('pr')) {

				// The pull request badge was clicked: show the details of the request

				showPullRequestDetails(view, eventElem.dataset.hash!);

				return;

			}

		} else if ((eventElem = eventTarget.closest('.commit')) !== null) {

			// .commit was clicked

			if (view.expandedCommit !== null) {

				const commit = view.getCommitOfElem(eventElem);

				if (commit === null) return;



				if (view.expandedCommit.commitHash === commit.hash) {

					closeCommitDetails(view, true);

				} else if ((<MouseEvent>e).ctrlKey || (<MouseEvent>e).metaKey) {

					if (view.expandedCommit.compareWithHash === commit.hash) {

						closeCommitComparison(view, true);

					} else {

						view.openCompareTab(view.expandedCommit.commitHash, commit.hash);

					}

				} else {

					loadCommitDetails(view, eventElem);

				}

			} else {

				loadCommitDetails(view, eventElem);

			}

		}

	});



	// Register Double Click Event Handler

	view.tableElem.addEventListener('dblclick', (e: MouseEvent) => {

		if (e.target === null) return;

		const eventTarget = <Element>e.target;

		if (isUrlElem(eventTarget)) return;

		let eventElem: HTMLElement | null;



		if ((eventElem = eventTarget.closest('.gitRef')) !== null) {

			// .gitRef was double clicked

			e.stopPropagation();

			closeDialogAndContextMenu();

			const commitElem = <HTMLElement>eventElem.closest('.commit')!;

			const commit = view.getCommitOfElem(commitElem);

			if (commit === null) return;

			if (eventElem.classList.contains(CLASS_REF_GERRIT)) return; // the Gerrit badge has no double click action

			if (eventElem.classList.contains('pr')) return; // the pull request badge has no double click action



			if (eventElem.classList.contains(CLASS_REF_HEAD) || eventElem.classList.contains(CLASS_REF_REMOTE)) {

				let sourceElem = <HTMLElement>eventElem.children[1];

				// The click may have landed inside the combined remote label (e.g. on a find-highlight
				// span wrapping part of the name): resolve the label through the DOM tree instead of
				// requiring the deepest event target to be the label itself
				const remoteHeadElem = <HTMLElement | null>eventTarget.closest('.gitRefHeadRemote');

				let refName = eventElem.dataset.name!, isHead = eventElem.classList.contains(CLASS_REF_HEAD), isRemoteCombinedWithHead = remoteHeadElem !== null;

				if (isHead && remoteHeadElem !== null) {

					refName = remoteHeadElem.dataset.fullref!;

					sourceElem = remoteHeadElem;

					isHead = false;

				}



				const target: ContextMenuTarget & DialogTarget & RefTarget = {

					type: TargetType.Ref,

					hash: commit.hash,

					index: parseInt(commitElem.dataset.id!),

					ref: refName,

					elem: sourceElem

				};



				checkoutBranchAction(view, refName, isHead ? null : (isRemoteCombinedWithHead ? remoteHeadElem! : eventElem).dataset.remote!, null, target);

			}

		}

	});



	// Register ContextMenu Event Handler

	view.tableElem.addEventListener('contextmenu', (e: Event) => {

		if (e.target === null) return;

		const eventTarget = <Element>e.target;

		if (isUrlElem(eventTarget)) return;

		let eventElem: HTMLElement | null;



		if ((eventElem = eventTarget.closest('.gitRef')) !== null) {

			// .gitRef was right clicked

			handledEvent(e);

			const commitElem = <HTMLElement>eventElem.closest('.commit')!;

			const commit = view.getCommitOfElem(commitElem);

			if (commit === null) return;

			if (eventElem.classList.contains(CLASS_REF_GERRIT)) return; // the Gerrit badge has no context menu

			// The pull request badge has no context menu either (it is not a ref: without this
			// guard it would fall through to the remote branch actions below, which would act on
			// the badge's label as if it were a remote-tracking branch name)
			if (eventElem.classList.contains('pr')) return;



			const target: ContextMenuTarget & DialogTarget & RefTarget = {

				type: TargetType.Ref,

				hash: commit.hash,

				index: parseInt(commitElem.dataset.id!),

				ref: eventElem.dataset.name!,

				elem: <HTMLElement>eventElem.children[1]

			};



			let actions: ContextMenuActions;

			if (eventElem.classList.contains(CLASS_REF_STASH)) {

				actions = getStashContextMenuActions(view, target);

			} else if (eventElem.classList.contains(CLASS_REF_TAG)) {

				actions = getTagContextMenuActions(view, eventElem.dataset.tagtype === 'annotated', target);

			} else {

				// Resolve the combined remote label through the DOM tree: a click inside one of its
				// descendants (a find-highlight span) must still be recognised as the label
				const remoteHeadElem = <HTMLElement | null>eventTarget.closest('.gitRefHeadRemote');

				let isHead = eventElem.classList.contains(CLASS_REF_HEAD), isRemoteCombinedWithHead = remoteHeadElem !== null;

				if (isHead && remoteHeadElem !== null) {

					target.ref = remoteHeadElem.dataset.fullref!;

					target.elem = remoteHeadElem;

					isHead = false;

				}

				if (isHead) {

					actions = getBranchContextMenuActions(view, target);

				} else {

					const remote = (isRemoteCombinedWithHead ? remoteHeadElem! : eventElem).dataset.remote!;

					actions = getRemoteBranchContextMenuActions(view, remote, target);

				}

			}



			contextMenu.show(actions, false, target, <MouseEvent>e, view.viewElem);



		} else if ((eventElem = eventTarget.closest('.commit')) !== null) {

			// .commit was right clicked

			handledEvent(e);

			const commit = view.getCommitOfElem(eventElem);

			if (commit === null) return;



			const target: ContextMenuTarget & DialogTarget & CommitTarget = {

				type: TargetType.Commit,

				hash: commit.hash,

				index: parseInt(eventElem.dataset.id!),

				elem: eventElem

			};



			let actions: ContextMenuActions;

			if (commit.hash === UNCOMMITTED) {

				actions = getUncommittedChangesContextMenuActions(view, target);

			} else if (commit.stash !== null) {

				target.ref = commit.stash.selector;

				actions = getStashContextMenuActions(view, <RefTarget>target);

			} else {

				actions = getCommitContextMenuActions(view, target);

			}



			contextMenu.show(actions, false, target, <MouseEvent>e, view.viewElem);

		}

	});

}


/* Wiring state of makeTableResizable: the elements and repository its .resizeCol handles and
 * listeners were last attached to (see the comment inside the function). */
let resizableWiredTable: HTMLElement | null = null;
let resizableWiredHeader: HTMLElement | null = null;
let resizableWiredRepo: unknown = undefined;
let resizableAbort: AbortController | null = null;

function makeTableResizable(view: GitGraphView) {

	// Every .tableColHeader element is a direct child of colHeadersElem, so read them from there
	// instead of document.getElementsByClassName: that searches the whole document (every cell of
	// every commit row) for a handful of matches, and - being a live HTMLCollection - would also
	// re-run that document-wide scan on every .length/indexed access below if captured directly.
	let colHeadersElem = document.getElementById('tableColHeaders')!, cols = Array.from(colHeadersElem.children) as HTMLElement[];

	let columnWidths: GG.ColumnWidth[], mouseX = -1, col = -1, colIndex = -1;

	// Whether the currently pressed resize handle has actually been DRAGGED (the mouse moved
	// while pressing it). The switch from the automatic column layout to a fixed one - and the
	// saving of the widths - must only happen for a real drag, never for a stray click.
	let dragMoved = false;



	const makeTableFixedLayout = () => {

		cols[0].style.width = columnWidths[0] + 'px';

		cols[0].style.padding = '';

		for (let i = 2; i < cols.length; i++) {

			cols[i].style.width = columnWidths[parseInt(cols[i].dataset.col!)] + 'px';

		}

		view.tableElem.className = 'fixedLayout';

		view.tableElem.style.removeProperty(CSS_PROP_LIMIT_GRAPH_WIDTH);

		view.graph.limitMaxWidth(columnWidths[0] + COLUMN_LEFT_RIGHT_PADDING);

	};



	// The resize handles and their listeners are wired ONCE per table/header element and
	// repository - not on every call. The table skeleton and the header row are KEPT across
	// renders (the reconciling render rebuilds neither), so re-running the decoration and the
	// addEventListener calls on every renderTable would stack another pair of .resizeCol handles
	// onto each header cell and another mousedown/contextmenu listener (holding a stale closure
	// over columnWidths) onto the same elements on every refresh. The wiring is redone only when
	// one of its anchors changes: the <table> or header row element was replaced, or the current
	// repository switched (columnWidths are per-repository, and a stale closure would read one
	// repo's widths while writing them into another).
	const tableRootElem = <HTMLElement>view.tableElem.firstElementChild;
	const wiringChanged = resizableWiredTable !== tableRootElem || resizableWiredHeader !== colHeadersElem || resizableWiredRepo !== view.currentRepo;
	let signal: AbortSignal | null = null;
	if (wiringChanged) {
		if (resizableAbort !== null) resizableAbort.abort();
		resizableAbort = new AbortController();
		signal = resizableAbort.signal;
		resizableWiredTable = tableRootElem;
		resizableWiredHeader = colHeadersElem;
		resizableWiredRepo = view.currentRepo;

		for (let i = 0; i < cols.length; i++) {

			let col = parseInt(cols[i].dataset.col!);

			cols[i].innerHTML += (i > 0 ? '<span class="resizeCol left" data-col="' + (col - 1) + '"></span>' : '') + (i < cols.length - 1 ? '<span class="resizeCol right" data-col="' + col + '"></span>' : '');

		}

	}



	let cWidths = view.gitRepos[view.currentRepo].columnWidths;

	if (cWidths === null) { // Initialise auto column layout if it is the first time viewing the repo.

		let defaults = view.config.defaultColumnVisibility;

		columnWidths = [COLUMN_AUTO, COLUMN_AUTO, defaults.date ? COLUMN_AUTO : COLUMN_HIDDEN, defaults.author ? COLUMN_AUTO : COLUMN_HIDDEN, defaults.commit ? COLUMN_AUTO : COLUMN_HIDDEN];

		view.saveColumnWidths(columnWidths);

	} else {

		columnWidths = [cWidths[0], COLUMN_AUTO, cWidths[1], cWidths[2], cWidths[3]];

	}



	if (columnWidths[0] !== COLUMN_AUTO && !view.isMobileLayout()) {

		// Table should have fixed layout

		makeTableFixedLayout();

	} else {

		// Table should have automatic layout (always in the mobile layout: applying the desktop
		// fixed pixel widths to its narrow screen would overflow the columns off screen)

		view.tableElem.className = 'autoLayout';

		applyGraphColumnAutoLayout(view);

	}



	const processResizingColumn: EventListener = (e) => {

		if (col > -1) {

			let mouseEvent = <MouseEvent>e;

			let mouseDeltaX = mouseEvent.clientX - mouseX;

			if (mouseDeltaX === 0) return; // the mouse has not moved (yet): nothing to resize

			if (!dragMoved) {
				dragMoved = true;
				if (view.tableElem.className !== 'fixedLayout') {
					// The drag began on the automatic layout (either unconfigured or because
					// fixed widths were not applied): capture the columns' current rendered widths
					// and switch the table to a fixed layout - but only now, on the first actual
					// movement. Converting on mousedown instead meant that one stray click on a
					// handle (they line every cell boundary of every row, full column height, so
					// they are easy to hit accidentally) permanently froze the column widths: the
					// Graph column never tracked the graph again, and a graph wider than the
					// frozen width was cut off at the column boundary.
					for (let i = 0; i < cols.length; i++) {
						let curCol = parseInt(cols[i].dataset.col!);
						if (curCol !== 1) columnWidths[curCol] = cols[i].clientWidth - COLUMN_LEFT_RIGHT_PADDING;
					}
					makeTableFixedLayout();
				}
			}



			if (col === 0) {

				if (columnWidths[0] + mouseDeltaX < COLUMN_MIN_WIDTH) mouseDeltaX = -columnWidths[0] + COLUMN_MIN_WIDTH;

				if (cols[1].clientWidth - COLUMN_LEFT_RIGHT_PADDING - mouseDeltaX < COLUMN_MIN_WIDTH) mouseDeltaX = cols[1].clientWidth - COLUMN_LEFT_RIGHT_PADDING - COLUMN_MIN_WIDTH;

				columnWidths[0] += mouseDeltaX;

				cols[0].style.width = columnWidths[0] + 'px';

				view.graph.limitMaxWidth(columnWidths[0] + COLUMN_LEFT_RIGHT_PADDING);

			} else {

				let colWidth = col !== 1 ? columnWidths[col] : cols[1].clientWidth - COLUMN_LEFT_RIGHT_PADDING;

				// The right neighbour is the next VISIBLE column: when every column to the right
				// is hidden, the scan must stop at the end of the table — running past it made
				// columnWidths[nextCol] (and cols[colIndex + 1]) undefined, throwing on every
				// mousemove and writing a NaN into the widths. With no neighbour to shrink, the
				// drag only clamps the dragged column to its minimum.
				let nextCol = col + 1;

				while (nextCol < columnWidths.length && columnWidths[nextCol] === COLUMN_HIDDEN) nextCol++;

				const hasRightNeighbour = nextCol < columnWidths.length;

				if (colWidth + mouseDeltaX < COLUMN_MIN_WIDTH) mouseDeltaX = -colWidth + COLUMN_MIN_WIDTH;

				if (hasRightNeighbour && columnWidths[nextCol] - mouseDeltaX < COLUMN_MIN_WIDTH) mouseDeltaX = columnWidths[nextCol] - COLUMN_MIN_WIDTH;

				if (col !== 1) {

					columnWidths[col] += mouseDeltaX;

					cols[colIndex].style.width = columnWidths[col] + 'px';

				}

				if (hasRightNeighbour) {

					columnWidths[nextCol] -= mouseDeltaX;

					cols[colIndex + 1].style.width = columnWidths[nextCol] + 'px';

				}

			}

			mouseX = mouseEvent.clientX;

		}

	};

	const stopResizingColumn: EventListener = () => {

		if (col > -1) {

			let resized = dragMoved;

			col = -1;

			colIndex = -1;

			mouseX = -1;

			dragMoved = false;

			eventOverlay.remove();

			// A click without any movement must not save anything: the widths are unchanged, and
			// saving would write the mousedown state (or a stale closure's state) as if the user
			// had chosen it
			if (resized) view.saveColumnWidths(columnWidths);

		}

	};



	// Every commit row (not just the header) carries its own pair of .resizeCol handles, so the
	// hit area spans the table's full height - with hundreds/thousands of loaded commits that's
	// thousands of elements. A single delegated listener on the <table> replaces what was
	// previously one addEventListener call per handle, and was the dominant cost of a full render.
	// Attached inside the wiring guard above: the <table> is kept across renders now, so an
	// unguarded attach would stack one listener per renderTable call.
	if (signal === null) return;
	const syncColumnWidths = () => {
		const live = view.gitRepos[view.currentRepo].columnWidths;
		if (live !== null) {
			columnWidths = [live[0], COLUMN_AUTO, live[1], live[2], live[3]];
		}
	};

	tableRootElem.addEventListener('mousedown', (e) => {

		// The mobile layout keeps the automatic column layout: dragging a resize handle there
		// would convert the columns to desktop fixed pixel widths and corrupt their widths state.
		if (view.isMobileLayout()) return;

		const resizeColElem = e.target !== null ? (<HTMLElement>e.target).closest('.resizeCol') : null;
		if (resizeColElem === null) return;

		syncColumnWidths();

		col = parseInt((<HTMLElement>resizeColElem).dataset.col!);

		while (columnWidths[col] === COLUMN_HIDDEN) col--;

		mouseX = (<MouseEvent>e).clientX;

		dragMoved = false;

		for (let i = 0; i < cols.length; i++) {

			if (parseInt(cols[i].dataset.col!) === col) colIndex = i;

		}

		eventOverlay.create('colResize', processResizingColumn, stopResizingColumn);

	}, { signal });



	colHeadersElem.addEventListener('contextmenu', (e: MouseEvent) => {

		handledEvent(e);

		syncColumnWidths();



		const toggleColumnState = (col: number, defaultWidth: number) => {

			columnWidths[col] = columnWidths[col] !== COLUMN_HIDDEN ? COLUMN_HIDDEN : columnWidths[0] === COLUMN_AUTO ? COLUMN_AUTO : defaultWidth - COLUMN_LEFT_RIGHT_PADDING;

			view.saveColumnWidths(columnWidths);

			view.render();

		};



		const commitOrdering = getCommitOrdering(view.gitRepos[view.currentRepo].commitOrdering);

		const changeCommitOrdering = (repoCommitOrdering: GG.RepoCommitOrdering) => {

			view.saveRepoStateValue(view.currentRepo, 'commitOrdering', repoCommitOrdering);

			view.refresh(true);

		};



		contextMenu.show([

			[

				{

					title: strings.columnDate,

					visible: true,

					checked: columnWidths[2] !== COLUMN_HIDDEN,

					onClick: () => toggleColumnState(2, 128)

				},

				{

					title: strings.columnAuthor,

					visible: true,

					checked: columnWidths[3] !== COLUMN_HIDDEN,

					onClick: () => toggleColumnState(3, 128)

				},

				{

					title: strings.columnCommit,

					visible: true,

					checked: columnWidths[4] !== COLUMN_HIDDEN,

					onClick: () => toggleColumnState(4, 80)

				}

			],

			[

				{

					title: strings.orderCommitTimestamp,

					visible: true,

					checked: commitOrdering === GG.CommitOrdering.Date,

					onClick: () => changeCommitOrdering(GG.RepoCommitOrdering.Date)

				},

				{

					title: strings.orderAuthorTimestamp,

					visible: true,

					checked: commitOrdering === GG.CommitOrdering.AuthorDate,

					onClick: () => changeCommitOrdering(GG.RepoCommitOrdering.AuthorDate)

				},

				{

					title: strings.orderTopological,

					visible: true,

					checked: commitOrdering === GG.CommitOrdering.Topological,

					onClick: () => changeCommitOrdering(GG.RepoCommitOrdering.Topological)

				}

			],

			[

				{

					// Recovery for a layout that was frozen at one point's widths (e.g. by the
					// stray-click freeze, or a drag the user no longer wants): back to automatic.
					title: strings.columnResetWidths,

					visible: columnWidths[0] !== COLUMN_AUTO,

					onClick: () => {

						for (let i = 0; i < cols.length; i++) cols[i].style.width = '';

						for (let i = 2; i < columnWidths.length; i++) columnWidths[i] = columnWidths[i] === COLUMN_HIDDEN ? COLUMN_HIDDEN : COLUMN_AUTO;

						columnWidths[0] = COLUMN_AUTO;

						view.saveColumnWidths(columnWidths);

						view.render();

					}

				}

			]

		], true, null, e, view.viewElem);

	}, { signal });

}

