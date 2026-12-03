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
const OWNER_EMAIL = (process.env.ADMIN_EMAIL || 'abhinavkhurana2013@gmail.com').trim().toLowerCase();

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
      // Fallback below if bundled directory is read-only
    }
  }
  const tmpDir = path.join(os.tmpdir(), 'ng-results-data');
  try {
    if (!fs.existsSync(tmpDir)) {
      fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
    }
    const tmpDb = path.join(tmpDir, 'results-db.json');
    const bundledDb = path.join(BUNDLED_DATA_DIR, 'results-db.json');
    if (!fs.existsSync(tmpDb) && fs.existsSync(bundledDb)) {
      fs.copyFileSync(bundledDb, tmpDb);
    }
  } catch {
    // Ignore tmp copy errors; readDb falls back safely
  }
  return tmpDir;
}

const DATA_DIR = resolveWritableDataDir();
const DB_FILE = path.join(DATA_DIR, 'results-db.json');
const AUTH_FILE = path.join(DATA_DIR, 'admin-auth.json');
const SESSION_COOKIE_NAME = 'ng_admin_session';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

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

function sanitizeResultNumber(val) {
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
  if (!/^\d{1,4}$/.test(str)) {
    throw new Error('Result number must be digits only (e.g. 05, 42, 00) or left blank/XX.');
  }
  return str;
}

function extractIsoDate(raw) {
  if (!raw) return null;
  const str = String(raw).trim();
  const match = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

function formatShiftedDate(val) {
  const iso = extractIsoDate(val);
  return iso || '';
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

function createSeedMarkets() {
  const now = Date.now();
  const { istDateStr } = getISTDateTime();
  const defs = [
    { id: 'm-1', market_name: 'Disawer', draw_time: '05:15 AM', highlighted_yellow: true },
    { id: 'm-2', market_name: 'Dehli Noon', draw_time: '03:15 PM', highlighted_yellow: false },
    { id: 'm-3', market_name: 'Punjab Day', draw_time: '05:15 PM', highlighted_yellow: false },
    { id: 'm-4', market_name: 'Faridabad', draw_time: '06:15 PM', highlighted_yellow: true },
    { id: 'm-5', market_name: 'New faridabad', draw_time: '07:15 PM', highlighted_yellow: false },
    { id: 'm-6', market_name: 'Gaziabad', draw_time: '09:30 PM', highlighted_yellow: true },
    { id: 'm-7', market_name: 'New gaziabad', draw_time: '09:45 PM', highlighted_yellow: false },
    { id: 'm-8', market_name: 'Gali', draw_time: '11:30 PM', highlighted_yellow: true }
  ];

  return defs.map((d, idx) => ({
    id: d.id,
    market_name: d.market_name,
    today_number: null,
    yesterday_number: null,
    first_number: null,
    second_number: null,
    draw_time: d.draw_time,
    record_chart_url: '#',
    status: 'Active',
    highlighted_yellow: d.highlighted_yellow,
    highlight_yellow: d.highlighted_yellow,
    is_highlighted: d.highlighted_yellow,
    last_shifted_date: istDateStr,
    created_at: new Date(now - (defs.length - idx) * 10000).toISOString(),
    updated_at: new Date(now).toISOString()
  }));
}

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

function getSessionSecret() {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length >= 16) {
    return process.env.SESSION_SECRET.trim();
  }
  if (process.env.ADMIN_PASSWORD && process.env.ADMIN_PASSWORD.trim().length > 0) {
    return crypto
      .createHmac('sha256', process.env.ADMIN_PASSWORD.trim())
      .update('ng-results-session-signing-key-v1')
      .digest('hex');
  }
  return crypto.randomBytes(32).toString('hex');
}

const SESSION_SECRET = getSessionSecret();

function readDb() {
  try {
    ensureDataDir();
    if (!fs.existsSync(DB_FILE)) {
      const initial = {
        markets: createSeedMarkets(),
        dailyResults: []
      };
      atomicWriteJson(DB_FILE, initial);
      return initial;
    }
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      markets: Array.isArray(parsed?.markets) ? parsed.markets : createSeedMarkets(),
      dailyResults: Array.isArray(parsed?.dailyResults) ? parsed.dailyResults : []
    };
  } catch (err) {
    console.error('[DB Read Error] Using fallback results database:', err);
    return {
      markets: createSeedMarkets(),
      dailyResults: []
    };
  }
}

let writeQueue = Promise.resolve();
function withDbWrite(fn) {
  const next = writeQueue.then(() => {
    const db = readDb();
    const result = fn(db);
    atomicWriteJson(DB_FILE, db);
    return result;
  });
  writeQueue = next.catch(() => undefined);
  return next;
}

function normalizeMarketForApi(m) {
  const todayStr = m.today_number ? String(m.today_number) : 'XX';
  const yesterdayStr = m.yesterday_number ? String(m.yesterday_number) : '--';
  const isYellow = Boolean(m.highlighted_yellow || m.highlight_yellow || m.is_highlighted);
  return {
    ...m,
    today_number: todayStr,
    yesterday_number: yesterdayStr,
    first_number: todayStr,
    second_number: yesterdayStr,
    highlighted_yellow: isYellow,
    highlight_yellow: isYellow,
    is_highlighted: isYellow,
    last_shifted_date: formatShiftedDate(m.last_shifted_date)
  };
}

function upsertDailyResultInDb(db, marketName, resultDate, resultNum, marketId = null, drawTime = null) {
  const cleanName = marketName.trim();
  const cleanDate = extractIsoDate(resultDate);
  if (!cleanName || !cleanDate || cleanDate < DB_START_DATE) return null;
  if (!/^\d{1,4}$/.test(resultNum)) return null;

  const nowIso = new Date().toISOString();
  const idx = db.dailyResults.findIndex(
    (r) =>
      extractIsoDate(r.result_date) === cleanDate &&
      ((marketId && r.market_id && String(r.market_id) === String(marketId)) ||
        r.market_name.trim().toLowerCase() === cleanName.toLowerCase())
  );

  if (idx !== -1) {
    const existing = db.dailyResults[idx];
    const updated = {
      ...existing,
      market_id: marketId || existing.market_id,
      market_name: cleanName,
      result_date: cleanDate,
      result: resultNum,
      result_number: resultNum,
      draw_time: drawTime || existing.draw_time || null,
      updated_at: nowIso
    };
    db.dailyResults[idx] = updated;
    return updated;
  }

  const created = {
    id: `dr-${crypto.randomUUID()}`,
    market_id: marketId,
    market_name: cleanName,
    result_date: cleanDate,
    result: resultNum,
    result_number: resultNum,
    draw_time: drawTime,
    created_at: nowIso,
    updated_at: nowIso
  };
  db.dailyResults.push(created);
  return created;
}

function deleteDailyResultInDb(db, marketNames, resultDate, marketId = null) {
  const cleanDate = extractIsoDate(resultDate);
  if (!cleanDate) return [];
  const nameSet = new Set(
    (Array.isArray(marketNames) ? marketNames : [marketNames])
      .filter((n) => typeof n === 'string' && n.trim().length > 0)
      .map((n) => n.trim().toLowerCase())
  );
  const removed = [];
  db.dailyResults = db.dailyResults.filter((r) => {
    if (extractIsoDate(r.result_date) !== cleanDate) return true;
    const matchesId = marketId && r.market_id && String(r.market_id) === String(marketId);
    const matchesName = r.market_name && nameSet.has(r.market_name.trim().toLowerCase());
    if (matchesId || matchesName) {
      removed.push(r);
      return false;
    }
    return true;
  });
  return removed;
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
  setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(': ping\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 25000);
}

export async function runAutoShiftISTIfNeeded() {
  const { istDateStr, prevIstDateStr, istMinutes } = getISTDateTime();
  const currentDb = readDb();

  const needsAnyShift = currentDb.markets.some((m) => {
    const nameLower = (m.market_name || '').toLowerCase();
    const isGali = nameLower.includes('gali');
    const isDisawer =
      nameLower.includes('disawer') || nameLower.includes('desawar') || nameLower.includes('deshawar');
    let targetShiftMinutes = 0;
    if (isGali) targetShiftMinutes = 60;
    else if (isDisawer) targetShiftMinutes = 21;
    const lastShifted = formatShiftedDate(m.last_shifted_date);
    return istMinutes >= targetShiftMinutes && lastShifted !== istDateStr;
  });

  if (!needsAnyShift) {
    return false;
  }

  const shiftedRecords = await withDbWrite((db) => {
    const changed = [];

    for (const m of db.markets) {
      const nameLower = (m.market_name || '').toLowerCase();
      const isGali = nameLower.includes('gali');
      const isDisawer =
        nameLower.includes('disawer') || nameLower.includes('desawar') || nameLower.includes('deshawar');

      let targetShiftMinutes = 0;
      if (isGali) targetShiftMinutes = 60;
      else if (isDisawer) targetShiftMinutes = 21;

      const lastShifted = formatShiftedDate(m.last_shifted_date);
      if (istMinutes >= targetShiftMinutes && lastShifted !== istDateStr) {
        const curToday = m.today_number ? String(m.today_number) : null;
        const curYest = m.yesterday_number ? String(m.yesterday_number) : null;
        const newYest = curToday !== null ? curToday : curYest;

        if (curToday !== null) {
          upsertDailyResultInDb(db, m.market_name, prevIstDateStr, curToday, m.id, m.draw_time);
        }

        m.yesterday_number = newYest;
        m.second_number = newYest;
        m.today_number = null;
        m.first_number = null;
        m.last_shifted_date = istDateStr;
        m.updated_at = new Date().toISOString();
        changed.push(m);
      }
    }

    return changed;
  });

  if (shiftedRecords.length > 0) {
    for (const rec of shiftedRecords) {
      broadcastSseChange('UPDATE', 'results', normalizeMarketForApi(rec));
    }
    return true;
  }
  return false;
}

const loginAttempts = new Map();

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length > 0) {
    return fwd.split(',')[0].trim();
  }
  return req.ip || 'unknown';
}

function checkRateLimit(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    return { allowed: true };
  }
  if (entry.count >= 8) {
    return { allowed: false, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
  }
  return { allowed: true };
}

function recordFailedLogin(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 });
  } else {
    entry.count += 1;
  }
}

function clearLoginAttempts(ip) {
  loginAttempts.delete(ip);
}

function isEnvPasswordConfigured() {
  return Boolean(process.env.ADMIN_PASSWORD && process.env.ADMIN_PASSWORD.trim().length > 0);
}

function readStoredAdminAuth() {
  if (!fs.existsSync(AUTH_FILE)) return null;
  try {
    const raw = fs.readFileSync(AUTH_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && parsed.email && parsed.salt && parsed.passwordHash) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

function isAuthConfigured() {
  return isEnvPasswordConfigured() || Boolean(readStoredAdminAuth());
}

function verifyPasswordHash(password, salt, expectedHex) {
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function verifyEnvPassword(password, expectedPassword) {
  const a = crypto.createHash('sha256').update(password).digest();
  const b = crypto.createHash('sha256').update(expectedPassword).digest();
  return crypto.timingSafeEqual(a, b);
}

function signSessionToken(email) {
  const now = Date.now();
  const payloadObj = {
    email,
    iat: now,
    exp: now + SESSION_TTL_MS
  };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sigB64 = crypto.createHmac('sha256', SESSION_SECRET).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sigB64}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(payloadB64).digest('base64url');
  const sigBuf = Buffer.from(sigB64);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!parsed.exp || parsed.exp < Date.now()) return null;
    if (!parsed.email || parsed.email.toLowerCase() !== OWNER_EMAIL) return null;
    return { email: parsed.email.toLowerCase() };
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function getRequestSession(req) {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const bearerToken = authHeader.slice(7).trim();
    const verified = verifySessionToken(bearerToken);
    if (verified) return { ...verified, authType: 'bearer' };
  }
  const cookies = parseCookies(req);
  if (cookies[SESSION_COOKIE_NAME]) {
    const verified = verifySessionToken(cookies[SESSION_COOKIE_NAME]);
    if (verified) return { ...verified, authType: 'cookie' };
  }
  return null;
}

function setSessionCookie(req, res, token) {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    'HttpOnly'
  ];
  if (isHttps) {
    parts.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req, res) {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const parts = [`${SESSION_COOKIE_NAME}=`, 'Path=/', 'Max-Age=0', 'HttpOnly'];
  if (isHttps) {
    parts.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function hasValidCsrfOriginOrHeader(req) {
  const xrw = req.headers['x-requested-with'];
  if (typeof xrw === 'string' && xrw.trim().length > 0) {
    return true;
  }
  const origin = req.headers.origin;
  const host = (req.headers['x-forwarded-host'] || req.headers.host || '').toString().split(',')[0].trim();
  if (typeof origin === 'string' && host) {
    try {
      const originHost = new URL(origin).host;
      if (originHost === host) return true;
    } catch {
      return false;
    }
  }
  return false;
}

function requireAdminAuth(req, res, next) {
  const session = getRequestSession(req);
  if (!session) {
    res.status(401).json({ error: 'Unauthorized: Password required.' });
    return;
  }
  if (
    session.authType === 'cookie' &&
    ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase()) &&
    !hasValidCsrfOriginOrHeader(req)
  ) {
    res.status(403).json({ error: 'Forbidden: Invalid request origin.' });
    return;
  }
  next();
}

export async function createApiApp() {
  ensureDataDir();
  readDb();
  await runAutoShiftISTIfNeeded();

  const app = express();
  app.set('trust proxy', 1);

  // Global security headers
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer-when-downgrade');
    next();
  });

  // Strictly block direct HTTP access to server-only /data files
  app.use('/data', (_req, res) => {
    res.status(404).send('Not Found');
  });
  app.use((req, res, next) => {
    const lower = req.path.toLowerCase();
    if (
      lower.includes('admin-auth.json') ||
      lower.includes('results-db.json') ||
      lower === '/server.ts'
    ) {
      res.status(404).send('Not Found');
      return;
    }
    next();
  });

  // Guard for serverless runtimes that pre-parse req.body before Express middleware
  app.use((req, _res, next) => {
    if (typeof req.body === 'string') {
      try {
        req.body = JSON.parse(req.body);
      } catch {
        // leave as-is if not JSON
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
    res.json({ ok: true, engine: IS_VERCEL ? 'vercel-serverless' : 'local-server' });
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

  app.get('/api/markets', async (_req, res) => {
    try {
      await runAutoShiftISTIfNeeded();
      const db = readDb();
      const sorted = [...db.markets]
        .sort((a, b) => parseTimeToMinutes(a.draw_time) - parseTimeToMinutes(b.draw_time))
        .map(normalizeMarketForApi);
      res.json({ markets: sorted });
    } catch (err) {
      console.error('[API /api/markets error]:', err);
      res.status(500).json({ error: 'Failed to load markets.' });
    }
  });

  app.get('/api/results', async (_req, res) => {
    try {
      await runAutoShiftISTIfNeeded();
      const db = readDb();
      const { istDateStr, prevIstDateStr } = getISTDateTime();
      const mergedMap = new Map();

      for (const item of db.dailyResults) {
        const normDate = extractIsoDate(item.result_date);
        if (!normDate || normDate < DB_START_DATE || !item.market_name || !item.result) continue;
        const key = `${item.market_name.trim().toLowerCase()}|${normDate}`;
        mergedMap.set(key, {
          ...item,
          market_name: item.market_name.trim(),
          result_date: normDate,
          result: String(item.result),
          result_number: String(item.result_number || item.result)
        });
      }

      for (const m of db.markets) {
        const todayRes = m.today_number ? String(m.today_number) : null;
        const yestRes = m.yesterday_number ? String(m.yesterday_number) : null;

        if (m.market_name && todayRes && todayRes !== 'XX' && todayRes !== '--') {
          const keyToday = `${m.market_name.trim().toLowerCase()}|${istDateStr}`;
          if (!mergedMap.has(keyToday)) {
            mergedMap.set(keyToday, {
              id: `live-today-${m.id}`,
              market_id: m.id,
              market_name: m.market_name.trim(),
              result_date: istDateStr,
              result: todayRes,
              result_number: todayRes,
              draw_time: m.draw_time,
              created_at: m.created_at,
              updated_at: m.updated_at
            });
          }
        }

        if (m.market_name && yestRes && yestRes !== 'XX' && yestRes !== '--') {
          const keyYest = `${m.market_name.trim().toLowerCase()}|${prevIstDateStr}`;
          if (!mergedMap.has(keyYest)) {
            mergedMap.set(keyYest, {
              id: `live-yest-${m.id}`,
              market_id: m.id,
              market_name: m.market_name.trim(),
              result_date: prevIstDateStr,
              result: yestRes,
              result_number: yestRes,
              draw_time: m.draw_time,
              created_at: m.created_at,
              updated_at: m.updated_at
            });
          }
        }
      }

      const list = Array.from(mergedMap.values()).sort((a, b) =>
        String(b.result_date || '').localeCompare(String(a.result_date || ''))
      );
      res.json({ results: list });
    } catch (err) {
      console.error('[API /api/results error]:', err);
      res.status(500).json({ error: 'Failed to load results.' });
    }
  });

  app.get('/api/daily-results', async (req, res) => {
    try {
      await runAutoShiftISTIfNeeded();
      const dateParam = extractIsoDate(req.query.date);
      if (!dateParam || dateParam < DB_START_DATE) {
        res.json({ results: {} });
        return;
      }
      const db = readDb();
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
        for (const m of db.markets) {
          const val = dateParam === istDateStr ? m.today_number : m.yesterday_number;
          if (m.market_name && val && val !== 'XX' && val !== '--') {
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
      console.error('[API /api/daily-results error]:', err);
      res.status(500).json({ error: 'Failed to load daily results.' });
    }
  });

  app.get('/api/market-history', async (req, res) => {
    try {
      await runAutoShiftISTIfNeeded();
      const marketName = typeof req.query.market === 'string' ? req.query.market.trim() : '';
      const yearMonth = typeof req.query.month === 'string' ? req.query.month.trim() : 'ALL';
      const marketId = typeof req.query.marketId === 'string' ? req.query.marketId.trim() : '';
      const isAllMarkets = !marketName || marketName.toUpperCase() === 'ALL';

      const db = readDb();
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
        historyMap.set(key, {
          ...item,
          result_date: normDate
        });
      }

      for (const m of db.markets) {
        const matchesMarket =
          isAllMarkets ||
          (marketId && String(m.id) === marketId) ||
          m.market_name.trim().toLowerCase() === marketName.toLowerCase();
        if (!matchesMarket) continue;

        const pairs = [
          { date: istDateStr, val: m.today_number, prefix: 'live-today' },
          { date: prevIstDateStr, val: m.yesterday_number, prefix: 'live-yest' }
        ];
        for (const pair of pairs) {
          if (!pair.val || pair.val === 'XX' || pair.val === '--') continue;
          if (pair.date < DB_START_DATE) continue;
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
              result: String(pair.val),
              result_number: String(pair.val),
              draw_time: m.draw_time,
              created_at: m.created_at,
              updated_at: m.updated_at
            });
          }
        }
      }

      const list = Array.from(historyMap.values()).sort((a, b) =>
        String(b.result_date || '').localeCompare(String(a.result_date || ''))
      );
      res.json({ history: list });
    } catch (err) {
      console.error('[API /api/market-history error]:', err);
      res.status(500).json({ error: 'Failed to load market history.' });
    }
  });

  app.get('/api/admin/auth-status', (req, res) => {
    const session = getRequestSession(req);
    const setupRequired = !isAuthConfigured();
    if (session) {
      res.json({
        authenticated: true,
        setupRequired,
        envManaged: isEnvPasswordConfigured(),
        email: session.email
      });
    } else {
      res.json({
        authenticated: false,
        setupRequired,
        envManaged: isEnvPasswordConfigured()
      });
    }
  });

  app.post('/api/admin/setup', (req, res) => {
    try {
      if (isAuthConfigured()) {
        res.status(403).json({ error: 'Admin password is already set. Please enter your password to unlock.' });
        return;
      }
      const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';

      if (password.length < 6 || password.length > 128) {
        res.status(400).json({ error: 'Password must be between 6 and 128 characters.' });
        return;
      }

      const salt = crypto.randomBytes(16).toString('hex');
      const passwordHash = crypto.scryptSync(password, salt, 64).toString('hex');
      const nowIso = new Date().toISOString();
      const record = {
        email: OWNER_EMAIL,
        salt,
        passwordHash,
        createdAt: nowIso,
        updatedAt: nowIso
      };

      atomicWriteJson(AUTH_FILE, record, 0o600);
      const token = signSessionToken(OWNER_EMAIL);
      setSessionCookie(req, res, token);
      res.json({ ok: true, token, email: OWNER_EMAIL });
    } catch (err) {
      console.error('[API /api/admin/setup error]:', err);
      res.status(500).json({ error: 'Failed to save admin password on server.' });
    }
  });

  app.post('/api/admin/login', (req, res) => {
    try {
      const ip = getClientIp(req);
      const rate = checkRateLimit(ip);
      if (!rate.allowed) {
        res.status(429).json({
          error: `Too many failed attempts. Please wait ${rate.retryAfterSec} seconds and try again.`
        });
        return;
      }

      if (!isAuthConfigured()) {
        res.status(400).json({ error: 'Admin password setup is required first.' });
        return;
      }

      const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';

      if (!password) {
        recordFailedLogin(ip);
        res.status(401).json({ error: 'Please enter your password.' });
        return;
      }

      let valid = false;
      if (isEnvPasswordConfigured()) {
        valid = verifyEnvPassword(password, process.env.ADMIN_PASSWORD.trim());
      } else {
        const stored = readStoredAdminAuth();
        valid = Boolean(stored && verifyPasswordHash(password, stored.salt, stored.passwordHash));
      }

      if (!valid) {
        recordFailedLogin(ip);
        res.status(401).json({ error: 'Incorrect password.' });
        return;
      }

      clearLoginAttempts(ip);
      const token = signSessionToken(OWNER_EMAIL);
      setSessionCookie(req, res, token);
      res.json({ ok: true, token, email: OWNER_EMAIL });
    } catch (err) {
      console.error('[API /api/admin/login error]:', err);
      res.status(500).json({ error: 'Login failed on server.' });
    }
  });

  app.post('/api/admin/logout', (req, res) => {
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  app.post('/api/admin/change-password', requireAdminAuth, (req, res) => {
    try {
      if (isEnvPasswordConfigured()) {
        res.status(400).json({ error: 'Admin password is managed by server environment variable.' });
        return;
      }
      const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword.trim() : '';
      const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword.trim() : '';
      if (newPassword.length < 6 || newPassword.length > 128) {
        res.status(400).json({ error: 'New password must be between 6 and 128 characters.' });
        return;
      }
      const stored = readStoredAdminAuth();
      if (!stored || !verifyPasswordHash(currentPassword, stored.salt, stored.passwordHash)) {
        res.status(401).json({ error: 'Current password is incorrect.' });
        return;
      }

      const salt = crypto.randomBytes(16).toString('hex');
      const passwordHash = crypto.scryptSync(newPassword, salt, 64).toString('hex');
      atomicWriteJson(
        AUTH_FILE,
        {
          ...stored,
          salt,
          passwordHash,
          updatedAt: new Date().toISOString()
        },
        0o600
      );
      res.json({ ok: true });
    } catch (err) {
      console.error('[API /api/admin/change-password error]:', err);
      res.status(500).json({ error: 'Failed to update password.' });
    }
  });

  app.post('/api/admin/markets', requireAdminAuth, async (req, res) => {
    try {
      const marketName = typeof req.body?.market_name === 'string' ? req.body.market_name.trim() : '';
      if (!marketName || marketName.length > 80) {
        res.status(400).json({ error: 'Market name is required (max 80 chars).' });
        return;
      }

      const todayNum = sanitizeResultNumber(req.body?.today_number ?? req.body?.first_number);
      const yesterdayNum = sanitizeResultNumber(req.body?.yesterday_number ?? req.body?.second_number);
      const drawTime =
        typeof req.body?.draw_time === 'string' && req.body.draw_time.trim()
          ? req.body.draw_time.trim().slice(0, 30)
          : '12:00 PM';
      const chartUrl =
        typeof req.body?.record_chart_url === 'string' && req.body.record_chart_url.trim()
          ? req.body.record_chart_url.trim().slice(0, 300)
          : '#';
      const status = req.body?.status === 'Hidden' ? 'Hidden' : 'Active';
      const isHighlighted = Boolean(
        req.body?.highlighted_yellow ?? req.body?.highlight_yellow ?? req.body?.is_highlighted
      );
      const { istDateStr, prevIstDateStr } = getISTDateTime();
      const nowIso = new Date().toISOString();

      const outcome = await withDbWrite((db) => {
        const duplicate = db.markets.find(
          (m) => m.market_name.trim().toLowerCase() === marketName.toLowerCase()
        );
        if (duplicate) {
          throw new Error(`Market "${marketName}" already exists.`);
        }
        const record = {
          id: `m-${crypto.randomUUID()}`,
          market_name: marketName,
          today_number: todayNum,
          yesterday_number: yesterdayNum,
          first_number: todayNum,
          second_number: yesterdayNum,
          draw_time: drawTime,
          record_chart_url: chartUrl,
          status,
          highlighted_yellow: isHighlighted,
          highlight_yellow: isHighlighted,
          is_highlighted: isHighlighted,
          last_shifted_date: formatShiftedDate(req.body?.last_shifted_date) || istDateStr,
          created_at: nowIso,
          updated_at: nowIso
        };
        db.markets.push(record);
        const todayDaily = todayNum
          ? upsertDailyResultInDb(db, record.market_name, istDateStr, todayNum, record.id, record.draw_time)
          : null;
        const yestDaily = yesterdayNum
          ? upsertDailyResultInDb(db, record.market_name, prevIstDateStr, yesterdayNum, record.id, record.draw_time)
          : null;
        return { record, todayDaily, yestDaily };
      });

      const normalized = normalizeMarketForApi(outcome.record);
      broadcastSseChange('INSERT', 'results', normalized);
      if (outcome.todayDaily) {
        broadcastSseChange('UPDATE', 'all_results', outcome.todayDaily);
      }
      if (outcome.yestDaily) {
        broadcastSseChange('UPDATE', 'all_results', outcome.yestDaily);
      }
      res.status(201).json({ market: normalized });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to create market.';
      res.status(400).json({ error: msg });
    }
  });

  app.put('/api/admin/markets/:id', requireAdminAuth, async (req, res) => {
    try {
      const id = String(req.params.id || '').trim();
      const marketName = typeof req.body?.market_name === 'string' ? req.body.market_name.trim() : '';
      if (!marketName || marketName.length > 80) {
        res.status(400).json({ error: 'Market name is required (max 80 chars).' });
        return;
      }

      const todayNum = sanitizeResultNumber(req.body?.today_number ?? req.body?.first_number);
      const yesterdayNum = sanitizeResultNumber(req.body?.yesterday_number ?? req.body?.second_number);
      const drawTime =
        typeof req.body?.draw_time === 'string' && req.body.draw_time.trim()
          ? req.body.draw_time.trim().slice(0, 30)
          : '12:00 PM';
      const chartUrl =
        typeof req.body?.record_chart_url === 'string' && req.body.record_chart_url.trim()
          ? req.body.record_chart_url.trim().slice(0, 300)
          : '#';
      const status = req.body?.status === 'Hidden' ? 'Hidden' : 'Active';
      const isHighlighted = Boolean(
        req.body?.highlighted_yellow ?? req.body?.highlight_yellow ?? req.body?.is_highlighted
      );
      const { istDateStr, prevIstDateStr } = getISTDateTime();

      const outcome = await withDbWrite((db) => {
        const idx = db.markets.findIndex((m) => String(m.id) === id);
        if (idx === -1) return null;
        const existing = db.markets[idx];
        const prevNameLower = (existing.market_name || '').trim().toLowerCase();
        const nextRec = {
          ...existing,
          market_name: marketName,
          today_number: todayNum,
          yesterday_number: yesterdayNum,
          first_number: todayNum,
          second_number: yesterdayNum,
          draw_time: drawTime,
          record_chart_url: chartUrl,
          status,
          highlighted_yellow: isHighlighted,
          highlight_yellow: isHighlighted,
          is_highlighted: isHighlighted,
          last_shifted_date: formatShiftedDate(req.body?.last_shifted_date) || existing.last_shifted_date || istDateStr,
          updated_at: new Date().toISOString()
        };
        db.markets[idx] = nextRec;

        if (prevNameLower && prevNameLower !== marketName.toLowerCase()) {
          for (const r of db.dailyResults) {
            const matchesId = r.market_id && String(r.market_id) === String(nextRec.id);
            const matchesOldName = r.market_name && r.market_name.trim().toLowerCase() === prevNameLower;
            if (matchesId || matchesOldName) {
              r.market_id = nextRec.id;
              r.market_name = marketName;
            }
          }
        }

        let todayDaily = null;
        if (todayNum) {
          todayDaily = upsertDailyResultInDb(db, nextRec.market_name, istDateStr, todayNum, nextRec.id, nextRec.draw_time);
        } else {
          deleteDailyResultInDb(db, [existing.market_name, nextRec.market_name], istDateStr, nextRec.id);
        }

        let yestDaily = null;
        if (yesterdayNum) {
          yestDaily = upsertDailyResultInDb(db, nextRec.market_name, prevIstDateStr, yesterdayNum, nextRec.id, nextRec.draw_time);
        } else {
          deleteDailyResultInDb(db, [existing.market_name, nextRec.market_name], prevIstDateStr, nextRec.id);
        }

        return { nextRec, todayDaily, yestDaily };
      });

      if (!outcome) {
        res.status(404).json({ error: 'Market not found.' });
        return;
      }

      const normalized = normalizeMarketForApi(outcome.nextRec);
      broadcastSseChange('UPDATE', 'results', normalized);
      if (outcome.todayDaily) {
        broadcastSseChange('UPDATE', 'all_results', outcome.todayDaily);
      } else {
        broadcastSseChange('DELETE', 'all_results', {
          market_id: normalized.id,
          market_name: normalized.market_name,
          result_date: istDateStr
        });
      }
      if (outcome.yestDaily) {
        broadcastSseChange('UPDATE', 'all_results', outcome.yestDaily);
      } else {
        broadcastSseChange('DELETE', 'all_results', {
          market_id: normalized.id,
          market_name: normalized.market_name,
          result_date: prevIstDateStr
        });
      }
      res.json({ market: normalized });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update market.';
      res.status(400).json({ error: msg });
    }
  });

  app.delete('/api/admin/markets/:id', requireAdminAuth, async (req, res) => {
    try {
      const id = String(req.params.id || '').trim();
      const deleted = await withDbWrite((db) => {
        const idx = db.markets.findIndex((m) => String(m.id) === id);
        if (idx === -1) return null;
        const [removed] = db.markets.splice(idx, 1);
        return removed;
      });

      if (!deleted) {
        res.status(404).json({ error: 'Market not found.' });
        return;
      }

      broadcastSseChange('DELETE', 'results', { id: deleted.id, market_name: deleted.market_name });
      res.json({ ok: true });
    } catch (err) {
      console.error('[API DELETE /api/admin/markets error]:', err);
      res.status(500).json({ error: 'Failed to delete market.' });
    }
  });

  app.post('/api/admin/daily-result', requireAdminAuth, async (req, res) => {
    try {
      const marketName = typeof req.body?.market_name === 'string' ? req.body.market_name.trim() : '';
      const resultDate = extractIsoDate(req.body?.result_date);
      const rawNum = req.body?.result_number ?? req.body?.result;
      const numVal = sanitizeResultNumber(rawNum);
      const marketId = typeof req.body?.market_id === 'string' ? req.body.market_id.trim() : null;

      if (!marketName || !resultDate) {
        res.status(400).json({ error: 'Market name and valid YYYY-MM-DD date are required.' });
        return;
      }
      if (resultDate < DB_START_DATE) {
        res.status(400).json({ error: `Date must be on or after ${DB_START_DATE}.` });
        return;
      }

      const { istDateStr, prevIstDateStr } = getISTDateTime();

      const outcome = await withDbWrite((db) => {
        const matchedMarket = db.markets.find(
          (m) =>
            (marketId && String(m.id) === marketId) ||
            m.market_name.trim().toLowerCase() === marketName.toLowerCase()
        );

        let savedDaily = null;
        if (numVal !== null) {
          savedDaily = upsertDailyResultInDb(
            db,
            matchedMarket ? matchedMarket.market_name : marketName,
            resultDate,
            numVal,
            matchedMarket ? matchedMarket.id : marketId,
            matchedMarket ? matchedMarket.draw_time : null
          );
        } else {
          deleteDailyResultInDb(
            db,
            matchedMarket ? [marketName, matchedMarket.market_name] : [marketName],
            resultDate,
            matchedMarket ? matchedMarket.id : marketId
          );
        }

        if (matchedMarket) {
          if (resultDate === istDateStr) {
            matchedMarket.today_number = numVal;
            matchedMarket.first_number = numVal;
            matchedMarket.last_shifted_date = istDateStr;
            matchedMarket.updated_at = new Date().toISOString();
          } else if (resultDate === prevIstDateStr) {
            matchedMarket.yesterday_number = numVal;
            matchedMarket.second_number = numVal;
            matchedMarket.updated_at = new Date().toISOString();
          }
        }

        return { savedDaily, matchedMarket };
      });

      if (outcome.matchedMarket) {
        broadcastSseChange('UPDATE', 'results', normalizeMarketForApi(outcome.matchedMarket));
      }
      if (outcome.savedDaily) {
        broadcastSseChange('UPDATE', 'all_results', outcome.savedDaily);
      } else {
        broadcastSseChange('DELETE', 'all_results', {
          market_id: outcome.matchedMarket ? outcome.matchedMarket.id : marketId,
          market_name: outcome.matchedMarket ? outcome.matchedMarket.market_name : marketName,
          result_date: resultDate
        });
      }

      res.json({
        ok: true,
        dailyResult: outcome.savedDaily,
        market: outcome.matchedMarket ? normalizeMarketForApi(outcome.matchedMarket) : null
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save daily result.';
      res.status(400).json({ error: msg });
    }
  });

  app.post('/api/admin/seed-defaults', requireAdminAuth, async (_req, res) => {
    try {
      const added = await withDbWrite((db) => {
        const defaults = createSeedMarkets();
        const inserted = [];
        for (const def of defaults) {
          const exists = db.markets.some(
            (m) => m.market_name.trim().toLowerCase() === def.market_name.trim().toLowerCase()
          );
          if (!exists) {
            db.markets.push(def);
            inserted.push(def);
          }
        }
        return inserted;
      });

      for (const m of added) {
        broadcastSseChange('INSERT', 'results', normalizeMarketForApi(m));
      }
      res.json({ ok: true, addedCount: added.length });
    } catch (err) {
      console.error('[API /api/admin/seed-defaults error]:', err);
      res.status(500).json({ error: 'Failed to restore default markets.' });
    }
  });

  app.post('/api/admin/reset-history', requireAdminAuth, async (req, res) => {
    try {
      const resetCurrent = Boolean(req.body?.resetCurrentNumbers);
      await withDbWrite((db) => {
        db.dailyResults = [];
        if (resetCurrent) {
          const nowIso = new Date().toISOString();
          for (const m of db.markets) {
            m.today_number = null;
            m.yesterday_number = null;
            m.first_number = null;
            m.second_number = null;
            m.updated_at = nowIso;
          }
        }
      });
      broadcastSseChange('UPDATE', 'all_results', null);
      res.json({ ok: true });
    } catch (err) {
      console.error('[API /api/admin/reset-history error]:', err);
      res.status(500).json({ error: 'Failed to reset historical results.' });
    }
  });

  // Return clean JSON errors for any unexpected middleware/body-parser failures
  app.use((err, _req, res, _next) => {
    console.error('[API Unhandled Error]:', err);
    if (!res.headersSent) {
      res.status(err?.status || 500).json({ error: err?.message || 'Internal server error.' });
    }
  });

  return app;
}
