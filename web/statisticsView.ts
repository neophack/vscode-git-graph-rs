/**
 * Implements the Git Graph View's Statistics Widget: an overlay (matching the SettingsWidget /
 * ReflogView / WorktreeDialog pattern) showing a commit-activity heatmap (weekday x hour, binned
 * by each commit author's own local time) above commits-by-author. Read-only - no actions.
 */

const STATISTICS_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

class StatisticsView {
	private readonly view: GitGraphView;
	private readonly widgetElem: HTMLElement;
	private readonly contentElem: HTMLElement;
	private isOpen: boolean = false;

	constructor(view: GitGraphView) {
		this.view = view;

		this.widgetElem = document.createElement('div');
		this.widgetElem.id = 'statisticsWidget';
		this.widgetElem.innerHTML = '<h2>' + escapeHtml(strings.statisticsTitle) + '</h2><div id="statisticsContent"></div><div id="statisticsClose"></div>';
		document.body.appendChild(this.widgetElem);

		this.contentElem = document.getElementById('statisticsContent')!;

		const closeBtn = document.getElementById('statisticsClose')!;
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
		this.view.reflogView.close();
		this.view.worktreeDialog.close();
		this.view.submoduleDialog.close();
		this.widgetElem.classList.add(CLASS_ACTIVE);
		this.contentElem.innerHTML = '<div class="statisticsLoading">' + SVG_ICONS.loading + '</div>';
		sendMessage({ command: 'repoStatistics', repo: this.view.currentRepo });
	}

	public close() {
		if (!this.isOpen) return;
		this.isOpen = false;
		this.widgetElem.classList.remove(CLASS_ACTIVE);
		// The widget is hidden by sliding up to top:-158px: the content must be cleared so the
		// widget collapses below that offset, otherwise the lower part stays visible on screen
		// (the same approach SettingsWidget.close takes)
		this.contentElem.innerHTML = '';
	}

	public isVisible() {
		return this.isOpen;
	}

	private lastAuthors: ReadonlyArray<GG.GitAuthorStat> = [];
	private authorFilter: string = '';

	public processResponse(msg: GG.ResponseRepoStatistics) {
		if (!this.isOpen || (msg.repo !== undefined && msg.repo !== this.view.currentRepo)) return;
		this.lastAuthors = msg.authors;
		this.authorFilter = '';
		this.render(msg.authors, msg.activity);
	}

	private render(authors: ReadonlyArray<GG.GitAuthorStat>, activity: ReadonlyArray<GG.GitActivityCell>) {
		const weekdays = strings.statisticsWeekdays.split(',');
		const totalCommits = authors.reduce((sum, a) => sum + a.commits, 0);
		let peakCell: GG.GitActivityCell | null = null;
		for (const cell of activity) {
			if (peakCell === null || cell.count > peakCell.count) peakCell = cell;
		}
		const peakText = peakCell !== null
			? (weekdays[peakCell.weekday] || STATISTICS_WEEKDAYS[peakCell.weekday]) + ' ' + peakCell.hour + ':00 (' + peakCell.count + ')'
			: '-';

		const kpiHtml = '<div class="statisticsKpiBar" style="display:flex;gap:12px;margin:6px 4px 10px 4px;padding:8px 10px;border-radius:4px;background:rgba(128,128,128,0.08);font-size:12px;">'
			+ '<div><div style="opacity:0.7;">' + escapeHtml(strings.statisticsTotalCommits) + '</div><b>' + totalCommits.toLocaleString() + '</b></div>'
			+ '<div><div style="opacity:0.7;">' + escapeHtml(strings.statisticsContributors) + '</div><b>' + authors.length.toLocaleString() + '</b></div>'
			+ '<div><div style="opacity:0.7;">' + escapeHtml(strings.statisticsPeakActivity) + '</div><b>' + escapeHtml(peakText) + '</b></div>'
			+ '</div>';

		this.contentElem.innerHTML = kpiHtml
			+ '<h3>' + escapeHtml(strings.statisticsHeatmapTitle) + '</h3>' + this.renderHeatmap(activity, weekdays)
			+ '<div class="statisticsAuthorsHeader">'
			+ '<h3>' + escapeHtml(strings.statisticsAuthorsTitle) + '</h3>'
			+ '<input id="statisticsAuthorFilter" type="text" value="' + escapeHtml(this.authorFilter) + '" placeholder="' + escapeHtml(strings.statisticsFilterAuthorsPlaceholder) + '"/>'
			+ '</div>'
			+ '<div id="statisticsAuthorsContainer">' + this.renderAuthors(authors, totalCommits) + '</div>';

		const filterInput = <HTMLInputElement>document.getElementById('statisticsAuthorFilter')!;
		filterInput.addEventListener('input', () => {
			this.authorFilter = filterInput.value;
			const container = document.getElementById('statisticsAuthorsContainer');
			if (container !== null) {
				container.innerHTML = this.renderAuthors(this.lastAuthors, totalCommits);
				this.bindAuthorRowClicks();
			}
		});
		this.bindAuthorRowClicks();
	}

	private bindAuthorRowClicks() {
		const rows = this.contentElem.querySelectorAll('.statisticsAuthorRow');
		for (let i = 0; i < rows.length; i++) {
			const row = <HTMLElement>rows[i];
			const authorName = row.getAttribute('data-author')!;
			makeKeyboardActivatable(row);
			row.addEventListener('click', () => {
				this.close();
				this.view.authorDropdown.selectOnlyOption(authorName);
			});
		}
	}

	private renderAuthors(authors: ReadonlyArray<GG.GitAuthorStat>, totalCommits: number): string {
		const query = this.authorFilter.trim().toLowerCase();
		const filtered = query === ''
			? authors
			: authors.filter((a) => a.name.toLowerCase().includes(query) || a.email.toLowerCase().includes(query));
		if (filtered.length === 0) {
			return '<div class="statisticsEmpty">' + escapeHtml(strings.statisticsNoData) + '</div>';
		}
		const sorted = [...filtered].sort((a, b) => b.commits - a.commits);
		const max = sorted[0].commits;

		let html = '<table class="statisticsAuthorsTable"><tbody>';
		for (const author of sorted) {
			const widthPercent = max > 0 ? Math.max(2, Math.round((author.commits / max) * 100)) : 0;
			const sharePercent = totalCommits > 0 ? ((author.commits / totalCommits) * 100).toFixed(1) : '0.0';
			html += '<tr class="statisticsAuthorRow" data-author="' + escapeHtml(author.name) + '" role="button" tabindex="0" style="cursor:pointer;" title="' + escapeHtml(formatStr(strings.statisticsClickToFilterAuthor, author.name)) + '">'
				+ '<td class="statisticsAuthorName" title="' + escapeHtml(author.name + ' <' + author.email + '>') + '">' + escapeHtml(author.name) + '</td>'
				+ '<td class="statisticsAuthorBarCol"><div class="statisticsAuthorBar" style="width:' + widthPercent + '%"></div></td>'
				+ '<td class="statisticsAuthorCount">' + author.commits + ' <span style="opacity:0.65;font-size:11px;">(' + sharePercent + '%)</span></td>'
				+ '</tr>';
		}
		html += '</tbody></table>';
		return html;
	}

	private renderHeatmap(activity: ReadonlyArray<GG.GitActivityCell>, weekdays: string[]): string {
		if (activity.length === 0) {
			return '<div class="statisticsEmpty">' + escapeHtml(strings.statisticsNoData) + '</div>';
		}
		const counts: number[][] = [];
		for (let w = 0; w < 7; w++) counts.push(new Array(24).fill(0));
		let max = 0;
		for (const cell of activity) {
			if (cell.weekday >= 0 && cell.weekday < 7 && cell.hour >= 0 && cell.hour < 24) {
				counts[cell.weekday][cell.hour] = cell.count;
				if (cell.count > max) max = cell.count;
			}
		}

		let html = '<div class="statisticsHeatmap">';
		html += '<div class="statisticsHeatmapHeaderRow" style="font-size:10px;opacity:0.65;margin-bottom:2px;"><span class="statisticsHeatmapLabel"></span>';
		for (let h = 0; h < 24; h++) {
			html += '<span style="display:inline-block;width:14px;text-align:center;">' + (h % 6 === 0 || h === 23 ? (h < 10 ? '0' + h : String(h)) : '') + '</span>';
		}
		html += '</div>';
		for (let w = 0; w < 7; w++) {
			const dayLabel = weekdays[w] || STATISTICS_WEEKDAYS[w];
			html += '<div class="statisticsHeatmapRow">'
				+ '<span class="statisticsHeatmapLabel">' + escapeHtml(dayLabel) + '</span>';
			for (let h = 0; h < 24; h++) {
				const count = counts[w][h];
				const opacity = max > 0 && count > 0 ? Math.max(0.12, count / max) : 0;
				const info = escapeHtml(formatStr(strings.statisticsHeatmapCellInfo, count.toString(), dayLabel, h.toString()));
				html += '<span class="statisticsHeatmapCell gg-helpTooltip" data-tooltip="' + info + '" aria-label="' + info + '" style="opacity:' + opacity.toFixed(2) + '"></span>';
			}
			html += '</div>';
		}
		html += '</div>';
		return html;
	}
}
