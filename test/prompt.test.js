'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { buildPrompt, pickKeyColor, tasteLines, KEY_COLORS, MODES, pickAspect, safeFileName, spell } = require('../lib/prompt');

// Real rejects from the Crosshaven logo session.
const REJECTS = [
  'too toony / candy colours / cartoon clouds',
  'too AI-looking: shading too perfect, too detailed',
  'photoreal city overpowers the logo',
  'brass and gas lamps feel old-era (BioShock)',
  'red too loud',
];

const BRIEF = {
  goal: 'Title logo for a co-op city-building game',
  palette: 'navy, steel grey, safety yellow, off-white',
  must: ['the name must read instantly', 'a construction crane'],
  mustNot: ['pink', 'purple'],
};

test('KEY_COLORS are the two flat key colours', () => {
  assert.deepStrictEqual({ ...KEY_COLORS }, { green: '#00FF00', magenta: '#FF00FF' });
});

test('brief is injected: goal, palette, MUST and MUST NOT lists', () => {
  const p = buildPrompt({ mode: 'new', userPrompt: 'A crossroads signpost emblem.', brief: BRIEF, fileName: 'a.png' });
  assert.match(p, /Goal: Title logo for a co-op city-building game/);
  assert.match(p, /Palette: navy, steel grey, safety yellow, off-white/);
  assert.match(p, /MUST:\n- the name must read instantly\n- a construction crane/);
  assert.match(p, /MUST NOT:\n- pink\n- purple/);
  assert.match(p, /Concept: A crossroads signpost emblem\./);
});

test('no brief section when the brief is empty', () => {
  const p = buildPrompt({ userPrompt: 'x', brief: { goal: '', palette: '', must: [], mustNot: [] } });
  assert.doesNotMatch(p, /BRIEF/);
  assert.doesNotMatch(p, /MUST/);
});

test('taste memory: real rejects become Avoid lines, likes become Keep doing lines', () => {
  const taste = [
    ...REJECTS.map((text) => ({ kind: 'avoid', text })),
    { kind: 'keep', text: 'semi-flat cel shading, at most three tones per surface' },
    { kind: 'avoid', text: 'disabled line', enabled: false },
  ];
  const p = buildPrompt({ userPrompt: 'logo', taste });
  assert.match(p, /Keep doing:\n- semi-flat cel shading, at most three tones per surface/);
  const avoid = p.split('Avoid:\n')[1].split('\n\n')[0];
  for (const r of REJECTS) assert.ok(avoid.includes(`- ${r}`), `missing avoid line: ${r}`);
  assert.doesNotMatch(p, /disabled line/);
});

test('tasteLines dedupes (case, spacing, trailing dot), skips empty and keeps the newest copy', () => {
  const lines = tasteLines([
    { kind: 'avoid', text: 'Red too loud' },
    { kind: 'avoid', text: 'too AI-looking: shading too perfect, too detailed' },
    { kind: 'avoid', text: '   ' },
    { kind: 'avoid', text: 'red  too loud.' },
    { kind: 'keep', text: 'navy plate' },
    { kind: 'keep', text: 'Navy plate' },
  ]);
  assert.deepStrictEqual(lines.avoid, ['too AI-looking: shading too perfect, too detailed', 'red too loud.']);
  assert.deepStrictEqual(lines.keep, ['Navy plate']);
});

test('tasteLines caps each kind to 12 by default and keeps the newest in order', () => {
  const taste = [];
  for (let i = 1; i <= 20; i++) taste.push({ kind: 'avoid', text: `avoid ${i}` });
  const { avoid, keep } = tasteLines(taste);
  assert.strictEqual(avoid.length, 12);
  assert.strictEqual(avoid[0], 'avoid 9');
  assert.strictEqual(avoid[11], 'avoid 20');
  assert.deepStrictEqual(keep, []);
  assert.strictEqual(tasteLines(taste, { max: 3 }).avoid.join('|'), 'avoid 18|avoid 19|avoid 20');
  const p = buildPrompt({ userPrompt: 'x', taste });
  assert.doesNotMatch(p, /- avoid 8\n/);
  assert.match(p, /- avoid 20/);
});

test('tasteLines accepts the {keep, avoid} shape and missing input', () => {
  assert.deepStrictEqual(tasteLines({ keep: ['a', 'A', ''], avoid: 'b' }), { keep: ['A'], avoid: ['b'] });
  assert.deepStrictEqual(tasteLines(null), { keep: [], avoid: [] });
  assert.doesNotMatch(buildPrompt({ userPrompt: 'x', taste: [] }), /Keep doing|Avoid:/);
});

test('pickKeyColor: magenta when the art uses green, green otherwise', () => {
  assert.strictEqual(pickKeyColor({ goal: 'logo', palette: 'forest green, gold' }), 'magenta');
  assert.strictEqual(pickKeyColor({ goal: 'logo', palette: '#2e8b57, #f2b632' }), 'magenta');
  assert.strictEqual(pickKeyColor('an emerald gem icon'), 'magenta');
  assert.strictEqual(pickKeyColor(BRIEF), 'green');
  assert.strictEqual(pickKeyColor({ goal: 'logo', palette: '#3a4f78, #f2b632' }), 'green');
  // A must-not list says what the art will NOT contain.
  assert.strictEqual(pickKeyColor({ goal: 'logo', mustNot: ['green'] }), 'green');
  assert.strictEqual(pickKeyColor(BRIEF, 'with green neon signs'), 'magenta');
});

test('key colour background rules: flat, no transparency, no key colour in the art', () => {
  const green = buildPrompt({ userPrompt: 'logo', brief: BRIEF });
  assert.match(green, /perfectly flat, uniform, solid pure green #00FF00/);
  assert.match(green, /no gradient, no shadow/);
  assert.match(green, /no glow/);
  assert.match(green, /Do not use bright green anywhere in the art/);
  assert.match(green, /transparency is not wanted/);
  assert.doesNotMatch(green, /#FF00FF/);

  const magenta = buildPrompt({ userPrompt: 'logo', brief: { goal: 'logo', palette: 'deep green, cream' } });
  assert.match(magenta, /solid pure magenta #FF00FF/);
  assert.match(magenta, /Do not use pink, magenta or purple anywhere in the art/);
  assert.doesNotMatch(magenta, /#00FF00/);

  assert.match(buildPrompt({ userPrompt: 'x', keyColor: 'magenta' }), /#FF00FF/);
  assert.throws(() => buildPrompt({ userPrompt: 'x', keyColor: 'blue' }), /bad keyColor/);
});

test('output file name: exactly one PNG in the current folder', () => {
  const p = buildPrompt({ userPrompt: 'x', fileName: 'v1_2.png' });
  assert.match(p, /Save exactly one PNG in the current folder as v1_2\.png\./);
  assert.match(p, /Reply only with the saved path\./);
  assert.strictEqual(safeFileName('..\\..\\evil name'), 'evil_name.png');
  assert.strictEqual(safeFileName(''), 'out.png');
  assert.match(buildPrompt({ userPrompt: 'x' }), /as out\.png\./);
});

test('refs are mentioned by order only when present', () => {
  const none = buildPrompt({ mode: 'new', userPrompt: 'logo' });
  assert.doesNotMatch(none, /[Aa]ttached/);

  const two = buildPrompt({
    mode: 'refine',
    userPrompt: 'Simplify: about 6 buildings.',
    refs: ['C:\\boards\\x\\images\\img-3\\keyed.png', { path: 'refs/sheet.png', label: 'Steam logos for style' }],
  });
  assert.match(two, /Attached images, in the order they are attached \(2\):\n1\. keyed\.png: the image to work from\n2\. sheet\.png: Steam logos for style/);

  const inspo = buildPrompt({ mode: 'new', userPrompt: 'logo', refs: ['board.png'] });
  assert.match(inspo, /1\. board\.png: reference for mood, style and quality only/);
  assert.match(inspo, /do not copy them/);
});

test('modes that work from an image need a ref; layer needs an element', () => {
  for (const mode of ['refine', 'recolor', 'restyle', 'variants', 'layer']) {
    assert.throws(() => buildPrompt({ mode, userPrompt: 'x', element: 'e' }), /needs an attached reference/);
  }
  assert.throws(() => buildPrompt({ mode: 'layer', refs: ['a.png'] }), /needs the element/);
  assert.throws(() => buildPrompt({ mode: 'nope', userPrompt: 'x' }), /bad prompt mode/);
  assert.throws(() => buildPrompt({ mode: 'new' }), /needs a prompt or a brief goal/);
  assert.ok(buildPrompt({ mode: 'new', brief: BRIEF }).includes('Create a new, original'));
});

test('each mode produces its key instruction', () => {
  const base = { refs: ['ref.png'], brief: BRIEF, fileName: 'o.png', kind: 'game logo' };
  const neu = buildPrompt({ ...base, refs: [], mode: 'new', userPrompt: 'A signpost.' });
  assert.match(neu, /Create a new, original game logo/);
  assert.match(neu, /must not copy or closely resemble any existing/);
  assert.match(neu, /built-in image generation tool \(not code, not SVG\)/);

  const refine = buildPrompt({ ...base, mode: 'refine', userPrompt: 'Remove the chevron tab' });
  assert.match(refine, /approved game logo/);
  assert.match(refine, /KEEP: the overall structure/);
  assert.match(refine, /CHANGES: Remove the chevron tab\./);

  const recolor = buildPrompt({ ...base, mode: 'recolor', userPrompt: 'the red feels too loud; make the crane safety yellow' });
  assert.match(recolor, /keeping EXACTLY the same composition, shapes/);
  assert.match(recolor, /Do not move, add, remove or reshape anything/);
  assert.match(recolor, /ONLY CHANGE THE COLOURS: the red feels too loud/);

  const restyle = buildPrompt({ ...base, mode: 'restyle' });
  assert.match(restyle, /Change the RENDERING STYLE only/);
  assert.match(restyle, /SEMI-FLAT/);
  assert.match(restyle, /keeping the SAME composition/);

  const variants = buildPrompt({ ...base, mode: 'variants', variant: { index: 2, count: 4 } });
  assert.match(variants, /NEW VARIANT/);
  assert.match(variants, /take 2 of 4/);

  const layer = buildPrompt({ ...base, mode: 'layer', element: 'the city skyline and the construction site', keyColor: 'magenta' });
  assert.match(layer, /ONE ELEMENT of it drawn ALONE/);
  assert.match(layer, /Draw the element COMPLETE/);
  assert.match(layer, /hidden parts complete/);
  assert.match(layer, /EXACTLY the same position, size, perspective and proportions/);
  assert.match(layer, /The element: ONLY the city skyline and the construction site\./);
  assert.match(layer, /Everything that is not this element must be perfectly flat solid pure magenta #FF00FF/);
  assert.match(layer, /Same canvas size and aspect ratio as attached image 1/);

  // Every mode ends with the same save rule and carries the brief.
  for (const p of [neu, refine, recolor, restyle, variants, layer]) {
    assert.match(p, /as o\.png\. Do not save any other files\./);
    assert.match(p, /Goal: Title logo/);
  }
  assert.deepStrictEqual([...MODES], ['new', 'refine', 'recolor', 'restyle', 'variants', 'layer']);
});

test('nothing Crosshaven-specific is baked into the templates', () => {
  for (const mode of MODES) {
    const p = buildPrompt({ mode, userPrompt: 'x', refs: ['r.png'], element: 'e' });
    assert.doesNotMatch(p, /crosshaven|crane|city/i, mode);
  }
});

test('canvas aspect from aspect or width/height; texts are spelled', () => {
  assert.strictEqual(pickAspect({}), '3:2');
  assert.strictEqual(pickAspect({ width: 1024, height: 1024 }), '1:1');
  assert.strictEqual(pickAspect({ width: 1024, height: 1536 }), '2:3');
  assert.strictEqual(pickAspect({ aspect: 'square' }), '1:1');
  assert.throws(() => pickAspect({ aspect: '16:9' }), /bad aspect/);
  assert.match(buildPrompt({ userPrompt: 'x' }), /Landscape 3:2, centered, generous margin\./);
  assert.match(buildPrompt({ userPrompt: 'x', width: 1024, height: 1024 }), /Square 1:1/);

  assert.strictEqual(spell('CROSSHAVEN'), 'C-R-O-S-S-H-A-V-E-N');
  const p = buildPrompt({ userPrompt: 'x', texts: ['CROSSHAVEN', 'A CO-OP CITY BUILDER'] });
  assert.match(p, /"CROSSHAVEN" must be the biggest, boldest text.*spell it exactly C-R-O-S-S-H-A-V-E-N/);
  assert.match(p, /Other text allowed: "A CO-OP CITY BUILDER"\. No other text\./);
  const r = buildPrompt({ mode: 'recolor', refs: ['a.png'], userPrompt: 'x', texts: 'CROSSHAVEN' });
  assert.match(r, /Keep the text exactly: "CROSSHAVEN" \(spelled C-R-O-S-S-H-A-V-E-N\); no other text\./);
});
