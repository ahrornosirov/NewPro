// Reads live truck data from a public Samsara "Live Sharing" link.
// It opens the link in a hidden Edge/Chrome window (exactly like you would by hand)
// and captures the location data the page itself receives.
const fs = require('fs');
const puppeteer = require('puppeteer-core');

const BROWSER_CANDIDATES = [
  process.env.BROWSER_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
].filter(Boolean);

const LINK_RE = /^https:\/\/cloud\.samsara\.com\/o\/\d+\/fleet\/viewer\/[A-Za-z0-9_\-\/]+$/;

class LinkError extends Error {}

function findBrowser() {
  const p = BROWSER_CANDIDATES.find((c) => fs.existsSync(c));
  if (!p) throw new Error('Microsoft Edge or Google Chrome was not found on this computer.');
  return p;
}

let browserPromise = null;

async function getBrowser() {
  if (browserPromise) {
    const b = await browserPromise.catch(() => null);
    if (b && b.connected) return b;
  }
  browserPromise = puppeteer.launch({
    executablePath: findBrowser(),
    headless: true,
    args: [
      '--disable-gpu', '--mute-audio', '--no-first-run', '--no-default-browser-check',
      // Needed inside Docker/Linux containers, where Chromium's sandbox can't start
      ...(process.env.CHROME_NO_SANDBOX === '1' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
    ],
  });
  return browserPromise;
}

function isValidLink(link) {
  return LINK_RE.test(String(link || '').trim());
}

async function fetchShareLink(link) {
  link = String(link || '').trim();
  if (!isValidLink(link)) throw new LinkError('Not a valid Samsara share link');

  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    await page.setRequestInterception(true);
    page.on('request', (r) => {
      const t = r.resourceType();
      if (t === 'image' || t === 'font' || t === 'media') r.abort().catch(() => {});
      else r.continue().catch(() => {});
    });

    const respPromise = page.waitForResponse(
      (r) => r.url().includes('/r/graphql') && r.url().includes('q=FleetViewer') && r.request().method() === 'POST',
      { timeout: 45000 }
    );
    respPromise.catch(() => {});

    await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 45000 });

    let resp;
    try {
      resp = await respPromise;
    } catch {
      throw new LinkError('Link did not load truck data (expired or invalid?)');
    }
    const json = await resp.json();
    const tok = json && json.data && json.data.fleetViewerToken;
    if (!tok) {
      const msg = (json && json.errors && json.errors[0] && json.errors[0].message) || 'no data';
      throw new LinkError('Link expired or invalid (' + msg + ')');
    }
    const dev = (tok.devices || [])[0];
    const loc = dev && (dev.location || [])[0];
    if (!loc) throw new LinkError('Share link has no GPS location');

    const engine = dev.engineState && dev.engineState[0];
    return {
      vehicleName: dev.name || tok.description || '',
      formatted: loc.formatted || '',
      lat: loc.latitude,
      lng: loc.longitude,
      speed: Number(loc.speed) || 0,
      heading: loc.heading,
      gpsTime: loc.time,
      engineOn: engine ? engine.value === 1 || engine.value === true : null,
    };
  } finally {
    await page.close().catch(() => {});
  }
}

async function closeBrowser() {
  if (!browserPromise) return;
  const b = await browserPromise.catch(() => null);
  browserPromise = null;
  if (b) await b.close().catch(() => {});
}

module.exports = { fetchShareLink, isValidLink, closeBrowser, LinkError };
