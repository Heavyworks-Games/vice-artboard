'use strict';

// Thin wrappers over py/artboard_layers.py: align an element layer onto the approved image,
// stack aligned layers into a layered PSD, and read a PSD's layer tree back.
// Paths are absolute; every call resolves to the helper's JSON result (see the script's docs).

const { runPy } = require('./py');

const LAYERS_SCRIPT = 'artboard_layers.py';
// ECC refinement runs at full size; a PSD with many 1536x1024 layers can take minutes.
const ALIGN_TIMEOUT_MS = 180000;
const PSD_TIMEOUT_MS = 900000;

/**
 * Aligns one layer onto the reference.
 * req: { ref, layer, keyColor?, refKeyColor?, refKeyed? (path or boolean), keyed?, out? }
 * Resolves to { matrix (2x3, layer -> reference), method: 'sift'|'ecc'|'bbox', init, refined,
 * inliers, error (mean visible colour error, null when unknown), visiblePixels, scale, dx, dy,
 * width, height, out }.
 */
function alignLayer(req, opts = {}) {
  return runPy(LAYERS_SCRIPT, 'align', req, { timeoutMs: ALIGN_TIMEOUT_MS, ...opts });
}

/**
 * Builds a layered PSD on the reference canvas. Layers are listed bottom to top.
 * req: { ref, out, layers: [{ path, name, group?, keyColor?, keyed? }], align? (default true),
 * keyColor?, refKeyColor?, refKeyed?, referenceName? ('reference'), composite? (PNG path),
 * alignedDir? (writes NN.png per aligned layer) }.
 * Resolves to { out, width, height, groups, layers: [{ name, group, method, error, bbox, ... }] }.
 */
function buildPsd(req, opts = {}) {
  return runPy(LAYERS_SCRIPT, 'psd', req, { timeoutMs: PSD_TIMEOUT_MS, ...opts });
}

/**
 * Reads a PSD's layer tree, bottom to top.
 * Resolves to { width, height, layerCount, tree: [{ name, kind: 'group'|'pixel'|..., visible, bbox, children? }] }.
 */
function inspectPsd(psdPath, opts = {}) {
  return runPy(LAYERS_SCRIPT, 'inspect', { psd: psdPath }, { timeoutMs: 60000, ...opts });
}

/** Worst (highest) known alignment error in a buildPsd result, or null. */
function worstLayer(result) {
  let worst = null;
  for (const l of (result && result.layers) || []) {
    if (typeof l.error === 'number' && (!worst || l.error > worst.error)) worst = l;
  }
  return worst;
}

module.exports = { LAYERS_SCRIPT, alignLayer, buildPsd, inspectPsd, worstLayer };
