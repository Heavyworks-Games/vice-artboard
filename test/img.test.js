'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const png = require('../lib/png');
const py = require('../lib/py');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artboard-img-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Python and its packages are checked once; Python tests skip with a clear reason when missing.
let depsPromise = null;
function deps() {
  if (!depsPromise) depsPromise = py.checkDeps();
  return depsPromise;
}
async function needPy(t, packages) {
  const d = await deps();
  if (!d.python) {
    t.skip(`Python 3 not found: ${d.error || ''}`);
    return false;
  }
  const missing = packages.filter((p) => d.missing.includes(p));
  if (missing.length) {
    t.skip(`missing Python packages: ${missing.join(', ')} (${py.installLine(missing)})`);
    return false;
  }
  return true;
}

// 64x48 green screen with a red rectangle at x 20..39, y 12..31.
function greenFixture(dir) {
  return png.solidPng(path.join(dir, 'green.png'), 64, 48, '#00ff00', [{ x: 20, y: 12, w: 20, h: 20, color: '#d02020' }]);
}
// 64x48 magenta screen with a green rectangle at x 8..23, y 10..39.
function magentaFixture(dir) {
  return png.solidPng(path.join(dir, 'magenta.png'), 64, 48, '#ff00ff', [{ x: 8, y: 10, w: 16, h: 30, color: '#20c040' }]);
}

// ---------------------------------------------------------------------------------------------
// lib/png.js (no Python)

test('png: encode, header and decode round-trip', (t) => {
  const dir = tmpDir(t);
  const rgba = png.solidRgba(5, 3, [10, 20, 30, 40]);
  png.drawRect(rgba, 5, 1, 1, 2, 5, '#ff8000'); // clipped at the bottom edge
  const file = png.writePng(path.join(dir, 'sub', 'a.png'), 5, 3, rgba);
  const buf = fs.readFileSync(file);
  assert.deepStrictEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const hdr = png.readPngHeader(buf);
  assert.deepStrictEqual(hdr, { width: 5, height: 3, bitDepth: 8, colorType: 6, interlace: 0 });
  assert.deepStrictEqual(png.pngSize(file), { width: 5, height: 3 });
  const img = png.readPng(file);
  assert.strictEqual(img.data.length, 5 * 3 * 4);
  assert.deepStrictEqual(png.pixelAt(img, 0, 0), [10, 20, 30, 40]);
  assert.deepStrictEqual(png.pixelAt(img, 1, 1), [255, 128, 0, 255]);
  assert.deepStrictEqual(png.pixelAt(img, 2, 2), [255, 128, 0, 255]);
  assert.deepStrictEqual(png.pixelAt(img, 3, 1), [10, 20, 30, 40]);
  assert.ok(img.data.equals(rgba));
});

test('png: chunk CRCs are valid and bad input is rejected', () => {
  const buf = png.encodePng(2, 2, png.solidRgba(2, 2, '#fff'));
  for (let off = 8; off < buf.length; ) {
    const len = buf.readUInt32BE(off);
    const body = buf.subarray(off + 4, off + 8 + len);
    const crc = (png.crc32(body) ^ 0xffffffff) >>> 0;
    assert.strictEqual(crc, buf.readUInt32BE(off + 8 + len));
    off += 12 + len;
  }
  assert.strictEqual((png.crc32(Buffer.from('123456789')) ^ 0xffffffff) >>> 0, 0xcbf43926);
  assert.throws(() => png.encodePng(2, 2, Buffer.alloc(3)), /RGBA buffer/);
  assert.throws(() => png.encodePng(0, 2, Buffer.alloc(0)), /bad PNG size/);
  assert.throws(() => png.readPngHeader(Buffer.from('nope')), /not a PNG/);
  assert.throws(() => png.toRgba('#12'), /bad colour/);
  assert.deepStrictEqual(png.toRgba('#0f0'), [0, 255, 0, 255]);
  assert.deepStrictEqual(png.toRgba('#11223344'), [0x11, 0x22, 0x33, 0x44]);
});

// ---------------------------------------------------------------------------------------------
// lib/py.js (no Python needed)

test('py: command splitting and install line', () => {
  assert.deepStrictEqual(py.splitCommand('py -3'), ['py', '-3']);
  assert.deepStrictEqual(py.splitCommand('"C:\\Program Files\\Py\\python.exe" -X utf8'), ['C:\\Program Files\\Py\\python.exe', '-X', 'utf8']);
  assert.strictEqual(py.installLine(['vtracer', 'psd-tools']), 'python -m pip install --user vtracer psd-tools');
});

test('py: a missing python reports every package and the install line', async () => {
  const res = await py.checkDeps({ python: path.join(os.tmpdir(), 'no-such-python-artboard.exe') });
  assert.strictEqual(res.ok, false);
  assert.deepStrictEqual(res.missing, py.PIP_PACKAGES);
  assert.strictEqual(res.installLine, `python -m pip install --user ${py.PIP_PACKAGES.join(' ')}`);
  assert.ok(res.error);
});

// ---------------------------------------------------------------------------------------------
// py/artboard_img.py

test('img: deps reports python and packages', async (t) => {
  const d = await deps();
  if (!d.python) return t.skip(`Python 3 not found: ${d.error || ''}`);
  assert.match(d.python, /^3\.\d+\.\d+$/);
  assert.ok(Array.isArray(d.missing));
  assert.strictEqual(d.ok, d.missing.length === 0);
  assert.strictEqual(d.installLine, d.missing.length ? py.installLine(d.missing) : '');
  const found = await py.findPython();
  assert.ok(found && found.cmd);
  assert.strictEqual(await py.findPython(), found, 'findPython is cached');
});

test('img: errors come back as rejections with the stderr message', async (t) => {
  if (!(await needPy(t, ['Pillow']))) return;
  const dir = tmpDir(t);
  await assert.rejects(py.runImg('key', { out: path.join(dir, 'x.png') }), /missing 'in'/);
  await assert.rejects(py.runImg('key', { in: path.join(dir, 'nope.png'), out: path.join(dir, 'x.png') }), /image not found/);
  await assert.rejects(py.runImg('nope', {}), /usage/);
});

test('img: green key clears the screen, keeps the art and crops with padding', async (t) => {
  if (!(await needPy(t, ['numpy', 'Pillow']))) return;
  const dir = tmpDir(t);
  const out = path.join(dir, 'out', 'keyed.png');
  const res = await py.runImg('key', { in: greenFixture(dir), out, color: 'green', pad: 2 });
  assert.strictEqual(res.out, out);
  assert.deepStrictEqual(res.bbox, [20, 12, 40, 32]);
  assert.deepStrictEqual(res.crop, [18, 10, 42, 34]);
  assert.deepStrictEqual([res.width, res.height], [24, 24]);
  const img = png.readPng(out);
  assert.deepStrictEqual([img.width, img.height], [24, 24]);
  assert.strictEqual(png.pixelAt(img, 0, 0)[3], 0, 'corner is transparent');
  assert.deepStrictEqual(png.pixelAt(img, 12, 12), [208, 32, 32, 255], 'rectangle is opaque and unchanged');

  // without crop the size stays the same; probe reads pixels through Python
  const full = path.join(dir, 'full.png');
  const r2 = await py.runImg('key', { in: greenFixture(dir), out: full, crop: false });
  assert.deepStrictEqual([r2.width, r2.height], [64, 48]);
  const p = await py.runImg('probe', { in: full, points: [[0, 0], [63, 47], [30, 20]] });
  assert.deepStrictEqual([p.width, p.height, p.mode], [64, 48, 'RGBA']);
  assert.strictEqual(p.pixels[0][3], 0);
  assert.strictEqual(p.pixels[1][3], 0);
  assert.deepStrictEqual(p.pixels[2], [208, 32, 32, 255]);
});

test('img: green key despills a green-tinted edge pixel', async (t) => {
  if (!(await needPy(t, ['numpy', 'Pillow']))) return;
  const dir = tmpDir(t);
  // grey art with a slightly green fringe column: spill 0.1 is below the ramp, so it stays
  // opaque but its green is pulled down to max(r, b)
  const src = png.solidPng(path.join(dir, 'fringe.png'), 8, 4, '#00ff00', [
    { x: 2, y: 0, w: 2, h: 4, color: '#808080' },
    { x: 4, y: 0, w: 1, h: 4, color: [100, 126, 100] },
  ]);
  const out = path.join(dir, 'k.png');
  await py.runImg('key', { in: src, out, crop: false });
  const img = png.readPng(out);
  assert.deepStrictEqual(png.pixelAt(img, 4, 1), [100, 100, 100, 255]);
  assert.deepStrictEqual(png.pixelAt(img, 2, 1), [128, 128, 128, 255]);
  assert.strictEqual(png.pixelAt(img, 0, 1)[3], 0);
});

test('img: magenta key keeps green art', async (t) => {
  if (!(await needPy(t, ['numpy', 'Pillow']))) return;
  const dir = tmpDir(t);
  const out = path.join(dir, 'keyed.png');
  const res = await py.runImg('key', { in: magentaFixture(dir), out, color: 'magenta', pad: 4 });
  assert.deepStrictEqual(res.bbox, [8, 10, 24, 40]);
  assert.deepStrictEqual(res.crop, [4, 6, 28, 44]);
  const img = png.readPng(out);
  assert.deepStrictEqual([img.width, img.height], [24, 38]);
  assert.strictEqual(png.pixelAt(img, 0, 0)[3], 0);
  assert.strictEqual(png.pixelAt(img, 23, 37)[3], 0);
  assert.deepStrictEqual(png.pixelAt(img, 10, 10), [32, 192, 64, 255]);
  await assert.rejects(py.runImg('key', { in: magentaFixture(dir), out, color: 'blue' }), /bad key color/);
});

test('img: key on an empty screen does not crop and reports empty', async (t) => {
  if (!(await needPy(t, ['numpy', 'Pillow']))) return;
  const dir = tmpDir(t);
  const src = png.solidPng(path.join(dir, 'empty.png'), 16, 8, '#00ff00');
  const res = await py.runImg('key', { in: src, out: path.join(dir, 'k.png') });
  assert.strictEqual(res.empty, true);
  assert.strictEqual(res.bbox, null);
  assert.deepStrictEqual([res.width, res.height], [16, 8]);
});

test('img: sheet of 3 items is one grid with grey cells and yellow numbers', async (t) => {
  if (!(await needPy(t, ['Pillow']))) return;
  const dir = tmpDir(t);
  const a = greenFixture(dir);
  const b = magentaFixture(dir);
  const out = path.join(dir, 'sheets', 'round-1.png');
  const res = await py.runImg('sheet', {
    items: [{ path: a, label: '1' }, { path: b, label: '2' }, { path: path.join(dir, 'gone.png'), label: '3' }],
    out,
  });
  assert.deepStrictEqual([res.width, res.height, res.cols, res.rows], [1860, 300, 3, 1]);
  assert.deepStrictEqual(res.missing, [path.join(dir, 'gone.png')]);
  const img = png.readPng(out);
  assert.deepStrictEqual([img.width, img.height], [1860, 300]);
  assert.deepStrictEqual(png.pixelAt(img, 1, 1), [40, 42, 46, 255], 'sheet background');
  assert.deepStrictEqual(png.pixelAt(img, 600, 250), [96, 98, 104, 255], 'grey cell');
  let yellow = 0;
  for (let y = 8; y < 40; y++) {
    for (let x = 12; x < 40; x++) {
      const [r, g, bl] = png.pixelAt(img, x, y);
      if (r > 200 && g > 160 && bl < 140) yellow++;
    }
  }
  assert.ok(yellow > 5, 'the number is drawn in yellow');

  const custom = await py.runImg('sheet', { items: [a, b, a, b], out: path.join(dir, 's2.png'), cols: 2, cell: [200, 150] });
  assert.deepStrictEqual([custom.width, custom.height, custom.rows], [400, 300, 2]);
  await assert.rejects(py.runImg('sheet', { items: [], out }), /non-empty/);
});

test('img: thumb keeps alpha and fits the size; resize keeps aspect', async (t) => {
  if (!(await needPy(t, ['numpy', 'Pillow']))) return;
  const dir = tmpDir(t);
  const keyed = path.join(dir, 'keyed.png');
  await py.runImg('key', { in: greenFixture(dir), out: keyed, crop: false });

  const th = await py.runImg('thumb', { in: keyed, out: path.join(dir, 'thumb.png'), size: 32 });
  assert.deepStrictEqual([th.width, th.height], [32, 24]);
  const timg = png.readPng(th.out);
  assert.strictEqual(png.pixelAt(timg, 0, 0)[3], 0);
  assert.strictEqual(png.pixelAt(timg, 15, 11)[3], 255);
  const big = await py.runImg('thumb', { in: keyed, out: path.join(dir, 'big.png') });
  assert.deepStrictEqual([big.width, big.height], [64, 48], 'thumb never upscales');

  const r1 = await py.runImg('resize', { in: keyed, out: path.join(dir, 'r1.png'), width: 32 });
  assert.deepStrictEqual([r1.width, r1.height], [32, 24]);
  const r2 = await py.runImg('resize', { in: keyed, out: path.join(dir, 'r2.png'), height: 96 });
  assert.deepStrictEqual([r2.width, r2.height], [128, 96]);
  const r3 = await py.runImg('resize', { in: keyed, out: path.join(dir, 'r3.png'), scale: 0.5 });
  assert.deepStrictEqual([r3.width, r3.height], [32, 24]);
  const r4 = await py.runImg('resize', { in: keyed, out: path.join(dir, 'r4.png'), width: 100, height: 30 });
  assert.deepStrictEqual([r4.width, r4.height], [40, 30], 'fits inside the box');
  assert.deepStrictEqual(png.pngSize(r4.out), { width: 40, height: 30 });
  assert.strictEqual(png.pixelAt(png.readPng(r3.out), 0, 0)[3], 0, 'resize keeps alpha');
  await assert.rejects(py.runImg('resize', { in: keyed, out: path.join(dir, 'r5.png') }), /width, height or scale/);
});

test('img: vectorize writes an SVG with paths using the reference settings', async (t) => {
  if (!(await needPy(t, ['numpy', 'Pillow', 'vtracer']))) return;
  const dir = tmpDir(t);
  const keyed = path.join(dir, 'keyed.png');
  await py.runImg('key', { in: greenFixture(dir), out: keyed, pad: 4 });
  const out = path.join(dir, 'vec', 'logo.svg');
  const res = await py.runImg('vectorize', { in: keyed, out });
  assert.strictEqual(res.out, out);
  assert.strictEqual(res.bytes, fs.statSync(out).size);
  assert.strictEqual(res.settings.mode, 'spline');
  assert.strictEqual(res.settings.filter_speckle, 10);
  assert.strictEqual(res.prep.alphaThreshold, 110);
  const svg = fs.readFileSync(out, 'utf8');
  assert.match(svg, /<svg/);
  assert.match(svg, /<path/);
  assert.ok(res.paths >= 1);
  assert.deepStrictEqual(fs.readdirSync(path.dirname(out)), ['logo.svg'], 'no temp files left');

  const over = await py.runImg('vectorize', { in: keyed, out: path.join(dir, 'b.svg'), upscale: 1, filter_speckle: 2, mode: 'polygon' });
  assert.strictEqual(over.settings.filter_speckle, 2);
  assert.strictEqual(over.settings.mode, 'polygon');
  assert.deepStrictEqual([over.width, over.height], [28, 28]);
});
