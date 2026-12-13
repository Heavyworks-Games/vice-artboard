'use strict';

// Builds every prompt Artboard sends to the image model. The wording is ported from the prompts
// that worked in the hand-run Crosshaven logo session (reference/prompts/*.txt), made generic:
//
//   new       new concept                        (new_concept.txt)
//   refine    refine from the attached image     (refine_with_reference.txt)
//   recolor   recolor only, keep shapes exactly  (recolor_only.txt)
//   restyle   change the rendering style only    (restyle_flatter.txt)
//   variants  new variants of the attached image
//   layer     ONE element drawn ALONE, complete  (layer_city_alone.txt, layer_empty_plate.txt)
//
// Lessons baked in: the model cannot make real transparency (it claims to), so every prompt asks
// for a perfectly flat key-colour background that we key out ourselves; the key colour must not
// appear in the art; the model must save exactly one PNG with a given name in the current folder.
//
// The result is multi-line text (sections split by blank lines). Pure functions, no I/O.

const KEY_COLORS = Object.freeze({ green: '#00FF00', magenta: '#FF00FF' });
const MODES = Object.freeze(['new', 'refine', 'recolor', 'restyle', 'variants', 'layer']);
/** Modes that work from an attached image (refs[0] is the image to work from). */
const NEEDS_REF = Object.freeze(['refine', 'recolor', 'restyle', 'variants', 'layer']);
/** Default cap of taste lines per kind (the newest are kept). */
const TASTE_CAP = 12;

const TOOL_LINE = 'Use your built-in image generation tool (not code, not SVG).';

const DEFAULT_RESTYLE =
  'Make it look like a professional hand-made vector game illustration by a graphic designer, not AI-generated: ' +
  'clean bold shapes, a deliberately limited palette, no texture, no grain, no wear, no scratches, ' +
  'no ambient-occlusion soot, no soft airbrushed gradients, no tiny rivets or bolts, no micro detail. ' +
  'SEMI-FLAT: each surface uses at most three flat tones (base, one lighter highlight, one darker shade) ' +
  'with crisp hard edges between them, like cel shading.';

// ------------------------------------------------------------------ small text helpers

/** Trims and collapses whitespace of one line of text. */
function oneLine(s) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
}

/** Turns a string (one item per line or ';'-separated) or an array into a clean list. */
function toList(v) {
  if (v == null) return [];
  const items = Array.isArray(v) ? v : String(v).split(/\r?\n|;/);
  return items.map((x) => oneLine(x).replace(/^[-*•]\s*/, '')).filter(Boolean);
}

/** Key used to dedupe lines: case, spacing and trailing punctuation do not matter. */
function dedupeKey(s) {
  return oneLine(s).toLowerCase().replace(/[.!;,:\s]+$/, '');
}

/** Ends a sentence with a full stop when it has no closing punctuation. */
function sentence(s) {
  const t = String(s || '').trim();
  if (!t) return '';
  return /[.!?)"']$/.test(t) ? t : `${t}.`;
}

function bullets(items) {
  return items.map((x) => `- ${x}`).join('\n');
}

/** 'CROSSHAVEN' -> 'C-R-O-S-S-H-A-V-E-N', 'IRON HAVEN' -> 'I-R-O-N H-A-V-E-N'. */
function spell(text) {
  return oneLine(text)
    .split(' ')
    .map((w) => w.split('').join('-'))
    .join(' ');
}

// ------------------------------------------------------------------ key colour

/** True when a #rrggbb / #rgb colour is clearly green (hue 75-165, saturated, not too dark). */
function isGreenHex(hex) {
  let h = hex.replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  if (h.length !== 6) return false;
  const r = parseInt(h.slice(0, 2), 16) / 255;
  const g = parseInt(h.slice(2, 4), 16) / 255;
  const b = parseInt(h.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max !== g || max < 0.25 || max - min < 0.35 * max) return false;
  const d = max - min;
  let hue = 60 * ((b - r) / d + 2);
  if (hue < 0) hue += 360;
  return hue >= 75 && hue <= 165;
}

const GREEN_WORDS = /\b(green|greens|greenish|greenery|emerald|lime|jade|chartreuse|olive|mint|teal|foliage|forest|jungle|grass|grassy|moss|mossy)\b/i;

/** Collects the text that describes what the ART contains (not the must-not list). */
function artText(part, out) {
  if (part == null) return out;
  if (Array.isArray(part)) {
    for (const p of part) artText(p, out);
  } else if (typeof part === 'object') {
    // A brief: its must-not list says what the art will NOT contain, so it is ignored here.
    artText(part.goal, out);
    artText(part.palette, out);
    artText(part.must, out);
    artText(part.prompt, out);
    artText(part.userPrompt, out);
    artText(part.brief, out);
  } else {
    out.push(String(part));
  }
  return out;
}

/**
 * Suggests the key colour for a generation: 'magenta' when the art will use green (the brief's
 * goal, palette or must list, or the prompt mention green or a green hex colour), else 'green'.
 * Accepts strings, arrays, a brief object or {brief, prompt}; any number of them.
 */
function pickKeyColor(...parts) {
  const text = artText(parts, []).join('\n');
  if (GREEN_WORDS.test(text)) return 'magenta';
  const hexes = text.match(/#(?:[0-9a-f]{6}|[0-9a-f]{3})\b/gi) || [];
  return hexes.some(isGreenHex) ? 'magenta' : 'green';
}

/** Resolves 'green' | 'magenta' | '#00FF00' | '#FF00FF' to {name, hex}. */
function resolveKeyColor(keyColor) {
  const k = String(keyColor || '').trim().toLowerCase();
  if (k === 'magenta' || k === '#ff00ff' || k === 'pink') return { name: 'magenta', hex: KEY_COLORS.magenta };
  if (k === 'green' || k === '#00ff00' || k === '') return { name: 'green', hex: KEY_COLORS.green };
  throw new Error(`bad keyColor: ${keyColor} (use green or magenta)`);
}

// ------------------------------------------------------------------ taste memory

/**
 * Taste memory as prompt lines: {keep: [...], avoid: [...]}. Accepts board taste entries
 * ([{kind, text, enabled}], oldest first) or an already split {keep, avoid}. Skips disabled and
 * empty lines, dedupes (case and spacing do not matter; the newest copy wins) and keeps the
 * newest `max` lines of each kind, in their original order.
 */
function tasteLines(taste, { max = TASTE_CAP } = {}) {
  const raw = { keep: [], avoid: [] };
  if (Array.isArray(taste)) {
    for (const t of taste) {
      if (!t || t.enabled === false) continue;
      if (t.kind === 'keep' || t.kind === 'avoid') raw[t.kind].push(t.text);
    }
  } else if (taste && typeof taste === 'object') {
    raw.keep = toArray(taste.keep);
    raw.avoid = toArray(taste.avoid);
  }
  return { keep: newestUnique(raw.keep, max), avoid: newestUnique(raw.avoid, max) };
}

function toArray(v) {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

function newestUnique(lines, max) {
  const seen = new Set();
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < max; i--) {
    const text = oneLine(lines[i]);
    const key = dedupeKey(text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out.reverse();
}

// ------------------------------------------------------------------ canvas

/** Normalizes {aspect} or {width, height} to '3:2' | '1:1' | '2:3' (the sizes the model makes). */
function pickAspect({ aspect, width, height } = {}) {
  if (width > 0 && height > 0) {
    const r = width / height;
    if (r > 1.2) return '3:2';
    if (r < 1 / 1.2) return '2:3';
    return '1:1';
  }
  const a = String(aspect || '').trim().toLowerCase();
  if (a === '1:1' || a === 'square') return '1:1';
  if (a === '2:3' || a === 'portrait') return '2:3';
  if (a === '' || a === '3:2' || a === 'landscape') return '3:2';
  throw new Error(`bad aspect: ${aspect} (use 3:2, 1:1 or 2:3)`);
}

const CANVAS = {
  '3:2': 'Landscape 3:2, centered, generous margin.',
  '1:1': 'Square 1:1, centered, generous margin.',
  '2:3': 'Portrait 2:3, centered, generous margin.',
};

// ------------------------------------------------------------------ sections

function refName(ref) {
  if (ref == null) return '';
  if (typeof ref === 'string') return ref.split(/[\\/]/).pop();
  return String(ref.name || (ref.path ? String(ref.path).split(/[\\/]/).pop() : '') || '');
}

function refsSection(refs, mode) {
  if (!refs.length) return '';
  const lines = refs.map((r, i) => {
    const name = refName(r);
    let label = r && typeof r === 'object' ? oneLine(r.label) : '';
    if (!label && i === 0 && NEEDS_REF.includes(mode)) label = 'the image to work from';
    if (!label) label = mode === 'new' ? 'reference for mood, style and quality only' : 'extra reference';
    return `${i + 1}. ${name ? `${name}: ` : ''}${label}`;
  });
  const head =
    refs.length === 1
      ? 'Attached image (1):'
      : `Attached images, in the order they are attached (${refs.length}):`;
  let tail = '';
  if (mode === 'new') tail = '\nUse them as inspiration only; do not copy them or any existing artwork.';
  return `${head}\n${lines.join('\n')}${tail}`;
}

function briefSection(brief) {
  if (!brief || typeof brief !== 'object') return '';
  const goal = oneLine(brief.goal);
  const palette = Array.isArray(brief.palette) ? toList(brief.palette).join(', ') : oneLine(brief.palette);
  const must = toList(brief.must);
  const mustNot = toList(brief.mustNot);
  if (!goal && !palette && !must.length && !mustNot.length) return '';
  const parts = ['BRIEF (applies to the whole image):'];
  if (goal) parts.push(`Goal: ${goal}`);
  if (palette) parts.push(`Palette: ${palette}`);
  if (must.length) parts.push(`MUST:\n${bullets(must)}`);
  if (mustNot.length) parts.push(`MUST NOT:\n${bullets(mustNot)}`);
  return parts.join('\n');
}

function tasteSection(taste, max) {
  const { keep, avoid } = tasteLines(taste, { max });
  if (!keep.length && !avoid.length) return '';
  const parts = ['Taste notes from earlier rounds (the user reviewed past results; follow these):'];
  if (keep.length) parts.push(`Keep doing:\n${bullets(keep)}`);
  if (avoid.length) parts.push(`Avoid:\n${bullets(avoid)}`);
  return parts.join('\n');
}

function textSection(texts, mode) {
  const list = toList(texts);
  if (!list.length) return '';
  const quoted = list.map((t) => `"${t}"`);
  if (mode === 'layer') {
    return `If this element contains lettering, spell it exactly as in the reference (${quoted.join(', ')}); otherwise draw no text.`;
  }
  const main = list[0];
  const lines = [];
  if (mode === 'new') {
    lines.push(`LEGIBILITY: ${quoted[0]} must be the biggest, boldest text and read instantly; spell it exactly ${spell(main)}.`);
    if (list.length > 1) lines.push(`Other text allowed: ${quoted.slice(1).join(', ')}.`);
    lines.push('No other text.');
  } else {
    lines.push(`Keep the text exactly: ${quoted[0]} (spelled ${spell(main)})${list.length > 1 ? `, ${quoted.slice(1).join(', ')}` : ''}; no other text.`);
  }
  return lines.join(' ');
}

function backgroundSection(key) {
  const color = `${key.name} ${key.hex}`;
  const banned = key.name === 'green' ? 'bright green' : 'pink, magenta or purple';
  return [
    `Background: perfectly flat, uniform, solid pure ${color} over the whole canvas: no gradient, no shadow, no ground, no vignette, no glow, smoke or particles on the background.`,
    `Do not use ${banned} anywhere in the art itself; the background colour is cut out by colour afterwards.`,
    'Do NOT make the background transparent and do not draw a checkerboard: transparency is not wanted, we remove the background ourselves.',
  ].join(' ');
}

function saveSection(fileName) {
  return `Save exactly one PNG in the current folder as ${fileName}. Do not save any other files. Reply only with the saved path.`;
}

function variantSection(variant, mode) {
  if (!variant || !(variant.count > 1) || !(mode === 'new' || mode === 'variants')) return '';
  return `This is take ${variant.index || 1} of ${variant.count}, made in parallel with the others: make it a clearly distinct take.`;
}

/** The mode-specific opening, with the user's own words in it. */
function modeSection(mode, { userPrompt, kind, element, key }) {
  const what = kind;
  const ask = sentence(userPrompt);
  switch (mode) {
    case 'new':
      return [
        `Create a new, original ${what}. ${TOOL_LINE}`,
        'Premium, polished and crafted, made by a professional game artist; strong personality and a clear, readable silhouette.',
        'Original design: it must not copy or closely resemble any existing game artwork.',
        ask ? `Concept: ${ask}` : '',
      ]
        .filter(Boolean)
        .join('\n');
    case 'refine':
      return [
        `The attached image 1 is an approved ${what}. Re-draw it with your built-in image generation tool (not code, not SVG).`,
        'KEEP: the overall structure and composition, the exact colour palette, the drawing style and level of finish, and all text exactly as it is.',
        `CHANGES: ${ask || 'Polish it: make it cleaner and stronger without redesigning it.'}`,
        'Change only what is asked; everything else stays as in the attached image.',
      ].join('\n');
    case 'recolor':
      return [
        `The attached image 1 is an approved ${what}. Re-draw it with your built-in image generation tool (not code, not SVG)` +
          ' keeping EXACTLY the same composition, shapes, elements, proportions, drawing style and level of detail. Keep all text exactly. Do not move, add, remove or reshape anything.',
        `ONLY CHANGE THE COLOURS: ${ask || 'Rebalance the colours so they work better together.'}`,
      ].join('\n');
    case 'restyle':
      return [
        `The attached image 1 is an approved ${what}. Re-draw it with your built-in image generation tool (not code, not SVG)` +
          ' keeping the SAME composition, layout, colours, elements and text.',
        `Change the RENDERING STYLE only, across the whole image: ${ask || DEFAULT_RESTYLE}`,
      ].join('\n');
    case 'variants':
      return [
        `The attached image 1 is a ${what} the user liked. ${TOOL_LINE}`,
        'Create a NEW VARIANT of it: keep its core idea, palette, style and quality level, but give it a clearly different take; do not just copy it.',
        ask ? `Direction for this variant: ${ask}` : '',
      ]
        .filter(Boolean)
        .join('\n');
    case 'layer':
      return [
        `The attached image 1 is a finished ${what}. I am building a layered Photoshop file from it, so I need ONE ELEMENT of it drawn ALONE. ${TOOL_LINE}`,
        'STRICT RULES: same canvas, and the element must sit in EXACTLY the same position, size, perspective and proportions as in the reference (as closely as you can), so it overlays the reference perfectly.',
        'Same drawing style, same colours, same outlines and shading as the reference; do not redesign, restyle or add anything.',
        `Everything that is not this element must be perfectly flat solid pure ${key.name} ${key.hex}.`,
        'Draw the element COMPLETE: where it is partly hidden behind other elements in the reference, draw those hidden parts complete and consistent.',
        `The element: ONLY ${sentence(element)} Nothing else from the reference.`,
        ask ? `Notes: ${ask}` : '',
      ]
        .filter(Boolean)
        .join('\n');
    default:
      throw new Error(`bad prompt mode: ${mode}`);
  }
}

/** Keeps the output name a plain .png file name in the current folder. */
function safeFileName(name) {
  let n = String(name || 'out.png').split(/[\\/]/).pop().replace(/[^\w.-]+/g, '_');
  if (!n || n === '.png' || /^\.+$/.test(n)) n = 'out.png';
  if (!/\.png$/i.test(n)) n += '.png';
  return n;
}

// ------------------------------------------------------------------ main

/**
 * Builds the prompt for one image-model run.
 * @param {Object} o
 * @param {string} [o.mode='new']    one of MODES
 * @param {string} [o.userPrompt]    the concept (new), the changes (refine), the new colours
 *                                   (recolor), the new style (restyle), a direction (variants)
 * @param {Object} [o.brief]         {goal, palette, must[], mustNot[]}
 * @param {Array|Object} [o.taste]   board taste entries or {keep[], avoid[]}
 * @param {number} [o.tasteMax=12]   cap per kind (newest kept)
 * @param {string} [o.keyColor]      'green'|'magenta' (or hex); default picked from brief + prompt
 * @param {Array} [o.refs]           attached images in -i order: paths or {path|name, label}
 * @param {string} [o.element]       layer mode: the one element to draw alone (required there)
 * @param {string} [o.fileName]      output PNG name in the current folder (default out.png)
 * @param {string} [o.aspect]        '3:2' | '1:1' | '2:3' (or width + height)
 * @param {string} [o.kind]          what is being made, e.g. 'game logo', 'key art', 'icon'
 * @param {string|string[]} [o.texts] exact text allowed in the art; the first is the main title
 * @param {{index:number,count:number}} [o.variant] parallel take number (new / variants)
 * @returns {string}
 */
function buildPrompt(o = {}) {
  const mode = o.mode || 'new';
  if (!MODES.includes(mode)) throw new Error(`bad prompt mode: ${mode}`);
  const refs = (o.refs || []).filter((r) => r != null && r !== '');
  if (NEEDS_REF.includes(mode) && !refs.length) throw new Error(`mode ${mode} needs an attached reference image`);
  const element = oneLine(o.element);
  if (mode === 'layer' && !element) throw new Error('mode layer needs the element to draw');
  const userPrompt = String(o.userPrompt || '').trim();
  if (mode === 'new' && !userPrompt && !(o.brief && oneLine(o.brief.goal))) {
    throw new Error('mode new needs a prompt or a brief goal');
  }
  const key = resolveKeyColor(o.keyColor || pickKeyColor(o.brief, userPrompt));
  const kind = oneLine(o.kind) || 'game image';
  const aspect = pickAspect(o);
  const canvas = mode === 'layer' ? `Same canvas size and aspect ratio as attached image 1 (${aspect}).` : CANVAS[aspect];

  const sections = [
    modeSection(mode, { userPrompt, kind, element, key }),
    variantSection(o.variant, mode),
    refsSection(refs, mode),
    textSection(o.texts, mode),
    briefSection(o.brief),
    tasteSection(o.taste, o.tasteMax || TASTE_CAP),
    `${backgroundSection(key)}\n${canvas}`,
    saveSection(safeFileName(o.fileName)),
  ];
  return sections.filter(Boolean).join('\n\n');
}

module.exports = {
  KEY_COLORS,
  MODES,
  NEEDS_REF,
  TASTE_CAP,
  buildPrompt,
  pickKeyColor,
  resolveKeyColor,
  tasteLines,
  pickAspect,
  safeFileName,
  spell,
  isGreenHex,
};
