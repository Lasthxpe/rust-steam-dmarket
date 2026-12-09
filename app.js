import { createHighlightWatch, meetsHighlightThreshold } from './highlight-watch.mjs';

const el = id => document.getElementById(id);
const dashboardTitle = document.title;
const counts = new Intl.NumberFormat();
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const entryUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });
const signedPercent = new Intl.NumberFormat('en-US', {
  style: 'percent', signDisplay: 'exceptZero', minimumFractionDigits: 2, maximumFractionDigits: 2,
});
const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const headings = Array.from(document.querySelectorAll('th[data-sort]'));
const sortColumn = el('sort-column');
const sortDirection = el('sort-direction');
const columnLabels = new Map(Array.from(sortColumn.options, option => [option.value, option.label]));
const refreshButton = el('refresh');
const autoRefresh = el('auto-refresh');
const autoRefreshMinutes = el('auto-refresh-minutes');
const autoRefreshIntervalStatus = el('auto-refresh-interval-status');
const browserAlerts = el('browser-alerts');
const steamVolumeToggle = el('show-steam-volume');
const volumeToggle = el('show-sales-volume');
const volumePeriods = document.querySelectorAll('input[name="sales-volume-period"]');
let showSalesVolume = false;
let showSteamVolume = false;
let salesVolumePeriod = '7d';
const steamDelay = el('steam-delay');
const saveSteamDelay = el('save-steam-delay');
const steamDelayStatus = el('steam-delay-status');
const resetWatchlistDialog = el('reset-watchlist-dialog');
const resetWatchlistConfirm = el('confirm-reset-watchlist');
const resetWatchlistCancel = el('cancel-reset-watchlist');
const resetWatchlistError = el('reset-watchlist-error');
const highlightToggle = el('toggle-highlighting');
const highlightedOnlyToggle = el('highlighted-only');
const highlightThresholdInput = el('highlight-threshold');
const highlightThresholdStatus = el('highlight-threshold-status');
const addSkinButton = el('add-skin');
const inventoryDialog = el('inventory-dialog');
const inventoryProfile = el('inventory-profile');
const inventoryPreviewButton = el('inventory-preview-button');
const inventoryAddButton = el('inventory-add');
const inventoryUpdateLocks = el('inventory-update-locks');
const inventoryCloseButton = el('inventory-close');
const skinDialog = el('skin-dialog');
const skinForm = el('skin-form');
const skinName = el('skin-name');
const skinEntry = el('skin-entry');
const skinQuantity = el('skin-quantity');
const removeConfirmation = el('remove-confirmation');
const startRemoveButton = el('start-remove-skin');
const highlightWatch = createHighlightWatch(qualifiesForHighlight);
const minuteMs = 60_000;
const defaultAutoRefreshInterval = 10 * minuteMs;
const defaultHighlightPercent = 75;
const preferenceControls = [
  volumeToggle, steamVolumeToggle, ...volumePeriods,
  autoRefresh, browserAlerts, highlightToggle, highlightedOnlyToggle, sortColumn, sortDirection, el('clear-filters'),
  ...headings.map(heading => heading.querySelector('button')),
  ...el('auto-refresh-interval-form').elements, ...el('highlight-threshold-form').elements,
];
let preferencesLoaded = false;
let preferenceChanges = 0;
let preferenceSaving = false;
let highlightPercent = defaultHighlightPercent;
const retrySkinIconAt = new Map();
let sort = 'name';
let ascending = true;
const submittingSkinRefresh = new Set();
let renderedRows = new Map();
let heldSortValues = null;
let state;
let polling;
let actionMessage = '';
let autoRefreshAt = 0;
let autoRefreshInterval = defaultAutoRefreshInterval;
let autoRefreshRetryAt = 0;
let autoRefreshNeedsDeadline = false;
let alertsEnabled = false;
let highlightingEnabled = true;
let highlightedOnly = false;
let savedSteamInterval;
let steamDelaySaving = false;
let syncPending = null;
let refreshPending = false;
let stopPending = false;
let notificationFailed = false;
let editingSkin = null;
let watchlistPending = false;
let inventoryMode = '';
let inventoryAction = null;
let inventoryRows = [];
let inventoryUnverifiedCount = 0;
let keepLoadingInventory = false;

function setText(element, value) {
  if (element.textContent !== value) element.textContent = value;
}

function setButtonText(button, value) {
  setText(button.querySelector('[data-button-label]') ?? button, value);
}

function prependSkinIcon(container, source) {
  if (!source || retrySkinIconAt.get(source) > Date.now()) return;
  retrySkinIconAt.delete(source);
  const image = document.createElement('img');
  image.className = 'skin-icon';
  image.alt = '';
  image.width = 38;
  image.height = 38;
  image.loading = 'lazy';
  image.decoding = 'async';
  image.referrerPolicy = 'no-referrer';
  image.addEventListener('error', () => {
    retrySkinIconAt.set(source, Date.now() + 5 * 60_000);
    image.remove();
  }, { once: true });
  image.src = source;
  container.prepend(image);
}

function targetQuote(row) {
  return row.target.market ?? row.dmarket;
}

function dmarketError(row) {
  return row.dmarketError ?? state.dmarketError;
}

function targetToAskRatio(row) {
  const ask = row.steam?.ask;
  const bid = targetQuote(row)?.bid;
  if (row.steamError || (!row.target.market && dmarketError(row)) || bid == null || !(ask > 0)) return null;
  return bid / ask;
}

function askSpread(row) {
  const steamAsk = row.steam?.ask;
  const dmarketAsk = row.dmarket?.ask;
  if (row.steamError || dmarketError(row) || !(steamAsk > 0) || !(dmarketAsk > 0)) return null;
  return (dmarketAsk - steamAsk) / steamAsk;
}

function qualifiesForHighlight(ratio) {
  return meetsHighlightThreshold(ratio, highlightPercent);
}

function sortValue(row) {
  if (sort === 'usd') return row.entryPrice;
  if (sort === 'dmarket') return row.dmarket?.ask;
  if (sort === 'askSpread') return askSpread(row);
  if (sort === 'target') return targetQuote(row)?.bid;
  if (sort === 'targetSale') return row.target.sale?.grossCents;
  if (sort === 'ask' || sort === 'bid') return row.steam?.[sort];
  return row[sort];
}

function compare(a, b) {
  const left = heldSortValues?.has(a.id) ? heldSortValues.get(a.id) : sortValue(a);
  const right = heldSortValues?.has(b.id) ? heldSortValues.get(b.id) : sortValue(b);
  if (left == null) return right == null ? 0 : 1;
  if (right == null) return -1;
  const order = sort === 'name' ? collator.compare(left, right) : left - right;
  return ascending ? order : -order;
}

function appendLock(quantity, locked, total) {
  if (!locked) return;
  const mark = document.createElement('span');
  mark.className = 'qty-lock';
  mark.title = `${counts.format(locked)} of ${counts.format(total)} units trade locked`;
  mark.setAttribute('role', 'img');
  mark.setAttribute('aria-label', mark.title);
  const icon = document.createElement('i');
  icon.setAttribute('aria-hidden', 'true');
  mark.append(icon);
  if (locked < total) mark.append(counts.format(locked));
  quantity.append(mark);
}

function cell(tr, column, value, info) {
  const td = tr.insertCell();
  td.setAttribute('role', 'cell');
  td.dataset.column = column;
  td.append(value ?? '—');
  if (value == null) td.className = 'missing';
  if (info) {
    td.title = info;
    if (value == null) td.setAttribute('aria-label', columnLabels.get(column) + '. ' + info);
  }
  return td;
}

function quoteCell(tr, column, quote, side, error, unmatched) {
  const hasQuote = quote?.[side] != null;
  const checked = quote ? `Checked ${time.format(new Date(quote.at))}` : '';
  const details = [checked, error, hasQuote && error && 'Showing the last available quote',
    !hasQuote && (quote ? unmatched : 'Awaiting quote')].filter(Boolean).join('. ');
  const td = cell(tr, column, hasQuote ? usd.format(quote[side]) : null, details);
  if (error) {
    const note = document.createElement('small');
    note.className = 'quote-warning';
    note.textContent = hasQuote ? 'Stale' : 'Unavailable';
    td.append(note);
  }
  return td;
}

function targetPriceCell(tr, row) {
  const quote = targetQuote(row);
  const sourceError = row.target.market ? '' : dmarketError(row);
  const td = quoteCell(tr, 'target', quote, 'bid', sourceError, 'No DMarket target returned');
  if (!highlightingEnabled) return;
  const ratio = targetToAskRatio(row);
  if (!qualifiesForHighlight(ratio)) return;
  tr.classList.add('target-match');
  const comparison = document.createElement('small');
  comparison.className = 'target-comparison';
  comparison.textContent = `${signedPercent.format(ratio - 1)} vs Steam ask`;
  td.append(comparison);
}

function targetSaleCell(tr, row) {
  const { sale, error } = row.target;
  if (!sale) {
    const td = cell(tr, 'targetSale', null, row.open ? error ?? 'Target ladder unchecked.' : 'No open units.');
    if (row.open && error) {
      const note = document.createElement('small');
      note.className = 'quote-warning';
      note.textContent = 'Unavailable';
      td.append(note);
    }
    return;
  }
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ladder-trigger';
  button.dataset.ladder = row.id;
  const total = usd.format(sale.grossCents / 100);
  button.textContent = total;
  button.setAttribute('aria-label', `Instant sell ${total} for ${row.name}. Show target ladder`);
  const td = cell(tr, 'targetSale', button);
  const coverage = document.createElement('small');
  coverage.textContent = `${counts.format(sale.filled)} / ${counts.format(row.open)} units`;
  td.append(coverage);

  const tip = document.createElement('div');
  tip.className = 'ladder-tip';
  tip.id = 'ladder-' + row.id;
  tip.setAttribute('role', 'tooltip');
  tip.setAttribute('popover', 'manual');
  tip.hidden = true;
  td.append(tip);
  button.setAttribute('aria-describedby', tip.id);
  function show() {
    if (!tip.hidden) return;
    if (!tip.hasChildNodes()) renderLadder(tip, row, total);
    openQuoteCard?.hide();
    openQuoteCard = { link: button, tip, hide };
    tip.hidden = false;
    tip.showPopover?.();
    positionQuoteCard();
  }
  function hide() {
    if (openQuoteCard?.tip === tip) openQuoteCard = null;
    tip.hidePopover?.();
    tip.hidden = true;
  }
  td.addEventListener('pointerenter', show);
  td.addEventListener('pointerleave', () => { if (!td.contains(document.activeElement)) hide(); });
  button.addEventListener('focus', show);
  button.addEventListener('click', show);
  td.addEventListener('focusout', event => { if (!td.contains(event.relatedTarget)) hide(); });
}

function renderLadder(tip, row, total) {
  const { sale, market } = row.target;
  const heading = document.createElement('strong');
  heading.textContent = 'DMarket target ladder';
  const gross = document.createElement('span');
  gross.className = 'ladder-total';
  gross.textContent = total;
  const summary = document.createElement('p');
  summary.textContent = `${counts.format(sale.filled)} of ${counts.format(row.open)} units · Before fees`;
  tip.append(heading, gross, summary);
  if (sale.fills.length) {
    const levels = document.createElement('dl');
    levels.className = 'ladder-levels';
    for (const fill of sale.fills) {
      const price = document.createElement('dt');
      price.textContent = usd.format(fill.priceCents / 100);
      const units = document.createElement('dd');
      units.textContent = `${counts.format(fill.quantity)} ${fill.quantity === 1 ? 'unit' : 'units'}`;
      levels.append(price, units);
    }
    tip.append(levels);
  }
  const notes = document.createElement('small');
  notes.textContent = [
    row.lockedQuantity && `${counts.format(row.lockedQuantity)} trade locked`,
    sale.unfilled && `${counts.format(sale.unfilled)} without a matching bid`,
    `Checked ${time.format(new Date(market.at))}`,
  ].filter(Boolean).join(' · ');
  tip.append(notes);
}

let openQuoteCard = null;

function positionQuoteCard() {
  if (!openQuoteCard) return;
  const { link, tip, hide } = openQuoteCard;
  const anchor = link.getBoundingClientRect();
  if (!link.isConnected || anchor.bottom <= 0 || anchor.top >= window.innerHeight) {
    hide();
    return;
  }
  const roomBelow = window.innerHeight - anchor.bottom;
  const top = roomBelow >= tip.offsetHeight + 8 || roomBelow >= anchor.top
    ? anchor.bottom : anchor.top - tip.offsetHeight;
  tip.style.top = Math.max(4, Math.min(top, window.innerHeight - tip.offsetHeight - 4)) + 'px';
  tip.style.left = Math.max(8, Math.min(anchor.left, document.documentElement.clientWidth - tip.offsetWidth - 8)) + 'px';
}

document.addEventListener('pointerdown', event => {
  if (openQuoteCard && !openQuoteCard.tip.contains(event.target) && !openQuoteCard.link.contains(event.target)) {
    openQuoteCard.hide();
  }
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') openQuoteCard?.hide();
});
window.addEventListener('scroll', positionQuoteCard, true);
window.addEventListener('resize', positionQuoteCard);

function volumeHover(link, row) {
  const wrapper = document.createElement('div');
  wrapper.className = 'volume-hover';
  const tip = document.createElement('span');
  tip.className = 'volume-tip';
  tip.id = 'volume-' + row.id;
  tip.setAttribute('role', 'tooltip');
  tip.setAttribute('aria-live', 'polite');
  tip.setAttribute('popover', 'manual');
  tip.hidden = true;
  const heading = document.createElement('span');
  heading.className = 'volume-heading';
  heading.textContent = 'Sales · SCMM';
  const periodLabel = document.createElement('span');
  periodLabel.className = 'volume-period';
  const markets = document.createElement('div');
  markets.className = 'volume-markets';
  tip.append(heading, periodLabel, markets);
  link.setAttribute('aria-describedby', tip.id);
  wrapper.append(link, tip);
  let sequence = 0;
  function hide() {
    if (openQuoteCard?.tip === tip) openQuoteCard = null;
    tip.hidePopover?.();
    tip.hidden = true;
    sequence++;
  }
  async function loadMarket(market, label, current, period) {
    const column = document.createElement('div');
    const name = document.createElement('span');
    name.textContent = label;
    const amount = document.createElement('strong');
    amount.textContent = '…';
    const note = document.createElement('small');
    column.append(name, amount, note);
    markets.append(column);
    let sales;
    try {
      const response = await fetch(`/api/sales-volume/${row.id}?market=${market}`);
      if (response.ok) {
        const result = await response.json();
        if (result.period === period) sales = result.sales;
      }
    } catch { /* Display unavailable for this market while the other can still load. */ }
    if (current !== sequence || !tip.isConnected || period !== salesVolumePeriod) return;
    amount.textContent = sales ? counts.format(sales.volume) : '—';
    const days = Number.parseInt(period, 10);
    note.textContent = sales ? [
      sales.observedDays < days && `${sales.observedDays}/${days} days recorded`,
      sales.stale && 'Stale',
    ].filter(Boolean).join(' · ') : 'Unavailable';
    positionQuoteCard();
  }
  function show() {
    if (!tip.hidden || !(showSalesVolume || showSteamVolume)) return;
    const current = ++sequence;
    const period = salesVolumePeriod;
    openQuoteCard?.hide();
    openQuoteCard = { link, tip, hide };
    periodLabel.textContent = period === '7d' ? '7 days' : '30 days';
    markets.replaceChildren();
    if (showSteamVolume) void loadMarket('steam', 'Steam', current, period);
    if (showSalesVolume) void loadMarket('dmarket', 'DMarket', current, period);
    tip.hidden = false;
    tip.showPopover?.();
    positionQuoteCard();
  }
  wrapper.addEventListener('pointerenter', show);
  wrapper.addEventListener('pointerleave', () => { if (!wrapper.contains(document.activeElement)) hide(); });
  link.addEventListener('focus', show);
  wrapper.addEventListener('focusout', event => { if (!wrapper.contains(event.relatedTarget)) hide(); });
  wrapper.addEventListener('keydown', event => { if (event.key === 'Escape') hide(); });
  return wrapper;
}

async function refreshSkin(row) {
  if (submittingSkinRefresh.has(row.id) || row.skinCheck?.status === 'pending') return;
  if (['ask', 'bid', 'dmarket', 'target', 'targetSale', 'askSpread'].includes(sort)) {
    heldSortValues ??= new Map(state.rows.map(item => [item.id, sortValue(item)]));
  }
  submittingSkinRefresh.add(row.id);
  actionMessage = '';
  render();
  try {
    const response = await fetch(`/api/refresh/${encodeURIComponent(row.id)}`, { method: 'POST' });
    if (!response.ok) throw new Error((await response.json()).error);
    await syncPending;
    await sync();
  } catch (error) {
    actionMessage = `Could not start refresh for ${row.name}. ${error.message || 'Try again.'}`;
  } finally {
    submittingSkinRefresh.delete(row.id);
    render();
  }
}

function priceRow(row) {
  const tr = document.createElement('tr');
  tr.setAttribute('role', 'row');
  const name = document.createElement('th');
  name.scope = 'row';
  name.setAttribute('role', 'rowheader');
  const a = document.createElement('a');
  const title = document.createElement('span');
  title.textContent = row.name;
  a.append(title);
  prependSkinIcon(a, row.iconPath ?? row.iconUrl);
  a.href = row.steamUrl;
  a.dataset.skinLink = row.id;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  const skin = document.createElement('div');
  skin.className = 'skin-name';
  const edit = document.createElement('button');
  edit.type = 'button';
  edit.className = 'edit-skin';
  edit.dataset.editSkin = row.id;
  edit.textContent = 'Edit';
  edit.setAttribute('aria-label', `Edit ${row.name}`);
  edit.addEventListener('click', () => openSkinDialog(row));
  const actions = document.createElement('div');
  actions.className = 'skin-actions';
  const refresh = document.createElement('button');
  refresh.type = 'button';
  refresh.dataset.refreshSkin = row.id;
  refresh.className = 'edit-skin refresh-skin';
  const pending = submittingSkinRefresh.has(row.id) || row.skinCheck?.status === 'pending';
  const status = pending ? 'pending' : row.skinCheck?.status;
  refresh.dataset.status = status ?? '';
  refresh.textContent = ({ pending: '…', done: '✓', error: '!' })[status] ?? '↻';
  refresh.title = pending ? `Checking prices for ${row.name}`
    : [`Refresh prices for ${row.name}`, row.skinCheck?.message].filter(Boolean).join(' · ');
  refresh.setAttribute('aria-label', refresh.title);
  refresh.setAttribute('aria-disabled', String(pending));
  refresh.addEventListener('click', () => void refreshSkin(row));
  actions.append(refresh, edit);
  skin.append((showSalesVolume || showSteamVolume) ? volumeHover(a, row) : a, actions);
  name.append(skin);
  tr.append(name);
  const steamError = row.steamError;
  quoteCell(tr, 'ask', row.steam, 'ask', steamError, 'No Steam sell listing returned');
  quoteCell(tr, 'bid', row.steam, 'bid', steamError, 'No Steam buy order returned');
  const marketError = dmarketError(row);
  quoteCell(tr, 'dmarket', row.dmarket, 'ask', marketError, 'No DMarket listing returned');
  targetPriceCell(tr, row);
  const spread = askSpread(row);
  cell(tr, 'askSpread', spread === null ? null : signedPercent.format(spread),
    spread === null ? 'Requires a current ask from both markets.' : 'DMarket ask compared with Steam ask');
  cell(tr, 'usd', row.entryPrice == null ? null : entryUsd.format(row.entryPrice), 'Entry price per unit');
  const quantity = cell(tr, 'open', counts.format(row.open));
  appendLock(quantity, row.lockedQuantity, row.open);
  targetSaleCell(tr, row);
  return tr;
}

function renderRows(rows) {
  const tbody = el('prices');
  const focused = document.activeElement;
  const hadFocus = tbody.contains(focused);
  const visible = new Map();
  let next = tbody.firstElementChild;
  for (const row of rows) {
    // Polls update individual prices. Keep unchanged controls and thumbnails mounted.
    const signature = JSON.stringify([row, submittingSkinRefresh.has(row.id), highlightingEnabled, highlightPercent, state.dmarketError, showSalesVolume, showSteamVolume, salesVolumePeriod]);
    let entry = renderedRows.get(row.id);
    if (entry?.signature !== signature) {
      const tr = priceRow(row);
      if (entry) {
        if (entry.tr === next) next = tr;
        entry.tr.replaceWith(tr);
      }
      entry = { tr, signature };
    }
    visible.set(row.id, entry);
    if (entry.tr !== next) tbody.insertBefore(entry.tr, next);
    next = entry.tr.nextElementSibling;
  }
  for (const [id, entry] of renderedRows) {
    if (!visible.has(id)) entry.tr.remove();
  }
  renderedRows = visible;
  if (hadFocus && document.activeElement !== focused) {
    const { editSkin, refreshSkin, skinLink, ladder } = focused.dataset;
    const entry = visible.get(editSkin ?? refreshSkin ?? skinLink ?? ladder);
    const target = entry?.tr.querySelector(editSkin ? '[data-edit-skin]' : refreshSkin ? '[data-refresh-skin]' : ladder ? '.ladder-trigger' : '[data-skin-link]');
    (target ?? (state.rows.length ? el('search') : addSkinButton)).focus({ preventScroll: true });
  }
}

function askFilter() {
  const min = el('min-ask'), max = el('max-ask');
  const lower = min.value === '' ? null : min.valueAsNumber;
  const upper = max.value === '' ? null : max.valueAsNumber;
  const invalid = !min.validity.valid || !max.validity.valid || (lower !== null && upper !== null && lower > upper);
  return { lower, upper, invalid, active: invalid || lower !== null || upper !== null };
}

function renderWatchlistView(visible, query, range) {
  const total = state.rows.length;
  const filtered = Boolean(query || highlightedOnly || range.active);
  const count = filtered && total ? `${counts.format(visible.length)} of ${counts.format(total)}` : counts.format(total);
  setText(el('visible-count'), `${count} ${total === 1 ? 'skin' : 'skins'}`);
  el('watchlist-tools').hidden = !total;
  el('range-error').hidden = !range.invalid;
  el('reset-view').disabled = !filtered || preferenceSaving;
  el('watchlist-empty').hidden = Boolean(total);
  el('watchlist-no-results').hidden = !total || Boolean(visible.length);
  el('price-table').hidden = !visible.length;
  if (total && !visible.length) {
    const message = range.invalid ? 'Check the Steam ask range.' : query || range.active ? 'No skins match these filters.' : 'No skins currently meet the highlight rule.';
    setText(el('no-results-text'), message);
  }
  sortColumn.value = sort;
  const direction = sort === 'name' ? (ascending ? 'A to Z' : 'Z to A') : (ascending ? 'Low to high' : 'High to low');
  setButtonText(sortDirection, direction);
  sortDirection.setAttribute('aria-label', `${direction}. Reverse sort order`);
  for (const th of headings) {
    if (th.dataset.sort === sort) th.setAttribute('aria-sort', ascending ? 'ascending' : 'descending');
    else th.removeAttribute('aria-sort');
  }
}

const clockTime = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
function activityTime(date) {
  return date.toDateString() === new Date().toDateString() ? clockTime.format(date) : time.format(date);
}

function renderTargetStatus(positions) {
  const failures = positions.filter(row => row.target.error).length;
  const { progress, issue } = state.targets;
  const message = [issue,
    progress && `Refreshing DMarket target ladders · ${progress.completed} / ${progress.total}`,
    !progress && failures > 0 && `Target ladder unavailable for ${counts.format(failures)} held ${failures === 1 ? 'skin' : 'skins'}.`,
  ].filter(Boolean).join(' · ');
  el('target-message').classList.toggle('activity-warning', Boolean(issue || (!progress && failures)));
  setText(el('target-message'), message);
  el('target-message').hidden = !message;
}

function render() {
  if (!state) return;
  const query = el('search').value.trim().toLowerCase();
  const range = askFilter();
  const positions = state.rows.filter(row => row.open > 0);
  const visible = state.rows.filter(row => row.name.toLowerCase().includes(query)
    && (!highlightedOnly || qualifiesForHighlight(targetToAskRatio(row)))
    && (!range.active || (!range.invalid && row.steam?.ask != null
      && row.steam.ask >= (range.lower ?? 0) && row.steam.ask <= (range.upper ?? Infinity))));
  const units = positions.reduce((sum, row) => sum + row.open, 0);
  const priced = positions.filter(row => row.entryPrice != null);
  const covered = priced.reduce((sum, row) => sum + row.open, 0);
  const cost = priced.reduce((sum, row) => sum + row.entryPrice * row.open, 0);
  el('holdings').textContent = counts.format(positions.length);
  el('units').textContent = counts.format(units);
  el('cost').textContent = covered ? usd.format(cost) : '—';
  el('coverage').textContent = covered < units ? `${counts.format(covered)} of ${counts.format(units)} units priced` : '';
  renderTargetStatus(positions);
  const progress = state.active;
  const showProgress = progress?.total > 0;
  el('steam-refresh-progress').hidden = !showProgress;
  el('status').parentElement.hidden = showProgress;
  if (showProgress) {
    setText(el('steam-refresh-count'), `Steam ${progress.completed}/${progress.total}`);
    const bar = el('steam-refresh-bar');
    bar.max = progress.total;
    bar.value = progress.completed;
    bar.setAttribute('aria-valuetext', `${progress.completed} of ${progress.total} skins checked`);
  } else {
    const lastRefresh = state.completedAt || state.startedAt;
    setText(el('refresh-label'), progress || !lastRefresh ? 'Price refresh' : state.stopped ? 'Refresh stopped' : state.completedAt ? 'Last refresh' : 'Refresh started');
    setText(el('status'), progress ? 'Preparing refresh…' : state.rows.length ? (lastRefresh ? activityTime(new Date(lastRefresh)) : 'Ready') : '');
  }
  accountMessage('watchlist-action', actionMessage);
  const failures = state.rows.filter(row => row.steamError).length;
  const dmarketFailures = state.rows.filter(dmarketError).length;
  accountMessage('market-warning', [
    state.dmarketError,
    !state.dmarketError && dmarketFailures > 0 &&
      `DMarket prices unavailable for ${dmarketFailures} ${dmarketFailures === 1 ? 'skin' : 'skins'}. Any previous quotes are marked stale.`,
    state.steamRateLimited && 'Steam rate limited requests. Try again in five minutes.',
    failures > 0 && `Steam returned errors for ${failures} tracked ${failures === 1 ? 'skin' : 'skins'}.`,
  ].filter(Boolean).join(' · '));
  const stopping = stopPending || state.active?.stopping;
  refreshButton.disabled = Boolean(stopping || refreshPending || (!state.active && !state.rows.length));
  refreshButton.hidden = !state.active && !state.rows.length;
  refreshButton.classList.toggle('stop-refresh', Boolean(state.active));
  setButtonText(refreshButton, stopping ? 'Stopping…' : state.active ? 'Stop refresh' : state.pausedAt ? 'Continue refresh' : 'Refresh prices');
  renderWatchlistView(visible, query, range);
  renderRows(visible.toSorted(compare));
}

function validAutoRefreshInterval(interval) {
  return Number.isSafeInteger(interval) && interval >= minuteMs
    && Number.isFinite(new Date(Date.now() + interval).valueOf());
}

async function patchPreferences(key, changes) {
  const response = await fetch('/api/settings', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ [key]: changes }), keepalive: true,
  });
  const result = await response.json();
  if (!response.ok || !result.preferences) throw new Error(result.error || 'Could not save dashboard settings.');
  return result.preferences;
}

async function migrateBrowserPreferences(saved) {
  const legacy = {};
  const oldKeys = [];
  function read(area, name) {
    try {
      const storage = window[area];
      const key = 'rust-skins-' + name;
      const value = storage.getItem(key);
      if (value !== null) oldKeys.push([storage, key]);
      return value;
    } catch { return null; }
  }
  const interval = Number(read('localStorage', 'auto-refresh-interval-ms'));
  if (validAutoRefreshInterval(interval)) legacy.autoRefreshIntervalMs = interval;
  const percent = read('localStorage', 'highlight-threshold-percent');
  if (percent?.trim() && Number.isFinite(Number(percent)) && Number(percent) >= 0) legacy.highlightPercent = Number(percent);
  const auto = read('sessionStorage', 'auto-refresh');
  if (auto === 'false') legacy.autoRefreshEnabled = false;
  if (auto === 'true' || (Number.isSafeInteger(Number(auto)) && Number(auto) > 0)) legacy.autoRefreshEnabled = true;
  for (const [name, field] of [
    ['browser-alerts', 'alertsEnabled'], ['highlighting', 'highlightingEnabled'], ['highlighted-only', 'highlightedOnly'],
  ]) {
    const value = read('sessionStorage', name);
    if (value === 'true' || value === 'false') legacy[field] = value === 'true';
  }
  // The earliest auto-refresh switch also turned alerts on.
  if (legacy.autoRefreshEnabled && legacy.alertsEnabled === undefined) legacy.alertsEnabled = true;
  if (Object.keys(legacy).some(key => !Object.hasOwn(saved, key))) {
    saved = await patchPreferences('initialPreferences', legacy);
  }
  for (const [storage, key] of oldKeys) {
    try { storage.removeItem(key); } catch {}
  }
  return saved;
}

function applyPreferences(saved) {
  showSteamVolume = saved.showSteamVolume ?? false;
  steamVolumeToggle.setAttribute('aria-pressed', String(showSteamVolume));
  showSalesVolume = saved.showSalesVolume ?? false;
  salesVolumePeriod = saved.salesVolumePeriod ?? '7d';
  volumeToggle.setAttribute('aria-pressed', String(showSalesVolume));
  for (const option of volumePeriods) option.checked = option.value === salesVolumePeriod;
  el('volume-period-row').hidden = !showSalesVolume && !showSteamVolume;
  const interval = saved.autoRefreshIntervalMs ?? defaultAutoRefreshInterval;
  if (!preferencesLoaded || interval !== autoRefreshInterval) {
    if (autoRefreshAt) autoRefreshAt += interval - autoRefreshInterval;
    autoRefreshInterval = interval;
    autoRefreshMinutes.value = interval / minuteMs;
    autoRefreshIntervalStatus.hidden = true;
  }
  const enabled = saved.autoRefreshEnabled ?? false;
  if (enabled !== Boolean(autoRefreshAt)) {
    autoRefreshNeedsDeadline = enabled;
    autoRefreshAt = enabled ? Date.now() + interval : 0;
    autoRefreshRetryAt = 0;
  }
  if (alertsEnabled !== (saved.alertsEnabled ?? false)) {
    alertsEnabled = saved.alertsEnabled ?? false;
    highlightWatch.reset();
    notificationFailed = false;
  }
  const percent = saved.highlightPercent ?? defaultHighlightPercent;
  if (!preferencesLoaded || highlightPercent !== percent) {
    highlightPercent = percent;
    highlightThresholdInput.value = String(percent);
    setText(el('guide-highlight-percent'), String(percent));
    highlightThresholdStatus.hidden = true;
  }
  highlightingEnabled = saved.highlightingEnabled ?? true;
  highlightedOnly = saved.highlightedOnly ?? false;
  highlightToggle.setAttribute('aria-pressed', String(highlightingEnabled));
  highlightedOnlyToggle.setAttribute('aria-pressed', String(highlightedOnly));
  if (sort !== (saved.sortOrder?.column ?? 'name') || ascending !== (saved.sortOrder?.ascending ?? true)) heldSortValues = null;
  sort = saved.sortOrder?.column ?? 'name';
  ascending = saved.sortOrder?.ascending ?? true;
}

function disablePreferenceControls(disabled) {
  for (const control of preferenceControls) control.disabled = disabled;
}

function showPreferenceError(message) {
  const error = el('preference-error');
  setText(error, message);
  error.hidden = !message;
}

async function savePreferences(changes) {
  if (!preferencesLoaded || preferenceSaving) return false;
  const focused = document.activeElement;
  preferenceSaving = true;
  disablePreferenceControls(true);
  showPreferenceError('');
  try {
    applyPreferences(await patchPreferences('preferences', changes));
    reportHighlights();
    return true;
  } catch {
    showPreferenceError('Your settings could not be saved. Check that the dashboard server is running and try again.');
    return false;
  } finally {
    preferenceSaving = false;
    preferenceChanges++;
    disablePreferenceControls(false);
    render();
    renderWatchStatus();
    if (document.activeElement === document.body && preferenceControls.includes(focused)) {
      focused.focus({ preventScroll: true });
    }
    void sync();
  }
}

function alignAutoRefreshDeadline(completedAt) {
  if (!autoRefreshAt) return;
  const deadline = Date.parse(completedAt) + autoRefreshInterval;
  if (autoRefreshNeedsDeadline) {
    autoRefreshNeedsDeadline = false;
    autoRefreshAt = Number.isFinite(deadline) ? deadline : Date.now() + autoRefreshInterval;
  } else if (deadline > autoRefreshAt) {
    autoRefreshAt = deadline;
  }
}

function refreshInProgress() {
  return Boolean(refreshPending || state?.active || state?.targets?.progress);
}

function renderWatchStatus() {
  const status = el('watch-status');
  autoRefresh.setAttribute('aria-pressed', autoRefreshAt !== 0);
  browserAlerts.setAttribute('aria-pressed', alertsEnabled);
  const permission = globalThis.Notification?.permission;
  const alerts = notificationFailed || !permission ? 'This browser could not show notifications.'
    : permission === 'granted' ? ''
      : permission === 'denied' ? 'Notifications are blocked. Allow them for this site in your browser settings.'
        : 'Allow notifications in your browser to receive alerts.';
  const next = Math.max(autoRefreshAt, autoRefreshRetryAt);
  const nextDate = new Date(next);
  const timerMessage = !autoRefreshAt ? ''
    : state && state.completedAt === undefined ? 'Restart the dashboard server to use the updated auto refresh timer.'
    : state && !state.rows.length ? 'Waiting for your first skin.'
    : refreshInProgress() && !state?.active?.single ? 'After this refresh finishes'
    : autoRefreshNeedsDeadline ? 'Checking last refresh…'
    : Number.isNaN(nextDate.getTime()) ? 'Outside the supported calendar range.'
    : next <= Date.now() ? 'Auto refresh due' : '';
  const scheduled = autoRefreshAt && !timerMessage;
  const deadline = scheduled ? `Next auto refresh at ${time.format(nextDate)}` : timerMessage;
  setText(status, [deadline, alertsEnabled && alerts].filter(Boolean).join(' · '));
  status.hidden = !status.textContent;
  const dashboardStatus = el('dashboard-refresh-status');
  setText(dashboardStatus, scheduled ? activityTime(nextDate) : deadline);
  dashboardStatus.hidden = !deadline;
}

function showSettingsPage(moveFocus) {
  const settingsOpen = location.hash === '#settings';
  el('dashboard').hidden = settingsOpen;
  el('settings').hidden = !settingsOpen;
  const skip = el('skip-main');
  skip.href = settingsOpen ? '#settings-title' : '#watchlist';
  setText(skip, settingsOpen ? 'Skip to settings' : 'Skip to watchlist');
  const current = el(settingsOpen ? 'open-settings' : 'nav-watchlist');
  const other = el(settingsOpen ? 'nav-watchlist' : 'open-settings');
  current.setAttribute('aria-current', 'page');
  other.removeAttribute('aria-current');
  document.title = settingsOpen ? `Settings · ${dashboardTitle}` : dashboardTitle;
  if (moveFocus) el(settingsOpen ? 'settings-title' : 'watchlist-heading').focus({ preventScroll: true });
}

el('skip-main').addEventListener('click', event => {
  event.preventDefault();
  const target = el('settings').hidden ? el('watchlist') : el('settings-title');
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'start' });
});

function renderSteamDelay(intervalMs) {
  if (steamDelaySaving || intervalMs === savedSteamInterval) return;
  if (savedSteamInterval === undefined || Math.round(steamDelay.valueAsNumber * 1000) === savedSteamInterval) {
    steamDelay.value = intervalMs / 1000;
  }
  savedSteamInterval = intervalMs;
  steamDelay.disabled = false;
  saveSteamDelay.disabled = false;
  steamDelayStatus.textContent = `Current delay: ${intervalMs / 1000} seconds.`;
}

function reportHighlights() {
  if (!alertsEnabled || !state.startedAt || state.active) return;
  const start = Date.parse(state.startedAt);
  const rows = state.rows;
  const matches = [];
  for (const row of rows) {
    if (row.steamError || !(Date.parse(row.steam?.at) >= start)) continue;
    const timestamp = row.target.market?.checkedAt ??
      (dmarketError(row) ? NaN : Date.parse(row.dmarket?.at));
    if (timestamp >= start) matches.push([row.name, targetToAskRatio(row)]);
  }
  const added = highlightWatch.observe(state.startedAt, matches, rows.map(row => row.name));
  if (!added.length || globalThis.Notification?.permission !== 'granted') return;
  try {
    const title = added.length === 1 ? 'New highlighted Rust skin' : `${added.length} newly highlighted Rust skins`;
    const remaining = added.length > 4 ? ` and ${added.length - 4} more` : '';
    const notification = new Notification(title, {
      body: added.slice(0, 4).join(', ') + remaining,
      icon: '/art/tracker-logo.png',
      tag: `rust-skins-highlight-${state.startedAt}`,
    });
    notification.onclick = () => { window.focus(); notification.close(); };
    notificationFailed = false;
  } catch {
    notificationFailed = true;
  }
}

function schedule(ms) {
  clearTimeout(polling);
  polling = setTimeout(sync, ms);
}

function sync() {
  syncPending ??= readDashboard().finally(() => { syncPending = null; });
  return syncPending;
}

async function readDashboard() {
  clearTimeout(polling);
  const revision = preferenceChanges;
  try {
    const response = await fetch('/api/dashboard');
    if (!response.ok) throw new Error();
    const snapshot = await response.json();
    if (state?.startedAt !== snapshot.startedAt) heldSortValues = null;
    state = snapshot;
    renderAccount();
    if (!state.preferences) {
      showPreferenceError('Restart the dashboard server to load your saved settings.');
    } else if (!preferenceSaving && revision === preferenceChanges) {
      if (preferencesLoaded) {
        applyPreferences(state.preferences);
      } else {
        try {
          applyPreferences(await migrateBrowserPreferences(state.preferences));
          preferencesLoaded = true;
          disablePreferenceControls(false);
          showPreferenceError('');
        } catch {
          showPreferenceError('Could not move your existing settings to the watchlist file. The dashboard will retry.');
        }
      }
    }
    if (state.completedAt !== undefined && !refreshInProgress()) alignAutoRefreshDeadline(state.completedAt);
    if (state.steamRequestIntervalMs === undefined) {
      setText(steamDelayStatus, 'Restart the dashboard server to load Steam request settings.');
    } else {
      renderSteamDelay(state.steamRequestIntervalMs);
    }
    trackInventoryRows(true);
    reportHighlights();
    render();
    renderWatchStatus();
  } catch {
    setText(el('refresh-label'), 'Price refresh');
    el('steam-refresh-progress').hidden = true;
    el('status').parentElement.hidden = false;
    setText(el('status'), 'Dashboard server unavailable. Reopen it to continue.');
    if (savedSteamInterval === undefined) setText(steamDelayStatus, 'Could not load the saved delay. Retrying…');
    schedule(5000);
    return;
  }
  const busy = refreshInProgress();
  const autoRefreshReady = autoRefreshAt && state.rows.length && state.completedAt !== undefined;
  const remaining = Math.max(autoRefreshAt, autoRefreshRetryAt) - Date.now();
  if (autoRefreshReady && !busy && remaining <= 0) {
    void refreshPrices();
    return;
  }
  schedule(busy ? 1200 : autoRefreshReady ? Math.min(12000, remaining) : 12000);
}

async function refreshPrices() {
  if (refreshPending) return;
  refreshPending = true;
  actionMessage = '';
  refreshButton.disabled = true;
  renderWatchStatus();
  try {
    const response = await fetch('/api/refresh', { method: 'POST',
      headers: state?.pausedAt ? { 'X-Continue-Refresh': state.pausedAt } : {},
    });
    if (!response.ok && response.status !== 409) throw new Error();
    autoRefreshRetryAt = 0;
  } catch {
    actionMessage = 'Refresh could not be started.';
    if (autoRefreshAt) autoRefreshRetryAt = Date.now() + 5000;
  } finally {
    refreshPending = false;
  }
  await syncPending;
  await sync();
}

function showSkinFormError(message = '') {
  const error = el('skin-form-error');
  error.textContent = message;
  error.hidden = !message;
}

function openSkinDialog(row = null) {
  editingSkin = row;
  el('skin-dialog-title').textContent = row ? 'Edit skin' : 'Add skin';
  skinForm.hidden = false;
  removeConfirmation.hidden = true;
  startRemoveButton.hidden = !row;
  showSkinFormError();
  skinName.value = row?.name ?? '';
  skinEntry.value = row?.entryPrice ?? '';
  skinQuantity.value = row?.open || '';
  skinDialog.showModal();
  skinName.focus();
}

async function updateWatchlist(method, values) {
  if (watchlistPending) return;
  watchlistPending = true;
  showSkinFormError();
  const buttons = skinDialog.querySelectorAll('button');
  for (const button of buttons) button.disabled = true;
  const adding = method === 'POST';
  const removing = method === 'DELETE';
  const endpoint = adding ? '/api/watchlist' : `/api/watchlist/${encodeURIComponent(editingSkin.id)}`;
  try {
    const options = values ? {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(values),
    } : { method };
    const response = await fetch(endpoint, options);
    if (!response.ok) {
      const result = await response.json().catch(() => null);
      throw new Error(result?.error || 'Could not update the watchlist.');
    }
  } catch (error) {
    showSkinFormError(error.message || 'Could not update the watchlist.');
    return;
  } finally {
    for (const button of buttons) button.disabled = false;
    watchlistPending = false;
  }
  actionMessage = removing ? 'Skin removed.' : `Skin ${adding ? 'added' : 'updated'}. Refresh prices to check quotes.`;
  if (adding) el('search').value = '';
  skinDialog.close();
  if (removing) addSkinButton.focus();
  await syncPending;
  await sync();
}

addSkinButton.addEventListener('click', () => openSkinDialog());
el('cancel-skin').addEventListener('click', () => skinDialog.close());
skinDialog.addEventListener('cancel', event => {
  if (watchlistPending) event.preventDefault();
});
skinDialog.addEventListener('close', () => {
  if (document.activeElement !== document.body || el('dashboard').hidden) return;
  const edit = editingSkin && document.querySelector(`[data-edit-skin="${CSS.escape(editingSkin.id)}"]`);
  (edit || addSkinButton).focus({ preventScroll: true });
});
skinForm.addEventListener('submit', event => {
  event.preventDefault();
  const name = skinName.value.trim();
  if (!name) {
    showSkinFormError('Enter the exact Steam Market item name.');
    skinName.focus();
    return;
  }
  void updateWatchlist(editingSkin ? 'PATCH' : 'POST', {
    name,
    quantity: skinQuantity.value ? skinQuantity.valueAsNumber : null,
    entryPrice: skinEntry.value ? skinEntry.valueAsNumber : null,
  });
});
startRemoveButton.addEventListener('click', () => {
  showSkinFormError();
  el('skin-dialog-title').textContent = 'Remove skin?';
  el('remove-skin-description').textContent = `Remove ${editingSkin.name} from your watchlist?`;
  skinForm.hidden = true;
  removeConfirmation.hidden = false;
  el('cancel-remove-skin').focus();
});
el('cancel-remove-skin').addEventListener('click', () => {
  showSkinFormError();
  removeConfirmation.hidden = true;
  skinForm.hidden = false;
  el('skin-dialog-title').textContent = 'Edit skin';
  startRemoveButton.focus();
});
el('remove-skin').addEventListener('click', () => void updateWatchlist('DELETE'));

function showInventoryError(message = '') {
  const error = el('inventory-error');
  error.textContent = message;
  error.hidden = !message;
}

function showInventoryResult(message = '') {
  const result = el('inventory-result');
  result.textContent = message;
  result.hidden = !message;
}

function availableInventoryRows() {
  return inventoryRows.filter(row => !row.tracked);
}

function heldInventoryRows() {
  const held = new Set(state?.rows.filter(row => row.open > 0).map(row => row.name));
  return inventoryRows.filter(row => row.tracked && !row.lockCheckIncomplete && held.has(row.name));
}

function updateTradeLockButton() {
  inventoryUpdateLocks.hidden = !heldInventoryRows().length;
  inventoryUpdateLocks.disabled = Boolean(inventoryMode) || inventoryUpdateLocks.hidden;
  inventoryUpdateLocks.setAttribute('aria-busy', inventoryAction === inventoryUpdateLocks);
  inventoryUpdateLocks.textContent = inventoryAction === inventoryUpdateLocks ? 'Updating trade locks…' : 'Update trade locks';
}

function updateInventoryControls() {
  const busy = Boolean(inventoryMode);
  const available = availableInventoryRows();
  inventoryAddButton.hidden = !available.length;
  inventoryAddButton.disabled = busy || inventoryAddButton.hidden;
  inventoryAddButton.setAttribute('aria-busy', inventoryAction === inventoryAddButton);
  inventoryAddButton.textContent = inventoryAction === inventoryAddButton ? 'Adding skins…' : 'Add all';
  updateTradeLockButton();
  for (const row of inventoryRows) {
    row.controls.hidden = row.tracked;
    row.input.disabled = busy || row.tracked;
    row.button.disabled = busy || row.tracked;
    row.button.setAttribute('aria-busy', inventoryAction === row.button);
    row.button.textContent = inventoryAction === row.button ? 'Adding…' : 'Add';
    row.status.textContent = [
      row.tracked && 'Already tracked',
      row.lockCheckIncomplete && 'Some units unverified',
    ].filter(Boolean).join(' · ');
    row.status.hidden = !row.status.textContent;
  }
  setText(el('inventory-summary'), inventoryRows.length
    ? `${counts.format(inventoryRows.length)} Rust skins · ${counts.format(available.length)} ready to add`
    : inventoryUnverifiedCount ? 'No Rust skins could be confirmed.' : 'No Rust skins found in this inventory.');
}

function setInventoryMode(mode = '', action = null) {
  inventoryMode = mode;
  inventoryAction = action;
  inventoryProfile.disabled = Boolean(mode);
  el('save-account').disabled = Boolean(mode);
  renderAccount();
  inventoryPreviewButton.disabled = Boolean(mode);
  inventoryCloseButton.disabled = Boolean(mode) && mode !== 'preview';
  inventoryPreviewButton.setAttribute('aria-busy', mode === 'preview');
  inventoryPreviewButton.textContent = mode === 'preview' ? 'Loading inventory…' : 'Load inventory';
  el('inventory-loading').hidden = mode !== 'preview';
  updateInventoryControls();
}

function trackInventoryRows(freshDashboard = false) {
  if (!state || !inventoryRows.length) return;
  const names = new Set(state?.rows.map(row => row.name));
  let changed = false;
  for (const row of inventoryRows) {
    const tracked = names.has(row.name);
    // Only a fresh dashboard response can undo an import confirmed by the server.
    if (row.tracked !== tracked && (tracked || freshDashboard)) {
      row.tracked = tracked;
      changed = true;
    }
  }
  if (changed) updateInventoryControls();
  else updateTradeLockButton();
}

function showInventoryPreview(items = null, { unverifiedCount = 0, rateLimited = false } = {}) {
  inventoryRows = [];
  inventoryUnverifiedCount = unverifiedCount;
  el('inventory-preview').hidden = items === null;
  const warning = el('inventory-warning');
  warning.hidden = !unverifiedCount;
  warning.textContent = unverifiedCount
    ? `${rateLimited ? 'Steam rate limited the extra checks. ' : ''}Could not verify some units for ${counts.format(unverifiedCount)} ${unverifiedCount === 1 ? 'skin' : 'skins'}. The preview shows only confirmed units.`
    : '';
  const visible = (items ?? []).filter(item => item.marketable || item.tradeLocked)
    .sort((left, right) => right.quantity - left.quantity || collator.compare(left.name, right.name));
  const list = document.createDocumentFragment();
  for (const item of visible) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    const quantity = document.createElement('span');
    const status = document.createElement('small');
    name.className = 'inventory-item-name';
    name.textContent = item.name;
    quantity.className = 'inventory-owned';
    quantity.textContent = `${counts.format(item.quantity)} owned`;
    appendLock(quantity, item.lockedQuantity, item.quantity);
    name.append(status);
    const controls = document.createElement('div');
    controls.className = 'inventory-row-controls';
    const label = document.createElement('label');
    label.textContent = 'Qty to add';
    const input = document.createElement('input');
    input.type = 'number';
    input.min = '1';
    input.max = String(Math.min(item.quantity, 1_000_000));
    input.value = input.max;
    input.step = '1';
    input.inputMode = 'numeric';
    input.required = true;
    input.setAttribute('aria-label', `Qty to add for ${item.name}`);
    label.append(input);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary';
    button.setAttribute('aria-label', `Add ${item.name}`);
    const row = { ...item, controls, input, button, status };
    button.addEventListener('click', () => void importInventoryRows([row], button));
    controls.append(label, button);
    const itemName = document.createElement('div');
    itemName.className = 'inventory-item';
    itemName.append(name);
    prependSkinIcon(itemName, item.iconPath ?? item.iconUrl);
    li.append(itemName, quantity, controls);
    list.append(li);
    inventoryRows.push(row);
  }
  el('inventory-items').replaceChildren(list);
  trackInventoryRows();
  updateInventoryControls();
}

async function requestInventory(endpoint, values, fallback, method = 'POST') {
  const response = await fetch(endpoint, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(values),
  });
  const result = await response.json().catch(() => null);
  if (response.status === 404 && result?.error === 'Page not found.') {
    throw new Error('Restart the dashboard server to enable Steam inventory import, then try again.');
  }
  if (!response.ok || !result) throw new Error(result?.error || fallback);
  return result;
}

function renderAccount() {
  const account = state?.steamAccount;
  const button = el('open-inventory');
  setText(button, account ? (inventoryMode === 'sync' ? 'Refreshing inventory…' : 'Refresh inventory') : 'Import Steam inventory');
  button.classList.toggle('sync-button', Boolean(account));
  button.disabled = Boolean(inventoryMode && inventoryMode !== 'preview');
  button.setAttribute('aria-busy', inventoryMode === 'sync');
  setText(el('manage-account'), account ? 'Manage account' : 'Add account');
  setText(el('saved-account'), account ? `Steam ID · ${account}` : 'Save a public Steam account to refresh your holdings from the watchlist.');
  el('forget-account').hidden = !account;
  el('forget-account').disabled = Boolean(inventoryMode);
  el('manage-account').disabled = button.disabled;
}

function openInventoryDialog() {
  const fromSettings = !el('manage-account').closest('main').hidden;
  el('inventory-title').textContent = fromSettings
    ? (state?.steamAccount ? 'Manage account' : 'Add account')
    : 'Import Steam inventory';
  if (!inventoryProfile.value && state?.steamAccount) inventoryProfile.value = state.steamAccount;
  inventoryDialog.showModal();
  trackInventoryRows();
  if (inventoryMode === 'preview') inventoryCloseButton.focus();
  else if (!el('inventory-preview').hidden) el('inventory-summary').focus();
  else inventoryProfile.focus();
}

function accountMessage(id, message) {
  setText(el(id), message);
  el(id).hidden = !message;
}

async function syncInventoryAccount(fromDialog) {
  if (inventoryMode) return;
  if (fromDialog && !inventoryProfile.reportValidity()) return;
  const status = 'inventory-sync-status';
  setInventoryMode('sync');
  showInventoryError();
  showInventoryResult();
  if (fromDialog) showInventoryResult('Syncing Steam inventory…');
  else accountMessage(status, 'Syncing Steam inventory…');
  try {
    const values = fromDialog ? { profile: inventoryProfile.value.trim() } : {};
    const result = await requestInventory('/api/watchlist/sync-inventory', values, 'Could not sync the Steam inventory.');
    const message = `Inventory synced. ${result.added} added · ${result.updated} updated.` +
      (result.unverifiedCount ? ' Steam could not verify every skin. Unconfirmed quantities were kept.' : '');
    showInventoryPreview();
    await sync();
    accountMessage(status, `${result.added} added · ${result.updated} updated` + (result.unverifiedCount ? ' · Some quantities unverified' : ''));
    accountMessage('account-status', message);
    if (fromDialog) showInventoryResult(message);
  } catch (error) {
    if (fromDialog) { showInventoryResult(); showInventoryError(error.message); }
    else accountMessage(status, error.message);
  } finally { setInventoryMode(); }
}
el('open-inventory').addEventListener('click', () => {
  if (state?.steamAccount && !inventoryMode) void syncInventoryAccount(false);
  else openInventoryDialog();
});
el('manage-account').addEventListener('click', openInventoryDialog);
el('save-account').addEventListener('click', () => void syncInventoryAccount(true));
const forgetDialog = el('forget-dialog');
const confirmForget = el('confirm-forget');
const keepAccount = el('keep-account');
el('forget-account').addEventListener('click', () => {
  if (inventoryMode || !state?.steamAccount) return;
  setText(el('forget-id'), state.steamAccount);
  accountMessage('forget-error', '');
  forgetDialog.showModal();
});
keepAccount.addEventListener('click', () => forgetDialog.close());
forgetDialog.addEventListener('cancel', event => {
  if (inventoryMode === 'forget') event.preventDefault();
});
confirmForget.addEventListener('click', async () => {
  if (inventoryMode) return;
  if (state?.steamAccount !== el('forget-id').textContent) {
    accountMessage('forget-error', 'The saved account changed. Close this dialog and try again.');
    return;
  }
  confirmForget.disabled = keepAccount.disabled = true;
  accountMessage('forget-error', '');
  setInventoryMode('forget');
  try {
    await requestInventory('/api/steam-account', {}, 'Could not forget the account.', 'DELETE');
    await sync();
    inventoryProfile.value = '';
    accountMessage('account-status', 'Steam account forgotten. Your watchlist was kept.');
    accountMessage('inventory-sync-status', '');
    forgetDialog.close();
  } catch (error) { accountMessage('forget-error', error.message); }
  finally {
    setInventoryMode();
    confirmForget.disabled = keepAccount.disabled = false;
    if (!forgetDialog.open) el('manage-account').focus();
  }
});
inventoryCloseButton.addEventListener('click', () => {
  keepLoadingInventory = inventoryMode === 'preview';
  inventoryDialog.close();
});
inventoryDialog.addEventListener('cancel', event => {
  keepLoadingInventory = inventoryMode === 'preview';
  if (inventoryCloseButton.disabled) event.preventDefault();
});
inventoryDialog.addEventListener('close', () => {
  if (keepLoadingInventory) {
    keepLoadingInventory = false;
    return;
  }
  inventoryProfile.value = '';
  showInventoryError();
  showInventoryResult();
  showInventoryPreview();
});
inventoryProfile.addEventListener('input', () => {
  showInventoryError();
  showInventoryResult();
  showInventoryPreview();
});
el('inventory-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (inventoryMode) return;
  const profile = inventoryProfile.value.trim();
  showInventoryError();
  showInventoryResult();
  showInventoryPreview();
  if (!profile) {
    showInventoryError('Enter a SteamID64 or Steam Community profile URL.');
    inventoryProfile.focus();
    return;
  }
  setInventoryMode('preview');
  const loading = el('inventory-loading');
  loading.focus();
  let previewed = false;
  try {
    const result = await requestInventory('/api/steam-inventory', { profile }, 'Could not preview the Steam inventory.');
    if (!Array.isArray(result.items)) throw new Error('Could not preview the Steam inventory.');
    if (result.items.some(item => !Array.isArray(item.tradeLocks))) {
      throw new Error('Restart the dashboard server to track trade locks, then try again.');
    }
    showInventoryPreview(result.items, result);
    previewed = true;
  } catch (error) {
    showInventoryError(error.message || 'Could not preview the Steam inventory.');
  } finally {
    const focusResult = inventoryDialog.open && document.activeElement === loading;
    setInventoryMode();
    if (focusResult) {
      (previewed ? el('inventory-summary') : inventoryProfile).focus();
    }
  }
});
async function importInventoryRows(rows, initiator) {
  if (inventoryMode) return;
  trackInventoryRows();
  const selected = rows.filter(row => !row.tracked);
  if (!selected.length) return;
  showInventoryError();
  showInventoryResult();
  const invalid = selected.find(row => !row.input.checkValidity());
  if (invalid) {
    showInventoryError(`Choose a whole quantity from 1 to ${counts.format(Number(invalid.input.max))} for ${invalid.name}.`);
    invalid.input.focus();
    invalid.input.reportValidity();
    return;
  }
  const items = selected.map(row => ({
    name: row.name, iconUrl: row.iconUrl, quantity: row.input.valueAsNumber,
    inventoryQuantity: row.quantity, tradeLocks: row.tradeLocks,
  }));
  setInventoryMode('import', initiator);
  let result;
  try {
    result = await requestInventory('/api/watchlist/import', { items }, 'Could not add the Steam inventory skins.');
  } catch (error) {
    showInventoryError(error.message || 'Could not add the Steam inventory skins.');
  } finally {
    if (result) for (const row of selected) row.tracked = true;
    setInventoryMode();
  }
  if (!result) {
    initiator.focus({ preventScroll: true });
    return;
  }
  const added = `${counts.format(result.added)} ${result.added === 1 ? 'skin' : 'skins'} added.`;
  const skipped = result.skipped ? ` ${counts.format(result.skipped)} already tracked.` : '';
  actionMessage = `${added}${skipped}${result.added ? ' Refresh prices to check quotes.' : ''}`;
  showInventoryResult(actionMessage);
  const nextRows = inventoryRows.slice(inventoryRows.indexOf(selected[0]) + 1);
  const next = nextRows.find(row => !row.tracked) ?? availableInventoryRows()[0];
  if (next) next.input.focus();
  else el('inventory-result').focus();
  el('search').value = '';
  await syncPending;
  await sync();
}

inventoryAddButton.addEventListener('click', () => void importInventoryRows(availableInventoryRows(), inventoryAddButton));
inventoryUpdateLocks.addEventListener('click', async () => {
  if (inventoryMode) return;
  const items = heldInventoryRows().map(row => ({
    name: row.name, inventoryQuantity: row.quantity, tradeLocks: row.tradeLocks,
  }));
  if (!items.length) return;
  showInventoryError();
  showInventoryResult();
  setInventoryMode('locks', inventoryUpdateLocks);
  try {
    const result = await requestInventory('/api/watchlist/trade-locks', { items }, 'Could not update trade locks.', 'PATCH');
    const updated = `Trade locks checked for ${counts.format(result.updated)} ${result.updated === 1 ? 'skin' : 'skins'}.`;
    const skipped = result.skipped ? ' Skipped skins with a held quantity above the inventory quantity.' : '';
    showInventoryResult(updated + skipped);
    await syncPending;
    await sync();
    el('inventory-result').focus();
  } catch (error) {
    showInventoryError(error.message || 'Could not update trade locks.');
  } finally {
    setInventoryMode();
  }
});

async function stopRefresh() {
  if (stopPending || !state?.active) return;
  stopPending = true;
  render();
  try {
    const response = await fetch('/api/refresh', {
      method: 'DELETE',
      headers: { 'X-Refresh-Started-At': state.active.runAt ?? state.startedAt },
    });
    if (!response.ok) throw new Error();
  } catch {
    actionMessage = 'Could not stop the refresh. Try again.';
  } finally {
    stopPending = false;
  }
  await syncPending;
  await sync();
}
refreshButton.addEventListener('click', () => state?.active ? stopRefresh() : refreshPrices());
window.addEventListener('hashchange', () => showSettingsPage(location.hash === '#settings' || !location.hash));
el('open-reset-watchlist').addEventListener('click', () => {
  resetWatchlistError.hidden = true;
  resetWatchlistDialog.showModal();
});
resetWatchlistCancel.addEventListener('click', () => resetWatchlistDialog.close());
resetWatchlistDialog.addEventListener('cancel', event => {
  if (watchlistPending) event.preventDefault();
});
resetWatchlistConfirm.addEventListener('click', async () => {
  if (watchlistPending) return;
  watchlistPending = true;
  resetWatchlistConfirm.disabled = true;
  resetWatchlistCancel.disabled = true;
  resetWatchlistError.hidden = true;
  try {
    const response = await fetch('/api/watchlist', { method: 'DELETE' });
    if (!response.ok) throw new Error();
  } catch {
    resetWatchlistError.textContent = 'Could not reset the watchlist. Try again.';
    resetWatchlistError.hidden = false;
    return;
  } finally {
    watchlistPending = false;
    resetWatchlistConfirm.disabled = false;
    resetWatchlistCancel.disabled = false;
  }
  actionMessage = 'Watchlist reset.';
  const status = el('reset-watchlist-status');
  status.hidden = false;
  status.textContent = actionMessage;
  highlightWatch.reset();
  resetWatchlistDialog.close();
  await syncPending;
  await sync();
});
el('steam-delay-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (steamDelay.disabled) return;
  const steamRequestIntervalMs = Math.round(steamDelay.valueAsNumber * 1000);
  steamDelaySaving = true;
  steamDelay.disabled = true;
  saveSteamDelay.disabled = true;
  steamDelayStatus.textContent = 'Saving delay…';
  try {
    const response = await fetch('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ steamRequestIntervalMs }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not save the delay.');
    savedSteamInterval = result.steamRequestIntervalMs;
    steamDelay.value = savedSteamInterval / 1000;
    steamDelayStatus.textContent = `Saved. Steam requests are spaced at least ${savedSteamInterval / 1000} seconds apart.`;
  } catch (error) {
    steamDelayStatus.textContent = error.message || 'Could not save the delay.';
  } finally {
    steamDelaySaving = false;
    steamDelay.disabled = false;
    saveSteamDelay.disabled = false;
  }
});
steamVolumeToggle.addEventListener('click', () => void savePreferences({ showSteamVolume: !showSteamVolume }));
volumeToggle.addEventListener('click', () => void savePreferences({ showSalesVolume: !showSalesVolume }));
for (const option of volumePeriods) {
  option.addEventListener('change', async () => {
    if (!await savePreferences({ salesVolumePeriod: option.value })) {
      for (const radio of volumePeriods) radio.checked = radio.value === salesVolumePeriod;
    }
  });
}
autoRefresh.addEventListener('click', () => {
  void savePreferences({ autoRefreshEnabled: !autoRefreshAt });
});
el('auto-refresh-interval-form').addEventListener('submit', async event => {
  event.preventDefault();
  const interval = Math.round(autoRefreshMinutes.valueAsNumber * minuteMs);
  autoRefreshIntervalStatus.hidden = false;
  if (!validAutoRefreshInterval(interval)) {
    autoRefreshIntervalStatus.textContent = 'Enter a valid interval of at least 1 minute.';
    return;
  }
  autoRefreshIntervalStatus.hidden = true;
  if (await savePreferences({ autoRefreshIntervalMs: interval })) {
    autoRefreshIntervalStatus.textContent = 'Auto refresh interval saved.';
    autoRefreshIntervalStatus.hidden = false;
  }
});
el('highlight-threshold-form').addEventListener('submit', async event => {
  event.preventDefault();
  const value = highlightThresholdInput.valueAsNumber;
  if (!highlightThresholdInput.reportValidity() || !Number.isFinite(value) || value < 0) return;
  highlightThresholdStatus.hidden = true;
  if (await savePreferences({ highlightPercent: value })) {
    highlightThresholdStatus.textContent = `Highlight threshold saved at ${value}%.`;
    highlightThresholdStatus.hidden = false;
  }
});
browserAlerts.addEventListener('click', async () => {
  const enable = !alertsEnabled;
  const saved = savePreferences({ alertsEnabled: enable });
  if (enable && globalThis.Notification?.permission === 'default') {
    // Permission must be requested inside the click, before waiting for the disk write.
    try { await Notification.requestPermission(); } catch { await saved; notificationFailed = true; }
    renderWatchStatus();
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void sync();
});
el('search').addEventListener('input', render);
for (const id of ['min-ask', 'max-ask']) el(id).addEventListener('input', render);
const settingsSections = document.querySelectorAll('.settings-menu button');
function selectSettingsSection(selected) {
  for (const button of settingsSections) {
    const active = selected === button;
    button.setAttribute('aria-pressed', String(active));
    el(button.dataset.section).closest('section').hidden = !active;
  }
}
for (const button of settingsSections) button.addEventListener('click', () => selectSettingsSection(button));
selectSettingsSection(settingsSections[0]);
highlightToggle.addEventListener('click', () => {
  void savePreferences({ highlightingEnabled: !highlightingEnabled });
});
highlightedOnlyToggle.addEventListener('click', () => {
  void savePreferences({ highlightedOnly: !highlightedOnly });
});
function clearViewFilters() {
  el('search').value = '';
  el('min-ask').value = '';
  el('max-ask').value = '';
  if (highlightedOnly) void savePreferences({ highlightedOnly: false });
  render();
  el('search').focus();
}
el('clear-filters').addEventListener('click', clearViewFilters);
el('reset-view').addEventListener('click', clearViewFilters);
function chooseSort(column) {
  void savePreferences({ sortOrder: { column, ascending: sort === column ? !ascending : column === 'name' } });
}
for (const th of headings) th.querySelector('button').addEventListener('click', () => chooseSort(th.dataset.sort));
sortColumn.addEventListener('change', () => chooseSort(sortColumn.value));
sortDirection.addEventListener('click', () => chooseSort(sort));
disablePreferenceControls(true);
renderWatchStatus();
showSettingsPage(location.hash === '#settings');
sync();
