'use strict';
// The tab has no DOM tests (like Crew's); these check its wiring: index.html points only at
// files that exist, and every api('method') call in ui/*.js names a method of backend.js's api.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const UI = path.join(__dirname, '..', 'ui');
const read = (f) => fs.readFileSync(f, 'utf8');

test('index.html references only existing files, and loads core.js before app.js', () => {
  const html = read(path.join(UI, 'index.html'));
  const refs = [...html.matchAll(/(?:src|href)="([^"#:]+)"/g)].map((m) => m[1]);
  assert.ok(refs.includes('style.css') && refs.includes('app.js'), 'style.css and app.js are linked');
  for (const r of refs) assert.ok(fs.existsSync(path.resolve(UI, r)), `missing file referenced by index.html: ${r}`);
  const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
  assert.strictEqual(scripts[0], 'core.js');
  assert.strictEqual(scripts[scripts.length - 1], 'app.js');
  assert.match(html, /Content-Security-Policy/);
});

test('every api method the UI calls exists in backend.js', () => {
  const backend = read(path.join(__dirname, '..', 'backend.js'));
  const block = backend.slice(backend.indexOf('const api = {'), backend.indexOf('\n};', backend.indexOf('const api = {')));
  const methods = new Set([...block.matchAll(/^ {2}(?:async )?([A-Za-z_]\w*)(?:\(|: )/gm)].map((m) => m[1]));
  assert.ok(methods.has('state') && methods.has('image'), 'parsed the api object');
  const called = new Set();
  for (const f of fs.readdirSync(UI).filter((x) => x.endsWith('.js'))) {
    for (const m of read(path.join(UI, f)).matchAll(/\b(?:api|act)\(\s*'([A-Za-z_]\w*)'/g)) called.add(m[1]);
  }
  assert.ok(called.size > 3, 'found api calls in ui/*.js');
  for (const m of called) assert.ok(methods.has(m), `ui calls api('${m}') but backend.js api has no ${m}`);
});

test('ui scripts parse', () => {
  for (const f of fs.readdirSync(UI).filter((x) => x.endsWith('.js'))) {
    assert.doesNotThrow(() => new Function(read(path.join(UI, f))), `${f} has a syntax error`);
  }
});

// graph.js's layout part (constants + graphLayout) is pure: run it without a DOM.
function loadLayout() {
  const src = read(path.join(UI, 'graph.js'));
  const start = src.indexOf('const THROTTLE_MS');
  const end = src.indexOf('// ================================================================ cards');
  assert.ok(start > 0 && end > start, 'found the layout part of graph.js');
  return new Function(`${src.slice(start, end)}\nreturn { graphLayout, GW, GH };`)();
}

function sampleView() {
  let t = 0;
  const n = (id, type, extra = {}) => ({ id, type, title: id, status: 'idle', createdAt: ++t, ...extra });
  const nodes = [
    n('brief-1', 'brief'),
    n('ref-1', 'reference'),
    n('gen-1', 'generate', { round: 1 }),
    ...[1, 2, 3, 4].map((i) => n(`img-${i}`, 'image', { generateId: 'gen-1', variant: i, status: 'new' })),
    n('sheet-1', 'sheet', { imageIds: ['img-1', 'img-2'] }),
    n('gen-2', 'generate', { round: 2, parentId: 'img-2' }),
    n('img-5', 'image', { generateId: 'gen-2', variant: 1, status: 'liked' }),
    n('layers-1', 'layers', { imageId: 'img-5' }),
    n('tf-1', 'transform', { op: 'vectorize' }),
    n('exp-1', 'export', { format: 'png' }),
    n('gen-3', 'generate', { round: null }),
  ];
  const e = (from, to, kind) => ({ from, to, kind });
  const edges = [
    e('brief-1', 'gen-1', 'brief'),
    e('ref-1', 'gen-1', 'ref'),
    ...[1, 2, 3, 4].map((i) => e('gen-1', `img-${i}`, 'output')),
    e('img-1', 'sheet-1', 'sheet'),
    e('img-2', 'sheet-1', 'sheet'),
    e('img-2', 'gen-2', 'ref'),
    e('gen-2', 'img-5', 'output'),
    e('img-5', 'layers-1', 'layers'),
    e('layers-1', 'tf-1', 'derive'),
    e('img-5', 'exp-1', 'export'),
  ];
  return { nodes, edges, rounds: [{ n: 1, nodeIds: [] }, { n: 2, nodeIds: [] }], jobs: [] };
}

test('graph layout: briefs/references in column 0, rounds left to right, images right of their generate, derived nodes right of their parent, no overlaps', () => {
  const { graphLayout, GW, GH } = loadLayout();
  const v = sampleView();
  const pos = graphLayout(v);
  for (const node of v.nodes) assert.ok(pos.has(node.id), `${node.id} is placed`);
  const x = (id) => pos.get(id).x;
  assert.strictEqual(x('brief-1'), 0);
  assert.strictEqual(x('ref-1'), 0);
  assert.ok(pos.get('ref-1').y > pos.get('brief-1').y);
  assert.ok(x('gen-1') > x('ref-1'));
  for (const i of [1, 2, 3, 4]) assert.strictEqual(x(`img-${i}`), x('gen-1') + GW.generate + 34);
  assert.ok(pos.get('img-2').y > pos.get('img-1').y, 'variants stack downwards');
  assert.ok(x('sheet-1') > x('img-1') && x('sheet-1') < x('gen-2'), 'the sheet sits between its images and the next round');
  assert.ok(x('gen-2') > x('gen-1') && x('gen-3') > x('gen-2'), 'rounds go left to right; an unstarted generate is the next round');
  assert.ok(x('img-5') > x('gen-2'));
  assert.ok(x('layers-1') > x('img-5') && x('tf-1') > x('layers-1'), 'derived chains go right');
  assert.strictEqual(x('exp-1'), x('layers-1'), 'both children of img-5 are in its first lane');
  assert.notStrictEqual(pos.get('exp-1').y, pos.get('layers-1').y, 'lane siblings are stacked');
  const rect = (node) => ({ x0: x(node.id), y0: pos.get(node.id).y, x1: x(node.id) + GW[node.type], y1: pos.get(node.id).y + GH[node.type] });
  const rs = v.nodes.map((node) => [node.id, rect(node)]);
  for (let i = 0; i < rs.length; i++) {
    for (let j = i + 1; j < rs.length; j++) {
      const [a, ra] = rs[i];
      const [b, rb] = rs[j];
      const overlap = ra.x0 < rb.x1 && rb.x0 < ra.x1 && ra.y0 < rb.y1 && rb.y0 < ra.y1;
      assert.ok(!overlap, `${a} and ${b} overlap`);
    }
  }
});

test('graph layout: a dragged node keeps its x/y; others are unchanged', () => {
  const { graphLayout } = loadLayout();
  const v = sampleView();
  const before = graphLayout(v);
  v.nodes.find((n) => n.id === 'img-3').x = 999;
  v.nodes.find((n) => n.id === 'img-3').y = -40;
  const after = graphLayout(v);
  assert.deepStrictEqual(after.get('img-3'), { x: 999, y: -40 });
  assert.deepStrictEqual(after.get('img-4'), before.get('img-4'));
  assert.deepStrictEqual(after.get('gen-2'), before.get('gen-2'));
  assert.strictEqual(graphLayout({ nodes: [], edges: [], rounds: [], jobs: [] }).size, 0);
});

test('ui scripts share one global scope: no top-level name is declared twice', () => {
  const seen = new Map();
  for (const f of fs.readdirSync(UI).filter((x) => x.endsWith('.js'))) {
    for (const m of read(path.join(UI, f)).matchAll(/^(?:const|let|var|class|(?:async )?function\*?)\s+([A-Za-z_$][\w$]*)/gm)) {
      assert.ok(!seen.has(m[1]), `${m[1]} is declared in both ${seen.get(m[1])} and ${f}`);
      seen.set(m[1], f);
    }
  }
  assert.ok(seen.has('RENDERERS') && seen.has('graphLayout') && seen.has('S'));
});
