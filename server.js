// ETA Tracker server v3 (Prototype)
// - Static fleet: truck #, driver, Samsara link (valid ~1 year)
// - Multi-stop daily loads (Pickup & Delivery) + 1-paste trip assignment parser
// - Auto-geofence arrival & departure detection ("at shipper" / "at receiver") + detention time log
// - Runs on PORT 3001 by default so it stays completely separate from the Desktop copy on 3000.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fetchShareLink, isValidLink, closeBrowser, LinkError } = require('./lib/samsara');
const { geocode, roadMiles, haversineMiles, parseUsAddress, normalizeAddress, timeZoneFor } = require('./lib/geo');
const {
  cityState, destLabel, etaFor, apptText, apptDate, fmtTimeInTz, fmtDurationMs,
  buildUpdate, buildStopTimesReport,
} = require('./lib/format');
const { parseTripMessage } = require('./lib/parser');

const PORT = Number(process.env.PORT) || 3001;
const REFRESH_MS = (Number(process.env.REFRESH_MINUTES) || 2) * 60 * 1000;
const CONCURRENCY = Math.max(1, Number(process.env.REFRESH_CONCURRENCY) || 3); // fewer = less memory for Chromium
const LINK_DAYS = 365;

// Geofence & Alert thresholds
const GEOFENCE_ARRIVE_MI = Number(process.env.GEOFENCE_MILES) || 0.5;
const GEOFENCE_DEPART_MI = Number(process.env.GEOFENCE_DEPART_MILES) || Math.max(GEOFENCE_ARRIVE_MI * 1.5, 0.75);
const GEOFENCE_MAX_SPEED = 15; // mph (avoids interstate drive-bys unless <= 0.15 mi)
const STOP_ALERT_MIN = Number(process.env.STOP_ALERT_MINUTES) || 120;         // 2 hours at shipper/receiver
const TRANSIT_STOP_ALERT_MIN = Number(process.env.TRANSIT_STOP_MINUTES) || 15; // 15 min stopped in transit
const ALERT_SNOOZE_MS = 60 * 60 * 1000; // snooze acknowledged alert for 60 min

const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'trucks.json');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------- storage ----------
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, obj) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const data = JSON.stringify(obj, null, 2);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, data);
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(tmp, file);
        return;
      } catch (e) {
        if ((e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES') && attempt < 4) {
          // Brief pause for Windows antivirus/indexer handle release
          const until = Date.now() + 25 * (attempt + 1);
          while (Date.now() < until) {}
          continue;
        }
        // Fallback: write directly in-place instead of crashing the server
        fs.writeFileSync(file, data);
        try { fs.unlinkSync(tmp); } catch {}
        return;
      }
    }
  } catch (e) {
    console.error(`[writeJson] failed for ${path.basename(file)}:`, e.message);
    try { fs.unlinkSync(tmp); } catch {}
  }
}
let trucks = readJson(DATA_FILE, []);
let history = readJson(HISTORY_FILE, []);
const save = () => writeJson(DATA_FILE, trucks);
const saveHistory = () => writeJson(HISTORY_FILE, history.slice(0, 500));
const findTruck = (id) => trucks.find((t) => t.id === id);

function ymd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function addDays(dateStr, days) {
  const d = dateStr ? new Date(dateStr + 'T00:00:00') : new Date();
  d.setDate(d.getDate() + days);
  return ymd(d);
}
const today = () => ymd(new Date());
const str = (v) => String(v == null ? '' : v).trim();

function hasLoad(t) {
  return !!(t.loadNumber || t.destination || t.appt || (Array.isArray(t.stops) && t.stops.length > 0));
}

function getPrimaryDelivery(stops) {
  if (!Array.isArray(stops) || !stops.length) return null;
  const deliveries = stops.filter((s) => s.type === 'delivery');
  if (!deliveries.length) return stops[stops.length - 1];
  // Prefer currently-at delivery, then next non-departed delivery, else last delivery
  return (
    deliveries.find((s) => s.currentlyAt) ||
    deliveries.find((s) => !s.departedAt) ||
    deliveries[deliveries.length - 1]
  );
}

// Automatically determines which stop (Pickup vs Delivery) the truck is currently heading to or at:
// 1. If currently inside a stop (at shipper / at receiver), target is that stop.
// 2. If user pinned targetStopId (and it hasn't departed), use that stop.
// 3. Otherwise pick the first non-departed stop — EXCEPT if an unvisited pickup stop's APPT
//    already passed > 2h ago and the truck is > 15 mi away (trip pasted mid-transit after pickup),
//    automatically advance to the next non-departed stop (Delivery).
function resolveTargetStop(t, now = Date.now()) {
  const stops = Array.isArray(t.stops) ? t.stops : [];
  if (!stops.length) return null;

  const atStop = stops.find((s) => s.currentlyAt || (s.arrivedAt && !s.departedAt));
  if (atStop) {
    t.targetStopId = atStop.id;
    return atStop;
  }

  if (t.targetStopId) {
    const pinned = stops.find((s) => s.id === t.targetStopId);
    if (pinned && !pinned.departedAt) return pinned;
    // Pinned stop departed -> auto-advance!
    t.targetStopId = null;
  }

  const remaining = stops.filter((s) => !s.departedAt);
  if (!remaining.length) return stops[stops.length - 1];

  for (let i = 0; i < remaining.length; i++) {
    const s = remaining[i];
    const hasLater = i < remaining.length - 1;
    if (s.type === 'pickup' && !s.arrivedAt && hasLater) {
      const ad = s.appt ? apptDate(s.appt, s.timeZone || 'America/Chicago') : null;
      const pastAppt = ad && (now - ad.getTime() > 2 * 60 * 60 * 1000);
      const farFromPickup = typeof s.distanceMi === 'number' && s.distanceMi > 15;
      if (pastAppt && farFromPickup) continue; // already picked up before trip was pasted
    }
    return s;
  }
  return remaining[remaining.length - 1];
}

const EXEMPT_TRANSIT_OVERRIDES = new Set(['on break', '34 hr reset', 'at shipper', 'at receiver', 'delivered']);

function computeAlerts(t, now = Date.now()) {
  if (!hasLoad(t)) return [];
  const alerts = [];
  const acks = t.alertAcks || {};
  const isSnoozed = (id) => acks[id] && (now - acks[id] < ALERT_SNOOZE_MS);
  const stops = Array.isArray(t.stops) ? t.stops : [];

  // 1. At shipper / at receiver > 2 hours
  for (const s of stops) {
    if (s.arrivedAt && !s.departedAt) {
      const dwellMs = Math.max(0, now - s.arrivedAt);
      const dwellMin = Math.floor(dwellMs / 60000);
      if (dwellMin >= STOP_ALERT_MIN) {
        const id = `stop_2h:${s.id}`;
        if (!isSnoozed(id)) {
          const where = s.type === 'pickup' ? 'At shipper' : 'At receiver';
          alerts.push({
            id,
            type: 'stop_2h',
            severity: 'high',
            stopType: s.type,
            stopId: s.id,
            minutes: dwellMin,
            text: `${where} ${fmtDurationMs(dwellMs)} (> 2h)`,
          });
        }
      }
    }
  }

  // 2. Stopped > 15 minutes while in transit
  const c = t.computed || {};
  const atAnyStop = stops.some((s) => s.currentlyAt || (s.arrivedAt && !s.departedAt));
  const overrideExempt = EXEMPT_TRANSIT_OVERRIDES.has(String(t.statusOverride || '').toLowerCase());
  const isDelivered = c.autoStatus === 'delivered' || c.status === 'delivered';

  if (!atAnyStop && !overrideExempt && !isDelivered && t.stoppedSince) {
    const stoppedMs = Math.max(0, now - t.stoppedSince);
    const stoppedMin = Math.floor(stoppedMs / 60000);
    if (stoppedMin >= TRANSIT_STOP_ALERT_MIN) {
      const id = `transit_15m:${t.stoppedSince}`;
      if (!isSnoozed(id)) {
        alerts.push({
          id,
          type: 'transit_15m',
          severity: 'medium',
          minutes: stoppedMin,
          text: `Stopped in transit ${fmtDurationMs(stoppedMs)} (> 15m)`,
        });
      }
    }
  }

  return alerts;
}

function syncLegacyFields(t) {
  const target = resolveTargetStop(t) || getPrimaryDelivery(t.stops);
  if (target) {
    t.destination = target.address || '';
    t.appt = target.appt || '';
    if (target.geo) t.destGeo = target.geo;
  }
}

function ensureStops(t) {
  if (!Array.isArray(t.stops)) t.stops = [];
  if (t.stops.length === 0 && (t.destination || t.appt)) {
    t.stops = [{
      id: crypto.randomUUID(),
      index: 1,
      type: 'delivery',
      name: '',
      address: normalizeAddress(t.destination || ''),
      phone: '',
      appt: t.appt || '',
      refNum: '',
      loadType: '',
      geo: t.destGeo ? { ...t.destGeo } : null,
      timeZone: (t.computed && t.computed.timeZone) || null,
      arrivedAt: null,
      departedAt: null,
      arrivedAuto: false,
      departedAuto: false,
      currentlyAt: false,
      distanceMi: null,
    }];
  }
}

// ---------- migration from v1/v2 ----------
for (const t of trucks) {
  t.refreshing = false;
  if (t.link && t.linkAddedAt && t.linkExpires === addDays(t.linkAddedAt, 30)) {
    t.linkExpires = addDays(t.linkAddedAt, LINK_DAYS);
  }
  if (t.driverName === undefined) t.driverName = '';
  if (t.loadNumber && !t.loadAssignedAt) t.loadAssignedAt = t.createdAt || Date.now();
  ensureStops(t);
  for (const s of t.stops) {
    const cleaned = normalizeAddress(s.address || '');
    if (cleaned !== s.address) {
      s.address = cleaned;
      s.geo = null;
    }
  }
  syncLegacyFields(t);
}
save();

// ---------- geofence & stop evaluation ----------
function pickEventTime(live) {
  const now = Date.now();
  if (live && typeof live.gpsTime === 'number' && live.gpsTime > 0 && Math.abs(now - live.gpsTime) <= 15 * 60 * 1000) {
    return live.gpsTime;
  }
  return now;
}

async function evaluateStops(t) {
  ensureStops(t);
  const live = t.live;
  const here = live ? { lat: live.lat, lng: live.lng } : null;
  const speed = live ? Number(live.speed) || 0 : 0;
  const now = Date.now();

  for (let i = 0; i < t.stops.length; i++) {
    const s = t.stops[i];
    s.index = i + 1;
    s.address = normalizeAddress(s.address || '');
    const addr = s.address;

    if (addr) {
      if (!s.geo || s.geo.address !== addr || !s.geo.precision) {
        const g = await geocode(addr).catch(() => null);
        s.geo = g ? { address: addr, lat: g.lat, lng: g.lng, precision: g.precision || 'zip' } : null;
      }
      const { state } = parseUsAddress(addr);
      s.timeZone = timeZoneFor(state, s.geo && s.geo.lat, s.geo && s.geo.lng);
    } else {
      s.geo = null;
      s.timeZone = s.timeZone || 'America/Chicago';
    }

    s.apptText = s.appt ? apptText(s.appt, s.timeZone) : '';
    s.geocodeFailed = !!addr && !s.geo;

    if (here && s.geo) {
      const dist = haversineMiles(here, s.geo);
      s.distanceMi = Math.round(dist * 100) / 100;

      // Auto arrival/departure only on street-level geocodes (prevents false triggers at city/ZIP centroids)
      if (s.geo.precision === 'street') {
        const insideArrive = dist <= GEOFENCE_ARRIVE_MI && (speed <= GEOFENCE_MAX_SPEED || dist <= 0.15);
        const outsideDepart = dist > GEOFENCE_DEPART_MI;

        if (!s.arrivedAt && insideArrive) {
          s.arrivedAt = pickEventTime(live);
          s.arrivedAuto = true;
          s.currentlyAt = true;
          s.enteredGeofence = true;
        } else if (s.arrivedAt && !s.departedAt) {
          if (insideArrive) {
            s.currentlyAt = true;
            s.enteredGeofence = true;
          } else if (s.enteredGeofence && outsideDepart) {
            // Only auto-depart if GPS actually observed the truck inside the geofence first
            s.currentlyAt = false;
            s.departedAt = pickEventTime(live);
            s.departedAuto = true;
          } else {
            // Manually marked arrived while outside geofence: keep on site until manually departed
            s.currentlyAt = true;
          }
        } else if (s.departedAt) {
          s.currentlyAt = false;
        }
      } else {
        // City/ZIP fallback: don't auto-detect, respect manual arrivedAt/departedAt
        s.currentlyAt = !!(s.arrivedAt && !s.departedAt);
      }
    } else {
      s.distanceMi = null;
      s.currentlyAt = !!(s.arrivedAt && !s.departedAt);
    }

    s.arrivedText = s.arrivedAt ? fmtTimeInTz(s.arrivedAt, s.timeZone, true) : '';
    s.departedText = s.departedAt ? fmtTimeInTz(s.departedAt, s.timeZone, true) : '';
    if (s.arrivedAt) {
      const endMs = s.departedAt || now;
      s.dwellMs = Math.max(0, endMs - s.arrivedAt);
    } else {
      s.dwellMs = null;
    }
  }

  syncLegacyFields(t);
}

// ---------- refresh logic ----------
async function refreshTruck(t) {
  if (!t || !t.link || t.refreshing) return;
  t.refreshing = true;
  try {
    const live = await fetchShareLink(t.link);
    t.live = { ...live, fetchedAt: Date.now() };
    t.error = null;
    t.linkBroken = false;
    await computeUpdate(t);
  } catch (e) {
    t.error = e.message || String(e);
    if (e instanceof LinkError) t.linkBroken = true;
    console.error(`[${t.truckNumber}] ${t.error}`);
    if (t.live) await computeUpdate(t).catch(() => {});
  } finally {
    t.refreshing = false;
    t.lastAttempt = Date.now();
    save();
  }
}

async function computeUpdate(t) {
  await evaluateStops(t);

  const live = t.live;
  const location = live ? cityState(live.formatted) : '';
  const stops = t.stops || [];
  const deliveries = stops.filter((s) => s.type === 'delivery');

  const atDelivery = deliveries.find((s) => s.currentlyAt || (s.arrivedAt && !s.departedAt));
  const atPickup = stops.find((s) => s.type === 'pickup' && (s.currentlyAt || (s.arrivedAt && !s.departedAt)));
  const allDeliveriesDone = deliveries.length > 0 && deliveries.every((s) => s.arrivedAt && s.departedAt);

  let autoStatus = '';
  if (atDelivery) autoStatus = 'at receiver';
  else if (atPickup) autoStatus = 'at shipper';
  else if (allDeliveriesDone) autoStatus = 'delivered';
  else if (live) autoStatus = live.speed > 2 ? 'rolling' : 'stopped';

  const status = t.statusOverride || autoStatus;
  const activeStop = atDelivery || atPickup || null;

  // Track continuous stopped duration while in transit (for >15m alert)
  const inTransit = hasLoad(t) && !activeStop && !allDeliveriesDone;
  if (inTransit && live) {
    if (live.speed <= 2) {
      if (!t.stoppedSince) t.stoppedSince = pickEventTime(live);
    } else {
      t.stoppedSince = null;
    }
  } else {
    t.stoppedSince = null;
  }

  const target = resolveTargetStop(t) || getPrimaryDelivery(stops);
  const dest = target ? target.address : (t.destination || '').trim();
  const apptVal = target ? target.appt : (t.appt || '');

  let miles = null, milesApprox = false, etaTxt = '', etaMs = null, apptTxt = '', apptMs = null, deltaMin = null, tz = null;

  if (dest) {
    let destGeo = target ? target.geo : t.destGeo;
    if (!destGeo || destGeo.address !== dest) {
      const g = await geocode(dest).catch(() => null);
      destGeo = g ? { address: dest, lat: g.lat, lng: g.lng, precision: g.precision || 'zip' } : null;
      t.destGeo = destGeo;
      if (target) target.geo = destGeo;
      t.route = null;
    } else {
      t.destGeo = destGeo;
    }

    const { state } = parseUsAddress(dest);
    tz = (target && target.timeZone) || timeZoneFor(state, destGeo && destGeo.lat, destGeo && destGeo.lng);

    if (activeStop && (!target || target.id === activeStop.id)) {
      miles = 0;
      milesApprox = false;
      etaMs = activeStop.arrivedAt || Date.now();
      const label = activeStop.type === 'pickup' ? 'At shipper' : 'At receiver';
      etaTxt = activeStop.arrivedAt ? `Arrived ${fmtTimeInTz(activeStop.arrivedAt, tz, false)}` : label;
    } else if (allDeliveriesDone && target && target.arrivedAt) {
      miles = 0;
      milesApprox = false;
      etaMs = target.arrivedAt;
      etaTxt = `Delivered ${fmtTimeInTz(target.departedAt || target.arrivedAt, tz, false)}`;
    } else if (destGeo && live) {
      const here = { lat: live.lat, lng: live.lng };
      const r = t.route;
      const stale = !r || r.dest !== dest || haversineMiles(here, r.from) > 1 || Date.now() - r.at > 15 * 60 * 1000;
      if (stale) {
        const rm = await roadMiles(here, destGeo);
        t.route = { dest, from: here, at: Date.now(), miles: rm.miles, approx: rm.approx };
      }
      miles = Math.round(t.route.miles);
      milesApprox = t.route.approx;
      const eta = etaFor(t.route.miles, tz);
      etaTxt = eta.text;
      etaMs = eta.date.getTime();
    }

    const ad = apptDate(apptVal, tz);
    if (ad) apptMs = ad.getTime();
    if (etaMs && apptMs) deltaMin = Math.round((apptMs - etaMs) / 60000); // + buffer, - late
    apptTxt = apptText(apptVal, tz);
  }

  const destination = dest ? destLabel(dest) : '';
  t.computed = {
    location, autoStatus, status, miles, milesApprox, eta: etaTxt, etaMs, appt: apptTxt, apptMs,
    deltaMin, late: deltaMin == null ? null : deltaMin < 0, timeZone: tz, destination,
    geocodeFailed: !!dest && !t.destGeo,
    targetStop: target ? {
      id: target.id,
      index: target.index,
      type: target.type,
      name: target.name,
    } : null,
    activeStop: activeStop ? {
      id: activeStop.id,
      index: activeStop.index,
      type: activeStop.type,
      name: activeStop.name,
      arrivedAt: activeStop.arrivedAt,
      currentlyAt: activeStop.currentlyAt,
      dwellMs: activeStop.dwellMs,
      timeZone: activeStop.timeZone,
    } : null,
  };
  t.alerts = computeAlerts(t);
  t.update = hasLoad(t)
    ? buildUpdate({ loadNumber: t.loadNumber, location, miles, status, destination, eta: etaTxt, appt: apptTxt })
    : null;
  t.stopTimesReport = hasLoad(t) && stops.length ? buildStopTimesReport(t) : null;
  t.updatedAt = Date.now();
}

let lastRunAt = null, nextRunAt = null, running = false;
async function refreshAll() {
  if (running) return;
  running = true;
  try {
    const td = today();
    const queue = trucks.filter((t) => t.link && !(t.linkExpires && t.linkExpires < td));
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
      while (queue.length) await refreshTruck(queue.shift());
    }));
  } finally {
    running = false;
    lastRunAt = Date.now();
    nextRunAt = lastRunAt + REFRESH_MS;
  }
}
function scheduleLoop() {
  refreshAll().finally(() => setTimeout(scheduleLoop, REFRESH_MS));
}

// ---------- helpers ----------
function matchTruckByUnit(unit) {
  const clean = str(unit).replace(/^#/, '').trim().toLowerCase();
  if (!clean) return null;
  let found = trucks.find((t) => str(t.truckNumber).replace(/^#/, '').trim().toLowerCase() === clean);
  if (!found) {
    const noZero = clean.replace(/^0+/, '');
    found = trucks.find((t) => str(t.truckNumber).replace(/^#/, '').trim().toLowerCase().replace(/^0+/, '') === noZero);
  }
  return found || null;
}

function parseTimestampInput(val, timeZone) {
  if (val === null || val === '') return null;
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  const s = str(val);
  if (!s) return null;
  // Wall-clock "YYYY-MM-DDTHH:mm" in the stop's timeZone
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(s)) {
    const d = apptDate(s.slice(0, 16), timeZone || 'America/Chicago');
    return d ? d.getTime() : null;
  }
  const parsed = Date.parse(s);
  return Number.isNaN(parsed) ? null : parsed;
}

function csvCell(v) {
  const s = String(v == null ? '' : v);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function buildDetentionCsv() {
  const header = [
    'Load Status', 'Truck #', 'Load # (REF)', 'Trip #', 'Broker',
    'Stop #', 'Stop Type', 'Facility', 'Address', 'APPT',
    'Arrived (IN)', 'Departed (OUT)', 'Total Time', 'Total Minutes',
  ];
  const rows = [header.map(csvCell).join(',')];

  const pushStops = (statusLabel, item) => {
    const stops = Array.isArray(item.stops) ? item.stops : [];
    const meta = item.tripMeta || {};
    stops.forEach((s, idx) => {
      const tz = s.timeZone || 'America/Chicago';
      const endMs = s.departedAt || (s.arrivedAt && statusLabel === 'Active' ? Date.now() : null);
      const dwellMs = s.arrivedAt && endMs && endMs >= s.arrivedAt ? endMs - s.arrivedAt : null;
      rows.push([
        statusLabel,
        item.truckNumber || '',
        item.loadNumber || '',
        meta.tripNumber || '',
        meta.broker || '',
        idx + 1,
        s.type === 'pickup' ? 'Pickup' : 'Delivery',
        s.name || '',
        s.address || '',
        s.appt ? apptText(s.appt, tz) : (s.apptText || ''),
        s.arrivedAt ? fmtTimeInTz(s.arrivedAt, tz, true) : '',
        s.departedAt ? fmtTimeInTz(s.departedAt, tz, true) : (s.arrivedAt && statusLabel === 'Active' ? 'Still on site' : ''),
        dwellMs != null ? fmtDurationMs(dwellMs) : '',
        dwellMs != null ? Math.round(dwellMs / 60000) : '',
      ].map(csvCell).join(','));
    });
  };

  trucks.filter(hasLoad).forEach((t) => pushStops('Active', t));
  history.forEach((h) => pushStops('Completed', h));
  return rows.join('\r\n');
}

// ---------- HTTP helpers ----------
function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 2e5) req.destroy(); });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png' };
function serveStatic(req, res) {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

const FLEET_FIELDS = ['truckNumber', 'driverName', 'link', 'linkExpires', 'notes'];
const LOAD_FIELDS = ['loadNumber', 'destination', 'appt', 'statusOverride'];

function applyLink(t, b) {
  const newLink = str(b.link);
  if (newLink === (t.link || '')) return false;
  t.link = newLink;
  t.linkAddedAt = today();
  if (!str(b.linkExpires)) t.linkExpires = addDays(null, LINK_DAYS);
  t.linkBroken = false;
  t.error = null;
  t.live = null;
  return true;
}

function mergeStops(existingStops, incomingStops, isNewLoad) {
  const prev = isNewLoad ? [] : (Array.isArray(existingStops) ? existingStops : []);
  return incomingStops
    .map((raw, idx) => {
      const address = normalizeAddress(str(raw.address));
      const appt = str(raw.appt);
      const name = str(raw.name);
      if (!address && !appt && !name) return null;
      const match = prev.find((p) => (raw.id && p.id === raw.id) || (address && p.address.toLowerCase() === address.toLowerCase() && p.type === raw.type));
      const sameAddr = match && match.address.toLowerCase() === address.toLowerCase();
      return {
        id: (match && match.id) || str(raw.id) || crypto.randomUUID(),
        index: idx + 1,
        type: raw.type === 'pickup' ? 'pickup' : 'delivery',
        name,
        address,
        phone: str(raw.phone),
        appt,
        refNum: str(raw.refNum),
        loadType: str(raw.loadType),
        geo: sameAddr ? match.geo : null,
        timeZone: sameAddr ? match.timeZone : null,
        arrivedAt: match ? match.arrivedAt : null,
        departedAt: match ? match.departedAt : null,
        arrivedAuto: match ? !!match.arrivedAuto : false,
        departedAuto: match ? !!match.departedAuto : false,
        currentlyAt: match ? !!match.currentlyAt : false,
        enteredGeofence: match ? !!match.enteredGeofence : false,
        distanceMi: match ? match.distanceMi : null,
      };
    })
    .filter(Boolean);
}

// ---------- login (only when APP_PASSWORD is set) ----------
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const SESSION_DAYS = Number(process.env.SESSION_DAYS) || 30;
const COOKIE = 'eta_session';
const loginFails = new Map(); // ip -> { n, until }

// In the cloud (NODE_ENV=production, set by the Dockerfile) never run without a password:
// the dashboard holds live GPS share links and customer loads.
if (process.env.NODE_ENV === 'production' && !APP_PASSWORD && process.env.ALLOW_NO_PASSWORD !== '1') {
  console.error('APP_PASSWORD is not set. Refusing to start without a team password in production.');
  process.exit(1);
}
if (APP_PASSWORD && APP_PASSWORD.length < 12) {
  console.warn('Warning: APP_PASSWORD is short. Use 12+ characters (a few random words works well).');
}
if (APP_PASSWORD && !process.env.SESSION_SECRET) {
  console.warn('Warning: SESSION_SECRET is not set, so everyone is signed out on every restart.');
}

// The password is part of what's signed, so changing APP_PASSWORD signs everyone out.
function sign(v) { return crypto.createHmac('sha256', SESSION_SECRET).update(`${v}|${APP_PASSWORD}`).digest('hex'); }
function makeSession() {
  const exp = String(Date.now() + SESSION_DAYS * 864e5);
  return `${exp}.${sign(exp)}`;
}
function validSession(req) {
  const m = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!m) return false;
  const [exp, sig] = decodeURIComponent(m[1]).split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const good = Buffer.from(sign(exp)), got = Buffer.from(sig);
  return good.length === got.length && crypto.timingSafeEqual(good, got);
}
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function readForm(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 1e4) req.destroy(); });
    req.on('end', () => resolve(new URLSearchParams(b)));
    req.on('error', () => resolve(new URLSearchParams()));
  });
}
function loginPage(res, error) {
  res.writeHead(error ? 401 : 200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ETA Tracker - Sign in</title><link rel="icon" href="/favicon.svg">
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0}
form{background:#1e293b;padding:32px;border-radius:12px;width:300px;display:grid;gap:14px;box-shadow:0 10px 30px #0006}
h1{margin:0;font-size:20px}input,button{font:inherit;padding:10px 12px;border-radius:8px;border:1px solid #334155}
input{background:#0f172a;color:inherit}button{background:#3b82f6;color:#fff;border:0;cursor:pointer;font-weight:600}
.err{color:#f87171;font-size:14px;margin:0}</style></head><body>
<form method="post" action="/login"><h1>ETA Tracker</h1>
${error ? `<p class="err">${error}</p>` : ''}
<input type="password" name="password" placeholder="Team password" autofocus required>
<button type="submit">Sign in</button></form></body></html>`);
}
function cookieAttrs(req) {
  const secure = req.headers['x-forwarded-proto'] === 'https' || process.env.COOKIE_SECURE === '1';
  return `Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

// Returns true if the request was handled (login page/redirect/401)
async function handleAuth(req, res, url) {
  if (url.pathname === '/healthz') { res.writeHead(200); res.end('ok'); return true; }
  if (!APP_PASSWORD) return false;
  if (url.pathname === '/favicon.svg') return false;
  if (url.pathname === '/logout') {
    res.writeHead(302, { Location: '/login', 'Set-Cookie': `${COOKIE}=; Max-Age=0; ${cookieAttrs(req)}` });
    res.end(); return true;
  }
  if (url.pathname === '/login') {
    if (req.method !== 'POST') { loginPage(res); return true; }
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    const f = loginFails.get(ip);
    if (f && f.until > Date.now()) { loginPage(res, 'Too many attempts. Try again in a few minutes.'); return true; }
    const form = await readForm(req);
    if (safeEqual(form.get('password') || '', APP_PASSWORD)) {
      loginFails.delete(ip);
      res.writeHead(302, { Location: '/', 'Set-Cookie': `${COOKIE}=${makeSession()}; Max-Age=${SESSION_DAYS * 86400}; ${cookieAttrs(req)}` });
      res.end(); return true;
    }
    const n = (f ? f.n : 0) + 1;
    if (loginFails.size > 5000) loginFails.clear(); // keep memory bounded
    loginFails.set(ip, { n, until: n >= 5 ? Date.now() + 5 * 60e3 : 0 });
    await new Promise((r) => setTimeout(r, 1000)); // slow down password guessing
    loginPage(res, 'Wrong password.'); return true;
  }
  if (validSession(req)) return false;
  if (url.pathname.startsWith('/api/')) { sendJson(res, 401, { error: 'Signed out - reload the page' }); return true; }
  res.writeHead(302, { Location: '/login' }); res.end(); return true;
}

// ---------- routes ----------
const SECURITY_HEADERS = {
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};
const server = http.createServer(async (req, res) => {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);
  try {
    if (await handleAuth(req, res, url)) return;
    if (parts[0] !== 'api') return serveStatic(req, res);

    if (req.method === 'GET' && url.pathname === '/api/state') {
      const now = Date.now();
      for (const t of trucks) t.alerts = computeAlerts(t, now);
      return sendJson(res, 200, {
        trucks,
        history: history.slice(0, 150),
        lastRunAt,
        nextRunAt,
        running,
        refreshMs: REFRESH_MS,
        geofenceMiles: GEOFENCE_ARRIVE_MI,
        stopAlertMin: STOP_ALERT_MIN,
        transitStopAlertMin: TRANSIT_STOP_ALERT_MIN,
        port: PORT,
        now,
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/refresh') {
      refreshAll();
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname === '/api/detention.csv') {
      const csv = buildDetentionCsv();
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="detention-times-${today()}.csv"`,
        'Cache-Control': 'no-store',
      });
      return res.end(csv);
    }

    // Parse pasted trip text (preview before assigning)
    if (req.method === 'POST' && url.pathname === '/api/parse-trip') {
      const b = await readBody(req);
      const parsed = parseTripMessage(b.text || '');
      const matched = matchTruckByUnit(parsed.unitNumber);
      return sendJson(res, 200, {
        parsed,
        matchedTruckId: matched ? matched.id : null,
        matchedTruckNumber: matched ? matched.truckNumber : null,
      });
    }

    // create a fleet truck
    if (req.method === 'POST' && url.pathname === '/api/trucks') {
      const b = await readBody(req);
      if (!str(b.truckNumber)) return sendJson(res, 400, { error: 'Truck number is required' });
      if (trucks.some((x) => x.truckNumber.toLowerCase() === str(b.truckNumber).toLowerCase())) {
        return sendJson(res, 400, { error: `Truck #${str(b.truckNumber)} already exists` });
      }
      if (b.link && !isValidLink(b.link)) return sendJson(res, 400, { error: 'That is not a Samsara share link (https://cloud.samsara.com/o/…/fleet/viewer/…)' });
      const t = { id: crypto.randomUUID(), createdAt: Date.now(), truckNumber: str(b.truckNumber), driverName: str(b.driverName), notes: str(b.notes), link: '', stops: [] };
      applyLink(t, b);
      if (str(b.linkExpires)) t.linkExpires = str(b.linkExpires);
      trucks.push(t);
      save();
      refreshTruck(t);
      return sendJson(res, 201, t);
    }

    if (parts[1] === 'trucks' && parts[2]) {
      const t = findTruck(parts[2]);
      if (!t) return sendJson(res, 404, { error: 'Truck not found' });
      const sub = parts[3];

      // edit static fleet info
      if (req.method === 'PUT' && !sub) {
        const b = await readBody(req);
        if (b.link && !isValidLink(b.link)) return sendJson(res, 400, { error: 'That is not a Samsara share link' });
        if (b.truckNumber !== undefined && !str(b.truckNumber)) return sendJson(res, 400, { error: 'Truck number is required' });
        const linkChanged = b.link !== undefined && applyLink(t, b);
        for (const k of FLEET_FIELDS) if (k !== 'link' && b[k] !== undefined) t[k] = str(b[k]);
        save();
        if (linkChanged) refreshTruck(t);
        return sendJson(res, 200, t);
      }
      if (req.method === 'DELETE' && !sub) {
        trucks = trucks.filter((x) => x.id !== t.id);
        save();
        return sendJson(res, 200, { ok: true });
      }

      // assign / update today's load (supports both simple form and multi-stop parsed trips)
      if (req.method === 'PUT' && sub === 'load') {
        const b = await readBody(req);
        const newLoadNum = b.loadNumber !== undefined ? str(b.loadNumber) : (t.loadNumber || '');
        const isNew = !!(b.replaceStops || (newLoadNum && newLoadNum !== (t.loadNumber || '')));

        for (const k of LOAD_FIELDS) if (b[k] !== undefined) t[k] = str(b[k]);
        if (b.tripMeta !== undefined) t.tripMeta = b.tripMeta || null;

        if (Array.isArray(b.stops)) {
          t.stops = mergeStops(t.stops, b.stops, isNew);
          syncLegacyFields(t);
        } else {
          // Legacy single-destination update -> sync into delivery stop
          ensureStops(t);
          const del = getPrimaryDelivery(t.stops);
          const normDest = normalizeAddress(t.destination || '');
          if (del) {
            if (del.address.toLowerCase() !== normDest.toLowerCase()) {
              del.geo = null;
              if (isNew) { del.arrivedAt = null; del.departedAt = null; del.currentlyAt = false; }
            }
            del.address = normDest;
            del.appt = t.appt || '';
          } else if (normDest || t.appt) {
            t.stops.push({
              id: crypto.randomUUID(),
              index: t.stops.length + 1,
              type: 'delivery',
              name: '',
              address: normDest,
              phone: '',
              appt: t.appt || '',
              refNum: '',
              loadType: '',
              geo: null,
              timeZone: null,
              arrivedAt: null,
              departedAt: null,
              arrivedAuto: false,
              departedAuto: false,
              currentlyAt: false,
              distanceMi: null,
            });
          }
        }

        if (isNew) {
          t.loadAssignedAt = Date.now();
          t.lastCopiedAt = null;
          t.route = null;
          t.targetStopId = null;
          t.stoppedSince = null;
          t.alertAcks = {};
          if (b.statusOverride === undefined) t.statusOverride = '';
        }

        save();
        if (!t.live) refreshTruck(t);
        else computeUpdate(t).then(save).catch(() => {});
        return sendJson(res, 200, t);
      }

      // manually update arrival/departure timestamps on a stop
      if (req.method === 'PATCH' && sub === 'stops' && parts[4]) {
        ensureStops(t);
        const stop = t.stops.find((s) => s.id === parts[4]);
        if (!stop) return sendJson(res, 404, { error: 'Stop not found' });
        const b = await readBody(req);
        const tz = stop.timeZone || 'America/Chicago';

        if (b.action === 'arrive') {
          stop.arrivedAt = Date.now();
          stop.arrivedAuto = false;
          stop.currentlyAt = !stop.departedAt;
        } else if (b.action === 'depart') {
          if (!stop.arrivedAt) { stop.arrivedAt = Date.now(); stop.arrivedAuto = false; }
          stop.departedAt = Date.now();
          stop.departedAuto = false;
          stop.currentlyAt = false;
        } else if (b.action === 'clear-arrive') {
          stop.arrivedAt = null;
          stop.departedAt = null;
          stop.arrivedAuto = false;
          stop.departedAuto = false;
          stop.currentlyAt = false;
          stop.enteredGeofence = false;
        } else if (b.action === 'clear-depart') {
          stop.departedAt = null;
          stop.departedAuto = false;
          stop.currentlyAt = !!stop.arrivedAt;
        } else {
          if (b.arrivedAt !== undefined) {
            stop.arrivedAt = parseTimestampInput(b.arrivedAt, tz);
            stop.arrivedAuto = false;
          }
          if (b.departedAt !== undefined) {
            stop.departedAt = parseTimestampInput(b.departedAt, tz);
            stop.departedAuto = false;
          }
          stop.currentlyAt = !!(stop.arrivedAt && !stop.departedAt);
        }

        await computeUpdate(t).catch(() => {});
        save();
        return sendJson(res, 200, t);
      }

      // complete / clear load (truck & link stay; full stop times saved to history)
      if (req.method === 'DELETE' && sub === 'load') {
        if (hasLoad(t)) {
          const archivedStops = (t.stops || []).map((s) => ({
            index: s.index,
            type: s.type,
            name: s.name,
            address: s.address,
            appt: s.appt,
            apptText: s.apptText || (s.appt ? apptText(s.appt, s.timeZone || 'America/Chicago') : ''),
            timeZone: s.timeZone || 'America/Chicago',
            arrivedAt: s.arrivedAt || null,
            departedAt: s.departedAt || null,
            arrivedText: s.arrivedAt ? fmtTimeInTz(s.arrivedAt, s.timeZone || 'America/Chicago', true) : '',
            departedText: s.departedAt ? fmtTimeInTz(s.departedAt, s.timeZone || 'America/Chicago', true) : '',
            dwellMs: (s.arrivedAt && s.departedAt && s.departedAt >= s.arrivedAt) ? (s.departedAt - s.arrivedAt) : null,
          }));
          history.unshift({
            id: crypto.randomUUID(),
            truckNumber: t.truckNumber,
            loadNumber: t.loadNumber,
            destination: t.destination,
            appt: t.computed && t.computed.appt,
            lastEta: t.computed && t.computed.eta,
            tripMeta: t.tripMeta || null,
            stops: archivedStops,
            stopTimesReport: buildStopTimesReport({ ...t, stops: archivedStops }),
            assignedAt: t.loadAssignedAt,
            completedAt: Date.now(),
          });
          saveHistory();
        }
        for (const k of LOAD_FIELDS) t[k] = '';
        t.stops = [];
        t.tripMeta = null;
        t.destGeo = null;
        t.route = null;
        t.targetStopId = null;
        t.stoppedSince = null;
        t.alertAcks = {};
        t.alerts = [];
        t.loadAssignedAt = null;
        t.lastCopiedAt = null;
        t.stopTimesReport = null;
        await computeUpdate(t).catch(() => {});
        save();
        return sendJson(res, 200, t);
      }
      if (req.method === 'POST' && sub === 'target-stop') {
        const b = await readBody(req);
        ensureStops(t);
        const stop = t.stops.find((s) => s.id === b.stopId);
        if (!stop) return sendJson(res, 404, { error: 'Stop not found' });
        t.targetStopId = stop.id;
        t.route = null;
        await computeUpdate(t).catch(() => {});
        save();
        return sendJson(res, 200, t);
      }
      if (req.method === 'POST' && sub === 'ack-alert') {
        const b = await readBody(req);
        if (!t.alertAcks) t.alertAcks = {};
        if (b.alertId) t.alertAcks[String(b.alertId)] = Date.now();
        t.alerts = computeAlerts(t);
        save();
        return sendJson(res, 200, { ok: true, alerts: t.alerts });
      }
      if (req.method === 'POST' && sub === 'refresh') {
        refreshTruck(t);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && sub === 'copied') {
        t.lastCopiedAt = Date.now();
        save();
        return sendJson(res, 200, { ok: true });
      }
    }
    sendJson(res, 404, { error: 'Not found' });
  } catch (e) {
    sendJson(res, 500, { error: e.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`ETA Tracker Prototype running:  http://localhost:${PORT}`);
  console.log(APP_PASSWORD ? 'Login: ON (APP_PASSWORD set)' : 'Login: OFF (set APP_PASSWORD to require a password)');
  console.log(`Data folder: ${DATA_DIR}`);
  console.log(`Auto-refresh every ${REFRESH_MS / 60000} minute(s). Geofence radius: ${GEOFENCE_ARRIVE_MI} mi. Keep this window open.`);
  if (process.env.NO_REFRESH !== '1') scheduleLoop();
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => { await closeBrowser(); process.exit(0); });
}
