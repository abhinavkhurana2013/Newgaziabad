/**
 * Results API & Firestore Realtime Store (Zero Supabase)
 * Reads live & historical results directly from Firebase Firestore with real-time onSnapshot sync.
 */
import {
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  deleteDoc,
  where,
  writeBatch
} from 'firebase/firestore';
import {
  onAuthStateChanged,
  signInWithPopup,
  signOut
} from 'firebase/auth';
import {
  auth,
  db,
  googleProvider,
  OperationType,
  handleFirestoreError
} from './firebase.ts';

export const DB_START_DATE = '2026-08-10';
const OWNER_EMAIL = 'abhinavkhurana2013@gmail.com';
const VALID_ID_REGEX = /^[a-zA-Z0-9_-]+$/;
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const RESULT_NUM_REGEX = /^\d{1,4}$/;

let currentServerStatus = 'online'; // 'online' | 'reconnecting' | 'offline'
let serverStatusListeners = [];
let realtimeCallbacks = [];
let marketsUnsubscribe = null;
let dailyResultsUnsubscribe = null;
let hasMarketsInitialSnapshot = false;
let hasResultsInitialSnapshot = false;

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

function broadcastLocalChange(payload) {
  if (broadcastChannel) {
    try {
      broadcastChannel.postMessage({ type: 'DATA_CHANGED', payload });
    } catch {
      // ignore
    }
  }
}

function startFirestoreRealtime() {
  if (typeof window === 'undefined') return;

  if (!marketsUnsubscribe) {
    hasMarketsInitialSnapshot = false;
    marketsUnsubscribe = onSnapshot(
      collection(db, 'markets'),
      (snapshot) => {
        setServerStatus('online');
        const items = snapshot.docs.map((d) => ({ ...d.data(), id: d.id }));
        const normalizedList = items.map(normalizeAndApplyDisplayShift);
        writeLocalCache(CACHE_MARKETS_KEY, normalizedList);

        if (!hasMarketsInitialSnapshot) {
          hasMarketsInitialSnapshot = true;
          return;
        }
        notifyRealtimeListeners({ eventType: 'SYNC', table: 'results', record: null });
      },
      (error) => {
        setServerStatus(navigator.onLine ? 'reconnecting' : 'offline');
        handleFirestoreError(error, OperationType.LIST, 'markets');
      }
    );
  }

  if (!dailyResultsUnsubscribe) {
    hasResultsInitialSnapshot = false;
    dailyResultsUnsubscribe = onSnapshot(
      collection(db, 'daily_results'),
      (snapshot) => {
        setServerStatus('online');
        const list = snapshot.docs
          .map((d) => {
            const data = d.data();
            const resNum = extractResultString(data.result_number ?? data.result);
            const normDate = extractIsoDate(data.result_date);
            return {
              ...data,
              id: d.id,
              result_date: normDate,
              result: resNum,
              result_number: resNum
            };
          })
          .filter((x) => x && x.result_date && x.result_number);

        if (!hasResultsInitialSnapshot) {
          hasResultsInitialSnapshot = true;
          return;
        }
        notifyRealtimeListeners({ eventType: 'SYNC', table: 'all_results', record: list.length ? null : null });
      },
      (error) => {
        setServerStatus(navigator.onLine ? 'reconnecting' : 'offline');
        handleFirestoreError(error, OperationType.LIST, 'daily_results');
      }
    );
  }
}

function stopFirestoreRealtime() {
  if (marketsUnsubscribe) {
    marketsUnsubscribe();
    marketsUnsubscribe = null;
  }
  if (dailyResultsUnsubscribe) {
    dailyResultsUnsubscribe();
    dailyResultsUnsubscribe = null;
  }
}

export function onRealtimeChange(callback) {
  if (typeof callback === 'function') {
    realtimeCallbacks.push(callback);
    startFirestoreRealtime();
  }
  return () => {
    realtimeCallbacks = realtimeCallbacks.filter((cb) => cb !== callback);
    if (realtimeCallbacks.length === 0) {
      stopFirestoreRealtime();
    }
  };
}

// ======================================================
// IST DATE & NUMBER FORMATTING HELPERS
// ======================================================

export function formatShiftedDate(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed === '' || trimmed === 'null' || trimmed === 'undefined') return null;
    if (DATE_REGEX.test(trimmed)) return trimmed;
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
    str.toLowerCase() === 'undefined' ||
    str === '--'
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
  if (!dateIso || !DATE_REGEX.test(dateIso)) return dateIso;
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
  if (nameLower.includes('gali')) return 60; // 01:00 AM IST
  if (nameLower.includes('disaw') || nameLower.includes('desaw') || nameLower.includes('deshaw')) return 21; // 12:21 AM IST
  return 0; // 12:00 AM IST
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
      lastShifted === prevIstDateStr
        ? (curToday || '--')
        : (curToday || curYest || '--');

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

// ======================================================
// SCHEMA SANITIZATION HELPERS (MATCHING firebase-blueprint.json)
// ======================================================

function sanitizeValidId(rawId, fallbackPrefix = 'id') {
  const cleaned = String(rawId || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
  if (cleaned && VALID_ID_REGEX.test(cleaned)) {
    return cleaned;
  }
  return `${fallbackPrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function sanitizeOptionalNumberInput(val, emptyToken) {
  if (val === null || val === undefined) return emptyToken;
  const str = String(val).trim();
  if (
    str === '' ||
    str.toUpperCase() === 'XX' ||
    str.toLowerCase() === 'null' ||
    str.toLowerCase() === 'undefined' ||
    str === '--'
  ) {
    return emptyToken;
  }
  if (!RESULT_NUM_REGEX.test(str)) {
    throw new Error('Result number must be digits only (e.g. 05, 42, 00) or left blank / XX.');
  }
  return str;
}

function makeDailyResultDocId(marketId, resultDate) {
  const safeMid = sanitizeValidId(marketId, 'm').slice(0, 80);
  const safeDate = extractIsoDate(resultDate);
  return sanitizeValidId(`dr-${safeMid}-${safeDate}`, 'dr').slice(0, 128);
}

// ======================================================
// PUBLIC READ API CALLS (FIRESTORE + CACHE RESILIENCE)
// ======================================================

const CACHE_MARKETS_KEY = 'ng_cached_markets_v2';
const CACHE_RESULTS_KEY = 'ng_cached_results_v2';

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

async function fetchRawMarketsFromFirestore() {
  try {
    const snap = await getDocs(collection(db, 'markets'));
    return snap.docs.map((d) => ({ ...d.data(), id: d.id }));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'markets');
  }
}

export async function fetchMarkets() {
  try {
    const rawMarkets = await fetchRawMarketsFromFirestore();
    setServerStatus('online');

    if (rawMarkets.length === 0) {
      return DEFAULT_FALLBACK_MARKETS.map(normalizeAndApplyDisplayShift);
    }

    const list = rawMarkets
      .sort((a, b) => parseTimeToMinutes(a.draw_time) - parseTimeToMinutes(b.draw_time))
      .map(normalizeAndApplyDisplayShift);

    writeLocalCache(CACHE_MARKETS_KEY, list);
    return list;
  } catch (err) {
    console.warn('[Firestore Fetch Markets Notice]:', err?.message || err);
    const cached = readLocalCache(CACHE_MARKETS_KEY);
    if (Array.isArray(cached) && cached.length > 0) {
      setServerStatus(navigator.onLine ? 'reconnecting' : 'offline');
      return cached.map(normalizeAndApplyDisplayShift);
    }
    setServerStatus(navigator.onLine ? 'reconnecting' : 'offline');
    return DEFAULT_FALLBACK_MARKETS.map(normalizeAndApplyDisplayShift);
  }
}

export async function fetchAllResults() {
  try {
    const [resultsSnap, rawMarkets] = await Promise.all([
      getDocs(collection(db, 'daily_results')).catch((err) => {
        handleFirestoreError(err, OperationType.LIST, 'daily_results');
      }),
      fetchRawMarketsFromFirestore()
    ]);

    const { istDateStr, prevIstDateStr } = getISTDateTime();
    const mergedMap = new Map();

    for (const d of resultsSnap.docs) {
      const item = d.data();
      const normDate = extractIsoDate(item.result_date);
      const resStr = extractResultString(item.result_number ?? item.result);
      if (!normDate || normDate < DB_START_DATE || !item.market_name || !resStr) continue;
      const key = `${item.market_name.trim().toLowerCase()}|${normDate}`;
      mergedMap.set(key, {
        ...item,
        id: d.id,
        market_name: item.market_name.trim(),
        result_date: normDate,
        result: resStr,
        result_number: resStr
      });
    }

    const displayMarkets = rawMarkets.map(normalizeAndApplyDisplayShift);
    for (const m of displayMarkets) {
      const nameClean = (m.market_name || '').trim();
      if (!nameClean) continue;

      if (m._virtualRolledFromDate && m._virtualRolledTodayVal && m._virtualRolledFromDate >= DB_START_DATE) {
        const keyRolled = `${nameClean.toLowerCase()}|${m._virtualRolledFromDate}`;
        if (!mergedMap.has(keyRolled)) {
          mergedMap.set(keyRolled, {
            id: `live-rolled-${m.id}`,
            market_id: m.id,
            market_name: nameClean,
            result_date: m._virtualRolledFromDate,
            result: m._virtualRolledTodayVal,
            result_number: m._virtualRolledTodayVal,
            draw_time: m.draw_time || ''
          });
        }
      }

      const todayRes = extractResultString(m.today_number);
      const yestRes = extractResultString(m.yesterday_number);

      if (todayRes && istDateStr >= DB_START_DATE) {
        const keyToday = `${nameClean.toLowerCase()}|${istDateStr}`;
        if (!mergedMap.has(keyToday)) {
          mergedMap.set(keyToday, {
            id: `live-today-${m.id}`,
            market_id: m.id,
            market_name: nameClean,
            result_date: istDateStr,
            result: todayRes,
            result_number: todayRes,
            draw_time: m.draw_time || ''
          });
        }
      }

      if (yestRes && prevIstDateStr >= DB_START_DATE) {
        const keyYest = `${nameClean.toLowerCase()}|${prevIstDateStr}`;
        if (!mergedMap.has(keyYest)) {
          mergedMap.set(keyYest, {
            id: `live-yest-${m.id}`,
            market_id: m.id,
            market_name: nameClean,
            result_date: prevIstDateStr,
            result: yestRes,
            result_number: yestRes,
            draw_time: m.draw_time || ''
          });
        }
      }
    }

    const list = Array.from(mergedMap.values()).sort((a, b) =>
      String(b.result_date || '').localeCompare(String(a.result_date || ''))
    );
    writeLocalCache(CACHE_RESULTS_KEY, list);
    setServerStatus('online');
    return list;
  } catch (err) {
    console.warn('[Firestore Fetch Results Notice]:', err?.message || err);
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
    const q = query(collection(db, 'daily_results'), where('result_date', '==', normDate));
    const [snap, rawMarkets] = await Promise.all([
      getDocs(q).catch((err) => {
        handleFirestoreError(err, OperationType.LIST, 'daily_results');
      }),
      fetchRawMarketsFromFirestore().catch(() => [])
    ]);

    const seenLower = new Set();
    for (const d of snap.docs) {
      const item = d.data();
      const resStr = extractResultString(item.result_number ?? item.result);
      if (item.market_name && resStr) {
        const cleanName = item.market_name.trim();
        resultMap.set(cleanName, resStr);
        seenLower.add(cleanName.toLowerCase());
      }
    }

    const { istDateStr, prevIstDateStr } = getISTDateTime();
    if (normDate === istDateStr || normDate === prevIstDateStr) {
      for (const rawM of rawMarkets) {
        const m = normalizeAndApplyDisplayShift(rawM);
        const val = normDate === istDateStr ? extractResultString(m.today_number) : extractResultString(m.yesterday_number);
        if (m.market_name && val) {
          const cleanName = m.market_name.trim();
          if (!seenLower.has(cleanName.toLowerCase())) {
            resultMap.set(cleanName, val);
            seenLower.add(cleanName.toLowerCase());
          }
        }
      }
    }
  } catch (err) {
    console.warn(`[Firestore Daily Results Notice for ${normDate}]:`, err?.message || err);
  }
  return resultMap;
}

export async function fetchMarketHistory(marketName, yearMonth = 'ALL', marketId = null) {
  try {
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
  } catch (err) {
    console.warn('[Firestore Market History Notice]:', err?.message || err);
    return [];
  }
}

// ======================================================
// IST AUTO-SHIFT (WRITES ONLY WHEN ADMIN IS AUTHENTICATED)
// ======================================================

async function isCurrentUserVerifiedAdmin() {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return false;
  if ((user.email || '').trim().toLowerCase() === OWNER_EMAIL) return true;
  try {
    const adminSnap = await getDoc(doc(db, 'admins', user.uid));
    return adminSnap.exists() && adminSnap.data()?.role === 'admin';
  } catch {
    return false;
  }
}

export async function executeAutoShiftIST() {
  try {
    const canWrite = await isCurrentUserVerifiedAdmin();
    if (!canWrite) return false;

    const rawMarkets = await fetchRawMarketsFromFirestore();
    if (rawMarkets.length === 0) return false;

    const { istDateStr, prevIstDateStr, istMinutes } = getISTDateTime();
    const batch = writeBatch(db);
    let changedCount = 0;

    for (const m of rawMarkets) {
      const targetShiftMinutes = getTargetShiftMinutesForMarket(m.market_name);
      const lastShifted = formatShiftedDate(m.last_shifted_date);
      if (istMinutes >= targetShiftMinutes && lastShifted !== istDateStr) {
        const curToday = extractResultString(m.today_number);
        const curYest = extractResultString(m.yesterday_number);
        const newYest = curToday || curYest || '--';

        if (curToday && prevIstDateStr >= DB_START_DATE) {
          const drId = makeDailyResultDocId(m.id, prevIstDateStr);
          const drRef = doc(db, 'daily_results', drId);
          const drSnap = await getDoc(drRef);
          if (drSnap.exists()) {
            batch.update(drRef, {
              result_number: curToday.slice(0, 4),
              draw_time: String(m.draw_time || '').slice(0, 30),
              updatedAt: serverTimestamp()
            });
          } else {
            batch.set(drRef, {
              id: drId,
              market_id: sanitizeValidId(m.id, 'm'),
              market_name: String(m.market_name || '').trim().slice(0, 80),
              result_date: prevIstDateStr,
              result_number: curToday.slice(0, 4),
              draw_time: String(m.draw_time || '').slice(0, 30),
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp()
            });
          }
        }

        batch.update(doc(db, 'markets', m.id), {
          today_number: 'XX',
          yesterday_number: newYest.slice(0, 8),
          last_shifted_date: istDateStr,
          updatedAt: serverTimestamp()
        });
        changedCount += 1;
      }
    }

    if (changedCount > 0) {
      await batch.commit();
      broadcastLocalChange({ eventType: 'SYNC', table: 'results', record: null });
      return true;
    }
    return false;
  } catch (err) {
    console.warn('[IST Auto-Shift Notice]:', err?.message || err);
    return false;
  }
}

// ======================================================
// FIREBASE ADMIN AUTH & PASSCODE HELPERS
// ======================================================

const SESSION_UNLOCK_KEY = 'ng_admin_passcode_unlocked_uid';

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function generateSaltHex(byteLen = 16) {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function hashPasscode(password, salt) {
  return sha256Hex(`${salt}:${password}:ng-results-v1`);
}

function isPasscodeSessionUnlocked(uid) {
  try {
    if (typeof sessionStorage === 'undefined') return false;
    return sessionStorage.getItem(SESSION_UNLOCK_KEY) === uid;
  } catch {
    return false;
  }
}

function setPasscodeSessionUnlocked(uid) {
  try {
    if (typeof sessionStorage === 'undefined') return;
    if (uid) sessionStorage.setItem(SESSION_UNLOCK_KEY, uid);
    else sessionStorage.removeItem(SESSION_UNLOCK_KEY);
  } catch {
    // ignore
  }
}

export function observeAdminAuthState(callback) {
  return onAuthStateChanged(auth, callback);
}

export async function signInWithAdminGoogle() {
  try {
    const result = await signInWithPopup(auth, googleProvider);
    return result.user;
  } catch (err) {
    if (err?.code === 'auth/popup-blocked') {
      throw new Error('Popup was blocked by your browser. Please allow popups for this site and try Google Sign-In again.');
    }
    if (err?.code === 'auth/popup-closed-by-user') {
      throw new Error('Google Sign-In window was closed before completing login.');
    }
    throw err;
  }
}

export async function getAdminAuthStatus() {
  const user = auth.currentUser;
  if (!user) {
    return {
      googleSignedIn: false,
      authorizedAdmin: false,
      authenticated: false,
      setupRequired: false,
      email: ''
    };
  }

  const authorizedAdmin = await isCurrentUserVerifiedAdmin();
  if (!authorizedAdmin) {
    return {
      googleSignedIn: true,
      authorizedAdmin: false,
      authenticated: false,
      setupRequired: false,
      email: user.email || ''
    };
  }

  try {
    const passcodeSnap = await getDoc(doc(db, 'admin_settings', 'passcode'));
    const hasPasscode = passcodeSnap.exists();
    const unlocked = hasPasscode ? isPasscodeSessionUnlocked(user.uid) : false;

    return {
      googleSignedIn: true,
      authorizedAdmin: true,
      authenticated: unlocked,
      setupRequired: !hasPasscode,
      envManaged: false,
      email: user.email || OWNER_EMAIL
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, 'admin_settings/passcode');
  }
}

export async function setupOwnerAccount(password) {
  const user = auth.currentUser;
  if (!user || !(await isCurrentUserVerifiedAdmin())) {
    throw new Error('Please sign in with the authorized owner Google account first.');
  }
  const cleanPwd = String(password || '').trim();
  if (cleanPwd.length < 6 || cleanPwd.length > 128) {
    throw new Error('Password must be between 6 and 128 characters.');
  }

  const settingRef = doc(db, 'admin_settings', 'passcode');
  const existing = await getDoc(settingRef).catch((err) => {
    handleFirestoreError(err, OperationType.GET, 'admin_settings/passcode');
  });

  if (existing.exists()) {
    throw new Error('Admin password is already set. Enter your password to unlock.');
  }

  const salt = generateSaltHex(16);
  const passwordHash = await hashPasscode(cleanPwd, salt);

  try {
    await setDoc(settingRef, {
      salt,
      passwordHash,
      updatedByUid: user.uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, 'admin_settings/passcode');
  }

  setPasscodeSessionUnlocked(user.uid);
  return { ok: true, email: user.email || OWNER_EMAIL };
}

export async function loginAdmin(password) {
  const user = auth.currentUser;
  if (!user || !(await isCurrentUserVerifiedAdmin())) {
    throw new Error('Please sign in with the authorized owner Google account first.');
  }
  const cleanPwd = String(password || '').trim();
  if (!cleanPwd) {
    throw new Error('Please enter your password.');
  }

  const settingRef = doc(db, 'admin_settings', 'passcode');
  const snap = await getDoc(settingRef).catch((err) => {
    handleFirestoreError(err, OperationType.GET, 'admin_settings/passcode');
  });

  if (!snap.exists()) {
    throw new Error('Admin password setup is required first.');
  }

  const data = snap.data();
  const candidateHash = await hashPasscode(cleanPwd, data.salt);
  if (candidateHash !== data.passwordHash) {
    throw new Error('Incorrect password.');
  }

  setPasscodeSessionUnlocked(user.uid);
  return { ok: true, email: user.email || OWNER_EMAIL };
}

export async function logoutAdmin() {
  setPasscodeSessionUnlocked('');
  await signOut(auth);
  return { ok: true };
}

export async function changeAdminPassword(currentPassword, newPassword) {
  const user = auth.currentUser;
  if (!user || !(await isCurrentUserVerifiedAdmin())) {
    throw new Error('Unauthorized: Please sign in as owner.');
  }
  const cleanCur = String(currentPassword || '').trim();
  const cleanNew = String(newPassword || '').trim();
  if (cleanNew.length < 6 || cleanNew.length > 128) {
    throw new Error('New password must be between 6 and 128 characters.');
  }

  const settingRef = doc(db, 'admin_settings', 'passcode');
  const snap = await getDoc(settingRef).catch((err) => {
    handleFirestoreError(err, OperationType.GET, 'admin_settings/passcode');
  });
  if (!snap.exists()) {
    throw new Error('Passcode not initialized.');
  }

  const data = snap.data();
  const currentHash = await hashPasscode(cleanCur, data.salt);
  if (currentHash !== data.passwordHash) {
    throw new Error('Current password is incorrect.');
  }

  const nextSalt = generateSaltHex(16);
  const nextHash = await hashPasscode(cleanNew, nextSalt);
  try {
    await updateDoc(settingRef, {
      salt: nextSalt,
      passwordHash: nextHash,
      updatedByUid: user.uid,
      updatedAt: serverTimestamp()
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, 'admin_settings/passcode');
  }
  return { ok: true };
}

// ======================================================
// FIRESTORE ADMIN MUTATIONS (STRICT SCHEMA ENFORCEMENT)
// ======================================================

async function upsertDailyResultDoc({ marketId, marketName, resultDate, resultNumber, drawTime }) {
  const cleanDate = extractIsoDate(resultDate);
  const safeMid = sanitizeValidId(marketId, 'm');
  const docId = makeDailyResultDocId(safeMid, cleanDate);
  const docRef = doc(db, 'daily_results', docId);
  const cleanName = String(marketName || '').trim().slice(0, 80);
  const cleanNum = String(resultNumber || '').trim().slice(0, 4);
  const cleanDraw = String(drawTime || '').trim().slice(0, 30);

  if (!cleanName || !cleanDate || !RESULT_NUM_REGEX.test(cleanNum)) return null;

  const existingSnap = await getDoc(docRef).catch((err) => {
    handleFirestoreError(err, OperationType.GET, `daily_results/${docId}`);
  });

  if (existingSnap.exists()) {
    try {
      await updateDoc(docRef, {
        market_id: safeMid,
        market_name: cleanName,
        result_date: cleanDate,
        result_number: cleanNum,
        draw_time: cleanDraw,
        updatedAt: serverTimestamp()
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `daily_results/${docId}`);
    }
  } else {
    try {
      await setDoc(docRef, {
        id: docId,
        market_id: safeMid,
        market_name: cleanName,
        result_date: cleanDate,
        result_number: cleanNum,
        draw_time: cleanDraw,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `daily_results/${docId}`);
    }
  }

  return {
    id: docId,
    market_id: safeMid,
    market_name: cleanName,
    result_date: cleanDate,
    result: cleanNum,
    result_number: cleanNum,
    draw_time: cleanDraw
  };
}

async function deleteDailyResultsMatching(marketNames, resultDate, marketId = null) {
  const cleanDate = extractIsoDate(resultDate);
  if (!cleanDate) return;
  const nameSet = new Set(
    (Array.isArray(marketNames) ? marketNames : [marketNames])
      .filter((n) => typeof n === 'string' && n.trim().length > 0)
      .map((n) => n.trim().toLowerCase())
  );

  const q = query(collection(db, 'daily_results'), where('result_date', '==', cleanDate));
  const snap = await getDocs(q).catch((err) => {
    handleFirestoreError(err, OperationType.LIST, 'daily_results');
  });

  const batch = writeBatch(db);
  let deletions = 0;
  for (const d of snap.docs) {
    const item = d.data();
    const matchesId = marketId && item.market_id && String(item.market_id) === String(marketId);
    const matchesName = item.market_name && nameSet.has(item.market_name.trim().toLowerCase());
    if (matchesId || matchesName) {
      batch.delete(d.ref);
      deletions += 1;
    }
  }
  if (deletions > 0) {
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, 'daily_results');
    }
  }
}

export async function seedDefaultMarketsIfEmpty() {
  if (!(await isCurrentUserVerifiedAdmin())) return { ok: false, addedCount: 0 };
  const raw = await fetchRawMarketsFromFirestore();
  if (raw.length > 0) return { ok: true, addedCount: 0 };
  return seedDefaultMarkets();
}

export async function seedDefaultMarkets() {
  if (!(await isCurrentUserVerifiedAdmin())) {
    throw new Error('Unauthorized: Please sign in as owner.');
  }

  const raw = await fetchRawMarketsFromFirestore();
  const existingNames = new Set(raw.map((m) => String(m.market_name || '').trim().toLowerCase()));
  const { istDateStr } = getISTDateTime();

  const batch = writeBatch(db);
  let addedCount = 0;

  for (const def of DEFAULT_FALLBACK_MARKETS) {
    const nameLower = def.market_name.trim().toLowerCase();
    if (!existingNames.has(nameLower)) {
      const marketId = sanitizeValidId(def.id, 'm');
      batch.set(doc(db, 'markets', marketId), {
        id: marketId,
        market_name: def.market_name.slice(0, 80),
        today_number: 'XX',
        yesterday_number: '--',
        draw_time: def.draw_time.slice(0, 30),
        status: def.status === 'Hidden' ? 'Hidden' : 'Active',
        highlighted_yellow: Boolean(def.highlighted_yellow),
        last_shifted_date: istDateStr,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
      addedCount += 1;
    }
  }

  if (addedCount > 0) {
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'markets');
    }
    broadcastLocalChange({ eventType: 'SYNC', table: 'results', record: null });
  }

  return { ok: true, addedCount };
}

export async function addMarket(market) {
  if (!(await isCurrentUserVerifiedAdmin())) {
    throw new Error('Unauthorized: Please sign in as owner.');
  }

  const marketName = String(market?.market_name || '').trim().slice(0, 80);
  if (!marketName) {
    throw new Error('Market name is required.');
  }

  const todayVal = sanitizeOptionalNumberInput(market?.today_number ?? market?.first_number, 'XX');
  const yesterdayVal = sanitizeOptionalNumberInput(market?.yesterday_number ?? market?.second_number, '--');
  const drawTime = (String(market?.draw_time || '').trim() || '12:00 PM').slice(0, 30);
  const status = market?.status === 'Hidden' ? 'Hidden' : 'Active';
  const highlightedYellow = Boolean(
    market?.highlighted_yellow ?? market?.highlight_yellow ?? market?.is_highlighted
  );
  const { istDateStr, prevIstDateStr } = getISTDateTime();

  const existingMarkets = await fetchRawMarketsFromFirestore();
  if (existingMarkets.some((m) => String(m.market_name || '').trim().toLowerCase() === marketName.toLowerCase())) {
    throw new Error(`Market "${marketName}" already exists.`);
  }

  const marketId = sanitizeValidId(`m-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, 'm');
  const docPayload = {
    id: marketId,
    market_name: marketName,
    today_number: todayVal,
    yesterday_number: yesterdayVal,
    draw_time: drawTime,
    status,
    highlighted_yellow: highlightedYellow,
    last_shifted_date: istDateStr,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  };

  try {
    await setDoc(doc(db, 'markets', marketId), docPayload);
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `markets/${marketId}`);
  }

  if (todayVal !== 'XX' && RESULT_NUM_REGEX.test(todayVal)) {
    await upsertDailyResultDoc({
      marketId,
      marketName,
      resultDate: istDateStr,
      resultNumber: todayVal,
      drawTime
    });
  }
  if (yesterdayVal !== '--' && RESULT_NUM_REGEX.test(yesterdayVal)) {
    await upsertDailyResultDoc({
      marketId,
      marketName,
      resultDate: prevIstDateStr,
      resultNumber: yesterdayVal,
      drawTime
    });
  }

  const rec = normalizeMarketRecord({
    ...docPayload,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  broadcastLocalChange({ eventType: 'INSERT', table: 'results', record: rec });
  broadcastLocalChange({ eventType: 'SYNC', table: 'all_results', record: null });
  return rec;
}

export async function updateMarket(id, market) {
  if (!(await isCurrentUserVerifiedAdmin())) {
    throw new Error('Unauthorized: Please sign in as owner.');
  }

  const safeId = sanitizeValidId(id, 'm');
  const marketName = String(market?.market_name || '').trim().slice(0, 80);
  if (!marketName) {
    throw new Error('Market name is required.');
  }

  const todayVal = sanitizeOptionalNumberInput(market?.today_number ?? market?.first_number, 'XX');
  const yesterdayVal = sanitizeOptionalNumberInput(market?.yesterday_number ?? market?.second_number, '--');
  const drawTime = (String(market?.draw_time || '').trim() || '12:00 PM').slice(0, 30);
  const status = market?.status === 'Hidden' ? 'Hidden' : 'Active';
  const highlightedYellow = Boolean(
    market?.highlighted_yellow ?? market?.highlight_yellow ?? market?.is_highlighted
  );
  const { istDateStr, prevIstDateStr } = getISTDateTime();

  const docRef = doc(db, 'markets', safeId);
  const existingSnap = await getDoc(docRef).catch((err) => {
    handleFirestoreError(err, OperationType.GET, `markets/${safeId}`);
  });

  const prevName = existingSnap.exists() ? String(existingSnap.data().market_name || '').trim() : marketName;
  const shiftedDate =
    (existingSnap.exists() ? formatShiftedDate(existingSnap.data().last_shifted_date) : null) ||
    istDateStr;

  if (existingSnap.exists()) {
    try {
      await updateDoc(docRef, {
        market_name: marketName,
        today_number: todayVal,
        yesterday_number: yesterdayVal,
        draw_time: drawTime,
        status,
        highlighted_yellow: highlightedYellow,
        last_shifted_date: shiftedDate,
        updatedAt: serverTimestamp()
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `markets/${safeId}`);
    }
  } else {
    try {
      await setDoc(docRef, {
        id: safeId,
        market_name: marketName,
        today_number: todayVal,
        yesterday_number: yesterdayVal,
        draw_time: drawTime,
        status,
        highlighted_yellow: highlightedYellow,
        last_shifted_date: shiftedDate,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `markets/${safeId}`);
    }
  }

  // Propagate rename across historical daily_results
  if (prevName && prevName.toLowerCase() !== marketName.toLowerCase()) {
    const allDailySnap = await getDocs(collection(db, 'daily_results')).catch((err) => {
      handleFirestoreError(err, OperationType.LIST, 'daily_results');
    });
    const renameBatch = writeBatch(db);
    let renameCount = 0;
    for (const d of allDailySnap.docs) {
      const item = d.data();
      const matchesId = item.market_id && String(item.market_id) === safeId;
      const matchesOldName = item.market_name && item.market_name.trim().toLowerCase() === prevName.toLowerCase();
      if (matchesId || matchesOldName) {
        renameBatch.update(d.ref, {
          market_id: safeId,
          market_name: marketName,
          result_date: extractIsoDate(item.result_date),
          result_number: String(item.result_number || ''),
          draw_time: drawTime,
          updatedAt: serverTimestamp()
        });
        renameCount += 1;
      }
    }
    if (renameCount > 0) {
      try {
        await renameBatch.commit();
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, 'daily_results');
      }
    }
  }

  if (todayVal !== 'XX' && RESULT_NUM_REGEX.test(todayVal)) {
    await upsertDailyResultDoc({
      marketId: safeId,
      marketName,
      resultDate: istDateStr,
      resultNumber: todayVal,
      drawTime
    });
  } else {
    await deleteDailyResultsMatching([prevName, marketName], istDateStr, safeId);
  }

  if (yesterdayVal !== '--' && RESULT_NUM_REGEX.test(yesterdayVal)) {
    await upsertDailyResultDoc({
      marketId: safeId,
      marketName,
      resultDate: prevIstDateStr,
      resultNumber: yesterdayVal,
      drawTime
    });
  } else {
    await deleteDailyResultsMatching([prevName, marketName], prevIstDateStr, safeId);
  }

  const rec = normalizeMarketRecord({
    id: safeId,
    market_name: marketName,
    today_number: todayVal,
    yesterday_number: yesterdayVal,
    draw_time: drawTime,
    status,
    highlighted_yellow: highlightedYellow,
    last_shifted_date: shiftedDate
  });
  broadcastLocalChange({ eventType: 'UPDATE', table: 'results', record: rec });
  broadcastLocalChange({ eventType: 'SYNC', table: 'all_results', record: null });
  return rec;
}

export async function deleteMarket(id) {
  if (!(await isCurrentUserVerifiedAdmin())) {
    throw new Error('Unauthorized: Please sign in as owner.');
  }
  const safeId = sanitizeValidId(id, 'm');
  try {
    await deleteDoc(doc(db, 'markets', safeId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `markets/${safeId}`);
  }
  broadcastLocalChange({ eventType: 'DELETE', table: 'results', record: { id: safeId } });
  return true;
}

export async function saveDailyResultRecord(marketName, resultDate, resultNumber, marketId = null) {
  if (!(await isCurrentUserVerifiedAdmin())) {
    throw new Error('Unauthorized: Please sign in as owner.');
  }

  const cleanMarketName = String(marketName || '').trim().slice(0, 80);
  const cleanDate = extractIsoDate(resultDate);
  if (!cleanMarketName || !cleanDate || !DATE_REGEX.test(cleanDate)) {
    throw new Error('Market name and valid YYYY-MM-DD date are required.');
  }
  if (cleanDate < DB_START_DATE) {
    throw new Error(`Date must be on or after ${DB_START_DATE}.`);
  }

  const cleanNum = sanitizeOptionalNumberInput(resultNumber, '');
  const rawMarkets = await fetchRawMarketsFromFirestore();
  const matchedMarket = rawMarkets.find(
    (m) =>
      (marketId && String(m.id) === String(marketId)) ||
      (m.market_name && m.market_name.trim().toLowerCase() === cleanMarketName.toLowerCase())
  );

  const resolvedMarketId = matchedMarket ? sanitizeValidId(matchedMarket.id, 'm') : sanitizeValidId(marketId || cleanMarketName.toLowerCase(), 'm');
  const resolvedMarketName = matchedMarket ? matchedMarket.market_name.trim() : cleanMarketName;
  const resolvedDrawTime = matchedMarket ? String(matchedMarket.draw_time || '').trim() : '';

  let savedDaily = null;
  if (cleanNum) {
    await deleteDailyResultsMatching([cleanMarketName, resolvedMarketName], cleanDate, resolvedMarketId);
    savedDaily = await upsertDailyResultDoc({
      marketId: resolvedMarketId,
      marketName: resolvedMarketName,
      resultDate: cleanDate,
      resultNumber: cleanNum,
      drawTime: resolvedDrawTime
    });
  } else {
    await deleteDailyResultsMatching([cleanMarketName, resolvedMarketName], cleanDate, resolvedMarketId);
  }

  const { istDateStr, prevIstDateStr } = getISTDateTime();
  let updatedMarket = null;

  if (matchedMarket) {
    if (cleanDate === istDateStr) {
      const nextToday = cleanNum || 'XX';
      try {
        await updateDoc(doc(db, 'markets', matchedMarket.id), {
          today_number: nextToday,
          last_shifted_date: istDateStr,
          updatedAt: serverTimestamp()
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `markets/${matchedMarket.id}`);
      }
      updatedMarket = normalizeMarketRecord({
        ...matchedMarket,
        today_number: nextToday,
        last_shifted_date: istDateStr
      });
    } else if (cleanDate === prevIstDateStr) {
      const nextYest = cleanNum || '--';
      try {
        await updateDoc(doc(db, 'markets', matchedMarket.id), {
          yesterday_number: nextYest,
          updatedAt: serverTimestamp()
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `markets/${matchedMarket.id}`);
      }
      updatedMarket = normalizeMarketRecord({
        ...matchedMarket,
        yesterday_number: nextYest
      });
    }
  }

  if (updatedMarket) {
    broadcastLocalChange({
      eventType: 'UPDATE',
      table: 'results',
      record: updatedMarket
    });
  }
  if (savedDaily) {
    broadcastLocalChange({
      eventType: 'UPDATE',
      table: 'all_results',
      record: savedDaily
    });
  } else {
    broadcastLocalChange({
      eventType: 'DELETE',
      table: 'all_results',
      record: {
        market_id: resolvedMarketId,
        market_name: resolvedMarketName,
        result_date: cleanDate
      }
    });
  }

  return { ok: true, dailyResult: savedDaily, market: updatedMarket };
}

export async function clearAllHistoricalAndMonthlyResults(resetCurrentNumbers = false) {
  if (!(await isCurrentUserVerifiedAdmin())) {
    throw new Error('Unauthorized: Please sign in as owner.');
  }

  const snap = await getDocs(collection(db, 'daily_results')).catch((err) => {
    handleFirestoreError(err, OperationType.LIST, 'daily_results');
  });

  // Firestore batches support up to 500 operations per commit
  const docs = snap.docs;
  for (let i = 0; i < docs.length; i += 400) {
    const chunk = docs.slice(i, i + 400);
    const batch = writeBatch(db);
    for (const d of chunk) {
      batch.delete(d.ref);
    }
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, 'daily_results');
    }
  }

  if (resetCurrentNumbers) {
    const rawMarkets = await fetchRawMarketsFromFirestore();
    const { istDateStr } = getISTDateTime();
    for (let i = 0; i < rawMarkets.length; i += 400) {
      const chunk = rawMarkets.slice(i, i + 400);
      const batch = writeBatch(db);
      for (const m of chunk) {
        batch.update(doc(db, 'markets', m.id), {
          today_number: 'XX',
          yesterday_number: '--',
          last_shifted_date: formatShiftedDate(m.last_shifted_date) || istDateStr,
          updatedAt: serverTimestamp()
        });
      }
      try {
        await batch.commit();
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, 'markets');
      }
    }
  }

  broadcastLocalChange({ eventType: 'SYNC', table: 'all_results', record: null });
  if (resetCurrentNumbers) {
    broadcastLocalChange({ eventType: 'SYNC', table: 'results', record: null });
  }
  return { ok: true };
}
