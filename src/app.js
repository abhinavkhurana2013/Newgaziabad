import {
  fetchLiveSnapshot,
  fetchMarkets,
  fetchAllResults,
  onRealtimeChange,
  fetchMarketHistory,
  getTodayIsoDateStr,
  getPreviousIsoDateStr,
  fetchDailyResultsForDate,
  getISTDateTime,
  executeAutoShiftIST,
  onServerStatusChange,
  setServerStatus,
  formatTodayDisplayNumber,
  formatYesterdayDisplayNumber,
  formatDisplayNumber,
  extractResultString,
  extractIsoDate,
  formatDbDateToDisplay
} from './results-api.js';
import {
  checkAndNotifyResultUpdate,
  isSubscribedToMarket,
  toggleMarketSubscription,
  onNotificationChange
} from './notifications.js';
import {
  initNotificationUI,
  updateKnownMarkets,
  getCardAlertButtonHtml,
  attachCardAlertListeners,
  setNotificationToastHandler,
  updateAlertsBadge
} from './notifications-ui.js';

let allMarkets = [];
let allResults = [];
let filteredMarkets = [];
let currentSearchQuery = '';
let isLoading = true;

let selectedUserDateIso = getTodayIsoDateStr();
let cachedDateResults = new Map(); // dateIso -> Map(market_name -> result_number)
let knownTodayResultsMap = new Map(); // market_name -> declared_number
let snapshotLoadedOnce = false;
let lastSnapshotSheetConfigured = true;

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

function upsertOrRemoveAllResultsEntry(marketName, marketId, dateIso, rawVal, drawTime = null) {
  if (!marketName || !dateIso) return;
  const cleanName = String(marketName).trim();
  const cleanLower = cleanName.toLowerCase();
  const resStr = extractResultString(rawVal);
  const isCleared = !resStr || resStr === 'XX' || resStr === '--';

  if (isCleared) {
    allResults = allResults.filter(
      (r) =>
        !(
          extractIsoDate(r.result_date) === dateIso &&
          ((marketId && r.market_id && String(r.market_id) === String(marketId)) ||
            (r.market_name && r.market_name.trim().toLowerCase() === cleanLower))
        )
    );
    return;
  }

  const idx = allResults.findIndex(
    (r) =>
      extractIsoDate(r.result_date) === dateIso &&
      ((marketId && r.market_id && String(r.market_id) === String(marketId)) ||
        (r.market_name && r.market_name.trim().toLowerCase() === cleanLower))
  );

  const normalized = {
    id: idx !== -1 ? allResults[idx].id : `live-${marketId || cleanLower}-${dateIso}`,
    market_id: marketId || (idx !== -1 ? allResults[idx].market_id : null),
    market_name: cleanName,
    result_date: dateIso,
    result: resStr,
    result_number: resStr,
    draw_time: drawTime || (idx !== -1 ? allResults[idx].draw_time : null)
  };

  if (idx !== -1) {
    allResults[idx] = { ...allResults[idx], ...normalized };
  } else {
    allResults.unshift(normalized);
  }
}

function checkAndTriggerAnnouncements(marketsList, dateResultsMap) {
  if (!Array.isArray(marketsList)) return;
  const todayIso = getTodayIsoDateStr();
  marketsList.forEach(m => {
    const marketName = m.market_name;
    let declaredNum = null;
    const mappedVal = lookupDateMapValue(dateResultsMap, marketName);
    if (mappedVal !== undefined) {
      declaredNum = extractResultString(mappedVal);
    } else {
      const raw = m.today_number !== undefined ? m.today_number : m.first_number;
      declaredNum = extractResultString(raw);
    }

    if (declaredNum && declaredNum !== 'XX' && declaredNum !== '--') {
      if (knownTodayResultsMap.has(marketName)) {
        const prev = knownTodayResultsMap.get(marketName);
        if (!prev || prev === 'XX' || prev === '--' || prev !== declaredNum) {
          checkAndNotifyResultUpdate(marketName, declaredNum, m.draw_time, todayIso);
        }
      }
      knownTodayResultsMap.set(marketName, declaredNum);
    } else if (!knownTodayResultsMap.has(marketName)) {
      knownTodayResultsMap.set(marketName, null);
    }
  });
}

async function getDateResults(dateIso) {
  const normDate = extractIsoDate(dateIso) || dateIso;
  const resultMap = new Map();

  if (!normDate) return resultMap;

  // First populate from allResults cache
  if (Array.isArray(allResults) && allResults.length > 0) {
    allResults.forEach(item => {
      const itemDate = extractIsoDate(item.result_date);
      if (itemDate === normDate) {
        const rawRes = (item.result !== undefined && item.result !== null) ? item.result : item.result_number;
        const resStr = extractResultString(rawRes);
        if (item.market_name && resStr) {
          resultMap.set(item.market_name.trim(), resStr);
        }
      }
    });
  }

  if (cachedDateResults.has(normDate)) {
    const cached = cachedDateResults.get(normDate);
    cached.forEach((val, name) => {
      if (lookupDateMapValue(resultMap, name) === undefined) resultMap.set(name, val);
    });
    return resultMap;
  }

  // Only perform extra fetch if the full snapshot hasn't loaded yet
  if (!snapshotLoadedOnce) {
    const dbMap = await fetchDailyResultsForDate(normDate);
    dbMap.forEach((val, name) => {
      if (lookupDateMapValue(resultMap, name) === undefined) resultMap.set(name, val);
    });
  }

  cachedDateResults.set(normDate, resultMap);
  return resultMap;
}

function setupUserDatePicker() {
  const datePicker = document.getElementById('home-date-picker');
  const todayBtn = document.getElementById('home-today-date-btn');

  if (datePicker) {
    datePicker.value = selectedUserDateIso;
    datePicker.addEventListener('change', () => {
      if (datePicker.value) {
        selectedUserDateIso = datePicker.value;
        applyFilterAndRender(true, true);
      }
    });
  }

  if (todayBtn) {
    todayBtn.addEventListener('click', () => {
      selectedUserDateIso = getTodayIsoDateStr();
      if (datePicker) datePicker.value = selectedUserDateIso;
      applyFilterAndRender(true, true);
    });
  }
}

let appInitialized = false;

document.addEventListener('DOMContentLoaded', () => {
  initApp();
});

export async function initApp() {
  if (appInitialized) return;
  appInitialized = true;
  // Ensure dark class is removed if leftover
  document.documentElement.classList.remove('dark');
  setupNavigation();
  setupContactForm();
  setupSearch();
  setupRefreshButton();
  setupNetworkListeners();
  setupToastSystem();
  setupUserDatePicker();

  // Setup Notification System
  setNotificationToastHandler(showToast);
  initNotificationUI(allMarkets);
  setupNewGhaziabadAlertBtn();
  onNotificationChange(() => {
    updateAlertsBadge();
    applyFilterAndRender(true);
  });

  // Listen to Server Status changes
  onServerStatusChange((status) => {
    updateServerStatusBanner(status);
  });

  // Subscribe to Realtime Server updates
  onRealtimeChange(async (payload) => {
    const { eventType, record, table } = payload || {};

    if (!record || eventType === 'SYNC') {
      await loadMarketsData(false, true, true);
      return;
    }

    const todayIso = getTodayIsoDateStr();
    const yesterdayIso = getPreviousIsoDateStr(todayIso);

    if (table === 'all_results' || table === 'daily_results') {
      const normDate = extractIsoDate(record.result_date);
      const rawRes = (record.result !== undefined && record.result !== null) ? record.result : record.result_number;
      const resStr = extractResultString(rawRes);
      const isCleared = eventType === 'DELETE' || !resStr || resStr === 'XX' || resStr === '--';
      const recordId = record.id;
      const recNameLower = (record.market_name || '').trim().toLowerCase();

      if (!isCleared && normDate === todayIso) {
        checkAndNotifyResultUpdate(record.market_name, resStr, record.draw_time, normDate);
      }

      if (isCleared) {
        allResults = allResults.filter(r =>
          !(
            (recordId && String(r.id) === String(recordId)) ||
            (normDate && extractIsoDate(r.result_date) === normDate &&
              ((record.market_id && r.market_id && String(r.market_id) === String(record.market_id)) ||
                (recNameLower && r.market_name?.trim().toLowerCase() === recNameLower)))
          )
        );
      } else {
        const itemNormalized = {
          id: record.id,
          market_id: record.market_id,
          market_name: record.market_name?.trim(),
          result_date: normDate,
          result: resStr,
          result_number: resStr,
          draw_time: record.draw_time,
          created_at: record.created_at,
          updated_at: record.updated_at
        };

        const existingIdx = allResults.findIndex(r =>
          (recordId && String(r.id) === String(recordId)) ||
          (normDate && extractIsoDate(r.result_date) === normDate &&
            ((record.market_id && r.market_id && String(r.market_id) === String(record.market_id)) ||
              (recNameLower && r.market_name?.trim().toLowerCase() === recNameLower)))
        );

        if (existingIdx !== -1) {
          allResults[existingIdx] = { ...allResults[existingIdx], ...itemNormalized };
        } else {
          allResults.unshift(itemNormalized);
        }
      }

      // Sync matching market live fields for today / yesterday
      const matchedMarket = allMarkets.find(
        (m) =>
          (record.market_id && String(m.id) === String(record.market_id)) ||
          (recNameLower && m.market_name?.trim().toLowerCase() === recNameLower)
      );
      if (matchedMarket && normDate === todayIso) {
        matchedMarket.today_number = isCleared ? 'XX' : resStr;
        matchedMarket.first_number = isCleared ? 'XX' : resStr;
      } else if (matchedMarket && normDate === yesterdayIso) {
        matchedMarket.yesterday_number = isCleared ? '--' : resStr;
        matchedMarket.second_number = isCleared ? '--' : resStr;
      }

      cachedDateResults.clear();
      lastRenderedSnapshot = '';
      await applyFilterAndRender(true);
      return;
    }

    if (eventType === 'INSERT') {
      const idx = allMarkets.findIndex(m => String(m.id) === String(record.id));
      if (idx !== -1) {
        allMarkets[idx] = record;
      } else {
        allMarkets.push(record);
      }
      upsertOrRemoveAllResultsEntry(record.market_name, record.id, todayIso, record.today_number ?? record.first_number, record.draw_time);
      upsertOrRemoveAllResultsEntry(record.market_name, record.id, yesterdayIso, record.yesterday_number ?? record.second_number, record.draw_time);
      showToast(`⚡ Live: New market "${record.market_name}" added!`, 'info');

      const newToday = extractResultString(record.today_number !== undefined ? record.today_number : record.first_number);
      if (newToday && newToday !== 'XX' && newToday !== '--') {
        checkAndNotifyResultUpdate(record.market_name, newToday, record.draw_time, todayIso);
      }
    } else if (eventType === 'UPDATE') {
      const idx = allMarkets.findIndex(m => String(m.id) === String(record.id));
      const oldMarket = idx !== -1 ? allMarkets[idx] : null;
      if (idx !== -1) {
        allMarkets[idx] = record;
      } else {
        allMarkets.push(record);
      }
      upsertOrRemoveAllResultsEntry(record.market_name, record.id, todayIso, record.today_number ?? record.first_number, record.draw_time);
      upsertOrRemoveAllResultsEntry(record.market_name, record.id, yesterdayIso, record.yesterday_number ?? record.second_number, record.draw_time);
      showToast(`⚡ Live: Market "${record.market_name}" updated!`, 'info');

      const newToday = extractResultString(record.today_number !== undefined ? record.today_number : record.first_number);
      const oldToday = oldMarket ? extractResultString(oldMarket.today_number !== undefined ? oldMarket.today_number : oldMarket.first_number) : null;
      if (newToday && newToday !== 'XX' && newToday !== '--' && (!oldToday || oldToday === 'XX' || oldToday === '--' || oldToday !== newToday)) {
        checkAndNotifyResultUpdate(record.market_name, newToday, record.draw_time, todayIso);
      }
    } else if (eventType === 'DELETE') {
      allMarkets = allMarkets.filter(m => String(m.id) !== String(record.id));
      showToast('⚡ Live: Market removed!', 'info');
    }

    cachedDateResults.clear();
    lastRenderedSnapshot = '';
    updateKnownMarkets(allMarkets);
    await applyFilterAndRender(true);
    updateActiveMarketsCount();
  });

  // Sync automatically when returning to tab or window focus
  let lastFocusSyncAt = 0;
  const triggerFocusSync = () => {
    const now = Date.now();
    if (document.hidden || isLoading || now - lastFocusSyncAt < 2000) return;
    lastFocusSyncAt = now;
    loadMarketsData(false, false);
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') triggerFocusSync();
  });
  window.addEventListener('focus', triggerFocusSync);

  // Initial data load
  await loadMarketsData(true);
}

let latestLoadSeq = 0;

// Fetch and render markets
async function loadMarketsData(showLoader = true, shouldAnimate = true, forceFresh = false) {
  const loadSeq = ++latestLoadSeq;

  if (!navigator.onLine) {
    showErrorState('No Internet Connection');
    showToast('No Internet Connection', 'error');
    isLoading = false;
    setServerStatus('offline');
    return;
  }

  if (showLoader) {
    isLoading = true;
    renderSkeletonLoaders();
  }

  const errorBox = document.getElementById('error-container');
  if (errorBox) errorBox.classList.add('hidden');

  const emptyBox = document.getElementById('empty-container');
  if (emptyBox) emptyBox.classList.add('hidden');

  try {
    // Clear caches on explicit reload to guarantee fresh data
    cachedDateResults.clear();
    if (shouldAnimate) {
      lastRenderedSnapshot = '';
    }

    const snap = await fetchLiveSnapshot({ fresh: forceFresh });

    if (loadSeq !== latestLoadSeq) return;

    allMarkets = snap.markets || [];
    allResults = snap.results || [];
    snapshotLoadedOnce = true;
    lastSnapshotSheetConfigured = snap.sheetConfigured !== false;

    // Evaluate IST daily auto-shifts (Gali at 1:00 AM IST, Disawer at 12:21 AM IST, Others at 12:00 AM IST)
    try {
      const shifted = await executeAutoShiftIST(allMarkets);
      if (shifted) {
        const freshSnap = await fetchLiveSnapshot({ fresh: true });
        if (loadSeq !== latestLoadSeq) return;
        allMarkets = freshSnap.markets || [];
        allResults = freshSnap.results || [];
        lastSnapshotSheetConfigured = freshSnap.sheetConfigured !== false;
      }
    } catch (shiftErr) {
      console.warn('Auto-shift check notice:', shiftErr);
    }

    if (loadSeq !== latestLoadSeq) return;
    isLoading = false;

    // Update notifications with current markets list
    updateKnownMarkets(allMarkets);
    updateAlertsBadge();

    // Apply search filter and re-render (animate only when requested)
    await applyFilterAndRender(shouldAnimate, shouldAnimate);
    updateConnectionBanner();
    updateActiveMarketsCount();
    startFooterClock();
    startAutoShiftTicker();
  } catch (err) {
    if (loadSeq !== latestLoadSeq) return;
    console.error('Failed to load markets:', err);
    isLoading = false;
    showErrorState('Unable to connect to database.');
    showToast('Unable to connect to database.', 'error');
    setServerStatus(navigator.onLine ? 'reconnecting' : 'offline');
  }
}

// Helper: Parse time string into minutes past midnight (0-1439)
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

// Helper: Calculate time status for a market based on draw_time and current IST time
function getMarketTimeStatus(drawTimeStr, currentISTMinutes) {
  const drawMinutes = parseTimeToMinutes(drawTimeStr);

  // Minutes elapsed since scheduled draw time (0 to 1439)
  const timeSinceDraw = (currentISTMinutes - drawMinutes + 1440) % 1440;

  // Minutes until next scheduled draw time (0 to 1439)
  const timeUntilDraw = (drawMinutes - currentISTMinutes + 1440) % 1440;

  // A market moves to the bottom if exactly 20 minutes have passed since its draw time
  // and it has not entered the upcoming window for its next cycle.
  const isPassed20Min = (timeSinceDraw >= 20 && timeSinceDraw < 1420);

  return {
    drawMinutes,
    timeSinceDraw,
    timeUntilDraw,
    isPassed20Min
  };
}

// Helper: Calculate minutes until next draw time
function getUpcomingDiffMinutes(drawTimeStr) {
  const { istMinutes } = getISTDateTime();
  const status = getMarketTimeStatus(drawTimeStr, istMinutes);
  return status.timeUntilDraw;
}

// Canonical display order requested by user for line-wise market list:
// 1. Disawer (moved from last to top under highlighted market card)
// 2. Delhi noon
// 3. Punjab day
// 4. Faridabad
// 5. New faridabad
// 6. Gaziabad
// 7. New gaziabad
// 8. Gali
// Helper: Canonical line-wise order
function getCanonicalMarketRank(marketName) {
  if (!marketName) return 999;
  const name = marketName.trim().toLowerCase();

  // 1. Disawer / Disawar (Moved from last to top under highlighted card)
  if (name.includes('disawar') || name.includes('disawer')) return 1;

  // 2. Delhi noon
  if (name.includes('delhi noon') || name.includes('dehli noon') || name === 'delhi' || name.includes('delhi')) return 2;

  // 3. Punjab day
  if (name.includes('punjab day') || name.includes('punjab')) return 3;

  // 5. New Faridabad (checked before Faridabad)
  if (name.includes('new faridabad') || name.includes('new-faridabad')) return 5;

  // 4. Faridabad
  if (name.includes('faridabad')) return 4;

  // 7. New Gaziabad / New Ghaziabad (checked before Gaziabad)
  if (name.includes('new gaziabad') || name.includes('new ghaziabad') || name.includes('new-gaziabad')) return 7;

  // 6. Gaziabad / Ghaziabad
  if (name.includes('gaziabad') || name.includes('ghaziabad')) return 6;

  // 8. Gali
  if (name.includes('gali')) return 8;

  return 100;
}

// Sort all markets in the exact requested line-wise canonical order:
// 1. Disawer
// 2. Delhi noon
// 3. Punjab day
// 4. Faridabad
// 5. New faridabad
// 6. Gaziabad
// 7. New gaziabad
// 8. Gali
function sortMarketsInCanonicalOrder(markets) {
  const list = [...markets];
  list.sort((a, b) => {
    const rankA = getCanonicalMarketRank(a.market_name);
    const rankB = getCanonicalMarketRank(b.market_name);

    if (rankA !== rankB) {
      return rankA - rankB;
    }

    // Fallback by draw time or alphabetical
    const drawA = parseTimeToMinutes(a.draw_time);
    const drawB = parseTimeToMinutes(b.draw_time);
    if (drawA !== drawB) {
      return drawA - drawB;
    }

    return (a.market_name || '').localeCompare(b.market_name || '');
  });
  return list;
}

// ----------------------------------------------------
// Market Render Helpers
// ----------------------------------------------------

// Cache last rendered snapshot to prevent unnecessary DOM rebuilds
let lastRenderedSnapshot = '';

/**
 * Animate drawing a number like a live lottery/market draw:
 * The number starts drawing fast: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11...
 * and when the exact market number arrives, it stops with a celebratory pop!
 */
export function animateDrawNumber(element, finalValue, options = {}) {
  if (!element) return;

  const {
    delay = 0,
    boxEl = null,
    onComplete = null
  } = options;

  const cleanFinal = String(finalValue ?? '').trim();

  // Cancel any previous timer on element
  if (element._drawAnimTimer) {
    clearTimeout(element._drawAnimTimer);
    element._drawAnimTimer = null;
  }
  if (boxEl && boxEl._boxAnimTimer) {
    clearTimeout(boxEl._boxAnimTimer);
    boxEl._boxAnimTimer = null;
  }

  // Check if final value is a valid integer number (e.g. "45", "07", "00", "9")
  const isNumeric = /^\d+$/.test(cleanFinal);
  const targetNum = isNumeric ? parseInt(cleanFinal, 10) : null;
  const isTwoDigits = cleanFinal.length >= 2;

  const formatNum = (n) => {
    if (isTwoDigits) {
      return String(n).padStart(2, '0');
    }
    return String(n);
  };

  // Immediate placeholder during initial stagger delay
  element.textContent = cleanFinal === 'XX' || cleanFinal === '--' ? cleanFinal : (isTwoDigits ? '01' : '1');

  element._drawAnimTimer = setTimeout(() => {
    element.classList.add('number-drawing');
    element.classList.remove('number-draw-arrived');

    // Case 1: Non-numeric result, like 'XX' (pending draw) or '--'
    if (!isNumeric || targetNum === null) {
      let currentTick = 1;
      const maxTicks = cleanFinal.toUpperCase() === 'XX' ? 7 : 4;
      const tickInterval = 35;

      function stepNonNumeric() {
        if (currentTick <= maxTicks) {
          element.textContent = formatNum(currentTick);
          currentTick++;
          element._drawAnimTimer = setTimeout(stepNonNumeric, tickInterval);
        } else {
          element.textContent = cleanFinal;
          element.classList.remove('number-drawing');
          element.classList.add('number-draw-arrived');
          if (onComplete) onComplete();
        }
      }

      stepNonNumeric();
      return;
    }

    // Case 2: Special '00' or 0
    if (targetNum === 0) {
      let current = 1;
      const max = 28; // fast cycle up to 28, then locks to 00
      const tickInterval = 25;

      function stepZero() {
        if (current < max) {
          element.textContent = formatNum(current);
          current++;
          element._drawAnimTimer = setTimeout(stepZero, tickInterval);
        } else {
          element.textContent = cleanFinal;
          element.classList.remove('number-drawing');
          element.classList.add('number-draw-arrived');
          if (onComplete) onComplete();
        }
      }

      stepZero();
      return;
    }

    // Case 3: Target numeric number (e.g. 7, 11, 45, 89...)
    // Numbers start drawing fast: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11...
    let current = 1;
    const finalTarget = targetNum;

    // Calculate base interval so drawing looks rapid and exciting:
    // Small numbers (<= 10) have ~75ms spacing so 1,2,3...10 is clearly perceptible
    // Larger numbers scale dynamically to complete in ~1.0s - 1.4s
    let baseInterval = 18;
    if (finalTarget <= 10) {
      baseInterval = 80;
    } else if (finalTarget <= 25) {
      baseInterval = 40;
    } else if (finalTarget <= 50) {
      baseInterval = 22;
    } else {
      baseInterval = Math.max(14, Math.floor(1250 / finalTarget));
    }

    function step() {
      element.textContent = formatNum(current);

      if (current >= finalTarget) {
        // EXACT MARKET NUMBER ARRIVED -> STOP!
        element.textContent = cleanFinal;
        element.classList.remove('number-drawing');
        element.classList.add('number-draw-arrived');
        if (onComplete) onComplete();
        return;
      }

      current++;

      // Dramatic suspense slowdown for the final 2-3 numbers before stopping on exact number
      const remaining = finalTarget - current;
      let nextDelay = baseInterval;
      if (remaining === 0) {
        nextDelay = Math.round(baseInterval * 2.2);
      } else if (remaining === 1) {
        nextDelay = Math.round(baseInterval * 1.7);
      } else if (remaining === 2) {
        nextDelay = Math.round(baseInterval * 1.3);
      }

      element._drawAnimTimer = setTimeout(step, nextDelay);
    }

    step();
  }, delay);
}

// Filter & Sort markets based on status, upcoming time & search query
async function applyFilterAndRender(force = false, shouldAnimate = false) {
  const query = currentSearchQuery.trim().toLowerCase();

  // Ensure date picker value matches selectedUserDateIso
  const datePicker = document.getElementById('home-date-picker');
  if (datePicker && datePicker.value !== selectedUserDateIso) {
    datePicker.value = selectedUserDateIso;
  }

  const prevUserDateIso = getPreviousIsoDateStr(selectedUserDateIso);

  // Fetch results for selectedUserDateIso and prevUserDateIso
  const [dateResultsMap, prevDateResultsMap] = await Promise.all([
    getDateResults(selectedUserDateIso),
    getDateResults(prevUserDateIso)
  ]);

  // Filter out hidden status markets for public users
  const visibleMarkets = allMarkets.filter(item => item.status !== 'Hidden');

  // Line-wise sorted list for cards (Disawer at top, Delhi noon, Punjab day, Faridabad, New faridabad, Gaziabad, New gaziabad, Gali)
  const canonicalMarkets = sortMarketsInCanonicalOrder(visibleMarkets);
  let displayMarkets = canonicalMarkets;

  if (query) {
    displayMarkets = canonicalMarkets.filter(item => {
      const name = (item.market_name || '').toLowerCase();
      return name.includes(query);
    });
  }

  // Generate current render snapshot
  const currentSnapshot = JSON.stringify({
    query,
    date: selectedUserDateIso,
    order: displayMarkets.map(m => m.id),
    res: displayMarkets.map(m => [
      m.id,
      m.market_name,
      m.draw_time,
      m.status,
      Boolean(m.highlighted_yellow || m.highlight_yellow || m.is_highlighted),
      m.today_number,
      m.yesterday_number,
      m.first_number,
      m.second_number,
      lookupDateMapValue(dateResultsMap, m.market_name) ?? null,
      lookupDateMapValue(prevDateResultsMap, m.market_name) ?? null
    ])
  });

  if (!force && !shouldAnimate && currentSnapshot === lastRenderedSnapshot) {
    return;
  }

  lastRenderedSnapshot = currentSnapshot;

  // Ensure active market wrapper is cleared if leftover in DOM
  const activeWrapper = document.getElementById('active-market-wrapper');
  if (activeWrapper) activeWrapper.innerHTML = '';

  // Update statistic counts & badges
  const activeCountEl = document.getElementById('stat-total-markets');
  const activeMarketsCountEl = document.getElementById('active-markets-count');
  const upcomingCountBadge = document.getElementById('upcoming-count-badge');

  if (activeCountEl) activeCountEl.textContent = visibleMarkets.length;
  if (activeMarketsCountEl) activeMarketsCountEl.textContent = visibleMarkets.length;
  if (upcomingCountBadge) {
    upcomingCountBadge.textContent = `${displayMarkets.length} Market${displayMarkets.length === 1 ? '' : 's'}`;
  }

  // Check and trigger real-time notifications for newly declared results
  if (selectedUserDateIso === getTodayIsoDateStr()) {
    checkAndTriggerAnnouncements(allMarkets, dateResultsMap);
  }

  // Render line-wise market cards in white (includes all markets)
  renderMarketCards(displayMarkets, dateResultsMap, prevDateResultsMap, shouldAnimate);

  // Update dedicated New Ghaziabad spotlight widget on homepage
  updateNewGhaziabadHomeWidget(dateResultsMap, prevDateResultsMap, shouldAnimate);
}

// Render vertical stacked cards
function renderMarketCards(markets, dateResultsMap, prevDateResultsMap, shouldAnimate = false) {
  const container = document.getElementById('markets-container');
  const emptyBox = document.getElementById('empty-container');
  if (!container) return;

  container.innerHTML = '';

  if (isLoading) {
    renderSkeletonLoaders();
    return;
  }

  if (!markets || markets.length === 0) {
    if (emptyBox) {
      emptyBox.classList.remove('hidden');
      const emptyMsg = document.getElementById('empty-message');
      if (emptyMsg) {
        emptyMsg.textContent = currentSearchQuery
          ? `No markets matching "${currentSearchQuery}"`
          : !lastSnapshotSheetConfigured
          ? 'Live market results are temporarily unavailable (Google Sheet not connected on server).'
          : 'No Results Available';
      }
    }
    return;
  }

  if (emptyBox) emptyBox.classList.add('hidden');

  const todayIso = getTodayIsoDateStr();
  const isSelectedToday = (selectedUserDateIso === todayIso);
  const rightBoxLabel = isSelectedToday ? 'Today' : 'Result';

  markets.forEach((market, index) => {
    const card = document.createElement('div');
    const isYellow = Boolean(market.highlighted_yellow || market.highlight_yellow || market.is_highlighted);

    // If highlighted_yellow is true in DB, render highlighted yellow card. Otherwise render standard white card.
    const cardBgClass = isYellow
      ? 'bg-amber-300 border-2 border-amber-500 shadow-md ring-1 ring-amber-400/60 hover:shadow-lg'
      : 'bg-white border border-slate-200/90 shadow-xs hover:shadow-md';
    const headerTextClass = 'text-base sm:text-xl font-black text-slate-950';

    card.className = `market-card ${cardBgClass} rounded-2xl p-3.5 sm:p-5 transition-all duration-200 relative overflow-hidden max-w-full ${shouldAnimate ? 'market-card-enter' : ''}`;
    card.style.animationDelay = `${index * 50}ms`;

    const prevUserDateIso = getPreviousIsoDateStr(selectedUserDateIso);

    // Result for selectedUserDateIso
    const mappedToday = lookupDateMapValue(dateResultsMap, market.market_name);
    let todayVal = '--';
    if (mappedToday !== undefined) {
      todayVal = escapeHtml(formatDisplayNumber(mappedToday));
    } else if (isSelectedToday) {
      todayVal = escapeHtml(
        formatTodayDisplayNumber(market.today_number !== undefined ? market.today_number : market.first_number)
      );
    } else {
      todayVal = 'XX';
    }

    // Result for prevUserDateIso
    const mappedYest = lookupDateMapValue(prevDateResultsMap, market.market_name);
    let yesterdayVal = '--';
    if (mappedYest !== undefined) {
      yesterdayVal = escapeHtml(formatDisplayNumber(mappedYest));
    } else if (isSelectedToday) {
      yesterdayVal = escapeHtml(
        formatYesterdayDisplayNumber(market.yesterday_number !== undefined ? market.yesterday_number : market.second_number)
      );
    } else {
      yesterdayVal = '--';
    }

    const drawTime = escapeHtml(market.draw_time || '');
    const stripColorClass = isYellow ? 'bg-amber-600' : 'bg-amber-400';
    const drawTimeBadgeClass = isYellow
      ? 'bg-amber-400/90 text-slate-950 px-1.5 py-0.5 text-[10px] rounded border border-amber-500 font-bold leading-none'
      : 'bg-slate-100/90 px-1.5 py-0.5 text-[10px] rounded border border-slate-200 leading-none';
    const chartBtnClass = isYellow
      ? 'record-chart-link no-pop no-popunder no-ad no-click-ad monetag-ignore inline-flex items-center gap-1 text-[10px] font-black text-slate-950 hover:text-black bg-amber-200/90 hover:bg-amber-100 px-2 py-0.5 rounded border border-amber-500 transition-colors cursor-pointer'
      : 'record-chart-link no-pop no-popunder no-ad no-click-ad monetag-ignore inline-flex items-center gap-1 text-[10px] font-bold text-blue-600 hover:text-blue-800 bg-blue-50/80 hover:bg-blue-100 px-2 py-0.5 rounded border border-blue-200/80 transition-colors cursor-pointer';

    const yesterdayBoxClass = isYellow
      ? 'flex flex-col items-center justify-center bg-amber-200/90 p-1.5 sm:p-2.5 rounded-xl border border-amber-400 min-w-[60px] sm:min-w-[78px]'
      : 'flex flex-col items-center justify-center bg-slate-100/90 p-1.5 sm:p-2.5 rounded-xl border border-slate-200 min-w-[60px] sm:min-w-[78px]';
    const yesterdayNumBoxClass = isYellow
      ? 'w-12 sm:w-16 h-10 sm:h-14 bg-white border border-amber-400 text-slate-900 rounded-lg flex items-center justify-center font-mono font-black text-xl sm:text-2xl shadow-2xs'
      : 'w-12 sm:w-16 h-10 sm:h-14 bg-white border border-slate-300 text-slate-800 rounded-lg flex items-center justify-center font-mono font-black text-xl sm:text-2xl shadow-2xs';

    const todayBoxClass = isYellow
      ? 'flex flex-col items-center justify-center bg-slate-950 p-1.5 sm:p-2.5 rounded-xl border border-amber-400 min-w-[60px] sm:min-w-[78px] shadow-xs'
      : 'flex flex-col items-center justify-center bg-amber-100/80 p-1.5 sm:p-2.5 rounded-xl border border-amber-300 min-w-[60px] sm:min-w-[78px]';
    const todayLabelClass = isYellow
      ? 'text-[9px] sm:text-[10px] font-black uppercase tracking-wider text-amber-300 mb-0.5 sm:mb-1'
      : 'text-[9px] sm:text-[10px] font-black uppercase tracking-wider text-amber-950 mb-0.5 sm:mb-1';
    const todayNumBoxClass = isYellow
      ? 'w-12 sm:w-16 h-10 sm:h-14 bg-slate-900 border border-slate-800 text-amber-300 rounded-lg flex items-center justify-center font-mono font-black text-2xl sm:text-3xl shadow-xs'
      : 'w-12 sm:w-16 h-10 sm:h-14 bg-slate-900 border border-slate-800 text-amber-400 rounded-lg flex items-center justify-center font-mono font-black text-2xl sm:text-3xl border shadow-xs';

    card.innerHTML = `
      <div class="absolute top-0 left-0 w-1.5 h-full ${stripColorClass}"></div>

      <div class="w-full pl-1.5 sm:pl-2 space-y-2.5 sm:space-y-3 min-w-0">
        <!-- Title row with Market Name & Direct Alert Toggle Button -->
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-1.5 sm:gap-2 min-w-0 flex-1">
            <h2 class="${headerTextClass} truncate">
              ${escapeHtml(market.market_name)}
            </h2>
            ${isYellow ? `<span class="shrink-0 px-1.5 py-0.5 text-[9px] uppercase font-black bg-amber-400 text-slate-950 rounded-md border border-amber-500 shadow-xs">★ Highlighted</span>` : ''}
            ${market.status === 'Hidden' ? `<span class="shrink-0 px-1.5 py-0.5 text-[9px] uppercase font-extrabold bg-red-100 text-red-700 rounded-md">Hidden</span>` : ''}
          </div>
          <div class="shrink-0">
            ${getCardAlertButtonHtml(market.market_name)}
          </div>
        </div>

        <!-- Row with Draw Time + Record Chart on Left, and Two Number Boxes on the Right -->
        <div class="flex items-center justify-between gap-2 sm:gap-3 flex-wrap">
          <!-- Left Column: Draw time & Record chart button -->
          <div class="flex flex-col items-start gap-1 text-xs font-medium text-slate-600 min-w-0">
            <span class="${drawTimeBadgeClass}">
              Draw Time: <strong class="text-slate-950 font-bold">${drawTime}</strong>
            </span>

            <a 
              href="${getRecordChartUrl(market)}" 
              data-record-chart="true"
              class="${chartBtnClass}"
            >
              <span>📊 Record Chart</span>
              <svg class="w-3 h-3 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
              </svg>
            </a>
          </div>

          <!-- Right Side: Two Result Boxes -->
          <div class="flex items-center gap-1.5 sm:gap-2.5 shrink-0 ml-auto">
            <!-- Left Box: Yesterday's Number -->
            <div class="${yesterdayBoxClass}">
              <span class="text-[9px] sm:text-[10px] font-extrabold uppercase tracking-wider ${isYellow ? 'text-slate-800' : 'text-slate-500'} mb-0.5 sm:mb-1">Yesterday</span>
              <div class="${yesterdayNumBoxClass}" data-yesterday-box="true">
                <span class="market-number-span font-mono" data-market-num="yesterday">${yesterdayVal}</span>
              </div>
            </div>

            <!-- Right Box: Result for Selected Date -->
            <div class="${todayBoxClass}">
              <span class="${todayLabelClass}">${rightBoxLabel}</span>
              <div class="${todayNumBoxClass}" data-today-box="true">
                <span class="market-number-span font-mono" data-market-num="today">${todayVal}</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;

    container.appendChild(card);

    // After every two market cards, insert CLICK HERE button opening target link
    if ((index + 1) % 2 === 0) {
      const clickHereContainer = document.createElement('div');
      clickHereContainer.className = 'w-full py-1.5 flex items-center justify-center';
      clickHereContainer.innerHTML = `
        <a 
          href="https://uplcm.com/4/12211495" 
          target="_blank" 
          rel="noopener noreferrer" 
          class="w-full py-3.5 px-6 rounded-2xl bg-gradient-to-r from-amber-400 via-amber-500 to-amber-400 hover:from-amber-300 hover:via-amber-400 hover:to-amber-300 text-slate-950 font-black text-center text-sm sm:text-base tracking-wider uppercase border-2 border-amber-500 shadow-md hover:shadow-lg active:scale-[0.99] transition-all flex items-center justify-center gap-2 cursor-pointer"
        >
          <span>👉</span>
          <span>CLICK HERE</span>
          <span>👈</span>
        </a>
      `;
      container.appendChild(clickHereContainer);
    }

    // If drawing animation requested, start fast numbers draw!
    if (shouldAnimate) {
      const todaySpan = card.querySelector('[data-today-box] .market-number-span');
      const todayBoxEl = card.querySelector('[data-today-box]');
      const yestSpan = card.querySelector('[data-yesterday-box] .market-number-span');
      const yestBoxEl = card.querySelector('[data-yesterday-box]');

      if (todaySpan) {
        animateDrawNumber(todaySpan, todayVal, {
          delay: (index * 50) + 70,
          boxEl: todayBoxEl,
          isToday: true
        });
      }
      if (yestSpan) {
        animateDrawNumber(yestSpan, yesterdayVal, {
          delay: (index * 50) + 30,
          boxEl: yestBoxEl,
          isToday: false
        });
      }
    }
  });

  // Attach interactive alert toggle listeners to all card buttons
  attachCardAlertListeners(container, () => {
    applyFilterAndRender(true);
  });
}

// Helper: Check if a market name corresponds to New Ghaziabad
export function isNewGhaziabadMarket(name) {
  if (!name) return false;
  const n = String(name).trim().toLowerCase();
  return (n.includes('new') && (n.includes('gaziabad') || n.includes('ghaziabad')));
}

function setupNewGhaziabadAlertBtn() {
  const btn = document.getElementById('home-ng-alert-btn');
  if (btn && !btn.dataset.listenerAttached) {
    btn.dataset.listenerAttached = 'true';
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      btn.disabled = true;
      const res = await toggleMarketSubscription('New Ghaziabad');
      showToast(res.message, res.success ? (res.subscribed ? 'success' : 'info') : 'error');
      updateAlertsBadge();
      applyFilterAndRender(true);
      btn.disabled = false;
    });
  }
}

// Update the homepage dedicated New Ghaziabad result section dynamically from live server data
function updateNewGhaziabadHomeWidget(dateResultsMap, prevDateResultsMap, shouldAnimate = false) {
  const todayBox = document.getElementById('home-ng-today-num');
  const yestBox = document.getElementById('home-ng-yesterday-num');
  const timeBadge = document.getElementById('home-ng-draw-time');
  const statusBadge = document.getElementById('home-ng-status-badge');
  const alertBtn = document.getElementById('home-ng-alert-btn');
  const alertBtnText = document.getElementById('home-ng-alert-btn-text');

  // Update New Ghaziabad alert button state
  if (alertBtn && alertBtnText) {
    const isSub = isSubscribedToMarket('New Ghaziabad') || isSubscribedToMarket('New Gaziabad');
    if (isSub) {
      alertBtn.className = 'market-card-alert-btn inline-flex items-center gap-1 text-[11px] font-black uppercase bg-amber-400 hover:bg-amber-500 text-slate-950 px-2.5 py-1 rounded-lg border border-amber-500 shadow-2xs transition-colors cursor-pointer';
      alertBtnText.textContent = 'Alert ON';
    } else {
      alertBtn.className = 'market-card-alert-btn inline-flex items-center gap-1 text-[11px] font-black uppercase bg-slate-900 hover:bg-slate-800 text-amber-300 px-2.5 py-1 rounded-lg border border-slate-700 shadow-2xs transition-colors cursor-pointer';
      alertBtnText.textContent = 'Get Alert';
    }
  }

  if (!todayBox || !yestBox) return;

  const ngMarket = allMarkets.find(m => isNewGhaziabadMarket(m.market_name));

  if (ngMarket) {
    if (timeBadge && ngMarket.draw_time) {
      timeBadge.textContent = ngMarket.draw_time;
    }

    const todayIso = getTodayIsoDateStr();
    const prevIso = getPreviousIsoDateStr(todayIso);

    const mappedNgToday = lookupDateMapValue(dateResultsMap, ngMarket.market_name);
    let todayVal = '--';
    if (mappedNgToday !== undefined) {
      todayVal = formatDisplayNumber(mappedNgToday);
    } else if (ngMarket.today_number !== undefined && ngMarket.today_number !== null) {
      todayVal = formatTodayDisplayNumber(ngMarket.today_number);
    }

    const mappedNgYest = lookupDateMapValue(prevDateResultsMap, ngMarket.market_name);
    let yestVal = '--';
    if (mappedNgYest !== undefined) {
      yestVal = formatDisplayNumber(mappedNgYest);
    } else if (ngMarket.yesterday_number !== undefined && ngMarket.yesterday_number !== null) {
      yestVal = formatYesterdayDisplayNumber(ngMarket.yesterday_number);
    }

    if (shouldAnimate) {
      animateDrawNumber(todayBox, todayVal, { delay: 180, boxEl: todayBox, isToday: true });
      animateDrawNumber(yestBox, yestVal, { delay: 110, boxEl: yestBox, isToday: false });
    } else {
      todayBox.textContent = todayVal;
      yestBox.textContent = yestVal;
    }

    if (statusBadge) {
      if (todayVal && todayVal !== 'XX' && todayVal !== '--') {
        statusBadge.textContent = '🟢 Result Announced';
        statusBadge.className = 'text-[10px] font-black uppercase px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300';
      } else {
        statusBadge.textContent = '⏳ Result Expected at ' + (ngMarket.draw_time || '09:45 PM');
        statusBadge.className = 'text-[10px] font-black uppercase px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-300';
      }
    }
  }
}

// Render Skeleton Loading Placeholders
function renderSkeletonLoaders() {
  const container = document.getElementById('markets-container');
  if (!container) return;

  container.innerHTML = '';
  for (let i = 0; i < 5; i++) {
    const skeleton = document.createElement('div');
    skeleton.className = 'bg-white rounded-2xl p-5 border border-slate-200 shadow-sm flex items-center justify-between gap-4 animate-pulse mb-3.5';
    skeleton.innerHTML = `
      <div class="space-y-2.5 flex-1">
        <div class="h-6 bg-slate-200 rounded-md w-3/5"></div>
        <div class="h-4 bg-slate-100 rounded-md w-2/5"></div>
        <div class="h-4 bg-blue-100 rounded-md w-1/4 mt-2"></div>
      </div>
      <div class="flex gap-2">
        <div class="w-14 h-14 bg-slate-200 rounded-xl"></div>
        <div class="w-14 h-14 bg-slate-200 rounded-xl"></div>
      </div>
    `;
    container.appendChild(skeleton);
  }
}

// Search Setup
function setupSearch() {
  const searchInput = document.getElementById('market-search-input');
  const clearBtn = document.getElementById('clear-search-btn');

  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      currentSearchQuery = e.target.value;
      if (clearBtn) {
        if (currentSearchQuery) {
          clearBtn.classList.remove('hidden');
        } else {
          clearBtn.classList.add('hidden');
        }
      }
      applyFilterAndRender(true);
    });

    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        currentSearchQuery = searchInput.value;
        applyFilterAndRender(true);
      }
    });
  }

  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      currentSearchQuery = '';
      if (searchInput) {
        searchInput.value = '';
        searchInput.focus();
      }
      clearBtn.classList.add('hidden');
      applyFilterAndRender(true);
    });
  }

  const resetSearchBtn = document.getElementById('reset-search-btn');
  if (resetSearchBtn) {
    resetSearchBtn.addEventListener('click', () => {
      currentSearchQuery = '';
      if (searchInput) searchInput.value = '';
      if (clearBtn) clearBtn.classList.add('hidden');
      applyFilterAndRender(true);
    });
  }
}

// Floating Refresh Button Setup
function setupRefreshButton() {
  const refreshBtn = document.getElementById('floating-refresh-btn');
  const refreshIcon = document.getElementById('refresh-icon');

  if (refreshBtn) {
    refreshBtn.addEventListener('click', async () => {
      if (refreshIcon) refreshIcon.classList.add('animate-spin');
      refreshBtn.disabled = true;

      try {
        await loadMarketsData(true, true, true);
        showToast('🔄 App & Live Markets refreshed!', 'success');
      } catch (err) {
        showToast('⚠️ Refresh failed', 'error');
      } finally {
        setTimeout(() => {
          if (refreshIcon) refreshIcon.classList.remove('animate-spin');
          refreshBtn.disabled = false;
        }, 500);
      }
    });
  }
}

const PAGE_TITLES = {
  home: 'NEW GAZIABAD RESULTS – Latest Results & Updates',
  about: 'About – NEW GAZIABAD RESULTS Live Market Results & Records Information',
  contact: 'Contact Us – NEW GAZIABAD RESULTS Help & Support',
  privacy: 'Privacy Policy – NEW GAZIABAD RESULTS',
  terms: 'Terms & Conditions – NEW GAZIABAD RESULTS'
};

const PAGE_DESCRIPTIONS = {
  home: 'Get the latest NEW GAZIABAD RESULTS, daily live market results, record charts, and draw timings in real time.',
  about: 'Learn about NEW GAZIABAD RESULTS, our live market results platform, historical chart data, and market draw timing schedules.',
  contact: 'Get in touch with NEW GAZIABAD RESULTS for technical support, feedback, and general inquiries.',
  privacy: 'Read the NEW GAZIABAD RESULTS Privacy Policy regarding user privacy, cookies, data collection, and security.',
  terms: 'Read the NEW GAZIABAD RESULTS Terms & Conditions governing website usage, disclaimer, and guidelines.'
};

// Page Navigation & Contact Form
function setupNavigation() {
  const hamburgerBtn = document.getElementById('hamburger-btn');
  const closeDrawerBtn = document.getElementById('close-drawer-btn');
  const sideDrawer = document.getElementById('side-drawer');
  const drawerOverlay = document.getElementById('drawer-overlay');

  function openDrawer() {
    if (sideDrawer) sideDrawer.classList.remove('-translate-x-full');
    if (drawerOverlay) drawerOverlay.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
  }

  function closeDrawer() {
    if (sideDrawer) sideDrawer.classList.add('-translate-x-full');
    if (drawerOverlay) drawerOverlay.classList.add('hidden');
    document.body.style.overflow = '';
  }

  if (hamburgerBtn) hamburgerBtn.addEventListener('click', openDrawer);
  if (closeDrawerBtn) closeDrawerBtn.addEventListener('click', closeDrawer);
  if (drawerOverlay) drawerOverlay.addEventListener('click', closeDrawer);

  // Attach navigation listeners to all nav-btn elements
  const navBtns = document.querySelectorAll('.nav-btn');
  navBtns.forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      const target = btn.getAttribute('data-target') || 'home';
      const section = btn.getAttribute('data-section');
      if (target) {
        closeDrawer();
        switchPage(target);
        if (section) {
          setTimeout(() => {
            const secEl = document.getElementById(section);
            if (secEl) {
              secEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
          }, 80);
        }
      }
    });
  });

  // Handle initial URL hash if present (e.g. #about, #contact, #privacy, #terms)
  const hash = (window.location.hash || '').replace('#', '');
  if (['about', 'contact', 'privacy', 'terms', 'home'].includes(hash)) {
    switchPage(hash);
  }
}

export function switchPage(targetPageId) {
  const pageViews = document.querySelectorAll('.page-view');
  pageViews.forEach(view => {
    if (view.id === `view-${targetPageId}`) {
      view.classList.remove('hidden');
    } else {
      view.classList.add('hidden');
    }
  });

  // Dynamic title & meta description update for SEO
  if (PAGE_TITLES[targetPageId]) {
    document.title = PAGE_TITLES[targetPageId];
  }
  const metaDesc = document.querySelector('meta[name="description"]');
  if (metaDesc && PAGE_DESCRIPTIONS[targetPageId]) {
    metaDesc.setAttribute('content', PAGE_DESCRIPTIONS[targetPageId]);
  }

  // Hash state update
  if (targetPageId !== 'home') {
    window.location.hash = targetPageId;
  } else if (window.location.hash && window.location.hash !== '#home') {
    history.replaceState(null, '', window.location.pathname);
  }

  // Update active styling in header navigation
  const headerNavLinks = document.querySelectorAll('header .nav-btn');
  headerNavLinks.forEach(link => {
    const target = link.getAttribute('data-target');
    if (target === targetPageId) {
      link.classList.add('active-nav-link', 'bg-amber-500/80');
    } else {
      link.classList.remove('active-nav-link', 'bg-amber-500/80');
    }
  });

  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function setupContactForm() {
  const form = document.getElementById('contact-form');
  const successAlert = document.getElementById('contact-success-alert');
  const errorAlert = document.getElementById('contact-error-alert');
  const errorMsg = document.getElementById('contact-error-msg');

  if (!form) return;

  form.addEventListener('submit', (e) => {
    e.preventDefault();

    const nameInput = document.getElementById('contact-name');
    const emailInput = document.getElementById('contact-email');
    const messageInput = document.getElementById('contact-message');

    const name = (nameInput?.value || '').trim();
    const email = (emailInput?.value || '').trim();
    const message = (messageInput?.value || '').trim();

    if (successAlert) successAlert.classList.add('hidden');
    if (errorAlert) errorAlert.classList.add('hidden');

    if (!name || !email || !message) {
      if (errorMsg) errorMsg.textContent = 'Please fill in all required fields.';
      if (errorAlert) errorAlert.classList.remove('hidden');
      return;
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      if (errorMsg) errorMsg.textContent = 'Please enter a valid email address.';
      if (errorAlert) errorAlert.classList.remove('hidden');
      return;
    }

    if (successAlert) successAlert.classList.remove('hidden');
    form.reset();
    showToast('✉️ Message sent successfully!', 'success');
  });
}

// Network status / Offline warning
function setupNetworkListeners() {
  const offlineBanner = document.getElementById('offline-banner');
  const retryBtn = document.getElementById('retry-connection-btn');

  function checkOnlineStatus() {
    if (!navigator.onLine) {
      if (offlineBanner) offlineBanner.classList.remove('hidden');
      showToast('No Internet Connection', 'error');
      setServerStatus('offline');
    } else {
      if (offlineBanner) offlineBanner.classList.add('hidden');
    }
  }

  window.addEventListener('online', () => {
    checkOnlineStatus();
    showToast('Internet reconnected!', 'success');
    setServerStatus('online');
    loadMarketsData(false);
  });

  window.addEventListener('offline', checkOnlineStatus);

  if (retryBtn) {
    retryBtn.addEventListener('click', () => {
      if (navigator.onLine) {
        if (offlineBanner) offlineBanner.classList.add('hidden');
        setServerStatus('online');
        loadMarketsData(true);
        showToast('Connection restored!', 'success');
      } else {
        setServerStatus('offline');
        showToast('Still offline. Please check network.', 'error');
      }
    });
  }

  checkOnlineStatus();
}

function updateServerStatusBanner(status) {
  const banner = document.getElementById('server-status-banner');
  const icon = document.getElementById('server-status-icon');
  const text = document.getElementById('server-status-text');
  if (!banner || !icon || !text) return;

  if (status === 'online') {
    banner.className = 'w-full py-2.5 px-4 text-center text-xs sm:text-sm font-extrabold shadow-xs transition-colors duration-300 ease-in-out flex items-center justify-center gap-2 bg-emerald-600 text-white shrink-0';
    icon.textContent = '🟢';
    text.textContent = 'Server Status: Online';
  } else if (status === 'reconnecting') {
    banner.className = 'w-full py-2.5 px-4 text-center text-xs sm:text-sm font-extrabold shadow-xs transition-colors duration-300 ease-in-out flex items-center justify-center gap-2 bg-amber-500 text-slate-950 shrink-0';
    icon.textContent = '🟡';
    text.textContent = 'Server Status: Reconnecting...';
  } else if (status === 'offline') {
    banner.className = 'w-full py-2.5 px-4 text-center text-xs sm:text-sm font-extrabold shadow-xs transition-colors duration-300 ease-in-out flex items-center justify-center gap-2 bg-rose-600 text-white shrink-0';
    icon.textContent = '🔴';
    text.textContent = 'Server Status: Offline';
  }
}

function updateConnectionBanner() {
  const dbStatusEl = document.getElementById('db-connection-status');
  if (dbStatusEl) {
    if (!lastSnapshotSheetConfigured) {
      dbStatusEl.innerHTML = `<span class="inline-flex items-center gap-1.5 text-xs text-amber-700 font-bold bg-amber-50 px-2.5 py-1 rounded-full border border-amber-300"><span class="w-2 h-2 rounded-full bg-amber-500"></span>Sheet Not Connected</span>`;
    } else {
      dbStatusEl.innerHTML = `<span class="inline-flex items-center gap-1.5 text-xs text-emerald-600 font-bold bg-emerald-50 px-2.5 py-1 rounded-full border border-emerald-200"><span class="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>Live Result Server</span>`;
    }
  }
}

// Helper: Generate clean URL slug for a market (e.g. "DEHLI NOON" -> "dehli-noon")
export function getMarketSlug(marketName) {
  if (!marketName) return '';
  return String(marketName)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// Helper: Get record chart redirection URL for a market
export function getRecordChartUrl(market) {
  if (market) {
    const slug = getMarketSlug(market.market_name);
    if (slug) {
      return `/${slug}`;
    }
    if (market.id) {
      return `/chart?id=${encodeURIComponent(market.id)}`;
    }
  }
  return '/chart';
}

// ----------------------------------------------------
// IST AUTOMATIC DAILY SHIFT TICKER
// Exact rules:
// - Normal Markets: 12:00 AM IST
// - Gali: 01:00 AM IST
// - Disawer: 12:21 AM IST
// ----------------------------------------------------
// IST AUTOMATIC DISPLAY TICKER
// ----------------------------------------------------
let autoShiftTickerInterval = null;

function startAutoShiftTicker() {
  if (autoShiftTickerInterval) return;

  async function checkAndRender() {
    if (!isLoading && !document.hidden && navigator.onLine) {
      try {
        const snap = await fetchLiveSnapshot({ fresh: false });
        if (snap.fromCache && snap.error && allMarkets.length > 0 && (!snap.markets || snap.markets.length === 0)) {
          return;
        }
        allMarkets = snap.markets || [];
        allResults = snap.results || [];
        snapshotLoadedOnce = true;
        lastSnapshotSheetConfigured = snap.sheetConfigured !== false;
        cachedDateResults.clear();
        updateKnownMarkets(allMarkets);
        updateConnectionBanner();
        updateActiveMarketsCount();
        await applyFilterAndRender(false, false);
      } catch {
        // ignore background polling error
      }
    }
  }

  // Periodically sync fresh results every 15s when tab is active
  autoShiftTickerInterval = setInterval(checkAndRender, 15000);
}

// Toast Notifications System
function setupToastSystem() {
  // Toast container is present in index.html
}

export function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  if (!container) return;

  const toast = document.createElement('div');

  let typeClasses = 'bg-slate-900 text-white border-slate-700';
  let icon = 'ℹ️';

  if (type === 'success') {
    typeClasses = 'bg-emerald-800 text-emerald-50 border-emerald-600';
    icon = '✅';
  } else if (type === 'error') {
    typeClasses = 'bg-rose-800 text-rose-50 border-rose-600';
    icon = '❌';
  } else if (type === 'info') {
    typeClasses = 'bg-blue-900 text-blue-50 border-blue-700';
    icon = '⚡';
  }

  toast.className = `flex items-center gap-2.5 px-4 py-3 rounded-xl border shadow-lg text-sm font-semibold transform transition-all duration-300 animate-slide-up pointer-events-auto ${typeClasses}`;
  toast.innerHTML = `
    <span>${icon}</span>
    <span>${escapeHtml(message)}</span>
  `;

  container.appendChild(toast);

  setTimeout(() => {
    toast.classList.add('opacity-0', 'translate-y-2');
    setTimeout(() => {
      toast.remove();
    }, 300);
  }, 3500);
}

function showErrorState(message) {
  const errorBox = document.getElementById('error-container');
  const errorMsg = document.getElementById('error-message');
  if (errorBox) {
    errorBox.classList.remove('hidden');
    if (errorMsg) errorMsg.textContent = message;
  }
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function updateActiveMarketsCount() {
  const countEl = document.getElementById('active-markets-count');
  if (countEl) {
    const activeCount = allMarkets.filter(m => m.status !== 'Hidden').length;
    countEl.textContent = activeCount || '0';
  }
}

let footerClockInterval = null;
function startFooterClock() {
  if (footerClockInterval) return;
  const clockEl = document.getElementById('footer-local-time');
  
  function tick() {
    if (!clockEl) return;
    const now = new Date();
    clockEl.textContent = `Local Time: ${now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
  }
  
  tick();
  footerClockInterval = setInterval(tick, 1000);
}
