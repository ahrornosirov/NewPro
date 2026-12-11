// ETA Tracker dashboard v3 (Prototype)
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

const S = {
  trucks: [], history: [], info: {}, view: 'board', filter: 'all', detentionFilter: 'all',
  drawerId: null, editTruckId: null, connected: true,
  editingStopId: null,
  pasteParsed: null, pasteLockedTruckId: null,
  soundOn: localStorage.getItem('etaAlertSound') !== 'off',
  seenAlertIds: new Set(),
  firstLoaded: false,
};

function playAlertChime() {
  if (!S.soundOn) return;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const ctx = new AC();
    const beep = (freq, start, dur) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.001, start);
      gain.gain.exponentialRampToValueAtTime(0.14, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, start + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + dur + 0.02);
    };
    const now = ctx.currentTime;
    beep(880, now, 0.16);
    beep(660, now + 0.19, 0.22);
    setTimeout(() => ctx.close().catch(() => {}), 800);
  } catch {}
}

function updateSoundUi() {
  const lbl = $('#soundLabel');
  const btn = $('#soundToggle');
  if (lbl) lbl.textContent = S.soundOn ? 'Alerts On' : 'Alerts Muted';
  if (btn) btn.style.opacity = S.soundOn ? '1' : '0.65';
}

const hasAlerts = (t) => Array.isArray(t.alerts) && t.alerts.length > 0;

// ---------- helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const hasLoad = (t) => !!(t.loadNumber || t.destination || t.appt || (Array.isArray(t.stops) && t.stops.length > 0));
const C = (t) => t.computed || {};
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const today = () => ymd(new Date());
const plusDays = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return ymd(d); };
const daysUntil = (s) => (s ? Math.round((new Date(s + 'T00:00:00') - new Date(today() + 'T00:00:00')) / 86400000) : null);
const byTruck = (a, b) => String(a.truckNumber).localeCompare(String(b.truckNumber), undefined, { numeric: true });
const isAtStop = (t) => C(t).status === 'at shipper' || C(t).status === 'at receiver' || !!(C(t).activeStop);

function ago(ms) {
  if (!ms) return '—';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m ago`;
  return `${Math.floor(h / 24)}d ago`;
}
function fmtDur(min) {
  const a = Math.abs(min), h = Math.floor(a / 60), m = a % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}
function fmtDwell(ms) {
  if (ms == null || ms < 0) return '—';
  const m = Math.round(ms / 60000);
  if (m < 1) return '< 1m';
  return fmtDur(m);
}
function fmtDate(ms) {
  if (!ms) return '—';
  return new Date(ms).toLocaleString('en-US', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
}
function toLocalInputInTz(ms, tz) {
  if (!ms) return '';
  try {
    const f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz || 'America/Chicago',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    const o = {};
    for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value;
    return `${o.year}-${o.month}-${o.day}T${o.hour}:${o.minute}`;
  } catch {
    return '';
  }
}
function tzShortName(tz) {
  if (!tz) return '';
  try {
    const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }).formatToParts(new Date());
    return (p.find((x) => x.type === 'timeZoneName') || {}).value || '';
  } catch { return ''; }
}
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.h);
  toast.h = setTimeout(() => t.classList.remove('show'), 2100);
}
async function api(method, url, body) {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  if (r.status === 401) { location.href = '/login'; throw new Error('Signed out'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Request failed');
  return j;
}
async function clip(text) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
  }
}
async function copyTruck(t) {
  if (!t.update) return toast('No update yet for this truck');
  await clip(t.update);
  t.lastCopiedAt = Date.now();
  api('POST', `/api/trucks/${t.id}/copied`).catch(() => {});
  toast(`Copied update for #${t.truckNumber}`);
  render();
}
async function copyStopTimes(report, label) {
  if (!report) return toast('No stop times to copy');
  await clip(report);
  toast(`Copied stop times${label ? ' for ' + label : ''}`);
}

// client-side time zone hint for APPT input (server does the exact calc)
const STATE_TZ = {
  AL: 'Chicago', AK: 'Anchorage', AZ: 'Phoenix', AR: 'Chicago', CA: 'Los_Angeles', CO: 'Denver', CT: 'New_York', DE: 'New_York',
  DC: 'New_York', FL: 'New_York', GA: 'New_York', HI: 'Honolulu', ID: 'Boise', IL: 'Chicago', IN: 'Indiana/Indianapolis', IA: 'Chicago',
  KS: 'Chicago', KY: 'New_York', LA: 'Chicago', ME: 'New_York', MD: 'New_York', MA: 'New_York', MI: 'Detroit', MN: 'Chicago',
  MS: 'Chicago', MO: 'Chicago', MT: 'Denver', NE: 'Chicago', NV: 'Los_Angeles', NH: 'New_York', NJ: 'New_York', NM: 'Denver',
  NY: 'New_York', NC: 'New_York', ND: 'Chicago', OH: 'New_York', OK: 'Chicago', OR: 'Los_Angeles', PA: 'New_York', RI: 'New_York',
  SC: 'New_York', SD: 'Chicago', TN: 'Chicago', TX: 'Chicago', UT: 'Denver', VT: 'New_York', VA: 'New_York', WA: 'Los_Angeles',
  WV: 'New_York', WI: 'Chicago', WY: 'Denver',
};
function tzHintFor(address) {
  const m = String(address || '').match(/\b([A-Z]{2})\b\.?\s*(\d{5})?(?:-\d{4})?\s*$/i);
  const z = m && STATE_TZ[m[1].toUpperCase()];
  if (!z) return '';
  const zone = z.startsWith('Pacific') ? z : z === 'Honolulu' ? 'Pacific/Honolulu' : 'America/' + z;
  return tzShortName(zone);
}

function linkState(t) {
  if (!t.link) return { cls: 'none', label: 'No link', alert: true };
  const d = daysUntil(t.linkExpires);
  if (d !== null && d < 0) return { cls: 'late', label: 'Expired', alert: true };
  if (t.linkBroken) return { cls: 'late', label: 'Not working', alert: true };
  if (d !== null && d <= 14) return { cls: 'tight', label: `Expires in ${d}d`, alert: true };
  return { cls: 'ok', label: 'Active', alert: false };
}
function statusPill(s) {
  if (!s) return '<span class="pill none">No GPS</span>';
  const cls = s === 'rolling' ? 'rolling'
    : s === 'stopped' ? 'stopped'
    : s === 'at shipper' ? 'shipper'
    : s === 'at receiver' ? 'receiver'
    : s === 'delivered' ? 'delivered'
    : 'other';
  return `<span class="pill ${cls}">${esc(s)}</span>`;
}
function bufferBadge(c) {
  if (c.deltaMin == null) return '<span class="dim">—</span>';
  if (c.deltaMin < 0) return `<span class="badge late">${fmtDur(c.deltaMin)} late</span>`;
  if (c.deltaMin < 60) return `<span class="badge tight">+${fmtDur(c.deltaMin)}</span>`;
  return `<span class="badge ok">+${fmtDur(c.deltaMin)}</span>`;
}
function gpsSub(t) {
  if (!t.live) return t.error ? `<div class="cell-sub bad">${esc(t.error)}</div>` : '<div class="cell-sub">waiting for GPS…</div>';
  const min = (Date.now() - t.live.gpsTime) / 60000;
  return `<div class="cell-sub ${min > 60 ? 'warn' : ''}">GPS ${ago(t.live.gpsTime)}${t.refreshing ? ' · updating…' : ''}</div>`;
}
function liveDwellMs(stop) {
  if (!stop || !stop.arrivedAt) return null;
  const end = stop.departedAt || Date.now();
  return Math.max(0, end - stop.arrivedAt);
}

// ---------- filters ----------
const FILTERS = [
  ['all', 'All trucks', () => true],
  ['alerts', 'Alerts', (t) => hasAlerts(t)],
  ['active', 'Active loads', (t) => hasLoad(t)],
  ['atstop', 'At stop', (t) => isAtStop(t)],
  ['rolling', 'Rolling', (t) => C(t).status === 'rolling'],
  ['stopped', 'Stopped', (t) => C(t).status === 'stopped'],
  ['late', 'Late risk', (t) => C(t).late === true],
  ['unassigned', 'Unassigned', (t) => !hasLoad(t)],
];
const filterFn = (key) => (FILTERS.find((f) => f[0] === key) || FILTERS[0])[2];
function matchesSearch(t) {
  const q = $('#search').value.trim().toLowerCase();
  if (!q) return true;
  const meta = t.tripMeta || {};
  const stopText = (t.stops || []).map((s) => `${s.name || ''} ${s.address || ''}`).join(' ');
  return [t.truckNumber, t.driverName, t.loadNumber, meta.tripNumber, meta.broker, meta.otherNumber, t.destination, C(t).location, stopText]
    .join(' ').toLowerCase().includes(q);
}

// ---------- render: alerts & board ----------
function collectActiveAlerts() {
  const out = [];
  for (const t of S.trucks) {
    for (const a of (t.alerts || [])) {
      out.push({ truck: t, alert: a });
    }
  }
  // High severity (>2h at stop) first, then longest duration
  return out.sort((x, y) => (y.alert.severity === 'high') - (x.alert.severity === 'high') || (y.alert.minutes - x.alert.minutes));
}

function checkNewAlerts() {
  const all = collectActiveAlerts();
  document.title = all.length ? `(${all.length}) ⚠ ETA Tracker · Prototype` : 'ETA Tracker · Prototype';
  const currentIds = new Set(all.map((x) => `${x.truck.id}:${x.alert.id}`));
  if (S.firstLoaded) {
    const hasNew = [...currentIds].some((id) => !S.seenAlertIds.has(id));
    if (hasNew) playAlertChime();
  }
  S.seenAlertIds = currentIds;
  S.firstLoaded = true;
}

function renderAlertBanner() {
  const el = $('#alertBanner');
  if (!el) return;
  const all = collectActiveAlerts();
  if (!all.length) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }
  const hasHigh = all.some((x) => x.alert.severity === 'high');
  el.classList.remove('hidden');
  el.classList.toggle('has-high', hasHigh);
  el.innerHTML = `
    <div class="alert-banner-head">
      <span>⚠ ${all.length} Active Dispatch Alert${all.length === 1 ? '' : 's'} (2h+ at stop or 15m+ stopped in transit)</span>
      <span style="font-size:11.5px;font-weight:500;color:var(--text-2)">Click an alert to open truck · ✕ to snooze 1h</span>
    </div>
    <div class="alert-banner-items">
      ${all.map(({ truck, alert }) => `
        <div class="alert-pill ${alert.severity}" data-alert-truck="${truck.id}">
          <b class="mono">#${esc(truck.truckNumber)}</b>
          <span>${esc(alert.text)}</span>
          ${truck.loadNumber ? `<span class="dim mono" style="font-size:11px">${esc(truck.loadNumber)}</span>` : ''}
          <button type="button" class="ack" data-ack-truck="${truck.id}" data-ack-id="${esc(alert.id)}" title="Snooze this alert for 1 hour">✕</button>
        </div>
      `).join('')}
    </div>`;
}

function renderKpis() {
  const T = S.trucks;
  const alertCount = T.filter(hasAlerts).length;
  const k = [
    ['alerts', 'Alerts', alertCount, alertCount ? '#be123c' : '#708078'],
    ['active', 'Active loads', T.filter(hasLoad).length, '#0f766e'],
    ['atstop', 'At stop', T.filter(isAtStop).length, '#6d28d9'],
    ['rolling', 'Rolling', T.filter(filterFn('rolling')).length, '#15803d'],
    ['stopped', 'Stopped', T.filter(filterFn('stopped')).length, '#b45309'],
    ['late', 'Late risk', T.filter(filterFn('late')).length, '#be123c'],
  ];
  $('#kpis').innerHTML = k.map(([key, label, n, color]) => `
    <div class="kpi ${S.filter === key ? 'active' : ''}" data-kpi="${key}" style="--accent:${color}">
      <div class="kpi-label">${label}</div>
      <div class="kpi-value" style="color:${n && key !== 'unassigned' ? color : 'var(--text)'}">${n}</div>
    </div>`).join('');
}

function renderTabs() {
  $('#tabs').innerHTML = FILTERS.map(([key, label, fn]) =>
    `<button class="tab ${S.filter === key ? 'active' : ''}" data-filter="${key}">${label}<span class="n">${S.trucks.filter(fn).length}</span></button>`
  ).join('');
}

function boardRow(t) {
  const c = C(t);
  const active = hasLoad(t);
  const copyStale = active && t.lastCopiedAt && Date.now() - t.lastCopiedAt > 60 * 60000;
  const copyMeta = !active ? '' : t.lastCopiedAt
    ? `<div class="copy-meta ${copyStale ? 'stale' : ''}">sent ${ago(t.lastCopiedAt)}</div>`
    : '<div class="copy-meta stale">not sent yet</div>';
  const stopCount = (t.stops || []).length;
  const loadSubParts = [];
  if (t.tripMeta && t.tripMeta.tripNumber) loadSubParts.push(`Trip #${t.tripMeta.tripNumber}`);
  if (stopCount > 1) loadSubParts.push(`${stopCount} stops`);

  const alerts = t.alerts || [];
  const topAlert = alerts[0] || null;
  const alertHtml = topAlert
    ? `<div><span class="alert-chip ${topAlert.severity}">⚠ ${esc(topAlert.text)}</span></div>`
    : c.activeStop && c.activeStop.arrivedAt
      ? `<div class="cell-sub" style="color:var(--violet);font-weight:600">on site ${fmtDwell(Date.now() - c.activeStop.arrivedAt)}</div>`
      : (active && t.stoppedSince && c.status === 'stopped')
        ? `<div class="cell-sub warn">stopped ${fmtDwell(Date.now() - t.stoppedSince)}</div>`
        : '';

  const legTag = c.targetStop && (stopCount > 1 || c.targetStop.type === 'pickup')
    ? `<span class="leg-tag ${c.targetStop.type === 'pickup' ? 'pickup' : 'delivery'}">→ ${c.targetStop.type === 'pickup' ? 'PU' : 'DEL'}</span>`
    : '';

  const rowAlertCls = topAlert ? (topAlert.severity === 'high' ? 'row-alert-high' : 'row-alert') : '';

  return `
  <tr class="clickable ${rowAlertCls || (c.late ? 'row-late' : '')} ${active ? '' : 'row-unassigned'} ${S.drawerId === t.id ? 'selected' : ''}" data-id="${t.id}">
    <td><div class="truck-cell">#${esc(t.truckNumber)}</div>${t.driverName ? `<div class="cell-sub">${esc(t.driverName)}</div>` : ''}</td>
    <td>${t.loadNumber ? `<span class="mono-cell">${esc(t.loadNumber)}</span>${loadSubParts.length ? `<div class="cell-sub">${esc(loadSubParts.join(' · '))}</div>` : ''}` : `<button class="btn sm ghost" data-act="assign">+ Assign load</button>`}</td>
    <td class="wrap"><div>${esc(c.location || '—')}</div>${gpsSub(t)}</td>
    <td class="num mono-cell">${c.miles != null ? c.miles.toLocaleString() : '<span class="dim">—</span>'}${c.milesApprox ? '<div class="cell-sub warn">approx</div>' : ''}</td>
    <td>${statusPill(c.status)}${alertHtml}</td>
    <td class="wrap"><div class="trunc" title="${esc(t.destination)}">${legTag}${esc(c.destination || '—')}</div>${c.geocodeFailed ? '<div class="cell-sub bad">address not found</div>' : ''}</td>
    <td class="mono-cell">${esc(c.eta || '—')}</td>
    <td class="mono-cell">${esc(c.appt || '—')}</td>
    <td>${bufferBadge(c)}</td>
    <td class="right">${active ? `<div class="copy-wrap"><button class="btn sm ${t.lastCopiedAt && !copyStale ? 'copied' : ''}" data-act="copy">
      <svg viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>Copy</button>${copyMeta}</div>` : ''}</td>
  </tr>`;
}

function renderBoard() {
  renderAlertBanner();
  renderKpis();
  renderTabs();
  const fn = filterFn(S.filter === 'links' ? 'all' : S.filter);
  const list = S.trucks.filter(fn).filter(matchesSearch).sort((a, b) => (hasAlerts(b) - hasAlerts(a)) || (hasLoad(b) - hasLoad(a)) || byTruck(a, b));
  $('#boardBody').innerHTML = list.map(boardRow).join('');
  const empty = $('#boardEmpty');
  empty.classList.toggle('hidden', list.length > 0);
  $('#boardTable').classList.toggle('hidden', list.length === 0);
  empty.innerHTML = S.trucks.length === 0
    ? '<div class="empty-title">No trucks yet</div><div>Go to <b>My Trucks</b> and add your trucks with their Samsara share links.</div>'
    : '<div class="empty-title">Nothing here</div><div>No trucks match this filter.</div>';
}

// ---------- render: detention & stop times ----------
function collectDetentionRows() {
  const rows = [];
  for (const t of S.trucks) {
    if (!hasLoad(t)) continue;
    const stops = t.stops || [];
    stops.forEach((s, idx) => {
      rows.push({
        source: 'active',
        truckId: t.id,
        truckNumber: t.truckNumber,
        loadNumber: t.loadNumber,
        tripMeta: t.tripMeta || {},
        stop: s,
        stopIdx: idx + 1,
        onSite: !!(s.arrivedAt && !s.departedAt),
        report: t.stopTimesReport || '',
      });
    });
  }
  for (const h of S.history) {
    const stops = h.stops || [];
    stops.forEach((s, idx) => {
      rows.push({
        source: 'completed',
        truckId: null,
        truckNumber: h.truckNumber,
        loadNumber: h.loadNumber,
        tripMeta: h.tripMeta || {},
        stop: s,
        stopIdx: idx + 1,
        onSite: false,
        report: h.stopTimesReport || '',
      });
    });
  }
  return rows;
}

function renderDetention() {
  const all = collectDetentionRows();
  const tabs = [
    ['all', 'All stops', () => true],
    ['onsite', 'On site now', (r) => r.onSite],
    ['active', 'Active loads', (r) => r.source === 'active'],
    ['completed', 'Completed loads', (r) => r.source === 'completed'],
  ];
  $('#detentionTabs').innerHTML = tabs.map(([key, label, fn]) =>
    `<button class="tab ${S.detentionFilter === key ? 'active' : ''}" data-dfilter="${key}">${label}<span class="n">${all.filter(fn).length}</span></button>`
  ).join('');

  const fn = (tabs.find((x) => x[0] === S.detentionFilter) || tabs[0])[2];
  const q = $('#search').value.trim().toLowerCase();
  const list = all.filter(fn).filter((r) => {
    if (!q) return true;
    const s = r.stop;
    return [r.truckNumber, r.loadNumber, r.tripMeta.tripNumber, r.tripMeta.broker, s.name, s.address].join(' ').toLowerCase().includes(q);
  });

  $('#detentionBody').innerHTML = list.map((r, i) => {
    const s = r.stop;
    const dwell = s.arrivedAt ? liveDwellMs(s) : null;
    const isPickup = s.type === 'pickup';
    const rowCls = r.truckId ? 'clickable' : '';
    return `<tr class="${rowCls}" ${r.truckId ? `data-open-truck="${r.truckId}"` : ''}>
      <td>
        <div class="truck-cell">#${esc(r.truckNumber)}</div>
        <div class="cell-sub">${r.source === 'active' ? 'Active' : 'Completed'}</div>
      </td>
      <td>
        <div class="mono-cell">${esc(r.loadNumber || '—')}</div>
        ${r.tripMeta.tripNumber || r.tripMeta.broker ? `<div class="cell-sub">${esc([r.tripMeta.tripNumber ? 'Trip #' + r.tripMeta.tripNumber : '', r.tripMeta.broker].filter(Boolean).join(' · '))}</div>` : ''}
      </td>
      <td><span class="stop-tag ${isPickup ? 'pickup' : 'delivery'}">Stop ${r.stopIdx} · ${isPickup ? 'Pickup' : 'Delivery'}</span></td>
      <td class="wrap">
        <div style="font-weight:500">${esc(s.name || s.address || '—')}</div>
        ${s.name && s.address ? `<div class="cell-sub">${esc(s.address)}</div>` : ''}
      </td>
      <td class="mono-cell">${esc(s.apptText || '—')}</td>
      <td class="mono-cell">${s.arrivedText ? esc(s.arrivedText) : '<span class="dim">—</span>'}</td>
      <td class="mono-cell">${s.departedText ? esc(s.departedText) : (r.onSite ? '<span class="badge purple">On site</span>' : '<span class="dim">—</span>')}</td>
      <td class="mono-cell">${dwell != null ? `<b>${fmtDwell(dwell)}</b>${dwell >= 120 * 60000 ? ' <span class="badge late">&gt; 2h</span>' : ''}` : '<span class="dim">—</span>'}</td>
      <td class="right">${r.report ? `<button class="btn sm ghost" data-copy-report="${i}">Copy</button>` : ''}</td>
    </tr>`;
  }).join('');

  // Stash reports for copy buttons
  $('#detentionBody')._reports = list.map((r) => ({ report: r.report, label: r.loadNumber || '#' + r.truckNumber }));
  $('#detentionEmpty').classList.toggle('hidden', list.length > 0);
  $('#detentionTable').classList.toggle('hidden', list.length === 0);
}

// ---------- render: fleet ----------
function renderFleet() {
  const list = S.trucks.filter(matchesSearch).sort(byTruck);
  $('#fleetBody').innerHTML = list.map((t) => {
    const ls = linkState(t);
    return `<tr data-id="${t.id}">
      <td><div class="truck-cell">#${esc(t.truckNumber)}</div>${t.notes ? `<div class="cell-sub">${esc(t.notes)}</div>` : ''}</td>
      <td>${esc(t.driverName || '—')}</td>
      <td>${esc(C(t).location || (t.live && t.live.formatted) || '—')}</td>
      <td>${t.live ? ago(t.live.gpsTime) : '—'}</td>
      <td><span class="badge ${ls.cls === 'none' ? 'late' : ls.cls}">${esc(ls.label)}</span>
        ${t.link ? `<a class="cell-sub" style="display:block" href="${esc(t.link)}" target="_blank" rel="noopener">open in Samsara ↗</a>` : ''}</td>
      <td class="mono-cell">${esc(t.linkExpires || '—')}</td>
      <td class="right">
        <button class="btn sm ghost" data-act="edit-truck">Edit</button>
        <button class="btn sm ghost danger" data-act="delete-truck">Delete</button>
      </td>
    </tr>`;
  }).join('');
  $('#fleetEmpty').classList.toggle('hidden', S.trucks.length > 0);
}

// ---------- render: history ----------
function renderHistory() {
  const q = $('#search').value.trim().toLowerCase();
  const list = S.history.filter((h) => !q || [h.truckNumber, h.loadNumber, h.destination, h.tripMeta && h.tripMeta.broker].join(' ').toLowerCase().includes(q));
  $('#historyBody').innerHTML = list.map((h, i) => {
    const stopSummary = (h.stops || []).map((s) => {
      const tag = s.type === 'pickup' ? 'PU' : 'DEL';
      const dur = s.dwellMs != null ? fmtDwell(s.dwellMs) : (s.arrivedAt ? 'in' : '—');
      return `${tag}: ${dur}`;
    }).join(' · ');
    return `<tr>
      <td class="mono-cell">${fmtDate(h.completedAt)}</td>
      <td class="truck-cell">#${esc(h.truckNumber)}</td>
      <td><div class="mono-cell">${esc(h.loadNumber || '—')}</div>${h.tripMeta && h.tripMeta.tripNumber ? `<div class="cell-sub">Trip #${esc(h.tripMeta.tripNumber)}</div>` : ''}</td>
      <td class="wrap">${esc(h.destination || '—')}</td>
      <td class="mono-cell">${esc(h.appt || '—')}</td>
      <td class="mono-cell">${esc(stopSummary || '—')}</td>
      <td class="right">${h.stopTimesReport ? `<button class="btn sm ghost" data-copy-hist="${i}">Copy times</button>` : ''}</td>
    </tr>`;
  }).join('');
  $('#historyBody')._reports = list.map((h) => ({ report: h.stopTimesReport, label: h.loadNumber || '#' + h.truckNumber }));
  $('#historyEmpty').classList.toggle('hidden', list.length > 0);
}

// ---------- drawer ----------
function highlightUpdate(text) {
  return esc(text).split('\n').map((line) => {
    const m = line.match(/^(Load#|[^:]+:)(.*)$/);
    return m ? `<span class="k">${m[1]}</span>${m[2]}` : line;
  }).join('\n');
}

function renderDrawerStops(t) {
  const stops = t.stops || [];
  if (!stops.length) {
    $('#dStops').innerHTML = '';
    return;
  }

  const targetId = C(t).targetStop && C(t).targetStop.id;
  const cards = stops.map((s, idx) => {
    const isPickup = s.type === 'pickup';
    const onSite = !!(s.arrivedAt && !s.departedAt);
    const isTarget = targetId === s.id;
    const dwell = liveDwellMs(s);
    const over2h = onSite && dwell != null && dwell >= 120 * 60000;
    const tzAbbr = tzShortName(s.timeZone);
    const geoTag = s.geocodeFailed
      ? '<span style="color:var(--red)">Address not found</span>'
      : s.geo && s.geo.precision === 'street'
        ? '<span style="color:var(--green)">Auto geofence active (0.5 mi)</span>'
        : s.geo
          ? '<span style="color:var(--amber)">ZIP/City only — add street for auto-detect</span>'
          : '<span>Geocoding…</span>';

    const distTag = s.distanceMi != null ? `${s.distanceMi < 10 ? s.distanceMi.toFixed(1) : Math.round(s.distanceMi)} mi away` : '';
    const isEditing = S.editingStopId === s.id;

    return `
      <div class="stop-card ${onSite ? (isPickup ? 'active-pickup' : 'active-stop') : ''}" data-stop-id="${s.id}">
        <div class="stop-top">
          <div class="stop-title">
            <span class="stop-tag ${isPickup ? 'pickup' : 'delivery'}">Stop ${idx + 1} · ${isPickup ? 'Pickup' : 'Delivery'}</span>
            <span>${esc(s.name || (isPickup ? 'Shipper' : 'Receiver'))}</span>
          </div>
          <div style="display:flex;gap:5px;align-items:center">
            ${isTarget && !onSite && !s.departedAt ? `<span class="badge ok">Heading here</span>` : ''}
            ${onSite ? `<span class="badge ${over2h ? 'late' : (isPickup ? 'info' : 'purple')}">${over2h ? '⚠ ' : ''}On site · ${fmtDwell(dwell)}</span>` : ''}
          </div>
        </div>
        ${s.address ? `<div class="stop-addr">${esc(s.address)}</div>` : ''}
        <div class="stop-meta">
          ${s.apptText ? `<span>APPT: <b>${esc(s.apptText)}</b></span>` : ''}
          ${distTag ? `<span>${esc(distTag)}</span>` : ''}
          ${geoTag}
        </div>
        <div class="stop-times">
          <div>
            <div class="l">Arrived (IN) ${s.arrivedAuto ? '· GPS' : ''}</div>
            <div class="v">${s.arrivedText ? esc(s.arrivedText) : '<span class="dim">—</span>'}</div>
          </div>
          <div>
            <div class="l">Departed (OUT) ${s.departedAuto ? '· GPS' : ''}</div>
            <div class="v">${s.departedText ? esc(s.departedText) : (onSite ? '<span style="color:var(--violet)">Still here</span>' : '<span class="dim">—</span>')}</div>
          </div>
          <div>
            <div class="l">Total Time</div>
            <div class="v">${dwell != null ? `<b>${fmtDwell(dwell)}</b>` : '<span class="dim">—</span>'}</div>
          </div>
        </div>
        <div class="stop-actions">
          ${!isTarget && !s.departedAt && stops.length > 1 ? `<button type="button" class="btn xs" data-stop-act="set-target">Track this stop</button>` : ''}
          ${!s.arrivedAt ? `<button type="button" class="btn xs" data-stop-act="arrive">Mark Arrived</button>` : ''}
          ${s.arrivedAt && !s.departedAt ? `<button type="button" class="btn xs primary" data-stop-act="depart">Mark Departed</button>` : ''}
          <button type="button" class="btn xs ghost" data-stop-act="toggle-edit">${isEditing ? 'Close edit' : 'Edit times'}</button>
          ${s.arrivedAt ? `<button type="button" class="btn xs ghost danger" data-stop-act="clear-arrive">Reset</button>` : ''}
        </div>
        ${isEditing ? `
          <div class="stop-edit-box">
            <div class="field-row">
              <label class="field"><span>Arrived (${esc(tzAbbr || 'local')})</span>
                <input type="datetime-local" data-edit-in value="${esc(toLocalInputInTz(s.arrivedAt, s.timeZone))}" />
              </label>
              <label class="field"><span>Departed (${esc(tzAbbr || 'local')})</span>
                <input type="datetime-local" data-edit-out value="${esc(toLocalInputInTz(s.departedAt, s.timeZone))}" />
              </label>
            </div>
            <div style="display:flex;gap:6px;justify-content:flex-end">
              <button type="button" class="btn xs ghost" data-stop-act="toggle-edit">Cancel</button>
              <button type="button" class="btn xs primary" data-stop-act="save-times">Save times</button>
            </div>
          </div>
        ` : ''}
      </div>`;
  }).join('');

  $('#dStops').innerHTML = `
    <div class="stops-box">
      <div class="update-head">
        <div class="section-title">Stops &amp; Detention Times (${stops.length})</div>
        <button type="button" class="btn sm" id="dCopyTimes">Copy stop times</button>
      </div>
      <div class="stops-list">${cards}</div>
    </div>`;

  $('#dCopyTimes').onclick = () => copyStopTimes(t.stopTimesReport, t.loadNumber || '#' + t.truckNumber);
}

function renderDrawerLive() {
  const t = S.trucks.find((x) => x.id === S.drawerId);
  if (!t) return closeDrawer();
  const c = C(t);
  $('#dTitle').textContent = `#${t.truckNumber}`;
  const alerts = [];
  for (const a of (t.alerts || [])) {
    alerts.push(`<div class="alert ${a.severity === 'high' ? 'err' : 'warn'}" style="display:flex;align-items:center;justify-content:space-between;gap:8px">
      <span><b>⚠ Alert:</b> ${esc(a.text)}</span>
      <button type="button" class="btn xs ghost" data-drawer-ack="${esc(a.id)}">Snooze 1h</button>
    </div>`);
  }
  if (t.error) alerts.push(`<div class="alert err">${esc(t.error)}</div>`);
  if (c.geocodeFailed) alerts.push('<div class="alert warn">Destination address not found on the map. Try “City, ST ZIP”.</div>');
  if (c.milesApprox) alerts.push('<div class="alert warn">Routing service unavailable. Miles are approximate.</div>');

  const meta = t.tripMeta || {};
  const tripInfoHtml = (meta.tripNumber || meta.broker || meta.otherNumber || meta.totalDistance)
    ? `<div style="padding:8px 14px;border-top:1px solid var(--line);background:var(--surface-2);font-size:12px;color:var(--text-2);display:flex;flex-wrap:wrap;gap:10px">
        ${meta.tripNumber ? `<span>Trip #: <b class="mono">${esc(meta.tripNumber)}</b></span>` : ''}
        ${meta.otherNumber ? `<span>Other #: <b class="mono">${esc(meta.otherNumber)}</b></span>` : ''}
        ${meta.broker ? `<span>Broker: <b>${esc(meta.broker)}</b></span>` : ''}
        ${meta.totalDistance ? `<span>Dist: <b>${esc(meta.totalDistance)}</b></span>` : ''}
       </div>`
    : '';

  $('#dLive').innerHTML = `
    ${alerts.join('')}
    <div class="update-box">
      <div class="update-head">
        <div class="section-title">Update ${t.lastCopiedAt ? `<span class="dim" style="text-transform:none;font-weight:500">· sent ${ago(t.lastCopiedAt)}</span>` : ''}</div>
        <div style="display:flex;gap:6px">
          <button class="btn sm ghost" id="dRefresh" title="Refresh now"><svg viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 3v6h-6"/></svg></button>
          <button class="btn sm primary" id="dCopy" ${t.update ? '' : 'disabled'}>Copy update</button>
        </div>
      </div>
      <pre class="update-text">${t.update ? highlightUpdate(t.update) : '<span class="k">Assign a load below or click Paste Trip above.</span>'}</pre>
      <div class="live-meta">
        <div><div class="l">Status</div><div class="v">${statusPill(c.status)}</div></div>
        <div><div class="l">Speed</div><div class="v">${t.live ? Math.round(t.live.speed) + ' mph' : '—'}</div></div>
        <div><div class="l">Buffer</div><div class="v">${bufferBadge(c)}</div></div>
        <div><div class="l">GPS</div><div class="v">${t.live ? ago(t.live.gpsTime) : '—'}</div></div>
        <div><div class="l">Checked</div><div class="v">${t.refreshing ? 'updating…' : ago(t.lastAttempt)}</div></div>
        <div><div class="l">Map</div><div class="v">${t.live ? `<a href="https://www.google.com/maps?q=${t.live.lat},${t.live.lng}" target="_blank" rel="noopener" style="color:var(--brand)">View ↗</a>` : '—'}</div></div>
      </div>
      ${tripInfoHtml}
    </div>`;

  // Only re-render stops card if user isn't currently typing inside an inline stop time edit box
  if (!S.editingStopId || !$(`#dStops [data-stop-id="${S.editingStopId}"] [data-edit-in]`)) {
    renderDrawerStops(t);
  }

  const ls = linkState(t);
  $('#dTruck').innerHTML = `
    <div><div class="l">Driver</div>${esc(t.driverName || '—')}</div>
    <div><div class="l">Samsara link</div><span class="badge ${ls.cls === 'none' ? 'late' : ls.cls}">${esc(ls.label)}</span></div>
    <div><div class="l">Link expires</div><span class="mono">${esc(t.linkExpires || '—')}</span></div>
    <div><div class="l">Load assigned</div>${t.loadAssignedAt ? fmtDate(t.loadAssignedAt) : '—'}</div>
    <div style="grid-column:span 2"><a href="#" id="dEditTruck">Edit truck / link in My Trucks →</a></div>`;
  $('#dCopy').onclick = () => copyTruck(t);
  $('#dRefresh').onclick = async () => { await api('POST', `/api/trucks/${t.id}/refresh`); toast('Refreshing…'); setTimeout(load, 600); setTimeout(load, 9000); };
  $('#dEditTruck').onclick = (e) => { e.preventDefault(); closeDrawer(); openTruckModal(t); };
}

// ---------- drawer manual stops editor ----------
function stopFormRowHtml(s, idx) {
  const [ad, at] = (s.appt || '').split('T');
  const tz = tzHintFor(s.address || '');
  return `
    <div class="stop-form-card" data-stop-row data-stop-id="${esc(s.id || '')}">
      <div class="stop-form-head">
        <div style="display:flex;align-items:center;gap:8px">
          <span style="font-size:11.5px;font-weight:700;color:var(--muted)">STOP ${idx + 1}</span>
          <select data-f="type">
            <option value="pickup" ${s.type === 'pickup' ? 'selected' : ''}>Pickup (Shipper)</option>
            <option value="delivery" ${s.type !== 'pickup' ? 'selected' : ''}>Delivery (Receiver)</option>
          </select>
        </div>
        <button type="button" class="btn xs ghost danger" data-remove-stop title="Remove stop">Remove</button>
      </div>
      <label class="field"><span>Facility name (optional)</span>
        <input data-f="name" value="${esc(s.name || '')}" placeholder="e.g. COLUMBUS P&DC" />
      </label>
      <label class="field"><span>Address</span>
        <input data-f="address" value="${esc(s.address || '')}" placeholder="2323 Citygate Drive, Columbus, OH 43218" />
      </label>
      <div class="field-row">
        <label class="field"><span>APPT date</span><input data-f="apptDate" type="date" value="${esc(ad || '')}" /></label>
        <label class="field"><span>APPT time <em class="tz-hint" data-tz>${esc(tz)}</em></span><input data-f="apptTime" type="time" value="${esc(at || '')}" /></label>
      </div>
    </div>`;
}

function renderStopsEditor(stops) {
  const list = stops && stops.length ? stops : [{ id: '', type: 'delivery', name: '', address: '', appt: '' }];
  $('#stopsEditor').innerHTML = list.map((s, i) => stopFormRowHtml(s, i)).join('');
}

function readStopsFromForm() {
  return $$('#stopsEditor [data-stop-row]').map((card) => {
    const type = $('[data-f="type"]', card).value;
    const name = $('[data-f="name"]', card).value.trim();
    const address = $('[data-f="address"]', card).value.trim();
    const ad = $('[data-f="apptDate"]', card).value;
    const at = $('[data-f="apptTime"]', card).value;
    if (at && !ad) throw new Error('Pick an APPT date for every stop that has a time.');
    return {
      id: card.dataset.stopId || undefined,
      type,
      name,
      address,
      appt: ad ? `${ad}T${at || '00:00'}` : '',
    };
  }).filter((s) => s.address || s.appt || s.name);
}

function fillLoadForm(t) {
  const f = $('#loadForm');
  f.loadNumber.value = t.loadNumber || '';
  f.statusOverride.value = t.statusOverride || '';
  const stops = (t.stops && t.stops.length)
    ? t.stops
    : (t.destination || t.appt ? [{ type: 'delivery', name: '', address: t.destination || '', appt: t.appt || '' }] : []);
  renderStopsEditor(stops);
  $('#loadError').textContent = '';
  $('#completeLoad').classList.toggle('hidden', !hasLoad(t));
}

function openDrawer(id, focusLoad) {
  const t = S.trucks.find((x) => x.id === id);
  if (!t) return;
  S.drawerId = id;
  S.editingStopId = null;
  fillLoadForm(t);
  renderDrawerLive();
  $('#drawer').classList.add('open');
  $('#scrim').classList.remove('hidden');
  render();
  if (focusLoad || !hasLoad(t)) setTimeout(() => $('#loadForm').loadNumber.focus(), 220);
}
function closeDrawer() {
  S.drawerId = null;
  S.editingStopId = null;
  $('#drawer').classList.remove('open');
  $('#scrim').classList.add('hidden');
  render();
}

// ---------- paste trip modal ----------
function populatePasteTruckSelect(selectedId) {
  const sel = $('#pasteTruckSelect');
  const sorted = [...S.trucks].sort(byTruck);
  sel.innerHTML = `<option value="">— Select truck —</option>` +
    sorted.map((t) => `<option value="${t.id}" ${t.id === selectedId ? 'selected' : ''}>#${esc(t.truckNumber)}${t.driverName ? ' · ' + esc(t.driverName) : ''}${hasLoad(t) ? ' (has load ' + esc(t.loadNumber) + ')' : ''}</option>`).join('');
}

function openPasteModal(lockedTruckId = null) {
  S.pasteLockedTruckId = lockedTruckId;
  S.pasteParsed = null;
  $('#pasteText').value = '';
  $('#pastePreview').classList.add('hidden');
  $('#pasteError').textContent = '';
  $('#pasteSubmit').disabled = true;
  populatePasteTruckSelect(lockedTruckId);
  $('#pasteModal').classList.remove('hidden');
  setTimeout(() => $('#pasteText').focus(), 60);
}
function closePasteModal() {
  $('#pasteModal').classList.add('hidden');
  S.pasteParsed = null;
  S.pasteLockedTruckId = null;
}

let parseTimer = null;
async function runParseTrip() {
  const text = $('#pasteText').value.trim();
  $('#pasteError').textContent = '';
  if (!text) {
    S.pasteParsed = null;
    $('#pastePreview').classList.add('hidden');
    $('#pasteSubmit').disabled = true;
    return;
  }
  try {
    const res = await api('POST', '/api/parse-trip', { text });
    const p = res.parsed;
    S.pasteParsed = p;
    if (!p.stops.length && !p.loadNumber) {
      $('#pastePreview').classList.add('hidden');
      $('#pasteSubmit').disabled = true;
      $('#pasteError').textContent = 'Could not detect stops or trip details. Make sure the full trip message is pasted.';
      return;
    }

    const chosenTruckId = S.pasteLockedTruckId || res.matchedTruckId || '';
    populatePasteTruckSelect(chosenTruckId);

    const hint = $('#pasteMatchHint');
    if (S.pasteLockedTruckId) {
      const locked = S.trucks.find((x) => x.id === S.pasteLockedTruckId);
      if (p.unitNumber && locked && String(locked.truckNumber).toLowerCase() !== String(p.unitNumber).toLowerCase()) {
        hint.textContent = `Message says UNIT #${p.unitNumber}`;
        hint.style.color = 'var(--amber)';
      } else {
        hint.textContent = locked ? `Truck #${locked.truckNumber}` : '';
        hint.style.color = 'var(--brand)';
      }
    } else if (res.matchedTruckId) {
      hint.textContent = `Auto-matched UNIT #${p.unitNumber}`;
      hint.style.color = 'var(--green)';
    } else if (p.unitNumber) {
      hint.textContent = `UNIT #${p.unitNumber} not in My Trucks — select truck`;
      hint.style.color = 'var(--amber)';
    } else {
      hint.textContent = '';
    }

    $('#pasteLoadNum').value = p.loadNumber || '';

    const m = p.tripMeta || {};
    const chips = [
      m.tripNumber && `Trip #: <b>${esc(m.tripNumber)}</b>`,
      m.refNumber && `Ref #: <b>${esc(m.refNumber)}</b>`,
      m.otherNumber && `Other #: <b>${esc(m.otherNumber)}</b>`,
      m.broker && `Broker: <b>${esc(m.broker)}</b>`,
      m.totalDistance && `Dist: <b>${esc(m.totalDistance)}</b>`,
      m.plate && `Plate: <b>${esc(m.plate)}</b>`,
    ].filter(Boolean);
    $('#pasteMeta').innerHTML = chips.map((c) => `<span class="meta-chip">${c}</span>`).join('');

    $('#pasteStopsList').innerHTML = p.stops.map((s, idx) => {
      const isPickup = s.type === 'pickup';
      return `
        <div class="paste-stop-item">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
            <div style="display:flex;align-items:center;gap:7px;font-weight:600;font-size:13px">
              <span class="stop-tag ${isPickup ? 'pickup' : 'delivery'}">Stop ${idx + 1} · ${isPickup ? 'Pickup' : 'Delivery'}</span>
              <span>${esc(s.name || (isPickup ? 'Pickup' : 'Delivery'))}</span>
            </div>
            <span class="mono-cell" style="font-size:12px">${esc(s.apptRaw || s.appt || 'No APPT')}</span>
          </div>
          <div class="stop-addr">${esc(s.address || 'No address detected')}</div>
        </div>`;
    }).join('');

    $('#pastePreview').classList.remove('hidden');
    $('#pasteSubmit').disabled = !$('#pasteTruckSelect').value;
  } catch (err) {
    $('#pasteError').textContent = err.message;
  }
}

// ---------- truck modal ----------
function openTruckModal(t) {
  S.editTruckId = t ? t.id : null;
  const f = $('#truckForm');
  f.reset();
  $('#truckModalTitle').textContent = t ? `Edit truck #${t.truckNumber}` : 'Add truck';
  f.truckNumber.value = t ? t.truckNumber : '';
  f.driverName.value = t ? t.driverName || '' : '';
  f.link.value = t ? t.link || '' : '';
  f.linkExpires.value = t ? t.linkExpires || '' : plusDays(365);
  f.notes.value = t ? t.notes || '' : '';
  $('#truckError').textContent = '';
  $('#truckModal').classList.remove('hidden');
  setTimeout(() => f.truckNumber.focus(), 50);
}
function closeTruckModal() { $('#truckModal').classList.add('hidden'); S.editTruckId = null; }

// ---------- sync status ----------
function renderSync() {
  const i = S.info;
  const dot = $('#syncDot');
  dot.className = 'dot ' + (!S.connected ? 'down' : i.running ? 'busy' : 'live');
  if (i.port) $('#brandSub').textContent = `Prototype :${i.port}`;
  if (!S.connected) {
    $('#syncText').textContent = 'Server offline';
    $('#syncSub').textContent = 'Start “Start ETA Tracker.bat”';
    return;
  }
  const total = i.refreshMs || 120000;
  const left = i.nextRunAt ? Math.max(0, i.nextRunAt - Date.now()) : total;
  $('#syncText').textContent = i.running ? 'Updating trucks…' : `Live · next in ${Math.ceil(left / 1000)}s`;
  $('#syncBar').style.width = i.running ? '100%' : `${100 - (left / total) * 100}%`;
  $('#syncSub').textContent = i.lastRunAt ? `Last sync ${ago(i.lastRunAt)} · every ${Math.round(total / 60000)} min` : `Auto-refresh every ${Math.round(total / 60000)} min`;
}

// ---------- view switching ----------
const TITLES = {
  board: ['Dispatch Board', () => new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })],
  detention: ['Detention & Stop Times', () => `${S.trucks.filter(isAtStop).length} truck${S.trucks.filter(isAtStop).length === 1 ? '' : 's'} currently on site · auto arrival/departure log`],
  fleet: ['My Trucks', () => `${S.trucks.length} truck${S.trucks.length === 1 ? '' : 's'} in fleet · links valid ~1 year`],
  history: ['Completed Loads', () => `${S.history.length} recent loads`],
};
function setView(v) {
  if (!TITLES[v]) v = 'board';
  S.view = v;
  $$('.nav-item').forEach((a) => a.classList.toggle('active', a.dataset.view === v));
  $$('.view').forEach((s) => s.classList.toggle('hidden', s.id !== `view-${v}`));
  $('#addTruckBtn').classList.toggle('hidden', v !== 'fleet');
  $('#exportCsvBtn').classList.toggle('hidden', v !== 'detention');
  $$('[data-board-only]').forEach((b) => b.classList.toggle('hidden', v !== 'board'));
  render();
}
function render() {
  $('#navActive').textContent = S.trucks.filter(hasLoad).length;
  $('#navAtStop').textContent = S.trucks.filter(isAtStop).length;
  $('#navFleet').textContent = S.trucks.length;
  const [title, sub] = TITLES[S.view];
  $('#pageTitle').textContent = title;
  $('#pageSub').textContent = sub();
  if (S.view === 'board') renderBoard();
  if (S.view === 'detention') renderDetention();
  if (S.view === 'fleet') renderFleet();
  if (S.view === 'history') renderHistory();
}

async function load() {
  try {
    const j = await api('GET', '/api/state');
    const skew = Date.now() - j.now;
    S.trucks = j.trucks;
    S.history = j.history || [];
    S.info = { ...j, nextRunAt: j.nextRunAt && j.nextRunAt + skew, lastRunAt: j.lastRunAt && j.lastRunAt + skew };
    S.connected = true;
    checkNewAlerts();
    render();
    if (S.drawerId) renderDrawerLive();
  } catch {
    S.connected = false;
  }
  renderSync();
}

// ---------- events ----------
window.addEventListener('hashchange', () => setView(location.hash.slice(1)));
$('#search').addEventListener('input', render);

$('#kpis').addEventListener('click', (e) => {
  const k = e.target.closest('[data-kpi]');
  if (!k) return;
  if (k.dataset.kpi === 'links') { location.hash = 'fleet'; return; }
  S.filter = S.filter === k.dataset.kpi ? 'all' : k.dataset.kpi;
  render();
});
$('#tabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-filter]');
  if (b) { S.filter = b.dataset.filter; render(); }
});
$('#detentionTabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-dfilter]');
  if (b) { S.detentionFilter = b.dataset.dfilter; renderDetention(); }
});
$('#detentionBody').addEventListener('click', (e) => {
  const copyBtn = e.target.closest('[data-copy-report]');
  if (copyBtn) {
    e.stopPropagation();
    const item = $('#detentionBody')._reports[Number(copyBtn.dataset.copyReport)];
    if (item) copyStopTimes(item.report, item.label);
    return;
  }
  const row = e.target.closest('tr[data-open-truck]');
  if (row) openDrawer(row.dataset.openTruck, false);
});
$('#historyBody').addEventListener('click', (e) => {
  const copyBtn = e.target.closest('[data-copy-hist]');
  if (copyBtn) {
    const item = $('#historyBody')._reports[Number(copyBtn.dataset.copyHist)];
    if (item) copyStopTimes(item.report, item.label);
  }
});

$('#boardBody').addEventListener('click', (e) => {
  const row = e.target.closest('tr[data-id]');
  if (!row) return;
  const t = S.trucks.find((x) => x.id === row.dataset.id);
  const act = e.target.closest('[data-act]');
  if (act && act.dataset.act === 'copy') { e.stopPropagation(); return copyTruck(t); }
  openDrawer(t.id, act && act.dataset.act === 'assign');
});
$('#fleetBody').addEventListener('click', async (e) => {
  const act = e.target.closest('[data-act]');
  if (!act) return;
  const t = S.trucks.find((x) => x.id === act.closest('tr').dataset.id);
  if (act.dataset.act === 'edit-truck') openTruckModal(t);
  if (act.dataset.act === 'delete-truck') {
    if (!confirm(`Delete truck #${t.truckNumber} from your fleet?`)) return;
    await api('DELETE', `/api/trucks/${t.id}`);
    toast(`Truck #${t.truckNumber} deleted`);
    load();
  }
});

$('#pasteTripBtn').onclick = () => openPasteModal(null);
$('#dPasteTrip').onclick = () => openPasteModal(S.drawerId);
$('#soundToggle').onclick = () => {
  S.soundOn = !S.soundOn;
  localStorage.setItem('etaAlertSound', S.soundOn ? 'on' : 'off');
  updateSoundUi();
  if (S.soundOn) { playAlertChime(); toast('Alert sound enabled'); }
  else toast('Alert sound muted');
};
$('#alertBanner').addEventListener('click', async (e) => {
  const ack = e.target.closest('[data-ack-id]');
  if (ack) {
    e.stopPropagation();
    await api('POST', `/api/trucks/${ack.dataset.ackTruck}/ack-alert`, { alertId: ack.dataset.ackId });
    toast('Alert snoozed for 1 hour');
    load();
    return;
  }
  const pill = e.target.closest('[data-alert-truck]');
  if (pill) openDrawer(pill.dataset.alertTruck, false);
});
$('#dLive').addEventListener('click', async (e) => {
  const ack = e.target.closest('[data-drawer-ack]');
  if (!ack || !S.drawerId) return;
  await api('POST', `/api/trucks/${S.drawerId}/ack-alert`, { alertId: ack.dataset.drawerAck });
  toast('Alert snoozed for 1 hour');
  load();
});
$('#refreshAll').onclick = async () => { await api('POST', '/api/refresh'); toast('Refreshing all trucks…'); setTimeout(load, 800); };
$('#copyAll').onclick = async () => {
  const list = S.trucks.filter((t) => t.update).sort(byTruck);
  if (!list.length) return toast('No updates to copy yet');
  await clip(list.map((t) => `Truck #${t.truckNumber}\n${t.update}`).join('\n\n'));
  const now = Date.now();
  list.forEach((t) => { t.lastCopiedAt = now; api('POST', `/api/trucks/${t.id}/copied`).catch(() => {}); });
  toast(`Copied ${list.length} update${list.length === 1 ? '' : 's'}`);
  render();
};
$('#addTruckBtn').onclick = () => openTruckModal(null);

// paste trip modal events
$$('[data-close-paste]').forEach((b) => (b.onclick = closePasteModal));
$('#pasteModal').addEventListener('mousedown', (e) => { if (e.target.id === 'pasteModal') closePasteModal(); });
$('#pasteClear').onclick = () => { $('#pasteText').value = ''; runParseTrip(); $('#pasteText').focus(); };
$('#pasteText').addEventListener('input', () => { clearTimeout(parseTimer); parseTimer = setTimeout(runParseTrip, 150); });
$('#pasteText').addEventListener('paste', () => { clearTimeout(parseTimer); parseTimer = setTimeout(runParseTrip, 30); });
$('#pasteTruckSelect').addEventListener('change', () => {
  $('#pasteSubmit').disabled = !$('#pasteTruckSelect').value || !S.pasteParsed;
});
$('#pasteForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const truckId = $('#pasteTruckSelect').value;
  if (!truckId || !S.pasteParsed) return;
  const p = S.pasteParsed;
  const loadNumber = $('#pasteLoadNum').value.trim() || p.loadNumber;
  try {
    await api('PUT', `/api/trucks/${truckId}/load`, {
      loadNumber,
      stops: p.stops,
      tripMeta: p.tripMeta,
      statusOverride: '',
      replaceStops: true,
    });
    const t = S.trucks.find((x) => x.id === truckId);
    toast(`Trip assigned to #${t ? t.truckNumber : ''} (${p.stops.length} stop${p.stops.length === 1 ? '' : 's'})`);
    closePasteModal();
    await load();
    if (S.drawerId === truckId) {
      fillLoadForm(S.trucks.find((x) => x.id === truckId) || {});
      renderDrawerLive();
    }
    setTimeout(load, 2500);
    setTimeout(load, 6500);
  } catch (err) {
    $('#pasteError').textContent = err.message;
  }
});

// drawer stop quick actions & inline time edits
$('#dStops').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-stop-act]');
  if (!btn || !S.drawerId) return;
  const card = btn.closest('[data-stop-id]');
  if (!card) return;
  const stopId = card.dataset.stopId;
  const act = btn.dataset.stopAct;

  if (act === 'toggle-edit') {
    S.editingStopId = S.editingStopId === stopId ? null : stopId;
    const t = S.trucks.find((x) => x.id === S.drawerId);
    if (t) renderDrawerStops(t);
    return;
  }
  try {
    if (act === 'set-target') {
      await api('POST', `/api/trucks/${S.drawerId}/target-stop`, { stopId });
      toast('Target stop updated · recalculating route…');
      await load();
      setTimeout(load, 2500);
    } else if (act === 'arrive' || act === 'depart' || act === 'clear-arrive') {
      if (act === 'clear-arrive' && !confirm('Reset arrival and departure times for this stop?')) return;
      await api('PATCH', `/api/trucks/${S.drawerId}/stops/${stopId}`, { action: act });
      toast(act === 'arrive' ? 'Marked arrived' : act === 'depart' ? 'Marked departed' : 'Stop times reset');
      S.editingStopId = null;
      await load();
    } else if (act === 'save-times') {
      const inVal = $('[data-edit-in]', card).value;
      const outVal = $('[data-edit-out]', card).value;
      await api('PATCH', `/api/trucks/${S.drawerId}/stops/${stopId}`, {
        arrivedAt: inVal || null,
        departedAt: outVal || null,
      });
      toast('Stop times updated');
      S.editingStopId = null;
      await load();
    }
  } catch (err) {
    toast(err.message);
  }
});

// drawer manual stops editor events
$('#addStopRow').onclick = () => {
  const current = $$('#stopsEditor [data-stop-row]').map((card) => ({
    id: card.dataset.stopId || '',
    type: $('[data-f="type"]', card).value,
    name: $('[data-f="name"]', card).value,
    address: $('[data-f="address"]', card).value,
    appt: $('[data-f="apptDate"]', card).value ? `${$('[data-f="apptDate"]', card).value}T${$('[data-f="apptTime"]', card).value || '00:00'}` : '',
  }));
  const hasPickup = current.some((s) => s.type === 'pickup');
  current.push({ id: '', type: hasPickup ? 'delivery' : 'pickup', name: '', address: '', appt: '' });
  renderStopsEditor(current);
};
$('#stopsEditor').addEventListener('click', (e) => {
  const rem = e.target.closest('[data-remove-stop]');
  if (!rem) return;
  const rows = $$('#stopsEditor [data-stop-row]');
  if (rows.length <= 1) {
    // Clear the single row instead of removing it
    const r = rows[0];
    $('[data-f="name"]', r).value = '';
    $('[data-f="address"]', r).value = '';
    $('[data-f="apptDate"]', r).value = '';
    $('[data-f="apptTime"]', r).value = '';
    $('[data-tz]', r).textContent = '';
    return;
  }
  rem.closest('[data-stop-row]').remove();
  // Renumber labels
  $$('#stopsEditor [data-stop-row]').forEach((r, idx) => {
    const lbl = $('.stop-form-head span', r);
    if (lbl) lbl.textContent = `STOP ${idx + 1}`;
  });
});
$('#stopsEditor').addEventListener('input', (e) => {
  if (e.target.dataset.f === 'address') {
    const card = e.target.closest('[data-stop-row]');
    const hint = $('[data-tz]', card);
    if (hint) hint.textContent = tzHintFor(e.target.value);
  }
});

// drawer
$('#dClose').onclick = closeDrawer;
$('#scrim').onclick = closeDrawer;
$('#loadForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  $('#loadError').textContent = '';
  try {
    const stops = readStopsFromForm();
    await api('PUT', `/api/trucks/${S.drawerId}/load`, {
      loadNumber: f.loadNumber.value,
      statusOverride: f.statusOverride.value,
      stops,
    });
    toast('Load saved · calculating ETA & stops…');
    $('#completeLoad').classList.remove('hidden');
    await load();
    fillLoadForm(S.trucks.find((x) => x.id === S.drawerId) || {});
    setTimeout(load, 2500);
    setTimeout(load, 7500);
  } catch (err) { $('#loadError').textContent = err.message; }
});
$('#completeLoad').onclick = async () => {
  const t = S.trucks.find((x) => x.id === S.drawerId);
  if (!t || !confirm(`Complete load ${t.loadNumber || ''} for truck #${t.truckNumber}?\nStop times will be saved to Detention & Completed Loads, and the truck stays in your fleet.`)) return;
  await api('DELETE', `/api/trucks/${t.id}/load`);
  toast(`Load completed · #${t.truckNumber} is now unassigned`);
  S.editingStopId = null;
  await load();
  fillLoadForm(S.trucks.find((x) => x.id === t.id) || {});
};

// truck modal
$$('#truckModal [data-close]').forEach((b) => (b.onclick = closeTruckModal));
$('#truckModal').addEventListener('mousedown', (e) => { if (e.target.id === 'truckModal') closeTruckModal(); });
$('#truckForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const body = { truckNumber: f.truckNumber.value, driverName: f.driverName.value, link: f.link.value, linkExpires: f.linkExpires.value, notes: f.notes.value };
  try {
    if (S.editTruckId) await api('PUT', `/api/trucks/${S.editTruckId}`, body);
    else await api('POST', '/api/trucks', body);
    toast(S.editTruckId ? 'Truck updated' : `Truck #${body.truckNumber} added · first GPS in ~10s`);
    closeTruckModal();
    load(); setTimeout(load, 9000);
  } catch (err) { $('#truckError').textContent = err.message; }
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('#pasteModal').classList.contains('hidden')) closePasteModal();
  else if (!$('#truckModal').classList.contains('hidden')) closeTruckModal();
  else if (S.drawerId) closeDrawer();
});

// boot
updateSoundUi();
setView(location.hash.slice(1) || 'board');
load();
setInterval(load, 10000);
setInterval(renderSync, 1000);
