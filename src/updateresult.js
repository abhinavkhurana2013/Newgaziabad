import './index.css';
import { APPS_SCRIPT_CODE } from './apps-script-code.js';
import {
  getAdminAuthStatus,
  setupAdminPassword,
  loginAdminPassword,
  logoutAdminSession,
  changeAdminPassword,
  getAppsScriptConfig,
  connectAppsScriptUrl,
  disconnectAppsScript,
  testAppsScriptConnection,
  executeAutoShiftIST,
  fetchLiveSnapshot,
  addMarket,
  updateMarket,
  deleteMarket,
  saveDailyResultRecord,
  seedDefaultMarkets,
  clearAllHistoricalAndMonthlyResults,
  onRealtimeChange,
  extractIsoDate,
  extractResultString,
  getTodayIsoDateStr,
  getYesterdayIsoDateStr,
  getISTDateTime,
  formatTodayDisplayNumber,
  formatYesterdayDisplayNumber,
  formatDbDateToDisplay
} from './results-api.js';

const PRESET_MARKETS = [
  { name: 'Disawer', time: '05:15 AM' },
  { name: 'Dehli Noon', time: '03:15 PM' },
  { name: 'Punjab Day', time: '05:15 PM' },
  { name: 'Faridabad', time: '06:15 PM' },
  { name: 'New faridabad', time: '07:15 PM' },
  { name: 'Gaziabad', time: '09:30 PM' },
  { name: 'New gaziabad', time: '09:45 PM' },
  { name: 'Gali', time: '11:30 PM' }
];

let allMarkets = [];
let selectedQuickDate = getTodayIsoDateStr();
let selectedDateMap = new Map();
let editingMarketId = null;
let pendingDeleteMarket = null;
let isEnvManagedAuth = false;
let lastUnlockAt = 0;
let activeScriptMeta = { appsScriptUrl: '', spreadsheetName: '', spreadsheetId: '', envManaged: false };
let confirmResolver = null;

function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  if (!container) return;

  const toast = document.createElement('div');
  const cls =
    type === 'error'
      ? 'bg-rose-900 border-rose-700 text-rose-100'
      : type === 'success'
      ? 'bg-emerald-900 border-emerald-700 text-emerald-100'
      : 'bg-slate-800 border-slate-700 text-slate-100';

  toast.className = `p-3 rounded-xl shadow-xl border text-xs font-bold pointer-events-auto transition-all duration-200 flex items-center justify-between gap-2 ${cls}`;
  const msgSpan = document.createElement('span');
  msgSpan.textContent = message;
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'text-slate-400 hover:text-white font-bold ml-2 cursor-pointer';
  closeBtn.textContent = '×';
  closeBtn.onclick = () => toast.remove();

  toast.appendChild(msgSpan);
  toast.appendChild(closeBtn);
  container.appendChild(toast);

  setTimeout(() => {
    toast.classList.add('opacity-0', 'translate-y-2');
    setTimeout(() => toast.remove(), 250);
  }, 3800);
}

function confirmAction(title, message, confirmLabel = 'Confirm Update') {
  const modal = document.getElementById('sheets-confirm-modal');
  const titleEl = document.getElementById('sheets-confirm-title');
  const msgEl = document.getElementById('sheets-confirm-message');
  const okBtn = document.getElementById('sheets-confirm-ok-btn');

  if (!modal || !titleEl || !msgEl || !okBtn) {
    return Promise.resolve(false);
  }

  if (confirmResolver) {
    confirmResolver(false);
    confirmResolver = null;
  }

  titleEl.textContent = title;
  msgEl.textContent = message;
  okBtn.textContent = confirmLabel;
  modal.classList.remove('hidden');

  return new Promise((resolve) => {
    confirmResolver = resolve;
  });
}

function resolveConfirmModal(accepted) {
  const modal = document.getElementById('sheets-confirm-modal');
  if (modal) modal.classList.add('hidden');
  if (confirmResolver) {
    const fn = confirmResolver;
    confirmResolver = null;
    fn(Boolean(accepted));
  }
}

function handlePotentialSessionExpiry(err) {
  if (err && err.status === 401) {
    const justUnlocked = Date.now() - lastUnlockAt < 10000;
    const msg =
      justUnlocked && !isEnvManagedAuth
        ? 'Serverless session mismatch: ADMIN_PASSWORD is not set in Vercel Environment Variables. Add ADMIN_PASSWORD and APPS_SCRIPT_URL in Vercel Settings and redeploy.'
        : 'Session expired. Please unlock the panel again.';
    showToast(msg, 'error');
    evaluateGate().then(() => {
      if (justUnlocked && !isEnvManagedAuth) {
        const errBox = document.getElementById('login-error-box');
        if (errBox) {
          errBox.textContent = msg;
          errBox.classList.remove('hidden');
        }
      }
    });
    return true;
  }
  return false;
}

function parseTimeToMinutes(timeStr) {
  if (!timeStr) return 0;
  const str = String(timeStr).trim().toUpperCase();
  const match = str.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/i);
  if (!match) return 0;
  let hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2], 10);
  const ampm = match[3];
  if (ampm) {
    if (ampm === 'PM' && hours < 12) hours += 12;
    if (ampm === 'AM' && hours === 12) hours = 0;
  }
  return hours * 60 + minutes;
}

function getCanonicalMarketRank(marketName) {
  if (!marketName) return 999;
  const name = marketName.trim().toLowerCase();
  if (name.includes('disawar') || name.includes('disawer')) return 1;
  if (name.includes('delhi noon') || name.includes('dehli noon') || name.includes('delhi')) return 2;
  if (name.includes('punjab')) return 3;
  if (name.includes('new faridabad') || name.includes('new-faridabad')) return 5;
  if (name.includes('faridabad')) return 4;
  if (name.includes('new gaziabad') || name.includes('new ghaziabad') || name.includes('new-gaziabad')) return 7;
  if (name.includes('gaziabad') || name.includes('ghaziabad')) return 6;
  if (name.includes('gali')) return 8;
  return 100;
}

function sortMarkets(markets) {
  return [...markets].sort((a, b) => {
    const rankA = getCanonicalMarketRank(a.market_name);
    const rankB = getCanonicalMarketRank(b.market_name);
    if (rankA !== rankB) return rankA - rankB;
    return parseTimeToMinutes(a.draw_time) - parseTimeToMinutes(b.draw_time);
  });
}

function isMarketOverdue(market, currentISTMinutes) {
  if (!market || !market.draw_time || market.status === 'Hidden') return false;
  const drawMinutes = parseTimeToMinutes(market.draw_time);
  const timeSinceDraw = (currentISTMinutes - drawMinutes + 1440) % 1440;
  const timeUntilDraw = (drawMinutes - currentISTMinutes + 1440) % 1440;
  if (!(timeSinceDraw >= 60 && timeSinceDraw < timeUntilDraw)) return false;
  const formattedVal = formatTodayDisplayNumber(market.today_number ?? market.first_number);
  return !formattedVal || formattedVal === 'XX';
}

function showScreen(screenId) {
  const screens = [
    'auth-loading-screen',
    'owner-setup-screen',
    'owner-login-screen',
    'script-setup-screen',
    'admin-workspace'
  ];
  screens.forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      if (id === screenId) el.classList.remove('hidden');
      else el.classList.add('hidden');
    }
  });
}

let clockStarted = false;
function startIstClock() {
  const el = document.getElementById('admin-ist-clock');
  if (!el || clockStarted) return;
  clockStarted = true;
  const update = () => {
    const now = new Date();
    const formatted = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true
    }).format(now);
    el.textContent = `IST ${formatted}`;
  };
  update();
  setInterval(update, 1000);
}

function updateConnectedBannerUI() {
  const titleEl = document.getElementById('connected-sheet-title');
  const urlEl = document.getElementById('connected-script-url-text');
  const openLinkEl = document.getElementById('open-google-sheet-link');
  const badgeEl = document.getElementById('script-status-badge');
  const warningBox = document.getElementById('vercel-env-warning-box');
  const envNote = document.getElementById('env-managed-note');

  if (titleEl) {
    titleEl.textContent = activeScriptMeta.spreadsheetName || 'Google Sheet Database';
  }
  if (urlEl) {
    urlEl.textContent = activeScriptMeta.appsScriptUrl || '';
  }
  if (openLinkEl) {
    if (activeScriptMeta.spreadsheetId) {
      openLinkEl.href = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(activeScriptMeta.spreadsheetId)}/edit`;
      openLinkEl.classList.remove('hidden');
    } else {
      openLinkEl.classList.add('hidden');
    }
  }
  if (badgeEl) {
    badgeEl.textContent = activeScriptMeta.appsScriptUrl ? 'Connected' : 'Not Connected';
  }
  if (warningBox && envNote) {
    if (activeScriptMeta.envManaged) {
      warningBox.classList.add('hidden');
      envNote.classList.remove('hidden');
    } else {
      warningBox.classList.remove('hidden');
      envNote.classList.add('hidden');
    }
  }
}

async function refreshWorkspaceData() {
  const syncErrBanner = document.getElementById('admin-sync-error-banner');
  const syncErrMsg = document.getElementById('admin-sync-error-message');
  const snap = await fetchLiveSnapshot({ fresh: true });

  if (!snap.sheetConfigured || snap.error) {
    if (syncErrBanner && syncErrMsg) {
      syncErrMsg.textContent = snap.error
        ? `Could not load live rows from your Google Sheet (${snap.error}).`
        : 'This server instance does not have APPS_SCRIPT_URL configured in Environment Variables. On Vercel or multi-server hosts, add APPS_SCRIPT_URL and ADMIN_PASSWORD in Vercel → Settings → Environment Variables and redeploy so all requests read your Google Sheet.';
      syncErrBanner.classList.remove('hidden');
    }
    if (!snap.sheetConfigured) {
      allMarkets = [];
      selectedDateMap = new Map();
      renderOverdueBanner();
      renderQuickUpdaterTable();
      renderManageMarketsList();
      return;
    }
  } else if (syncErrBanner) {
    syncErrBanner.classList.add('hidden');
  }

  allMarkets = sortMarkets(snap.markets || []);

  const dateMap = new Map();
  const normDate = extractIsoDate(selectedQuickDate) || selectedQuickDate;
  for (const item of snap.results || []) {
    if (extractIsoDate(item.result_date) === normDate && item.market_name) {
      const resStr = extractResultString(item.result ?? item.result_number);
      if (resStr) {
        dateMap.set(item.market_name.trim(), resStr);
      }
    }
  }
  selectedDateMap = dateMap;

  renderOverdueBanner();
  renderQuickUpdaterTable();
  renderManageMarketsList();
}

function renderOverdueBanner() {
  const banner = document.getElementById('admin-overdue-alert-banner');
  const list = document.getElementById('admin-overdue-alert-list');
  if (!banner || !list) return;

  const { istMinutes } = getISTDateTime();
  const overdue = allMarkets.filter((m) => isMarketOverdue(m, istMinutes));
  list.innerHTML = '';

  if (overdue.length === 0) {
    banner.classList.add('hidden');
    return;
  }

  overdue.forEach((m) => {
    const badge = document.createElement('span');
    badge.className = 'bg-rose-900/90 text-rose-100 border border-rose-600 px-2.5 py-1 rounded-lg font-bold text-xs';
    badge.textContent = `${m.market_name} (${m.draw_time}) pending`;
    list.appendChild(badge);
  });
  banner.classList.remove('hidden');
}

function lookupDateMapValue(map, marketName) {
  if (!map || !marketName) return undefined;
  if (map.has(marketName)) return map.get(marketName);
  const target = String(marketName).trim().toLowerCase();
  for (const [k, v] of map.entries()) {
    if (String(k).trim().toLowerCase() === target) {
      return v;
    }
  }
  return undefined;
}

function getValueForMarketOnSelectedDate(market) {
  const todayIso = getTodayIsoDateStr();
  const yesterdayIso = getYesterdayIsoDateStr();

  const mapped = lookupDateMapValue(selectedDateMap, market.market_name);
  if (mapped !== undefined) {
    return mapped;
  }
  if (selectedQuickDate === todayIso) {
    const val = formatTodayDisplayNumber(market.today_number);
    return val === 'XX' ? '' : val;
  }
  if (selectedQuickDate === yesterdayIso) {
    const val = formatYesterdayDisplayNumber(market.yesterday_number);
    return val === '--' ? '' : val;
  }
  return '';
}

function renderQuickUpdaterTable() {
  const tbody = document.getElementById('quick-updater-tbody');
  const emptyBox = document.getElementById('quick-updater-empty');
  const dateLabel = document.getElementById('quick-date-label');
  const dateInput = document.getElementById('quick-result-date-input');
  if (!tbody) return;

  if (dateInput && dateInput.value !== selectedQuickDate) {
    dateInput.value = selectedQuickDate;
  }
  if (dateLabel) {
    const todayIso = getTodayIsoDateStr();
    const yestIso = getYesterdayIsoDateStr();
    dateLabel.textContent =
      selectedQuickDate === todayIso
        ? 'Today'
        : selectedQuickDate === yestIso
        ? 'Yesterday'
        : formatDbDateToDisplay(selectedQuickDate);
  }

  tbody.innerHTML = '';
  if (!allMarkets.length) {
    if (emptyBox) emptyBox.classList.remove('hidden');
    return;
  }
  if (emptyBox) emptyBox.classList.add('hidden');

  const { istMinutes } = getISTDateTime();

  allMarkets.forEach((market) => {
    const tr = document.createElement('tr');
    const overdue = isMarketOverdue(market, istMinutes);
    tr.className = overdue ? 'bg-rose-950/30' : 'hover:bg-slate-800/40 transition-colors';

    const currentVal = getValueForMarketOnSelectedDate(market);
    const yestVal = formatYesterdayDisplayNumber(market.yesterday_number);

    const tdName = document.createElement('td');
    tdName.className = 'py-3 px-4 font-bold text-white';
    tdName.textContent = market.market_name;
    if (market.highlighted_yellow) {
      const star = document.createElement('span');
      star.className = 'ml-1.5 px-1.5 py-0.5 text-[10px] rounded bg-amber-400 text-slate-950 font-black';
      star.textContent = '★';
      tdName.appendChild(star);
    }
    if (market.status === 'Hidden') {
      const hid = document.createElement('span');
      hid.className = 'ml-1.5 px-1.5 py-0.5 text-[10px] rounded bg-rose-900 text-rose-200 font-bold';
      hid.textContent = 'Hidden';
      tdName.appendChild(hid);
    }

    const tdTime = document.createElement('td');
    tdTime.className = 'py-3 px-3 text-xs font-semibold text-slate-300 whitespace-nowrap';
    tdTime.textContent = market.draw_time || '';

    const tdYest = document.createElement('td');
    tdYest.className = 'py-3 px-3 text-center font-mono font-bold text-slate-400';
    tdYest.textContent = yestVal;

    const tdInput = document.createElement('td');
    tdInput.className = 'py-3 px-3';
    const input = document.createElement('input');
    input.type = 'text';
    input.maxLength = 4;
    input.value = currentVal;
    input.placeholder = 'XX';
    input.dataset.marketId = market.id;
    input.dataset.marketName = market.market_name;
    input.dataset.originalValue = currentVal;
    input.className =
      'quick-result-input w-24 px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-700 focus:border-amber-400 focus:outline-none text-center font-mono font-black text-base text-amber-300';
    input.addEventListener('input', () => {
      if (input.value.trim() !== input.dataset.originalValue) {
        input.classList.add('border-emerald-400', 'ring-1', 'ring-emerald-400/50');
      } else {
        input.classList.remove('border-emerald-400', 'ring-1', 'ring-emerald-400/50');
      }
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        publishSingleRow(market, input, saveBtn);
      }
    });
    tdInput.appendChild(input);

    const tdAction = document.createElement('td');
    tdAction.className = 'py-3 px-4 text-right whitespace-nowrap';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className =
      'px-3.5 py-1.5 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-black text-xs uppercase transition-all cursor-pointer active:scale-95';
    saveBtn.textContent = 'Update';
    saveBtn.addEventListener('click', () => publishSingleRow(market, input, saveBtn));
    tdAction.appendChild(saveBtn);

    tr.appendChild(tdName);
    tr.appendChild(tdTime);
    tr.appendChild(tdYest);
    tr.appendChild(tdInput);
    tr.appendChild(tdAction);
    tbody.appendChild(tr);
  });
}

async function publishSingleRow(market, inputEl, btnEl) {
  const val = inputEl.value.trim();
  const displayDate = formatDbDateToDisplay(selectedQuickDate);
  btnEl.disabled = true;
  const prevText = btnEl.textContent;
  btnEl.textContent = 'Saving...';

  try {
    await saveDailyResultRecord(market.market_name, selectedQuickDate, val, market.id);
    showToast(`${market.market_name} updated (${val || 'XX'}) for ${displayDate}`, 'success');
    await refreshWorkspaceData();
  } catch (err) {
    if (!handlePotentialSessionExpiry(err)) {
      showToast(err.message || 'Failed to update result', 'error');
    }
  } finally {
    btnEl.disabled = false;
    btnEl.textContent = prevText;
  }
}

async function publishAllChangedRows() {
  const inputs = Array.from(document.querySelectorAll('.quick-result-input'));
  const changed = inputs.filter((inp) => inp.value.trim() !== (inp.dataset.originalValue || ''));
  if (changed.length === 0) {
    showToast('No changed numbers to save.', 'info');
    return;
  }

  const btn = document.getElementById('publish-all-modified-btn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = `Saving (${changed.length})...`;
  }

  try {
    for (const inp of changed) {
      await saveDailyResultRecord(
        inp.dataset.marketName,
        selectedQuickDate,
        inp.value.trim(),
        inp.dataset.marketId
      );
    }
    showToast(`Saved ${changed.length} result update(s) to Google Sheet!`, 'success');
    await refreshWorkspaceData();
  } catch (err) {
    if (!handlePotentialSessionExpiry(err)) {
      showToast(err.message || 'Failed while saving results', 'error');
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Save All Changed Results';
    }
  }
}

function renderManageMarketsList() {
  const list = document.getElementById('manage-markets-list');
  const countBadge = document.getElementById('markets-count-badge');
  if (!list) return;

  if (countBadge) {
    countBadge.textContent = `${allMarkets.length} Market${allMarkets.length === 1 ? '' : 's'}`;
  }

  list.innerHTML = '';
  if (!allMarkets.length) {
    const empty = document.createElement('div');
    empty.className = 'p-6 text-center text-xs text-slate-400';
    empty.textContent = 'No markets added yet.';
    list.appendChild(empty);
    return;
  }

  allMarkets.forEach((m) => {
    const row = document.createElement('div');
    row.className = 'p-3.5 sm:px-5 flex items-center justify-between gap-3 hover:bg-slate-800/40 transition-colors';

    const left = document.createElement('div');
    left.className = 'min-w-0';

    const title = document.createElement('div');
    title.className = 'font-bold text-sm text-white flex items-center gap-2 flex-wrap';
    title.textContent = m.market_name;

    if (m.highlighted_yellow) {
      const badge = document.createElement('span');
      badge.className = 'px-1.5 py-0.5 text-[10px] rounded bg-amber-400 text-slate-950 font-black';
      badge.textContent = 'Yellow';
      title.appendChild(badge);
    }
    if (m.status === 'Hidden') {
      const badge = document.createElement('span');
      badge.className = 'px-1.5 py-0.5 text-[10px] rounded bg-rose-900 text-rose-200 font-bold';
      badge.textContent = 'Hidden';
      title.appendChild(badge);
    }

    const meta = document.createElement('div');
    meta.className = 'text-xs text-slate-400 mt-0.5 font-mono';
    meta.textContent = `${m.draw_time} • Today: ${m.today_number || 'XX'} • Yest: ${m.yesterday_number || '--'}`;

    left.appendChild(title);
    left.appendChild(meta);

    const actions = document.createElement('div');
    actions.className = 'flex items-center gap-1.5 shrink-0';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'px-2.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold cursor-pointer';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', () => startEditingMarket(m));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'px-2.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold cursor-pointer';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', () => openDeleteModal(m));

    actions.appendChild(editBtn);
    actions.appendChild(delBtn);

    row.appendChild(left);
    row.appendChild(actions);
    list.appendChild(row);
  });
}

function startEditingMarket(m) {
  editingMarketId = m.id;
  document.getElementById('market-form-title').textContent = `Edit: ${m.market_name}`;
  document.getElementById('market-name-input').value = m.market_name || '';
  document.getElementById('market-today-input').value =
    m.today_number && m.today_number !== 'XX' ? m.today_number : '';
  document.getElementById('market-yesterday-input').value =
    m.yesterday_number && m.yesterday_number !== '--' ? m.yesterday_number : '';
  document.getElementById('market-time-input').value = m.draw_time || '';
  document.getElementById('market-status-select').value = m.status || 'Active';
  document.getElementById('market-highlight-check').checked = Boolean(m.highlighted_yellow);
  document.getElementById('market-form-submit-btn').textContent = 'Save Market';
  document.getElementById('cancel-edit-btn').classList.remove('hidden');
  document.getElementById('market-form-section')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function resetMarketForm() {
  editingMarketId = null;
  document.getElementById('market-form-title').textContent = 'Add New Market';
  document.getElementById('admin-market-form')?.reset();
  document.getElementById('market-form-submit-btn').textContent = 'Add Market';
  document.getElementById('cancel-edit-btn').classList.add('hidden');
  const errBox = document.getElementById('market-form-error');
  if (errBox) {
    errBox.textContent = '';
    errBox.classList.add('hidden');
  }
}

function openDeleteModal(m) {
  pendingDeleteMarket = m;
  document.getElementById('delete-market-name').textContent = m.market_name;
  document.getElementById('delete-modal').classList.remove('hidden');
}

function closeDeleteModal() {
  pendingDeleteMarket = null;
  document.getElementById('delete-modal').classList.add('hidden');
}

function renderPresetsList() {
  const container = document.getElementById('presets-list');
  if (!container) return;
  container.innerHTML = '';

  PRESET_MARKETS.forEach((p) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className =
      'w-full p-3 rounded-xl bg-slate-950 hover:bg-slate-800 border border-slate-800 flex items-center justify-between text-left transition-colors cursor-pointer';

    const infoDiv = document.createElement('div');
    const nameDiv = document.createElement('div');
    nameDiv.className = 'text-sm font-bold text-white';
    nameDiv.textContent = p.name;
    const timeDiv = document.createElement('div');
    timeDiv.className = 'text-xs text-slate-400 font-mono';
    timeDiv.textContent = p.time;
    infoDiv.appendChild(nameDiv);
    infoDiv.appendChild(timeDiv);

    const actionSpan = document.createElement('span');
    actionSpan.className = 'text-xs font-black text-amber-400 uppercase';
    actionSpan.textContent = 'Use';

    btn.appendChild(infoDiv);
    btn.appendChild(actionSpan);
    btn.addEventListener('click', () => {
      document.getElementById('market-name-input').value = p.name;
      document.getElementById('market-time-input').value = p.time;
      document.getElementById('presets-modal').classList.add('hidden');
    });
    container.appendChild(btn);
  });
}

async function copyAppsScriptToClipboard() {
  try {
    await navigator.clipboard.writeText(APPS_SCRIPT_CODE);
    showToast('Apps Script code copied to clipboard!', 'success');
  } catch {
    showToast('Unable to auto-copy. Expand and select the script manually.', 'info');
  }
}

async function enterWorkspaceOrScriptSetup(prefetchedCfg = null) {
  try {
    const cfg = prefetchedCfg || (await getAppsScriptConfig());
    if (!cfg.connected) {
      activeScriptMeta = { appsScriptUrl: '', spreadsheetName: '', spreadsheetId: '', envManaged: Boolean(cfg.envManaged) };
      showScreen('script-setup-screen');
      return;
    }

    activeScriptMeta = {
      appsScriptUrl: cfg.appsScriptUrl || '',
      spreadsheetName: cfg.spreadsheetName || 'Google Sheet Database',
      spreadsheetId: cfg.spreadsheetId || '',
      envManaged: Boolean(cfg.envManaged)
    };

    const changePwdBtn = document.getElementById('open-change-pwd-btn');
    if (changePwdBtn) {
      if (isEnvManagedAuth) changePwdBtn.classList.add('hidden');
      else changePwdBtn.classList.remove('hidden');
    }

    showScreen('admin-workspace');
    updateConnectedBannerUI();
    startIstClock();

    try {
      await executeAutoShiftIST();
    } catch {
      // non-fatal
    }

    await refreshWorkspaceData();
  } catch (err) {
    if (!handlePotentialSessionExpiry(err)) {
      showToast(err.message || 'Unable to load Apps Script configuration.', 'error');
    }
  }
}

function updateVercelEnvGateNotices(status) {
  const showWarning = Boolean(status?.vercelMissingEnv);
  const missingVars = [];
  if (!status?.envManaged) missingVars.push('ADMIN_PASSWORD');
  if (!status?.appsScriptEnvManaged) missingVars.push('APPS_SCRIPT_URL');
  const message =
    missingVars.length > 0
      ? `Add ${missingVars.join(' and ')} in Vercel → Settings → Environment Variables, then redeploy so serverless containers keep your login and Google Sheet synced.`
      : '';

  ['setup-vercel-env-warning', 'login-vercel-env-warning'].forEach((id) => {
    const box = document.getElementById(id);
    if (!box) return;
    const textEl = box.querySelector('.vercel-env-warning-text');
    if (textEl) textEl.textContent = message;
    if (showWarning && message) box.classList.remove('hidden');
    else box.classList.add('hidden');
  });
}

async function evaluateGate() {
  try {
    const status = await getAdminAuthStatus();
    isEnvManagedAuth = Boolean(status.envManaged);
    updateVercelEnvGateNotices(status);
    if (status.authenticated) {
      await enterWorkspaceOrScriptSetup();
    } else if (status.setupRequired) {
      showScreen('owner-setup-screen');
    } else {
      showScreen('owner-login-screen');
    }
  } catch (err) {
    showScreen('owner-login-screen');
    showToast(err?.message || 'Unable to check admin status.', 'error');
  }
}

function attachListeners() {
  // Populate script preview text nodes safely
  const inlineCodeEl = document.getElementById('apps-script-code-preview');
  const modalCodeEl = document.getElementById('modal-script-code-content');
  if (inlineCodeEl) inlineCodeEl.textContent = APPS_SCRIPT_CODE;
  if (modalCodeEl) modalCodeEl.textContent = APPS_SCRIPT_CODE;

  // Password show/hide toggles
  document.querySelectorAll('.toggle-pwd-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.getAttribute('data-toggle-pwd');
      const input = targetId ? document.getElementById(targetId) : null;
      if (!input) return;
      const isHidden = input.type === 'password';
      input.type = isHidden ? 'text' : 'password';
      btn.textContent = isHidden ? 'Hide' : 'Show';
    });
  });

  // First-time Admin Password setup
  document.getElementById('owner-setup-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = document.getElementById('setup-error-box');
    const btn = document.getElementById('setup-submit-btn');
    const pwdInput = document.getElementById('setup-password-input');
    const pwd = pwdInput.value.trim();
    errBox.classList.add('hidden');

    if (pwd.length < 6) {
      errBox.textContent = 'Password must be at least 6 characters.';
      errBox.classList.remove('hidden');
      return;
    }

    btn.disabled = true;
    try {
      const setupRes = await setupAdminPassword(pwd);
      lastUnlockAt = Date.now();
      pwdInput.value = '';
      showToast('Admin password saved!', 'success');
      await enterWorkspaceOrScriptSetup(setupRes?.scriptConfig || null);
    } catch (err) {
      errBox.textContent = err.message || 'Setup failed.';
      errBox.classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  });

  // Admin Login
  document.getElementById('owner-login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = document.getElementById('login-error-box');
    const btn = document.getElementById('login-submit-btn');
    const pwdInput = document.getElementById('login-password-input');
    const pwd = pwdInput.value.trim();
    errBox.classList.add('hidden');

    btn.disabled = true;
    try {
      const loginRes = await loginAdminPassword(pwd);
      lastUnlockAt = Date.now();
      pwdInput.value = '';
      showToast('Unlocked!', 'success');
      await enterWorkspaceOrScriptSetup(loginRes?.scriptConfig || null);
    } catch (err) {
      errBox.textContent = err.message || 'Incorrect password.';
      errBox.classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  });

  // Lock / Sign out buttons
  document.querySelectorAll('.admin-signout-action').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await logoutAdminSession();
      showToast('Panel locked.', 'info');
      await evaluateGate();
    });
  });

  // Copy & toggle Apps Script Code / URL
  document.getElementById('copy-script-url-btn')?.addEventListener('click', async () => {
    if (!activeScriptMeta.appsScriptUrl) return;
    try {
      await navigator.clipboard.writeText(activeScriptMeta.appsScriptUrl);
      showToast('Copied APPS_SCRIPT_URL! Add it in Vercel Environment Variables.', 'success');
    } catch {
      showToast('Copy failed. Please select and copy the URL text manually.', 'info');
    }
  });

  document.getElementById('copy-apps-script-btn')?.addEventListener('click', copyAppsScriptToClipboard);
  document.getElementById('modal-copy-script-btn')?.addEventListener('click', copyAppsScriptToClipboard);

  document.getElementById('toggle-apps-script-preview-btn')?.addEventListener('click', () => {
    const pre = document.getElementById('apps-script-code-preview');
    const btn = document.getElementById('toggle-apps-script-preview-btn');
    if (!pre || !btn) return;
    const hidden = pre.classList.contains('hidden');
    pre.classList.toggle('hidden', !hidden);
    btn.textContent = hidden ? 'Hide Code' : 'Show Code';
  });

  document.getElementById('view-script-code-btn')?.addEventListener('click', () => {
    document.getElementById('apps-script-modal')?.classList.remove('hidden');
  });
  document.getElementById('close-script-modal-btn')?.addEventListener('click', () => {
    document.getElementById('apps-script-modal')?.classList.add('hidden');
  });

  // Connect Apps Script Form
  document.getElementById('connect-apps-script-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const urlInput = document.getElementById('apps-script-url-input');
    const secretInput = document.getElementById('apps-script-secret-input');
    const errBox = document.getElementById('script-setup-error-box');
    const btn = document.getElementById('connect-apps-script-btn');

    if (errBox) errBox.classList.add('hidden');
    const scriptUrl = urlInput?.value.trim() || '';
    const secret = secretInput?.value.trim() || '';

    btn.disabled = true;
    btn.textContent = 'Connecting & Initializing Sheet...';

    try {
      const res = await connectAppsScriptUrl(scriptUrl, secret);
      if (urlInput) urlInput.value = '';
      if (secretInput) secretInput.value = '';
      showToast(`Connected to "${res.spreadsheetName || 'Google Sheet'}"!`, 'success');
      await enterWorkspaceOrScriptSetup();
    } catch (err) {
      if (!handlePotentialSessionExpiry(err)) {
        if (errBox) {
          errBox.textContent = err.message || 'Could not connect Apps Script URL.';
          errBox.classList.remove('hidden');
        }
        showToast(err.message || 'Connection failed.', 'error');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Test & Connect Google Sheet';
    }
  });

  // Test Connection
  document.getElementById('admin-resync-banner-btn')?.addEventListener('click', async () => {
    await enterWorkspaceOrScriptSetup();
  });

  document.getElementById('test-script-btn')?.addEventListener('click', async () => {
    const btn = document.getElementById('test-script-btn');
    btn.disabled = true;
    btn.textContent = 'Testing...';
    try {
      const res = await testAppsScriptConnection();
      activeScriptMeta.spreadsheetName = res.spreadsheetName || activeScriptMeta.spreadsheetName;
      activeScriptMeta.spreadsheetId = res.spreadsheetId || activeScriptMeta.spreadsheetId;
      updateConnectedBannerUI();
      showToast(`Connected OK: "${res.spreadsheetName}" (${res.marketsCount} markets)`, 'success');
    } catch (err) {
      if (!handlePotentialSessionExpiry(err)) {
        showToast(err.message || 'Connection test failed.', 'error');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Test Connection';
    }
  });

  // Disconnect Sheet
  document.getElementById('banner-disconnect-sheet-btn')?.addEventListener('click', async () => {
    const confirmed = await confirmAction(
      'Disconnect Current Google Sheet?',
      'This will disconnect the current Google Apps Script URL so you can create and connect a new Google Sheet.',
      'Disconnect Sheet'
    );
    if (!confirmed) return;

    try {
      await disconnectAppsScript();
      activeScriptMeta = { appsScriptUrl: '', spreadsheetName: '', spreadsheetId: '', envManaged: false };
      showToast('Google Sheet disconnected. Ready to connect your new sheet.', 'success');
      showScreen('script-setup-screen');
    } catch (err) {
      if (!handlePotentialSessionExpiry(err)) {
        showToast(err.message || 'Failed to disconnect sheet.', 'error');
      }
    }
  });

  // Confirm modal actions
  document.getElementById('sheets-confirm-cancel-btn')?.addEventListener('click', () => {
    resolveConfirmModal(false);
  });
  document.getElementById('sheets-confirm-ok-btn')?.addEventListener('click', () => {
    resolveConfirmModal(true);
  });

  // Quick date picker
  const dateInput = document.getElementById('quick-result-date-input');
  dateInput?.addEventListener('change', async () => {
    if (dateInput.value) {
      selectedQuickDate = dateInput.value;
      await refreshWorkspaceData();
    }
  });

  document.getElementById('quick-date-today-btn')?.addEventListener('click', async () => {
    selectedQuickDate = getTodayIsoDateStr();
    await refreshWorkspaceData();
  });

  document.getElementById('quick-date-yesterday-btn')?.addEventListener('click', async () => {
    selectedQuickDate = getYesterdayIsoDateStr();
    await refreshWorkspaceData();
  });

  document.getElementById('publish-all-modified-btn')?.addEventListener('click', publishAllChangedRows);

  // Market form submit
  document.getElementById('admin-market-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = document.getElementById('market-form-error');
    const submitBtn = document.getElementById('market-form-submit-btn');
    if (errBox) {
      errBox.textContent = '';
      errBox.classList.add('hidden');
    }

    const payload = {
      market_name: document.getElementById('market-name-input').value.trim(),
      today_number: document.getElementById('market-today-input').value.trim(),
      yesterday_number: document.getElementById('market-yesterday-input').value.trim(),
      draw_time: document.getElementById('market-time-input').value.trim(),
      status: document.getElementById('market-status-select').value,
      highlighted_yellow: document.getElementById('market-highlight-check').checked
    };

    submitBtn.disabled = true;
    try {
      if (editingMarketId) {
        await updateMarket(editingMarketId, payload);
        showToast(`Updated "${payload.market_name}"`, 'success');
      } else {
        await addMarket(payload);
        showToast(`Added "${payload.market_name}"`, 'success');
      }
      resetMarketForm();
      await refreshWorkspaceData();
    } catch (err) {
      if (!handlePotentialSessionExpiry(err)) {
        if (errBox) {
          errBox.textContent = err.message || 'Failed to save market.';
          errBox.classList.remove('hidden');
        }
        showToast(err.message || 'Failed to save market.', 'error');
      }
    } finally {
      submitBtn.disabled = false;
    }
  });

  document.getElementById('cancel-edit-btn')?.addEventListener('click', resetMarketForm);

  // Presets modal
  document.getElementById('open-presets-btn')?.addEventListener('click', () => {
    renderPresetsList();
    document.getElementById('presets-modal').classList.remove('hidden');
  });
  document.getElementById('close-presets-btn')?.addEventListener('click', () => {
    document.getElementById('presets-modal').classList.add('hidden');
  });

  // Delete modal
  document.getElementById('cancel-delete-btn')?.addEventListener('click', closeDeleteModal);
  document.getElementById('confirm-delete-btn')?.addEventListener('click', async () => {
    if (!pendingDeleteMarket) return;
    const target = pendingDeleteMarket;
    closeDeleteModal();
    try {
      await deleteMarket(target.id);
      showToast(`Deleted "${target.market_name}"`, 'success');
      if (editingMarketId === target.id) resetMarketForm();
      await refreshWorkspaceData();
    } catch (err) {
      if (!handlePotentialSessionExpiry(err)) {
        showToast(err.message || 'Delete failed', 'error');
      }
    }
  });

  // Seed defaults
  document.getElementById('seed-defaults-btn')?.addEventListener('click', async () => {
    try {
      const res = await seedDefaultMarkets();
      showToast(
        res.addedCount > 0 ? `Restored ${res.addedCount} missing market(s)` : 'All default markets already present',
        'success'
      );
      await refreshWorkspaceData();
    } catch (err) {
      if (!handlePotentialSessionExpiry(err)) {
        showToast(err.message || 'Restore failed', 'error');
      }
    }
  });

  // Reset history modal
  document.getElementById('open-reset-history-btn')?.addEventListener('click', () => {
    document.getElementById('reset-history-modal').classList.remove('hidden');
  });
  document.getElementById('cancel-reset-btn')?.addEventListener('click', () => {
    document.getElementById('reset-history-modal').classList.add('hidden');
  });
  document.getElementById('confirm-reset-btn')?.addEventListener('click', async () => {
    const resetCurrent = Boolean(document.getElementById('reset-current-numbers-check')?.checked);
    document.getElementById('reset-history-modal').classList.add('hidden');
    try {
      await clearAllHistoricalAndMonthlyResults(resetCurrent);
      showToast('DailyResults tab cleared.', 'success');
      await refreshWorkspaceData();
    } catch (err) {
      if (!handlePotentialSessionExpiry(err)) {
        showToast(err.message || 'Reset failed', 'error');
      }
    }
  });

  // Change password modal
  document.getElementById('open-change-pwd-btn')?.addEventListener('click', () => {
    document.getElementById('change-pwd-error').classList.add('hidden');
    document.getElementById('change-pwd-form').reset();
    document.getElementById('change-pwd-modal').classList.remove('hidden');
  });
  document.getElementById('close-change-pwd-btn')?.addEventListener('click', () => {
    document.getElementById('change-pwd-modal').classList.add('hidden');
  });
  document.getElementById('change-pwd-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = document.getElementById('change-pwd-error');
    const currentPwd = document.getElementById('current-pwd-input').value;
    const newPwd = document.getElementById('new-pwd-input').value;
    try {
      await changeAdminPassword(currentPwd, newPwd);
      document.getElementById('change-pwd-modal').classList.add('hidden');
      showToast('Admin password updated!', 'success');
    } catch (err) {
      errBox.textContent = err.message || 'Failed to update password.';
      errBox.classList.remove('hidden');
    }
  });

  // Live SSE updates
  onRealtimeChange(async () => {
    const ws = document.getElementById('admin-workspace');
    if (ws && !ws.classList.contains('hidden')) {
      await refreshWorkspaceData();
    }
  });

  // Sync workspace when returning to tab
  let lastAdminFocusSyncAt = 0;
  document.addEventListener('visibilitychange', () => {
    const ws = document.getElementById('admin-workspace');
    const now = Date.now();
    if (document.visibilityState === 'visible' && ws && !ws.classList.contains('hidden') && now - lastAdminFocusSyncAt >= 2000) {
      lastAdminFocusSyncAt = now;
      refreshWorkspaceData();
    }
  });
}

document.addEventListener('DOMContentLoaded', async () => {
  attachListeners();
  await evaluateGate();
});
