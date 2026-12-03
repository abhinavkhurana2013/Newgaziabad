/**
 * Results API & Realtime Store (Zero Supabase)
 * Reads and updates live results exclusively through our own backend API (/api/*).
 */

export const DB_START_DATE = '2026-08-10';

let inMemoryAdminToken = '';

let currentServerStatus = 'online'; // 'online' | 'reconnecting' | 'offline'
let serverStatusListeners = [];
let realtimeCallbacks = [];
let eventSource = null;
let reconnectTimer = null;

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

let hasConnectedOnce = false;

function connectEventSource() {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') return;
  if (eventSource) return;

  try {
    eventSource = new EventSource('/api/events');
    eventSource.addEventListener('connected', () => {
      setServerStatus('online');
      if (hasConnectedOnce) {
        notifyRealtimeListeners({ eventType: 'SYNC', table: 'all', record: null });
      }
      hasConnectedOnce = true;
    });
    eventSource.addEventListener('change', (ev) => {
      try {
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
        }, 3000);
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
  const isYellow = Boolean(
    record.highlighted_yellow || record.highlight_yellow || record.is_highlighted
  );

  return {
    ...record,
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

// ======================================================
// PUBLIC READ API CALLS (WITH RETRY & CACHE RESILIENCE)
// ======================================================

const CACHE_MARKETS_KEY = 'ng_cached_markets_v1';
const CACHE_RESULTS_KEY = 'ng_cached_results_v1';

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
    // ignore storage quota errors
  }
}

async function fetchJsonWithRetry(url, retries = 3) {
  let lastErr = null;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const sep = url.includes('?') ? '&' : '?';
      const bustUrl = `${url}${sep}_ts=${Date.now()}`;
      const res = await fetch(bustUrl, { cache: 'no-store' });
      const contentType = res.headers.get('content-type') || '';
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      if (!contentType.includes('application/json')) {
        throw new Error('Non-JSON response received');
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (attempt < retries - 1) {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    }
  }
  throw lastErr || new Error('Request failed');
}

export async function fetchMarkets() {
  try {
    const data = await fetchJsonWithRetry('/api/markets', 3);
    const list = Array.isArray(data.markets) ? data.markets.map(normalizeMarketRecord) : [];
    writeLocalCache(CACHE_MARKETS_KEY, list);
    setServerStatus('online');
    return list;
  } catch (err) {
    console.warn('[API Fetch Markets Notice]:', err?.message || err);
    const cached = readLocalCache(CACHE_MARKETS_KEY);
    if (Array.isArray(cached) && cached.length > 0) {
      setServerStatus(navigator.onLine ? 'reconnecting' : 'offline');
      return cached.map(normalizeMarketRecord);
    }
    setServerStatus(navigator.onLine ? 'reconnecting' : 'offline');
    return DEFAULT_FALLBACK_MARKETS.map(normalizeMarketRecord);
  }
}

export async function fetchAllResults() {
  try {
    const data = await fetchJsonWithRetry('/api/results', 3);
    const list = (Array.isArray(data.results) ? data.results : [])
      .filter((x) => x && x.result_date)
      .sort((a, b) => String(b.result_date || '').localeCompare(String(a.result_date || '')));
    writeLocalCache(CACHE_RESULTS_KEY, list);
    setServerStatus('online');
    return list;
  } catch (err) {
    console.warn('[API Fetch Results Notice]:', err?.message || err);
    const cached = readLocalCache(CACHE_RESULTS_KEY);
    if (Array.isArray(cached)) {
      return cached
        .filter((x) => x && x.result_date)
        .sort((a, b) => String(b.result_date || '').localeCompare(String(a.result_date || '')));
    }
    return [];
  }
}

export async function fetchDailyResultsForDate(dateIso) {
  const normDate = extractIsoDate(dateIso) || formatShiftedDate(dateIso) || dateIso;
  const resultMap = new Map();
  if (!normDate || normDate < DB_START_DATE) return resultMap;

  try {
    const data = await fetchJsonWithRetry(`/api/daily-results?date=${encodeURIComponent(normDate)}`, 2);
    if (data && data.results && typeof data.results === 'object') {
      Object.entries(data.results).forEach(([marketName, val]) => {
        const resStr = extractResultString(val);
        if (marketName && resStr) {
          resultMap.set(marketName, resStr);
        }
      });
    }
  } catch (err) {
    console.warn(`[API Daily Results Notice for ${normDate}]:`, err?.message || err);
  }
  return resultMap;
}

export async function fetchMarketHistory(marketName, yearMonth = 'ALL', marketId = null) {
  const params = new URLSearchParams();
  if (marketName) params.set('market', marketName);
  if (yearMonth) params.set('month', yearMonth);
  if (marketId) params.set('marketId', String(marketId));

  try {
    const data = await fetchJsonWithRetry(`/api/market-history?${params.toString()}`, 2);
    const list = Array.isArray(data.history) ? data.history : [];
    return list
      .filter((x) => x && x.result_date)
      .sort((a, b) => String(b.result_date || '').localeCompare(String(a.result_date || '')));
  } catch (err) {
    console.warn('[API Market History Notice]:', err?.message || err);
    return [];
  }
}

export async function executeAutoShiftIST() {
  // IST rollover is handled authoritatively by the server; no client-side DB writes needed.
  return false;
}

// ======================================================
// ADMIN AUTH & MUTATION API CALLS (USED BY /updateresult)
// ======================================================

function getStoredAdminToken() {
  return inMemoryAdminToken || '';
}

function setStoredAdminToken(token) {
  inMemoryAdminToken = token ? String(token) : '';
}

async function adminFetch(url, options = {}) {
  const token = getStoredAdminToken();
  const headers = {
    'Content-Type': 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    ...(options.headers || {})
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetch(url, {
    ...options,
    headers,
    credentials: 'include',
    cache: 'no-store'
  });

  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json().catch(() => ({})) : {};
  if (!res.ok) {
    if (res.status === 401) {
      setStoredAdminToken('');
    }
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  if (!contentType.includes('application/json')) {
    const err = new Error('Backend API did not return JSON.');
    err.status = 404;
    throw err;
  }
  return data;
}

export async function getAdminAuthStatus() {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await adminFetch('/api/admin/auth-status', { method: 'GET' });
    } catch (err) {
      lastErr = err;
      if (err && err.status === 404) {
        throw err;
      }
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    }
  }
  throw lastErr || new Error('Unable to reach server');
}

export async function setupOwnerAccount(password) {
  const data = await adminFetch('/api/admin/setup', {
    method: 'POST',
    body: JSON.stringify({ password })
  });
  if (data.token) setStoredAdminToken(data.token);
  return data;
}

export async function loginAdmin(password) {
  const data = await adminFetch('/api/admin/login', {
    method: 'POST',
    body: JSON.stringify({ password })
  });
  if (data.token) setStoredAdminToken(data.token);
  return data;
}

export async function logoutAdmin() {
  setStoredAdminToken('');
  return adminFetch('/api/admin/logout', { method: 'POST' });
}

export async function changeAdminPassword(currentPassword, newPassword) {
  return adminFetch('/api/admin/change-password', {
    method: 'POST',
    body: JSON.stringify({ currentPassword, newPassword })
  });
}

export async function addMarket(market) {
  const data = await adminFetch('/api/admin/markets', {
    method: 'POST',
    body: JSON.stringify(market)
  });
  const rec = normalizeMarketRecord(data.market);
  broadcastLocalChange({ eventType: 'INSERT', table: 'results', record: rec });
  broadcastLocalChange({ eventType: 'SYNC', table: 'all_results', record: null });
  return rec;
}

export async function updateMarket(id, market) {
  const data = await adminFetch(`/api/admin/markets/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(market)
  });
  const rec = normalizeMarketRecord(data.market);
  broadcastLocalChange({ eventType: 'UPDATE', table: 'results', record: rec });
  broadcastLocalChange({ eventType: 'SYNC', table: 'all_results', record: null });
  return rec;
}

export async function deleteMarket(id) {
  await adminFetch(`/api/admin/markets/${encodeURIComponent(id)}`, {
    method: 'DELETE'
  });
  broadcastLocalChange({ eventType: 'DELETE', table: 'results', record: { id } });
  return true;
}

export async function saveDailyResultRecord(marketName, resultDate, resultNumber, marketId = null) {
  const data = await adminFetch('/api/admin/daily-result', {
    method: 'POST',
    body: JSON.stringify({
      market_name: marketName,
      result_date: resultDate,
      result_number: resultNumber,
      market_id: marketId
    })
  });
  if (data.market) {
    broadcastLocalChange({
      eventType: 'UPDATE',
      table: 'results',
      record: normalizeMarketRecord(data.market)
    });
  }
  if (data.dailyResult) {
    broadcastLocalChange({
      eventType: 'UPDATE',
      table: 'all_results',
      record: data.dailyResult
    });
  } else {
    broadcastLocalChange({
      eventType: 'DELETE',
      table: 'all_results',
      record: {
        market_id: data.market ? data.market.id : marketId,
        market_name: data.market ? data.market.market_name : marketName,
        result_date: resultDate
      }
    });
  }
  return data;
}

export async function seedDefaultMarkets() {
  const data = await adminFetch('/api/admin/seed-defaults', { method: 'POST' });
  broadcastLocalChange({ eventType: 'UPDATE', table: 'results', record: null });
  return data;
}

export async function clearAllHistoricalAndMonthlyResults(resetCurrentNumbers = false) {
  const data = await adminFetch('/api/admin/reset-history', {
    method: 'POST',
    body: JSON.stringify({ resetCurrentNumbers })
  });
  broadcastLocalChange({ eventType: 'UPDATE', table: 'all_results', record: null });
  return data;
}
