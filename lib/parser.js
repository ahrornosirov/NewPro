// Parses pasted dispatch trip assignment messages into structured load + stops data.
// Example supported format:
//   🚛 NEW TRIP 44842 HAS BEEN ASSIGNED
//   🏁 STOP 1: LOG INDIANAPOLIS MP ANNEX
//   📍 ADDRESS:
//   [7451 Templehof Drive STE A, Indianapolis, IN 46241](https://www.google.com/maps/...)
//   PHONE #: 1111111111
//   APPT: 11/26/2026 21:00 EST
//   PU #: N/A
//   TYPE: Pickup Stop
//   ...
//   🧾 TRIP DETAILS
//   TRIP #: 44842
//   REF #: TR-0000016545-01
//   UNIT #: 12
//   ...

const crypto = require('crypto');
const { normalizeAddress } = require('./geo');

function cleanVal(v) {
  const s = String(v || '').trim();
  if (!s || /^n\/a$/i.test(s) || s === '-' || s === '—') return '';
  return s;
}

function cleanAddress(raw) {
  return normalizeAddress(raw);
}

// Parse APPT string like:
//   "11/26/2026 21:00 EST"
//   "11/26/2026 9:00 PM EST"
//   "2026-11-26 21:00"
//   "11/26/26 00:30 CST"
// Returns wall-clock "YYYY-MM-DDTHH:mm" (or "" if not parseable)
function parseApptString(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';

  // MM/DD/YYYY HH:mm (optional AM/PM, optional TZ)
  let m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})\s+(\d{1,2}):(\d{2})(?:\s*(AM|PM))?/i);
  if (m) {
    let year = Number(m[3]);
    if (year < 100) year += 2000;
    const month = String(Number(m[1])).padStart(2, '0');
    const day = String(Number(m[2])).padStart(2, '0');
    let hour = Number(m[4]);
    const min = String(Number(m[5])).padStart(2, '0');
    const ap = (m[6] || '').toUpperCase();
    if (ap === 'PM' && hour < 12) hour += 12;
    if (ap === 'AM' && hour === 12) hour = 0;
    return `${year}-${month}-${day}T${String(hour).padStart(2, '0')}:${min}`;
  }

  // YYYY-MM-DD HH:mm (optional AM/PM)
  m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})[T\s]+(\d{1,2}):(\d{2})(?:\s*(AM|PM))?/i);
  if (m) {
    const year = m[1];
    const month = String(Number(m[2])).padStart(2, '0');
    const day = String(Number(m[3])).padStart(2, '0');
    let hour = Number(m[4]);
    const min = String(Number(m[5])).padStart(2, '0');
    const ap = (m[6] || '').toUpperCase();
    if (ap === 'PM' && hour < 12) hour += 12;
    if (ap === 'AM' && hour === 12) hour = 0;
    return `${year}-${month}-${day}T${String(hour).padStart(2, '0')}:${min}`;
  }

  // Date only MM/DD/YYYY
  m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) {
    let year = Number(m[3]);
    if (year < 100) year += 2000;
    const month = String(Number(m[1])).padStart(2, '0');
    const day = String(Number(m[2])).padStart(2, '0');
    return `${year}-${month}-${day}T00:00`;
  }

  return '';
}

function parseKvLine(line) {
  // Strip leading emoji/symbols and whitespace before key
  const cleaned = line.replace(/^[\p{Emoji_Presentation}\p{Extended_Pictographic}\uFE0F\u200D\s•\-*]+/gu, '').trim();
  const m = cleaned.match(/^([A-Z0-9 #/._-]{2,32}?)\s*:\s*(.*)$/i);
  if (!m) return null;
  return { key: m[1].trim().toUpperCase().replace(/\s+/g, ' '), value: m[2].trim() };
}

function detectStopType(typeRaw, hasPuKey, hasDelKey, idx, total) {
  const t = String(typeRaw || '').toLowerCase();
  if (/pick|ship|pu\b|origin|load/i.test(t) && !/deliv|receiv|consig|drop/i.test(t)) return 'pickup';
  if (/deliv|receiv|consig|drop|dest/i.test(t)) return 'delivery';
  if (hasPuKey && !hasDelKey) return 'pickup';
  if (hasDelKey && !hasPuKey) return 'delivery';
  if (total > 1 && idx === 0) return 'pickup';
  return 'delivery';
}

function parseTripMessage(rawText) {
  const text = String(rawText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = text.split('\n').map((l) => l.trim());

  const details = {
    tripNumber: '',
    refNumber: '',
    unitNumber: '',
    otherNumber: '',
    broker: '',
    deadhead: '',
    loadedDistance: '',
    totalDistance: '',
    shipmentType: '',
    direction: '',
    loadType: '',
    plate: '',
  };

  // Fallback trip number from header like "NEW TRIP 44842 HAS BEEN ASSIGNED"
  const headerTrip = text.match(/\bNEW\s+TRIP\s+#?\s*([A-Z0-9_-]+)/i);
  if (headerTrip) details.tripNumber = headerTrip[1].trim();

  const rawStops = [];
  let mode = 'header'; // 'header' | 'stop' | 'details'
  let curStop = null;
  let expectingAddress = false;

  const pushStop = () => {
    if (curStop) {
      rawStops.push(curStop);
      curStop = null;
    }
    expectingAddress = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    if (/^[=\-_~*]{4,}$/.test(line)) {
      expectingAddress = false;
      continue;
    }

    // Check for STOP N: header
    const stopMatch = line.match(/STOP\s*(\d+)\s*[:\-–]\s*(.*)$/i);
    if (stopMatch) {
      pushStop();
      mode = 'stop';
      curStop = {
        index: Number(stopMatch[1]),
        name: stopMatch[2].trim(),
        address: '',
        phone: '',
        appt: '',
        apptRaw: '',
        refNum: '',
        typeRaw: '',
        loadType: '',
        hasPuKey: false,
        hasDelKey: false,
      };
      continue;
    }

    // Check for TRIP DETAILS header
    if (/TRIP\s+DETAILS/i.test(line)) {
      pushStop();
      mode = 'details';
      continue;
    }

    // If previous line was "ADDRESS:" with nothing after it, this line is the address!
    if (mode === 'stop' && curStop && expectingAddress) {
      const kvCheck = parseKvLine(line);
      // Avoid mistaking "PHONE #: ..." for address, EXCEPT URLs / markdown links contain "https:"!
      const isMdOrUrl = /https?:\/\//i.test(line);
      const isKnownField = kvCheck && !isMdOrUrl && /^(PHONE|APPT|PU|DEL|TYPE|STOP LOAD TYPE|REF|NOTES?|HOURS?)\b/i.test(kvCheck.key);
      if (!isKnownField) {
        const addr = cleanAddress(line);
        curStop.address = curStop.address ? `${curStop.address}, ${addr}` : addr;
        expectingAddress = false;
        continue;
      }
      expectingAddress = false;
    }

    const kv = parseKvLine(line);
    if (!kv) continue;

    if (mode === 'stop' && curStop) {
      const { key, value } = kv;
      if (key === 'ADDRESS' || key === 'ADDR' || key === 'LOCATION') {
        if (value) {
          curStop.address = cleanAddress(value);
          expectingAddress = false;
        } else {
          expectingAddress = true;
        }
      } else if (key.startsWith('PHONE') || key === 'TEL') {
        curStop.phone = cleanVal(value);
      } else if (key === 'APPT' || key === 'APPOINTMENT' || key === 'APPT TIME') {
        curStop.apptRaw = value;
        curStop.appt = parseApptString(value);
      } else if (key === 'PU #' || key === 'PU#' || key === 'PICKUP #' || key === 'PU') {
        curStop.hasPuKey = true;
        if (cleanVal(value)) curStop.refNum = cleanVal(value);
      } else if (key === 'DEL #' || key === 'DEL#' || key === 'DELIVERY #' || key === 'DEL') {
        curStop.hasDelKey = true;
        if (cleanVal(value)) curStop.refNum = cleanVal(value);
      } else if (key === 'TYPE' || key === 'STOP TYPE') {
        curStop.typeRaw = value;
      } else if (key === 'STOP LOAD TYPE' || key === 'LOAD TYPE') {
        curStop.loadType = cleanVal(value);
      } else if (key === 'TRIP #' || key === 'REF #' || key === 'UNIT #' || key === 'BROKER') {
        // In case message omitted "TRIP DETAILS" heading and jumped straight into details
        pushStop();
        mode = 'details';
        i--; // reprocess this line in details mode
      }
      continue;
    }

    // Details (or header key-value lines)
    const { key, value } = kv;
    if (key === 'TRIP #' || key === 'TRIP#' || key === 'TRIP') details.tripNumber = cleanVal(value);
    else if (key === 'REF #' || key === 'REF#' || key === 'REF' || key === 'REFERENCE #') details.refNumber = cleanVal(value);
    else if (key === 'UNIT #' || key === 'UNIT#' || key === 'UNIT' || key === 'TRUCK #' || key === 'TRUCK') details.unitNumber = cleanVal(value);
    else if (key === 'OTHER #' || key === 'OTHER#' || key === 'OTHER') details.otherNumber = cleanVal(value);
    else if (key === 'BROKER' || key === 'CUSTOMER') details.broker = cleanVal(value);
    else if (key === 'DEADHEAD') details.deadhead = cleanVal(value);
    else if (key === 'LOADED DISTANCE') details.loadedDistance = cleanVal(value);
    else if (key === 'TOTAL DISTANCE') details.totalDistance = cleanVal(value);
    else if (key === 'SHIPMENT TYPE') details.shipmentType = cleanVal(value);
    else if (key === 'DIRECTION') details.direction = cleanVal(value);
    else if (key === 'LOAD TYPE') details.loadType = cleanVal(value);
    else if (key === 'PLATE #' || key === 'PLATE#' || key === 'PLATE') details.plate = cleanVal(value);
  }
  pushStop();

  const stops = rawStops.map((s, idx) => ({
    id: crypto.randomUUID(),
    index: s.index || idx + 1,
    type: detectStopType(s.typeRaw, s.hasPuKey, s.hasDelKey, idx, rawStops.length),
    name: s.name,
    address: s.address,
    phone: s.phone,
    appt: s.appt,
    apptRaw: s.apptRaw,
    refNum: s.refNum,
    loadType: s.loadType,
  }));

  // Per user preference: REF # is used as Load # (fallback to TRIP # or OTHER # if REF # is missing)
  const loadNumber = details.refNumber || details.tripNumber || details.otherNumber || '';

  // Primary delivery stop (last delivery stop, or last stop overall)
  const deliveries = stops.filter((s) => s.type === 'delivery');
  const primaryDelivery = deliveries[deliveries.length - 1] || stops[stops.length - 1] || null;

  return {
    loadNumber,
    unitNumber: details.unitNumber,
    destination: primaryDelivery ? primaryDelivery.address : '',
    appt: primaryDelivery ? primaryDelivery.appt : '',
    stops,
    tripMeta: details,
  };
}

module.exports = { parseTripMessage, cleanAddress, parseApptString };
