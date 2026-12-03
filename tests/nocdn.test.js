/* No CDN: the map has to draw on a network that refuses every third-party CDN.

   December 2026: the public site loaded Leaflet from cdnjs, supabase-js from
   jsdelivr and its fonts from Google Fonts. On a reviewer's network those hosts
   were filtered, so the page showed "Map library blocked", drew no map and left
   the Basemap picker empty. This suite aborts every CDN request and asserts the
   build never asks for one, the map draws, and the picker is filled. The CARTO
   tile CDN is a basemap, not a library, and is left to basemap.test.js. */
const {chromium}=require('playwright');
const sbmock=require('./fx/sbmock.js');
const FILE=require('path').resolve(process.argv[2]||'docs/index.html');
const PNG=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8//9/PQAJewN9nQAyAQAAAABJRU5ErkJggg==','base64');
const CDNS=['cdnjs.cloudflare.com','cdn.jsdelivr.net','unpkg.com','fonts.googleapis.com','fonts.gstatic.com'];
const TILES=['server.arcgisonline.com','services.arcgisonline.com','basemap.nationalmap.gov',
             'services.nconemap.gov','basemaps.cartocdn.com'];

const {tally,CHROMIUM}=require('./_check');
const ok=(l,g,w)=>console.log((tally(String(g)===String(w))?'  PASS  ':'  FAIL  ')+l+'  got '+g+', expected '+w);

(async()=>{
  const b=await chromium.launch({executablePath:CHROMIUM});
  console.log('\nFILE: '+FILE.split('/').pop());
  const p=await (await b.newContext({viewport:{width:1200,height:800}})).newPage();
  const asked=[];
  for(const h of CDNS) await p.route('**://'+h+'/**',r=>{ asked.push(h); return r.abort('blockedbyclient'); });
  for(const h of TILES) await p.route('**://'+h+'/**',r=>r.fulfill({contentType:'image/png',body:PNG}));
  await p.route('**/geo.dot.gov/**',r=>r.fulfill({contentType:'application/json',body:'{"count":12345}'}));
  await p.route('**/gis11.services.ncdot.gov/**',r=>r.fulfill({contentType:'application/json',body:'{"features":[]}'}));
  await sbmock(p);
  const errs=[]; p.on('pageerror',e=>errs.push(e.message));
  await p.goto('file://'+FILE); await p.waitForTimeout(3000);

  console.log('\n1. Nothing is fetched from a CDN');
  ok('CDN requests made',JSON.stringify([...new Set(asked)]),'[]');

  console.log('\n2. The map draws with every CDN refused');
  ok('Leaflet loaded',await p.evaluate(()=>typeof L!=='undefined'),true);
  ok('map panes present',await p.evaluate(()=>!!document.querySelector('#map .leaflet-map-pane')),true);
  ok('no "Map library blocked" panel',await p.evaluate(()=>/Map library blocked/i.test(document.getElementById('map').textContent)),false);
  ok('basemap picker filled',await p.evaluate(()=>document.querySelectorAll('#f-base option').length>0),true);
  ok('supabase-js loaded',await p.evaluate(()=>typeof supabase!=='undefined'&&typeof supabase.createClient==='function'),true);
  ok('no page errors',JSON.stringify(errs.slice(0,3)),'[]');
  await b.close();
})();
