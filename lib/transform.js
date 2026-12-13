'use strict';

// Transform nodes: quick image operations on a board node, run inline through
// py/artboard_img.py (seconds, no image model):
//
//   key        re-key the image's RAW picture with another colour      -> keyed-<color>.png
//   vectorize  SVG through vtracer (settings as reference/vectorize_vtracer.py) -> vector.svg
//   resize     resized PNG (width and/or height keep the aspect, or scale) -> resized.png
//   flatten    flat tones in the background (lib/flatten.js): tones.psd + flat.png; returns at
//              once with the running node (a 'flatten-done' event follows)
//
// The source is an image node (key uses its raw, the others its keyed PNG), a transform node
// with a PNG output, or a layers node (its composite). The Transform node is linked from the
// source and holds {op, params, sourceId, outputs[], file (PNG) | svg, thumb}. When the helper
// fails, the node is removed again and the error is thrown (like sheet()).

const path = require('path');
const fs = require('fs');

const OPS = ['key', 'vectorize', 'resize', 'flatten'];
const KEY_COLORS = ['green', 'magenta'];
/** Settings passed through to vectorize (vtracer settings and the preparation steps). */
const VECTOR_KEYS = [
  'mode',
  'hierarchical',
  'color_precision',
  'layer_difference',
  'filter_speckle',
  'corner_threshold',
  'length_threshold',
  'splice_threshold',
  'path_precision',
  'upscale',
  'median',
  'alphaThreshold',
];

function firstLine(err) {
  return String((err && err.message) || err).split('\n')[0];
}

/** The PNG a transform works on (not for 'key', which needs the raw picture). */
function sourcePng(board, node) {
  if (node.type === 'image') return node.keyed || node.raw;
  if (node.type === 'transform') return node.file || (node.outputs || []).find((p) => /\.png$/i.test(String(p))) || null;
  if (node.type === 'layers') return node.composite || null;
  return null;
}

function cleanParams(op, o) {
  if (op === 'key') {
    const color = String(o.color || o.keyColor || '').toLowerCase();
    if (!KEY_COLORS.includes(color)) throw new Error(`key needs a color: green or magenta (got ${o.color || o.keyColor || 'none'})`);
    const p = { color };
    if (o.pad != null) p.pad = Math.max(0, Math.round(Number(o.pad)) || 0);
    if (o.crop === false) p.crop = false;
    return p;
  }
  if (op === 'resize') {
    const p = {};
    for (const k of ['width', 'height', 'scale']) {
      if (o[k] == null || o[k] === '') continue;
      const v = Number(o[k]);
      if (!Number.isFinite(v) || v <= 0) throw new Error(`resize ${k} must be a positive number`);
      p[k] = k === 'scale' ? v : Math.round(v);
    }
    if (!Object.keys(p).length) throw new Error('resize needs width, height or scale');
    if (p.scale && (p.width || p.height)) throw new Error('resize takes either scale or width/height, not both');
    if ((p.width || 0) > 16384 || (p.height || 0) > 16384 || (p.scale || 0) > 16) throw new Error('resize target is too big');
    return p;
  }
  const p = {};
  for (const k of VECTOR_KEYS) if (o[k] != null && o[k] !== '') p[k] = o[k];
  return p;
}

/**
 * Runs a transform on a node and adds a Transform node with its output.
 * @param {import('./artboard').Artboard} ab
 * @param {{op: 'key'|'vectorize'|'resize', title?: string, ...params}} o
 * @returns {Promise<{node: object, file: string}>} file is the absolute output path
 */
async function transform(ab, b, sourceId, o = {}) {
  const board = ab.board(b);
  const src = board.need(sourceId);
  const op = String(o.op || '').toLowerCase();
  if (!OPS.includes(op)) throw new Error(`bad transform op: ${o.op} (${OPS.join(', ')})`);
  if (op === 'flatten') {
    const res = ab.flatten(b, sourceId, o);
    return { node: res.node, file: null, seq: res.seq, waitCommand: res.waitCommand, promise: res.promise };
  }
  const params = cleanParams(op, o);
  let input;
  if (op === 'key') {
    if (src.type !== 'image' || !src.raw) throw new Error(`re-keying works on an image's raw picture; ${sourceId} is a ${src.type}`);
    input = src.raw;
  } else {
    input = sourcePng(board, src);
    if (!input) throw new Error(`${sourceId} has no PNG to ${op}`);
  }
  const inAbs = board.abs(input);
  if (!fs.existsSync(inAbs)) throw new Error(`${sourceId}: file missing: ${inAbs}`);

  const label = op === 'key' ? `Re-key ${params.color}` : op === 'resize' ? `Resize ${params.scale ? `x${params.scale}` : `${params.width || '?'}x${params.height || '?'}`}` : 'Vectorize';
  const node = board.addNode(
    'transform',
    {
      op,
      params,
      sourceId,
      input,
      outputs: [],
      title: String(o.title || '').trim() || `${label}: ${sourceId}`,
      round: Number.isInteger(src.round) ? src.round : undefined,
      status: 'running',
    },
    { parents: [{ id: sourceId, kind: 'derive' }] }
  );
  const dir = board.nodeDir(node.id);
  const patch = { status: 'done', error: null };
  try {
    if (op === 'key') {
      const out = path.join(dir, `keyed-${params.color}.png`);
      const res = await ab.img('key', { in: inAbs, out, ...params }, { timeoutMs: 180000 });
      Object.assign(patch, { file: board.rel(out), outputs: [board.rel(out)], width: res.width, height: res.height, crop: res.crop || null, empty: !!res.empty, keyColor: params.color });
    } else if (op === 'resize') {
      const out = path.join(dir, 'resized.png');
      const res = await ab.img('resize', { in: inAbs, out, ...params }, { timeoutMs: 120000 });
      Object.assign(patch, { file: board.rel(out), outputs: [board.rel(out)], width: res.width, height: res.height });
    } else {
      const out = path.join(dir, 'vector.svg');
      const res = await ab.img('vectorize', { in: inAbs, out, ...params }, { timeoutMs: 600000 });
      Object.assign(patch, { svg: board.rel(out), outputs: [board.rel(out)], bytes: res.bytes, paths: res.paths, width: res.width, height: res.height, thumb: src.thumb || null });
    }
  } catch (err) {
    board.removeNode(node.id);
    throw new Error(`${op} failed: ${firstLine(err)}`);
  }
  if (patch.file) {
    try {
      const thumb = path.join(dir, 'thumb.png');
      await ab.img('thumb', { in: board.abs(patch.file), out: thumb, size: 256 }, { timeoutMs: 60000 });
      patch.thumb = board.rel(thumb);
    } catch {
      patch.thumb = null;
    }
  }
  const updated = board.updateNode(node.id, patch);
  ab.log(`artboard: ${node.id} ${op} of ${sourceId} -> ${updated.outputs[0]}`);
  return { node: updated, file: board.abs(updated.outputs[0]) };
}

module.exports = { transform, sourcePng, OPS, VECTOR_KEYS };
