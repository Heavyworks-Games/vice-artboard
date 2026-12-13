'use strict';
// Layers -> PSD and the Transform operations of the Artboard service, against test/fake-codex.js
// (it draws a different shape per element, read from the prompt). Needs Python with numpy,
// Pillow, opencv-python and psd-tools (vtracer for vectorize); skips cleanly without them.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Artboard } = require('../lib/artboard');
const { cleanElements, layerKeyColor, reportLine } = require('../lib/layers-pipeline');
const { checkDeps, installLine } = require('../lib/py');
const { pngSize } = require('../lib/png');

const FAKE = path.join(__dirname, 'fake-codex.js');
const W = 600;
const H = 400;

let depsPromise = null;
/** Skips the test unless Python has the packages (`vtracer` too when asked). */
async function needPy(t, extra = []) {
  if (!depsPromise) depsPromise = checkDeps();
  const d = await depsPromise;
  if (!d.python) {
    t.skip(`Python 3 not found: ${d.error || ''}`);
    return false;
  }
  const missing = ['numpy', 'Pillow', 'opencv-python', 'psd-tools', ...extra].filter((p) => d.missing.includes(p));
  if (missing.length) {
    t.skip(`missing Python packages: ${missing.join(', ')} (${installLine(missing)})`);
    return false;
  }
  return true;
}

// ------------------------------------------------------------------ fixture shapes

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

// no green and no pink/purple, so both key colours leave the art alone
const PALETTE = ['#e03030', '#f0c020', '#f0f0f0', '#3080e0', '#202020', '#e07020', '#c08060'];

/** A detailed 160x160 emblem (many corners: SIFT finds it). */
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

/** A flat 200x100 plate (no features: the outline fit places it). */
const PLATE = [{ x: 0, y: 0, w: 200, h: 100, color: '#e07020' }];

function place(shape, ox, oy, s) {
  return shape.map((q) => {
    const x0 = Math.round(ox + q.x * s);
    const y0 = Math.round(oy + q.y * s);
    return { x: x0, y: y0, w: Math.round(ox + (q.x + q.w) * s) - x0, h: Math.round(oy + (q.y + q.h) * s) - y0, color: q.color };
  });
}

// the approved image: emblem at (60,60), plate at (330,230); the layers are drawn elsewhere and
// at another size, as the image model does
const APPROVED = [...place(emblemShape(), 60, 60, 1), ...place(PLATE, 330, 230, 1)];
const LAYER_PLATE = place(PLATE, 60, 40, 1.5);
const LAYER_EMBLEM = place(emblemShape(), 300, 150, 0.9);

function setup(t) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'artboard-layers-svc-'));
  const home = path.join(project, 'codex-home');
  fs.mkdirSync(home);
  const env = {
    FAKE_CODEX_MODE: '',
    FAKE_CODEX_SIZE: `${W}x${H}`,
    FAKE_CODEX_RECTS: JSON.stringify(APPROVED),
    FAKE_CODEX_LAYERS: JSON.stringify({ plate: LAYER_PLATE, emblem: LAYER_EMBLEM }),
  };
  const settings = { codex: { command: { bin: process.execPath, args: [FAKE] }, home, env } };
  const ab = new Artboard({ settings: () => settings, saveDelay: 10, changeDelay: 5 });
  const board = ab.openBoard({ project, name: 'Layers Test' });
  t.after(async () => {
    await ab.shutdown({ timeoutMs: 5000 });
    try {
      fs.rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* a killed process may still hold a file on Windows */
    }
  });
  return { project, ab, board, env };
}

async function waitKind(ab, board, since, kind, nodeId, waitMs = 120000) {
  const w = await ab.wait(board, { since, waitMs, kinds: [kind] });
  assert.ok(!w.timedOut, `timed out waiting for ${kind}; events: ${JSON.stringify(w.events)}`);
  const ev = w.events.find((e) => e.kind === kind && (!nodeId || e.node === nodeId));
  assert.ok(ev, `${kind} for ${nodeId}`);
  return ev;
}

/** Generates the approved image (one take) and returns its id. */
async function approvedImage(ab, board) {
  ab.brief(board, { goal: 'A logo for Harbor Lights', kind: 'game logo' });
  const res = ab.generate(board, { prompt: 'Emblem above an orange plate', variants: 1 });
  const ev = await waitKind(ab, board, res.seq, 'generate-done', res.node.id);
  assert.strictEqual(ev.images.length, 1);
  return ev.images[0];
}

// ------------------------------------------------------------------ pure helpers

test('cleanElements and layerKeyColor', () => {
  assert.deepStrictEqual(cleanElements(['Plate', { name: ' Title ', group: 'Main', description: 'the word HARBOR' }]), [
    { name: 'Plate', group: null, description: null },
    { name: 'Title', group: 'Main', description: 'the word HARBOR' },
  ]);
  assert.deepStrictEqual(cleanElements('Sky; City\nCrane').map((e) => e.name), ['Sky', 'City', 'Crane']);
  assert.throws(() => cleanElements([]), /at least one element/);
  assert.throws(() => cleanElements(['A', 'a']), /unique/);
  assert.throws(() => cleanElements([{ group: 'x' }]), /needs a name/);
  const img = { keyColor: 'green' };
  assert.strictEqual(layerKeyColor(img, null, [{ name: 'Plate' }]), 'magenta');
  assert.strictEqual(layerKeyColor(img, null, [{ name: 'Forest', description: 'green trees' }]), 'magenta');
  assert.strictEqual(layerKeyColor(img, { palette: 'pink and navy' }, [{ name: 'Plate' }]), 'green');
  assert.strictEqual(layerKeyColor({ keyColor: 'magenta' }, { palette: 'pink and navy' }, [{ name: 'Plate' }]), 'magenta');
  assert.strictEqual(reportLine({ name: 'Plate', method: 'bbox', error: 41.26, redraw: true }), 'Plate: bbox err 41.3 redraw?');
  assert.strictEqual(reportLine({ name: 'Title', missing: true, reason: 'failed' }), 'Title: missing (failed)');
});

test('bin/wait.js wakes on layers-done', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artboard-wait-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const events = [
    { seq: 1, kind: 'job-done', node: 'layers-1', text: 'job-1 -> layer "Plate"' },
    { seq: 2, kind: 'layers-done', node: 'layers-1', text: 'layers-1: PSD with 2/2 layer(s) · Plate: bbox err 3.1' },
  ];
  fs.writeFileSync(path.join(dir, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const res = require('child_process').spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'wait.js'), dir, '0', '5'], { encoding: 'utf8' });
  assert.strictEqual(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /layers-done layers-1: layers-1: PSD with 2\/2/);
});

// ------------------------------------------------------------------ layers

test('layers: 2 elements -> a PSD with named groups, layers and a hidden reference', async (t) => {
  if (!(await needPy(t))) return;
  const { ab, board } = setup(t);
  const imgId = await approvedImage(ab, board);
  const img = board.get(imgId);
  assert.deepStrictEqual([img.width, img.height], [W, H]);

  assert.throws(() => ab.layers(board, imgId, { elements: [] }), /at least one element/);
  assert.throws(() => ab.layers(board, img.generateId, { elements: ['Plate'] }), /approved image/);
  const before = board.nodes('layers').length;
  assert.strictEqual(before, 0);

  const res = ab.layers(board, imgId, {
    elements: [
      { name: 'Plate', group: 'Main plate', description: 'the empty orange plate' },
      { name: 'Emblem', group: 'Top art' },
    ],
  });
  assert.strictEqual(res.jobIds.length, 2);
  assert.match(res.waitCommand, /wait\.js/);
  const node = board.get(res.node.id);
  assert.strictEqual(node.type, 'layers');
  assert.strictEqual(node.keyColor, 'magenta');
  assert.deepStrictEqual(board.parentsOf(node.id, 'layers').map((n) => n.id), [imgId]);
  const prompt = fs.readFileSync(board.abs(board.job(res.jobIds[0]).promptFile), 'utf8');
  assert.match(prompt, /ONE ELEMENT/);
  assert.match(prompt, /The element: ONLY Plate: the empty orange plate/);
  assert.match(prompt, /COMPLETE/);
  assert.match(prompt, /magenta #FF00FF/);
  assert.strictEqual(node.promptSent, prompt);

  const ev = await waitKind(ab, board, res.seq, 'layers-done', node.id);
  assert.match(ev.text, /PSD with 2\/2 layer\(s\)/);
  assert.match(ev.text, /Plate: bbox err/);
  assert.deepStrictEqual(ev.missing, []);
  // the layer jobs made no Image nodes: only the approved image exists
  assert.deepStrictEqual(board.nodes('image').map((n) => n.id), [imgId]);

  const done = board.get(node.id);
  assert.strictEqual(done.status, 'done');
  assert.strictEqual(done.partial, false);
  assert.ok(fs.existsSync(board.abs(done.psd)));
  assert.deepStrictEqual(pngSize(board.abs(done.composite)), { width: W, height: H });
  assert.deepStrictEqual(done.report.map((r) => [r.name, r.group, r.method === 'bbox']), [
    ['Plate', 'Main plate', true],
    ['Emblem', 'Top art', false],
  ]);
  for (const r of done.report) {
    assert.ok(typeof r.error === 'number' && r.error < 15, `${r.name} error ${r.error}`);
    assert.strictEqual(r.redraw, false);
  }
  assert.ok(done.elements.every((e) => e.status === 'done' && e.thumb && fs.existsSync(board.abs(e.thumb))));

  const info = await ab.inspectLayers(board, node.id);
  assert.deepStrictEqual([info.width, info.height], [W, H]);
  assert.deepStrictEqual(info.tree.map((n) => [n.name, n.kind, n.visible]), [
    ['reference', 'pixel', false],
    ['Main plate', 'group', true],
    ['Top art', 'group', true],
  ]);
  assert.deepStrictEqual(info.tree[1].children.map((n) => n.name), ['Plate']);
  assert.deepStrictEqual(info.tree[2].children.map((n) => n.name), ['Emblem']);
  const pb = info.tree[1].children[0].bbox;
  assert.ok(Math.abs(pb[0] - 330) <= 3 && Math.abs(pb[1] - 230) <= 3 && Math.abs(pb[2] - 530) <= 3, `plate bbox ${pb}`);

  // export: the image's PSD is the layers node's; the layers node exports its composite PNG
  const out = path.join(board.dir, '..', '..', 'out');
  const psd = await ab.export(board, [imgId], { format: 'psd', dir: out });
  assert.strictEqual(fs.statSync(psd.files[0].file).size, fs.statSync(board.abs(done.psd)).size);
  const png = await ab.export(board, [node.id], { format: 'png', dir: out });
  assert.deepStrictEqual(pngSize(png.files[0].file), { width: W, height: H });
});

test('layers: a failing element gives a partial PSD; redrawLayer rebuilds it', async (t) => {
  if (!(await needPy(t))) return;
  const { ab, board, env } = setup(t);
  const imgId = await approvedImage(ab, board);
  env.FAKE_CODEX_LAYERS = JSON.stringify({ plate: 'fail', emblem: LAYER_EMBLEM });
  const res = ab.layers(board, imgId, { elements: [{ name: 'Plate', group: 'Main plate' }, { name: 'Emblem', group: 'Top art' }] });
  const ev = await waitKind(ab, board, res.seq, 'layers-done', res.node.id);
  assert.match(ev.text, /PSD with 1\/2 layer\(s\)/);
  assert.match(ev.text, /Plate: missing \(failed/);
  assert.deepStrictEqual(ev.missing, ['Plate']);
  let node = board.get(res.node.id);
  assert.strictEqual(node.status, 'done');
  assert.strictEqual(node.partial, true);
  assert.deepStrictEqual(node.missing.map((m) => m.name), ['Plate']);
  assert.strictEqual(node.report[0].missing, true);
  assert.strictEqual(node.elements[0].status, 'failed');
  let info = await ab.inspectLayers(board, node.id);
  assert.deepStrictEqual(info.tree.map((n) => n.name), ['reference', 'Top art']);

  assert.throws(() => ab.redrawLayer(board, node.id, 'Nope'), /has no element "Nope"/);
  env.FAKE_CODEX_LAYERS = JSON.stringify({ plate: LAYER_PLATE, emblem: LAYER_EMBLEM });
  const again = ab.redrawLayer(board, node.id, 'plate', { notes: 'keep the plate empty' });
  assert.strictEqual(again.jobIds.length, 1);
  assert.match(fs.readFileSync(board.abs(board.job(again.jobIds[0]).promptFile), 'utf8'), /Notes: keep the plate empty/);
  const ev2 = await waitKind(ab, board, again.seq, 'layers-done', node.id);
  assert.match(ev2.text, /PSD with 2\/2 layer\(s\)/);
  node = board.get(node.id);
  assert.strictEqual(node.partial, false);
  assert.strictEqual(node.elements[0].status, 'done');
  assert.strictEqual(node.elements[0].drawnBy, again.jobIds[0]);
  info = await ab.inspectLayers(board, node.id);
  assert.deepStrictEqual(info.tree.map((n) => n.name), ['reference', 'Main plate', 'Top art']);
  assert.deepStrictEqual(info.tree[1].children.map((n) => n.name), ['Plate']);

  // a failed redraw keeps the previous drawing of that element
  env.FAKE_CODEX_LAYERS = JSON.stringify({ plate: LAYER_PLATE, emblem: 'fail' });
  const bad = ab.redrawLayer(board, node.id, 'Emblem');
  const ev3 = await waitKind(ab, board, bad.seq, 'layers-done', node.id);
  assert.match(ev3.text, /PSD with 2\/2 layer\(s\)/);
  assert.match(ev3.text, /Emblem: the newest redraw failed/);

  // rebuildLayers runs the build again on demand (after a restart, for instance)
  const rebuilt = await ab.rebuildLayers(board, node.id);
  assert.strictEqual(rebuilt.status, 'done');
});

// ------------------------------------------------------------------ transforms

test('transform: re-key, resize and vectorize; export svg vectorizes on demand', async (t) => {
  if (!(await needPy(t, ['vtracer']))) return;
  const { project, ab, board, env } = setup(t);
  const imgId = await approvedImage(ab, board);

  const key = await ab.transform(board, imgId, { op: 'key', color: 'magenta' });
  assert.strictEqual(key.node.type, 'transform');
  assert.strictEqual(key.node.op, 'key');
  assert.deepStrictEqual(board.parentsOf(key.node.id).map((n) => n.id), [imgId]);
  // keying a green-background image on magenta leaves the whole canvas
  assert.deepStrictEqual(pngSize(key.file), { width: W, height: H });

  const small = await ab.transform(board, imgId, { op: 'resize', width: 100 });
  const keyed = board.get(imgId);
  assert.strictEqual(pngSize(small.file).width, 100);
  assert.strictEqual(small.node.height, Math.round((keyed.keyedHeight * 100) / keyed.keyedWidth));
  await assert.rejects(ab.transform(board, imgId, { op: 'resize' }), /width, height or scale/);
  await assert.rejects(ab.transform(board, imgId, { op: 'blur' }), /bad transform op/);
  await assert.rejects(ab.transform(board, imgId, { op: 'key', color: 'blue' }), /green or magenta/);

  const vec = await ab.vectorize(board, imgId, { upscale: 1, filter_speckle: 4 });
  assert.strictEqual(vec.node.op, 'vectorize');
  assert.deepStrictEqual(vec.node.params, { upscale: 1, filter_speckle: 4 });
  assert.match(fs.readFileSync(vec.file, 'utf8'), /<svg[\s\S]*<path/);
  assert.ok(vec.node.paths > 0);

  const out = path.join(project, 'exported');
  const svg = await ab.export(board, [imgId], { format: 'svg', dir: out });
  assert.strictEqual(fs.readFileSync(svg.files[0].file, 'utf8'), fs.readFileSync(vec.file, 'utf8'));

  // an image without an SVG is vectorized by export through the default hook
  env.FAKE_CODEX_RECTS = '';
  const r2 = ab.generate(board, { prompt: 'A small second take', variants: 1 });
  const ev = await waitKind(ab, board, r2.seq, 'generate-done', r2.node.id);
  const img2 = ev.images[0];
  const before = board.nodes('transform').length;
  const svg2 = await ab.export(board, [img2], { format: 'svg', dir: out });
  assert.match(fs.readFileSync(svg2.files[0].file, 'utf8'), /<svg/);
  assert.strictEqual(board.nodes('transform').length, before + 1);
  assert.strictEqual(board.childrenOf(img2).find((n) => n.type === 'transform').op, 'vectorize');
});

test('layers with flatten: the built PSD is flattened into a tone PSD, one group per element', async (t) => {
  if (!(await needPy(t, ['scipy']))) return;
  const { ab, board } = setup(t);
  const imgId = await approvedImage(ab, board);
  assert.throws(() => ab.layers(board, imgId, { elements: ['Plate'], flatten: { k: 1 } }), /k must be between/);
  const res = ab.layers(board, imgId, {
    elements: [{ name: 'Plate', group: 'Main plate' }, { name: 'Emblem' }],
    flatten: { k: 12, scale: 1 },
  });
  assert.deepStrictEqual(board.get(res.node.id).flatten, { k: 12, merge: 9, scale: 1, speck: 60 });
  // flattening before the PSD exists is refused
  assert.throws(() => ab.flatten(board, res.node.id), /no PSD yet/);
  const ev = await waitKind(ab, board, res.seq, 'flatten-done');
  const layers = board.get(res.node.id);
  assert.strictEqual(layers.status, 'done');
  const flat = board.childrenOf(layers.id).find((n) => n.type === 'transform' && n.op === 'flatten');
  assert.ok(flat, 'a flatten child of the layers node');
  assert.strictEqual(ev.node, flat.id);
  assert.strictEqual(flat.status, 'done', flat.error);
  assert.deepStrictEqual(flat.layers.map((l) => [l.name, l.group]), [['Plate', 'Main plate'], ['Emblem', null]]);
  assert.strictEqual(flat.layers[0].colors, 1, 'the flat plate is one tone');
  assert.ok(flat.layers[1].colors >= 3, 'the emblem keeps several tones');
  const tree = (await ab.layersApi.inspectPsd(board.abs(flat.psd))).tree;
  assert.deepStrictEqual(tree.map((n) => n.name), ['reference', 'Main plate', 'Emblem']);
  assert.strictEqual(tree[0].visible, false);
  assert.deepStrictEqual(tree[1].children.map((c) => c.name), ['Plate']);
  assert.strictEqual(tree[2].children.length, flat.layers[1].colors);
  for (const c of tree[2].children) assert.match(c.name, /^(dark|mid|light) #[0-9a-f]{6}$/);
  // the layers node's own PSD export stays the aligned PSD
  assert.strictEqual(ab.psdFor(board, layers), layers.psd);
});
