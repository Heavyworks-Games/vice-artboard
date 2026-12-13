'use strict';
// Flatten tones (py/artboard_flatten.py + lib/flatten.js): noisy fixtures must come out with an
// exact number of colours, tone PSDs must have one group per element and one layer per tone, and
// the service runs it as a background job with progress and a 'flatten-done' event. Needs Python
// with numpy, Pillow, opencv-python, psd-tools and scipy; skips cleanly without them.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { Artboard } = require('../lib/artboard');
const { cleanFlattenParams, FLATTEN_DEFAULTS, defaultFlattenApi } = require('../lib/flatten');
const { checkDeps, installLine, runPy } = require('../lib/py');
const { inspectPsd } = require('../lib/layers');
const png = require('../lib/png');

const NEEDED = ['numpy', 'Pillow', 'opencv-python', 'psd-tools', 'scipy'];
let depsPromise = null;
async function needPy(t) {
  if (!depsPromise) depsPromise = checkDeps();
  const d = await depsPromise;
  if (!d.python) {
    t.skip(`Python 3 not found: ${d.error || ''}`);
    return false;
  }
  const missing = NEEDED.filter((p) => d.missing.includes(p));
  if (missing.length) {
    t.skip(`missing Python packages: ${missing.join(', ')} (${installLine(missing)})`);
    return false;
  }
  return true;
}

function tmpDir(t, prefix = 'artboard-flatten-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* a killed process may still hold a file on Windows */
    }
  });
  return dir;
}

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

function hexRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * A transparent w x h PNG with flat rects plus noise on every pixel (about +-`noise` per
 * channel, like an AI image's "flat" faces), so it holds thousands of distinct colours.
 */
function noisyPng(file, w, h, rects, { noise = 6, seed = 1 } = {}) {
  const r = rng(seed);
  const data = Buffer.alloc(w * h * 4);
  for (const q of rects) {
    const c = hexRgb(q.color);
    for (let y = q.y; y < q.y + q.h; y++) {
      for (let x = q.x; x < q.x + q.w; x++) {
        const i = (y * w + x) * 4;
        c.forEach((v, k) => {
          data[i + k] = v;
        });
        data[i + 3] = 255;
      }
    }
  }
  for (let i = 0; i < w * h; i++) {
    if (!data[i * 4 + 3]) continue;
    for (let k = 0; k < 3; k++) {
      const n = (r() + r() + r() - 1.5) * noise * 1.4; // roughly Gaussian
      data[i * 4 + k] = Math.max(0, Math.min(255, Math.round(data[i * 4 + k] + n)));
    }
  }
  fs.writeFileSync(file, png.encodePng(w, h, data));
  return file;
}

/** Distinct RGB colours among the visible pixels of a PNG. */
function colorsOf(file) {
  const { width, height, data } = png.readPng(file);
  const set = new Set();
  for (let i = 0; i < width * height; i++) {
    if (data[i * 4 + 3] > 0) set.add((data[i * 4] << 16) | (data[i * 4 + 1] << 8) | data[i * 4 + 2]);
  }
  return set.size;
}

// three faces, far apart in colour, plus a 3x3 speck of a fourth colour inside the red one
const FACES = [
  { x: 6, y: 6, w: 34, h: 52, color: '#c83c32' },
  { x: 44, y: 6, w: 46, h: 52, color: '#3c78c8' },
  { x: 50, y: 20, w: 30, h: 20, color: '#e6c850' },
  { x: 15, y: 30, w: 3, h: 3, color: '#14dc1e' },
];

// ------------------------------------------------------------------ pure

test('cleanFlattenParams: defaults, rounding and limits', () => {
  assert.deepStrictEqual(cleanFlattenParams(true), FLATTEN_DEFAULTS);
  assert.deepStrictEqual(cleanFlattenParams({}), { k: 16, merge: 9, scale: 2, speck: 60 });
  assert.deepStrictEqual(cleanFlattenParams({ k: '8', merge: 12.34, scale: 1 }), { k: 8, merge: 12.3, scale: 1, speck: 60 });
  assert.throws(() => cleanFlattenParams({ k: 1 }), /k must be between 2 and 32/);
  assert.throws(() => cleanFlattenParams({ scale: 5 }), /scale must be between 1 and 4/);
  assert.throws(() => cleanFlattenParams({ merge: 'x' }), /merge must be/);
});

test('runPy passes @progress lines to onProgress and keeps them out of errors', async (t) => {
  if (!(await needPy(t))) return;
  const dir = tmpDir(t);
  const script = path.join(dir, 'prog.py');
  fs.writeFileSync(
    script,
    [
      'import sys',
      'for i in range(3):',
      '    sys.stderr.write(\'@progress {"done": %d, "total": 3, "text": "step"}\\n\' % (i + 1))',
      'if sys.argv[1] == "fail":',
      '    sys.stderr.write("fail: broken\\n"); sys.exit(1)',
      'print(\'{"ok": true}\')',
    ].join('\n')
  );
  const seen = [];
  const res = await runPy(script, 'ok', {}, { onProgress: (p) => seen.push(p.done) });
  assert.deepStrictEqual(res, { ok: true });
  assert.deepStrictEqual(seen, [1, 2, 3]);
  await assert.rejects(runPy(script, 'fail', {}, { onProgress: () => {} }), (err) => err.message === 'fail: broken');
  await assert.rejects(runPy(script, 'fail', {}), (err) => err.message === 'fail: broken');
});

// ------------------------------------------------------------------ python helper

test('flatten: a noisy fixture comes out with exactly 3 colours, specks folded, tones dark to light', async (t) => {
  if (!(await needPy(t))) return;
  const dir = tmpDir(t);
  const src = noisyPng(path.join(dir, 'noisy.png'), 96, 64, FACES);
  assert.ok(colorsOf(src) > 1000, `fixture is noisy (${colorsOf(src)} colours)`);
  const seen = [];
  const out = path.join(dir, 'flat.png');
  const res = await defaultFlattenApi.flatten({ in: src, out, k: 8, scale: 1 }, { onProgress: (p) => seen.push(p) });
  assert.strictEqual(res.colors, 3);
  assert.strictEqual(colorsOf(out), 3);
  assert.deepStrictEqual([res.width, res.height], [96, 64]);
  assert.strictEqual(res.tones.length, 3);
  assert.deepStrictEqual(res.tones.map((x) => x.shade), ['dark', 'mid', 'light']);
  for (const tone of res.tones) assert.match(tone.name, /^(dark|mid|light) #[0-9a-f]{6}$/);
  const L = res.tones.map((x) => x.L);
  assert.deepStrictEqual([...L].sort((a, b) => a - b), L, 'sorted dark to light');
  // each tone is close to the colour of its face; the green speck is gone
  const near = (hex, want) => hexRgb(hex).every((v, i) => Math.abs(v - hexRgb(want)[i]) <= 6);
  for (const want of ['#c83c32', '#3c78c8', '#e6c850']) assert.ok(res.tones.some((x) => near(x.hex, want)), `a tone near ${want}`);
  // the original alpha is kept: the transparent border stays transparent
  const { data } = png.readPng(out);
  assert.strictEqual(data[3], 0);
  assert.strictEqual(data[(10 * 96 + 10) * 4 + 3], 255);
  assert.ok(seen.length >= 6 && seen[seen.length - 1].done === seen[seen.length - 1].total, 'progress reached the end');

  // K bounds the number of tones; at 2x every pixel is still one of exactly K colours
  const res2 = await defaultFlattenApi.flatten({ in: src, out: path.join(dir, 'flat2.png'), k: 2, scale: 2, speck: 0 });
  assert.strictEqual(res2.colors, 2);
  assert.strictEqual(colorsOf(path.join(dir, 'flat2.png')), 2);
  assert.deepStrictEqual([res2.width, res2.height], [192, 128]);

  await assert.rejects(defaultFlattenApi.flatten({ in: src, out, k: 99 }), /'k' must be between/);
});

test('psd: one group per element, one layer per tone, a hidden reference layer', async (t) => {
  if (!(await needPy(t))) return;
  const dir = tmpDir(t);
  const back = noisyPng(path.join(dir, 'back.png'), 80, 60, [{ x: 0, y: 30, w: 80, h: 30, color: '#3c78c8' }, { x: 0, y: 0, w: 80, h: 30, color: '#e6c850' }], { seed: 2 });
  const top = noisyPng(path.join(dir, 'top.png'), 80, 60, [{ x: 20, y: 15, w: 40, h: 30, color: '#c83c32' }], { seed: 3 });
  const out = path.join(dir, 'tones.psd');
  const composite = path.join(dir, 'flat.png');
  const res = await defaultFlattenApi.psd({
    layers: [{ path: back, name: 'Gökyüzü' }, { path: top, name: 'Plate', group: 'Main' }],
    out,
    reference: back,
    composite,
    flatDir: path.join(dir, 'flat'),
    k: 6,
    scale: 1,
  });
  assert.deepStrictEqual([res.width, res.height], [80, 60]);
  assert.deepStrictEqual(res.layers.map((l) => [l.name, l.colors]), [['Gökyüzü', 2], ['Plate', 1]]);
  assert.strictEqual(colorsOf(res.layers[0].flat), 2);
  assert.strictEqual(colorsOf(composite), 3); // hard edges at scale 1: no blended overlap colours
  const tree = (await inspectPsd(out)).tree;
  assert.deepStrictEqual(tree.map((n) => [n.name, n.kind, n.visible]), [
    ['reference', 'pixel', false],
    ['Gökyüzü', 'group', true],
    ['Main', 'group', true],
  ]);
  assert.deepStrictEqual(tree[1].children.map((c) => c.name), res.layers[0].tones.map((x) => x.name));
  for (const c of tree[1].children) assert.match(c.name, /^(dark|mid|light) #[0-9a-f]{6}$/);
  assert.deepStrictEqual(tree[2].children.map((c) => [c.name, c.kind]), [['Plate', 'group']]);
  assert.strictEqual(tree[2].children[0].children.length, 1);
});

// ------------------------------------------------------------------ service

function setupService(t) {
  const project = tmpDir(t, 'artboard-flatten-svc-');
  const ab = new Artboard({ settings: () => ({}), saveDelay: 10, changeDelay: 5 });
  const board = ab.openBoard({ project, name: 'Flatten Test' });
  t.after(() => ab.shutdown({ timeoutMs: 3000 }));
  return { project, ab, board };
}

/** An image node whose keyed PNG is a noisy fixture (no image model involved). */
function noisyImage(board) {
  const node = board.addNode('image', { status: 'new', keyColor: 'green', width: 96, height: 64 });
  const dir = board.nodeDir(node.id);
  fs.mkdirSync(dir, { recursive: true });
  const file = noisyPng(path.join(dir, 'keyed.png'), 96, 64, FACES);
  return board.updateNode(node.id, { keyed: board.rel(file), raw: board.rel(file) });
}

test('service: flatten runs in the background, reports progress and a flatten-done event, exports a PSD', async (t) => {
  if (!(await needPy(t))) return;
  const { project, ab, board } = setupService(t);
  const img = noisyImage(board);
  assert.throws(() => ab.flatten(board, img.id, { k: 50 }), /k must be between/);
  assert.strictEqual(board.nodes('transform').length, 0, 'bad input adds no node');

  const res = ab.flatten(board, img.id, { k: 8, scale: 1 });
  assert.strictEqual(res.node.status, 'running', 'returns at once');
  assert.strictEqual(res.node.op, 'flatten');
  assert.match(res.waitCommand, /wait\.js/);
  assert.deepStrictEqual(board.parentsOf(res.node.id, 'derive').map((n) => n.id), [img.id]);

  const w = await ab.wait(board, { since: res.seq, waitMs: 120000 });
  const ev = w.events.find((e) => e.kind === 'flatten-done');
  assert.ok(ev, JSON.stringify(w.events));
  assert.match(ev.text, /1 group\(s\), 3 flat tone layer\(s\)/);
  await res.promise;
  const node = board.get(res.node.id);
  assert.strictEqual(node.status, 'done');
  assert.strictEqual(node.progress, null);
  assert.strictEqual(node.colors, 3);
  assert.strictEqual(node.tones, 3);
  assert.ok(fs.existsSync(board.abs(node.psd)));
  assert.strictEqual(colorsOf(board.abs(node.file)), 3);
  assert.ok(node.thumb && fs.existsSync(board.abs(node.thumb)));

  // the image's PSD export finds the tone PSD; its PNG export is still the keyed image
  const exp = await ab.export(board, [img.id], { format: 'psd', dir: 'out' });
  assert.ok(exp.files[0].file.startsWith(path.join(project, 'out')));
  assert.ok(exp.files[0].file.endsWith('.psd'));
  // a flat node cannot be flattened again; a sheet is refused
  assert.throws(() => ab.flatten(board, node.id), /already flat/);

  // bin/wait.js wakes on it too
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'wait.js'), board.dir, String(res.seq), '5'], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /flatten-done/);

  // an interrupted run (Vice stopped) runs again with the same settings
  board.updateNode(node.id, { status: 'interrupted' });
  const again = ab.rerunFlatten(board, node.id);
  assert.strictEqual(again.node.status, 'running');
  assert.throws(() => ab.rerunFlatten(board, node.id), /already running/);
  await again.promise;
  assert.strictEqual(board.get(node.id).status, 'done');
});

test('service: cancelling a flatten leaves it failed (cancelled); the transform op starts it too', async (t) => {
  if (!(await needPy(t))) return;
  const { ab, board } = setupService(t);
  const img = noisyImage(board);
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  ab.flattenApi = {
    psd: async (req, opts) => {
      opts.onProgress({ done: 1, total: 7, text: 'Plate (1/1): smoothed' });
      await gate;
      throw new Error('psd: killed');
    },
  };
  const res = await ab.transform(board, img.id, { op: 'flatten', k: 4 });
  assert.strictEqual(res.node.op, 'flatten');
  assert.deepStrictEqual(res.node.params, { k: 4, merge: 9, scale: 2, speck: 60 });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepStrictEqual(board.get(res.node.id).progress, { done: 1, total: 7, text: 'Plate (1/1): smoothed' });
  assert.deepStrictEqual(ab.cancelNode(board, res.node.id), [res.node.id]);
  release();
  await res.promise;
  const node = board.get(res.node.id);
  assert.strictEqual(node.status, 'failed');
  assert.strictEqual(node.error, 'cancelled');
  const ev = ab.runner(board).events.find((e) => e.kind === 'flatten-done');
  assert.match(ev.text, /flatten cancelled/);
});
