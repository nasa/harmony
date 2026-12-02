// The admin dashboard page. All data comes from the dashboard API (/admin/dashboard/api/*), which
// reads only aggregate tables, and every view is scoped by the time range filter at the top.
//
// Below the system wide overview, work is broken down in tabs - by service chain, service, user,
// and download site - one shown at a time. Each row expands to its details, which break its work
// down by the other dimensions, with links to navigate to them. The collection filter scopes the
// service chain, service, and user tabs.

import {
  chartCard, columnChart, h, legend, lineChart, niceCountStep, niceDurationStep, sparkline,
} from './charts.js';
import {
  describeBucket, describeSpan, formatAgo, formatCompact, formatComputeTime, formatCount, formatDateTime,
  formatDuration, formatPercent, formatRange, formatRate, formatSize, formatTimeLabel,
} from './format.js';

const API = '/admin/dashboard/api';
// the version of the dashboard API's response formats this page is written against
const API_VERSION = '1';
const PRESETS = ['1h', '6h', '24h', '7d', '30d', '90d'];
const DEFAULT_PRESET = '24h';
const REFRESH_OPTIONS = [0, 30, 60, 300];
// stats older than this mean the cron job that updates them may not be running
const STALE_STATS_MS = 5 * 60000;
const DURATION_BUCKET_LABELS = ['< 1 s', '1–5 s', '5–15 s', '15 s–1 min', '1–5 min', '5–15 min', '15 min–1 h', '≥ 1 h'];
const BYTES_PER_MB = 1024 * 1024;
// shown for the service chain and collection of work aggregated before they were recorded
const NOT_RECORDED = '(not recorded)';

const TABS = [
  { key: 'chains', label: 'Service chains' },
  { key: 'services', label: 'Services' },
  { key: 'users', label: 'Users' },
  { key: 'downloads', label: 'Download sites' },
];
const DEFAULT_TAB = 'chains';

const root = document.getElementById('dashboard');

/**
 * Reads a color token from the dashboard's CSS custom properties
 * @param {string} name - the custom property name
 * @returns {string} the color
 */
function token(name) {
  return getComputedStyle(root).getPropertyValue(name).trim();
}

// Status colors are reserved for state and always appear with a label (legend, tooltip, table)
const STATUS_SERIES = [
  { key: 'successful', label: 'Successful', color: token('--viz-status-good') },
  { key: 'warning', label: 'Warning', color: token('--viz-status-warning') },
  { key: 'failed', label: 'Failed', color: token('--viz-status-critical') },
  { key: 'canceled', label: 'Canceled', color: token('--viz-neutral') },
];
const DURATION_SERIES = [
  { key: 'avgDurationMs', label: 'Average total', color: token('--viz-series-1') },
  { key: 'avgPodDurationMs', label: 'Average on pod', color: token('--viz-series-3') },
  { key: 'p95DurationMs', label: 'p95 total', color: token('--viz-series-2') },
];
const HISTOGRAM_SERIES = [{ key: 'count', label: 'Work items', color: token('--viz-series-1') }];
const DOWNLOAD_SERIES = [{ key: 'downloads', label: 'Downloads', color: token('--viz-series-1') }];
const DOWNLOAD_TIME_SERIES = [{ key: 'avgDownloadMs', label: 'Average download time', color: token('--viz-series-1') }];

const DURATION_INFO = 'Total: from when the service pod picked up the work item until its update was processed '
  + '(including the time the update waited in the update queue). On pod: the time the service pod reported '
  + 'spending on the work item - downloading, processing, and staging its output. Work items Harmony failed itself '
  + '(e.g. timed out) have no time on the pod, so the two averages can cover different work items.';

const state = {
  range: { preset: DEFAULT_PRESET },
  refreshSeconds: 0,
  timer: null,
  controller: null,
  tab: DEFAULT_TAB,
  // the collection the service chain, service, and user tabs are filtered to
  collection: '',
  showCanceled: false,
  hideIdle: true,
  summary: null,
  pods: null,
  collections: null,
  // each tab's list, text filter, sort, and expanded rows (key to details, null while loading)
  lists: { chains: null, services: null, users: null, downloads: null },
  filters: { chains: '', services: '', users: '', downloads: '' },
  sorts: {
    chains: { key: 'computeMs', dir: 'desc' },
    services: { key: 'queued', dir: 'desc' },
    users: { key: 'computeMs', dir: 'desc' },
    downloads: { key: 'downloads', dir: 'desc' },
  },
  expanded: { chains: new Map(), services: new Map(), users: new Map(), downloads: new Map() },
  // the tabs whose lists are out of date (e.g. for a previous range), reloaded when selected
  staleTabs: new Set(),
  // the users table's service filter
  userService: '',
  // the sorts of the tables in detail panels and dialogs, by table id
  tableSorts: new Map(),
  // the selected breakdown of each detail panel, by detail id
  detailViews: new Map(),
  filterTimer: null,
  listControllers: {},
  statusJobsController: null,
  runningJobs: null,
  showRunningJobs: false,
};

// -------------------------------------------------------------------------------------------------
// Data loading
// -------------------------------------------------------------------------------------------------

/**
 * Gets the query parameters for the selected time range
 * @returns {URLSearchParams} the parameters
 */
function rangeParams() {
  const params = new URLSearchParams();
  if (state.range.preset) {
    params.set('range', state.range.preset);
  } else {
    params.set('start', state.range.start.toISOString());
    params.set('end', state.range.end.toISOString());
  }
  return params;
}

/**
 * Gets the query parameters for the selected range and collection
 * @returns {URLSearchParams} the parameters
 */
function scopedParams() {
  const params = rangeParams();
  if (state.collection) params.set('collection', state.collection);
  return params;
}

/**
 * Gets the query parameters for a tab's list. The users and service chains are sorted and
 * filtered by the API, which ranks every row and returns the first ones.
 * @param {string} tab - the tab
 * @returns {URLSearchParams} the parameters
 */
function listParams(tab) {
  if (tab === 'downloads') return rangeParams();
  const params = scopedParams();
  if (tab === 'users' || tab === 'chains') {
    const filter = state.filters[tab].trim();
    if (filter) params.set('filter', filter);
    params.set('sort', state.sorts[tab].key);
    params.set('dir', state.sorts[tab].dir);
  }
  if (tab === 'users' && state.userService) params.set('service', state.userService);
  // the API leaves the idle service chains out before ranking and limiting the rest
  if (tab === 'chains') params.set('hideIdle', String(state.hideIdle));
  return params;
}

const LIST_PATHS = {
  chains: '/chains', services: '/services', users: '/users', downloads: '/download-sites',
};

/**
 * Fetches JSON from the dashboard API
 * @param {string} path - the path under the API root
 * @param {URLSearchParams} params - the query parameters
 * @param {AbortSignal} signal - aborts the request
 * @returns {Promise<object>} the response body
 */
async function fetchJson(path, params, signal) {
  const query = new URLSearchParams(params);
  query.set('version', API_VERSION);
  const response = await fetch(`${API}${path}?${query}`, { headers: { Accept: 'application/json' }, signal });
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try {
      const body = await response.json();
      message = body.description || body.message || message;
    } catch {
      // keep the status text
    }
    throw new Error(message);
  }
  return response.json();
}

/**
 * Shows or clears the error banner
 * @param {string} message - the error, or an empty string to clear it
 */
function showError(message) {
  const el = document.getElementById('errorMessage');
  el.textContent = message ? `Could not load the dashboard: ${message}` : '';
  el.classList.toggle('d-none', !message);
}

/**
 * Gets the API path of the details of a row of a tab
 * @param {string} tab - the tab
 * @param {string} key - the row's key
 * @returns {string} the path
 */
function detailPath(tab, key) {
  const path = { chains: '/chains', services: '/services', users: '/users', downloads: '/download-sites' }[tab];
  return `${path}/${encodeURIComponent(key)}`;
}

/**
 * Loads (or reloads) the details of a row and renders them into its expanded row
 * @param {string} tab - the tab
 * @param {string} key - the row's key
 * @param {AbortSignal} [signal] - aborts the request
 */
async function loadDetails(tab, key, signal) {
  try {
    const params = tab === 'downloads' ? rangeParams() : scopedParams();
    const details = await fetchJson(detailPath(tab, key), params, signal);
    if (state.expanded[tab].has(key)) {
      state.expanded[tab].set(key, details);
      renderDetails(tab, key);
    }
  } catch (e) {
    if (e.name !== 'AbortError') {
      document.getElementById(detailId(tab, key))?.replaceChildren(
        h('p', { className: 'text-danger small mb-0', textContent: `Could not load details: ${e.message}` }));
    }
  }
}

/**
 * Loads (or reloads) a tab's list and renders it. The unfiltered services are already in the
 * summary, so aren't requested again.
 * @param {string} tab - the tab
 * @param {AbortSignal} [signal] - aborts the request (by default, a newer load of the list does)
 */
async function loadList(tab, signal) {
  state.staleTabs.delete(tab);
  if (tab === 'services' && !state.collection && state.summary) {
    state.lists.services = { services: state.summary.services };
    if (tab === state.tab) renderTab();
    return;
  }
  let requestSignal = signal;
  if (!requestSignal) {
    state.listControllers[tab]?.abort();
    const controller = new AbortController();
    state.listControllers[tab] = controller;
    requestSignal = controller.signal;
  }
  try {
    state.lists[tab] = await fetchJson(LIST_PATHS[tab], listParams(tab), requestSignal);
    if (tab === state.tab) renderTab();
  } catch (e) {
    if (e.name !== 'AbortError') {
      state.lists[tab] = { error: e.message };
      if (tab === state.tab) renderTab();
    }
  }
}

/**
 * Reloads everything shown on the page for the selected range. While loading, the current views
 * stay in place at reduced opacity rather than being cleared.
 */
async function refresh() {
  state.controller?.abort();
  const controller = new AbortController();
  state.controller = controller;
  root.classList.add('is-loading');
  try {
    const [summary, pods] = await Promise.all([
      fetchJson('/summary', rangeParams(), controller.signal),
      fetchJson('/pods', new URLSearchParams(), controller.signal).catch((e) => {
        if (e.name === 'AbortError') throw e;
        return { available: false, reason: e.message, services: [], supportServices: [] };
      }),
    ]);
    state.summary = summary;
    state.pods = pods;
    // the collection filter's suggestions are reloaded when it is next used
    state.collections = null;
    showError('');
    renderAll();
    // The selected tab's list, and its expanded details, are reloaded too so everything shown agrees
    // on the range. The other tabs are only reloaded when they are selected, so each refresh (and
    // auto refresh) only asks for what's on screen.
    for (const t of TABS) state.staleTabs.add(t.key);
    await Promise.all([
      loadTab(state.tab, controller.signal),
      state.showRunningJobs ? loadRunningJobs(controller.signal) : null,
    ]);
  } catch (e) {
    if (e.name !== 'AbortError') showError(e.message);
  } finally {
    if (state.controller === controller) root.classList.remove('is-loading');
  }
}

/**
 * Loads (or reloads) a tab's list and the details of its expanded rows
 * @param {string} tab - the tab
 * @param {AbortSignal} [signal] - aborts the requests
 * @returns {Promise<void[]>} resolves when they have loaded
 */
function loadTab(tab, signal) {
  return Promise.all([
    loadList(tab, signal),
    ...[...state.expanded[tab].keys()].map((key) => loadDetails(tab, key, signal)),
  ]);
}

/**
 * Loads the collection filter's suggestions (the collections with the most work in the range), if
 * they haven't been loaded for the range yet
 */
async function loadCollections() {
  if (state.collections) return;
  state.collections = { collections: [] };
  try {
    state.collections = await fetchJson('/collections', rangeParams());
    renderCollectionOptions();
  } catch {
    // the filter still works without suggestions
  }
}

/**
 * Loads (or reloads) the longest running jobs
 * @param {AbortSignal} [signal] - aborts the request
 */
async function loadRunningJobs(signal) {
  try {
    state.runningJobs = await fetchJson('/jobs/running', new URLSearchParams({ limit: '10' }), signal);
    renderRunningJobs();
  } catch (e) {
    if (e.name !== 'AbortError') {
      document.getElementById('runningJobs').replaceChildren(
        h('p', { className: 'text-danger small', textContent: `Could not load running jobs: ${e.message}` }));
    }
  }
}

// -------------------------------------------------------------------------------------------------
// Shared view helpers
// -------------------------------------------------------------------------------------------------

/**
 * Makes a string safe to use in an element id
 * @param {string} value - the string
 * @returns {string} the id fragment
 */
function cssId(value) {
  return Array.from(value).map((c) => (/[A-Za-z0-9_-]/.test(c) ? c : `_${c.charCodeAt(0).toString(16)}`)).join('');
}

/**
 * Gets the id of the detail container of a row
 * @param {string} tab - the row's tab
 * @param {string} key - the row's key
 * @returns {string} the id
 */
function detailId(tab, key) {
  return `${tab}-detail-${cssId(key)}`;
}

/**
 * Gets the display name of a service chain or collection, which is empty for work aggregated
 * before they were recorded
 * @param {string} name - the name
 * @returns {string} the display name
 */
function displayName(name) {
  return name === '' ? NOT_RECORDED : name;
}

/**
 * Builds a delta indicator comparing a value with the previous period
 * @param {number|null} current - the current value
 * @param {number|null} previous - the previous period's value
 * @param {object} options - how to compare
 * @param {'up'|'down'|'none'} options.good - which direction is good ('none' when neither is)
 * @param {'percent'|'points'} [options.mode] - relative change, or the difference in percentage points
 * @returns {HTMLElement|null} the indicator, or null if there is nothing to compare
 */
function delta(current, previous, { good, mode = 'percent' }) {
  if (current === null || current === undefined || previous === null || previous === undefined) return null;
  let change;
  let text;
  if (mode === 'points') {
    change = (current - previous) * 100;
    if (Math.abs(change) < 0.05) return h('span', { className: 'kpi-delta neutral', textContent: 'No change' });
    text = `${Math.abs(change).toFixed(1)} pts`;
  } else {
    if (previous === 0) return null;
    change = ((current - previous) / previous) * 100;
    if (Math.abs(change) < 0.5) return h('span', { className: 'kpi-delta neutral', textContent: 'No change' });
    text = `${Math.abs(change) >= 100 ? Math.round(Math.abs(change)) : Math.abs(change).toFixed(1)}%`;
  }
  const up = change > 0;
  let tone = 'neutral';
  if (good !== 'none') tone = (up === (good === 'up')) ? 'good' : 'bad';
  return h('span', { className: `kpi-delta ${tone}` },
    h('i', { className: `bi ${up ? 'bi-arrow-up' : 'bi-arrow-down'}`, 'aria-hidden': 'true' }),
    h('span', { className: 'visually-hidden', textContent: up ? 'Up ' : 'Down ' }),
    text);
}

/**
 * Builds a stat tile
 * @param {object} tile - the tile contents
 * @param {string} tile.label - the label
 * @param {string} [tile.info] - an explanation of the value, shown on hovering over the label
 * @param {string} tile.value - the formatted value
 * @param {string|(string|Node)[]} [tile.detail] - a secondary line
 * @param {HTMLElement|null} [tile.delta] - the delta indicator
 * @param {string} [tile.comparison] - what the delta compares with
 * @param {SVGElement} [tile.trend] - a sparkline
 * @returns {HTMLElement} the tile
 */
function statTile(tile) {
  return h('div', { className: 'kpi' },
    h('div', { className: 'kpi-label', title: tile.info },
      tile.label,
      tile.info ? h('i', { className: 'bi bi-info-circle kpi-info', 'aria-hidden': 'true' }) : null,
      tile.info ? h('span', { className: 'visually-hidden', textContent: `: ${tile.info}` }) : null),
    h('div', { className: 'kpi-value', textContent: tile.value }),
    tile.detail ? h('div', { className: 'kpi-detail' }, tile.detail) : null,
    tile.delta ? h('div', { className: 'kpi-delta-row', title: `Compared with the ${tile.comparison}` }, tile.delta,
      h('span', { className: 'visually-hidden', textContent: ` compared with the ${tile.comparison}` })) : null,
    tile.trend ? h('div', { className: 'kpi-trend' }, tile.trend) : null);
}

/**
 * Describes how backlog work items with no duration history are estimated, e.g. "1 h each"
 * @returns {string} the description
 */
function defaultEstimateText() {
  const ms = state.summary?.defaultBacklogEstimateMs;
  return ms ? `${formatDuration(ms)} each` : 'a default duration each';
}

/**
 * Describes the window the recent throughput is measured over, e.g. "last 15 minutes"
 * @returns {string} the description
 */
function throughputWindowText() {
  const ms = state.summary?.throughputWindowMs;
  return ms ? `last ${describeSpan(ms)}` : 'last few minutes';
}

/**
 * Builds the estimated compute time of a backlog - the work not started yet (ready work items).
 * Each job's work items are estimated with the duration fair queueing uses for the job and service:
 * its measured average (or its failures' average), else one seeded from the user's recent jobs for
 * the service, else a default. An asterisk marks estimates that include work items estimated with
 * the default.
 * @param {object} live - live work from the API
 * @returns {HTMLElement} the estimate
 */
function backlogCompute(live) {
  const defaults = live.backlogDefaultEstimateCount;
  const title = defaults > 0
    ? `${formatCount(defaults)} of the ${formatCount(live.ready)} work items not started yet have no duration `
      + `history, so are estimated at ${defaultEstimateText()}`
    : `The estimated compute time of the ${formatCount(live.ready)} work items not started yet`;
  return h('span', { title },
    formatComputeTime(live.backlogComputeEstimateMs),
    defaults > 0 ? h('span', { className: 'estimate-default', 'aria-hidden': 'true', textContent: '*' }) : null,
    defaults > 0 ? h('span', { className: 'visually-hidden', textContent: ` (${title})` }) : null);
}

/**
 * Builds the estimated wall clock time to clear a backlog at the recent compute throughput. For a
 * backlog spanning several services it's the longest of the services' estimates, as the services
 * work in parallel.
 * @param {object} live - live work from the API
 * @returns {HTMLElement} the estimate
 */
function backlogClear(live) {
  if (live.backlogClearEstimateMs === null) {
    const title = `A service with work not started yet completed nothing in the ${throughputWindowText()}, `
      + 'so there is no throughput to estimate from';
    return h('span', { className: 'text-muted', title },
      'no throughput', h('span', { className: 'visually-hidden', textContent: ` (${title})` }));
  }
  if (live.backlogComputeEstimateMs === 0) return h('span', { textContent: '0' });
  const title = `At the throughput of the ${throughputWindowText()}, for the slowest service when there are several: `
    + `on average ${formatRate(live.recentComputeRate)} work items in progress at once in all`;
  return h('span', { title }, formatDuration(live.backlogClearEstimateMs));
}

/**
 * Formats the estimated time to clear a backlog as text
 * @param {object} live - live work from the API
 * @returns {string} the estimate
 */
function backlogClearText(live) {
  if (live.backlogClearEstimateMs === null) return 'no recent throughput';
  return live.backlogComputeEstimateMs === 0 ? '0' : formatDuration(live.backlogClearEstimateMs);
}

/**
 * Builds a success rate cell: the rate with a status icon (the icon's color is never the only cue -
 * the tooltip and value say the same)
 * @param {number|null} rate - the success rate
 * @returns {HTMLElement} the cell contents
 */
function successRateCell(rate) {
  if (rate === null || rate === undefined) return h('span', { className: 'text-muted', textContent: '—' });
  let level = 'critical';
  let icon = 'bi-x-octagon-fill';
  let label = 'Below 95%';
  if (rate >= 0.99) {
    level = 'good';
    icon = 'bi-check-circle-fill';
    label = '99% or above';
  } else if (rate >= 0.95) {
    level = 'warning';
    icon = 'bi-exclamation-triangle-fill';
    label = '95–99%';
  }
  return h('span', { className: 'rate', title: label },
    h('i', { className: `bi ${icon} status-icon status-${level}`, 'aria-hidden': 'true' }),
    formatPercent(rate),
    h('span', { className: 'visually-hidden', textContent: ` (${label})` }));
}

/**
 * Builds a work item count that, when selected, opens a dialog listing the jobs with work items
 * that reached the status in the range (for the given scope). A zero count is plain text, as there
 * is nothing to list.
 * @param {number} count - the number of work items
 * @param {string} status - the work item status
 * @param {{service?: string, user?: string, chain?: string, collection?: string}} [scope] - the scope
 * @returns {HTMLElement|string} the count
 */
function statusCount(count, status, scope = {}) {
  const text = formatCount(count);
  if (!count) return text;
  return h('button', {
    type: 'button',
    className: 'btn-status-jobs',
    title: `Show the jobs with ${status} work items`,
    'aria-haspopup': 'dialog',
    onClick: (event) => {
      // the count may be in an expandable row, which would otherwise toggle
      event.stopPropagation();
      openStatusJobs(status, scope);
    },
  }, text, h('span', { className: 'visually-hidden', textContent: ` ${status} work items, show their jobs` }));
}

/**
 * Gets the status series shown in the work items by status charts - canceled work items only when
 * selected, as a mass cancellation dwarfs everything else
 * @returns {object[]} the series
 */
function visibleStatusSeries() {
  return state.showCanceled ? STATUS_SERIES : STATUS_SERIES.filter((ser) => ser.key !== 'canceled');
}

/**
 * Builds the legend of a work items by status chart, where selecting a status opens a dialog
 * listing the jobs with work items that reached that status in the range
 * @param {object} [scope] - the scope the chart is for
 * @returns {HTMLElement} the legend
 */
function statusLegend(scope = {}) {
  return h('ul', { className: 'viz-legend', 'aria-label': 'Legend' },
    visibleStatusSeries().map((ser) => h('li', {},
      h('button', {
        type: 'button',
        className: 'btn-legend',
        title: `Show the jobs with ${ser.key} work items`,
        'aria-haspopup': 'dialog',
        onClick: () => openStatusJobs(ser.key, scope),
      },
      h('span', { className: 'viz-key-rect', style: `background:${ser.color}` }),
      ser.label))));
}

/**
 * Builds the "Show canceled" toggle of the work items by status charts
 * @returns {HTMLElement} the toggle
 */
function canceledToggle() {
  return h('label', { className: 'form-check-label small canceled-toggle' },
    h('input', {
      type: 'checkbox',
      className: 'form-check-input me-1',
      checked: state.showCanceled,
      onChange: (event) => {
        state.showCanceled = event.target.checked;
        syncControls();
        rerender();
      },
    }),
    'Show canceled');
}

/**
 * Opens the dialog listing the jobs with the most work items that reached a status in the
 * selected range, optionally only for a service, user, service chain, and/or collection
 * @param {string} status - the work item status
 * @param {{service?: string, user?: string, chain?: string, collection?: string}} scope - the scope
 */
async function openStatusJobs(status, scope) {
  const dialog = document.getElementById('statusJobsDialog');
  const label = STATUS_SERIES.find((ser) => ser.key === status)?.label ?? status;
  const range = state.summary?.range;
  document.getElementById('statusJobsTitle').textContent = `Jobs with ${label.toLowerCase()} work items`;
  document.getElementById('statusJobsScope').textContent = [
    scope.chain !== undefined ? `Service chain ${displayName(scope.chain)}` : null,
    scope.service ? `Service ${scope.service}` : null,
    scope.user ? `User ${scope.user}` : null,
    scope.collection ? `Collection ${scope.collection}` : null,
    range ? formatRange(new Date(range.start), new Date(range.end)) : null,
  ].filter(Boolean).join(' · ');
  const body = document.getElementById('statusJobsBody');
  body.replaceChildren(h('p', { className: 'text-muted small mb-0', textContent: 'Loading…' }));
  if (!dialog.open) dialog.showModal();

  state.statusJobsController?.abort();
  const controller = new AbortController();
  state.statusJobsController = controller;
  const params = rangeParams();
  params.set('status', status);
  if (scope.service) params.set('service', scope.service);
  if (scope.user) params.set('user', scope.user);
  if (scope.chain) params.set('chain', scope.chain);
  if (scope.collection) params.set('collection', scope.collection);
  try {
    const data = await fetchJson('/jobs/by-work-item-status', params, controller.signal);
    body.replaceChildren(...[
      sortableTable({
        id: 'status-jobs',
        caption: `Jobs with ${status} work items`,
        rows: data.jobs,
        defaultSort: { key: 'count', dir: 'desc' },
        columns: [
          {
            key: 'job',
            label: 'Job',
            sortValue: (j) => j.jobID,
            render: (j) => h('a', { href: j.link, target: '_blank', rel: 'noopener', className: 'font-monospace small', title: `${j.jobID} - opens the job's ${status} work items in a new tab`, textContent: j.jobID }),
          },
          { key: 'user', label: 'User', sortValue: (j) => j.username, render: (j) => j.username },
          { key: 'jobStatus', label: 'Job status', sortValue: (j) => j.jobStatus, render: (j) => j.jobStatus.replace(/_/g, ' ') },
          { key: 'count', label: `${label} work items`, numeric: true, sortValue: (j) => j.workItemCount, render: (j) => formatCount(j.workItemCount) },
          { key: 'last', label: `Last ${label.toLowerCase()}`, numeric: true, sortValue: (j) => new Date(j.lastUpdated).getTime(), render: (j) => formatDateTime(new Date(j.lastUpdated)) },
        ],
      }),
      data.hasMore
        ? h('p', { className: 'viz-subtitle mb-0', textContent: `Showing the ${data.jobs.length} jobs with the most ${status} work items.` })
        : null,
      data.workItemsReapedBefore
        ? h('p', {
          className: 'alert alert-warning small mt-2 mb-0',
          role: 'note',
          textContent: `This range starts before ${formatDateTime(new Date(data.workItemsReapedBefore))}. The work items of jobs `
            + 'that finished before then have been deleted, so those jobs may be missing or have lower counts.',
        })
        : null,
    ].filter(Boolean));
  } catch (e) {
    if (e.name !== 'AbortError') {
      body.replaceChildren(h('p', { className: 'text-danger small mb-0', textContent: `Could not load the jobs: ${e.message}` }));
    }
  }
}

/**
 * Gets a description of the comparison period, e.g. "previous 24 hours"
 * @param {object} range - the range from the API
 * @returns {string} the description
 */
function comparisonLabel(range) {
  return `previous ${describeSpan(new Date(range.end) - new Date(range.start))}`;
}

/**
 * Gets the length of a range from the API
 * @param {object} range - the range
 * @returns {number} its length in ms
 */
function spanOf(range) {
  return new Date(range.end) - new Date(range.start);
}

/**
 * Describes a time series bucket for a tooltip
 * @param {object} range - the range from the API
 * @param {string} t - the bucket start
 * @returns {string} the description
 */
function bucketTitle(range, t) {
  const start = new Date(t);
  const end = new Date(start.getTime() + range.bucketMs);
  if (range.bucketMs >= 12 * 60 * 60000) return `${formatDateTime(start)} – ${formatDateTime(end)}`;
  return `${formatDateTime(start)} – ${end.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
}

/**
 * Renders a card with a stacked column chart of work items by status over time
 * @param {HTMLElement} container - the card element
 * @param {object} data - an API response with range and series
 * @param {string} title - the card title
 * @param {object} [scope] - the scope the data is for
 */
function renderCompletionsCard(container, data, title, scope = {}) {
  const { series, range } = data;
  const statusSeries = visibleStatusSeries();
  chartCard(container, {
    title,
    subtitle: `Per ${describeBucket(range.bucketMs)} · select a status to see its jobs`,
    legend: statusLegend(scope),
    actions: canceledToggle(),
    renderChart: (el) => columnChart(el, {
      count: series.length,
      series: statusSeries,
      valueAt: (i, key) => series[i][key],
      xLabel: (i) => formatTimeLabel(new Date(series[i].t), spanOf(range)),
      tooltipTitle: (i) => bucketTitle(range, series[i].t),
      tooltipFooter: (i) => `Total ${formatCount(statusSeries.reduce((sum, ser) => sum + series[i][ser.key], 0))}`
        + (state.showCanceled ? '' : ` · ${formatCount(series[i].canceled)} canceled not shown`),
      formatValue: formatCount,
      formatTick: formatCompact,
      tickStep: niceCountStep,
      ariaLabel: `${title}, stacked by status`,
    }),
    renderTable: () => sortableTable({
      id: `${container.id || cssId(title)}-table`,
      caption: title,
      rows: series,
      defaultSort: { key: 't', dir: 'asc' },
      columns: [
        { key: 't', label: 'Time', sortValue: (p) => new Date(p.t).getTime(), render: (p) => bucketTitle(range, p.t) },
        ...STATUS_SERIES.map((ser) => ({
          key: ser.key, label: ser.label, numeric: true, sortValue: (p) => p[ser.key], render: (p) => formatCount(p[ser.key]),
        })),
      ],
    }),
  });
}

/**
 * Renders a card with a line chart of work item durations over time
 * @param {HTMLElement} container - the card element
 * @param {object} data - an API response with range and series
 * @param {string} title - the card title
 */
function renderDurationCard(container, data, title) {
  const { series, range } = data;
  // the p95 is only available from the service level stats
  const durationSeries = DURATION_SERIES.filter((ser) => ser.key !== 'p95DurationMs'
    || series.some((p) => p.p95DurationMs !== null && p.p95DurationMs !== undefined));
  chartCard(container, {
    title,
    subtitle: 'Total time and time on the pod, excluding canceled work items',
    legend: legend(durationSeries, 'line'),
    actions: h('i', { className: 'bi bi-info-circle kpi-info', title: DURATION_INFO, 'aria-label': DURATION_INFO }),
    renderChart: (el) => lineChart(el, {
      count: series.length,
      series: durationSeries,
      valueAt: (i, key) => series[i][key],
      xLabel: (i) => formatTimeLabel(new Date(series[i].t), spanOf(range)),
      tooltipTitle: (i) => bucketTitle(range, series[i].t),
      formatValue: formatDuration,
      formatTick: (v) => (v === 0 ? '0' : formatDuration(v)),
      tickStep: niceDurationStep,
      ariaLabel: title,
    }),
    renderTable: () => sortableTable({
      id: `${container.id || cssId(title)}-table`,
      caption: title,
      rows: series,
      defaultSort: { key: 't', dir: 'asc' },
      columns: [
        { key: 't', label: 'Time', sortValue: (p) => new Date(p.t).getTime(), render: (p) => bucketTitle(range, p.t) },
        ...durationSeries.map((ser) => ({
          key: ser.key, label: ser.label, numeric: true, sortValue: (p) => p[ser.key] ?? -1, render: (p) => formatDuration(p[ser.key]),
        })),
      ],
    }),
  });
}

/**
 * Renders a card with a column chart of the work item duration distribution
 * @param {HTMLElement} container - the card element
 * @param {object[]} histogram - the histogram buckets from the API
 * @param {string} title - the card title
 */
function renderHistogramCard(container, histogram, title) {
  const total = histogram.reduce((sum, b) => sum + b.count, 0);
  const share = (count) => (total > 0 ? ` (${formatPercent(count / total, 1)})` : '');
  const rows = histogram.map((b, i) => ({ ...b, index: i }));
  chartCard(container, {
    title,
    subtitle: 'Work items by total duration, excluding canceled work items',
    renderChart: (el) => columnChart(el, {
      count: histogram.length,
      series: HISTOGRAM_SERIES,
      valueAt: (i) => histogram[i].count,
      xLabel: (i) => DURATION_BUCKET_LABELS[i],
      labelEvery: 1,
      tooltipTitle: (i) => DURATION_BUCKET_LABELS[i],
      tooltipFooter: (i) => (total > 0 ? `${formatPercent(histogram[i].count / total, 1)} of work items` : ''),
      formatValue: formatCount,
      formatTick: formatCompact,
      tickStep: niceCountStep,
      labelMax: true,
      ariaLabel: title,
    }),
    renderTable: () => sortableTable({
      id: `${container.id || cssId(title)}-table`,
      caption: title,
      rows,
      defaultSort: { key: 'duration', dir: 'asc' },
      columns: [
        { key: 'duration', label: 'Duration', sortValue: (b) => b.index, render: (b) => DURATION_BUCKET_LABELS[b.index] },
        { key: 'count', label: 'Work items', numeric: true, sortValue: (b) => b.count, render: (b) => `${formatCount(b.count)}${share(b.count)}` },
      ],
    }),
  });
}

/**
 * Builds a sortable table header cell
 * @param {object} column - the column definition
 * @param {object} sort - the table's current sort
 * @param {function(string): void} onSort - called with the column key when clicked
 * @returns {HTMLElement} the header cell
 */
function sortableHeader(column, sort, onSort) {
  if (column.sortable === false) {
    return h('th', { scope: 'col', className: column.numeric ? 'numeric' : undefined, title: column.title, textContent: column.label });
  }
  const active = sort.key === column.key;
  let icon = 'bi-arrow-down-up';
  if (active) icon = sort.dir === 'asc' ? 'bi-sort-up' : 'bi-sort-down';
  return h('th', {
    scope: 'col',
    className: column.numeric ? 'numeric' : undefined,
    title: column.title,
    'aria-sort': active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none',
  }, h('button', { type: 'button', className: 'btn-sort', onClick: () => onSort(column.key) },
    column.label, h('i', { className: `bi ${icon} sort-icon`, 'aria-hidden': 'true' })));
}

/**
 * Updates a table's sort for a click on a column: a new column sorts descending for numbers
 * (ascending for text), and the same column toggles direction
 * @param {object} sort - the sort to update
 * @param {object} column - the clicked column
 */
function updateSort(sort, column) {
  if (sort.key === column.key) {
    sort.dir = sort.dir === 'asc' ? 'desc' : 'asc';
  } else {
    sort.key = column.key;
    sort.dir = column.numeric ? 'desc' : 'asc';
  }
}

/**
 * Sorts rows by a column
 * @param {object[]} rows - the rows
 * @param {object[]} columns - the column definitions
 * @param {object} sort - the sort
 * @returns {object[]} the sorted rows
 */
function sortRows(rows, columns, sort) {
  const column = columns.find((c) => c.key === sort.key && c.sortValue) ?? columns.find((c) => c.sortValue);
  if (!column) return rows;
  const dir = sort.dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = column.sortValue(a);
    const y = column.sortValue(b);
    if (typeof x === 'string') return x.localeCompare(y) * dir;
    return (x - y) * dir;
  });
}

/**
 * Builds a table whose columns can be sorted by selecting their headers. Its sort is kept by its
 * id, so it survives re-rendering (e.g. on refresh).
 * @param {object} options - the table options
 * @param {string} options.id - identifies the table
 * @param {object[]} options.columns - the column definitions (key, label, title, numeric, sortValue, render)
 * @param {object[]} options.rows - the rows
 * @param {{key: string, dir: string}} options.defaultSort - the initial sort
 * @param {string} options.caption - the table's caption
 * @returns {HTMLElement} the table
 */
function sortableTable(options) {
  const { columns, id } = options;
  if (!state.tableSorts.has(id)) state.tableSorts.set(id, { ...options.defaultSort });
  const sort = state.tableSorts.get(id);
  const container = h('div', { className: 'table-responsive' });
  const render = () => {
    const rows = sortRows(options.rows, columns, sort);
    container.replaceChildren(h('table', { className: 'table table-sm viz-table' },
      h('caption', { className: 'visually-hidden', textContent: options.caption }),
      h('thead', {}, h('tr', {}, columns.map((c) => sortableHeader(c, sort, (key) => {
        updateSort(sort, columns.find((col) => col.key === key));
        render();
      })))),
      h('tbody', {}, rows.length === 0
        ? h('tr', {}, h('td', { colspan: columns.length, className: 'text-muted', textContent: 'No data' }))
        : rows.map((row) => h('tr', {}, columns.map((c) => h('td', { className: c.numeric ? 'numeric' : undefined }, c.render(row))))))));
  };
  render();
  return container;
}

/**
 * Builds a table with expandable rows: clicking a row (or its disclosure button) shows a detail row
 * @param {object} options - the table options
 * @param {object[]} options.columns - the column definitions (key, label, numeric, render, sortValue)
 * @param {object[]} options.rows - the rows
 * @param {object} options.sort - the current sort
 * @param {function(string): void} options.onSort - called when a column header is clicked
 * @param {function(object): string} options.keyOf - gets a row's key
 * @param {function(object): string} options.labelOf - gets a row's name for screen readers
 * @param {string} options.tab - the tab the table is in
 * @param {function(object): string} [options.rowClass] - gets extra classes for a row
 * @param {string} options.caption - the table's caption
 * @returns {HTMLElement} the table
 */
function expandableTable(options) {
  const { columns, tab } = options;
  const bodyRows = [];
  for (const row of options.rows) {
    const key = options.keyOf(row);
    const expanded = state.expanded[tab].has(key);
    const id = detailId(tab, key);
    const toggle = h('button', {
      type: 'button',
      className: 'btn-disclosure',
      'aria-expanded': String(expanded),
      'aria-controls': id,
      'aria-label': `${expanded ? 'Hide' : 'Show'} details for ${options.labelOf(row)}`,
      onClick: (event) => {
        event.stopPropagation();
        toggleRow(tab, key);
      },
    }, h('i', { className: `bi ${expanded ? 'bi-chevron-down' : 'bi-chevron-right'}`, 'aria-hidden': 'true' }));
    bodyRows.push(h('tr', {
      id: `${tab}-row-${cssId(key)}`,
      className: `expandable ${options.rowClass ? options.rowClass(row) : ''} ${expanded ? 'expanded' : ''}`,
      onClick: () => toggleRow(tab, key),
    }, columns.map((column, i) => h('td', { className: column.numeric ? 'numeric' : undefined },
      i === 0 ? toggle : null, column.render(row)))));
    if (expanded) {
      bodyRows.push(h('tr', { className: 'detail-row' },
        h('td', { colspan: columns.length },
          h('div', { id, className: 'detail-panel' },
            h('p', { className: 'text-muted small mb-0', textContent: 'Loading…' })))));
    }
  }
  return h('div', { className: 'table-responsive' },
    h('table', { className: 'table table-sm table-hover dashboard-table' },
      h('caption', { className: 'visually-hidden', textContent: options.caption }),
      h('thead', {}, h('tr', {}, columns.map((c) => sortableHeader(c, options.sort, options.onSort)))),
      h('tbody', {}, bodyRows.length ? bodyRows
        : h('tr', {}, h('td', { colspan: columns.length, className: 'text-muted', textContent: 'No data for this range' })))));
}

/**
 * Expands or collapses a row of a tab, loading its details when it expands
 * @param {string} tab - the tab
 * @param {string} key - the row's key
 */
function toggleRow(tab, key) {
  if (state.expanded[tab].has(key)) {
    state.expanded[tab].delete(key);
    renderTab();
  } else {
    state.expanded[tab].set(key, null);
    renderTab();
    loadDetails(tab, key);
  }
}

/**
 * Shows the row of a service chain, service, user, or download site, expanded: switches to its
 * tab, filters the tab to it if it may not be listed (the users and service chains tables only
 * list the top rows), and scrolls to it
 * @param {string} tab - the tab
 * @param {string} key - the row's key
 */
function navigateTo(tab, key) {
  state.tab = tab;
  if (tab !== 'services' && tab !== 'downloads') {
    state.filters[tab] = key;
  }
  document.getElementById('breakdownFilter').value = state.filters[tab];
  const isNew = !state.expanded[tab].has(key);
  if (isNew) state.expanded[tab].set(key, null);
  syncControls();
  renderTab();
  if (state.staleTabs.has(tab) || !state.lists[tab]) {
    // reloads the list and every expanded row's details, including this one's
    loadTab(tab);
  } else {
    if (isNew) loadDetails(tab, key);
    if (tab === 'users' || tab === 'chains') loadList(tab);
  }
  document.getElementById(`${tab}-row-${cssId(key)}`)?.scrollIntoView({ block: 'center' });
}

/**
 * Builds a link-styled button that navigates to a row of another tab
 * @param {string} tab - the tab
 * @param {string} key - the row's key
 * @param {string} [label] - the text, by default the key
 * @returns {HTMLElement} the button
 */
function navLink(tab, key, label = displayName(key)) {
  const tabLabel = TABS.find((t) => t.key === tab).label.toLowerCase();
  return h('button', {
    type: 'button',
    className: 'btn-nav',
    title: `Show ${label} in the ${tabLabel} tab`,
    onClick: (event) => {
      event.stopPropagation();
      navigateTo(tab, key);
    },
  }, label);
}

/**
 * Builds a button that filters the service chain, service, and user tabs to a collection
 * @param {string} key - the collection key - a collection, or several joined by commas
 * @returns {HTMLElement|string} the button, or the display name if there is no single collection
 */
function collectionLink(key) {
  if (key === '' || key.includes(',')) return h('span', { className: 'font-monospace small', textContent: displayName(key) });
  return h('button', {
    type: 'button',
    className: 'btn-nav font-monospace small',
    title: `Filter the service chains, services, and users to collection ${key}`,
    onClick: (event) => {
      event.stopPropagation();
      setCollection(key);
    },
  }, key);
}

/**
 * Builds the column definitions of a breakdown table (rows from the API's breakdowns)
 * @param {object} options - the options
 * @param {string} options.label - the first column's label
 * @param {function(object): (Node|string)} options.renderName - renders a row's name
 * @param {function(object): object} options.scopeOf - gets the scope of a row's counts
 * @returns {object[]} the columns
 */
function breakdownColumns({ label, renderName, scopeOf }) {
  return [
    { key: 'name', label, sortValue: (r) => r.name, render: renderName },
    { key: 'computeMs', label: 'Compute time', numeric: true, sortValue: (r) => r.computeMs, render: (r) => formatComputeTime(r.computeMs) },
    { key: 'processed', label: 'Completed', title: 'Successful, warning, and failed work items (not canceled)', numeric: true, sortValue: (r) => r.processed, render: (r) => formatCount(r.processed) },
    { key: 'failed', label: 'Failed', numeric: true, sortValue: (r) => r.counts.failed, render: (r) => statusCount(r.counts.failed, 'failed', scopeOf(r)) },
    { key: 'successRate', label: 'Success', numeric: true, sortValue: (r) => r.successRate ?? -1, render: (r) => successRateCell(r.successRate) },
    { key: 'avg', label: 'Avg total', title: DURATION_INFO, numeric: true, sortValue: (r) => r.avgDurationMs ?? -1, render: (r) => formatDuration(r.avgDurationMs) },
    { key: 'avgPod', label: 'Avg on pod', title: DURATION_INFO, numeric: true, sortValue: (r) => r.avgPodDurationMs ?? -1, render: (r) => formatDuration(r.avgPodDurationMs) },
    { key: 'ready', label: 'Ready', numeric: true, sortValue: (r) => r.live.ready, render: (r) => formatCount(r.live.ready) },
    { key: 'backlogCompute', label: 'Est. backlog compute', numeric: true, sortValue: (r) => r.live.backlogComputeEstimateMs, render: (r) => backlogCompute(r.live) },
    { key: 'backlogClear', label: 'Est. time to clear', numeric: true, sortValue: (r) => r.live.backlogClearEstimateMs ?? Number.MAX_SAFE_INTEGER, render: (r) => backlogClear(r.live) },
    { key: 'running', label: 'Running', numeric: true, sortValue: (r) => r.live.running, render: (r) => formatCount(r.live.running) },
  ];
}

/**
 * Builds a breakdown table of a detail panel
 * @param {string} id - identifies the table
 * @param {object[]} rows - the rows from the API
 * @param {object} columnOptions - see breakdownColumns
 * @param {string} caption - the caption
 * @returns {HTMLElement} the table
 */
function breakdownTable(id, rows, columnOptions, caption) {
  return sortableTable({
    id, caption, rows, columns: breakdownColumns(columnOptions), defaultSort: { key: 'computeMs', dir: 'desc' },
  });
}

/**
 * Builds the selectable breakdowns of a detail panel: buttons choosing which breakdown table is
 * shown, and the table
 * @param {string} panelId - the detail panel's id
 * @param {{key: string, label: string, render: function(): HTMLElement}[]} views - the breakdowns
 * @returns {HTMLElement} the breakdowns
 */
function detailBreakdowns(panelId, views) {
  const selected = views.find((v) => v.key === state.detailViews.get(panelId)) ?? views[0];
  const container = h('div', { className: 'detail-breakdowns' });
  const buttons = views.map((view) => h('button', {
    type: 'button',
    className: `btn btn-sm ${view === selected ? 'btn-primary' : 'btn-outline-primary'}`,
    'aria-pressed': String(view === selected),
    onClick: (event) => {
      event.stopPropagation();
      state.detailViews.set(panelId, view.key);
      container.replaceWith(detailBreakdowns(panelId, views));
    },
  }, view.label));
  container.append(
    h('div', { className: 'btn-group btn-group-sm mb-2', role: 'group', 'aria-label': 'Break down by' }, buttons),
    h('div', { className: 'breakdown-body' }, selected.render()));
  return container;
}

/**
 * Gets the scope of the breakdown tabs' filters, merged with a row's scope
 * @param {object} scope - the row's scope
 * @returns {object} the scope
 */
function withCollection(scope) {
  return state.collection ? { ...scope, collection: state.collection } : scope;
}

// -------------------------------------------------------------------------------------------------
// Page sections
// -------------------------------------------------------------------------------------------------

/**
 * Renders the range description, update time, and stale stats warning
 */
function renderStatus() {
  const { summary } = state;
  const { range } = summary;
  const label = state.range.preset ? `Last ${describeSpan(spanOf(range))}` : 'Custom range';
  const ageMs = summary.statsAgeMs;
  document.getElementById('statusLine').replaceChildren(
    h('span', { className: 'fw-semibold', textContent: label }),
    ` · ${formatRange(new Date(range.start), new Date(range.end))}`,
    range.granularity === 'hour' ? ' · hourly data' : '',
    h('br'),
    `Changes are compared with the ${comparisonLabel(range)} · `,
    `Updated ${new Date(summary.generatedAt).toLocaleTimeString()}`,
    ageMs === null ? ' · stats have never been updated' : ` · stats as of ${formatAgo(ageMs)}`);
  const stale = document.getElementById('staleWarning');
  const isStale = ageMs === null || ageMs > STALE_STATS_MS;
  stale.classList.toggle('d-none', !isStale);
  stale.textContent = isStale
    ? `The dashboard stats ${ageMs === null ? 'have never been updated' : `were last updated ${formatAgo(ageMs)}`}. `
      + 'The cron service\'s work items stats job may not be running, so recent work is missing.'
    : '';
}

/**
 * Renders the KPI row
 */
function renderKpis() {
  const { summary } = state;
  const { totals, previousTotals, live, series } = summary;
  const comparison = comparisonLabel(summary.range);
  const spark = (values, label) => sparkline(values, label);
  const withData = series.filter((p) => p.successful + p.failed > 0);
  document.getElementById('kpis').replaceChildren(
    statTile({
      label: 'Work items completed',
      info: 'Successful, warning, and failed work items. Canceled work items are not included.',
      value: formatCompact(totals.processed),
      detail: [statusCount(totals.counts.failed, 'failed'), ' failed · ',
        statusCount(totals.counts.canceled, 'canceled'), ' canceled (not included)'],
      delta: delta(totals.processed, previousTotals.processed, { good: 'none' }),
      comparison,
      trend: spark(series.map((p) => p.successful + p.failed + p.warning), 'Trend of work items completed'),
    }),
    statTile({
      label: 'Success rate',
      value: formatPercent(totals.successRate),
      detail: 'Successful ÷ (successful + failed)',
      delta: delta(totals.successRate, previousTotals.successRate, { good: 'up', mode: 'points' }),
      comparison,
      trend: spark(withData.map((p) => p.successful / (p.successful + p.failed)), 'Trend of the success rate'),
    }),
    statTile({
      label: 'Throughput',
      info: 'Successful and warning work items per minute - failed and canceled work items produced no output, so are not counted',
      value: `${formatRate(totals.throughputPerMinute)}/min`,
      detail: 'Successful + warning',
      delta: delta(totals.throughputPerMinute, previousTotals.throughputPerMinute, { good: 'up' }),
      comparison,
      trend: spark(series.map((p) => p.successful + p.warning), 'Trend of the throughput'),
    }),
    statTile({
      label: 'Average duration',
      info: DURATION_INFO,
      value: formatDuration(totals.avgDurationMs),
      detail: `On pod ${formatDuration(totals.avgPodDurationMs)} · overhead ${formatDuration(totals.avgOverheadMs)} · `
        + `median ${formatDuration(totals.p50DurationMs)}`,
      delta: delta(totals.avgDurationMs, previousTotals.avgDurationMs, { good: 'down' }),
      comparison,
      trend: spark(series.map((p) => p.avgDurationMs ?? 0), 'Trend of the average duration'),
    }),
    statTile({
      label: 'p95 duration',
      info: DURATION_INFO,
      value: formatDuration(totals.p95DurationMs),
      detail: `Max ${formatDuration(totals.maxDurationMs)} · max on pod ${formatDuration(totals.maxPodDurationMs)}`,
      delta: delta(totals.p95DurationMs, previousTotals.p95DurationMs, { good: 'down' }),
      comparison,
      trend: spark(series.map((p) => p.p95DurationMs ?? 0), 'Trend of the 95th percentile duration'),
    }),
    statTile({
      label: 'Queued now',
      value: formatCompact(live.ready + live.running),
      detail: `${formatCount(live.ready)} ready · ${formatCount(live.running)} running`
        + (live.oldestReadyWaitMs === null ? '' : ` · longest wait for new work for a job ${formatDuration(live.oldestReadyWaitMs)}`),
    }),
    statTile({
      label: 'Retries before success',
      info: 'Retry attempts made by work items that went on to succeed, and the share of those work items\' '
        + 'attempts that were retries. Retries of work items that ultimately failed are not included.',
      value: formatCompact(totals.successfulRetries),
      detail: [
        `${formatPercent(totals.successfulRetryRate)} of successful work items' attempts`,
        retryStatsLink(summary.range),
      ],
      delta: delta(totals.successfulRetries, previousTotals.successfulRetries, { good: 'down' }),
      comparison,
    }),
    statTile({
      label: 'Compute time',
      info: 'The summed total duration of every work item completed in the range, excluding canceled work items',
      value: formatComputeTime(totals.computeMs),
      detail: 'Summed work item durations',
      delta: delta(totals.computeMs, previousTotals.computeMs, { good: 'none' }),
      comparison,
      trend: spark(series.map((p) => p.computeMs), 'Trend of the compute time'),
    }),
  );
}

/**
 * Builds a link to the retry statistics page (/admin/retry-stats), which breaks down the successful
 * work items by how many retries they needed. That page covers the last N minutes, so there is
 * only a link for the preset ranges, which end now.
 * @param {object} range - the range from the API
 * @returns {HTMLElement|null} the link, or null for a custom range
 */
function retryStatsLink(range) {
  if (!state.range.preset) return null;
  const minutes = Math.round(spanOf(range) / 60000);
  return h('a', {
    className: 'd-block', href: `/admin/retry-stats?numMinutes=${minutes}`, target: '_blank', rel: 'noopener',
    textContent: 'Breakdown by retry count',
  });
}

/**
 * Gets the pods of a service, if pod information is available
 * @param {string} name - the service name
 * @returns {object|null} the service's pods, or null if pod information isn't available
 */
function podsOf(name) {
  if (!state.pods?.available) return null;
  return state.pods.services.find((p) => p.name === name) ?? {
    name, total: 0, running: 0, pending: 0, terminating: 0, other: 0, ready: 0, recentRestarts: 0,
    recentRestartReasons: {}, deployments: [], replicas: null,
  };
}

/**
 * Describes how long ago restarts are counted as recent, e.g. "last 15 minutes"
 * @returns {string} the description
 */
function recentRestartText() {
  return `last ${describeSpan(state.pods?.recentRestartMs ?? 15 * 60000)}`;
}

/**
 * Describes the recent container restarts of some pods, e.g. "2 containers restarted in the last
 * 15 minutes: 1 OOMKilled, 1 Error"
 * @param {number} count - the number of containers that restarted recently
 * @param {object} reasons - the number that stopped for each reason
 * @returns {string} the description
 */
function recentRestartsDescription(count, reasons) {
  const byReason = Object.entries(reasons).map(([reason, n]) => `${n} ${reason}`).join(', ');
  return `${formatCount(count)} container${count === 1 ? '' : 's'} restarted in the ${recentRestartText()}`
    + (byReason ? `: ${byReason}` : '');
}

/**
 * Builds the running pods of a service, with the rest of its pod information on hover
 * @param {object|null} group - the service's pods
 * @returns {HTMLElement} the count
 */
function podsCell(group) {
  if (!group) return h('span', { className: 'text-muted', title: state.pods?.reason, textContent: '—' });
  const title = [
    `${formatCount(group.running)} running (${formatCount(group.ready)} ready), ${formatCount(group.pending)} pending, `
      + `${formatCount(group.terminating)} terminating, ${formatCount(group.other)} other`,
    group.replicas
      ? `Autoscaler: ${formatCount(group.replicas.desired)} desired of ${formatCount(group.replicas.min)}–${formatCount(group.replicas.max)}`
      : null,
    recentRestartsDescription(group.recentRestarts, group.recentRestartReasons),
  ].filter(Boolean).join('\n');
  return h('span', { title, textContent: formatCount(group.running) });
}

/**
 * Renders the system wide charts and the current state card
 */
function renderCharts() {
  const { summary } = state;
  renderCompletionsCard(document.getElementById('completionsCard'), summary, 'Work items completed');
  renderDurationCard(document.getElementById('durationCard'), summary, 'Work item duration');
  renderHistogramCard(document.getElementById('histogramCard'), summary.histogram, 'Duration distribution');

  const { queues, live } = summary;
  const queueValue = (count) => (count < 0 ? 'unavailable' : formatCount(count));
  const { pods } = state;
  let servicePods = null;
  if (pods?.available) {
    servicePods = { running: 0, pending: 0, recentRestarts: 0, recentRestartReasons: {} };
    for (const g of pods.services) {
      servicePods.running += g.running;
      servicePods.pending += g.pending;
      servicePods.recentRestarts += g.recentRestarts;
      for (const [reason, n] of Object.entries(g.recentRestartReasons)) {
        servicePods.recentRestartReasons[reason] = (servicePods.recentRestartReasons[reason] ?? 0) + n;
      }
    }
  }
  const podValue = (value, title) => (servicePods
    ? h('span', { title, textContent: formatCount(value) })
    : h('span', { className: 'text-muted', title: pods?.reason, textContent: 'unavailable' }));
  document.getElementById('nowCard').replaceChildren(
    h('div', { className: 'viz-card-header' },
      h('div', {}, h('h3', { className: 'viz-title', textContent: 'Right now' }),
        h('p', { className: 'viz-subtitle', textContent: 'Live work, service pods, and system queue sizes' }))),
    h('dl', { className: 'now-list' },
      h('dt', { textContent: 'Ready work items' }), h('dd', { textContent: formatCount(live.ready) }),
      h('dt', { textContent: 'Est. backlog compute' }), h('dd', {}, backlogCompute(live)),
      h('dt', { title: 'Each service works off its own backlog in parallel, so this is the longest of the services\' estimates', textContent: 'Est. time to clear the backlog (slowest service)' }), h('dd', {}, backlogClear(live)),
      h('dt', { textContent: 'Running work items' }), h('dd', { textContent: formatCount(live.running) }),
      h('dt', { textContent: 'Longest wait for new work to be performed for a job' }), h('dd', { textContent: formatDuration(live.oldestReadyWaitMs) }),
      h('dt', { title: 'Not counting pods being terminated, e.g. scaled down or replaced by a rollout', textContent: 'Service pods running' }), h('dd', {}, podValue(servicePods?.running)),
      h('dt', { textContent: 'Service pods pending' }), h('dd', {}, podValue(servicePods?.pending)),
      h('dt', { textContent: `Service containers restarted in the ${recentRestartText()}` }),
      h('dd', {}, podValue(servicePods?.recentRestarts,
        servicePods ? recentRestartsDescription(servicePods.recentRestarts, servicePods.recentRestartReasons) : undefined)),
      h('dt', { textContent: 'Small work item update queue' }), h('dd', { textContent: queueValue(queues.smallWorkItemUpdates) }),
      h('dt', { textContent: 'Large work item update queue' }), h('dd', { textContent: queueValue(queues.largeWorkItemUpdates) }),
      h('dt', { textContent: 'Work item scheduler queue' }), h('dd', { textContent: queueValue(queues.workItemScheduler) })));
}

/**
 * Renders the finished jobs stats
 */
function renderJobs() {
  const { jobs, previousJobs } = state.summary;
  const comparison = comparisonLabel(state.summary.range);
  const failedJobs = jobs.counts.failed;
  document.getElementById('jobKpis').replaceChildren(
    statTile({
      label: 'Jobs finished',
      value: formatCompact(jobs.total),
      detail: `${formatCount(jobs.counts.successful)} successful · ${formatCount(jobs.counts.complete_with_errors)} with errors`,
      delta: delta(jobs.total, previousJobs.total, { good: 'none' }),
      comparison,
    }),
    statTile({
      label: 'Jobs failed',
      value: formatCompact(failedJobs),
      detail: `${formatCount(jobs.counts.canceled)} canceled`,
      delta: delta(failedJobs, previousJobs.counts.failed, { good: 'down' }),
      comparison,
    }),
    statTile({
      label: 'Synchronous job duration',
      value: formatDuration(jobs.sync.avgDurationMs),
      detail: `${formatCount(jobs.sync.count)} jobs · max ${formatDuration(jobs.sync.maxDurationMs)}`,
      delta: delta(jobs.sync.avgDurationMs, previousJobs.sync.avgDurationMs, { good: 'down' }),
      comparison,
    }),
    statTile({
      label: 'Asynchronous job duration',
      value: formatDuration(jobs.async.avgDurationMs),
      detail: `${formatCount(jobs.async.count)} jobs · max ${formatDuration(jobs.async.maxDurationMs)}`,
      delta: delta(jobs.async.avgDurationMs, previousJobs.async.avgDurationMs, { good: 'down' }),
      comparison,
    }),
  );
}

/**
 * Renders the longest running jobs, if they have been requested
 */
function renderRunningJobs() {
  const container = document.getElementById('runningJobs');
  const data = state.runningJobs;
  if (!state.showRunningJobs || !data) return;
  container.replaceChildren(
    h('p', { className: 'small mb-2' },
      `${formatCount(data.runningCount)} jobs running · `,
      h('strong', { textContent: formatCount(data.stalledCount) }),
      ` not updated in the last ${formatDuration(data.stalledAfterMs)}`),
    sortableTable({
      id: 'running-jobs',
      caption: 'Longest running jobs',
      rows: data.jobs,
      defaultSort: { key: 'age', dir: 'desc' },
      columns: [
        { key: 'job', label: 'Job', sortValue: (j) => j.jobID, render: (j) => h('a', { href: j.link, className: 'font-monospace small', title: j.jobID, textContent: j.jobID.slice(0, 8) }) },
        { key: 'user', label: 'User', sortValue: (j) => j.username, render: (j) => j.username },
        { key: 'status', label: 'Status', sortValue: (j) => j.status, render: (j) => j.status.replace(/_/g, ' ') },
        { key: 'progress', label: 'Progress', numeric: true, sortValue: (j) => j.progress, render: (j) => `${j.progress}%` },
        { key: 'granules', label: 'Granules', numeric: true, sortValue: (j) => j.numInputGranules, render: (j) => formatCount(j.numInputGranules) },
        { key: 'chain', label: 'Service chain', sortValue: (j) => j.serviceName ?? '', render: (j) => (j.serviceName ? navLink('chains', j.serviceName) : '—') },
        { key: 'age', label: 'Age', numeric: true, sortValue: (j) => j.ageMs, render: (j) => formatDuration(j.ageMs) },
        { key: 'update', label: 'Last update', numeric: true, sortValue: (j) => j.sinceUpdateMs, render: (j) => formatAgo(j.sinceUpdateMs) },
      ],
    }));
}

// -------------------------------------------------------------------------------------------------
// The breakdown tabs
// -------------------------------------------------------------------------------------------------

const SERVICE_COLUMNS = [
  { key: 'name', label: 'Service', sortValue: (r) => r.name, render: (r) => h('span', { className: 'font-monospace', textContent: r.name }) },
  {
    key: 'queued',
    label: 'Queued',
    numeric: true,
    sortValue: (r) => r.live.ready + r.live.running,
    render: (r) => h('span', { title: `${formatCount(r.live.ready)} ready, ${formatCount(r.live.running)} running`, textContent: formatCount(r.live.ready + r.live.running) }),
  },
  { key: 'pods', label: 'Pods', title: 'Running service pods, and pending ones', numeric: true, sortValue: (r) => podsOf(r.name)?.running ?? -1, render: (r) => podsCell(podsOf(r.name)) },
  { key: 'backlogCompute', label: 'Est. backlog compute', title: 'The estimated compute time of the service\'s work items not started yet', numeric: true, sortValue: (r) => r.live.backlogComputeEstimateMs, render: (r) => backlogCompute(r.live) },
  { key: 'backlogClear', label: 'Est. time to clear', title: 'The estimated time to clear the service\'s backlog at its recent throughput', numeric: true, sortValue: (r) => r.live.backlogClearEstimateMs ?? Number.MAX_SAFE_INTEGER, render: (r) => backlogClear(r.live) },
  { key: 'running', label: 'Running', numeric: true, sortValue: (r) => r.live.running, render: (r) => formatCount(r.live.running) },
  { key: 'wait', label: 'Longest wait', title: 'Longest wait for new work to be performed for a job', numeric: true, sortValue: (r) => r.live.oldestReadyWaitMs ?? -1, render: (r) => formatDuration(r.live.oldestReadyWaitMs) },
  { key: 'total', label: 'Completed', title: 'Successful, warning, and failed work items (not canceled)', numeric: true, sortValue: (r) => r.processed, render: (r) => formatCount(r.processed) },
  { key: 'failed', label: 'Failed', numeric: true, sortValue: (r) => r.counts.failed, render: (r) => statusCount(r.counts.failed, 'failed', withCollection({ service: r.name })) },
  { key: 'successRate', label: 'Success', numeric: true, sortValue: (r) => r.successRate ?? -1, render: (r) => successRateCell(r.successRate) },
  {
    key: 'successDelta',
    label: 'Change',
    numeric: true,
    sortValue: (r) => (r.successRate === null || r.previousSuccessRate === null ? -Infinity : r.successRate - r.previousSuccessRate),
    render: (r) => delta(r.successRate, r.previousSuccessRate, { good: 'up', mode: 'points' }) ?? '',
  },
  { key: 'throughput', label: 'Per min', title: 'Successful and warning work items per minute', numeric: true, sortValue: (r) => r.throughputPerMinute, render: (r) => formatRate(r.throughputPerMinute) },
  { key: 'avg', label: 'Avg total', title: DURATION_INFO, numeric: true, sortValue: (r) => r.avgDurationMs ?? -1, render: (r) => formatDuration(r.avgDurationMs) },
  { key: 'avgPod', label: 'Avg on pod', title: DURATION_INFO, numeric: true, sortValue: (r) => r.avgPodDurationMs ?? -1, render: (r) => formatDuration(r.avgPodDurationMs) },
  { key: 'p95', label: 'p95', title: 'The 95th percentile total duration (not available with a collection filter)', numeric: true, sortValue: (r) => r.p95DurationMs ?? -1, render: (r) => formatDuration(r.p95DurationMs) },
  { key: 'trend', label: 'Trend', sortable: false, render: (r) => sparkline(r.spark, `Trend of work items completed by ${r.name}`) },
];

// The users and service chains tables' columns - sorted by the API, see DIMENSION_SORTS in
// dashboard-api.ts. The job columns are hidden when the table is filtered to a service, as finished
// job stats aren't kept by service.
const JOB_COLUMN_KEYS = ['jobs', 'sync', 'async'];

/**
 * Gets the columns of the users or service chains table
 * @param {string} tab - users or chains
 * @returns {object[]} the columns
 */
function dimensionColumns(tab) {
  const scopeOf = (r) => withCollection(tab === 'users'
    ? { user: r.username, service: state.userService || undefined } : { chain: r.name });
  const columns = [
    tab === 'users'
      ? { key: 'username', label: 'User', render: (r) => r.username }
      : { key: 'name', label: 'Service chain', render: (r) => h('span', { className: 'font-monospace', textContent: displayName(r.name) }) },
    { key: 'computeMs', label: 'Compute time', numeric: true, render: (r) => formatComputeTime(r.computeMs) },
    { key: 'total', label: 'Completed', title: 'Successful, warning, and failed work items (not canceled)', numeric: true, render: (r) => formatCount(r.processed) },
    { key: 'failed', label: 'Failed', numeric: true, render: (r) => statusCount(r.counts.failed, 'failed', scopeOf(r)) },
    { key: 'successRate', label: 'Success', numeric: true, render: (r) => successRateCell(r.successRate) },
    {
      key: 'retries',
      label: 'Retries',
      title: 'Retry attempts by the work items, including work items that ultimately failed',
      numeric: true,
      render: (r) => formatCount(r.retries),
    },
    { key: 'avg', label: 'Avg total', title: DURATION_INFO, numeric: true, render: (r) => formatDuration(r.avgDurationMs) },
    { key: 'avgPod', label: 'Avg on pod', title: DURATION_INFO, numeric: true, render: (r) => formatDuration(r.avgPodDurationMs) },
    { key: 'jobs', label: 'Jobs', title: 'Jobs that finished in the range', numeric: true, render: (r) => formatCount(r.jobs.total) },
    { key: 'sync', label: 'Avg sync job', numeric: true, render: (r) => formatDuration(r.jobs.sync.avgDurationMs) },
    { key: 'async', label: 'Avg async job', numeric: true, render: (r) => formatDuration(r.jobs.async.avgDurationMs) },
    { key: 'ready', label: 'Ready', numeric: true, render: (r) => formatCount(r.live.ready) },
    { key: 'backlogCompute', label: 'Est. backlog compute', title: 'The estimated compute time of the work items not started yet', numeric: true, render: (r) => backlogCompute(r.live) },
    { key: 'backlogClear', label: 'Est. time to clear', title: 'The estimated time to clear the backlog at the recent throughput - the slowest service\'s, as services work in parallel', numeric: true, render: (r) => backlogClear(r.live) },
    { key: 'running', label: 'Running', numeric: true, render: (r) => formatCount(r.live.running) },
  ];
  return tab === 'users' && state.userService ? columns.filter((c) => !JOB_COLUMN_KEYS.includes(c.key)) : columns;
}

const DOWNLOAD_COLUMNS = [
  { key: 'host', label: 'Download site', sortValue: (r) => r.host, render: (r) => h('span', { className: 'font-monospace', textContent: r.host }) },
  { key: 'services', label: 'Services', sortValue: (r) => r.services.join(', '), render: (r) => r.services.join(', ') },
  { key: 'downloads', label: 'Downloads', numeric: true, sortValue: (r) => r.downloads, render: (r) => formatCount(r.downloads) },
  { key: 'perMinute', label: 'Per min', numeric: true, sortValue: (r) => r.downloadsPerMinute, render: (r) => formatRate(r.downloadsPerMinute) },
  { key: 'bytes', label: 'Data', numeric: true, sortValue: (r) => r.bytes, render: (r) => formatSize(r.bytes / BYTES_PER_MB) },
  { key: 'avg', label: 'Avg download', numeric: true, sortValue: (r) => r.avgDownloadMs ?? -1, render: (r) => formatDuration(r.avgDownloadMs) },
  { key: 'max', label: 'Max download', numeric: true, sortValue: (r) => r.maxDownloadMs ?? -1, render: (r) => formatDuration(r.maxDownloadMs) },
  { key: 'rate', label: 'Transfer rate', title: 'The average transfer rate of a download', numeric: true, sortValue: (r) => r.bytesPerSecond ?? -1, render: (r) => (r.bytesPerSecond === null ? '—' : `${formatSize(r.bytesPerSecond / BYTES_PER_MB)}/s`) },
  { key: 'workItems', label: 'Work items', title: 'Work items that downloaded from the site', numeric: true, sortValue: (r) => r.workItems, render: (r) => formatCount(r.workItems) },
  { key: 'successRate', label: 'Success', title: 'The success rate of the work items that downloaded from the site', numeric: true, sortValue: (r) => r.successRate ?? -1, render: (r) => successRateCell(r.successRate) },
];

const TAB_HELP = {
  chains: 'A service chain is the chain of services (from services.yml) a request was given to. Every configured chain '
    + 'is listed - uncheck "Hide idle" to see those with no work. Select a chain to see its trends and its work by service, '
    + 'user, and collection. Rows are ranked by the sorted column and the top ones shown. Work from before service chains '
    + 'were recorded is listed as "(not recorded)".',
  services: 'Select a service to see its trends, duration distribution, versions, failure categories, pods, and its work by '
    + 'service chain and user. Select a failed count to see the jobs with those failed work items. The estimated backlog '
    + 'compute and time to clear are for the work not started yet.',
  users: 'Compute time is the summed duration of a user\'s work items. Every user in the range is ranked by the sorted '
    + 'column, and the top ones are shown. Choose a service to rank only its users by their work for it. Select a user to '
    + 'see their usage by service chain and service, and over time.',
  downloads: 'The hosts services downloaded their input data from, from the download timings harmony-service-lib logs.',
};

/**
 * Renders the tab list and the toolbar for the selected tab
 */
function renderTabControls() {
  document.getElementById('breakdownTabs').replaceChildren(...TABS.map((t) => h('button', {
    type: 'button',
    role: 'tab',
    id: `tab-${t.key}`,
    className: `nav-link ${t.key === state.tab ? 'active' : ''}`,
    'aria-selected': String(t.key === state.tab),
    'aria-controls': 'breakdownPanel',
    tabindex: t.key === state.tab ? '0' : '-1',
    onClick: () => selectTab(t.key),
    onKeydown: (event) => {
      const index = TABS.findIndex((x) => x.key === state.tab);
      let next = null;
      if (event.key === 'ArrowRight') next = TABS[(index + 1) % TABS.length];
      if (event.key === 'ArrowLeft') next = TABS[(index - 1 + TABS.length) % TABS.length];
      if (next) {
        event.preventDefault();
        selectTab(next.key);
        document.getElementById(`tab-${next.key}`).focus();
      }
    },
  }, t.label)));
  document.getElementById('breakdownPanel').setAttribute('aria-labelledby', `tab-${state.tab}`);
  const filter = document.getElementById('breakdownFilter');
  filter.placeholder = `Filter ${TABS.find((t) => t.key === state.tab).label.toLowerCase()}`;
  filter.value = state.filters[state.tab];
  document.getElementById('hideIdleControl').hidden = state.tab !== 'services' && state.tab !== 'chains';
  document.getElementById('hideIdleLabel').textContent = state.tab === 'chains' ? 'Hide idle service chains' : 'Hide idle services';
  document.getElementById('userServiceControl').hidden = state.tab !== 'users';
  // download stats aren't kept by collection
  document.getElementById('collectionControl').hidden = state.tab === 'downloads';
  document.getElementById('collectionFilter').value = state.collection;
  document.getElementById('breakdownHelp').textContent = TAB_HELP[state.tab];
}

/**
 * Updates the collection filter's suggestions from the collections in the range
 */
function renderCollectionOptions() {
  document.getElementById('collectionOptions').replaceChildren(...(state.collections?.collections ?? [])
    .map((c) => h('option', { value: c.collection, textContent: `${formatCount(c.workItems)} work items` })));
}

/**
 * Updates the users table's service filter options from the services in the summary, keeping the
 * selected service
 */
function renderUserServiceOptions() {
  const select = document.getElementById('userService');
  const names = new Set(state.summary.services.map((svc) => svc.name));
  if (state.userService) names.add(state.userService);
  select.replaceChildren(
    h('option', { value: '', textContent: 'All services' }),
    ...[...names].sort((a, b) => a.localeCompare(b)).map((name) => h('option', { value: name, textContent: name })));
  select.value = state.userService;
}

/**
 * Renders the selected tab's table, and the details of its expanded rows
 */
function renderTab() {
  renderTabControls();
  const { tab } = state;
  const data = state.lists[tab];
  const container = document.getElementById('breakdownTable');
  const count = document.getElementById('breakdownCount');
  if (!data) {
    count.textContent = '';
    container.replaceChildren(h('p', { className: 'text-muted small', textContent: 'Loading…' }));
    return;
  }
  if (data.error) {
    count.textContent = '';
    container.replaceChildren(h('p', { className: 'text-danger small', textContent: `Could not load: ${data.error}` }));
    return;
  }
  if (tab === 'services') renderServicesTable(data, container, count);
  else if (tab === 'downloads') renderDownloadsTable(data, container, count);
  else renderDimensionTable(tab, data, container, count);
  for (const key of state.expanded[tab].keys()) renderDetails(tab, key);
}

/**
 * Renders the services table
 * @param {object} data - the services from the API
 * @param {HTMLElement} container - the table's container
 * @param {HTMLElement} count - the element describing the rows shown
 */
function renderServicesTable(data, container, count) {
  const filter = state.filters.services.trim().toLowerCase();
  const matching = data.services.filter((svc) => !filter || svc.name.toLowerCase().includes(filter));
  const visible = matching.filter((svc) => !state.hideIdle || !svc.isIdle || state.expanded.services.has(svc.name));
  const hiddenCount = matching.length - visible.length;
  count.textContent = hiddenCount > 0 ? `${hiddenCount} idle service${hiddenCount === 1 ? '' : 's'} hidden` : '';
  container.replaceChildren(expandableTable({
    tab: 'services',
    columns: SERVICE_COLUMNS,
    rows: sortRows(visible, SERVICE_COLUMNS, state.sorts.services),
    sort: state.sorts.services,
    onSort: (key) => {
      updateSort(state.sorts.services, SERVICE_COLUMNS.find((c) => c.key === key));
      renderTab();
    },
    keyOf: (r) => r.name,
    labelOf: (r) => r.name,
    rowClass: (r) => (r.isIdle ? 'idle' : ''),
    caption: 'Services',
  }));
}

/**
 * Renders the users or service chains table. The rows are already sorted (and limited) by the API.
 * @param {string} tab - users or chains
 * @param {object} data - the rows from the API
 * @param {HTMLElement} container - the table's container
 * @param {HTMLElement} count - the element describing the rows shown
 */
function renderDimensionTable(tab, data, container, count) {
  const rows = tab === 'users' ? data.users : data.chains;
  const total = tab === 'users' ? data.totalUsers : data.totalChains;
  const noun = tab === 'users' ? 'user' : 'service chain';
  const columns = dimensionColumns(tab);
  const sort = state.sorts[tab];
  const sortLabel = (columns.find((c) => c.key === sort.key)?.label ?? 'compute time').toLowerCase();
  const scope = [
    tab === 'users' && state.userService ? ` of ${state.userService}` : '',
    state.collection ? ` for ${state.collection}` : '',
    state.filters[tab].trim() ? ' matching the filter' : '',
  ].join('');
  const idleHidden = data.idleHidden
    ? ` · ${formatCount(data.idleHidden)} idle ${noun}${data.idleHidden === 1 ? '' : 's'} hidden` : '';
  count.textContent = (total > rows.length
    ? `Top ${rows.length} of ${formatCount(total)} ${noun}s${scope} by ${sortLabel}${sort.dir === 'asc' ? ' (ascending)' : ''}`
    : `${formatCount(total)} ${noun}${total === 1 ? '' : 's'}${scope}`) + idleHidden;
  container.replaceChildren(expandableTable({
    tab,
    columns,
    rows,
    sort,
    onSort: (key) => {
      updateSort(sort, columns.find((c) => c.key === key));
      loadList(tab);
    },
    keyOf: (r) => (tab === 'users' ? r.username : r.name),
    labelOf: (r) => (tab === 'users' ? r.username : displayName(r.name)),
    rowClass: (r) => (r.isIdle ? 'idle' : ''),
    caption: tab === 'users' ? 'Users' : 'Service chains',
  }));
}

/**
 * Renders the download sites table
 * @param {object} data - the download sites from the API
 * @param {HTMLElement} container - the table's container
 * @param {HTMLElement} count - the element describing the rows shown
 */
function renderDownloadsTable(data, container, count) {
  const filter = state.filters.downloads.trim().toLowerCase();
  const visible = data.sites.filter((s) => !filter || s.host.toLowerCase().includes(filter));
  count.textContent = `${formatCount(visible.length)} download site${visible.length === 1 ? '' : 's'}`;
  container.replaceChildren(expandableTable({
    tab: 'downloads',
    columns: DOWNLOAD_COLUMNS,
    rows: sortRows(visible, DOWNLOAD_COLUMNS, state.sorts.downloads),
    sort: state.sorts.downloads,
    onSort: (key) => {
      updateSort(state.sorts.downloads, DOWNLOAD_COLUMNS.find((c) => c.key === key));
      renderTab();
    },
    keyOf: (r) => r.host,
    labelOf: (r) => r.host,
    caption: 'Download sites',
  }));
}

/**
 * Renders the details of an expanded row, if they have loaded
 * @param {string} tab - the row's tab
 * @param {string} key - the row's key
 */
function renderDetails(tab, key) {
  const details = state.expanded[tab].get(key);
  const container = document.getElementById(detailId(tab, key));
  if (!details || !container) return;
  if (tab === 'services') renderServiceDetails(container, key, details);
  else if (tab === 'users') renderUserDetails(container, key, details);
  else if (tab === 'chains') renderChainDetails(container, key, details);
  else renderDownloadSiteDetails(container, key, details);
}

/**
 * Builds the summary line of a detail panel
 * @param {object} totals - the work item totals
 * @param {object} live - the live work
 * @param {(string|Node)[]} [extra] - more to add to the end
 * @returns {HTMLElement} the summary
 */
function detailSummary(totals, live, extra = []) {
  return h('p', { className: 'detail-summary' },
    `${formatCount(totals.processed)} completed (${formatCount(totals.counts.canceled)} canceled) · `
    + `${formatPercent(totals.successRate)} success · avg ${formatDuration(totals.avgDurationMs)} total, `
    + `${formatDuration(totals.avgPodDurationMs)} on pod · ${formatCount(totals.retries)} retry attempts · `
    + `${formatSize(totals.itemsSizeMb)} output · compute ${formatComputeTime(totals.computeMs)} · `
    + `now ${formatCount(live.ready)} ready (est. ${formatComputeTime(live.backlogComputeEstimateMs)} compute, `
    + `${backlogClearText(live)} to clear), ${formatCount(live.running)} running`,
    ...extra);
}

/**
 * Builds the scope note of a detail panel when the tabs are filtered to a collection
 * @returns {HTMLElement|string} the note
 */
function collectionNote() {
  // an empty string rather than null, as it's passed to replaceChildren
  return state.collection
    ? h('p', { className: 'small text-muted mb-2', textContent: `Only the work for collection ${state.collection}.` })
    : '';
}

/**
 * Renders the details of an expanded service
 * @param {HTMLElement} container - the detail container
 * @param {string} name - the service name
 * @param {object} details - the details from the API
 */
function renderServiceDetails(container, name, details) {
  const { totals, live } = details;
  const id = detailId('services', name);
  const completions = h('div', { className: 'viz-card' });
  const durations = h('div', { className: 'viz-card' });
  const histogram = details.histogram ? h('div', { className: 'viz-card' }) : null;
  const pods = podsOf(name);
  container.replaceChildren(
    collectionNote(),
    detailSummary(totals, live),
    h('div', { className: 'row g-3' },
      h('div', { className: 'col-xl-6' }, completions),
      h('div', { className: 'col-xl-6' }, durations),
      histogram ? h('div', { className: 'col-xl-6' }, histogram) : null,
      h('div', { className: 'col-xl-6' },
        h('h4', { className: 'detail-heading', textContent: 'By image' }),
        sortableTable({
          id: `${id}-images`,
          caption: `${name} by image`,
          rows: details.images,
          defaultSort: { key: 'total', dir: 'desc' },
          columns: [
            { key: 'image', label: 'Image', sortValue: (img) => img.image, render: (img) => h('span', { className: 'font-monospace small', textContent: img.image }) },
            { key: 'total', label: 'Completed', numeric: true, sortValue: (img) => img.processed, render: (img) => formatCount(img.processed) },
            { key: 'successRate', label: 'Success', numeric: true, sortValue: (img) => img.successRate ?? -1, render: (img) => successRateCell(img.successRate) },
            { key: 'avg', label: 'Avg total', numeric: true, sortValue: (img) => img.avgDurationMs ?? -1, render: (img) => formatDuration(img.avgDurationMs) },
            { key: 'avgPod', label: 'Avg on pod', numeric: true, sortValue: (img) => img.avgPodDurationMs ?? -1, render: (img) => formatDuration(img.avgPodDurationMs) },
            { key: 'p95', label: 'p95', numeric: true, sortValue: (img) => img.p95DurationMs ?? -1, render: (img) => formatDuration(img.p95DurationMs) },
          ],
        }),
        details.failureCategories ? [
          h('h4', { className: 'detail-heading', textContent: 'Failures and warnings by message category' }),
          sortableTable({
            id: `${id}-failures`,
            caption: `${name} failures by category`,
            rows: details.failureCategories,
            defaultSort: { key: 'count', dir: 'desc' },
            columns: [
              { key: 'status', label: 'Status', sortValue: (f) => f.status, render: (f) => f.status },
              { key: 'category', label: 'Category', sortValue: (f) => f.messageCategory ?? '', render: (f) => f.messageCategory ?? '(none)' },
              { key: 'count', label: 'Work items', numeric: true, sortValue: (f) => f.count, render: (f) => formatCount(f.count) },
            ],
          }),
        ] : h('p', { className: 'small text-muted', textContent: 'Failure categories are not available with a collection filter.' })),
      h('div', { className: 'col-12' },
        h('h4', { className: 'detail-heading', textContent: 'Pods' }),
        pods ? h('p', {
          className: 'detail-summary',
          textContent: [
            `${formatCount(pods.running)} running`, `${formatCount(pods.pending)} pending`,
            `${formatCount(pods.terminating)} terminating`,
            pods.replicas ? `autoscaler ${formatCount(pods.replicas.desired)} desired (max ${formatCount(pods.replicas.max)})` : null,
            recentRestartsDescription(pods.recentRestarts, pods.recentRestartReasons),
          ].filter(Boolean).join(' · '),
        }) : h('p', { className: 'small text-muted', textContent: state.pods?.reason ?? 'Pod information is not available.' })),
      h('div', { className: 'col-12' },
        detailBreakdowns(id, [
          {
            key: 'chains',
            label: 'By service chain',
            render: () => breakdownTable(`${id}-chains`, details.chains,
              { label: 'Service chain', renderName: (r) => navLink('chains', r.name), scopeOf: (r) => withCollection({ service: name, chain: r.name }) },
              `${name} by service chain`),
          },
          {
            key: 'users',
            label: 'By user',
            render: () => breakdownTable(`${id}-users`, details.users.map((u) => ({ ...u, name: u.username })),
              { label: 'User', renderName: (r) => navLink('users', r.name), scopeOf: (r) => withCollection({ service: name, user: r.name }) },
              `${name} by user`),
          },
        ]))));
  renderCompletionsCard(completions, details, 'Work items completed', withCollection({ service: name }));
  renderDurationCard(durations, details, 'Work item duration');
  if (histogram) renderHistogramCard(histogram, details.histogram, 'Duration distribution');
}

/**
 * Builds the job stats line of a detail panel
 * @param {object} jobs - the job stats
 * @returns {string} the line
 */
function jobsText(jobs) {
  return `${formatCount(jobs.total)} jobs finished (${formatCount(jobs.counts.failed)} failed, `
    + `${formatCount(jobs.counts.canceled)} canceled) · avg sync job ${formatDuration(jobs.sync.avgDurationMs)} · `
    + `avg async job ${formatDuration(jobs.async.avgDurationMs)} · `;
}

/**
 * Renders the details of an expanded user
 * @param {HTMLElement} container - the detail container
 * @param {string} username - the user
 * @param {object} details - the details from the API
 */
function renderUserDetails(container, username, details) {
  const { totals, jobs, live } = details;
  const id = detailId('users', username);
  const completions = h('div', { className: 'viz-card' });
  const durations = h('div', { className: 'viz-card' });
  container.replaceChildren(
    collectionNote(),
    detailSummary(totals, live),
    h('p', { className: 'detail-summary' }, jobsText(jobs),
      h('a', { href: details.jobsLink, textContent: 'View jobs in the workflow UI' })),
    h('div', { className: 'row g-3' },
      h('div', { className: 'col-xl-6' }, completions),
      h('div', { className: 'col-xl-6' }, durations),
      h('div', { className: 'col-12' },
        detailBreakdowns(id, [
          {
            key: 'chains',
            label: 'By service chain',
            render: () => breakdownTable(`${id}-chains`, details.chains,
              { label: 'Service chain', renderName: (r) => navLink('chains', r.name), scopeOf: (r) => withCollection({ user: username, chain: r.name }) },
              `${username} by service chain`),
          },
          {
            key: 'services',
            label: 'By service',
            render: () => breakdownTable(`${id}-services`, details.services,
              { label: 'Service', renderName: (r) => navLink('services', r.name), scopeOf: (r) => withCollection({ user: username, service: r.name }) },
              `${username} by service`),
          },
        ]))));
  renderCompletionsCard(completions, details, 'Work items completed', withCollection({ user: username }));
  renderDurationCard(durations, details, 'Work item duration');
}

/**
 * Renders the details of an expanded service chain
 * @param {HTMLElement} container - the detail container
 * @param {string} chain - the service chain
 * @param {object} details - the details from the API
 */
function renderChainDetails(container, chain, details) {
  const { totals, jobs, live } = details;
  const id = detailId('chains', chain);
  const completions = h('div', { className: 'viz-card' });
  const durations = h('div', { className: 'viz-card' });
  container.replaceChildren(
    collectionNote(),
    detailSummary(totals, live),
    h('p', { className: 'detail-summary', textContent: jobsText(jobs).replace(/ · $/, '') }),
    h('div', { className: 'row g-3' },
      h('div', { className: 'col-xl-6' }, completions),
      h('div', { className: 'col-xl-6' }, durations),
      h('div', { className: 'col-12' },
        detailBreakdowns(id, [
          {
            key: 'services',
            label: 'By service',
            render: () => breakdownTable(`${id}-services`, details.services,
              { label: 'Service', renderName: (r) => navLink('services', r.name), scopeOf: (r) => withCollection({ chain, service: r.name }) },
              `${displayName(chain)} by service`),
          },
          {
            key: 'users',
            label: 'By user',
            render: () => breakdownTable(`${id}-users`, details.users,
              { label: 'User', renderName: (r) => navLink('users', r.name), scopeOf: (r) => withCollection({ chain, user: r.name }) },
              `${displayName(chain)} by user`),
          },
          {
            key: 'collections',
            label: 'By collection',
            render: () => breakdownTable(`${id}-collections`, details.collections,
              { label: 'Collection', renderName: (r) => collectionLink(r.name), scopeOf: (r) => ({ chain, collection: r.name || undefined }) },
              `${displayName(chain)} by collection`),
          },
        ]))));
  renderCompletionsCard(completions, details, 'Work items completed', withCollection({ chain }));
  renderDurationCard(durations, details, 'Work item duration');
}

/**
 * Renders the details of an expanded download site
 * @param {HTMLElement} container - the detail container
 * @param {string} host - the host
 * @param {object} details - the details from the API
 */
function renderDownloadSiteDetails(container, host, details) {
  const { totals, series, range } = details;
  const id = detailId('downloads', host);
  const downloads = h('div', { className: 'viz-card' });
  const times = h('div', { className: 'viz-card' });
  container.replaceChildren(
    h('p', { className: 'detail-summary' },
      `${formatCount(totals.downloads)} downloads · ${formatSize(totals.bytes / BYTES_PER_MB)} · `
      + `avg ${formatDuration(totals.avgDownloadMs)} · max ${formatDuration(totals.maxDownloadMs)} · `
      + `${formatCount(totals.workItems)} work items, ${formatPercent(totals.successRate)} success`),
    h('div', { className: 'row g-3' },
      h('div', { className: 'col-xl-6' }, downloads),
      h('div', { className: 'col-xl-6' }, times),
      h('div', { className: 'col-12' },
        h('h4', { className: 'detail-heading', textContent: 'By service' }),
        sortableTable({
          id: `${id}-services`,
          caption: `${host} by service`,
          rows: details.services,
          defaultSort: { key: 'downloads', dir: 'desc' },
          columns: [
            { key: 'name', label: 'Service', sortValue: (r) => r.name, render: (r) => navLink('services', r.name) },
            ...DOWNLOAD_COLUMNS.filter((c) => !['host', 'services'].includes(c.key)),
          ],
        }))));
  const xLabel = (i) => formatTimeLabel(new Date(series[i].t), spanOf(range));
  const tooltipTitle = (i) => bucketTitle(range, series[i].t);
  const seriesTable = (title, columns) => () => sortableTable({
    id: `${id}-${cssId(title)}`,
    caption: title,
    rows: series,
    defaultSort: { key: 't', dir: 'asc' },
    columns: [{ key: 't', label: 'Time', sortValue: (p) => new Date(p.t).getTime(), render: (p) => bucketTitle(range, p.t) }, ...columns],
  });
  chartCard(downloads, {
    title: 'Downloads',
    subtitle: `Per ${describeBucket(range.bucketMs)}`,
    renderChart: (el) => columnChart(el, {
      count: series.length, series: DOWNLOAD_SERIES, valueAt: (i, key) => series[i][key], xLabel, tooltipTitle,
      formatValue: formatCount, formatTick: formatCompact, tickStep: niceCountStep, ariaLabel: `Downloads from ${host}`,
    }),
    renderTable: seriesTable('Downloads', [
      { key: 'downloads', label: 'Downloads', numeric: true, sortValue: (p) => p.downloads, render: (p) => formatCount(p.downloads) },
      { key: 'bytes', label: 'Data', numeric: true, sortValue: (p) => p.bytes, render: (p) => formatSize(p.bytes / BYTES_PER_MB) },
    ]),
  });
  chartCard(times, {
    title: 'Download time',
    subtitle: 'Average time per download',
    legend: legend(DOWNLOAD_TIME_SERIES, 'line'),
    renderChart: (el) => lineChart(el, {
      count: series.length, series: DOWNLOAD_TIME_SERIES, valueAt: (i, key) => series[i][key], xLabel, tooltipTitle,
      formatValue: formatDuration, formatTick: (v) => (v === 0 ? '0' : formatDuration(v)), tickStep: niceDurationStep,
      ariaLabel: `Average download time from ${host}`,
    }),
    renderTable: seriesTable('Download time', [
      { key: 'avg', label: 'Average download time', numeric: true, sortValue: (p) => p.avgDownloadMs ?? -1, render: (p) => formatDuration(p.avgDownloadMs) },
    ]),
  });
}

/**
 * Renders every section from the loaded data
 */
function renderAll() {
  renderStatus();
  renderKpis();
  renderCharts();
  renderJobs();
  renderRunningJobs();
  renderUserServiceOptions();
  renderCollectionOptions();
  renderTab();
}

/**
 * Re-renders everything shown from the loaded data, e.g. after a display option changes
 */
function rerender() {
  if (state.summary) renderAll();
}

// -------------------------------------------------------------------------------------------------
// Filters and controls
// -------------------------------------------------------------------------------------------------

/**
 * Converts a Date to the value of a datetime-local input, in the viewer's time zone
 * @param {Date} date - the date
 * @returns {string} the input value
 */
function toLocalInput(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Updates the range and refresh controls, and the page URL, from the current state
 */
function syncControls() {
  for (const button of document.querySelectorAll('#rangePresets [data-range]')) {
    const selected = button.dataset.range === (state.range.preset ?? 'custom');
    button.classList.toggle('active', selected);
    button.setAttribute('aria-pressed', String(selected));
  }
  const custom = document.getElementById('customRange');
  custom.hidden = Boolean(state.range.preset) && custom.dataset.open !== 'true';
  document.getElementById('autoRefresh').value = String(state.refreshSeconds);

  const params = rangeParams();
  if (state.range.preset === DEFAULT_PRESET) params.delete('range');
  if (state.refreshSeconds) params.set('refresh', String(state.refreshSeconds));
  if (state.tab !== DEFAULT_TAB) params.set('tab', state.tab);
  if (state.collection) params.set('collection', state.collection);
  if (state.showCanceled) params.set('canceled', 'true');
  const qs = params.toString();
  window.history.replaceState(null, '', `${window.location.pathname}${qs ? `?${qs}` : ''}`);
}

/**
 * Restarts the auto refresh timer for the current setting
 */
function scheduleRefresh() {
  clearInterval(state.timer);
  state.timer = null;
  if (state.refreshSeconds > 0) {
    state.timer = setInterval(() => {
      if (!document.hidden) refresh();
    }, state.refreshSeconds * 1000);
  }
}

/**
 * Selects a time range and reloads the page's data
 * @param {object} range - a preset ({ preset }) or custom ({ start, end }) range
 */
function selectRange(range) {
  state.range = range;
  syncControls();
  refresh();
}

/**
 * Selects a breakdown tab
 * @param {string} tab - the tab
 */
function selectTab(tab) {
  state.tab = tab;
  syncControls();
  renderTab();
  if (state.staleTabs.has(tab) || !state.lists[tab]) loadTab(tab);
}

/**
 * Filters the service chain, service, and user tabs to a collection, and reloads them
 * @param {string} collection - the collection concept ID, or '' for every collection
 */
function setCollection(collection) {
  state.collection = collection.trim();
  document.getElementById('collectionFilter').value = state.collection;
  syncControls();
  // the download sites aren't filtered by collection
  for (const tab of ['chains', 'services', 'users']) state.staleTabs.add(tab);
  if (state.staleTabs.has(state.tab)) loadTab(state.tab);
}

/**
 * Reads the initial state from the page URL
 */
function readUrl() {
  const params = new URLSearchParams(window.location.search);
  const start = params.get('start');
  if (start) {
    const end = params.get('end');
    state.range = { start: new Date(start), end: end ? new Date(end) : new Date() };
  } else {
    const preset = params.get('range');
    state.range = { preset: PRESETS.includes(preset) ? preset : DEFAULT_PRESET };
  }
  const refreshSeconds = Number(params.get('refresh'));
  state.refreshSeconds = REFRESH_OPTIONS.includes(refreshSeconds) ? refreshSeconds : 0;
  const tab = params.get('tab');
  state.tab = TABS.some((t) => t.key === tab) ? tab : DEFAULT_TAB;
  state.collection = params.get('collection') ?? '';
  state.showCanceled = params.get('canceled') === 'true';
}

/**
 * Wires up the filter controls
 */
function initControls() {
  const presets = document.getElementById('rangePresets');
  for (const preset of PRESETS) {
    presets.append(h('button', {
      type: 'button', className: 'btn btn-outline-primary', dataset: { range: preset }, textContent: preset,
      onClick: () => {
        document.getElementById('customRange').dataset.open = 'false';
        selectRange({ preset });
      },
    }));
  }
  presets.append(h('button', {
    type: 'button',
    className: 'btn btn-outline-primary',
    dataset: { range: 'custom' },
    textContent: 'Custom…',
    onClick: () => {
      const form = document.getElementById('customRange');
      form.dataset.open = 'true';
      const end = state.range.end ?? new Date();
      const start = state.range.start ?? new Date(end.getTime() - 24 * 60 * 60000);
      form.elements.start.value = toLocalInput(start);
      form.elements.end.value = toLocalInput(end);
      syncControls();
      form.elements.start.focus();
    },
  }));

  document.getElementById('customRange').addEventListener('submit', (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const start = new Date(form.elements.start.value);
    const end = new Date(form.elements.end.value);
    const message = form.querySelector('.form-message');
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
      message.textContent = 'Choose both a start and end time.';
    } else if (start >= end) {
      message.textContent = 'The start must be before the end.';
    } else {
      message.textContent = '';
      selectRange({ start, end });
    }
  });

  const autoRefresh = document.getElementById('autoRefresh');
  for (const seconds of REFRESH_OPTIONS) {
    autoRefresh.append(h('option', { value: String(seconds), textContent: seconds === 0 ? 'Off' : `Every ${formatDuration(seconds * 1000)}` }));
  }
  autoRefresh.addEventListener('change', () => {
    state.refreshSeconds = Number(autoRefresh.value);
    syncControls();
    scheduleRefresh();
  });
  document.getElementById('refreshNow').addEventListener('click', () => refresh());
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.refreshSeconds > 0) refresh();
  });

  document.getElementById('breakdownFilter').addEventListener('input', (event) => {
    const { tab } = state;
    state.filters[tab] = event.target.value;
    if (tab === 'users' || tab === 'chains') {
      // the API filters these, so it finds rows beyond the top ones - wait for a pause in typing
      clearTimeout(state.filterTimer);
      state.filterTimer = setTimeout(() => loadList(tab), 300);
    } else {
      renderTab();
    }
  });
  const collectionFilter = document.getElementById('collectionFilter');
  collectionFilter.value = state.collection;
  collectionFilter.addEventListener('focus', () => loadCollections());
  const applyCollection = () => {
    if (collectionFilter.value.trim() !== state.collection) setCollection(collectionFilter.value);
  };
  collectionFilter.addEventListener('change', applyCollection);
  collectionFilter.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') applyCollection();
  });
  document.getElementById('userService').addEventListener('change', (event) => {
    state.userService = event.target.value;
    // the job columns are hidden with a service, so they can't stay the sort
    if (state.userService && JOB_COLUMN_KEYS.includes(state.sorts.users.key)) {
      state.sorts.users = { key: 'computeMs', dir: 'desc' };
    }
    loadList('users');
  });
  const hideIdle = document.getElementById('hideIdle');
  hideIdle.checked = state.hideIdle;
  hideIdle.addEventListener('change', () => {
    state.hideIdle = hideIdle.checked;
    // the services are filtered here, and the service chains by the API
    state.staleTabs.add('chains');
    if (state.tab === 'chains') loadList('chains');
    else renderTab();
  });

  const statusJobsDialog = document.getElementById('statusJobsDialog');
  document.getElementById('statusJobsClose').addEventListener('click', () => statusJobsDialog.close());
  // a click on the backdrop (outside the dialog's content) closes it
  statusJobsDialog.addEventListener('click', (event) => {
    if (event.target === statusJobsDialog) statusJobsDialog.close();
  });
  statusJobsDialog.addEventListener('close', () => state.statusJobsController?.abort());

  const runningJobsButton = document.getElementById('showRunningJobs');
  runningJobsButton.addEventListener('click', () => {
    state.showRunningJobs = !state.showRunningJobs;
    runningJobsButton.setAttribute('aria-expanded', String(state.showRunningJobs));
    runningJobsButton.textContent = state.showRunningJobs ? 'Hide running jobs' : 'Show longest running jobs';
    const container = document.getElementById('runningJobs');
    container.hidden = !state.showRunningJobs;
    if (state.showRunningJobs) {
      container.replaceChildren(h('p', { className: 'text-muted small', textContent: 'Loading…' }));
      loadRunningJobs();
    }
  });
}

readUrl();
initControls();
syncControls();
renderTabControls();
scheduleRefresh();
refresh();
