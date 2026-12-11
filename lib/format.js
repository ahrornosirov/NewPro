// Builds the exact update text:
// Load# 38863726
// Current location: Theba, AZ
// Miles: 280
// Status: rolling
// Destination: San Diego, CA 92154
// ETA: 11/17 05:30 PST
// APPT: 11/17/2026 06:00 PST
const { tzAbbr } = require('./geo');

const AVG_MPH = 50;

// "3920 Beckland Drive, Farmington, NM, 87402" -> "Farmington, NM"
function cityState(formatted) {
  const parts = String(formatted || '').split(',').map((s) => s.trim()).filter(Boolean);
  for (let i = parts.length - 1; i > 0; i--) {
    const m = parts[i].match(/^([A-Z]{2})(?:\s+\d{5}(?:-\d{4})?)?$/);
    if (m) {
      const city = parts[i - 1].replace(/^[\d.]+\s*mi\s+[NSEW]{1,3}\s+of\s+/i, '');
      return `${city}, ${m[1]}`;
    }
  }
  return String(formatted || '').trim();
}

// "8607 East Pecos Road STE 138, Mesa, AZ 85212" -> "Mesa, AZ 85212"
function destLabel(address) {
  const s = String(address || '').trim();
  const m = s.match(/(?:^|,)\s*([^,]+?)\s*,?\s+([A-Z]{2})\.?\s*(\d{5})?(?:-\d{4})?\s*$/i);
  if (!m) return s;
  let city = m[1].trim();
  // no commas at all: "San Diego CA 92154" -> whole prefix is the city only if it has no street number
  if (!s.includes(',') && /^\d/.test(city)) return s;
  return `${city}, ${m[2].toUpperCase()}${m[3] ? ' ' + m[3] : ''}`;
}

function pad(n) { return String(n).padStart(2, '0'); }

function partsIn(timeZone, date) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const o = {};
  for (const p of f.formatToParts(date)) o[p.type] = p.value;
  return o;
}

// ETA = now + miles / 50 mph, rounded to nearest 5 minutes, shown in destination time zone
function etaFor(miles, timeZone, now = new Date()) {
  const ms = now.getTime() + (miles / AVG_MPH) * 3600 * 1000;
  const five = 5 * 60 * 1000;
  const d = new Date(Math.round(ms / five) * five);
  const p = partsIn(timeZone, d);
  return { date: d, text: `${p.month}/${p.day} ${p.hour}:${p.minute} ${tzAbbr(timeZone, d)}` };
}

// appt is stored as wall-clock "YYYY-MM-DDTHH:mm" in the destination time zone
function apptText(appt, timeZone) {
  const m = String(appt || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return '';
  const approx = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] + 6, +m[5]));
  return `${m[2]}/${m[3]}/${m[1]} ${m[4]}:${m[5]} ${tzAbbr(timeZone, approx)}`;
}

// Convert wall-clock appt in a time zone to a real Date (for late/on-time check)
function apptDate(appt, timeZone) {
  const m = String(appt || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return null;
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  const p = partsIn(timeZone, new Date(guess));
  const asIf = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
  return new Date(guess - (asIf - guess));
}

function fmtTimeInTz(ms, timeZone, includeYear = true) {
  if (!ms) return '';
  const d = new Date(ms);
  const tz = timeZone || 'America/Chicago';
  const p = partsIn(tz, d);
  const abbr = tzAbbr(tz, d);
  return includeYear
    ? `${p.month}/${p.day}/${p.year} ${p.hour}:${p.minute} ${abbr}`
    : `${p.month}/${p.day} ${p.hour}:${p.minute} ${abbr}`;
}

function fmtDurationMs(ms) {
  if (ms == null || ms < 0) return '—';
  const totalMin = Math.round(ms / 60000);
  if (totalMin < 1) return '< 1m';
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h ? `${h}h ${pad(m)}m` : `${m}m`;
}

function buildUpdate({ loadNumber, location, miles, status, destination, eta, appt }) {
  const lines = [];
  lines.push(`Load# ${loadNumber || ''}`.trim());
  lines.push(`Current location: ${location || ''}`);
  lines.push(`Miles: ${miles == null ? '' : miles}`);
  lines.push(`Status: ${status || ''}`);
  lines.push(`Destination: ${destination || ''}`);
  lines.push(`ETA: ${eta || ''}`);
  lines.push(`APPT: ${appt || ''}`);
  return lines.join('\n');
}

function buildStopTimesReport(t, nowMs = Date.now()) {
  const stops = Array.isArray(t.stops) ? t.stops : [];
  if (!stops.length) return '';
  const headParts = [];
  if (t.loadNumber) headParts.push(`Load# ${t.loadNumber}`);
  if (t.tripMeta && t.tripMeta.tripNumber) headParts.push(`Trip# ${t.tripMeta.tripNumber}`);
  if (t.truckNumber) headParts.push(`Truck# ${t.truckNumber}`);
  const blocks = [headParts.join(' | ')];
  if (t.tripMeta && t.tripMeta.broker) blocks.push(`Broker: ${t.tripMeta.broker}`);

  stops.forEach((s, idx) => {
    const tz = s.timeZone || 'America/Chicago';
    const typeLabel = s.type === 'pickup' ? 'Pickup' : 'Delivery';
    const title = `STOP ${idx + 1} (${typeLabel})${s.name ? ' - ' + s.name : ''}`;
    const lines = [title];
    if (s.address) lines.push(`Address: ${s.address}`);
    if (s.appt) lines.push(`APPT: ${apptText(s.appt, tz)}`);
    lines.push(`Arrived: ${s.arrivedAt ? fmtTimeInTz(s.arrivedAt, tz, true) : 'Not arrived yet'}`);
    if (s.arrivedAt) {
      lines.push(`Departed: ${s.departedAt ? fmtTimeInTz(s.departedAt, tz, true) : (s.currentlyAt ? 'Still on site' : '—')}`);
      const endMs = s.departedAt || (s.currentlyAt ? nowMs : null);
      if (endMs && endMs >= s.arrivedAt) {
        lines.push(`Total Time: ${fmtDurationMs(endMs - s.arrivedAt)}`);
      }
    }
    blocks.push('\n' + lines.join('\n'));
  });
  return blocks.join('\n');
}

module.exports = {
  cityState, destLabel, etaFor, apptText, apptDate, fmtTimeInTz, fmtDurationMs,
  buildUpdate, buildStopTimesReport, AVG_MPH,
};
