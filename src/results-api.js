/**
 * Results API & Google Apps Script Client Store
 * Public pages read via /api/* backed by Google Apps Script Web App.
 * Admin mutations authenticate via in-memory Bearer token -> /api/admin/* -> Apps Script doPost.
 */

export const DB_START_DATE = '2026-08-10';
const CACHE_MARKETS_KEY = 'ng_cached_markets_apps_script_v1';
const CACHE_RESULTS_KEY = 'ng_cached_results_apps_script_v1';

// Strict in-memory session token (never stored in localStorage/sessionStorage)
let adminBearerToken = null;

let currentServerStatus = 'online'; // 'online' | 'reconnecting' | 'offline'
let serverStatusListeners = [];
let realtimeCallbacks = [];
let eventSource = null;
let reconnectTimer = null;
let hasConnectedOnce = false;

export function getCurServerStatus() {
  return currentServerStatus;
}

export function setServerStatus(status) {
  if (currentServerStatus !== status) {
    currentServerStatus = status;
    serverStatusListeners.forEach((cb) => {
      try {
        cb(status);
      } catch (e) {
        console.error('Status listener error:', e);
      }
    });
  }
}

export function onServerStatusChange(callback) {
  if (typeof callback === 'function') {
    serverStatusListeners.push(callback);
    callback(currentServerStatus);
  }
  return () => {
    serverStatusListeners = serverStatusListeners.filter((cb) => cb !== callback);
  };
}

let broadcastChannel = null;
try {
  if (typeof BroadcastChannel !== 'undefined') {
    broadcastChannel = new BroadcastChannel('ng_results_realtime');
    broadcastChannel.onmessage = (event) => {
      if (event.data && event.data.type === 'DATA_CHANGED') {
        invalidateClientSnapshotCache();
        notifyRealtimeListeners(event.data.payload);
      }
    };
  }
} catch {
  // BroadcastChannel optional
}

function notifyRealtimeListeners(payload) {
  realtimeCallbacks.forEach((cb) => {
    try {
      cb(payload);
    } catch (err) {
      console.error('Error in realtime listener:', err);
    }
  });
}

function connectEventSource() {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') return;
  if (eventSource) return;

  try {
    eventSource = new EventSource('/api/events');
    eventSource.addEventListener('connected', () => {
      setServerStatus('online');
      if (hasConnectedOnce) {
        invalidateClientSnapshotCache();
        notifyRealtimeListeners({ eventType: 'SYNC', table: 'all', record: null });
      }
      hasConnectedOnce = true;
    });
    eventSource.addEventListener('change', (ev) => {
      try {
        invalidateClientSnapshotCache();
        const parsed = JSON.parse(ev.data);
        notifyRealtimeListeners(parsed);
      } catch {
        // ignore malformed event
      }
    });
    eventSource.onerror = () => {
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
      setServerStatus(navigator.onLine ? 'reconnecting' : 'offline');
      if (!reconnectTimer) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          if (realtimeCallbacks.length > 0 && navigator.onLine) {
            connectEventSource();
          }
        }, 4000);
      }
    };
  } catch {
    setServerStatus(navigator.onLine ? 'reconnecting' : 'offline');
  }
}

export function onRealtimeChange(callback) {
  if (typeof callback === 'function') {
    realtimeCallbacks.push(callback);
    connectEventSource();
  }
  return () => {
    realtimeCallbacks = realtimeCallbacks.filter((cb) => cb !== callback);
    if (realtimeCallbacks.length === 0 && eventSource) {
      eventSource.close();
      eventSource = null;
    }
  };
}

function broadcastLocalChange(payload) {
  if (broadcastChannel) {
    try {
      broadcastChannel.postMessage({ type: 'DATA_CHANGED', payload });
    } catch {
      // ignore
    }
  }
}

// ======================================================
// IST DATE & NUMBER FORMATTING HELPERS
// ======================================================

export function formatShiftedDate(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed === '' || trimmed === 'null' || trimmed === 'undefined') return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    const d = new Date(trimmed);
    if (!isNaN(d.getTime())) {
      const yyyy = d.getFullYear();
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const dd = String(d.getDate()).padStart(2, '0');
      return `${yyyy}-${mm}-${dd}`;
    }
  }
  return null;
}

export function toNumericOrNull(val) {
  if (val === null || val === undefined) return null;
  const str = String(val).trim();
  if (
    str === '' ||
    str.toUpperCase() === 'XX' ||
    str.toLowerCase() === 'null' ||
    str.toLowerCase() === 'undefined'
  ) {
    return null;
  }
  return str;
}

export function extractResultString(val) {
  if (val === null || val === undefined) return null;
  const str = String(val).trim();
  if (
    str === '' ||
    str.toUpperCase() === 'XX' ||
    str.toLowerCase() === 'null' ||
    str.toLowerCase() === 'undefined' ||
    str === '--'
  ) {
    return null;
  }
  return str;
}

export function extractIsoDate(rawDate) {
  if (!rawDate) return null;
  const str = String(rawDate).trim();
  const match = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) {
    return `${match[1]}-${match[2]}-${match[3]}`;
  }
  return str;
}

export function formatDbDateToDisplay(dateIso) {
  if (!dateIso) return '';
  const cleanIso = extractIsoDate(dateIso) || String(dateIso).substring(0, 10);
  const parts = cleanIso.split('-');
  if (parts.length === 3) {
    return `${parts[2]}-${parts[1]}-${parts[0]}`;
  }
  return dateIso;
}

export function formatTodayDisplayNumber(val) {
  if (val === null || val === undefined) return 'XX';
  const str = String(val).trim();
  if (
    str === '' ||
    str.toUpperCase() === 'XX' ||
    str.toLowerCase() === 'null' ||
    str.toLowerCase() === 'undefined'
  ) {
    return 'XX';
  }
  return str;
}

export function formatYesterdayDisplayNumber(val) {
  if (val === null || val === undefined) return '--';
  const str = String(val).trim();
  if (
    str === '' ||
    str === '--' ||
    str.toUpperCase() === 'XX' ||
    str.toLowerCase() === 'null' ||
    str.toLowerCase() === 'undefined'
  ) {
    return '--';
  }
  return str;
}

export function formatDisplayNumber(val) {
  return formatTodayDisplayNumber(val);
}

export function getTodayIsoDateStr() {
  const now = new Date();
  const formatterDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  return formatterDate.format(now);
}

export function getYesterdayIsoDateStr() {
  const todayIso = getTodayIsoDateStr();
  const d = new Date(todayIso + 'T00:00:00');
  d.setDate(d.getDate() - 1);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function getPreviousIsoDateStr(dateIso) {
  if (!dateIso || !/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) return dateIso;
  const [y, m, d] = dateIso.split('-').map(Number);
  const dateObj = new Date(y, m - 1, d);
  dateObj.setDate(dateObj.getDate() - 1);
  const yyyy = dateObj.getFullYear();
  const mm = String(dateObj.getMonth() + 1).padStart(2, '0');
  const dd = String(dateObj.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function getISTDateTime() {
  const now = new Date();
  const istOffsetMs = (5 * 60 + 30) * 60 * 1000;
  const istDateObj = new Date(now.getTime() + istOffsetMs);

  const yyyy = istDateObj.getUTCFullYear();
  const mm = String(istDateObj.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(istDateObj.getUTCDate()).padStart(2, '0');
  const istDateStr = `${yyyy}-${mm}-${dd}`;

  const prevDateObj = new Date(istDateObj.getTime() - 24 * 60 * 60 * 1000);
  const pYyyy = prevDateObj.getUTCFullYear();
  const pMm = String(prevDateObj.getUTCMonth() + 1).padStart(2, '0');
  const pDd = String(prevDateObj.getUTCDate()).padStart(2, '0');
  const prevIstDateStr = `${pYyyy}-${pMm}-${pDd}`;

  const hour = istDateObj.getUTCHours();
  const minute = istDateObj.getUTCMinutes();
  const istMinutes = hour * 60 + minute;

  return { istDateStr, prevIstDateStr, hour, minute, istMinutes };
}

function getTargetShiftMinutesForMarket(marketName) {
  const nameLower = String(marketName || '').toLowerCase();
  if (nameLower.includes('gali')) return 60;
  if (nameLower.includes('disaw') || nameLower.includes('desaw') || nameLower.includes('deshaw')) return 21;
  return 0;
}

function formatDrawTime12h(timeStr) {
  if (!timeStr) return '12:00 PM';
  const str = String(timeStr).trim();
  const match = str.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/i);
  if (!match) return str;

  const hours = parseInt(match[1], 10);
  const minutes = match[2];
  const ampm = match[3] ? match[3].toUpperCase() : null;
  if (ampm) {
    const hDisplay = hours === 0 ? 12 : hours > 12 ? hours - 12 : hours;
    return `${String(hDisplay).padStart(2, '0')}:${minutes} ${ampm}`;
  }
  const suffix = hours >= 12 ? 'PM' : 'AM';
  const h12 = hours % 12 === 0 ? 12 : hours % 12;
  return `${String(h12).padStart(2, '0')}:${minutes} ${suffix}`;
}

function parseBooleanCell(val) {
  if (typeof val === 'boolean') return val;
  const s = String(val ?? '').trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes' || s === 'y';
}

function normalizeMarketRecord(record) {
  if (!record) return record;
  const rawToday =
    record.today_number !== undefined && record.today_number !== null
      ? record.today_number
      : record.first_number;
  const rawYesterday =
    record.yesterday_number !== undefined && record.yesterday_number !== null
      ? record.yesterday_number
      : record.second_number;

  const todayVal = formatTodayDisplayNumber(rawToday);
  const yesterdayVal = formatYesterdayDisplayNumber(rawYesterday);
  const normDate = formatShiftedDate(record.last_shifted_date);
  const isYellow = parseBooleanCell(
    record.highlighted_yellow ?? record.highlight_yellow ?? record.is_highlighted
  );

  return {
    ...record,
    draw_time: record.draw_time ? formatDrawTime12h(record.draw_time) : record.draw_time,
    today_number: todayVal,
    yesterday_number: yesterdayVal,
    first_number: todayVal,
    second_number: yesterdayVal,
    last_shifted_date: normDate || '',
    highlighted_yellow: isYellow,
    highlight_yellow: isYellow,
    is_highlighted: isYellow
  };
}

function normalizeAndApplyDisplayShift(record) {
  const base = normalizeMarketRecord(record);
  if (!base) return base;
  const { istDateStr, prevIstDateStr, istMinutes } = getISTDateTime();
  const targetShiftMinutes = getTargetShiftMinutesForMarket(base.market_name);
  const lastShifted = formatShiftedDate(base.last_shifted_date);

  if (lastShifted && istMinutes >= targetShiftMinutes && lastShifted < istDateStr) {
    const curToday = extractResultString(base.today_number);
    const curYest = extractResultString(base.yesterday_number);
    const shiftedYesterday =
      lastShifted === prevIstDateStr ? (curToday || '--') : (curToday || curYest || '--');
    return {
      ...base,
      today_number: 'XX',
      first_number: 'XX',
      yesterday_number: shiftedYesterday,
      second_number: shiftedYesterday,
      _virtualRolledFromDate: lastShifted,
      _virtualRolledTodayVal: curToday
    };
  }
  return base;
}

const DEFAULT_FALLBACK_MARKETS = [
  { id: 'm-1', market_name: 'Disawer', today_number: 'XX', yesterday_number: '--', draw_time: '05:15 AM', status: 'Active', highlighted_yellow: true },
  { id: 'm-2', market_name: 'Dehli Noon', today_number: 'XX', yesterday_number: '--', draw_time: '03:15 PM', status: 'Active', highlighted_yellow: false },
  { id: 'm-3', market_name: 'Punjab Day', today_number: 'XX', yesterday_number: '--', draw_time: '05:15 PM', status: 'Active', highlighted_yellow: false },
  { id: 'm-4', market_name: 'Faridabad', today_number: 'XX', yesterday_number: '--', draw_time: '06:15 PM', status: 'Active', highlighted_yellow: true },
  { id: 'm-5', market_name: 'New faridabad', today_number: 'XX', yesterday_number: '--', draw_time: '07:15 PM', status: 'Active', highlighted_yellow: false },
  { id: 'm-6', market_name: 'Gaziabad', today_number: 'XX', yesterday_number: '--', draw_time: '09:30 PM', status: 'Active', highlighted_yellow: true },
  { id: 'm-7', market_name: 'New gaziabad', today_number: 'XX', yesterday_number: '--', draw_time: '09:45 PM', status: 'Active', highlighted_yellow: false },
  { id: 'm-8', market_name: 'Gali', today_number: 'XX', yesterday_number: '--', draw_time: '11:30 PM', status: 'Active', highlighted_yellow: true }
];

function readLocalCache(key) {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeLocalCache(key, value) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore
  }
}

function removeLocalCache(key) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

// ======================================================
// PUBLIC READ CALLS (/api/* -> APPS SCRIPT)
// ======================================================

const CLIENT_SNAPSHOT_TTL_MS = 1200;
let lastSnapshotState = null;
let inflightSnapshotPromise = null;

export function invalidateClientSnapshotCache() {
  lastSnapshotState = null;
  inflightSnapshotPromise = null;
}

async function fetchJsonWithRetry(url, retries = 3) {
  let lastErr = null;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const sep = url.includes('?') ? '&' : '?';
      const bustUrl = `${url}${sep}_ts=${Date.now()}`;
      const res = await fetch(bustUrl, { cache: 'no-store' });
      const contentType = res.headers.get('content-type') || '';
      const data = contentType.includes('application/json') ? await res.json().catch(() => ({})) : {};
      if (!res.ok) {
        const err = new Error(data.error || `HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      if (!contentType.includes('application/json')) {
        throw new Error('Non-JSON response received');
      }
      return data;
    } catch (err) {
      lastErr = err;
      if (attempt < retries - 1) {
        await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
      }
    }
  }
  throw lastErr || new Error('Request failed');
}

export async function fetchLiveSnapshot({ fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && lastSnapshotState && now - lastSnapshotState.fetchedAt < CLIENT_SNAPSHOT_TTL_MS) {
    return lastSnapshotState;
  }

  if (!fresh && inflightSnapshotPromise) {
    return await inflightSnapshotPromise;
  }

  const reqPromise = (async () => {
    try {
      const endpoint = fresh ? '/api/snapshot?fresh=1' : '/api/snapshot';
      const data = await fetchJsonWithRetry(endpoint, 3);
      const sheetConfigured = data.sheetConfigured !== false;
      const markets = (Array.isArray(data.markets) ? data.markets : []).map(normalizeAndApplyDisplayShift);
      const results = (Array.isArray(data.results) ? data.results : [])
        .filter((x) => x && x.result_date)
        .sort((a, b) => String(b.result_date || '').localeCompare(String(a.result_date || '')));

      if (sheetConfigured) {
        writeLocalCache(CACHE_MARKETS_KEY, markets);
        writeLocalCache(CACHE_RESULTS_KEY, results);
      } else {
        removeLocalCache(CACHE_MARKETS_KEY);
        removeLocalCache(CACHE_RESULTS_KEY);
      }

      const snapshot = {
        fetchedAt: Date.now(),
        markets,
        results,
        sheetConfigured,
        fromCache: false
      };
      lastSnapshotState = snapshot;
      setServerStatus('online');
      return snapshot;
    } catch (err) {
      console.warn('[Snapshot Fetch Notice]:', err?.message || err);
      const cachedMarkets = readLocalCache(CACHE_MARKETS_KEY);
      const cachedResults = readLocalCache(CACHE_RESULTS_KEY);
      setServerStatus(navigator.onLine ? 'reconnecting' : 'offline');
      return {
        fetchedAt: Date.now(),
        markets:
          Array.isArray(cachedMarkets) && cachedMarkets.length > 0
            ? cachedMarkets.map(normalizeAndApplyDisplayShift)
            : DEFAULT_FALLBACK_MARKETS.map(normalizeAndApplyDisplayShift),
        results: Array.isArray(cachedResults)
          ? cachedResults
              .filter((x) => x && x.result_date)
              .sort((a, b) => String(b.result_date || '').localeCompare(String(a.result_date || '')))
          : [],
        sheetConfigured: Array.isArray(cachedMarkets) && cachedMarkets.length > 0,
        fromCache: true
      };
    }
  })();

  inflightSnapshotPromise = reqPromise;
  try {
    return await reqPromise;
  } finally {
    if (inflightSnapshotPromise === reqPromise) {
      inflightSnapshotPromise = null;
    }
  }
}

export async function fetchMarkets(options = {}) {
  const snap = await fetchLiveSnapshot(options);
  return snap.markets;
}

export async function fetchAllResults(options = {}) {
  const snap = await fetchLiveSnapshot(options);
  return snap.results;
}

export async function fetchDailyResultsForDate(dateIso, options = {}) {
  const normDate = extractIsoDate(dateIso) || formatShiftedDate(dateIso) || dateIso;
  const resultMap = new Map();
  if (!normDate || normDate < DB_START_DATE) return resultMap;

  try {
    const snap = await fetchLiveSnapshot(options);
    for (const item of snap.results) {
      if (extractIsoDate(item.result_date) === normDate && item.market_name) {
        const resStr = extractResultString(item.result ?? item.result_number);
        if (resStr) {
          resultMap.set(item.market_name.trim(), resStr);
        }
      }
    }
  } catch (err) {
    console.warn(`[Daily Results Notice for ${normDate}]:`, err?.message || err);
  }
  return resultMap;
}

export async function fetchMarketHistory(marketName, yearMonth = 'ALL', marketId = null) {
  const all = await fetchAllResults();
  const cleanTarget = String(marketName || '').trim().toLowerCase();
  const isAll = !cleanTarget || cleanTarget === 'all';
  const midStr = marketId ? String(marketId).trim() : '';

  return all
    .filter((item) => {
      if (!item || !item.result_date) return false;
      if (yearMonth !== 'ALL' && /^\d{4}-\d{2}$/.test(yearMonth) && !item.result_date.startsWith(yearMonth)) {
        return false;
      }
      if (isAll) return true;
      if (midStr && item.market_id && String(item.market_id) === midStr) return true;
      return item.market_name && item.market_name.trim().toLowerCase() === cleanTarget;
    })
    .sort((a, b) => String(b.result_date || '').localeCompare(String(a.result_date || '')));
}

// ======================================================
// ADMIN AUTHENTICATION & APPS SCRIPT API CALLS
// ======================================================

async function adminApiFetch(path, options = {}) {
  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers || {})
  };
  if (adminBearerToken) {
    headers.Authorization = `Bearer ${adminBearerToken}`;
  }

  const res = await fetch(path, {
    ...options,
    cache: 'no-store',
    headers
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) {
      adminBearerToken = null;
    }
    const err = new Error(data.error || `Request failed (HTTP ${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export function hasAdminToken() {
  return Boolean(adminBearerToken);
}

export async function getAdminAuthStatus() {
  return adminApiFetch('/api/admin/auth-status');
}

export async function setupAdminPassword(password) {
  const res = await adminApiFetch('/api/admin/setup', {
    method: 'POST',
    body: JSON.stringify({ password })
  });
  adminBearerToken = res.token || null;
  return res;
}

export async function loginAdminPassword(password) {
  const res = await adminApiFetch('/api/admin/login', {
    method: 'POST',
    body: JSON.stringify({ password })
  });
  adminBearerToken = res.token || null;
  return res;
}

export async function logoutAdminSession() {
  try {
    await adminApiFetch('/api/admin/logout', { method: 'POST' });
  } catch {
    // ignore
  } finally {
    adminBearerToken = null;
  }
}

export async function changeAdminPassword(currentPassword, newPassword) {
  return adminApiFetch('/api/admin/change-password', {
    method: 'POST',
    body: JSON.stringify({ currentPassword, newPassword })
  });
}

export async function getAppsScriptConfig() {
  return adminApiFetch('/api/admin/script-config');
}

export async function connectAppsScriptUrl(appsScriptUrl, secret = '') {
  const res = await adminApiFetch('/api/admin/script-config', {
    method: 'POST',
    body: JSON.stringify({ appsScriptUrl, secret })
  });
  invalidateClientSnapshotCache();
  broadcastLocalChange({ eventType: 'SYNC', table: 'all', record: null });
  return res;
}

export async function disconnectAppsScript() {
  const res = await adminApiFetch('/api/admin/script-disconnect', {
    method: 'POST'
  });
  invalidateClientSnapshotCache();
  removeLocalCache(CACHE_MARKETS_KEY);
  removeLocalCache(CACHE_RESULTS_KEY);
  broadcastLocalChange({ eventType: 'SYNC', table: 'all', record: null });
  return res;
}

export async function testAppsScriptConnection() {
  return adminApiFetch('/api/admin/test-script', {
    method: 'POST'
  });
}

export async function executeAutoShiftIST() {
  if (!adminBearerToken) return false;
  try {
    const res = await adminApiFetch('/api/admin/auto-shift', { method: 'POST' });
    if (res.shifted) {
      invalidateClientSnapshotCache();
      broadcastLocalChange({ eventType: 'SYNC', table: 'all', record: null });
    }
    return Boolean(res.shifted);
  } catch (err) {
    console.warn('[Apps Script IST Auto-Shift Notice]:', err?.message || err);
    return false;
  }
}

export async function saveDailyResultRecord(marketName, resultDate, resultNumber, marketId = null) {
  const res = await adminApiFetch('/api/admin/daily-result', {
    method: 'POST',
    body: JSON.stringify({ marketName, resultDate, resultNumber, marketId })
  });
  invalidateClientSnapshotCache();
  broadcastLocalChange({ eventType: 'SYNC', table: 'all', record: null });
  return res;
}

export async function addMarket(market) {
  const res = await adminApiFetch('/api/admin/markets', {
    method: 'POST',
    body: JSON.stringify(market)
  });
  invalidateClientSnapshotCache();
  broadcastLocalChange({ eventType: 'INSERT', table: 'results', record: res.market || null });
  return res.market;
}

export async function updateMarket(id, market) {
  const res = await adminApiFetch(`/api/admin/markets/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(market)
  });
  invalidateClientSnapshotCache();
  broadcastLocalChange({ eventType: 'UPDATE', table: 'results', record: res.market || null });
  return res.market;
}

export async function deleteMarket(id) {
  await adminApiFetch(`/api/admin/markets/${encodeURIComponent(id)}`, {
    method: 'DELETE'
  });
  invalidateClientSnapshotCache();
  broadcastLocalChange({ eventType: 'DELETE', table: 'results', record: { id } });
  return true;
}

export async function seedDefaultMarkets() {
  const res = await adminApiFetch('/api/admin/seed-defaults', {
    method: 'POST'
  });
  invalidateClientSnapshotCache();
  broadcastLocalChange({ eventType: 'SYNC', table: 'results', record: null });
  return res;
}

export async function clearAllHistoricalAndMonthlyResults(resetCurrentNumbers = false) {
  const res = await adminApiFetch('/api/admin/clear-history', {
    method: 'POST',
    body: JSON.stringify({ resetCurrentNumbers: Boolean(resetCurrentNumbers) })
  });
  invalidateClientSnapshotCache();
  broadcastLocalChange({ eventType: 'SYNC', table: 'all', record: null });
  return res;
}
