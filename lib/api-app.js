import express from 'express';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createClient } from '@supabase/supabase-js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const IS_VERCEL = process.env.VERCEL === '1' || Boolean(process.env.VERCEL_ENV);
const DB_START_DATE = '2026-08-10';
const BUNDLED_DATA_DIR = path.resolve(ROOT_DIR, 'data');

function resolveWritableDataDir() {
  if (!IS_VERCEL) {
    try {
      if (!fs.existsSync(BUNDLED_DATA_DIR)) {
        fs.mkdirSync(BUNDLED_DATA_DIR, { recursive: true, mode: 0o700 });
      }
      fs.accessSync(BUNDLED_DATA_DIR, fs.constants.W_OK);
      return BUNDLED_DATA_DIR;
    } catch {
      // Fallback below
    }
  }
  const tmpDir = path.join(os.tmpdir(), 'ng-results-data');
  try {
    if (!fs.existsSync(tmpDir)) {
      fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
    }
  } catch {
    // Ignore tmp creation errors
  }
  return tmpDir;
}

const DATA_DIR = resolveWritableDataDir();
const RESULTS_DB_FILE = path.join(DATA_DIR, 'results-db.json');
const ADMIN_AUTH_FILE = path.join(DATA_DIR, 'admin-auth.json');

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  }
}

function atomicWriteJson(filePath, data, mode = 0o600) {
  ensureDataDir();
  const tmpPath = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode });
  fs.renameSync(tmpPath, filePath);
}

// ======================================================
// SUPABASE CLIENT CONFIGURATION (SERVER-SIDE ONLY)
// ======================================================

function stripSurroundingQuotes(raw) {
  let s = String(raw || '').trim();
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function validateSupabaseUrl(rawUrl) {
  const trimmed = stripSurroundingQuotes(rawUrl);
  if (!trimmed) return '';
  // Allow bare Supabase project ref (e.g. "jdwnfnrtpuugulimqvcw")
  if (/^[a-z0-9]{15,32}$/i.test(trimmed)) {
    return `https://${trimmed.toLowerCase()}.supabase.co`;
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

let cachedSupabaseClient = null;
let cachedSupabaseKeySignature = '';

function getSupabaseConfig() {
  const rawUrl =
    process.env.SUPABASE_URL ||
    process.env.VITE_SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    process.env.SUPABASE_PROJECT_URL ||
    process.env.SUPABASE_API_URL ||
    process.env.SUPABASE_PROJECT_ID ||
    '';
  const url = validateSupabaseUrl(rawUrl);
  const serviceKey = stripSurroundingQuotes(
    process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || ''
  );
  const anonKey = stripSurroundingQuotes(
    process.env.SUPABASE_ANON_KEY ||
      process.env.SUPABASE_PUBLISHABLE_KEY ||
      process.env.SUPABASE_KEY ||
      process.env.SUPABASE_API_KEY ||
      process.env.SUPABASE_PUBLIC_KEY ||
      process.env.VITE_SUPABASE_ANON_KEY ||
      process.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY ||
      ''
  );
  const key = serviceKey || anonKey;
  return {
    configured: Boolean(url && key),
    url,
    key,
    hasUrl: Boolean(url),
    hasKey: Boolean(key),
    hasServiceRole: Boolean(serviceKey)
  };
}

function getSupabaseClient() {
  const cfg = getSupabaseConfig();
  if (!cfg.configured) return null;
  const sig = `${cfg.url}|${cfg.key}`;
  if (!cachedSupabaseClient || cachedSupabaseKeySignature !== sig) {
    cachedSupabaseClient = createClient(cfg.url, cfg.key, {
      auth: { persistSession: false, autoRefreshToken: false }
    });
    cachedSupabaseKeySignature = sig;
  }
  return cachedSupabaseClient;
}

// ======================================================
// ADMIN PASSWORD AUTHENTICATION (STATELESS HMAC BEARER)
// ======================================================

const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const EPHEMERAL_FALLBACK_SECRET = crypto.randomBytes(32).toString('hex');
const revokedTokenIds = new Set();

function readSavedAdminAuth() {
  try {
    if (!fs.existsSync(ADMIN_AUTH_FILE)) return null;
    const raw = fs.readFileSync(ADMIN_AUTH_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && parsed.passwordHash && parsed.salt) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function getTokenSigningKey() {
  const explicitSecret = stripSurroundingQuotes(process.env.ADMIN_SESSION_SECRET || '');
  if (explicitSecret) {
    return crypto.createHash('sha256').update(`session:${explicitSecret}`).digest();
  }
  const envPwd = stripSurroundingQuotes(process.env.ADMIN_PASSWORD || '');
  if (envPwd) {
    return crypto.createHash('sha256').update(`admin-pwd-key:${envPwd}`).digest();
  }
  const savedAuth = readSavedAdminAuth();
  if (savedAuth?.passwordHash && savedAuth?.salt) {
    return crypto
      .createHash('sha256')
      .update(`saved-hash:${savedAuth.passwordHash}:${savedAuth.salt}`)
      .digest();
  }
  return crypto.createHash('sha256').update(EPHEMERAL_FALLBACK_SECRET).digest();
}

function hashPasswordScrypt(password, salt) {
  return crypto.scryptSync(String(password), String(salt), 64).toString('hex');
}

function verifyPasswordConstantTime(plainPassword, savedAuth) {
  const envPwd = stripSurroundingQuotes(process.env.ADMIN_PASSWORD || '');
  if (envPwd) {
    const a = crypto.createHash('sha256').update(String(plainPassword)).digest();
    const b = crypto.createHash('sha256').update(envPwd).digest();
    return crypto.timingSafeEqual(a, b);
  }
  if (!savedAuth || !savedAuth.passwordHash || !savedAuth.salt) return false;
  const derived = Buffer.from(hashPasswordScrypt(plainPassword, savedAuth.salt), 'hex');
  const expected = Buffer.from(savedAuth.passwordHash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function issueBearerToken() {
  const payload = {
    jti: crypto.randomBytes(12).toString('hex'),
    exp: Date.now() + TOKEN_TTL_MS
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getTokenSigningKey()).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

function validateBearerToken(req) {
  const authHeader = String(req.headers.authorization || '');
  if (!authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return null;

  const payloadB64 = token.slice(0, dotIdx);
  const sigB64 = token.slice(dotIdx + 1);
  if (!payloadB64 || !sigB64) return null;

  const expectedSig = crypto
    .createHmac('sha256', getTokenSigningKey())
    .update(payloadB64)
    .digest('base64url');
  const a = Buffer.from(sigB64, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed.exp !== 'number' || Date.now() > parsed.exp) {
      return null;
    }
    if (parsed.jti && revokedTokenIds.has(parsed.jti)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function requireAdminAuth(req, res, next) {
  const token = validateBearerToken(req);
  if (!token) {
    res.status(401).json({ error: 'Admin authentication required.' });
    return;
  }
  next();
}

// ======================================================
// IST DATE & NORMALIZATION HELPERS
// ======================================================

function getISTDateTime() {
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

  return { istDateStr, prevIstDateStr, hour, minute, istMinutes, nowIso: now.toISOString() };
}

function extractIsoDate(raw) {
  if (!raw) return null;
  const str = String(raw).trim();
  const match = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

function formatShiftedDate(val) {
  return extractIsoDate(val) || '';
}

function extractResultString(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return null;
    const intVal = Math.trunc(val);
    if (intVal >= 0 && intVal < 10) {
      return String(intVal).padStart(2, '0');
    }
    return String(intVal);
  }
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

function cleanResultToken(val, emptyToken) {
  const extracted = extractResultString(val);
  return extracted === null ? emptyToken : extracted;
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

function getTargetShiftMinutesForMarket(marketName) {
  const nameLower = String(marketName || '').toLowerCase();
  if (nameLower.includes('gali')) return 60;
  if (nameLower.includes('disaw') || nameLower.includes('desaw') || nameLower.includes('deshaw')) return 21;
  return 0;
}

function normalizeMarketForApi(m) {
  const hasTodayKey = 'today_number' in m;
  const hasYestKey = 'yesterday_number' in m;
  const rawToday = hasTodayKey ? m.today_number : m.first_number;
  const rawYest = hasYestKey ? m.yesterday_number : m.second_number;
  const todayStr = extractResultString(rawToday) || 'XX';
  const yesterdayStr = extractResultString(rawYest) || '--';
  const isYellow = parseBooleanCell(m.highlighted_yellow ?? m.highlight_yellow ?? m.is_highlighted);
  const formattedDrawTime = formatDrawTime12h(m.draw_time);
  const base = {
    ...m,
    draw_time: formattedDrawTime,
    today_number: todayStr,
    yesterday_number: yesterdayStr,
    first_number: todayStr,
    second_number: yesterdayStr,
    highlighted_yellow: isYellow,
    highlight_yellow: isYellow,
    is_highlighted: isYellow,
    last_shifted_date: formatShiftedDate(m.last_shifted_date)
  };

  const { istDateStr, prevIstDateStr, istMinutes } = getISTDateTime();
  const targetShiftMinutes = getTargetShiftMinutesForMarket(base.market_name);
  if (base.last_shifted_date && istMinutes >= targetShiftMinutes && base.last_shifted_date < istDateStr) {
    const curToday = extractResultString(base.today_number);
    const curYest = extractResultString(base.yesterday_number);
    const rolledYest = base.last_shifted_date === prevIstDateStr ? (curToday || '--') : (curToday || curYest || '--');
    return {
      ...base,
      today_number: 'XX',
      first_number: 'XX',
      yesterday_number: rolledYest,
      second_number: rolledYest,
      _virtualRolledFromDate: base.last_shifted_date,
      _virtualRolledTodayVal: curToday
    };
  }
  return base;
}

function normalizeDailyRecord(item) {
  if (!item) return null;
  const normDate = extractIsoDate(item.result_date);
  const rawRes = item.result !== undefined && item.result !== null ? item.result : item.result_number;
  const resStr = extractResultString(rawRes);
  if (!normDate || !item.market_name || !resStr) return null;
  return {
    ...item,
    market_name: String(item.market_name).trim(),
    result_date: normDate,
    result: resStr,
    result_number: resStr,
    draw_time: item.draw_time ? formatDrawTime12h(item.draw_time) : ''
  };
}

// ======================================================
// SUPABASE DATABASE ADAPTER (AUTO-DETECTS OLD TABLES/COLUMNS)
// ======================================================

const SUPABASE_CACHE_TTL_MS = 3000;
const STALE_FALLBACK_TTL_MS = 120000;
let cachedSupabaseDb = null; // { sig, fetchedAt, data }
let lastKnownGoodDb = null; // { sig, fetchedAt, data }
let inflightSupabasePromise = null; // { sig, forceRefresh, promise }
let resolvedTableSchema = null; // { marketsTable, dailyTable, todayCol, yestCol, yellowCol, resultCol }

function invalidateDbCache() {
  cachedSupabaseDb = null;
  lastKnownGoodDb = null;
  inflightSupabasePromise = null;
}

function isMissingTableOrRelationError(err) {
  const msg = String(err?.message || '').toLowerCase();
  const code = String(err?.code || '');
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    msg.includes('does not exist') ||
    msg.includes('could not find the table') ||
    msg.includes('relation')
  );
}

async function fetchAllDailyRowsPaginated(supabase, dailyTable) {
  const pageSize = 1000;
  const allRows = [];
  let offset = 0;

  while (true) {
    const { data, error } = await supabase
      .from(dailyTable)
      .select('*')
      .order('result_date', { ascending: false })
      .order('id', { ascending: false })
      .range(offset, offset + pageSize - 1);

    if (error) {
      return { data: null, error };
    }
    const batch = Array.isArray(data) ? data : [];
    allRows.push(...batch);
    if (batch.length < pageSize) {
      break;
    }
    offset += pageSize;
  }

  return { data: allRows, error: null };
}

async function detectAndReadSupabase(supabase) {
  // Try primary old table `results`, fallback to `markets`
  let marketsTable = resolvedTableSchema?.marketsTable || 'results';
  let mRes = await supabase.from(marketsTable).select('*');
  if (mRes.error && isMissingTableOrRelationError(mRes.error)) {
    const alt = marketsTable === 'results' ? 'markets' : 'results';
    const altRes = await supabase.from(alt).select('*');
    if (!altRes.error) {
      marketsTable = alt;
      mRes = altRes;
    }
  }
  if (mRes.error) {
    throw new Error(`Supabase markets read failed: ${mRes.error.message}`);
  }

  // Try primary old table `all_results`, fallback to `daily_results`
  let dailyTable = resolvedTableSchema?.dailyTable || 'all_results';
  let dRes = await fetchAllDailyRowsPaginated(supabase, dailyTable);
  if (dRes.error && isMissingTableOrRelationError(dRes.error)) {
    const alt = dailyTable === 'all_results' ? 'daily_results' : 'all_results';
    const altRes = await fetchAllDailyRowsPaginated(supabase, alt);
    if (!altRes.error) {
      dailyTable = alt;
      dRes = altRes;
    }
  }
  if (dRes.error) {
    throw new Error(`Supabase history read failed: ${dRes.error.message}`);
  }

  const markets = Array.isArray(mRes.data) ? mRes.data : [];
  const rawDaily = Array.isArray(dRes.data) ? dRes.data : [];
  const dailyResults = rawDaily.map(normalizeDailyRecord).filter(Boolean);

  // Inspect existing row keys & value types so writes match the project's exact schema
  const hasTodayNumber = markets.some((m) => 'today_number' in m) || markets.length === 0;
  const hasYesterdayNumber = markets.some((m) => 'yesterday_number' in m) || markets.length === 0;
  const hasFirstNumber = markets.some((m) => 'first_number' in m);
  const hasSecondNumber = markets.some((m) => 'second_number' in m);
  const todayIsInt = markets.some((m) => typeof m.today_number === 'number');
  const yestIsInt = markets.some((m) => typeof m.yesterday_number === 'number');

  const hasHighlightedYellow = markets.some((m) => 'highlighted_yellow' in m);
  const hasHighlightYellow = markets.some((m) => 'highlight_yellow' in m);
  const hasIsHighlighted = markets.some((m) => 'is_highlighted' in m);

  const dailyHasDrawTime = rawDaily.some((d) => 'draw_time' in d);
  const dailyHasUpdatedAt = rawDaily.some((d) => 'updated_at' in d) || rawDaily.length === 0;
  const dailyHasMarketId = rawDaily.some((d) => 'market_id' in d) || rawDaily.length === 0;
  const dailyHasResult = rawDaily.some((d) => 'result' in d) || rawDaily.length === 0;
  const dailyHasResultNumber = rawDaily.some((d) => 'result_number' in d);

  resolvedTableSchema = {
    marketsTable,
    dailyTable,
    hasTodayNumber,
    hasYesterdayNumber,
    hasFirstNumber,
    hasSecondNumber,
    todayIsInt,
    yestIsInt,
    todayCol: hasTodayNumber ? 'today_number' : 'first_number',
    yestCol: hasYesterdayNumber ? 'yesterday_number' : 'second_number',
    hasHighlightedYellow,
    hasHighlightYellow,
    hasIsHighlighted,
    hasLastShiftedDate: markets.some((m) => 'last_shifted_date' in m) || markets.length === 0,
    hasRecordChartUrl: markets.some((m) => 'record_chart_url' in m),
    hasUpdatedAt: markets.some((m) => 'updated_at' in m) || markets.length === 0,
    dailyHasDrawTime,
    dailyHasUpdatedAt,
    dailyHasMarketId,
    resultCol: dailyHasResult ? 'result' : 'result_number',
    hasBothResultCols: dailyHasResult && dailyHasResultNumber
  };

  return { markets, dailyResults };
}

async function readSupabaseDatabase({ forceRefresh = false } = {}) {
  const cfg = getSupabaseConfig();
  const supabase = getSupabaseClient();
  if (!cfg.configured || !supabase) {
    return null;
  }

  const sig = `${cfg.url}|${cfg.key}`;
  const now = Date.now();
  if (
    !forceRefresh &&
    cachedSupabaseDb &&
    cachedSupabaseDb.sig === sig &&
    now - cachedSupabaseDb.fetchedAt < SUPABASE_CACHE_TTL_MS
  ) {
    return cachedSupabaseDb.data;
  }

  if (
    inflightSupabasePromise &&
    inflightSupabasePromise.sig === sig &&
    (!forceRefresh || inflightSupabasePromise.forceRefresh)
  ) {
    return await inflightSupabasePromise.promise;
  }

  const promise = (async () => {
    try {
      const db = await detectAndReadSupabase(supabase);
      const ts = Date.now();
      cachedSupabaseDb = { sig, fetchedAt: ts, data: db };
      lastKnownGoodDb = { sig, fetchedAt: ts, data: db };
      return db;
    } catch (err) {
      if (lastKnownGoodDb && lastKnownGoodDb.sig === sig && Date.now() - lastKnownGoodDb.fetchedAt < STALE_FALLBACK_TTL_MS) {
        console.warn('[Supabase Read Fallback]:', err instanceof Error ? err.message : err);
        return lastKnownGoodDb.data;
      }
      throw err;
    }
  })();

  inflightSupabasePromise = { sig, forceRefresh: Boolean(forceRefresh), promise };
  try {
    return await promise;
  } finally {
    if (inflightSupabasePromise && inflightSupabasePromise.promise === promise) {
      inflightSupabasePromise = null;
    }
  }
}

function toDbNumberValue(val, asInteger) {
  const extracted = extractResultString(val);
  if (!extracted) return asInteger ? null : (val === '--' ? '--' : 'XX');
  if (asInteger) {
    const parsed = parseInt(extracted, 10);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return extracted;
}

function buildMarketWriteFields(
  schema,
  { market_name, todayVal, yestVal, draw_time, status, highlighted_yellow, last_shifted_date, updated_at, isInsert = false }
) {
  const fields = {
    market_name,
    draw_time,
    status
  };

  if (schema.hasTodayNumber) {
    fields.today_number = toDbNumberValue(todayVal, schema.todayIsInt);
  } else if (schema.hasFirstNumber) {
    fields.first_number = extractResultString(todayVal) || 'XX';
  }

  if (schema.hasYesterdayNumber) {
    fields.yesterday_number = toDbNumberValue(yestVal, schema.yestIsInt);
  } else if (schema.hasSecondNumber) {
    fields.second_number = extractResultString(yestVal) || '--';
  }

  if (schema.hasHighlightedYellow) fields.highlighted_yellow = Boolean(highlighted_yellow);
  if (schema.hasHighlightYellow) fields.highlight_yellow = Boolean(highlighted_yellow);
  if (schema.hasIsHighlighted) fields.is_highlighted = Boolean(highlighted_yellow);
  if (!schema.hasHighlightedYellow && !schema.hasHighlightYellow && !schema.hasIsHighlighted) {
    fields.highlighted_yellow = Boolean(highlighted_yellow);
  }

  if (schema.hasLastShiftedDate && last_shifted_date) {
    fields.last_shifted_date = last_shifted_date;
  }
  if (isInsert && schema.hasRecordChartUrl) {
    fields.record_chart_url = '#';
  }
  if (schema.hasUpdatedAt && updated_at) {
    fields.updated_at = updated_at;
  }
  return fields;
}

async function writeMarketFieldsResilient(supabase, table, mode, idOrNull, payload) {
  const run = async (p) => {
    if (mode === 'insert') {
      return await supabase.from(table).insert([p]).select().single();
    }
    return await supabase.from(table).update(p).eq('id', idOrNull).select().single();
  };

  const currentPayload = { ...payload };
  let res = await run(currentPayload);

  for (let attempt = 0; attempt < 4 && res.error; attempt++) {
    const msg = String(res.error.message || '');
    const lower = msg.toLowerCase();

    // Handle integer type mismatch (e.g., "XX"/"--" passed to an integer column when all rows were previously null)
    if (lower.includes('invalid input syntax for type integer')) {
      for (const key of ['today_number', 'yesterday_number', 'first_number', 'second_number']) {
        if (key in currentPayload && typeof currentPayload[key] === 'string') {
          currentPayload[key] = toDbNumberValue(currentPayload[key], true);
        }
      }
      res = await run(currentPayload);
      continue;
    }

    // Handle unrecognized column error by stripping the named column
    const colMatch = msg.match(/Could not find the '([^']+)' column/i) || msg.match(/column "([^"]+)"/i);
    if (colMatch && colMatch[1] && colMatch[1] in currentPayload) {
      delete currentPayload[colMatch[1]];
      res = await run(currentPayload);
      continue;
    }

    break;
  }

  if (res.error) {
    throw new Error(res.error.message);
  }
  return res.data;
}

async function upsertSupabaseDailyRow(supabase, schema, { market_id, market_name, result_date, resultNum, draw_time, nowIso }) {
  const table = schema.dailyTable;
  // Remove any existing row for same market & date first (handles missing unique constraints cleanly)
  const { data: existing, error: fetchErr } = await supabase
    .from(table)
    .select('*')
    .eq('result_date', result_date);

  if (fetchErr) {
    throw new Error(`Supabase history lookup failed: ${fetchErr.message}`);
  }

  const matchingIds = (existing || [])
    .filter(
      (r) =>
        (market_id && r.market_id && String(r.market_id) === String(market_id)) ||
        String(r.market_name || '').trim().toLowerCase() === market_name.trim().toLowerCase()
    )
    .map((r) => r.id)
    .filter((id) => id !== null && id !== undefined);

  if (matchingIds.length > 0) {
    const { error: delErr } = await supabase.from(table).delete().in('id', matchingIds);
    if (delErr) {
      throw new Error(`Supabase history cleanup failed: ${delErr.message}`);
    }
  }

  if (!resultNum) return null;

  const insertPayload = {
    market_name: market_name.trim(),
    result_date
  };
  if (schema.dailyHasDrawTime) {
    insertPayload.draw_time = draw_time || '';
  }
  if (schema.dailyHasUpdatedAt && nowIso) {
    insertPayload.updated_at = nowIso;
  }
  if (schema.dailyHasMarketId && market_id) {
    insertPayload.market_id = market_id;
  }
  if (schema.hasBothResultCols) {
    insertPayload.result = resultNum;
    insertPayload.result_number = resultNum;
  } else {
    insertPayload[schema.resultCol] = resultNum;
  }

  let res = await supabase.from(table).insert([insertPayload]).select().single();
  for (let attempt = 0; attempt < 3 && res.error; attempt++) {
    const msg = String(res.error.message || '');
    const colMatch = msg.match(/Could not find the '([^']+)' column/i) || msg.match(/column "([^"]+)"/i);
    if (colMatch && colMatch[1] && colMatch[1] in insertPayload) {
      delete insertPayload[colMatch[1]];
      res = await supabase.from(table).insert([insertPayload]).select().single();
      continue;
    }
    break;
  }
  if (res.error) throw new Error(res.error.message);
  return normalizeDailyRecord(res.data);
}

// ======================================================
// LOCAL JSON FALLBACK STORE (WHEN SUPABASE ENV IS UNSET)
// ======================================================

const DEFAULT_MARKETS = [
  { id: 'm-1', market_name: 'Disawer', draw_time: '05:15 AM', highlighted_yellow: false },
  { id: 'm-2', market_name: 'Dehli Noon', draw_time: '03:15 PM', highlighted_yellow: false },
  { id: 'm-3', market_name: 'Punjab Day', draw_time: '05:15 PM', highlighted_yellow: false },
  { id: 'm-4', market_name: 'Faridabad', draw_time: '06:15 PM', highlighted_yellow: true },
  { id: 'm-5', market_name: 'New faridabad', draw_time: '07:15 PM', highlighted_yellow: false },
  { id: 'm-6', market_name: 'Gaziabad', draw_time: '09:30 PM', highlighted_yellow: true },
  { id: 'm-7', market_name: 'New gaziabad', draw_time: '09:45 PM', highlighted_yellow: false },
  { id: 'm-8', market_name: 'Gali', draw_time: '11:30 PM', highlighted_yellow: true }
];

function createSeedDatabase() {
  const ist = getISTDateTime();
  return {
    markets: DEFAULT_MARKETS.map((m) => ({
      id: m.id,
      market_name: m.market_name,
      today_number: 'XX',
      yesterday_number: '--',
      draw_time: m.draw_time,
      status: 'Active',
      highlighted_yellow: m.highlighted_yellow,
      last_shifted_date: ist.istDateStr,
      updated_at: ist.nowIso
    })),
    dailyResults: []
  };
}

function readLocalResultsDb() {
  try {
    if (fs.existsSync(RESULTS_DB_FILE)) {
      const raw = fs.readFileSync(RESULTS_DB_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.markets)) {
        return {
          markets: parsed.markets,
          dailyResults: Array.isArray(parsed.dailyResults) ? parsed.dailyResults : []
        };
      }
    }
  } catch {
    // Re-seed below if unreadable
  }
  const seeded = createSeedDatabase();
  try {
    atomicWriteJson(RESULTS_DB_FILE, seeded, 0o600);
  } catch {
    // Ignore write failure on read-only environments
  }
  return seeded;
}

function writeLocalResultsDb(db) {
  atomicWriteJson(
    RESULTS_DB_FILE,
    {
      markets: Array.isArray(db.markets) ? db.markets : [],
      dailyResults: Array.isArray(db.dailyResults) ? db.dailyResults : []
    },
    0o600
  );
}

function upsertDailyRecordLocal(dailyList, marketId, marketName, resultDate, resultNum, drawTime, nowIso) {
  const cleanName = String(marketName || '').trim();
  const cleanDate = String(resultDate || '').slice(0, 10);
  const idx = dailyList.findIndex(
    (d) =>
      d.result_date === cleanDate &&
      ((marketId && d.market_id === marketId) ||
        String(d.market_name || '').trim().toLowerCase() === cleanName.toLowerCase())
  );
  const rec = {
    id: idx !== -1 ? dailyList[idx].id : `dr-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
    market_id: marketId || (idx !== -1 ? dailyList[idx].market_id : ''),
    market_name: cleanName,
    result_date: cleanDate,
    result: resultNum,
    result_number: resultNum,
    draw_time: drawTime || (idx !== -1 ? dailyList[idx].draw_time : ''),
    updated_at: nowIso
  };
  if (idx !== -1) dailyList[idx] = rec;
  else dailyList.push(rec);
  return rec;
}

function removeDailyRecordsLocal(dailyList, names, resultDate, marketId) {
  const lowerNames = names.map((n) => String(n || '').trim().toLowerCase());
  return dailyList.filter((d) => {
    if (d.result_date !== resultDate) return true;
    const matchId = marketId && d.market_id === marketId;
    const matchName = lowerNames.includes(String(d.market_name || '').trim().toLowerCase());
    return !(matchId || matchName);
  });
}

// ======================================================
// UNIFIED DATABASE OPERATIONS (SUPABASE OR LOCAL FALLBACK)
// ======================================================

async function readDatabase({ forceRefresh = false } = {}) {
  const supaDb = await readSupabaseDatabase({ forceRefresh });
  if (supaDb) return supaDb;
  return readLocalResultsDb();
}

async function autoShiftIstInDb() {
  const supabase = getSupabaseClient();
  if (supabase) {
    const db = await readSupabaseDatabase({ forceRefresh: true });
    const schema = resolvedTableSchema;
    if (!db.markets.length || !schema) return { ok: true, shifted: false };

    const ist = getISTDateTime();
    let changed = false;

    for (const rawM of db.markets) {
      const lastShifted = formatShiftedDate(rawM.last_shifted_date);
      const targetMin = getTargetShiftMinutesForMarket(rawM.market_name);
      if (lastShifted && ist.istMinutes >= targetMin && lastShifted < ist.istDateStr) {
        changed = true;
        const curToday = cleanResultToken('today_number' in rawM ? rawM.today_number : rawM.first_number, '');
        const curYest = cleanResultToken('yesterday_number' in rawM ? rawM.yesterday_number : rawM.second_number, '');
        if (curToday && ist.prevIstDateStr >= DB_START_DATE) {
          await upsertSupabaseDailyRow(supabase, schema, {
            market_id: rawM.id,
            market_name: rawM.market_name,
            result_date: ist.prevIstDateStr,
            resultNum: curToday,
            draw_time: rawM.draw_time,
            nowIso: ist.nowIso
          });
        }
        const fields = buildMarketWriteFields(schema, {
          market_name: rawM.market_name,
          todayVal: 'XX',
          yestVal: curToday || curYest || '--',
          draw_time: formatDrawTime12h(rawM.draw_time),
          status: rawM.status || 'Active',
          highlighted_yellow: parseBooleanCell(rawM.highlighted_yellow ?? rawM.highlight_yellow ?? rawM.is_highlighted),
          last_shifted_date: ist.istDateStr,
          updated_at: ist.nowIso
        });
        await writeMarketFieldsResilient(supabase, schema.marketsTable, 'update', rawM.id, fields);
      }
    }

    if (changed) invalidateDbCache();
    return { ok: true, shifted: changed };
  }

  const db = readLocalResultsDb();
  if (!db.markets.length) return { ok: true, shifted: false };
  const ist = getISTDateTime();
  let changed = false;
  for (const m of db.markets) {
    const targetMin = getTargetShiftMinutesForMarket(m.market_name);
    if (ist.istMinutes >= targetMin && m.last_shifted_date !== ist.istDateStr) {
      changed = true;
      const curToday = cleanResultToken(m.today_number, '');
      const curYest = cleanResultToken(m.yesterday_number, '');
      if (curToday && ist.prevIstDateStr >= DB_START_DATE) {
        upsertDailyRecordLocal(db.dailyResults, m.id, m.market_name, ist.prevIstDateStr, curToday, m.draw_time, ist.nowIso);
      }
      m.yesterday_number = curToday || curYest || '--';
      m.today_number = 'XX';
      m.last_shifted_date = ist.istDateStr;
      m.updated_at = ist.nowIso;
    }
  }
  if (changed) writeLocalResultsDb(db);
  return { ok: true, shifted: changed };
}

async function saveDailyResultInDb({ marketName, resultDate, resultNumber, marketId }) {
  const cleanName = String(marketName || '').trim().slice(0, 80);
  const cleanDate = String(resultDate || '').slice(0, 10);
  if (!cleanName || !/^\d{4}-\d{2}-\d{2}$/.test(cleanDate) || cleanDate < DB_START_DATE) {
    throw new Error(`Valid market name and date (>= ${DB_START_DATE}) required.`);
  }

  const cleanNum = cleanResultToken(resultNumber, '');
  if (cleanNum && !/^\d{1,4}$/.test(cleanNum)) {
    throw new Error('Result number must be digits only or blank / XX.');
  }

  const ist = getISTDateTime();
  const supabase = getSupabaseClient();

  if (supabase) {
    const db = await readSupabaseDatabase({ forceRefresh: true });
    const schema = resolvedTableSchema;
    const matched = db.markets.find(
      (m) =>
        (marketId && String(m.id) === String(marketId)) ||
        String(m.market_name || '').trim().toLowerCase() === cleanName.toLowerCase()
    );

    const resolvedName = matched ? matched.market_name : cleanName;
    const resolvedId = matched ? matched.id : marketId || null;
    const resolvedDraw = matched ? matched.draw_time : '';

    const savedDaily = await upsertSupabaseDailyRow(supabase, schema, {
      market_id: resolvedId,
      market_name: resolvedName,
      result_date: cleanDate,
      resultNum: cleanNum,
      draw_time: resolvedDraw,
      nowIso: ist.nowIso
    });

    let updatedMarket = matched || null;
    if (matched && (cleanDate === ist.istDateStr || cleanDate === ist.prevIstDateStr)) {
      const todayVal =
        cleanDate === ist.istDateStr
          ? cleanNum || 'XX'
          : cleanResultToken('today_number' in matched ? matched.today_number : matched.first_number, 'XX');
      const yestVal =
        cleanDate === ist.prevIstDateStr
          ? cleanNum || '--'
          : cleanResultToken('yesterday_number' in matched ? matched.yesterday_number : matched.second_number, '--');

      const fields = buildMarketWriteFields(schema, {
        market_name: matched.market_name,
        todayVal,
        yestVal,
        draw_time: formatDrawTime12h(matched.draw_time),
        status: matched.status || 'Active',
        highlighted_yellow: parseBooleanCell(matched.highlighted_yellow ?? matched.highlight_yellow ?? matched.is_highlighted),
        last_shifted_date: cleanDate === ist.istDateStr ? ist.istDateStr : formatShiftedDate(matched.last_shifted_date),
        updated_at: ist.nowIso
      });
      updatedMarket = await writeMarketFieldsResilient(supabase, schema.marketsTable, 'update', matched.id, fields);
    }

    invalidateDbCache();
    return { ok: true, dailyResult: savedDaily, market: updatedMarket ? normalizeMarketForApi(updatedMarket) : null };
  }

  const db = readLocalResultsDb();
  const mIdx = db.markets.findIndex(
    (m) =>
      (marketId && String(m.id) === String(marketId)) ||
      String(m.market_name || '').trim().toLowerCase() === cleanName.toLowerCase()
  );

  const matched = mIdx !== -1 ? db.markets[mIdx] : null;
  const resolvedName = matched ? matched.market_name : cleanName;
  const resolvedId = matched ? matched.id : String(marketId || '');
  const resolvedDraw = matched ? matched.draw_time : '';

  db.dailyResults = removeDailyRecordsLocal(db.dailyResults, [cleanName, resolvedName], cleanDate, resolvedId);
  let savedDaily = null;
  if (cleanNum) {
    savedDaily = upsertDailyRecordLocal(
      db.dailyResults,
      resolvedId,
      resolvedName,
      cleanDate,
      cleanNum,
      resolvedDraw,
      ist.nowIso
    );
  }

  if (matched) {
    if (cleanDate === ist.istDateStr) {
      matched.today_number = cleanNum || 'XX';
      matched.last_shifted_date = ist.istDateStr;
      matched.updated_at = ist.nowIso;
      db.markets[mIdx] = matched;
    } else if (cleanDate === ist.prevIstDateStr) {
      matched.yesterday_number = cleanNum || '--';
      matched.updated_at = ist.nowIso;
      db.markets[mIdx] = matched;
    }
  }

  writeLocalResultsDb(db);
  return { ok: true, dailyResult: savedDaily, market: matched ? normalizeMarketForApi(matched) : null };
}

async function addMarketInDb(market = {}) {
  const name = String(market.market_name || '').trim().slice(0, 80);
  if (!name) throw new Error('Market name is required.');

  const todayVal = cleanResultToken(market.today_number, 'XX');
  const yestVal = cleanResultToken(market.yesterday_number, '--');
  if (todayVal !== 'XX' && !/^\d{1,4}$/.test(todayVal)) {
    throw new Error('Today number must be digits or XX.');
  }
  if (yestVal !== '--' && !/^\d{1,4}$/.test(yestVal)) {
    throw new Error('Yesterday number must be digits or --.');
  }

  const drawTime = formatDrawTime12h(String(market.draw_time || '12:00 PM').trim().slice(0, 30) || '12:00 PM');
  const status = market.status === 'Hidden' ? 'Hidden' : 'Active';
  const isYellow = Boolean(market.highlighted_yellow);
  const ist = getISTDateTime();

  const supabase = getSupabaseClient();
  if (supabase) {
    const db = await readSupabaseDatabase({ forceRefresh: true });
    const schema = resolvedTableSchema;
    if (db.markets.some((m) => String(m.market_name || '').trim().toLowerCase() === name.toLowerCase())) {
      throw new Error(`Market "${name}" already exists.`);
    }

    const fields = buildMarketWriteFields(schema, {
      market_name: name,
      todayVal,
      yestVal,
      draw_time: drawTime,
      status,
      highlighted_yellow: isYellow,
      last_shifted_date: ist.istDateStr,
      updated_at: ist.nowIso,
      isInsert: true
    });
    const inserted = await writeMarketFieldsResilient(supabase, schema.marketsTable, 'insert', null, fields);

    if (todayVal !== 'XX') {
      await upsertSupabaseDailyRow(supabase, schema, {
        market_id: inserted.id,
        market_name: name,
        result_date: ist.istDateStr,
        resultNum: todayVal,
        draw_time: drawTime,
        nowIso: ist.nowIso
      });
    }
    if (yestVal !== '--') {
      await upsertSupabaseDailyRow(supabase, schema, {
        market_id: inserted.id,
        market_name: name,
        result_date: ist.prevIstDateStr,
        resultNum: yestVal,
        draw_time: drawTime,
        nowIso: ist.nowIso
      });
    }

    invalidateDbCache();
    return { ok: true, market: normalizeMarketForApi(inserted) };
  }

  const db = readLocalResultsDb();
  if (db.markets.some((m) => String(m.market_name || '').trim().toLowerCase() === name.toLowerCase())) {
    throw new Error(`Market "${name}" already exists.`);
  }

  const rec = {
    id: `m-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    market_name: name,
    today_number: todayVal,
    yesterday_number: yestVal,
    draw_time: drawTime,
    status,
    highlighted_yellow: isYellow,
    last_shifted_date: ist.istDateStr,
    updated_at: ist.nowIso
  };
  db.markets.push(rec);

  if (todayVal !== 'XX') {
    upsertDailyRecordLocal(db.dailyResults, rec.id, rec.market_name, ist.istDateStr, todayVal, rec.draw_time, ist.nowIso);
  }
  if (yestVal !== '--') {
    upsertDailyRecordLocal(db.dailyResults, rec.id, rec.market_name, ist.prevIstDateStr, yestVal, rec.draw_time, ist.nowIso);
  }

  writeLocalResultsDb(db);
  return { ok: true, market: normalizeMarketForApi(rec) };
}

async function updateMarketInDb(id, market = {}) {
  const name = String(market.market_name || '').trim().slice(0, 80);
  if (!name) throw new Error('Market name is required.');

  const todayVal = cleanResultToken(market.today_number, 'XX');
  const yestVal = cleanResultToken(market.yesterday_number, '--');
  if (todayVal !== 'XX' && !/^\d{1,4}$/.test(todayVal)) {
    throw new Error('Today number must be digits or XX.');
  }
  if (yestVal !== '--' && !/^\d{1,4}$/.test(yestVal)) {
    throw new Error('Yesterday number must be digits or --.');
  }

  const drawTime = formatDrawTime12h(String(market.draw_time || '12:00 PM').trim().slice(0, 30) || '12:00 PM');
  const status = market.status === 'Hidden' ? 'Hidden' : 'Active';
  const isYellow = Boolean(market.highlighted_yellow);
  const ist = getISTDateTime();

  const supabase = getSupabaseClient();
  if (supabase) {
    const db = await readSupabaseDatabase({ forceRefresh: true });
    const schema = resolvedTableSchema;
    const prev = db.markets.find((m) => String(m.id) === String(id));
    if (!prev) throw new Error('Market not found.');

    const fields = buildMarketWriteFields(schema, {
      market_name: name,
      todayVal,
      yestVal,
      draw_time: drawTime,
      status,
      highlighted_yellow: isYellow,
      last_shifted_date: formatShiftedDate(prev.last_shifted_date) || ist.istDateStr,
      updated_at: ist.nowIso
    });
    const updated = await writeMarketFieldsResilient(supabase, schema.marketsTable, 'update', prev.id, fields);

    await upsertSupabaseDailyRow(supabase, schema, {
      market_id: prev.id,
      market_name: name,
      result_date: ist.istDateStr,
      resultNum: todayVal === 'XX' ? '' : todayVal,
      draw_time: drawTime,
      nowIso: ist.nowIso
    });

    await upsertSupabaseDailyRow(supabase, schema, {
      market_id: prev.id,
      market_name: name,
      result_date: ist.prevIstDateStr,
      resultNum: yestVal === '--' ? '' : yestVal,
      draw_time: drawTime,
      nowIso: ist.nowIso
    });

    invalidateDbCache();
    return { ok: true, market: normalizeMarketForApi(updated) };
  }

  const db = readLocalResultsDb();
  const idx = db.markets.findIndex((m) => String(m.id) === String(id));
  if (idx === -1) throw new Error('Market not found.');

  const prev = db.markets[idx];
  const updated = {
    id: prev.id,
    market_name: name,
    today_number: todayVal,
    yesterday_number: yestVal,
    draw_time: drawTime,
    status,
    highlighted_yellow: isYellow,
    last_shifted_date: prev.last_shifted_date || ist.istDateStr,
    updated_at: ist.nowIso
  };
  db.markets[idx] = updated;

  if (String(prev.market_name || '').trim().toLowerCase() !== name.toLowerCase()) {
    for (const d of db.dailyResults) {
      if (
        d.market_id === updated.id ||
        String(d.market_name || '').trim().toLowerCase() === String(prev.market_name || '').trim().toLowerCase()
      ) {
        d.market_id = updated.id;
        d.market_name = name;
      }
    }
  }

  if (todayVal !== 'XX') {
    upsertDailyRecordLocal(db.dailyResults, updated.id, name, ist.istDateStr, todayVal, updated.draw_time, ist.nowIso);
  } else {
    db.dailyResults = removeDailyRecordsLocal(db.dailyResults, [prev.market_name, name], ist.istDateStr, updated.id);
  }

  if (yestVal !== '--') {
    upsertDailyRecordLocal(db.dailyResults, updated.id, name, ist.prevIstDateStr, yestVal, updated.draw_time, ist.nowIso);
  } else {
    db.dailyResults = removeDailyRecordsLocal(db.dailyResults, [prev.market_name, name], ist.prevIstDateStr, updated.id);
  }

  writeLocalResultsDb(db);
  return { ok: true, market: normalizeMarketForApi(updated) };
}

async function deleteMarketInDb(id) {
  const supabase = getSupabaseClient();
  if (supabase) {
    await readSupabaseDatabase({ forceRefresh: true });
    const schema = resolvedTableSchema;
    const { error } = await supabase.from(schema.marketsTable).delete().eq('id', id);
    if (error) throw new Error(error.message);
    invalidateDbCache();
    return { ok: true };
  }

  const db = readLocalResultsDb();
  const next = db.markets.filter((m) => String(m.id) !== String(id));
  if (next.length === db.markets.length) {
    throw new Error('Market not found.');
  }
  db.markets = next;
  writeLocalResultsDb(db);
  return { ok: true };
}

async function seedDefaultsInDb() {
  const supabase = getSupabaseClient();
  if (supabase) {
    const db = await readSupabaseDatabase({ forceRefresh: true });
    const schema = resolvedTableSchema;
    const existing = new Set(db.markets.map((m) => String(m.market_name || '').trim().toLowerCase()));
    const ist = getISTDateTime();
    let added = 0;

    for (const def of DEFAULT_MARKETS) {
      if (!existing.has(def.market_name.toLowerCase())) {
        const fields = buildMarketWriteFields(schema, {
          market_name: def.market_name,
          todayVal: 'XX',
          yestVal: '--',
          draw_time: def.draw_time,
          status: 'Active',
          highlighted_yellow: def.highlighted_yellow,
          last_shifted_date: ist.istDateStr,
          updated_at: ist.nowIso,
          isInsert: true
        });
        await writeMarketFieldsResilient(supabase, schema.marketsTable, 'insert', null, fields);
        added++;
      }
    }

    if (added > 0) invalidateDbCache();
    return { ok: true, addedCount: added };
  }

  const db = readLocalResultsDb();
  const existing = new Set(db.markets.map((m) => String(m.market_name || '').trim().toLowerCase()));
  const ist = getISTDateTime();
  let added = 0;

  for (const def of DEFAULT_MARKETS) {
    if (!existing.has(def.market_name.toLowerCase())) {
      db.markets.push({
        id: def.id,
        market_name: def.market_name,
        today_number: 'XX',
        yesterday_number: '--',
        draw_time: def.draw_time,
        status: 'Active',
        highlighted_yellow: def.highlighted_yellow,
        last_shifted_date: ist.istDateStr,
        updated_at: ist.nowIso
      });
      added++;
    }
  }

  if (added > 0) writeLocalResultsDb(db);
  return { ok: true, addedCount: added };
}

async function clearHistoryInDb(resetCurrent = false) {
  const supabase = getSupabaseClient();
  if (supabase) {
    const db = await readSupabaseDatabase({ forceRefresh: true });
    const schema = resolvedTableSchema;
    const { error } = await supabase.from(schema.dailyTable).delete().gte('result_date', '1970-01-01');
    if (error) throw new Error(error.message);
    if (resetCurrent) {
      const ist = getISTDateTime();
      for (const m of db.markets) {
        const fields = buildMarketWriteFields(schema, {
          market_name: m.market_name,
          todayVal: 'XX',
          yestVal: '--',
          draw_time: formatDrawTime12h(m.draw_time),
          status: m.status || 'Active',
          highlighted_yellow: parseBooleanCell(m.highlighted_yellow ?? m.highlight_yellow ?? m.is_highlighted),
          last_shifted_date: formatShiftedDate(m.last_shifted_date) || ist.istDateStr,
          updated_at: ist.nowIso
        });
        await writeMarketFieldsResilient(supabase, schema.marketsTable, 'update', m.id, fields);
      }
    }
    invalidateDbCache();
    return { ok: true };
  }

  const db = readLocalResultsDb();
  db.dailyResults = [];
  if (resetCurrent) {
    const ist = getISTDateTime();
    db.markets = db.markets.map((m) => ({
      ...m,
      today_number: 'XX',
      yesterday_number: '--',
      updated_at: ist.nowIso
    }));
  }
  writeLocalResultsDb(db);
  return { ok: true };
}

function buildApiMarketsAndResults(db) {
  const marketsList = (Array.isArray(db.markets) ? db.markets : [])
    .map(normalizeMarketForApi)
    .sort((a, b) => parseTimeToMinutes(a.draw_time) - parseTimeToMinutes(b.draw_time));

  const { istDateStr, prevIstDateStr } = getISTDateTime();
  const mergedMap = new Map();

  for (const item of db.dailyResults || []) {
    const normDate = extractIsoDate(item.result_date);
    if (!normDate || normDate < DB_START_DATE || !item.market_name || !item.result) continue;
    const key = `${item.market_name.trim().toLowerCase()}|${normDate}`;
    mergedMap.set(key, {
      ...item,
      draw_time: item.draw_time ? formatDrawTime12h(item.draw_time) : ''
    });
  }

  for (const rawM of db.markets || []) {
    const m = normalizeMarketForApi(rawM);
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

  const resultsList = Array.from(mergedMap.values()).sort((a, b) =>
    String(b.result_date || '').localeCompare(String(a.result_date || ''))
  );

  return {
    markets: marketsList,
    results: resultsList
  };
}

const sseClients = new Set();

function broadcastSseChange(eventType, table, record) {
  if (sseClients.size === 0) return;
  const payload = JSON.stringify({ eventType, table, record, ts: Date.now() });
  const msg = `event: change\ndata: ${payload}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(msg);
    } catch {
      sseClients.delete(res);
    }
  }
}

if (!IS_VERCEL) {
  const ssePingTimer = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(': ping\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 25000);
  if (ssePingTimer.unref) ssePingTimer.unref();
}

export async function createApiApp() {
  ensureDataDir();

  const app = express();
  app.set('trust proxy', 1);

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer-when-downgrade');
    next();
  });

  app.use('/data', (_req, res) => {
    res.status(404).send('Not Found');
  });
  app.use((req, res, next) => {
    const lower = req.path.toLowerCase();
    if (
      lower.includes('apps-script-config.json') ||
      lower.includes('sheet-config.json') ||
      lower.includes('admin-auth.json') ||
      lower.includes('results-db.json') ||
      lower === '/server.ts'
    ) {
      res.status(404).send('Not Found');
      return;
    }
    next();
  });

  app.use((req, _res, next) => {
    if (typeof req.body === 'string') {
      try {
        req.body = JSON.parse(req.body);
      } catch {
        // ignore invalid JSON string
      }
    }
    if (req.body !== undefined) {
      req._body = true;
    }
    next();
  });
  app.use(express.json({ limit: '256kb' }));

  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    next();
  });
  app.use('/updateresult', (_req, res, next) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.get('/api/health', (_req, res) => {
    const supa = getSupabaseConfig();
    res.json({
      ok: true,
      database: supa.configured ? 'supabase' : 'local-json',
      supabaseConfigured: supa.configured,
      hasSupabaseUrl: supa.hasUrl,
      hasSupabaseKey: supa.hasKey,
      configured: true,
      engine: IS_VERCEL ? 'vercel-serverless' : 'local-server'
    });
  });

  app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    res.write('event: connected\ndata: {"ok":true}\n\n');
    sseClients.add(res);

    req.on('close', () => {
      sseClients.delete(res);
    });
  });

  // ======================================================
  // ADMIN PASSWORD AUTH ROUTES
  // ======================================================

  app.get('/api/admin/auth-status', (req, res) => {
    const envManaged = Boolean(stripSurroundingQuotes(process.env.ADMIN_PASSWORD || ''));
    const supa = getSupabaseConfig();
    const saved = readSavedAdminAuth();
    const setupRequired = !envManaged && !saved;
    const authenticated = Boolean(validateBearerToken(req));
    res.json({
      setupRequired,
      authenticated,
      envManaged,
      supabaseConfigured: supa.configured,
      hasSupabaseUrl: supa.hasUrl,
      hasSupabaseKey: supa.hasKey,
      hasServiceRole: supa.hasServiceRole,
      isVercel: IS_VERCEL
    });
  });

  app.post('/api/admin/setup', (req, res) => {
    const envManaged = Boolean(stripSurroundingQuotes(process.env.ADMIN_PASSWORD || ''));
    const existing = readSavedAdminAuth();
    if (envManaged || existing) {
      res.status(409).json({ error: 'Admin password is already configured. Please sign in.' });
      return;
    }

    const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
    if (password.length < 6) {
      res.status(400).json({ error: 'Password must be at least 6 characters.' });
      return;
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = hashPasswordScrypt(password, salt);
    atomicWriteJson(
      ADMIN_AUTH_FILE,
      { passwordHash, salt, createdAt: new Date().toISOString() },
      0o600
    );

    const token = issueBearerToken();
    res.json({ ok: true, token });
  });

  app.post('/api/admin/login', (req, res) => {
    const envManaged = Boolean(stripSurroundingQuotes(process.env.ADMIN_PASSWORD || ''));
    const saved = readSavedAdminAuth();
    if (!envManaged && !saved) {
      res.status(400).json({ error: 'Admin setup required first.' });
      return;
    }

    const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
    if (!password || !verifyPasswordConstantTime(password, saved)) {
      res.status(401).json({ error: 'Incorrect admin password.' });
      return;
    }

    const token = issueBearerToken();
    res.json({ ok: true, token });
  });

  app.post('/api/admin/logout', (req, res) => {
    const decoded = validateBearerToken(req);
    if (decoded?.jti) {
      revokedTokenIds.add(decoded.jti);
    }
    res.json({ ok: true });
  });

  app.post('/api/admin/change-password', requireAdminAuth, (req, res) => {
    if (String(process.env.ADMIN_PASSWORD || '').trim()) {
      res.status(403).json({ error: 'Password is managed by ADMIN_PASSWORD environment variable.' });
      return;
    }
    const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword.trim() : '';
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword.trim() : '';
    const saved = readSavedAdminAuth();

    if (!verifyPasswordConstantTime(currentPassword, saved)) {
      res.status(401).json({ error: 'Current password is incorrect.' });
      return;
    }
    if (newPassword.length < 6) {
      res.status(400).json({ error: 'New password must be at least 6 characters.' });
      return;
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = hashPasswordScrypt(newPassword, salt);
    atomicWriteJson(
      ADMIN_AUTH_FILE,
      { passwordHash, salt, updatedAt: new Date().toISOString() },
      0o600
    );
    res.json({ ok: true });
  });

  // ======================================================
  // ADMIN DATABASE MUTATION ROUTES
  // ======================================================

  app.post('/api/admin/auto-shift', requireAdminAuth, async (_req, res) => {
    try {
      const result = await autoShiftIstInDb();
      if (result.shifted) {
        broadcastSseChange('SYNC', 'all', null);
      }
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Auto-shift failed.' });
    }
  });

  app.post('/api/admin/daily-result', requireAdminAuth, async (req, res) => {
    try {
      const data = await saveDailyResultInDb({
        marketName: req.body?.marketName,
        resultDate: req.body?.resultDate,
        resultNumber: req.body?.resultNumber,
        marketId: req.body?.marketId || null
      });
      broadcastSseChange('SYNC', 'all', null);
      res.json(data);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to save result.' });
    }
  });

  app.post('/api/admin/markets', requireAdminAuth, async (req, res) => {
    try {
      const data = await addMarketInDb(req.body);
      broadcastSseChange('INSERT', 'results', data.market || null);
      res.json(data);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to add market.' });
    }
  });

  app.put('/api/admin/markets/:id', requireAdminAuth, async (req, res) => {
    try {
      const data = await updateMarketInDb(req.params.id, req.body);
      broadcastSseChange('UPDATE', 'results', data.market || null);
      res.json(data);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to update market.' });
    }
  });

  app.delete('/api/admin/markets/:id', requireAdminAuth, async (req, res) => {
    try {
      const data = await deleteMarketInDb(req.params.id);
      broadcastSseChange('DELETE', 'results', { id: req.params.id });
      res.json(data);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to delete market.' });
    }
  });

  app.post('/api/admin/seed-defaults', requireAdminAuth, async (_req, res) => {
    try {
      const data = await seedDefaultsInDb();
      broadcastSseChange('SYNC', 'results', null);
      res.json(data);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to restore default markets.' });
    }
  });

  app.post('/api/admin/clear-history', requireAdminAuth, async (req, res) => {
    try {
      const data = await clearHistoryInDb(Boolean(req.body?.resetCurrentNumbers));
      broadcastSseChange('SYNC', 'all', null);
      res.json(data);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to clear history.' });
    }
  });

  // ======================================================
  // PUBLIC READ ROUTES
  // ======================================================

  app.get('/api/snapshot', async (req, res) => {
    try {
      const forceRefresh = req.query.fresh === '1';
      const supa = getSupabaseConfig();
      const db = await readDatabase({ forceRefresh });
      res.json({
        database: supa.configured ? 'supabase' : 'local-json',
        ...buildApiMarketsAndResults(db)
      });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to load live results.'
      });
    }
  });

  app.get('/api/markets', async (req, res) => {
    try {
      const forceRefresh = req.query.fresh === '1';
      const db = await readDatabase({ forceRefresh });
      const { markets } = buildApiMarketsAndResults(db);
      res.json({ markets });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to load markets.'
      });
    }
  });

  app.get('/api/results', async (req, res) => {
    try {
      const forceRefresh = req.query.fresh === '1';
      const db = await readDatabase({ forceRefresh });
      const { results } = buildApiMarketsAndResults(db);
      res.json({ results });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to load results.'
      });
    }
  });

  app.get('/api/daily-results', async (req, res) => {
    try {
      const dateParam = extractIsoDate(req.query.date);
      if (!dateParam || dateParam < DB_START_DATE) {
        res.json({ results: {} });
        return;
      }

      const db = await readDatabase();
      const { istDateStr, prevIstDateStr } = getISTDateTime();
      const out = {};
      const seenLower = new Set();

      for (const item of db.dailyResults) {
        if (extractIsoDate(item.result_date) === dateParam && item.market_name && item.result) {
          const cleanName = item.market_name.trim();
          out[cleanName] = String(item.result);
          seenLower.add(cleanName.toLowerCase());
        }
      }

      if (dateParam === istDateStr || dateParam === prevIstDateStr) {
        for (const rawM of db.markets) {
          const m = normalizeMarketForApi(rawM);
          const val = dateParam === istDateStr ? extractResultString(m.today_number) : extractResultString(m.yesterday_number);
          if (m.market_name && val) {
            const cleanName = m.market_name.trim();
            if (!seenLower.has(cleanName.toLowerCase())) {
              out[cleanName] = String(val);
              seenLower.add(cleanName.toLowerCase());
            }
          }
        }
      }

      res.json({ results: out });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to load daily results.' });
    }
  });

  app.get('/api/market-history', async (req, res) => {
    try {
      const marketName = typeof req.query.market === 'string' ? req.query.market.trim() : '';
      const yearMonth = typeof req.query.month === 'string' ? req.query.month.trim() : 'ALL';
      const marketId = typeof req.query.marketId === 'string' ? req.query.marketId.trim() : '';
      const isAllMarkets = !marketName || marketName.toUpperCase() === 'ALL';

      const db = await readDatabase();
      const { istDateStr, prevIstDateStr } = getISTDateTime();
      const historyMap = new Map();

      for (const item of db.dailyResults) {
        const normDate = extractIsoDate(item.result_date);
        if (!normDate || normDate < DB_START_DATE || !item.result) continue;
        if (yearMonth !== 'ALL' && /^\d{4}-\d{2}$/.test(yearMonth) && !normDate.startsWith(yearMonth)) {
          continue;
        }
        const matchesMarket =
          isAllMarkets ||
          (marketId && item.market_id && String(item.market_id) === marketId) ||
          item.market_name.trim().toLowerCase() === marketName.toLowerCase();
        if (!matchesMarket) continue;

        const key = isAllMarkets ? `${item.market_name.trim().toLowerCase()}|${normDate}` : normDate;
        historyMap.set(key, item);
      }

      for (const rawM of db.markets) {
        const m = normalizeMarketForApi(rawM);
        const matchesMarket =
          isAllMarkets ||
          (marketId && String(m.id) === marketId) ||
          m.market_name.trim().toLowerCase() === marketName.toLowerCase();
        if (!matchesMarket) continue;

        const pairs = [
          { date: istDateStr, val: extractResultString(m.today_number), prefix: 'live-today' },
          { date: prevIstDateStr, val: extractResultString(m.yesterday_number), prefix: 'live-yest' }
        ];
        for (const pair of pairs) {
          if (!pair.val || pair.date < DB_START_DATE) continue;
          if (yearMonth !== 'ALL' && /^\d{4}-\d{2}$/.test(yearMonth) && !pair.date.startsWith(yearMonth)) {
            continue;
          }
          const key = isAllMarkets ? `${m.market_name.trim().toLowerCase()}|${pair.date}` : pair.date;
          if (!historyMap.has(key)) {
            historyMap.set(key, {
              id: `${pair.prefix}-${m.id}`,
              market_id: m.id,
              market_name: m.market_name.trim(),
              result_date: pair.date,
              result: pair.val,
              result_number: pair.val,
              draw_time: m.draw_time || ''
            });
          }
        }
      }

      const list = Array.from(historyMap.values()).sort((a, b) =>
        String(b.result_date || '').localeCompare(String(a.result_date || ''))
      );
      res.json({ history: list });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to load market history.' });
    }
  });

  app.use((err, _req, res, _next) => {
    console.error('[API Unhandled Error]:', err);
    if (!res.headersSent) {
      res.status(err?.status || 500).json({ error: err?.message || 'Internal server error.' });
    }
  });

  return app;
}
