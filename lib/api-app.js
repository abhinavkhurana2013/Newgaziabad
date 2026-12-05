import express from 'express';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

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
const APPS_SCRIPT_CONFIG_FILE = path.join(DATA_DIR, 'apps-script-config.json');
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
// SSRF-SAFE APPS SCRIPT URL VALIDATION & FETCH
// ======================================================

function validateAppsScriptUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return '';
    if (parsed.hostname !== 'script.google.com') return '';
    if (!parsed.pathname.startsWith('/macros/')) return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

function isAllowedAppsScriptHost(urlObj) {
  return (
    urlObj.protocol === 'https:' &&
    (urlObj.hostname === 'script.google.com' || urlObj.hostname === 'script.googleusercontent.com')
  );
}

function getEnvAppsScriptConfig() {
  const url = validateAppsScriptUrl(process.env.APPS_SCRIPT_URL || process.env.VITE_APPS_SCRIPT_URL || '');
  const secret = String(process.env.APPS_SCRIPT_SECRET || '').trim();
  return { url, secret };
}

function readSavedAppsScriptConfig() {
  try {
    if (!fs.existsSync(APPS_SCRIPT_CONFIG_FILE)) return null;
    const raw = fs.readFileSync(APPS_SCRIPT_CONFIG_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    const validUrl = validateAppsScriptUrl(parsed?.appsScriptUrl || '');
    if (!validUrl) return null;
    return {
      appsScriptUrl: validUrl,
      secret: typeof parsed?.secret === 'string' ? parsed.secret : '',
      spreadsheetName: typeof parsed?.spreadsheetName === 'string' ? parsed.spreadsheetName : '',
      spreadsheetId: typeof parsed?.spreadsheetId === 'string' ? parsed.spreadsheetId : '',
      updatedAt: parsed?.updatedAt || ''
    };
  } catch {
    return null;
  }
}

function resolveAppsScriptConnection() {
  const envCfg = getEnvAppsScriptConfig();
  if (envCfg.url) {
    return {
      appsScriptUrl: envCfg.url,
      secret: envCfg.secret,
      source: 'env',
      envManaged: true,
      spreadsheetName: '',
      spreadsheetId: ''
    };
  }
  const saved = readSavedAppsScriptConfig();
  if (saved?.appsScriptUrl) {
    return {
      appsScriptUrl: saved.appsScriptUrl,
      secret: saved.secret || '',
      source: 'saved',
      envManaged: false,
      spreadsheetName: saved.spreadsheetName || '',
      spreadsheetId: saved.spreadsheetId || ''
    };
  }
  return {
    appsScriptUrl: '',
    secret: '',
    source: 'none',
    envManaged: false,
    spreadsheetName: '',
    spreadsheetId: ''
  };
}

const APPS_SCRIPT_TIMEOUT_MS = 12000;

async function fetchAppsScriptOnce(scriptUrl, { method = 'GET', payload = null, secret = '' } = {}) {
  const safeBase = validateAppsScriptUrl(scriptUrl);
  if (!safeBase) {
    const err = new Error('Invalid Google Apps Script URL. It must start with https://script.google.com/macros/...');
    err.nonRetryable = true;
    throw err;
  }

  let currentUrl = safeBase;
  if (method === 'GET') {
    const u = new URL(currentUrl);
    u.searchParams.set('_ts', String(Date.now()));
    if (secret) {
      u.searchParams.set('secret', secret);
    }
    currentUrl = u.toString();
  }

  let currentMethod = method;
  let currentBody = method === 'POST' ? JSON.stringify({ ...(payload || {}), ...(secret ? { secret } : {}) }) : undefined;

  for (let hop = 0; hop < 5; hop++) {
    const res = await fetch(currentUrl, {
      method: currentMethod,
      redirect: 'manual',
      signal: AbortSignal.timeout(APPS_SCRIPT_TIMEOUT_MS),
      headers: currentMethod === 'POST' ? { 'Content-Type': 'application/json' } : { 'Cache-Control': 'no-cache' },
      body: currentBody
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        const err = new Error('Google Apps Script returned a redirect without a target location.');
        err.nonRetryable = true;
        throw err;
      }
      const nextUrl = new URL(location, currentUrl);
      if (!isAllowedAppsScriptHost(nextUrl)) {
        const err = new Error('Blocked unexpected redirect host from Google Apps Script.');
        err.nonRetryable = true;
        throw err;
      }
      currentUrl = nextUrl.toString();
      currentMethod = 'GET';
      currentBody = undefined;
      continue;
    }

    const text = await res.text();
    const trimmed = text.trim().toLowerCase();
    if (trimmed.startsWith('<!doctype') || trimmed.startsWith('<html')) {
      const isHtmlTransient = res.status === 429 || res.status >= 500;
      const err = new Error(
        isHtmlTransient
          ? `Google Apps Script temporarily unavailable (HTTP ${res.status}).`
          : 'Google Apps Script returned a login/permission page instead of JSON. Make sure you deployed as Web app with "Execute as: Me" and "Who has access: Anyone".'
      );
      err.status = res.status;
      err.nonRetryable = !isHtmlTransient;
      throw err;
    }

    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      const err = new Error(`Unexpected response from Google Apps Script (HTTP ${res.status}).`);
      err.status = res.status;
      throw err;
    }

    if (!res.ok || (json && json.ok === false)) {
      const err = new Error(json?.error || `Apps Script error (HTTP ${res.status}).`);
      err.status = res.status;
      if (res.status === 401 || res.status === 403 || String(err.message).toLowerCase().includes('unauthorized')) {
        err.nonRetryable = true;
      }
      throw err;
    }

    return json;
  }

  throw new Error('Too many redirects from Google Apps Script.');
}

async function fetchAppsScript(scriptUrl, options = {}) {
  const method = options?.method || 'GET';
  const maxAttempts = method === 'GET' ? 2 : 1;
  let lastErr = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fetchAppsScriptOnce(scriptUrl, options);
    } catch (err) {
      lastErr = err;
      if (err?.nonRetryable || attempt >= maxAttempts - 1) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }

  throw lastErr || new Error('Google Apps Script request failed.');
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
  const explicitSecret = String(process.env.ADMIN_SESSION_SECRET || '').trim();
  if (explicitSecret) {
    return crypto.createHash('sha256').update(`session:${explicitSecret}`).digest();
  }
  const envPwd = String(process.env.ADMIN_PASSWORD || '').trim();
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
  const envPwd = String(process.env.ADMIN_PASSWORD || '').trim();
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

  return { istDateStr, prevIstDateStr, hour, minute, istMinutes };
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
  const todayStr = extractResultString(m.today_number) || 'XX';
  const yesterdayStr = extractResultString(m.yesterday_number) || '--';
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

const DB_CACHE_TTL_MS = 5000;
const STALE_FALLBACK_TTL_MS = 120000;
let cachedDbSnapshot = null; // { url: string, fetchedAt: number, data: object }
let lastKnownGoodDb = null; // { url: string, fetchedAt: number, data: object }
let inflightDbPromise = null; // { url: string, forceRefresh: boolean, promise: Promise<object> }

function invalidateDbCache() {
  cachedDbSnapshot = null;
  lastKnownGoodDb = null;
  inflightDbPromise = null;
}

async function readDatabaseFromAppsScript({ forceRefresh = false } = {}) {
  const conn = resolveAppsScriptConnection();
  if (!conn.appsScriptUrl) {
    return { connected: false, markets: [], dailyResults: [] };
  }

  const now = Date.now();
  if (
    !forceRefresh &&
    cachedDbSnapshot &&
    cachedDbSnapshot.url === conn.appsScriptUrl &&
    now - cachedDbSnapshot.fetchedAt < DB_CACHE_TTL_MS
  ) {
    return cachedDbSnapshot.data;
  }

  if (
    inflightDbPromise &&
    inflightDbPromise.url === conn.appsScriptUrl &&
    (!forceRefresh || inflightDbPromise.forceRefresh)
  ) {
    return await inflightDbPromise.promise;
  }

  const targetUrl = conn.appsScriptUrl;
  const promise = (async () => {
    try {
      const data = await fetchAppsScript(targetUrl, {
        method: 'GET',
        secret: conn.secret
      });
      const snapshot = {
        connected: true,
        spreadsheetName: data.spreadsheetName || conn.spreadsheetName || '',
        spreadsheetId: data.spreadsheetId || conn.spreadsheetId || '',
        markets: Array.isArray(data.markets) ? data.markets : [],
        dailyResults: Array.isArray(data.dailyResults) ? data.dailyResults : []
      };
      const ts = Date.now();
      cachedDbSnapshot = { url: targetUrl, fetchedAt: ts, data: snapshot };
      lastKnownGoodDb = { url: targetUrl, fetchedAt: ts, data: snapshot };
      return snapshot;
    } catch (err) {
      if (
        !err?.nonRetryable &&
        lastKnownGoodDb &&
        lastKnownGoodDb.url === targetUrl &&
        Date.now() - lastKnownGoodDb.fetchedAt < STALE_FALLBACK_TTL_MS
      ) {
        console.warn('[Apps Script Read Fallback]:', err instanceof Error ? err.message : err);
        return lastKnownGoodDb.data;
      }
      throw err;
    }
  })();

  inflightDbPromise = { url: targetUrl, forceRefresh: Boolean(forceRefresh), promise };
  try {
    return await promise;
  } finally {
    if (inflightDbPromise && inflightDbPromise.promise === promise) {
      inflightDbPromise = null;
    }
  }
}

function buildApiMarketsAndResults(db) {
  if (!db.connected) {
    return {
      markets: [],
      results: [],
      sheetConfigured: false
    };
  }

  const marketsList = (Array.isArray(db.markets) ? db.markets : [])
    .map(normalizeMarketForApi)
    .sort((a, b) => parseTimeToMinutes(a.draw_time) - parseTimeToMinutes(b.draw_time));

  const { istDateStr, prevIstDateStr } = getISTDateTime();
  const mergedMap = new Map();

  for (const item of db.dailyResults) {
    const normDate = extractIsoDate(item.result_date);
    if (!normDate || normDate < DB_START_DATE || !item.market_name || !item.result) continue;
    const key = `${item.market_name.trim().toLowerCase()}|${normDate}`;
    mergedMap.set(key, {
      ...item,
      draw_time: item.draw_time ? formatDrawTime12h(item.draw_time) : ''
    });
  }

  for (const rawM of db.markets) {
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
    results: resultsList,
    sheetConfigured: true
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
    const conn = resolveAppsScriptConnection();
    res.json({
      ok: true,
      database: 'google-apps-script',
      configured: Boolean(conn.appsScriptUrl),
      envManaged: conn.envManaged,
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
  // ADMIN AUTH ROUTES (TIER-2 SCRYPT + IN-MEMORY BEARER)
  // ======================================================

  function buildScriptConfigPayload() {
    const conn = resolveAppsScriptConnection();
    return {
      connected: Boolean(conn.appsScriptUrl),
      appsScriptUrl: conn.appsScriptUrl,
      source: conn.source,
      envManaged: conn.envManaged,
      spreadsheetName: conn.spreadsheetName,
      spreadsheetId: conn.spreadsheetId,
      hasSecret: Boolean(conn.secret)
    };
  }

  app.get('/api/admin/auth-status', (req, res) => {
    const envManaged = Boolean(String(process.env.ADMIN_PASSWORD || '').trim());
    const appsScriptEnvManaged = Boolean(getEnvAppsScriptConfig().url);
    const saved = readSavedAdminAuth();
    const setupRequired = !envManaged && !saved;
    const authenticated = Boolean(validateBearerToken(req));
    const vercelMissingEnv = IS_VERCEL && (!envManaged || !appsScriptEnvManaged);
    res.json({
      setupRequired,
      authenticated,
      envManaged,
      appsScriptEnvManaged,
      isVercel: IS_VERCEL,
      vercelMissingEnv
    });
  });

  app.post('/api/admin/setup', (req, res) => {
    const envManaged = Boolean(String(process.env.ADMIN_PASSWORD || '').trim());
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
    res.json({ ok: true, token, scriptConfig: buildScriptConfigPayload() });
  });

  app.post('/api/admin/login', (req, res) => {
    const envManaged = Boolean(String(process.env.ADMIN_PASSWORD || '').trim());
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
    res.json({ ok: true, token, scriptConfig: buildScriptConfigPayload() });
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
  // ADMIN APPS SCRIPT CONFIG & MUTATIONS
  // ======================================================

  app.get('/api/admin/script-config', requireAdminAuth, (_req, res) => {
    res.json(buildScriptConfigPayload());
  });

  app.post('/api/admin/script-config', requireAdminAuth, async (req, res) => {
    try {
      const rawUrl = typeof req.body?.appsScriptUrl === 'string' ? req.body.appsScriptUrl : '';
      const validUrl = validateAppsScriptUrl(rawUrl);
      const secret = typeof req.body?.secret === 'string' ? req.body.secret.trim() : '';

      if (!validUrl) {
        res.status(400).json({
          error: 'Please enter a valid Google Apps Script Web App URL (https://script.google.com/macros/s/.../exec).'
        });
        return;
      }

      const pingRes = await fetchAppsScript(validUrl, {
        method: 'POST',
        payload: { action: 'ping' },
        secret
      });

      atomicWriteJson(
        APPS_SCRIPT_CONFIG_FILE,
        {
          appsScriptUrl: validUrl,
          secret,
          spreadsheetName: pingRes.spreadsheetName || 'Google Sheet Database',
          spreadsheetId: pingRes.spreadsheetId || '',
          updatedAt: new Date().toISOString()
        },
        0o600
      );

      invalidateDbCache();
      broadcastSseChange('SYNC', 'all', null);
      res.json({
        ok: true,
        appsScriptUrl: validUrl,
        spreadsheetName: pingRes.spreadsheetName || 'Google Sheet Database',
        spreadsheetId: pingRes.spreadsheetId || '',
        marketsCount: pingRes.marketsCount ?? 0,
        dailyCount: pingRes.dailyCount ?? 0
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to connect Apps Script URL.' });
    }
  });

  function handleDisconnectScript(_req, res) {
    const envCfg = getEnvAppsScriptConfig();
    if (envCfg.url) {
      res.status(400).json({
        error: 'APPS_SCRIPT_URL is configured via server environment variables. Clear APPS_SCRIPT_URL in your environment settings to disconnect.'
      });
      return;
    }
    try {
      if (fs.existsSync(APPS_SCRIPT_CONFIG_FILE)) {
        fs.unlinkSync(APPS_SCRIPT_CONFIG_FILE);
      }
    } catch {
      // ignore
    }
    invalidateDbCache();
    broadcastSseChange('SYNC', 'all', null);
    res.json({ ok: true });
  }

  app.post('/api/admin/script-disconnect', requireAdminAuth, handleDisconnectScript);
  app.delete('/api/admin/script-config', requireAdminAuth, handleDisconnectScript);

  app.post('/api/admin/test-script', requireAdminAuth, async (_req, res) => {
    try {
      const conn = resolveAppsScriptConnection();
      if (!conn.appsScriptUrl) {
        res.status(400).json({ error: 'No Google Apps Script URL connected.' });
        return;
      }
      const pingRes = await fetchAppsScript(conn.appsScriptUrl, {
        method: 'POST',
        payload: { action: 'ping' },
        secret: conn.secret
      });
      res.json({
        ok: true,
        spreadsheetName: pingRes.spreadsheetName || conn.spreadsheetName || 'Google Sheet Database',
        spreadsheetId: pingRes.spreadsheetId || conn.spreadsheetId || '',
        marketsCount: pingRes.marketsCount ?? 0,
        dailyCount: pingRes.dailyCount ?? 0
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Apps Script ping failed.' });
    }
  });

  app.post('/api/admin/auto-shift', requireAdminAuth, async (_req, res) => {
    try {
      const conn = resolveAppsScriptConnection();
      if (!conn.appsScriptUrl) {
        res.json({ ok: true, shifted: false });
        return;
      }
      const result = await fetchAppsScript(conn.appsScriptUrl, {
        method: 'POST',
        payload: { action: 'autoShiftIST' },
        secret: conn.secret
      });
      if (result.shifted) {
        invalidateDbCache();
        broadcastSseChange('SYNC', 'all', null);
      }
      res.json({ ok: true, shifted: Boolean(result.shifted) });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Auto-shift failed.' });
    }
  });

  app.post('/api/admin/daily-result', requireAdminAuth, async (req, res) => {
    try {
      const conn = resolveAppsScriptConnection();
      if (!conn.appsScriptUrl) {
        res.status(400).json({ error: 'Connect your Google Sheet Apps Script URL first.' });
        return;
      }
      const data = await fetchAppsScript(conn.appsScriptUrl, {
        method: 'POST',
        payload: {
          action: 'saveDailyResult',
          marketName: req.body?.marketName,
          resultDate: req.body?.resultDate,
          resultNumber: req.body?.resultNumber,
          marketId: req.body?.marketId || null
        },
        secret: conn.secret
      });
      invalidateDbCache();
      broadcastSseChange('SYNC', 'all', null);
      res.json(data);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to save result.' });
    }
  });

  app.post('/api/admin/markets', requireAdminAuth, async (req, res) => {
    try {
      const conn = resolveAppsScriptConnection();
      if (!conn.appsScriptUrl) {
        res.status(400).json({ error: 'Connect your Google Sheet Apps Script URL first.' });
        return;
      }
      const data = await fetchAppsScript(conn.appsScriptUrl, {
        method: 'POST',
        payload: { action: 'addMarket', market: req.body },
        secret: conn.secret
      });
      invalidateDbCache();
      broadcastSseChange('INSERT', 'results', data.market || null);
      res.json(data);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to add market.' });
    }
  });

  app.put('/api/admin/markets/:id', requireAdminAuth, async (req, res) => {
    try {
      const conn = resolveAppsScriptConnection();
      if (!conn.appsScriptUrl) {
        res.status(400).json({ error: 'Connect your Google Sheet Apps Script URL first.' });
        return;
      }
      const data = await fetchAppsScript(conn.appsScriptUrl, {
        method: 'POST',
        payload: { action: 'updateMarket', id: req.params.id, market: req.body },
        secret: conn.secret
      });
      invalidateDbCache();
      broadcastSseChange('UPDATE', 'results', data.market || null);
      res.json(data);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to update market.' });
    }
  });

  app.delete('/api/admin/markets/:id', requireAdminAuth, async (req, res) => {
    try {
      const conn = resolveAppsScriptConnection();
      if (!conn.appsScriptUrl) {
        res.status(400).json({ error: 'Connect your Google Sheet Apps Script URL first.' });
        return;
      }
      const data = await fetchAppsScript(conn.appsScriptUrl, {
        method: 'POST',
        payload: { action: 'deleteMarket', id: req.params.id },
        secret: conn.secret
      });
      invalidateDbCache();
      broadcastSseChange('DELETE', 'results', { id: req.params.id });
      res.json(data);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to delete market.' });
    }
  });

  app.post('/api/admin/seed-defaults', requireAdminAuth, async (_req, res) => {
    try {
      const conn = resolveAppsScriptConnection();
      if (!conn.appsScriptUrl) {
        res.status(400).json({ error: 'Connect your Google Sheet Apps Script URL first.' });
        return;
      }
      const data = await fetchAppsScript(conn.appsScriptUrl, {
        method: 'POST',
        payload: { action: 'seedDefaults' },
        secret: conn.secret
      });
      invalidateDbCache();
      broadcastSseChange('SYNC', 'results', null);
      res.json(data);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to restore default markets.' });
    }
  });

  app.post('/api/admin/clear-history', requireAdminAuth, async (req, res) => {
    try {
      const conn = resolveAppsScriptConnection();
      if (!conn.appsScriptUrl) {
        res.status(400).json({ error: 'Connect your Google Sheet Apps Script URL first.' });
        return;
      }
      const data = await fetchAppsScript(conn.appsScriptUrl, {
        method: 'POST',
        payload: {
          action: 'clearHistory',
          resetCurrentNumbers: Boolean(req.body?.resetCurrentNumbers)
        },
        secret: conn.secret
      });
      invalidateDbCache();
      broadcastSseChange('SYNC', 'all', null);
      res.json(data);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to clear history.' });
    }
  });

  // ======================================================
  // PUBLIC READ ROUTES (READ-ONLY FROM APPS SCRIPT)
  // ======================================================

  app.get('/api/snapshot', async (req, res) => {
    try {
      const forceRefresh = req.query.fresh === '1';
      const db = await readDatabaseFromAppsScript({ forceRefresh });
      const payload = buildApiMarketsAndResults(db);
      res.json(payload);
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to load snapshot from Google Apps Script.'
      });
    }
  });

  app.get('/api/markets', async (req, res) => {
    try {
      const forceRefresh = req.query.fresh === '1';
      const db = await readDatabaseFromAppsScript({ forceRefresh });
      const { markets, sheetConfigured } = buildApiMarketsAndResults(db);
      res.json({ markets, sheetConfigured });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to load markets from Google Apps Script.'
      });
    }
  });

  app.get('/api/results', async (req, res) => {
    try {
      const forceRefresh = req.query.fresh === '1';
      const db = await readDatabaseFromAppsScript({ forceRefresh });
      const { results, sheetConfigured } = buildApiMarketsAndResults(db);
      res.json({ results, sheetConfigured });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to load results from Google Apps Script.'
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

      const db = await readDatabaseFromAppsScript();
      if (!db.connected) {
        res.json({ results: {} });
        return;
      }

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

      const db = await readDatabaseFromAppsScript();
      if (!db.connected) {
        res.json({ history: [] });
        return;
      }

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
