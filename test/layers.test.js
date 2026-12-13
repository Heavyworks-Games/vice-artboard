'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const png = require('../lib/png');
const py = require('../lib/py');
const layers = require('../lib/layers');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artboard-layers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

let depsPromise = null;
async function needPy(t) {
  if (!depsPromise) depsPromise = py.checkDeps();
  const d = await depsPromise;
  if (!d.python) {
    t.skip(`Python 3 not found: ${d.error || ''}`);
    return false;
  }
  const missing = ['numpy', 'Pillow', 'opencv-python', 'psd-tools'].filter((p) => d.missing.includes(p));
  if (missing.length) {
    t.skip(`missing Python packages: ${missing.join(', ')} (${py.installLine(missing)})`);
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------------------------
// fixtures: shapes drawn with lib/png.js at any offset and scale

const W = 600;
const H = 400;

/** Deterministic pseudo-random numbers (mulberry32). */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PALETTE = ['#e03030', '#f0c020', '#f0f0f0', '#3080e0', '#a040c0', '#202020', '#e07020', '#c08060'];

/** A detailed 160x160 emblem: a dark base covered with many coloured blocks (lots of corners). */
function emblemShape(seed = 7) {
  const r = rng(seed);
  const rects = [{ x: 0, y: 0, w: 160, h: 160, color: '#203060' }];
  for (let i = 0; i < 45; i++) {
    const w = 6 + Math.floor(r() * 34);
    const h = 6 + Math.floor(r() * 34);
    rects.push({ x: Math.floor(r() * (160 - w)), y: Math.floor(r() * (160 - h)), w, h, color: PALETTE[i % PALETTE.length] });
  }
  return rects;
}

/** A flat single-colour 200x100 plate: no features, only an outline. */
const PLATE = [{ x: 0, y: 0, w: 200, h: 100, color: '#e07020' }];

/** Places a shape (unit rects) at offset (ox, oy) and scale s, rounding edges to pixels. */
function place(shape, ox, oy, s) {
  return shape.map((q) => {
    const x0 = Math.round(ox + q.x * s);
    const y0 = Math.round(oy + q.y * s);
    return { x: x0, y: y0, w: Math.round(ox + (q.x + q.w) * s) - x0, h: Math.round(oy + (q.y + q.h) * s) - y0, color: q.color };
  });
}

function draw(file, rects, bg = '#00ff00') {
  return png.solidPng(file, W, H, bg, rects);
}

// Where the shapes are in the approved (reference) image.
const EMBLEM_AT = { x: 60, y: 60, s: 1 };
const PLATE_AT = { x: 330, y: 230, s: 1 };

/** Expected layer -> reference mapping of a point for a shape drawn at `from`. */
function expectPoint(from, to, x, y) {
  const k = to.s / from.s;
  return [to.x + (x - from.x) * k, to.y + (y - from.y) * k];
}

function applyMatrix(m, x, y) {
  return [m[0][0] * x + m[0][1] * y + m[0][2], m[1][0] * x + m[1][1] * y + m[1][2]];
}

/** Asserts the matrix maps the drawn shape's corners where they belong (within tol px). */
function assertMaps(m, from, to, size, tol, what) {
  const corners = [[0, 0], [size[0], 0], [0, size[1]], [size[0], size[1]], [size[0] / 2, size[1] / 2]];
  for (const [u, v] of corners) {
    const lx = from.x + u * from.s;
    const ly = from.y + v * from.s;
    const [ex, ey] = expectPoint(from, to, lx, ly);
    const [gx, gy] = applyMatrix(m, lx, ly);
    const d = Math.hypot(gx - ex, gy - ey);
    assert.ok(d <= tol, `${what}: point (${lx},${ly}) maps to (${gx.toFixed(1)},${gy.toFixed(1)}), expected (${ex},${ey}) [off ${d.toFixed(2)} px]`);
  }
}

function refImage(dir, extra = []) {
  return draw(path.join(dir, 'ref.png'), [
    ...place(emblemShape(), EMBLEM_AT.x, EMBLEM_AT.y, EMBLEM_AT.s),
    ...place(PLATE, PLATE_AT.x, PLATE_AT.y, PLATE_AT.s),
    ...extra,
  ]);
}

// ---------------------------------------------------------------------------------------------

test('layers: SIFT recovers the shift and scale of a detailed element drawn alone', async (t) => {
  if (!(await needPy(t))) return;
  const dir = tmpDir(t);
  const ref = refImage(dir);
  const at = { x: 200, y: 80, s: 1.25 }; // drawn bigger and elsewhere, as the image model does
  const layer = draw(path.join(dir, 'emblem.png'), place(emblemShape(), at.x, at.y, at.s));
  const out = path.join(dir, 'aligned', 'emblem.png');

  const res = await layers.alignLayer({ ref, layer, keyColor: 'green', out });
  assert.ok(['sift', 'ecc'].includes(res.method), `method ${res.method}`);
  assert.strictEqual(res.init, 'sift');
  assert.ok(res.inliers >= 15, `inliers ${res.inliers}`);
  assert.ok(Math.abs(res.scale - 0.8) < 0.016, `scale ${res.scale}`);
  assertMaps(res.matrix, at, EMBLEM_AT, [160, 160], 2, 'emblem');
  assert.ok(typeof res.error === 'number' && res.error < 12, `error ${res.error}`);
  assert.ok(res.visiblePixels > 10000);
  assert.deepStrictEqual([res.width, res.height], [W, H]);

  // the aligned layer is written on the reference canvas, transparent outside the emblem
  const img = png.readPng(out);
  assert.deepStrictEqual([img.width, img.height], [W, H]);
  assert.strictEqual(png.pixelAt(img, 5, 5)[3], 0);
  assert.strictEqual(png.pixelAt(img, 400, 280)[3], 0, 'nothing where the plate is');
  assert.strictEqual(png.pixelAt(img, 140, 140)[3], 255);
});

test('layers: a flat single-colour rectangle uses the bbox (outline) fallback', async (t) => {
  if (!(await needPy(t))) return;
  const dir = tmpDir(t);
  const ref = refImage(dir);
  const at = { x: 40, y: 250, s: 0.8 };
  const layer = draw(path.join(dir, 'plate.png'), place(PLATE, at.x, at.y, at.s));

  const res = await layers.alignLayer({ ref, layer, keyColor: 'green' });
  assert.strictEqual(res.method, 'bbox');
  assert.strictEqual(res.init, 'bbox');
  assert.ok(Math.abs(res.scale - 1.25) < 0.03, `scale ${res.scale}`);
  assertMaps(res.matrix, at, PLATE_AT, [200, 100], 2.5, 'plate');
  assert.ok(typeof res.error === 'number' && res.error < 5, `error ${res.error}`);
});

test('layers: magenta keys, already keyed inputs and a clearly wrong layer', async (t) => {
  if (!(await needPy(t))) return;
  const dir = tmpDir(t);
  // the reference is already keyed (transparent background): it is used as it is
  const refRaw = refImage(dir);
  const refKeyed = path.join(dir, 'ref-keyed.png');
  await py.runImg('key', { in: refRaw, out: refKeyed, crop: false });
  const at = { x: 150, y: 120, s: 1.1 };
  const layer = draw(path.join(dir, 'plate-m.png'), place(PLATE, at.x, at.y, at.s), '#ff00ff');
  const res = await layers.alignLayer({ ref: refKeyed, layer, keyColor: 'magenta' });
  assert.strictEqual(res.method, 'bbox');
  assert.strictEqual(res.keyColor, 'magenta');
  assert.strictEqual(res.refKeyColor, null, 'an already keyed reference is not keyed again');
  assertMaps(res.matrix, at, PLATE_AT, [200, 100], 2.5, 'magenta plate');
  const rounded = (m) => m.map((r) => r.map((v) => v.toFixed(2)));

  // refKeyed as a path: the raw ref names the job, the keyed one is used for alignment
  const res2 = await layers.alignLayer({ ref: refRaw, refKeyed, layer, keyColor: 'magenta' });
  assert.deepStrictEqual(rounded(res2.matrix), rounded(res.matrix));

  // raw green reference + raw magenta layer with no colours given: both are detected
  const res3 = await layers.alignLayer({ ref: refRaw, layer });
  assert.deepStrictEqual([res3.keyColor, res3.refKeyColor], ['magenta', 'green']);
  assertMaps(res3.matrix, at, PLATE_AT, [200, 100], 2.5, 'detected colours');

  // a blue square that is not in the reference: big error, so it should be redrawn
  const wrong = draw(path.join(dir, 'wrong.png'), [{ x: 100, y: 100, w: 120, h: 120, color: '#1060ff' }]);
  const bad = await layers.alignLayer({ ref: refRaw, layer: wrong });
  assert.ok(bad.error === null || bad.error > 40, `error ${bad.error}`);

  await assert.rejects(layers.alignLayer({ ref: refRaw, layer: draw(path.join(dir, 'empty.png'), []) }), /empty after keying/);
  await assert.rejects(layers.alignLayer({ ref: refRaw, layer, keyColor: 'blue' }), /bad keyColor/);
  await assert.rejects(layers.alignLayer({ ref: refRaw, layer, refKeyColor: 'red' }), /bad refKeyColor/);
  await assert.rejects(layers.alignLayer({ ref: refRaw }), /missing 'layer'/);
});

test('layers: PSD round-trip with 2 groups, 3 layers and a hidden reference', async (t) => {
  if (!(await needPy(t))) return;
  const dir = tmpDir(t);
  // the approved image: a title block drawn over the plate (so the plate is partly hidden)
  const TITLE = emblemShape(21).map((q) => ({ ...q, w: q.w * 0.8, h: q.h * 0.3, x: q.x * 0.8, y: q.y * 0.3 }));
  const TITLE_AT = { x: 366, y: 252, s: 1 };
  const ref = refImage(dir, place(TITLE, TITLE_AT.x, TITLE_AT.y, TITLE_AT.s));

  const plate = draw(path.join(dir, 'plate.png'), place(PLATE, 60, 40, 1.5));
  const emblem = draw(path.join(dir, 'emblem.png'), place(emblemShape(), 300, 150, 0.9));
  const titleRaw = draw(path.join(dir, 'title-raw.png'), place(TITLE, 100, 100, 1.6));
  const title = path.join(dir, 'title.png'); // already keyed and cropped, as stored on the board
  await py.runImg('key', { in: titleRaw, out: title });

  const out = path.join(dir, 'export', 'logo layered.psd');
  const composite = path.join(dir, 'export', 'composite.png');
  const res = await layers.buildPsd({
    ref,
    out,
    composite,
    alignedDir: path.join(dir, 'aligned'),
    layers: [
      { path: plate, name: 'Plate (empty)', group: 'Main plate' },
      { path: title, name: 'Başlık ÇÖĞÜŞİ', group: 'Main plate' },
      { path: emblem, name: 'Emblem', group: 'Top art' },
    ],
  });
  assert.strictEqual(res.out, out);
  assert.deepStrictEqual([res.width, res.height], [W, H]);
  assert.deepStrictEqual(res.groups, ['Main plate', 'Top art']);
  assert.deepStrictEqual(res.layers.map((l) => l.name), ['Plate (empty)', 'Başlık ÇÖĞÜŞİ', 'Emblem']);
  assert.strictEqual(res.layers[0].method, 'bbox');
  assert.notStrictEqual(res.layers[2].method, 'bbox');
  for (const l of res.layers) {
    assert.ok(typeof l.error === 'number' && l.error < 15, `${l.name} error ${l.error}`);
    assert.ok(fs.existsSync(l.aligned));
  }
  assertMaps(res.layers[2].matrix, { x: 300, y: 150, s: 0.9 }, EMBLEM_AT, [160, 160], 2, 'emblem in psd');
  assert.ok(res.layers[0].visiblePixels < 20000 - 4000, 'the title above hides part of the plate');
  assert.deepStrictEqual(layers.worstLayer(res).name, res.layers.reduce((a, b) => (b.error > a.error ? b : a)).name);
  assert.deepStrictEqual(png.pngSize(composite), { width: W, height: H });
  assert.deepStrictEqual(fs.readdirSync(path.dirname(out)).sort(), ['composite.png', 'logo layered.psd'], 'no temp files left');

  const info = await layers.inspectPsd(out);
  assert.deepStrictEqual([info.width, info.height], [W, H]);
  assert.strictEqual(info.layerCount, 6);
  const tree = info.tree;
  assert.deepStrictEqual(tree.map((n) => [n.name, n.kind, n.visible]), [
    ['reference', 'pixel', false],
    ['Main plate', 'group', true],
    ['Top art', 'group', true],
  ]);
  assert.deepStrictEqual(tree[0].bbox, [0, 0, W, H]);
  assert.deepStrictEqual(tree[1].children.map((n) => [n.name, n.kind, n.visible]), [
    ['Plate (empty)', 'pixel', true],
    ['Başlık ÇÖĞÜŞİ', 'pixel', true],
  ]);
  assert.deepStrictEqual(tree[2].children.map((n) => n.name), ['Emblem']);
  // the plate layer sits where the plate is in the approved image
  const pb = tree[1].children[0].bbox;
  assert.ok(Math.abs(pb[0] - 330) <= 3 && Math.abs(pb[1] - 230) <= 3 && Math.abs(pb[2] - 530) <= 3 && Math.abs(pb[3] - 330) <= 3, `plate bbox ${pb}`);
  const eb = tree[2].children[0].bbox;
  assert.ok(Math.abs(eb[0] - 60) <= 3 && Math.abs(eb[1] - 60) <= 3 && Math.abs(eb[2] - 220) <= 3 && Math.abs(eb[3] - 220) <= 3, `emblem bbox ${eb}`);
});

test('layers: psd without alignment keeps layers in place; bad requests are rejected', async (t) => {
  if (!(await needPy(t))) return;
  const dir = tmpDir(t);
  const ref = refImage(dir);
  const plate = draw(path.join(dir, 'plate.png'), place(PLATE, PLATE_AT.x, PLATE_AT.y, 1));
  const out = path.join(dir, 'flat.psd');
  const res = await layers.buildPsd({ ref, out, align: false, referenceName: 'approved', layers: [{ path: plate, name: 'Plate' }] });
  assert.strictEqual(res.layers[0].method, 'none');
  assert.ok(res.layers[0].error < 1, `error ${res.layers[0].error}`);
  const info = await layers.inspectPsd(out);
  assert.deepStrictEqual(info.tree.map((n) => [n.name, n.kind, n.visible]), [['approved', 'pixel', false], ['Plate', 'pixel', true]]);
  assert.deepStrictEqual(info.tree[1].bbox, [330, 230, 530, 330]);

  await assert.rejects(layers.buildPsd({ ref, out, layers: [] }), /non-empty 'layers'/);
  await assert.rejects(layers.buildPsd({ ref, out, layers: [{ name: 'x' }] }), /has no 'path'/);
  await assert.rejects(layers.inspectPsd(path.join(dir, 'nope.psd')), /psd not found/);
});
