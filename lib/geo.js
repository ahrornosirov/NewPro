// Geocoding, road miles and time zones (free services, no API key).
const fs = require('fs');
const path = require('path');

const UA = 'ETA-Tracker/1.0 (personal dispatch dashboard)';
const CACHE_FILE = path.join(process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, '..', 'data'), 'geocache.json');

let cache = {};
try { cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch { cache = {}; }
function saveCache() {
  fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 1));
}

// Nominatim allows max 1 request/second
let nominatimChain = Promise.resolve();
function nominatim(params) {
  const run = async () => {
    const url = 'https://nominatim.openstreetmap.org/search?' +
      new URLSearchParams({ format: 'json', countrycodes: 'us', limit: '1', addressdetails: '1', ...params });
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error('Geocoder HTTP ' + r.status);
    const j = await r.json();
    await new Promise((res) => setTimeout(res, 1100));
    return j[0] ? { lat: Number(j[0].lat), lng: Number(j[0].lon) } : null;
  };
  const p = nominatimChain.then(run, run);
  nominatimChain = p.catch(() => {});
  return p;
}

function normalizeAddress(addr) {
  let s = String(addr || '').trim();
  // Unwrap markdown link: [Address text](https://...)
  const md = s.match(/\[([^\]]+)\]\(\s*https?:\/\/[^)]+\)/i);
  if (md) s = md[1].trim();
  // Remove Telegram/plain-text parenthesized or bracketed URLs: "Address (https://...)" or "<https://...>"
  s = s.replace(/\s*\(\s*https?:\/\/[^)]+\)\s*/gi, ' ');
  s = s.replace(/\s*<\s*https?:\/\/[^>]+>\s*/gi, ' ');
  // If ONLY a Google Maps /place/... URL was pasted, extract address from URL path
  const gmapsOnly = s.trim().match(/^https?:\/\/(?:www\.)?google\.com\/maps\/place\/([^/?#]+)/i);
  if (gmapsOnly) {
    try { s = decodeURIComponent(gmapsOnly[1].replace(/\+/g, ' ')); } catch {}
  } else {
    // Strip any stray trailing URL
    s = s.replace(/\s+https?:\/\/\S+/gi, '');
  }
  return s
    .replace(/\s*,\s*/g, ', ')
    .replace(/,\s*,+/g, ', ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function stripSuite(addr) {
  return normalizeAddress(addr)
    .replace(/\b(?:STE|SUITE|UNIT|APT|BLDG|BUILDING|FL|FLOOR|RM|ROOM|DOCK|BAY)\s*#?\s*[A-Z0-9-]+\b/gi, '')
    .replace(/\s+#\s*[A-Z0-9-]+\b/g, '')
    .replace(/\s*,\s*/g, ', ')
    .replace(/,\s*,+/g, ', ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function parseUsAddress(addr) {
  const s = normalizeAddress(addr);
  const m = s.match(/(?:^|,)\s*([^,]+?)\s*,?\s+([A-Z]{2})\b\.?\s*(\d{5})?(?:-\d{4})?\s*$/i);
  if (!m) return { city: '', state: '', zip: (s.match(/\b(\d{5})\b/) || [])[1] || '' };
  return { city: m[1].trim(), state: m[2].toUpperCase(), zip: m[3] || '' };
}

async function geocode(address) {
  const clean = normalizeAddress(address);
  const key = clean.toLowerCase();
  if (!key) return null;
  const hasStreet = /^\s*\d+\s+\S/.test(clean);
  if (cache[key] && (cache[key].precision || !hasStreet)) {
    return { ...cache[key], precision: cache[key].precision || (hasStreet ? 'street' : 'zip') };
  }
  const { city, state, zip } = parseUsAddress(clean);
  let res = null;
  let precision = 'city';
  if (hasStreet) {
    res = await nominatim({ q: clean });
    if (res) precision = 'street';
    if (!res) {
      const noSuite = stripSuite(clean);
      if (noSuite && noSuite.toLowerCase() !== key) {
        res = await nominatim({ q: noSuite });
        if (res) precision = 'street';
      }
    }
  }
  if (!res && zip) {
    res = await nominatim({ postalcode: zip });
    if (res) precision = 'zip';
  }
  if (!res && !hasStreet) {
    res = await nominatim({ q: clean });
    if (res) precision = 'city';
  }
  if (!res && city && state) {
    res = await nominatim({ city, state });
    if (res) precision = 'city';
  }
  if (res) {
    const entry = { lat: res.lat, lng: res.lng, precision };
    cache[key] = entry;
    saveCache();
    return entry;
  }
  if (cache[key]) return { ...cache[key], precision: cache[key].precision || 'zip' };
  return null;
}

function haversineMiles(a, b) {
  const R = 3958.8, toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// Road miles via the public OSRM router; falls back to straight-line x 1.2
async function roadMiles(from, to) {
  try {
    const url = `https://router.project-osrm.org/route/v1/driving/${from.lng},${from.lat};${to.lng},${to.lat}?overview=false`;
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
    const j = await r.json();
    if (j.code === 'Ok' && j.routes && j.routes[0]) return { miles: j.routes[0].distance / 1609.344, approx: false };
  } catch { /* fall through */ }
  return { miles: haversineMiles(from, to) * 1.2, approx: true };
}

// ---- Time zones by state (with longitude rules for split states) ----
const STATE_TZ = {
  AL: 'America/Chicago', AK: 'America/Anchorage', AZ: 'America/Phoenix', AR: 'America/Chicago', CA: 'America/Los_Angeles',
  CO: 'America/Denver', CT: 'America/New_York', DE: 'America/New_York', DC: 'America/New_York', FL: 'America/New_York',
  GA: 'America/New_York', HI: 'Pacific/Honolulu', ID: 'America/Boise', IL: 'America/Chicago', IN: 'America/Indiana/Indianapolis',
  IA: 'America/Chicago', KS: 'America/Chicago', KY: 'America/New_York', LA: 'America/Chicago', ME: 'America/New_York',
  MD: 'America/New_York', MA: 'America/New_York', MI: 'America/Detroit', MN: 'America/Chicago', MS: 'America/Chicago',
  MO: 'America/Chicago', MT: 'America/Denver', NE: 'America/Chicago', NV: 'America/Los_Angeles', NH: 'America/New_York',
  NJ: 'America/New_York', NM: 'America/Denver', NY: 'America/New_York', NC: 'America/New_York', ND: 'America/Chicago',
  OH: 'America/New_York', OK: 'America/Chicago', OR: 'America/Los_Angeles', PA: 'America/New_York', RI: 'America/New_York',
  SC: 'America/New_York', SD: 'America/Chicago', TN: 'America/Chicago', TX: 'America/Chicago', UT: 'America/Denver',
  VT: 'America/New_York', VA: 'America/New_York', WA: 'America/Los_Angeles', WV: 'America/New_York', WI: 'America/Chicago',
  WY: 'America/Denver',
};

function timeZoneFor(state, lat, lng) {
  const st = String(state || '').toUpperCase();
  const has = typeof lng === 'number' && typeof lat === 'number';
  if (has) {
    if (st === 'TX' && lng < -104.9) return 'America/Denver'; // El Paso area
    if (st === 'FL' && lng < -85.0 && lat > 29.6) return 'America/Chicago'; // panhandle
    if (st === 'TN' && lng > -85.3) return 'America/New_York'; // East TN
    if (st === 'KY' && lng < -85.9) return 'America/Chicago'; // West KY
    if (st === 'IN' && (lng < -87.0 && (lat > 41.0 || lat < 38.5))) return 'America/Chicago'; // NW/SW corners
    if (st === 'ID' && lat > 45.5) return 'America/Los_Angeles'; // North ID
    if (st === 'OR' && lng > -118.2 && lat < 44.5) return 'America/Boise'; // Malheur County
    if (st === 'MI' && lng < -87.6 && lat > 45.0) return 'America/Chicago'; // western U.P.
    if ((st === 'ND' || st === 'SD') && lng < -100.6) return 'America/Denver';
    if (st === 'NE' && lng < -101.5) return 'America/Denver';
    if (st === 'KS' && lng < -101.4) return 'America/Denver';
  }
  return STATE_TZ[st] || 'America/Chicago';
}

function tzAbbr(timeZone, date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'short' }).formatToParts(date);
  const p = parts.find((x) => x.type === 'timeZoneName');
  return p ? p.value : '';
}

module.exports = { geocode, roadMiles, haversineMiles, parseUsAddress, normalizeAddress, timeZoneFor, tzAbbr };
