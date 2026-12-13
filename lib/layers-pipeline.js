'use strict';

// Layers -> PSD: the method from reference/layers_align_psd.py, run as a board pipeline.
//
//   1. layers(): a Layers node is linked from the approved image; for each element one image-model
//      job (prompt mode 'layer': draw this element ALONE, complete, including the parts hidden
//      behind others, with the approved image attached) runs through the JobRunner. These jobs
//      have purpose 'layer': their pictures stay on the job and in images/<layers id>/, never as
//      Image nodes in a round.
//   2. When every job of the batch has ended (the runner's 'batch-done'), build(): each element's
//      newest finished drawing is keyed, aligned onto the approved image and stacked into
//      images/<layers id>/layers.psd (named groups in the order given, a hidden 'reference'
//      layer at the bottom) through lib/layers.js, with a composite PNG and a per-layer report.
//      Elements without a drawing are listed as missing (a partial PSD is still built).
//   3. The 'layers-done' event (events.jsonl) carries one short line per layer; layers whose
//      alignment error is high are flagged 'redraw?'. redrawLayer() reruns one element and the
//      PSD is rebuilt when it ends.
//
// The flat approved image is NEVER cut by colour zones (the user rejected that as sloppy).
// Elements are listed bottom to top, like the layers of the PSD.

const path = require('path');
const fs = require('fs');
const { buildPrompt, pickKeyColor } = require('./prompt');
const { waitCommand } = require('./jobs');
const layersPy = require('./layers');
const { cleanFlattenParams } = require('./flatten');

/** A layer whose visible colour error is above this is flagged 'redraw?'. */
const REDRAW_ERROR = 30;
const MAX_ELEMENTS = 24;
const MAGENTA_WORDS = /\b(pink|pinks|magenta|fuchsia|purple|violet|lilac|lavender|mauve)\b/i;

function oneLine(s) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
}

/** Elements as [{name, group, description}]; strings are names. Throws on bad input. */
function cleanElements(list) {
  let items = list;
  if (typeof items === 'string') items = items.split(/\r?\n|;/);
  if (!Array.isArray(items)) throw new Error('layers needs a list of elements');
  const out = [];
  const seen = new Set();
  for (const raw of items) {
    const e = raw && typeof raw === 'object' ? raw : { name: raw };
    const name = oneLine(e.name);
    if (!name) {
      if (typeof raw === 'string' && !raw.trim()) continue;
      throw new Error('every element needs a name');
    }
    const key = name.toLowerCase();
    if (seen.has(key)) throw new Error(`element names must be unique: ${name}`);
    seen.add(key);
    out.push({ name, group: oneLine(e.group) || null, description: oneLine(e.description) || null });
  }
  if (!out.length) throw new Error('layers needs at least one element');
  if (out.length > MAX_ELEMENTS) throw new Error(`too many elements (${out.length}, max ${MAX_ELEMENTS})`);
  return out;
}

/**
 * Key colour for the element drawings, chosen so it is not in the art: magenta by default (as in
 * the hand-run session), green when the art has pink/purple and no green and the approved image
 * was not itself on magenta.
 */
function layerKeyColor(img, brief, elements) {
  const text = elements.map((e) => `${e.name} ${e.description || ''}`).join('\n');
  if (pickKeyColor(brief, text) === 'magenta') return 'magenta';
  const art = [text, brief && brief.goal, brief && brief.palette, ...((brief && brief.must) || [])].filter(Boolean).join('\n');
  if (MAGENTA_WORDS.test(art) && img.keyColor !== 'magenta') return 'green';
  return 'magenta';
}

function short(s, n = 160) {
  const t = oneLine(s);
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

/** Everything an element prompt needs from the approved image. */
function promptBase(board, img) {
  const gen = img.generateId ? board.get(img.generateId) : null;
  const brief = gen ? board.briefOf(gen.id) : null;
  const texts = gen && Array.isArray(gen.texts) && gen.texts.length ? gen.texts : brief && Array.isArray(brief.texts) && brief.texts.length ? brief.texts : undefined;
  const kind = (gen && gen.kind) || (brief && brief.kind) || undefined;
  return { brief, texts, kind };
}

/**
 * The prompt for one element. The brief and the taste memory are left out on purpose: the
 * approved image already follows them, and the element must match it exactly (a brief's
 * "must" list would invite the model to draw more than the one element).
 */
function elementPrompt(board, img, el, keyColor, notes) {
  const { texts, kind } = promptBase(board, img);
  return buildPrompt({
    mode: 'layer',
    userPrompt: notes || '',
    keyColor,
    refs: [{ path: board.abs(img.raw), label: 'the approved image (draw from it)' }],
    element: el.description ? `${el.name}: ${el.description}` : el.name,
    kind,
    texts,
    width: img.width,
    height: img.height,
    fileName: 'out.png',
  });
}

function approvedImage(board, imageId) {
  const img = board.need(imageId);
  if (img.type !== 'image') throw new Error(`${imageId} is a ${img.type}; layers are drawn from an approved image`);
  if (!img.raw || !fs.existsSync(board.abs(img.raw))) throw new Error(`${imageId} has no raw image file`);
  return img;
}

// ------------------------------------------------------------------ start / redraw

/**
 * Starts a layered-PSD run from an approved image: one job per element, in parallel.
 * @param {import('./artboard').Artboard} ab
 * @param {{elements: Array<string|{name, group?, description?}>, keyColor?: string, title?: string,
 *   flatten?: boolean|{k?, merge?, scale?, speck?}}} o
 *   elements bottom to top; group names the PSD group (groups appear in first-use order);
 *   flatten: after each PSD build, also flatten its layers into a tone PSD (lib/flatten.js)
 * @returns {{node, jobIds, seq, waitCommand}}
 */
function startLayers(ab, b, imageId, o = {}) {
  const board = ab.board(b);
  const runner = ab.runner(board);
  const img = approvedImage(board, imageId);
  const elements = cleanElements(o.elements);
  const { brief } = promptBase(board, img);
  const keyColor = o.keyColor || layerKeyColor(img, brief, elements);
  const flatten = o.flatten ? cleanFlattenParams(o.flatten) : null;
  // Every prompt is built before the node exists, so bad input adds nothing to the board.
  const prompts = elements.map((el) => elementPrompt(board, img, el, keyColor, ''));

  const title = oneLine(o.title) || `Layers: ${elements.length} element(s) of ${imageId}`;
  const node = board.addNode(
    'layers',
    {
      title,
      imageId,
      keyColor,
      elements: elements.map((el) => ({ ...el, jobId: null, status: 'queued', thumb: null, error: null })),
      psd: null,
      composite: null,
      report: null,
      missing: [],
      flatten,
      round: Number.isInteger(img.round) ? img.round : undefined,
      status: 'queued',
    },
    { parents: [{ id: imageId, kind: 'layers' }] }
  );
  let started;
  try {
    started = runner.startJobs(
      node.id,
      elements.map((el, i) => ({ prompt: prompts[i], refs: [board.abs(img.raw)], keyColor, purpose: 'layer', element: el.name, group: el.group })),
      { kind: 'layer' }
    );
  } catch (err) {
    board.removeNode(node.id);
    throw err;
  }
  const els = board.get(node.id).elements.map((el, i) => ({ ...el, jobId: started.jobIds[i] }));
  const updated = board.updateNode(node.id, { elements: els, promptSent: prompts[0] });
  ab.log(`artboard: ${node.id} drawing ${elements.length} layer(s) of ${imageId} on ${keyColor}`);
  return { node: updated, jobIds: started.jobIds, seq: started.seq, waitCommand: waitCommand(board.dir, started.seq) };
}

/**
 * Draws one element again (optionally with a new description or notes); the PSD is rebuilt
 * when the job ends. A failed redraw keeps the element's previous drawing.
 * @param {{description?: string, notes?: string, keyColor?: string}} [o]
 */
function redrawLayer(ab, b, layersId, elementName, o = {}) {
  const board = ab.board(b);
  const runner = ab.runner(board);
  const node = board.need(layersId);
  if (node.type !== 'layers') throw new Error(`${layersId} is a ${node.type}, not a layers node`);
  const name = oneLine(elementName).toLowerCase();
  const idx = (node.elements || []).findIndex((e) => e.name.toLowerCase() === name);
  if (idx < 0) throw new Error(`${layersId} has no element "${elementName}" (elements: ${(node.elements || []).map((e) => e.name).join(', ')})`);
  const img = approvedImage(board, node.imageId);
  const el = { ...node.elements[idx] };
  if (o.description != null) el.description = oneLine(o.description) || null;
  const keyColor = o.keyColor || node.keyColor || 'magenta';
  const prompt = elementPrompt(board, img, el, keyColor, oneLine(o.notes));
  const started = runner.startJobs(
    layersId,
    [{ prompt, refs: [board.abs(img.raw)], keyColor, purpose: 'layer', element: el.name, group: el.group, redraw: true }],
    { kind: 'layer' }
  );
  const els = node.elements.map((e, i) => (i === idx ? { ...el, jobId: started.jobIds[0], status: 'queued', error: null } : e));
  const updated = board.updateNode(layersId, { elements: els });
  ab.log(`artboard: ${layersId} redrawing "${el.name}" (${started.jobIds[0]})`);
  return { node: updated, jobIds: started.jobIds, seq: started.seq, waitCommand: waitCommand(board.dir, started.seq) };
}

// ------------------------------------------------------------------ build

/** Jobs of one element of a layers node, oldest first. */
function elementJobs(board, layersId, name) {
  return Object.values(board.state.jobs)
    .filter((j) => j.nodeId === layersId && j.purpose === 'layer' && j.element === name)
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || jobNum(a.id) - jobNum(b.id));
}

function jobNum(id) {
  const m = String(id).match(/(\d+)$/);
  return m ? Number(m[1]) : 0;
}

function fmtError(e) {
  return typeof e === 'number' && Number.isFinite(e) ? e.toFixed(1) : 'n/a';
}

/** One short line per layer for the layers-done event and the tool result. */
function reportLine(r) {
  if (r.missing) return `${r.name}: missing (${short(r.reason, 80)})`;
  return `${r.name}: ${r.method} err ${fmtError(r.error)}${r.redraw ? ' redraw?' : ''}`;
}

/**
 * Builds the PSD from the newest finished drawing of each element. Never throws: a failure is
 * stored on the node (status 'failed', error) and reported with the layers-done event.
 */
async function build(ab, board, layersId) {
  const runner = ab.runner(board);
  let node = board.get(layersId);
  if (!node || node.type !== 'layers') return null;
  const jobsBy = node.elements.map((el) => elementJobs(board, layersId, el.name));
  if (jobsBy.some((jobs) => jobs.some((j) => j.status === 'queued' || j.status === 'running'))) return node; // a later batch-done builds
  const seqBefore = runner.seq;
  const dir = board.nodeDir(layersId);
  const missing = [];
  const notes = [];
  const use = [];
  const elements = node.elements.map((el, i) => {
    const jobs = jobsBy[i];
    const done = jobs.filter((j) => j.status === 'done' && j.raw && fs.existsSync(board.abs(j.raw)));
    const last = jobs[jobs.length - 1];
    const pick = done[done.length - 1];
    if (!pick) {
      const reason = last ? `${last.status}${last.error ? `: ${oneLine(last.error).split('. ')[0]}` : ''}` : 'never drawn';
      missing.push({ name: el.name, reason, jobId: last ? last.id : null });
      return { ...el, status: 'failed', error: reason, file: null };
    }
    if (last && last !== pick) notes.push(`${el.name}: the newest redraw ${last.status}; kept ${pick.id}`);
    use.push({ el, job: pick });
    return { ...el, status: 'done', error: null, file: pick.raw, keyed: pick.keyed || null, thumb: pick.thumb || null, drawnBy: pick.id };
  });
  node = board.updateNode(layersId, { status: 'running', elements, error: null });

  const img = board.get(node.imageId);
  const finish = (patch, text, extra = {}) => {
    const updated = board.updateNode(layersId, patch);
    runner.event('layers-done', { id: null, nodeId: layersId }, null, text, { seqBefore, ...extra });
    ab.log(`artboard: ${text}`);
    return updated;
  };
  if (!img || !img.raw) {
    return finish({ status: 'failed', error: 'the approved image is gone', missing }, `${layersId}: no PSD: the approved image ${node.imageId} is gone`);
  }
  if (!use.length) {
    const text = `${layersId}: no PSD: no element was drawn · ${missing.map(reportLine).join(' · ')}`;
    return finish({ status: 'failed', error: 'no element was drawn', missing, report: missing.map((m) => ({ ...m, missing: true })) }, text, { psd: null, missing: missing.map((m) => m.name) });
  }

  const out = path.join(dir, 'layers.psd');
  const composite = path.join(dir, 'composite.png');
  let todo = use.slice();
  let res = null;
  let lastErr = null;
  while (todo.length) {
    const req = {
      ref: board.abs(img.raw),
      refKeyColor: img.keyColor || 'auto',
      out,
      composite,
      alignedDir: path.join(dir, 'aligned'),
      layers: todo.map((u) => ({ path: board.abs(u.job.raw), name: u.el.name, group: u.el.group || undefined, keyColor: u.job.keyColor || node.keyColor })),
    };
    try {
      res = await ab.layersApi.buildPsd(req, { settings: ab.getSettings() });
      break;
    } catch (err) {
      lastErr = err;
      // One unusable layer (empty after keying, no plausible fit) must not sink the others.
      const m = String(err.message || '').match(/layer '([^']+)': ([^\n]*)/);
      const bad = m && todo.find((u) => u.el.name === m[1]);
      if (!bad) break;
      todo = todo.filter((u) => u !== bad);
      missing.push({ name: bad.el.name, reason: `could not be aligned: ${m[2]}`, jobId: bad.job.id });
    }
  }
  if (!res) {
    const reason = String((lastErr && lastErr.message) || 'no layer could be aligned').split('\n')[0];
    const text = `${layersId}: no PSD: ${short(reason)}${missing.length ? ` · ${missing.map(reportLine).join(' · ')}` : ''}`;
    return finish({ status: 'failed', error: reason, missing }, text, { psd: null, missing: missing.map((m) => m.name) });
  }

  const byName = new Map(res.layers.map((l) => [l.name, l]));
  const report = node.elements.map((el) => {
    const l = byName.get(el.name);
    const miss = missing.find((m) => m.name === el.name);
    if (!l) return { name: el.name, group: el.group || null, missing: true, reason: miss ? miss.reason : 'not built' };
    const error = typeof l.error === 'number' && Number.isFinite(l.error) ? Math.round(l.error * 10) / 10 : null;
    return {
      name: el.name,
      group: el.group || null,
      method: l.method,
      error,
      visiblePixels: l.visiblePixels,
      scale: Math.round(l.scale * 1000) / 1000,
      redraw: !!l.empty || (error != null && error > REDRAW_ERROR),
      aligned: l.aligned ? board.rel(l.aligned) : null,
    };
  });
  let thumb = null;
  try {
    await ab.img('thumb', { in: composite, out: path.join(dir, 'thumb.png'), size: 256 }, { timeoutMs: 60000 });
    thumb = board.rel(path.join(dir, 'thumb.png'));
  } catch {
    /* the PSD is what matters */
  }
  const elementsAfter = board.get(layersId).elements.map((el) => {
    const miss = missing.find((m) => m.name === el.name);
    return miss && el.status === 'done' ? { ...el, status: 'failed', error: miss.reason } : el;
  });
  const built = res.layers.length;
  const parts = [`${layersId}: PSD with ${built}/${node.elements.length} layer(s)`, ...report.map(reportLine)];
  if (notes.length) parts.push(...notes);
  const flagged = report.filter((r) => r.redraw).map((r) => r.name);
  return finish(
    {
      status: 'done',
      psd: board.rel(out),
      composite: board.rel(composite),
      thumb,
      width: res.width,
      height: res.height,
      report,
      missing,
      partial: missing.length > 0,
      elements: elementsAfter,
      builtAt: Date.now(),
      error: null,
    },
    parts.join(' · '),
    { psd: out, missing: missing.map((m) => m.name), redraw: flagged }
  );
}

/**
 * Builds (or rebuilds) a layers node's PSD, one build at a time per node: a request that comes
 * in during a build runs once more after it. Resolves to the node.
 */
function scheduleBuild(ab, b, layersId) {
  const board = ab.board(b);
  const key = `${board.dir}\0${layersId}`;
  const cur = ab.layerBuilds.get(key);
  if (cur) {
    cur.again = true;
    return cur.promise;
  }
  const entry = { again: false, promise: null, dir: board.dir };
  entry.promise = (async () => {
    let node = null;
    try {
      do {
        entry.again = false;
        try {
          node = await build(ab, board, layersId);
          if (!entry.again) maybeFlatten(ab, board, node);
        } catch (err) {
          ab.log(`artboard: building ${layersId} crashed: ${err.stack || err.message}`);
          if (board.get(layersId)) node = board.updateNode(layersId, { status: 'failed', error: err.message });
        }
      } while (entry.again);
    } finally {
      ab.layerBuilds.delete(key);
    }
    return node;
  })();
  ab.layerBuilds.set(key, entry);
  return entry.promise;
}

/**
 * After a successful build of a layers node with the flatten option: starts its tone PSD (a
 * flatten transform child). Runs inside the build entry, so artboard_wait never sees a gap.
 */
function maybeFlatten(ab, board, node) {
  if (!node || node.type !== 'layers' || node.status !== 'done' || !node.flatten || !node.psd) return;
  try {
    const res = ab.flatten(board, node.id, node.flatten);
    ab.log(`artboard: ${node.id} built; flattening tones as ${res.node.id}`);
  } catch (err) {
    ab.log(`artboard: ${node.id}: could not start flattening: ${err.message}`);
  }
}

/** The runner's batch-done listener: a finished layers batch builds the PSD. */
function onBatchDone(ab, board, info) {
  const node = board.get(info.nodeId);
  if (!node || node.type !== 'layers') return;
  scheduleBuild(ab, board, node.id).catch((err) => ab.log(`artboard: ${node.id}: ${err.message}`));
}

/** Pending builds of a board (for shutdown). */
function pendingBuilds(ab, board) {
  return [...ab.layerBuilds.values()].filter((e) => e.dir === board.dir).map((e) => e.promise);
}

const defaultLayersApi = { buildPsd: layersPy.buildPsd, inspectPsd: layersPy.inspectPsd };

module.exports = {
  REDRAW_ERROR,
  cleanElements,
  layerKeyColor,
  startLayers,
  redrawLayer,
  scheduleBuild,
  onBatchDone,
  pendingBuilds,
  reportLine,
  defaultLayersApi,
};
