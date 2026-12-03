/* Live health check for the public validator site.

   Unlike tests/, nothing here is mocked: it opens the real GitHub Pages site in
   Chromium and asks the real NCDOT and Supabase services for data, so it fails
   when a reviewer opening the site today would see it broken. The weekly
   workflow (.github/workflows/site-health.yml) runs it and opens an issue
   assigned to the repo owner when it fails, which GitHub emails to them.

   "Working" means:
     1. the page answers 200 and is the validator
     2. it loads nothing from a CDN, and Leaflet + supabase-js are bundled
     3. the map draws and at least one basemap tile loads
     4. the page reaches NCDOT's bridge layer by itself (header shows the date)
     5. NCDOT's bridge layer returns bridges
     6. Supabase answers a public read with rows

   Usage: node tools/site-health.js [url]
   Writes a Markdown report to site-health-report.md and exits 1 on any failure. */
const fs = require('fs');
const { chromium } = require('playwright');

const SITE = process.argv[2] || 'https://mwcraig71.github.io/ncdot-bh06-bh07-validator/';
const NCDOT = 'https://gis11.services.ncdot.gov/arcgis/rest/services/NCDOT_Bridges/MapServer/0';
const CDNS = ['cdnjs.cloudflare.com', 'cdn.jsdelivr.net', 'unpkg.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];
const CHROMIUM = process.env.PW_CHROMIUM ||
  (fs.existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined);

const results = [];
function check(name, passed, detail) {
  results.push({ name, passed: !!passed, detail: String(detail ?? '') });
  console.log((passed ? '  PASS  ' : '  FAIL  ') + name + (detail ? '  (' + detail + ')' : ''));
}
async function getJson(url, headers = {}) {
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch (e) {}
  return { status: r.status, json, text };
}
async function attempt(name, fn) {
  try { await fn(); } catch (e) { check(name, false, e.message.split('\n')[0]); }
}

(async () => {
  console.log('Checking ' + SITE + '\n');
  let html = '';

  // 1. The page itself
  await attempt('Site answers', async () => {
    const r = await fetch(SITE, { signal: AbortSignal.timeout(30000) });
    html = await r.text();
    check('Site answers', r.status === 200, 'HTTP ' + r.status);
    check('Page is the validator', /BH Validator/.test(html) && html.includes('id="map"'),
      html.length + ' bytes');
  });

  // 2-4. In a browser, as a reviewer would see it
  await attempt('Page loads in a browser', async () => {
    const b = await chromium.launch({ executablePath: CHROMIUM });
    try {
      const p = await (await b.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
      const cdnAsked = new Set(), errs = [];
      p.on('request', q => { const h = new URL(q.url()).hostname; if (CDNS.includes(h)) cdnAsked.add(h); });
      p.on('pageerror', e => errs.push(e.message));
      await p.goto(SITE, { waitUntil: 'load', timeout: 60000 });
      check('Page loads in a browser', true);

      check('Nothing requested from a CDN', cdnAsked.size === 0, [...cdnAsked].join(', ') || 'none');
      check('Map library (Leaflet) is bundled', await p.evaluate(() => typeof L !== 'undefined'));
      check('supabase-js is bundled',
        await p.evaluate(() => typeof supabase !== 'undefined' && typeof supabase.createClient === 'function'));

      const drew = await p.waitForSelector('#map .leaflet-map-pane', { state: 'attached', timeout: 20000 }).then(() => true, () => false);
      const blocked = await p.evaluate(() => /Map library blocked/i.test(document.getElementById('map')?.textContent || ''));
      check('Map draws', drew && !blocked, blocked ? '"Map library blocked" shown' : '');
      const tile = await p.waitForSelector('#map img.leaflet-tile-loaded', { state: 'attached', timeout: 30000 }).then(() => true, () => false);
      check('Basemap tiles load', tile);

      await p.waitForFunction(() => {
        const t = document.getElementById('pubdate')?.textContent || '';
        return /published|connected|offline/i.test(t);
      }, null, { timeout: 30000 }).catch(() => {});
      const pub = await p.evaluate(() => document.getElementById('pubdate')?.textContent || '');
      check('Page reaches NCDOT GIS', /published|connected/i.test(pub), pub || 'header never updated');

      check('No JavaScript errors on load', errs.length === 0, errs.slice(0, 3).join(' | '));
    } finally { await b.close(); }
  });

  // 5. NCDOT bridge layer has data
  await attempt('NCDOT bridge layer returns bridges', async () => {
    const r = await getJson(NCDOT + '/query?where=1%3D1&returnCountOnly=true&f=json');
    const n = r.json && r.json.count;
    check('NCDOT bridge layer returns bridges', r.status === 200 && n > 1000,
      r.json && r.json.error ? 'error: ' + JSON.stringify(r.json.error).slice(0, 200) : n + ' bridges');
  });

  // 6. Supabase answers a public read, with the URL and anon key the live page uses
  await attempt('Supabase answers', async () => {
    const url = (html.match(/SB_URL='(https:\/\/[a-z0-9]+\.supabase\.co)'/) || [])[1];
    const key = (html.match(/SB_KEY='([A-Za-z0-9._-]+)'/) || [])[1];
    if (!url || !key) return check('Supabase answers', false, 'URL or key not found in the page');
    const r = await getJson(url + '/rest/v1/data_vintage?select=source_service,publication_label&limit=5',
      { apikey: key, Authorization: 'Bearer ' + key });
    check('Supabase answers', r.status === 200 && Array.isArray(r.json) && r.json.length > 0,
      'HTTP ' + r.status + (Array.isArray(r.json) ? ', ' + r.json.length + ' rows' : ', ' + r.text.slice(0, 150)));
  });

  const failed = results.filter(r => !r.passed);
  const when = new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }) + ' ET';
  const md = [
    (failed.length ? '**' + failed.length + ' check(s) failed**' : '**All checks passed**') +
      ' for ' + SITE + ' on ' + when + '.', '',
    '| Check | Result | Detail |', '|---|---|---|',
    ...results.map(r => '| ' + r.name + ' | ' + (r.passed ? 'pass' : '**FAIL**') + ' | ' +
      r.detail.replace(/\|/g, '/').replace(/\n/g, ' ') + ' |'),
  ].join('\n');
  fs.writeFileSync('site-health-report.md', md + '\n');
  console.log('\n' + (results.length - failed.length) + ' passed, ' + failed.length + ' failed');
  process.exit(failed.length || !results.length ? 1 : 0);
})();
