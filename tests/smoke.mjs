#!/usr/bin/env node
/*
 * Smoke test for the two generators.
 *
 * Zero dependencies on purpose: no Playwright, no node_modules. It serves the
 * repo over http (so crypto.subtle works), loads each page in headless Chrome,
 * runs assertions inside the page, and prints the result as a <pre> the DOM
 * dump can be scraped from.
 *
 * Run:  node tests/smoke.mjs
 * Env:  CHROME_BIN  override the browser binary
 *
 * What it checks, and why only this much:
 *   1. both pages load with no uncaught errors and expose window.Fab
 *      (catches a broken shared core, a typo, a missing <script src>)
 *   2. every href in index.html resolves to a real file
 *      (catches a dead card after a rename or file deletion)
 *   3. V2 with its default base seed exports a byte-identical SVG
 *      (V2's geometry and export are stable, so a hash is a fair gate)
 *   4. V3 renders every requested cell in all six layouts, keeps geometry
 *      finite, and offers a single PNG download of the preview (V3's design
 *      changes often, so this asserts invariants rather than a golden hash)
 *
 * Deliberately not tested: visual appearance, geometry helpers in isolation,
 * per-control behaviour. Those change by design and would only produce noise.
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const BASELINES = JSON.parse(readFileSync(join(ROOT, 'tests/baselines.json'), 'utf8'));

const V2 = 'neural-dynamics-generator-v2.html';
const V3 = 'neural-dynamics-generator-v3.html';

// ── in-page instrumentation ──────────────────────────────────────
// Runs before the page's own scripts: capture errors, and make Math.random
// reproducible so V3's MASTER_PATTERN_SEED is stable between runs.
const STUB = `<script>
window.__ciErrors = [];
addEventListener('error', e => __ciErrors.push(String(e.message || e.error || 'error')));
addEventListener('unhandledrejection', e => __ciErrors.push('rejection: ' + String(e.reason)));
(function () {
  var s = 123456789;
  Math.random = function () {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
})();
</script>`;

const REPORT = `
function __ciReport(out) {
  var pre = document.createElement('pre');
  pre.id = 'ci-result';
  pre.textContent = JSON.stringify(out);
  document.body.appendChild(pre);
}
`;

// V2: fixed sheet, default 6x6 mat, default base seed.
const V2_CHECKS = `<script>${REPORT}
(async () => {
  const out = { page: 'v2', errors: window.__ciErrors.slice() };
  try {
    out.hasFab = typeof Fab === 'object' && Fab !== null;
    out.panels = panelLayout().length;
    out.canvas = [document.getElementById('c').width, document.getElementById('c').height];
    out.sheetIn = [stockWIn, stockHIn];
    const svg = buildSvg();
    out.svgBytes = svg.length;
    out.svgPaths = (svg.match(/<path /g) || []).length;
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(svg));
    out.svgHash = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
    const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
    out.svgParses = !doc.querySelector('parsererror');
    out.svgBadValues = /NaN|Infinity|undefined/.test(svg);
    // Strong attractors used to squeeze cells into pinholes. Check the max
    // strength at max softness still keeps every requested cell and a usable
    // opening width rather than dropping the pinched cells.
    document.getElementById('s_softness').value = '100';
    document.getElementById('s_strength').value = '10';
    generate();
    let minWidth = Infinity, cells = 0, missing = 0, seeds = 0;
    for (const design of panelDesigns) {
      seeds += design.seeds.length;
      for (let i = 0; i < design.polygons.length; i++) {
        if (!design.polygons[i]) continue;
        cells++;
        const shape = safeCellShape(i, 1, design.polygons);
        if (!shape || shape.length < 3) { missing++; continue; }
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const pt of shape) {
          minX = Math.min(minX, pt[0]); maxX = Math.max(maxX, pt[0]);
          minY = Math.min(minY, pt[1]); maxY = Math.max(maxY, pt[1]);
        }
        minWidth = Math.min(minWidth, Math.min(maxX - minX, maxY - minY));
      }
    }
    out.attractorOpenings = {
      cells, missing, seeds,
      minWidthMm: +(minWidth * 25.4 / PPI).toFixed(2)
    };
    const materialSelect = document.getElementById('s_material');
    const sheetSelect = document.getElementById('s_sheet');
    const materialValues = [...materialSelect.options].map(o => o.value);
    const materialProfiles = {};
    for (const id of materialValues) {
      materialSelect.value = id;
      materialSelect.dispatchEvent(new Event('change'));
      materialProfiles[id] = {
        sheet: sheetSelect.value,
        sheetDims: [stockWIn, stockHIn],
        web: webWidthMm,
        borderIn,
        hasMat: currentMaterialProfile().hasMat,
        artIn: [artWIn, artHIn],
        maxCells: +document.getElementById('s_count').max,
        count: +document.getElementById('s_count').value,
        panels: panelLayout().length,
        canvas: [canvas.width, canvas.height]
      };
    }
    const borderEl = document.getElementById('s_border');
    materialSelect.value = 'aluminum';
    materialSelect.dispatchEvent(new Event('change'));
    borderEl.checked = false;
    borderEl.dispatchEvent(new Event('change'));
    const borderOff = {
      borderIn,
      artIn: [artWIn, artHIn],
      panels: panelLayout().length,
      canvas: [canvas.width, canvas.height],
      svgParses: !new DOMParser().parseFromString(buildSvg(), 'image/svg+xml').querySelector('parsererror')
    };
    borderEl.checked = true;
    borderEl.dispatchEvent(new Event('change'));
    materialSelect.value = 'paper';
    materialSelect.dispatchEvent(new Event('change'));
    out.materials = {
      values: materialValues,
      paperSheets: [...sheetSelect.options].map(o => o.value),
      profiles: materialProfiles,
      borderOff
    };
  } catch (err) {
    out.fatal = String((err && err.stack) || err);
  }
  __ciReport(out);
})();
</script>`;

// V3: every layout must render every requested cell and export valid paths.
const V3_CHECKS = `<script>${REPORT}
(async () => {
  const out = { page: 'v3', errors: window.__ciErrors.slice(), layouts: {} };
  try {
    out.hasFab = typeof Fab === 'object' && Fab !== null;
    out.device = document.getElementById('s_device').value;
    const sel = document.getElementById('s_layout');
    for (const layout of ['surface', 'bumps', 'poisson', 'curves', 'clusters', 'random']) {
      sel.value = layout;
      sel.dispatchEvent(new Event('change'));
      const requested = Math.max(10, Math.min(
        maxCellsForArtArea(designWIn, designHIn),
        +document.getElementById('s_count').value));
      const design = designs[0];
      const rendered = design.cutouts.filter(Boolean).length;
      let badValues = false;
      for (const d of designs) {
        for (const shape of d.cutouts) {
          if (!shape) continue;
          for (const pt of shape) {
            if (!Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) badValues = true;
          }
        }
      }
      out.layouts[layout] = {
        requested,
        seeds: design.seeds.length,
        rendered,
        panels: designs.length,
        badValues
      };
    }
    sel.value = 'surface';
    sel.dispatchEvent(new Event('change'));
    out.hasDownloadButton = !!document.getElementById('btn_download_image');
    out.hasAnimateButton = !!document.getElementById('btn_animate');
    out.animRows = document.querySelectorAll('.anim-row').length;
    out.animRangeCount = document.querySelectorAll('.panel input[type=range]').length;
    out.animFormats = [...document.querySelectorAll('#s_anim_format option')].map(o => o.value).join(',');
    out.pngUrlOk = canvas.toDataURL('image/png').startsWith('data:image/png;base64,');
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    out.pngHasPixels = false;
    for (let i = 3; i < pixels.length; i += 4) {
      if (pixels[i] > 0) { out.pngHasPixels = true; break; }
    }
  } catch (err) {
    out.fatal = String((err && err.stack) || err);
  }
  __ciReport(out);
})();
</script>`;

// ── static server ────────────────────────────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg'
};

function inject(html, page) {
  const checks = page === V3 ? V3_CHECKS : V2_CHECKS;
  // Function replacements so `$` sequences in the payloads are never treated
  // as replacement patterns.
  return html
    .replace('<head>', () => '<head>' + STUB)
    .replace('</body>', () => checks + '</body>');
}

function startServer() {
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let pathname = decodeURIComponent(url.pathname);
    if (pathname === '/') pathname = '/index.html';
    const filePath = join(ROOT, normalize(pathname));
    if (!filePath.startsWith(ROOT) || !existsSync(filePath) || !statSync(filePath).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    let body = readFileSync(filePath);
    if (url.searchParams.get('ci') === '1' && pathname.endsWith('.html')) {
      body = Buffer.from(inject(body.toString('utf8'), pathname.slice(1)));
    }
    res.writeHead(200, {
      'content-type': MIME[extname(filePath)] || 'application/octet-stream',
      'cache-control': 'no-store'
    });
    res.end(body);
  });
  return new Promise(ok => server.listen(0, '127.0.0.1', () => ok(server)));
}

// ── browser ──────────────────────────────────────────────────────
function chromeBinary() {
  const candidates = [
    process.env.CHROME_BIN,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  throw new Error('No Chrome/Chromium found. Set CHROME_BIN to the binary.');
}

function dumpDom(url) {
  const bin = chromeBinary();
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--hide-scrollbars',
    '--mute-audio',
    '--window-size=1400,1000',
    '--virtual-time-budget=60000',
    '--dump-dom',
    url
  ];
  return new Promise((ok, fail) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      fail(new Error('Chrome timed out after 180s: ' + url));
    }, 180000);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', fail);
    child.on('close', () => { clearTimeout(timer); ok({ out, err }); });
  });
}

function extractResult(dom) {
  const open = dom.indexOf('<pre id="ci-result">');
  if (open < 0) return null;
  const start = open + '<pre id="ci-result">'.length;
  const end = dom.indexOf('</pre>', start);
  if (end < 0) return null;
  const raw = dom
    .slice(start, end)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
  return JSON.parse(raw);
}

// ── assertions ───────────────────────────────────────────────────
const failures = [];
const notes = [];

function check(name, ok, detail) {
  if (ok) notes.push('  ok   ' + name);
  else failures.push(name + (detail === undefined ? '' : ' -> ' + JSON.stringify(detail)));
}

function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function checkCommon(label, r) {
  check(label + ': no fatal error', !r.fatal, r.fatal);
  check(label + ': no uncaught page errors', Array.isArray(r.errors) && r.errors.length === 0, r.errors);
  check(label + ': window.Fab exposed', r.hasFab === true, r.hasFab);
  return !r.fatal;
}

function checkV2(r) {
  if (!checkCommon('v2', r)) return;
  const b = BASELINES.v2;
  check('v2: pieces on the fixed sheet', r.panels === b.panelsAt6x6, { got: r.panels, want: b.panelsAt6x6 });
  check('v2: canvas size', same(r.canvas, b.canvas), { got: r.canvas, want: b.canvas });
  check('v2: fixed sheet', same(r.sheetIn, b.sheetIn), { got: r.sheetIn, want: b.sheetIn });
  check('v2: export parses', r.svgParses === true);
  check('v2: export has no NaN/Infinity', r.svgBadValues === false);
  check('v2: export byte length', r.svgBytes === b.svgBytes, { got: r.svgBytes, want: b.svgBytes });
  check('v2: export hash unchanged', r.svgHash === b.svgHash, {
    got: r.svgHash,
    want: b.svgHash,
    hint: 'If the change was intended, update tests/baselines.json.'
  });
  const openings = r.attractorOpenings;
  check('v2: strong attractors keep every cell', openings &&
    openings.cells === openings.seeds && openings.missing === 0, openings);
  check('v2: strong attractors do not pinch openings',
    openings && openings.minWidthMm >= 2.4, openings);
  check('v2: material choices and paper sheets available',
    r.materials && same(r.materials.values, ['paper', 'wood', 'acrylic', 'aluminum']) &&
    same(r.materials.paperSheets, ['30x22', '22x15']), r.materials);
  const profiles = r.materials && r.materials.profiles;
  const aluminum = profiles && profiles.aluminum;
  const paper = profiles && profiles.paper;
  const wood = profiles && profiles.wood;
  const acrylic = profiles && profiles.acrylic;
  check('v2: material switches sheet, web width, and cell capacity', aluminum &&
    aluminum.sheet === '24x12' && same(aluminum.sheetDims, [24, 12]) &&
    aluminum.web === 3 && aluminum.panels === 1 &&
    aluminum.maxCells > 230 && aluminum.count <= aluminum.maxCells &&
    same(aluminum.canvas, [2400, 1200]), aluminum);
  check('v2: non-paper pieces use the whole sheet with material-sized support borders',
    paper && aluminum && wood && acrylic &&
    paper.hasMat === true && paper.borderIn === 1 && same(paper.artIn, [4, 4]) &&
    paper.panels === 12 &&
    aluminum.hasMat === false && acrylic.hasMat === false && wood.hasMat === false &&
    aluminum.panels === 1 && acrylic.panels === 1 && wood.panels === 1 &&
    aluminum.borderIn < acrylic.borderIn && acrylic.borderIn < wood.borderIn &&
    wood.borderIn < paper.borderIn &&
    same(aluminum.artIn, [23.25, 11.25]) &&
    same(acrylic.artIn, [23, 35]) &&
    same(wood.artIn, [22.5, 10.5]) &&
    same(aluminum.canvas, [2400, 1200]) &&
    same(acrylic.canvas, [2400, 3600]) &&
    same(wood.canvas, [2400, 1200]), profiles);
  const borderOff = r.materials && r.materials.borderOff;
  check('v2: non-paper support border can be turned off',
    borderOff && borderOff.borderIn === 0 && same(borderOff.artIn, [24, 12]) &&
    borderOff.panels === 1 && borderOff.svgParses === true, borderOff);
}

function checkV3(r) {
  if (!checkCommon('v3', r)) return;
  const layouts = Object.keys(r.layouts);
  check('v3: all six layouts exercised', layouts.length === 6, layouts);
  for (const name of layouts) {
    const l = r.layouts[name];
    const at = 'v3/' + name;
    check(at + ': rendered every requested cell', l.rendered === l.requested,
      { requested: l.requested, rendered: l.rendered, seeds: l.seeds });
    check(at + ': seed count matches request', l.seeds === l.requested,
      { requested: l.requested, seeds: l.seeds });
    check(at + ': geometry has no NaN/Infinity', l.badValues === false);
  }
  check('v3: single image download button present', r.hasDownloadButton === true);
  check('v3: preview encodes as PNG', r.pngUrlOk === true);
  check('v3: preview has rendered pixels', r.pngHasPixels === true);
  check('v3: animation record button present', r.hasAnimateButton === true);
  check('v3: every slider has an animation row', r.animRows === r.animRangeCount,
    { got: r.animRows, want: r.animRangeCount });
  check('v3: animation offers webm, mp4, and gif', r.animFormats === 'webm,mp4,gif', r.animFormats);
}

function checkLinks() {
  const index = readFileSync(join(ROOT, 'index.html'), 'utf8');
  const hrefs = [...index.matchAll(/href="([^"]+)"/g)]
    .map(m => m[1])
    .filter(h => !/^(https?:|mailto:|#)/.test(h));
  check('index.html: has generator links', hrefs.length >= 2, hrefs);
  for (const href of hrefs) {
    const target = join(ROOT, href.split('?')[0].split('#')[0]);
    check('index.html: ' + href + ' exists', existsSync(target));
  }
}

// ── main ─────────────────────────────────────────────────────────
const server = await startServer();
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

try {
  const results = {};
  for (const page of [V2, V3]) {
    const { out, err } = await dumpDom(`${base}/${page}?ci=1`);
    results[page] = extractResult(out);
    if (!results[page]) {
      const hint = err.split('\n').filter(Boolean).slice(-4).join('\n');
      failures.push(page + ': could not read a result from the page' + (hint ? '\n' + hint : ''));
    }
  }

  checkLinks();
  if (results[V2]) checkV2(results[V2]);
  if (results[V3]) checkV3(results[V3]);
} finally {
  server.close();
}

if (failures.length) {
  console.error('\nFAIL  ' + failures.length + ' check(s) failed\n');
  for (const f of failures) console.error('  - ' + f);
  console.error('');
  process.exit(1);
}

console.log('PASS  ' + notes.length + ' checks');
for (const n of notes) console.log(n);
