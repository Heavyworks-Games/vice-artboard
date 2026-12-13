'use strict';

// "Flatten tones": a background Transform (op 'flatten') that cleans the invisible colour noise
// out of AI art and splits each element into one PSD layer per flat tone, through
// py/artboard_flatten.py (ported from reference/flatten_tones.py). After it, each face is ONE
// exact colour, so Magic Wand at tolerance 0 picks it in one click.
//
//   source image / PNG transform  -> flat.png + tones.psd (one group, one layer per tone)
//   source layers node (built PSD) -> tones.psd with one group per element (its aligned layer,
//                                     in the PSD's order and groups) + flat.png (composite)
//
// Both PSDs get a hidden 'reference' layer (the approved / source image). Tone layers are named
// "dark|mid|light #rrggbb", dark to light. The run takes seconds to minutes (at scale 2 a
// 3072x2048 layer set is big), so it runs in the background: the node shows progress
// {done, total, text}, and a 'flatten-done' event (events.jsonl) wakes artboard_wait and
// bin/wait.js. A failed or interrupted run keeps its node; rerun() starts it again.

const path = require('path');
const fs = require('fs');
const { runPy } = require('./py');
const { waitCommand } = require('./jobs');

const FLATTEN_SCRIPT = 'artboard_flatten.py';
const FLATTEN_TIMEOUT_MS = 60 * 60 * 1000;
/** Defaults and limits, as in py/artboard_flatten.py (DEFAULTS / LIMITS). */
const FLATTEN_DEFAULTS = { k: 16, merge: 9, scale: 2, speck: 60 };
const FLATTEN_LIMITS = { k: [2, 32], merge: [0, 50], scale: [1, 4], speck: [0, 100000] };

function firstLine(err) {
  return String((err && err.message) || err)
    .split('\n')[0]
    .replace(/^(flatten|psd): /, '');
}

/**
 * Flatten settings from a request: {k, merge, scale, speck}; `true` or {} means the defaults.
 * Throws on a value out of range.
 */
function cleanFlattenParams(o) {
  const src = o && typeof o === 'object' ? o : {};
  const p = {};
  for (const [key, def] of Object.entries(FLATTEN_DEFAULTS)) {
    const raw = src[key];
    const v = raw == null || raw === '' ? def : Number(raw);
    const [lo, hi] = FLATTEN_LIMITS[key];
    if (!Number.isFinite(v) || v < lo || v > hi) throw new Error(`flatten ${key} must be between ${lo} and ${hi}`);
    p[key] = key === 'merge' ? Math.round(v * 10) / 10 : Math.round(v);
  }
  return p;
}

function key(board, nodeId) {
  return `${board.dir}\0${nodeId}`;
}

/** What a flatten of `src` reads: {kind: 'single'|'layers', req (paths absolute)}. Throws. */
function inputsOf(ab, board, src) {
  if (src.type === 'layers') {
    if (!src.psd) throw new Error(`${src.id} has no PSD yet: flatten runs on its aligned layers once the PSD is built`);
    const built = (src.report || []).filter((r) => !r.missing && r.aligned);
    if (!built.length) throw new Error(`${src.id} has no aligned layers to flatten (rebuild its PSD first)`);
    const layers = built.map((r) => ({ path: board.abs(r.aligned), name: r.name, group: r.group || undefined }));
    for (const l of layers) if (!fs.existsSync(l.path)) throw new Error(`${src.id}: aligned layer missing: ${l.path} (rebuild its PSD)`);
    const img = board.get(src.imageId);
    const ref = img && (img.keyed || img.raw);
    return {
      kind: 'layers',
      layers,
      reference: ref ? board.abs(ref) : null,
      referenceKeyColor: img && !img.keyed ? img.keyColor : undefined,
    };
  }
  let file = null;
  let keyColor;
  if (src.type === 'image') {
    file = src.keyed || src.raw;
    if (!src.keyed) keyColor = src.keyColor;
  } else if (src.type === 'transform') {
    if (src.op === 'flatten') throw new Error(`${src.id} is already flat`);
    file = src.file || (src.outputs || []).find((p) => /\.png$/i.test(String(p))) || null;
  } else if (src.type === 'sheet' || src.type === 'reference') {
    throw new Error(`flatten works on an image, a PNG transform or a layers node, not a ${src.type}`);
  }
  if (!file) throw new Error(`${src.id} has no PNG to flatten`);
  const abs = board.abs(file);
  if (!fs.existsSync(abs)) throw new Error(`${src.id}: file missing: ${abs}`);
  return { kind: 'single', file: abs, keyColor, name: src.title || src.id };
}

function paramsText(p) {
  return `K ${p.k}, merge ${p.merge} dE, x${p.scale}${p.speck !== FLATTEN_DEFAULTS.speck ? `, specks < ${p.speck} px` : ''}`;
}

/**
 * Starts flattening `sourceId` in the background and returns at once.
 * @param {import('./artboard').Artboard} ab
 * @param {{k?, merge?, scale?, speck?, title?: string}} o
 * @returns {{node, seq, waitCommand, promise}} promise resolves to the node when the run ends
 */
function startFlatten(ab, b, sourceId, o = {}) {
  const board = ab.board(b);
  const src = board.need(sourceId);
  const params = cleanFlattenParams(o);
  inputsOf(ab, board, src); // bad input adds nothing to the board
  const node = board.addNode(
    'transform',
    {
      op: 'flatten',
      params,
      sourceId,
      input: src.type === 'layers' ? src.psd : null,
      outputs: [],
      title: String(o.title || '').trim() || `Flatten tones: ${sourceId}`,
      round: Number.isInteger(src.round) ? src.round : undefined,
      status: 'queued',
    },
    { parents: [{ id: sourceId, kind: 'derive' }] }
  );
  return run(ab, board, node.id);
}

/** Runs a flatten node (again) with its stored params. */
function rerunFlatten(ab, b, nodeId) {
  const board = ab.board(b);
  const node = board.need(nodeId);
  if (node.type !== 'transform' || node.op !== 'flatten') throw new Error(`${nodeId} is not a flatten node`);
  if (ab.flattens.has(key(board, nodeId))) throw new Error(`${nodeId} is already running`);
  inputsOf(ab, board, board.need(node.sourceId));
  return run(ab, board, nodeId);
}

function run(ab, board, nodeId) {
  const runner = ab.runner(board);
  const seq = runner.seq;
  const entry = { child: null, cancelled: false, dir: board.dir, promise: null };
  ab.flattens.set(key(board, nodeId), entry);
  board.updateNode(nodeId, { status: 'running', error: null, progress: { done: 0, total: 1, text: 'starting' }, startedAt: Date.now(), endedAt: null });
  entry.promise = execute(ab, board, nodeId, entry)
    .catch((err) => {
      ab.log(`artboard: flatten ${nodeId} crashed: ${err.stack || err.message}`);
      return board.get(nodeId);
    })
    .finally(() => ab.flattens.delete(key(board, nodeId)));
  ab.log(`artboard: ${nodeId} flattening ${board.get(nodeId).sourceId} (${paramsText(board.get(nodeId).params)})`);
  return { node: board.get(nodeId), seq, waitCommand: waitCommand(board.dir, seq), promise: entry.promise };
}

async function execute(ab, board, nodeId, entry) {
  const runner = ab.runner(board);
  const seqBefore = runner.seq;
  let node = board.get(nodeId);
  const src = board.get(node.sourceId);
  const dir = board.nodeDir(nodeId);
  const flatPng = path.join(dir, 'flat.png');
  const psdOut = path.join(dir, 'tones.psd');
  const t0 = Date.now();
  let lastProgress = 0;
  const opts = {
    settings: ab.getSettings(),
    timeoutMs: FLATTEN_TIMEOUT_MS,
    onSpawn: (child) => {
      entry.child = child;
      if (entry.cancelled) child.kill();
    },
    onProgress: (p) => {
      const now = Date.now();
      if (now - lastProgress < 300 && p.done < p.total) return; // the board saves at most ~3x a second
      lastProgress = now;
      if (board.get(nodeId)) board.updateNode(nodeId, { progress: { done: p.done, total: p.total, text: String(p.text || '') } });
    },
  };
  const fail = (message) => {
    if (entry.interrupted || !board.get(nodeId)) return board.get(nodeId) || null;
    const reason = entry.cancelled ? 'cancelled' : message;
    const updated = board.updateNode(nodeId, { status: 'failed', error: reason, progress: null, endedAt: Date.now(), ms: Date.now() - t0 });
    runner.event('flatten-done', { id: null, nodeId }, null, `${nodeId}: flatten ${entry.cancelled ? 'cancelled' : `failed: ${reason}`}`, { seqBefore, failed: true });
    return updated;
  };
  if (!src) return fail(`the source ${node.sourceId} is gone`);
  let input;
  try {
    input = inputsOf(ab, board, src);
  } catch (err) {
    return fail(firstLine(err));
  }
  const p = node.params;
  let res;
  try {
    if (input.kind === 'layers') {
      res = await ab.flattenApi.psd(
        {
          layers: input.layers,
          out: psdOut,
          reference: input.reference || undefined,
          referenceKeyColor: input.referenceKeyColor,
          composite: flatPng,
          flatDir: path.join(dir, 'flat'),
          ...p,
        },
        opts
      );
    } else {
      // one image: the flat PNG first, then its tone PSD (one group) built from that flat PNG
      res = await ab.flattenApi.psd(
        { layers: [{ path: input.file, name: input.name, keyColor: input.keyColor }], out: psdOut, reference: input.file, referenceKeyColor: input.keyColor, composite: flatPng, ...p },
        opts
      );
    }
  } catch (err) {
    return fail(firstLine(err));
  }
  if (entry.cancelled || entry.interrupted) return fail('cancelled');
  let thumb = null;
  try {
    const out = path.join(dir, 'thumb.png');
    await ab.img('thumb', { in: flatPng, out, size: 256 }, { timeoutMs: 60000 });
    thumb = board.rel(out);
  } catch {
    /* the PSD is what matters */
  }
  const layers = (res.layers || []).map((l) => ({
    name: l.name,
    group: l.group || null,
    colors: l.colors,
    tones: (l.tones || []).map((t) => ({ name: t.name, hex: t.hex, pixels: t.pixels })),
    flat: l.flat ? board.rel(l.flat) : null,
  }));
  const tones = layers.reduce((n, l) => n + (l.colors || 0), 0);
  node = board.updateNode(nodeId, {
    status: 'done',
    error: null,
    progress: null,
    psd: board.rel(psdOut),
    file: board.rel(flatPng),
    outputs: [board.rel(psdOut), board.rel(flatPng)],
    thumb,
    width: res.width,
    height: res.height,
    layers,
    tones,
    colors: res.colors == null ? null : res.colors,
    endedAt: Date.now(),
    ms: Date.now() - t0,
  });
  const parts = [
    `${nodeId}: tone PSD of ${node.sourceId}, ${layers.length} group(s), ${tones} flat tone layer(s), ${res.width}x${res.height} (${paramsText(p)})`,
    ...layers.map((l) => `${l.name}: ${l.colors} tone(s)`),
  ];
  runner.event('flatten-done', { id: null, nodeId }, null, parts.join(' · '), { seqBefore, psd: board.abs(node.psd), png: board.abs(node.file) });
  ab.log(`artboard: ${parts[0]}`);
  return node;
}

/** Stops a running flatten (its node ends as failed: cancelled). Returns true when one ran. */
function cancelFlatten(ab, b, nodeId) {
  const board = ab.board(b);
  const entry = ab.flattens.get(key(board, nodeId));
  if (!entry) return false;
  entry.cancelled = true;
  if (entry.child) entry.child.kill();
  return true;
}

/** Stops a running flatten for shutdown: the node is left 'interrupted' (rerun starts it again). */
function interruptFlatten(ab, b, nodeId) {
  const board = ab.board(b);
  const entry = ab.flattens.get(key(board, nodeId));
  if (!entry) return false;
  entry.interrupted = true;
  if (board.get(nodeId)) board.updateNode(nodeId, { status: 'interrupted', error: 'Vice stopped while this ran. Run it again.', progress: null });
  if (entry.child) entry.child.kill();
  return true;
}

/** Running flattens of a board (promises). */
function pendingFlattens(ab, board) {
  return [...ab.flattens.values()].filter((e) => e.dir === board.dir).map((e) => e.promise);
}

const defaultFlattenApi = {
  flatten: (req, opts) => runPy(FLATTEN_SCRIPT, 'flatten', req, opts),
  psd: (req, opts) => runPy(FLATTEN_SCRIPT, 'psd', req, opts),
};

module.exports = {
  FLATTEN_SCRIPT,
  FLATTEN_DEFAULTS,
  FLATTEN_LIMITS,
  cleanFlattenParams,
  startFlatten,
  rerunFlatten,
  cancelFlatten,
  interruptFlatten,
  pendingFlattens,
  defaultFlattenApi,
};
