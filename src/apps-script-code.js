export const APPS_SCRIPT_CODE = `// ============================================================================
// NEW GAZIABAD RESULTS — GOOGLE APPS SCRIPT DATABASE CONNECTOR (Code.gs)
// ============================================================================
// How to install in a brand-new Google Sheet:
// 1. Open https://sheets.new to create a new Google Sheet.
// 2. Click Extensions -> Apps Script.
// 3. Delete any existing code, paste this entire script, and click Save.
// 4. Click Deploy -> New deployment -> Select type: Web app.
//    - Execute as: Me
//    - Who has access: Anyone
// 5. Click Deploy, authorize access, and copy the Web App URL (/exec).
// 6. Paste that Web App URL into /updateresult on your website!
// ============================================================================

var API_SECRET = ''; // Optional: leave blank or set a secret key matching APPS_SCRIPT_SECRET

var DB_START_DATE = '2026-08-10';
var MARKETS_TAB = 'Markets';
var DAILY_TAB = 'DailyResults';

var MARKETS_HEADERS = [
  'id',
  'market_name',
  'today_number',
  'yesterday_number',
  'draw_time',
  'status',
  'highlighted_yellow',
  'last_shifted_date',
  'updated_at'
];

var DAILY_HEADERS = [
  'id',
  'market_id',
  'market_name',
  'result_date',
  'result_number',
  'draw_time',
  'updated_at'
];

var DEFAULT_MARKETS = [
  { id: 'm-1', market_name: 'Disawer', draw_time: '05:15 AM', highlighted_yellow: true },
  { id: 'm-2', market_name: 'Dehli Noon', draw_time: '03:15 PM', highlighted_yellow: false },
  { id: 'm-3', market_name: 'Punjab Day', draw_time: '05:15 PM', highlighted_yellow: false },
  { id: 'm-4', market_name: 'Faridabad', draw_time: '06:15 PM', highlighted_yellow: true },
  { id: 'm-5', market_name: 'New faridabad', draw_time: '07:15 PM', highlighted_yellow: false },
  { id: 'm-6', market_name: 'Gaziabad', draw_time: '09:30 PM', highlighted_yellow: true },
  { id: 'm-7', market_name: 'New gaziabad', draw_time: '09:45 PM', highlighted_yellow: false },
  { id: 'm-8', market_name: 'Gali', draw_time: '11:30 PM', highlighted_yellow: true }
];

function doGet(e) {
  try {
    if (API_SECRET && (!e || !e.parameter || e.parameter.secret !== API_SECRET)) {
      return jsonOut_({ ok: false, error: 'Unauthorized Apps Script request.' });
    }

    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var schema = getSchemaReadOnly_(ss);
    if (!schema) {
      var lock = LockService.getScriptLock();
      lock.waitLock(15000);
      try {
        schema = ensureSchema_(ss);
      } finally {
        lock.releaseLock();
      }
    }

    if (e && e.parameter && e.parameter.action === 'ping') {
      var mCount = Math.max(0, schema.marketsSheet.getLastRow() - 1);
      var dCount = Math.max(0, schema.dailySheet.getLastRow() - 1);
      return jsonOut_({
        ok: true,
        spreadsheetName: ss.getName(),
        spreadsheetId: ss.getId(),
        marketsCount: mCount,
        dailyCount: dCount
      });
    }

    var markets = readMarkets_(schema.marketsSheet);
    var dailyResults = readDailyResults_(schema.dailySheet);

    return jsonOut_({
      ok: true,
      spreadsheetName: ss.getName(),
      spreadsheetId: ss.getId(),
      markets: markets,
      dailyResults: dailyResults
    });
  } catch (err) {
    return jsonOut_({ ok: false, error: err && err.message ? err.message : String(err) });
  }
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    var raw = e && e.postData && e.postData.contents ? e.postData.contents : '{}';
    var body = JSON.parse(raw);

    if (API_SECRET && body.secret !== API_SECRET) {
      return jsonOut_({ ok: false, error: 'Invalid Apps Script secret key.' });
    }

    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var schema = ensureSchema_(ss);
    var action = String(body.action || 'ping');

    if (action === 'ping') {
      return jsonOut_({
        ok: true,
        spreadsheetName: ss.getName(),
        spreadsheetId: ss.getId(),
        marketsCount: Math.max(0, schema.marketsSheet.getLastRow() - 1),
        dailyCount: Math.max(0, schema.dailySheet.getLastRow() - 1)
      });
    }

    if (action === 'saveDailyResult') {
      return jsonOut_(handleSaveDailyResult_(schema, body));
    }
    if (action === 'addMarket') {
      return jsonOut_(handleAddMarket_(schema, body.market || {}));
    }
    if (action === 'updateMarket') {
      return jsonOut_(handleUpdateMarket_(schema, body.id, body.market || {}));
    }
    if (action === 'deleteMarket') {
      return jsonOut_(handleDeleteMarket_(schema, body.id));
    }
    if (action === 'seedDefaults') {
      return jsonOut_(handleSeedDefaults_(schema));
    }
    if (action === 'clearHistory') {
      return jsonOut_(handleClearHistory_(schema, Boolean(body.resetCurrentNumbers)));
    }
    if (action === 'autoShiftIST') {
      return jsonOut_(handleAutoShiftIST_(schema));
    }

    return jsonOut_({ ok: false, error: 'Unknown action: ' + action });
  } catch (err) {
    return jsonOut_({ ok: false, error: err && err.message ? err.message : String(err) });
  } finally {
    lock.releaseLock();
  }
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function getISTInfo_() {
  var now = new Date();
  var istDateStr = Utilities.formatDate(now, 'Asia/Kolkata', 'yyyy-MM-dd');
  var prevDate = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  var prevIstDateStr = Utilities.formatDate(prevDate, 'Asia/Kolkata', 'yyyy-MM-dd');
  var hour = parseInt(Utilities.formatDate(now, 'Asia/Kolkata', 'H'), 10);
  var minute = parseInt(Utilities.formatDate(now, 'Asia/Kolkata', 'm'), 10);
  return {
    istDateStr: istDateStr,
    prevIstDateStr: prevIstDateStr,
    istMinutes: hour * 60 + minute,
    nowIso: now.toISOString()
  };
}

function cleanResultToken_(val, emptyToken) {
  if (val === null || val === undefined) return emptyToken;
  var str = String(val).trim();
  var upper = str.toUpperCase();
  var lower = str.toLowerCase();
  if (str === '' || upper === 'XX' || str === '--' || lower === 'null' || lower === 'undefined') {
    return emptyToken;
  }
  return str;
}

function parseBool_(val) {
  if (val === true) return true;
  var s = String(val === null || val === undefined ? '' : val).trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes' || s === 'y';
}

function getSchemaReadOnly_(ss) {
  var marketsSheet = ss.getSheetByName(MARKETS_TAB);
  var dailySheet = ss.getSheetByName(DAILY_TAB);
  if (!marketsSheet || !dailySheet || marketsSheet.getLastRow() === 0 || dailySheet.getLastRow() === 0) {
    return null;
  }
  return { marketsSheet: marketsSheet, dailySheet: dailySheet };
}

function ensureSchema_(ss) {
  var marketsSheet = ss.getSheetByName(MARKETS_TAB);
  if (!marketsSheet) {
    marketsSheet = ss.insertSheet(MARKETS_TAB);
  }
  if (marketsSheet.getLastRow() === 0) {
    marketsSheet.getRange('A:I').setNumberFormat('@');
    marketsSheet.getRange(1, 1, 1, MARKETS_HEADERS.length).setValues([MARKETS_HEADERS]);
    var ist = getISTInfo_();
    var seedRows = DEFAULT_MARKETS.map(function (m) {
      return [
        m.id,
        m.market_name,
        'XX',
        '--',
        m.draw_time,
        'Active',
        m.highlighted_yellow ? 'true' : 'false',
        ist.istDateStr,
        ist.nowIso
      ];
    });
    marketsSheet.getRange(2, 1, seedRows.length, MARKETS_HEADERS.length).setValues(seedRows);
  }

  var dailySheet = ss.getSheetByName(DAILY_TAB);
  if (!dailySheet) {
    dailySheet = ss.insertSheet(DAILY_TAB);
  }
  if (dailySheet.getLastRow() === 0) {
    dailySheet.getRange('A:G').setNumberFormat('@');
    dailySheet.getRange(1, 1, 1, DAILY_HEADERS.length).setValues([DAILY_HEADERS]);
  }

  return { marketsSheet: marketsSheet, dailySheet: dailySheet };
}

function readMarkets_(sheet) {
  var lastRow = sheet.getLastRow();
  if (lastRow <= 1) return [];
  var values = sheet.getRange(1, 1, lastRow, MARKETS_HEADERS.length).getDisplayValues();
  var headers = values[0].map(function (h) { return String(h || '').trim().toLowerCase(); });
  var out = [];

  for (var i = 1; i < values.length; i++) {
    var row = values[i];
    if (!row || row.join('').trim() === '') continue;
    var obj = {};
    for (var c = 0; c < headers.length; c++) {
      if (headers[c]) obj[headers[c]] = String(row[c] || '').trim();
    }
    if (!obj.market_name) continue;
    out.push({
      id: obj.id || ('m-' + i),
      market_name: obj.market_name,
      today_number: cleanResultToken_(obj.today_number, 'XX'),
      yesterday_number: cleanResultToken_(obj.yesterday_number, '--'),
      draw_time: obj.draw_time || '12:00 PM',
      status: obj.status === 'Hidden' ? 'Hidden' : 'Active',
      highlighted_yellow: parseBool_(obj.highlighted_yellow),
      last_shifted_date: obj.last_shifted_date || '',
      updated_at: obj.updated_at || ''
    });
  }
  return out;
}

function readDailyResults_(sheet) {
  var lastRow = sheet.getLastRow();
  if (lastRow <= 1) return [];
  var values = sheet.getRange(1, 1, lastRow, DAILY_HEADERS.length).getDisplayValues();
  var headers = values[0].map(function (h) { return String(h || '').trim().toLowerCase(); });
  var out = [];

  for (var i = 1; i < values.length; i++) {
    var row = values[i];
    if (!row || row.join('').trim() === '') continue;
    var obj = {};
    for (var c = 0; c < headers.length; c++) {
      if (headers[c]) obj[headers[c]] = String(row[c] || '').trim();
    }
    var cleanNum = cleanResultToken_(obj.result_number || obj.result, '');
    var cleanDate = String(obj.result_date || '').slice(0, 10);
    if (!obj.market_name || !/^\\d{4}-\\d{2}-\\d{2}$/.test(cleanDate) || !cleanNum) continue;
    out.push({
      id: obj.id || ('dr-' + i),
      market_id: obj.market_id || '',
      market_name: obj.market_name,
      result_date: cleanDate,
      result: cleanNum,
      result_number: cleanNum,
      draw_time: obj.draw_time || '',
      updated_at: obj.updated_at || ''
    });
  }
  return out;
}

function writeMarkets_(sheet, markets) {
  var lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    sheet.getRange(2, 1, lastRow - 1, MARKETS_HEADERS.length).clearContent();
  }
  if (!markets.length) return;
  sheet.getRange('A:I').setNumberFormat('@');
  var rows = markets.map(function (m) {
    return [
      String(m.id || ''),
      String(m.market_name || '').trim(),
      cleanResultToken_(m.today_number, 'XX'),
      cleanResultToken_(m.yesterday_number, '--'),
      String(m.draw_time || '12:00 PM').trim(),
      m.status === 'Hidden' ? 'Hidden' : 'Active',
      m.highlighted_yellow ? 'true' : 'false',
      String(m.last_shifted_date || ''),
      String(m.updated_at || '')
    ];
  });
  sheet.getRange(2, 1, rows.length, MARKETS_HEADERS.length).setValues(rows);
}

function writeDailyResults_(sheet, list) {
  var lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    sheet.getRange(2, 1, lastRow - 1, DAILY_HEADERS.length).clearContent();
  }
  if (!list.length) return;
  sheet.getRange('A:G').setNumberFormat('@');
  var rows = list.map(function (d) {
    return [
      String(d.id || ''),
      String(d.market_id || ''),
      String(d.market_name || '').trim(),
      String(d.result_date || '').slice(0, 10),
      cleanResultToken_(d.result_number || d.result, ''),
      String(d.draw_time || ''),
      String(d.updated_at || '')
    ];
  });
  sheet.getRange(2, 1, rows.length, DAILY_HEADERS.length).setValues(rows);
}

function upsertDaily_(dailyList, marketId, marketName, resultDate, resultNum, drawTime, nowIso) {
  var cleanName = String(marketName || '').trim();
  var cleanDate = String(resultDate || '').slice(0, 10);
  var idx = -1;
  for (var i = 0; i < dailyList.length; i++) {
    var d = dailyList[i];
    if (d.result_date === cleanDate && ((marketId && d.market_id === marketId) || d.market_name.toLowerCase() === cleanName.toLowerCase())) {
      idx = i;
      break;
    }
  }
  var rec = {
    id: idx !== -1 ? dailyList[idx].id : ('dr-' + Date.now() + '-' + Math.floor(Math.random() * 10000)),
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

function removeDaily_(dailyList, names, resultDate, marketId) {
  var lowerNames = names.map(function (n) { return String(n || '').trim().toLowerCase(); });
  return dailyList.filter(function (d) {
    if (d.result_date !== resultDate) return true;
    var matchId = marketId && d.market_id === marketId;
    var matchName = lowerNames.indexOf(d.market_name.toLowerCase()) !== -1;
    return !(matchId || matchName);
  });
}

function handleSaveDailyResult_(schema, body) {
  var cleanName = String(body.marketName || '').trim().slice(0, 80);
  var cleanDate = String(body.resultDate || '').slice(0, 10);
  if (!cleanName || !/^\\d{4}-\\d{2}-\\d{2}$/.test(cleanDate) || cleanDate < DB_START_DATE) {
    return { ok: false, error: 'Valid market name and date (>= ' + DB_START_DATE + ') required.' };
  }

  var cleanNum = cleanResultToken_(body.resultNumber, '');
  if (cleanNum && !/^\\d{1,4}$/.test(cleanNum)) {
    return { ok: false, error: 'Result number must be digits only or blank / XX.' };
  }

  var ist = getISTInfo_();
  var markets = readMarkets_(schema.marketsSheet);
  var dailyList = readDailyResults_(schema.dailySheet);

  var mIdx = -1;
  for (var i = 0; i < markets.length; i++) {
    if ((body.marketId && markets[i].id === String(body.marketId)) || markets[i].market_name.toLowerCase() === cleanName.toLowerCase()) {
      mIdx = i;
      break;
    }
  }

  var matched = mIdx !== -1 ? markets[mIdx] : null;
  var resolvedName = matched ? matched.market_name : cleanName;
  var resolvedId = matched ? matched.id : String(body.marketId || '');
  var resolvedDraw = matched ? matched.draw_time : '';

  dailyList = removeDaily_(dailyList, [cleanName, resolvedName], cleanDate, resolvedId);
  var savedDaily = null;
  if (cleanNum) {
    savedDaily = upsertDaily_(dailyList, resolvedId, resolvedName, cleanDate, cleanNum, resolvedDraw, ist.nowIso);
  }

  if (matched) {
    if (cleanDate === ist.istDateStr) {
      matched.today_number = cleanNum || 'XX';
      matched.last_shifted_date = ist.istDateStr;
      matched.updated_at = ist.nowIso;
      markets[mIdx] = matched;
      writeMarkets_(schema.marketsSheet, markets);
    } else if (cleanDate === ist.prevIstDateStr) {
      matched.yesterday_number = cleanNum || '--';
      matched.updated_at = ist.nowIso;
      markets[mIdx] = matched;
      writeMarkets_(schema.marketsSheet, markets);
    }
  }

  writeDailyResults_(schema.dailySheet, dailyList);
  return { ok: true, dailyResult: savedDaily, market: matched };
}

function handleAddMarket_(schema, market) {
  var name = String(market.market_name || '').trim().slice(0, 80);
  if (!name) return { ok: false, error: 'Market name is required.' };

  var todayVal = cleanResultToken_(market.today_number, 'XX');
  var yestVal = cleanResultToken_(market.yesterday_number, '--');
  if (todayVal !== 'XX' && !/^\\d{1,4}$/.test(todayVal)) return { ok: false, error: 'Today number must be digits or XX.' };
  if (yestVal !== '--' && !/^\\d{1,4}$/.test(yestVal)) return { ok: false, error: 'Yesterday number must be digits or --.' };

  var markets = readMarkets_(schema.marketsSheet);
  for (var i = 0; i < markets.length; i++) {
    if (markets[i].market_name.toLowerCase() === name.toLowerCase()) {
      return { ok: false, error: 'Market "' + name + '" already exists.' };
    }
  }

  var ist = getISTInfo_();
  var rec = {
    id: 'm-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
    market_name: name,
    today_number: todayVal,
    yesterday_number: yestVal,
    draw_time: String(market.draw_time || '12:00 PM').trim().slice(0, 30) || '12:00 PM',
    status: market.status === 'Hidden' ? 'Hidden' : 'Active',
    highlighted_yellow: Boolean(market.highlighted_yellow),
    last_shifted_date: ist.istDateStr,
    updated_at: ist.nowIso
  };
  markets.push(rec);
  writeMarkets_(schema.marketsSheet, markets);

  var dailyList = readDailyResults_(schema.dailySheet);
  if (todayVal !== 'XX') upsertDaily_(dailyList, rec.id, rec.market_name, ist.istDateStr, todayVal, rec.draw_time, ist.nowIso);
  if (yestVal !== '--') upsertDaily_(dailyList, rec.id, rec.market_name, ist.prevIstDateStr, yestVal, rec.draw_time, ist.nowIso);
  writeDailyResults_(schema.dailySheet, dailyList);

  return { ok: true, market: rec };
}

function handleUpdateMarket_(schema, id, market) {
  var name = String(market.market_name || '').trim().slice(0, 80);
  if (!name) return { ok: false, error: 'Market name is required.' };

  var todayVal = cleanResultToken_(market.today_number, 'XX');
  var yestVal = cleanResultToken_(market.yesterday_number, '--');
  if (todayVal !== 'XX' && !/^\\d{1,4}$/.test(todayVal)) return { ok: false, error: 'Today number must be digits or XX.' };
  if (yestVal !== '--' && !/^\\d{1,4}$/.test(yestVal)) return { ok: false, error: 'Yesterday number must be digits or --.' };

  var markets = readMarkets_(schema.marketsSheet);
  var idx = -1;
  for (var i = 0; i < markets.length; i++) {
    if (markets[i].id === String(id)) {
      idx = i;
      break;
    }
  }
  if (idx === -1) return { ok: false, error: 'Market not found in Sheet.' };

  var ist = getISTInfo_();
  var prev = markets[idx];
  var updated = {
    id: prev.id,
    market_name: name,
    today_number: todayVal,
    yesterday_number: yestVal,
    draw_time: String(market.draw_time || '12:00 PM').trim().slice(0, 30) || '12:00 PM',
    status: market.status === 'Hidden' ? 'Hidden' : 'Active',
    highlighted_yellow: Boolean(market.highlighted_yellow),
    last_shifted_date: prev.last_shifted_date || ist.istDateStr,
    updated_at: ist.nowIso
  };
  markets[idx] = updated;
  writeMarkets_(schema.marketsSheet, markets);

  var dailyList = readDailyResults_(schema.dailySheet);
  if (prev.market_name.toLowerCase() !== name.toLowerCase()) {
    for (var j = 0; j < dailyList.length; j++) {
      if (dailyList[j].market_id === updated.id || dailyList[j].market_name.toLowerCase() === prev.market_name.toLowerCase()) {
        dailyList[j].market_id = updated.id;
        dailyList[j].market_name = name;
      }
    }
  }
  if (todayVal !== 'XX') upsertDaily_(dailyList, updated.id, name, ist.istDateStr, todayVal, updated.draw_time, ist.nowIso);
  else dailyList = removeDaily_(dailyList, [prev.market_name, name], ist.istDateStr, updated.id);

  if (yestVal !== '--') upsertDaily_(dailyList, updated.id, name, ist.prevIstDateStr, yestVal, updated.draw_time, ist.nowIso);
  else dailyList = removeDaily_(dailyList, [prev.market_name, name], ist.prevIstDateStr, updated.id);

  writeDailyResults_(schema.dailySheet, dailyList);
  return { ok: true, market: updated };
}

function handleDeleteMarket_(schema, id) {
  var markets = readMarkets_(schema.marketsSheet);
  var next = markets.filter(function (m) { return m.id !== String(id); });
  if (next.length === markets.length) return { ok: false, error: 'Market not found.' };
  writeMarkets_(schema.marketsSheet, next);
  return { ok: true };
}

function handleSeedDefaults_(schema) {
  var markets = readMarkets_(schema.marketsSheet);
  var existing = {};
  markets.forEach(function (m) { existing[m.market_name.toLowerCase()] = true; });
  var ist = getISTInfo_();
  var added = 0;

  DEFAULT_MARKETS.forEach(function (def) {
    if (!existing[def.market_name.toLowerCase()]) {
      markets.push({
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
  });

  if (added > 0) writeMarkets_(schema.marketsSheet, markets);
  return { ok: true, addedCount: added };
}

function handleClearHistory_(schema, resetCurrent) {
  writeDailyResults_(schema.dailySheet, []);
  if (resetCurrent) {
    var ist = getISTInfo_();
    var markets = readMarkets_(schema.marketsSheet).map(function (m) {
      m.today_number = 'XX';
      m.yesterday_number = '--';
      m.updated_at = ist.nowIso;
      return m;
    });
    writeMarkets_(schema.marketsSheet, markets);
  }
  return { ok: true };
}

function getTargetShiftMinutes_(marketName) {
  var low = String(marketName || '').toLowerCase();
  if (low.indexOf('gali') !== -1) return 60;
  if (low.indexOf('disaw') !== -1 || low.indexOf('desaw') !== -1) return 21;
  return 0;
}

function handleAutoShiftIST_(schema) {
  var markets = readMarkets_(schema.marketsSheet);
  if (!markets.length) return { ok: true, shifted: false };

  var ist = getISTInfo_();
  var dailyList = readDailyResults_(schema.dailySheet);
  var changed = false;

  markets.forEach(function (m) {
    var targetMin = getTargetShiftMinutes_(m.market_name);
    if (ist.istMinutes >= targetMin && m.last_shifted_date !== ist.istDateStr) {
      changed = true;
      var curToday = cleanResultToken_(m.today_number, '');
      var curYest = cleanResultToken_(m.yesterday_number, '');
      if (curToday && ist.prevIstDateStr >= DB_START_DATE) {
        upsertDaily_(dailyList, m.id, m.market_name, ist.prevIstDateStr, curToday, m.draw_time, ist.nowIso);
      }
      m.yesterday_number = curToday || curYest || '--';
      m.today_number = 'XX';
      m.last_shifted_date = ist.istDateStr;
      m.updated_at = ist.nowIso;
    }
  });

  if (changed) {
    writeMarkets_(schema.marketsSheet, markets);
    writeDailyResults_(schema.dailySheet, dailyList);
  }
  return { ok: true, shifted: changed };
}
`;
