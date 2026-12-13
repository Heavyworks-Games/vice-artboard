'use strict';
// Artboard tab, the node graph: layout by round, node cards with thumbnails and status badges,
// lineage edges, pan/zoom/fit, dragging nodes, selection (S.selected) and the selection bar
// with the one-overlay contact Sheet. Loaded after core.js and before app.js: it may only use
// S / render() from app.js inside functions that run after the page has loaded.

const G = {
  dir: null, // the board these elements belong to
  pos: new Map(), // id -> {x, y}
  els: new Map(), // id -> card element
  sigs: new Map(), // id -> content signature (a card is rebuilt only when it changes)
  shapeKey: '',
  cam: { x: 40, y: 60, k: 1 },
  moved: false, // the user panned/zoomed: do not auto-fit any more
  timer: null,
  last: 0,
  drag: null,
  edgeFrame: 0,
  sheetBusy: false,
};

const THROTTLE_MS = 400;
// Card sizes; the CSS (.node.t-*) uses the same widths, and the heights are what the cards
// come out at, so the layout does not have to measure anything.
const GW = { brief: 220, reference: 200, generate: 230, image: 184, sheet: 184, layers: 184, transform: 184, export: 200 };
const GH = { brief: 124, reference: 180, generate: 132, image: 182, sheet: 180, layers: 180, transform: 180, export: 108 };
const GAP_X = 64; // between columns
const SUB_GAP = 34; // generate -> its images
const GAP_Y = 18;
const LANE_W = 210; // a lane of sheet / layers / transform / export nodes
const DERIVED = new Set(['sheet', 'layers', 'transform', 'export']);
const TYPE_LABEL = { brief: 'Brief', reference: 'Reference', generate: 'Generate', image: 'Image', sheet: 'Sheet', layers: 'Layers', transform: 'Transform', export: 'Export' };
const RETRYABLE = new Set(['failed', 'interrupted']);

// ================================================================ layout

/**
 * Positions for every node: column 0 holds briefs and references; each round is a column
 * block (generate nodes, their images in a sub-column to the right); sheet / layers / transform
 * / export nodes go in lanes right of their first parent. A node's own x/y (dragged) wins.
 */
function graphLayout(v) {
  const byId = new Map(v.nodes.map((n) => [n.id, n]));
  const firstParent = new Map();
  for (const e of v.edges) if (!firstParent.has(e.to) && byId.has(e.from)) firstParent.set(e.to, e.from);
  const byAge = (a, b) => (a.createdAt || 0) - (b.createdAt || 0);
  const gens = v.nodes.filter((n) => n.type === 'generate').sort(byAge);
  const rounds = gens.map((g) => g.round).filter(Number.isInteger);
  const pendingRound = (rounds.length ? Math.max(...rounds) : 0) + 1; // a generate not started yet
  const roundOf = (g) => (Number.isInteger(g.round) ? g.round : pendingRound);
  const genOf = (img) => {
    const g = byId.get(img.generateId) || byId.get(firstParent.get(img.id));
    return g && g.type === 'generate' ? g : null;
  };

  const block = new Map(); // node id -> block (0 = briefs/references, n = round n)
  for (const n of v.nodes) {
    if (n.type === 'brief' || n.type === 'reference') block.set(n.id, 0);
    else if (n.type === 'generate') block.set(n.id, roundOf(n));
    else if (n.type === 'image') {
      const g = genOf(n);
      block.set(n.id, g ? roundOf(g) : Number.isInteger(n.round) ? n.round : 0);
    }
  }
  // derived nodes: lane depth = hops back to the first non-derived ancestor
  const derived = [];
  for (const n of v.nodes) {
    if (!DERIVED.has(n.type) && block.has(n.id)) continue;
    let depth = 0;
    let cur = n;
    const seen = new Set();
    while (cur && (DERIVED.has(cur.type) || !block.has(cur.id)) && !seen.has(cur.id)) {
      seen.add(cur.id);
      depth++;
      cur = byId.get(firstParent.get(cur.id));
    }
    const b = cur && block.has(cur.id) ? block.get(cur.id) : 0;
    block.set(n.id, b);
    derived.push({ n, depth: Math.max(1, depth), b });
  }

  // block x positions
  const blocks = [...new Set(block.values())].sort((a, b) => a - b);
  const lanes = new Map(blocks.map((b) => [b, 0]));
  for (const d of derived) lanes.set(d.b, Math.max(lanes.get(d.b), d.depth));
  const baseW = (b) => (b === 0 ? GW.brief : GW.generate + SUB_GAP + GW.image);
  const blockX = new Map();
  let x = 0;
  for (const b of blocks) {
    blockX.set(b, x);
    x += baseW(b) + lanes.get(b) * (LANE_W + GAP_X) + GAP_X * 1.4;
  }

  const pos = new Map();
  const place = (n, px, py) => {
    const manual = Number.isFinite(n.x) && Number.isFinite(n.y);
    pos.set(n.id, manual ? { x: n.x, y: n.y } : { x: Math.round(px), y: Math.round(py) });
  };

  // column 0: briefs, then references
  let y = 0;
  const col0 = v.nodes.filter((n) => block.get(n.id) === 0 && (n.type === 'brief' || n.type === 'reference'));
  col0.sort((a, b) => (a.type === b.type ? byAge(a, b) : a.type === 'brief' ? -1 : 1));
  for (const n of col0) {
    place(n, blockX.get(0), y);
    y += GH[n.type] + GAP_Y;
  }

  // rounds: each generate with its images beside it
  const images = v.nodes.filter((n) => n.type === 'image').sort((a, b) => byAge(a, b) || (a.variant || 0) - (b.variant || 0));
  const imgsOf = new Map();
  const orphans = [];
  for (const img of images) {
    const g = genOf(img);
    if (!g) orphans.push(img);
    else {
      if (!imgsOf.has(g.id)) imgsOf.set(g.id, []);
      imgsOf.get(g.id).push(img);
    }
  }
  const cursor = new Map(); // block -> next free y
  for (const g of gens) {
    const b = block.get(g.id);
    const bx = blockX.get(b);
    const top = cursor.get(b) || 0;
    place(g, bx, top);
    const imgs = imgsOf.get(g.id) || [];
    imgs.forEach((img, i) => place(img, bx + GW.generate + SUB_GAP, top + i * (GH.image + GAP_Y)));
    const tall = Math.max(GH.generate, imgs.length * (GH.image + GAP_Y) - GAP_Y);
    cursor.set(b, top + tall + GAP_Y * 2.5);
  }
  for (const img of orphans) {
    const b = block.get(img.id);
    const top = cursor.get(b) || 0;
    place(img, b === 0 ? blockX.get(0) : blockX.get(b) + GW.generate + SUB_GAP, b === 0 ? y : top);
    if (b === 0) y += GH.image + GAP_Y;
    else cursor.set(b, top + GH.image + GAP_Y);
  }

  // derived lanes, next to their first parent, pushed down past what is already in the lane
  derived.sort((a, b) => a.depth - b.depth || byAge(a.n, b.n));
  const taken = new Map(); // `${block}|${depth}` -> [[y0, y1]]
  for (const d of derived) {
    const lx = blockX.get(d.b) + baseW(d.b) + GAP_X + (d.depth - 1) * (LANE_W + GAP_X);
    const parent = pos.get(firstParent.get(d.n.id));
    let ly = parent ? parent.y : 0;
    const hgt = GH[d.n.type] || 140;
    const key = `${d.b}|${d.depth}`;
    const list = taken.get(key) || [];
    for (let again = true; again; ) {
      again = false;
      for (const [y0, y1] of list) {
        if (ly < y1 + GAP_Y && ly + hgt + GAP_Y > y0) {
          ly = y1 + GAP_Y;
          again = true;
        }
      }
    }
    list.push([ly, ly + hgt]);
    taken.set(key, list);
    place(d.n, lx, ly);
  }
  return pos;
}

// ================================================================ cards

const nodeJobs = (v, id) => v.jobs.filter((j) => j.nodeId === id);
const jobTokens = (jobs) => jobs.reduce((n, j) => n + (Number(j.tokens) || 0), 0);

/** Status badges: running (elapsed) / queued, failed, interrupted (+ Retry), liked, rejected, starred. */
function badges(n, jobs) {
  const out = [];
  const running = jobs.filter((j) => j.status === 'running');
  const queued = jobs.filter((j) => j.status === 'queued');
  if (running.length || (n.status === 'running' && !queued.length)) {
    const start = running.length ? Math.min(...running.map((j) => j.startedAt || Date.now())) : n.startedAt || n.updatedAt || n.createdAt || Date.now();
    out.push(h('span', { class: 'badge run', title: running.length ? `${running.length} job(s) running` : 'working' }, h('i', { class: 'dot running' }), h('span', { 'data-start': start }, fmtMs(Date.now() - start))));
  } else if (queued.length || n.status === 'queued') out.push(h('span', { class: 'badge wait' }, 'queued'));
  const failed = jobs.filter((j) => j.status === 'failed');
  const interrupted = jobs.filter((j) => j.status === 'interrupted');
  if (failed.length || n.status === 'failed') {
    const err = (failed[0] && failed[0].error) || n.error || n.processError || 'failed';
    out.push(h('span', { class: 'badge bad', title: String(err) }, failed.length > 1 ? `✕ ${failed.length} failed` : '✕ failed'));
  }
  if (interrupted.length || n.status === 'interrupted') out.push(h('span', { class: 'badge warn', title: 'Vice stopped while this was running' }, 'interrupted'));
  const retry = jobs.filter((j) => RETRYABLE.has(j.status));
  if (retry.length) {
    out.push(
      h('button', {
        class: 'btn small retry',
        title: `Run ${retry.map((j) => j.id).join(', ')} again`,
        onclick: async (e) => {
          e.stopPropagation();
          e.currentTarget.disabled = true;
          for (const j of retry) if ((await act('retry', S.dir, j.id)) === undefined) break;
        },
      }, 'Retry')
    );
  }
  if (n.type === 'image') {
    if (n.starred) out.push(h('span', { class: 'badge star', title: 'starred' }, '★'));
    if (n.status === 'liked') out.push(h('span', { class: 'badge good', title: n.reason || 'liked' }, '♥ liked'));
    if (n.status === 'rejected') out.push(h('span', { class: 'badge bad', title: n.reason || 'rejected' }, '✕ rejected'));
    if (n.processError) out.push(h('span', { class: 'badge warn', title: String(n.processError) }, 'not keyed'));
  }
  return out;
}

/** A framed thumbnail (checkerboard behind keyed transparent pictures). */
function thumbBox(p, label) {
  return h('div', { class: `tb${p ? '' : ' empty'}` }, p ? thumbImg(S.dir, p) : h('span', {}, label || 'no picture yet'));
}

function cardContent(n, v, jobs) {
  const head = h(
    'div',
    { class: 'hd' },
    h('span', { class: 'tag' }, TYPE_LABEL[n.type] || n.type),
    h('span', { class: 'nid' }, n.id),
    Number.isInteger(n.round) && n.type !== 'image' ? h('span', { class: 'mode' }, `R${n.round}`) : null,
    n.type === 'brief' && v.briefId === n.id ? h('span', { class: 'mode on' }, 'active') : null,
    h('span', { class: 'grow' })
  );
  const marks = badges(n, jobs);
  const status = marks.length ? h('div', { class: 'badges' }, ...marks) : null;
  const title = (t) => h('div', { class: 'title', title: t || '' }, t || n.id);
  const line = (t, cls = 'last') => (t ? h('div', { class: cls, title: t }, t) : null);

  switch (n.type) {
    case 'brief':
      return [head, title(n.title), line(n.goal, 'goal'), line(n.palette ? `Palette: ${n.palette}` : ''), status, h('div', { class: 'ft' }, h('span', {}, `${(n.must || []).length} must · ${(n.mustNot || []).length} must-not`))];
    case 'reference': {
      const imgs = n.images || [];
      const first = imgs[0];
      return [head, thumbBox(n.thumb || n.sheet || (first && (first.thumb || first.path)), n.status === 'running' ? 'fetching…' : 'no images'), title(n.title), status, h('div', { class: 'ft' }, h('span', {}, `${imgs.length} image${imgs.length === 1 ? '' : 's'}`), n.source ? h('span', { class: 'mute' }, n.source) : null)];
    }
    case 'generate': {
      const done = jobs.filter((j) => j.status === 'done').length;
      const tok = jobTokens(jobs);
      return [
        head,
        title(n.title),
        line(n.prompt),
        status,
        h(
          'div',
          { class: 'ft' },
          h('span', { class: 'mode' }, n.mode || 'new'),
          h('span', {}, `${n.variants || 1}×`),
          h('span', { class: `key key-${n.keyColor || 'green'}`, title: `key colour: ${n.keyColor || 'green'}` }),
          h('span', { class: 'grow' }),
          jobs.length ? h('span', {}, `${done}/${jobs.length}`) : null,
          tok ? h('span', {}, `${fmtTok(tok)} tok`) : null
        ),
      ];
    }
    case 'image':
      return [
        head,
        thumbBox(n.thumb || n.keyed || n.raw),
        status,
        h('div', { class: 'ft' }, h('span', { class: 'cap', title: n.reason || n.title || '' }, n.reason || (n.title !== n.id ? n.title : '') || (n.variant ? `variant ${n.variant}` : '')), h('span', { class: 'grow' }), (n.notes || []).length ? h('span', { class: 'mute', title: n.notes.map((x) => x.text).join('\n') }, `✎${n.notes.length}`) : null),
      ];
    case 'sheet':
      return [head, thumbBox(n.thumb || n.file, n.status === 'running' ? 'building…' : 'no sheet'), status, h('div', { class: 'ft' }, h('span', {}, `${(n.imageIds || []).length} images`), h('span', { class: 'grow' }), n.file ? h('span', { class: 'mute' }, 'double-click: open') : null)];
    case 'layers': {
      const els = n.elements || [];
      const ok = els.filter((e) => e.status === 'done').length;
      return [head, thumbBox(n.thumb || n.composite, n.status === 'running' ? 'drawing layers…' : 'no PSD yet'), status, h('div', { class: 'ft' }, h('span', {}, `${ok}/${els.length} layers`), h('span', { class: 'grow' }), n.psd ? h('span', { class: 'mode on' }, 'PSD') : null)];
    }
    case 'transform': {
      const p = n.status === 'running' && n.progress;
      const pct = p && p.total ? `${Math.round((100 * p.done) / p.total)}%` : '';
      const empty = n.svg ? 'SVG' : n.status === 'running' ? (n.op === 'flatten' ? `flattening… ${pct}` : 'working…') : 'no output';
      const pic = n.status !== 'running' && (n.thumb || n.file) ? thumbBox(n.thumb || n.file) : h('div', { class: 'tb empty', title: p ? p.text || '' : null }, h('span', {}, empty));
      const info = n.op === 'flatten' && n.status === 'done' && n.tones ? `${n.tones} tones` : n.width ? `${n.width}×${n.height}` : '';
      return [head, pic, status, h('div', { class: 'ft' }, h('span', { class: 'mode' }, n.op || 'transform'), h('span', { class: 'grow' }), info ? h('span', { class: 'mute' }, info) : null)];
    }
    case 'export': {
      const files = n.files || [];
      return [head, title(n.title), line(n.dir), status, h('div', { class: 'ft' }, h('span', { class: 'mode' }, String(n.format || '').toUpperCase()), h('span', {}, `${files.length} file${files.length === 1 ? '' : 's'}`))];
    }
    default:
      return [head, title(n.title), status];
  }
}

function cardClass(n, jobs) {
  const cls = ['node', `t-${n.type}`];
  if (jobs.some((j) => j.status === 'running') || n.status === 'running') cls.push('running');
  else if (jobs.some((j) => j.status === 'queued') || n.status === 'queued') cls.push('queued');
  if (n.type === 'image') cls.push(`m-${n.status || 'new'}`);
  else if (n.status === 'failed' || jobs.some((j) => j.status === 'failed')) cls.push('failed');
  else if (n.status === 'interrupted' || jobs.some((j) => j.status === 'interrupted')) cls.push('interrupted');
  if (n.starred) cls.push('starred');
  if (S.selected.has(n.id)) cls.push('sel');
  return cls.join(' ');
}

// ================================================================ render (throttled)

function scheduleGraph() {
  if (G.timer) return;
  const wait = Math.max(0, THROTTLE_MS - (Date.now() - G.last));
  G.timer = setTimeout(() => {
    G.timer = null;
    G.last = Date.now();
    renderGraph();
  }, wait);
}
RENDERERS.push(scheduleGraph);

function resetGraph(dir) {
  G.dir = dir;
  G.pos = new Map();
  G.els.clear();
  G.sigs.clear();
  G.shapeKey = '';
  G.moved = false;
  S.selected.clear();
  put($('nodes'));
  put($('edges'));
}

function renderGraph() {
  const v = S.view;
  const dir = v ? v.dir : null;
  if (dir !== G.dir) resetGraph(dir);
  const hint = graphHint();
  if (!v) {
    hint.hidden = true;
    renderSelbar();
    return;
  }
  hint.hidden = v.nodes.length > 0;
  const byId = new Map(v.nodes.map((n) => [n.id, n]));
  for (const id of [...S.selected]) if (!byId.has(id)) S.selected.delete(id);

  const shapeKey = `${v.nodes.map((n) => `${n.id}:${n.type}:${n.round ?? ''}:${n.generateId || ''}:${n.x ?? ''},${n.y ?? ''}`).join(';')}|${v.edges.map((e) => `${e.from}>${e.to}`).join(';')}`;
  const shapeChanged = shapeKey !== G.shapeKey;
  if (shapeChanged && !G.drag) {
    G.pos = graphLayout(v);
    for (const [id, el] of G.els) {
      if (byId.has(id)) continue;
      el.remove();
      G.els.delete(id);
      G.sigs.delete(id);
    }
  }
  const nodesBox = $('nodes');
  for (const n of v.nodes) {
    const jobs = nodeJobs(v, n.id);
    let el = G.els.get(n.id);
    if (!el) {
      el = h('div', { 'data-id': n.id });
      bindCard(el, n.id);
      nodesBox.append(el);
      G.els.set(n.id, el);
    }
    const p = G.pos.get(n.id) || { x: 0, y: 0 };
    if (!G.drag || G.drag.id !== n.id) {
      el.style.left = `${p.x}px`;
      el.style.top = `${p.y}px`;
    }
    el.className = cardClass(n, jobs);
    const sig = JSON.stringify([n, jobs, v.briefId === n.id]);
    if (G.sigs.get(n.id) !== sig) {
      G.sigs.set(n.id, sig);
      put(el, ...cardContent(n, v, jobs));
    }
  }
  if (shapeChanged && !G.drag) {
    const first = !G.shapeKey;
    G.shapeKey = shapeKey;
    requestAnimationFrame(() => {
      drawEdges();
      if (first || !G.moved) fit();
    });
  } else drawEdges();
  renderSelbar();
}

function graphHint() {
  let el = $('graph-hint');
  if (!el) {
    el = h('div', { class: 'graph-hint', id: 'graph-hint', hidden: true }, h('b', {}, 'This board is empty.'), h('span', {}, 'Ask Claude in the chat for a brief and a first round of variants.'));
    $('stage').append(el);
  }
  return el;
}

// ================================================================ edges

function anchor(id, side) {
  const p = G.pos.get(id);
  if (!p) return null;
  const el = G.els.get(id);
  const w = el ? el.offsetWidth : 200;
  const hh = el ? el.offsetHeight : 120;
  return { x: side === 'out' ? p.x + w : p.x, y: p.y + Math.min(hh / 2, 60) };
}

function edgeState(target) {
  if (!target) return '';
  if (target.status === 'running' || target.status === 'queued') return ' flow';
  if (target.status === 'failed' || target.status === 'interrupted') return ' bad';
  if (target.type === 'image' && target.status === 'rejected') return ' dim';
  return '';
}

function drawEdges() {
  const v = S.view;
  const g = $('edges');
  put(g);
  if (!v) return;
  const byId = new Map(v.nodes.map((n) => [n.id, n]));
  for (const e of v.edges) {
    const a = anchor(e.from, 'out');
    const b = anchor(e.to, 'in');
    if (!a || !b) continue;
    const dx = Math.max(40, Math.abs(b.x - a.x) / 2);
    const sel = S.selected.has(e.from) || S.selected.has(e.to) ? ' hot' : '';
    g.append(svgEl('path', { d: `M${a.x},${a.y} C${a.x + dx},${a.y} ${b.x - dx},${b.y} ${b.x},${b.y}`, class: `edge kc k-${e.kind || 'derive'}${edgeState(byId.get(e.to))}${sel}` }));
    if (e.kind !== 'output') g.append(svgEl('circle', { cx: b.x, cy: b.y, r: 3, class: `edge-end k-${e.kind || 'derive'}` }));
  }
  let w = 0;
  let hh = 0;
  for (const [id, p] of G.pos) {
    const el = G.els.get(id);
    w = Math.max(w, p.x + (el ? el.offsetWidth : 220) + 40);
    hh = Math.max(hh, p.y + (el ? el.offsetHeight : 180) + 40);
  }
  g.setAttribute('width', Math.max(1, w));
  g.setAttribute('height', Math.max(1, hh));
}

function edgesSoon() {
  if (G.edgeFrame) return;
  G.edgeFrame = requestAnimationFrame(() => {
    G.edgeFrame = 0;
    drawEdges();
  });
}

// ================================================================ selection, drag, open

/** Click: select one; ctrl/cmd/shift-click: add or remove. id null clears. */
function selectNode(id, additive) {
  const sel = S.selected;
  if (!id) sel.clear();
  else if (additive) {
    if (sel.has(id)) sel.delete(id);
    else sel.add(id);
  } else {
    sel.clear();
    sel.add(id);
  }
  for (const [nid, el] of G.els) el.classList.toggle('sel', sel.has(nid));
  edgesSoon();
  renderSelbar();
  render(); // lets the other panels (inspector) follow the selection
}

function openNode(id) {
  const n = S.view && S.view.nodes.find((x) => x.id === id);
  if (!n) return;
  if (n.type === 'image' && (n.keyed || n.raw)) showPreview(S.dir, n.keyed || n.raw, `${n.id}${n.title && n.title !== n.id ? ` · ${n.title}` : ''}`);
  else if (n.type === 'sheet' && n.file) showPreview(S.dir, n.file, sheetCaption(n.numbers));
  else if (n.type === 'reference' && (n.sheet || (n.images && n.images[0]))) showPreview(S.dir, n.sheet || n.images[0].path, n.title || n.id);
  else if ((n.type === 'layers' || n.type === 'transform') && (n.composite || n.file)) showPreview(S.dir, n.composite || n.file, n.title || n.id);
}

function bindCard(el, id) {
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button, a, input, textarea, select')) return;
    e.stopPropagation();
    const p = G.pos.get(id) || { x: 0, y: 0 };
    G.drag = { id, el, sx: e.clientX, sy: e.clientY, x0: p.x, y0: p.y, moved: false, additive: e.ctrlKey || e.metaKey || e.shiftKey };
    el.setPointerCapture(e.pointerId);
  });
  el.addEventListener('pointermove', (e) => {
    const d = G.drag;
    if (!d || d.id !== id) return;
    const dx = (e.clientX - d.sx) / G.cam.k;
    const dy = (e.clientY - d.sy) / G.cam.k;
    if (!d.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
    d.moved = true;
    el.classList.add('dragging');
    const p = { x: Math.round(d.x0 + dx), y: Math.round(d.y0 + dy) };
    G.pos.set(id, p);
    el.style.left = `${p.x}px`;
    el.style.top = `${p.y}px`;
    edgesSoon();
  });
  const end = (e, cancelled) => {
    const d = G.drag;
    if (!d || d.id !== id) return;
    G.drag = null;
    el.classList.remove('dragging');
    if (d.moved) {
      const p = G.pos.get(id);
      api('moveNode', S.dir, id, p.x, p.y).catch((err) => alertBox(err));
    } else if (!cancelled) selectNode(id, d.additive);
  };
  el.addEventListener('pointerup', (e) => end(e, false));
  el.addEventListener('pointercancel', (e) => end(e, true));
  el.addEventListener('dblclick', (e) => {
    if (e.target.closest('button')) return;
    openNode(id);
  });
}

document.addEventListener(
  'keydown',
  (e) => {
    // capture phase: runs before core.js closes a modal or the preview with the same key
    if (e.key !== 'Escape' || !$('modal').hidden || !$('preview').hidden) return;
    if (typeof S !== 'undefined' && S.selected.size) selectNode(null);
  },
  true
);

// ================================================================ selection bar and Sheet

const sheetCaption = (numbers) => `Sheet: ${(numbers || []).map((x) => `${x.n} = ${x.id}`).join(', ')}`;

function renderSelbar() {
  const bar = $('selbar');
  const v = S.view;
  const ids = v ? [...S.selected].filter((id) => v.nodes.some((n) => n.id === id)) : [];
  if (ids.length < 2) {
    bar.hidden = true;
    put(bar);
    return;
  }
  const imgs = ids.filter((id) => v.nodes.find((n) => n.id === id).type === 'image');
  put(
    bar,
    h('span', { class: 'sb-count' }, `${ids.length} selected${imgs.length !== ids.length ? ` · ${imgs.length} image${imgs.length === 1 ? '' : 's'}` : ''}`),
    imgs.length >= 2
      ? h('button', { class: 'btn primary small', disabled: G.sheetBusy, title: 'One numbered contact sheet, in the order you selected them', onclick: () => makeSheet(imgs) }, G.sheetBusy ? 'Making sheet…' : `Sheet of ${imgs.length}`)
      : h('span', { class: 'hint' }, 'Select 2 or more images for a sheet'),
    h('button', { class: 'btn ghost small', onclick: () => selectNode(null) }, 'Clear')
  );
  bar.hidden = false;
}

/** ONE numbered contact sheet of the images, shown in the one preview overlay. */
async function makeSheet(ids) {
  if (G.sheetBusy) return;
  G.sheetBusy = true;
  renderSelbar();
  try {
    const res = await act('sheet', S.dir, ids);
    if (res && res.file) showPreview(S.dir, res.file, sheetCaption(res.numbers));
  } finally {
    G.sheetBusy = false;
    renderSelbar();
  }
}

// ================================================================ camera

function applyCam() {
  $('world').style.transform = `translate(${G.cam.x}px, ${G.cam.y}px) scale(${G.cam.k})`;
}

function fit() {
  if (!G.pos.size) return;
  const vp = $('viewport').getBoundingClientRect();
  if (!vp.width || !vp.height) return;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const [id, p] of G.pos) {
    const el = G.els.get(id);
    x0 = Math.min(x0, p.x);
    y0 = Math.min(y0, p.y);
    x1 = Math.max(x1, p.x + (el ? el.offsetWidth : 200));
    y1 = Math.max(y1, p.y + (el ? el.offsetHeight : 160));
  }
  const pad = 50;
  const k = Math.max(0.25, Math.min(1.1, (vp.width - pad * 2) / Math.max(1, x1 - x0), (vp.height - pad * 2 - 30) / Math.max(1, y1 - y0)));
  G.cam = { k, x: (vp.width - (x1 - x0) * k) / 2 - x0 * k, y: pad + (vp.height - pad * 2 - 30 - (y1 - y0) * k) / 2 - y0 * k };
  applyCam();
}

function zoomAt(mx, my, factor) {
  const k = Math.max(0.2, Math.min(2.5, G.cam.k * factor));
  G.cam.x = mx - ((mx - G.cam.x) * k) / G.cam.k;
  G.cam.y = my - ((my - G.cam.y) * k) / G.cam.k;
  G.cam.k = k;
  G.moved = true;
  applyCam();
}

(function camera() {
  const vp = $('viewport');
  let pan = null;
  vp.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.node') || e.button !== 0) return;
    pan = { x: e.clientX, y: e.clientY, cx: G.cam.x, cy: G.cam.y, moved: false };
    vp.setPointerCapture(e.pointerId);
    vp.classList.add('panning');
  });
  vp.addEventListener('pointermove', (e) => {
    if (!pan) return;
    const dx = e.clientX - pan.x;
    const dy = e.clientY - pan.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) pan.moved = true;
    G.cam.x = pan.cx + dx;
    G.cam.y = pan.cy + dy;
    applyCam();
  });
  const stop = () => {
    if (pan && pan.moved) G.moved = true;
    else if (pan && S.selected.size) selectNode(null);
    pan = null;
    vp.classList.remove('panning');
  };
  vp.addEventListener('pointerup', stop);
  vp.addEventListener('pointercancel', stop);
  vp.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const r = vp.getBoundingClientRect();
      zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.0015));
    },
    { passive: false }
  );
  $('z-fit').onclick = () => {
    G.moved = false;
    fit();
  };
  $('z-in').onclick = () => {
    const r = vp.getBoundingClientRect();
    zoomAt(r.width / 2, r.height / 2, 1.2);
  };
  $('z-out').onclick = () => {
    const r = vp.getBoundingClientRect();
    zoomAt(r.width / 2, r.height / 2, 1 / 1.2);
  };
  // the stage changes size with the window and the side panel
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => !G.moved && fit()).observe(vp);
  else window.addEventListener('resize', () => !G.moved && fit());
  applyCam();
})();

// running badges tick every second without re-rendering
setInterval(() => {
  if (document.hidden) return;
  for (const el of document.querySelectorAll('#nodes [data-start]')) el.textContent = fmtMs(Date.now() - Number(el.dataset.start));
}, 1000);
