'use strict';

// The Artboard data model: a graph of nodes (brief, reference, generate, image, transform,
// sheet, layers, export) joined by lineage edges, grouped into rounds, plus the taste memory
// (keep / avoid lines learned from likes and rejects) and the jobs that produce images.
// Pure Node: no Electron, no vice object. One Board instance owns one board folder:
//
//   <project>/<root>/<board-name>/board.json     the state below (written atomically)
//   <project>/<root>/<board-name>/images/<id>/   raw.png, keyed.png, thumb.png of an image node
//   <project>/<root>/<board-name>/jobs/<id>/     prompt and log of a job
//
// File paths inside the state are stored RELATIVE to the board folder (forward slashes), so a
// board survives being moved; use board.abs(rel) to resolve them.

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const { writeJsonAtomic, readJson, ensureDir } = require('./store');

const STATE_VERSION = 1;
const BOARD_FILE = 'board.json';
const DEFAULT_ROOT = '.artboard';

/**
 * @typedef {Object} BaseNode
 * @property {string} id       short readable id, e.g. 'img-7'
 * @property {string} type     one of NODE_TYPES
 * @property {string} title
 * @property {number} createdAt
 * @property {number} [updatedAt]
 * @property {number} [x]      optional layout position (UI)
 * @property {number} [y]
 * @property {string} status   images: 'new'|'liked'|'rejected'; others: 'idle'|'queued'|'running'|'done'|'failed'|'interrupted'
 */

/**
 * Per-type defaults and id prefixes. Data fields:
 * - brief:     {goal, palette, must:[], mustNot:[]}
 * - reference: {images:[{path, label, source:'file'|'screenshot'|'steam', appid?}], sheet?}
 * - generate:  {prompt, refs:[node id or path], variants 1-4, keyColor 'green'|'magenta',
 *               mode 'new'|'refine'|'recolor'|'restyle'|'variants'|'layer', briefId, jobIds:[], round}
 * - image:     {raw, keyed, thumb, width, height, status 'new'|'liked'|'rejected', reason,
 *               notes:[{text, at}], starred, round, promptSent, jobId}
 * - transform: {op 'key'|'vectorize'|'resize', params, outputs:[]}
 * - sheet:     {imageIds:[], file}
 * - layers:    {elements:[{name, group}], psd, report}
 * - export:    {format 'png'|'psd'|'svg', dir, files:[]}
 */
const NODE_TYPES = {
  brief: { prefix: 'brief', status: 'idle', data: () => ({ goal: '', palette: '', must: [], mustNot: [] }) },
  reference: { prefix: 'ref', status: 'idle', data: () => ({ images: [], sheet: null }) },
  generate: {
    prefix: 'gen',
    status: 'idle',
    data: () => ({ prompt: '', refs: [], variants: 4, keyColor: null, mode: 'new', briefId: null, jobIds: [], round: null }),
  },
  image: {
    prefix: 'img',
    status: 'new',
    data: () => ({
      raw: null,
      keyed: null,
      thumb: null,
      width: 0,
      height: 0,
      reason: '',
      notes: [],
      starred: false,
      round: null,
      promptSent: '',
      jobId: null,
    }),
  },
  transform: { prefix: 'tf', status: 'idle', data: () => ({ op: 'key', params: {}, outputs: [] }) },
  sheet: { prefix: 'sheet', status: 'idle', data: () => ({ imageIds: [], file: null }) },
  layers: { prefix: 'layers', status: 'idle', data: () => ({ elements: [], psd: null, report: null }) },
  export: { prefix: 'exp', status: 'idle', data: () => ({ format: 'png', dir: '', files: [] }) },
};

const GENERATE_MODES = ['new', 'refine', 'recolor', 'restyle', 'variants', 'layer'];
const KEY_COLORS = ['green', 'magenta'];
const TRANSFORM_OPS = ['key', 'vectorize', 'resize', 'flatten'];
const IMAGE_STATUSES = ['new', 'liked', 'rejected'];
const JOB_STATUSES = ['queued', 'running', 'done', 'failed', 'interrupted', 'cancelled'];
const ACTIVE_JOB = new Set(['queued', 'running']);

/** Fields a caller may not overwrite through updateNode. */
const LOCKED_FIELDS = new Set(['id', 'type', 'createdAt']);

/** Turns a board name into a safe folder name ('Crosshaven Logo!' -> 'crosshaven-logo'). */
function slugify(name) {
  const s = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 64);
  return s || 'board';
}

/** A fresh, empty board state. */
function emptyState(name, project, now = Date.now()) {
  return {
    version: STATE_VERSION,
    name,
    project,
    dir: '',
    createdAt: now,
    updatedAt: now,
    counters: {},
    nodes: {},
    edges: [],
    rounds: [],
    taste: [],
    jobs: {},
    settings: { keyColor: 'green', provider: 'codex' },
  };
}

function clampVariants(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return 4;
  return Math.min(4, Math.max(1, n));
}

function cleanText(s) {
  return String(s == null ? '' : s).trim();
}

/** Throws when type-specific fields of a node are invalid; normalizes what it can. */
function normalizeNode(node) {
  if (node.type === 'generate') {
    node.variants = clampVariants(node.variants);
    if (node.keyColor != null && !KEY_COLORS.includes(node.keyColor)) throw new Error(`bad keyColor: ${node.keyColor}`);
    if (!GENERATE_MODES.includes(node.mode)) throw new Error(`bad generate mode: ${node.mode}`);
    if (!Array.isArray(node.refs)) node.refs = node.refs ? [node.refs] : [];
    if (!Array.isArray(node.jobIds)) node.jobIds = [];
  } else if (node.type === 'brief') {
    for (const k of ['must', 'mustNot']) {
      if (!Array.isArray(node[k])) node[k] = node[k] ? [String(node[k])] : [];
      node[k] = node[k].map(cleanText).filter(Boolean);
    }
  } else if (node.type === 'image') {
    if (!IMAGE_STATUSES.includes(node.status)) throw new Error(`bad image status: ${node.status}`);
    if (!Array.isArray(node.notes)) node.notes = [];
  } else if (node.type === 'transform') {
    if (!TRANSFORM_OPS.includes(node.op)) throw new Error(`bad transform op: ${node.op}`);
  }
  return node;
}

/** Edge kind used when the caller does not name one, from the two node types. */
function inferEdgeKind(from, to) {
  if (from.type === 'brief') return 'brief';
  if (from.type === 'generate' && to.type === 'image') return 'output';
  if (to.type === 'generate') return 'ref';
  if (to.type === 'sheet') return 'sheet';
  if (to.type === 'layers') return 'layers';
  if (to.type === 'export') return 'export';
  return 'derive';
}

/**
 * One art-direction board. Emits 'change' after every mutation (the board is then saved
 * with a short debounce; call flush() before exiting).
 */
class Board extends EventEmitter {
  /**
   * @param {string} dir    the board folder (holds board.json)
   * @param {object} state  the state object (see emptyState)
   * @param {{saveDelay?: number, now?: () => number}} [opts]
   */
  constructor(dir, state, opts = {}) {
    super();
    this.dir = path.resolve(dir);
    this.state = state;
    this.state.dir = this.dir; // informational only; refreshed on every open so moved boards still work
    this.saveDelay = opts.saveDelay == null ? 250 : opts.saveDelay;
    this.now = opts.now || Date.now;
    this.saveTimer = null;
  }

  // ------------------------------------------------------------------ create / open / save

  /**
   * Creates a new board folder <project>/<root>/<slug(name)>/ with images/ and jobs/ and
   * writes the first board.json. Throws when a board already exists there.
   * @param {string} project  project folder
   * @param {string} name     display name of the board
   * @param {{root?: string, saveDelay?: number, now?: () => number}} [opts]
   */
  static create(project, name, opts = {}) {
    const root = opts.root || DEFAULT_ROOT;
    const dir = path.resolve(project, root, slugify(name));
    if (fs.existsSync(path.join(dir, BOARD_FILE))) throw new Error(`a board already exists at ${dir}`);
    ensureDir(path.join(dir, 'images'));
    ensureDir(path.join(dir, 'jobs'));
    const now = (opts.now || Date.now)();
    const board = new Board(dir, emptyState(String(name || 'board'), path.resolve(project), now), opts);
    board.save();
    return board;
  }

  /**
   * Loads <dir>/board.json and marks jobs that were still queued or running (Vice stopped or
   * crashed meanwhile) as interrupted. Throws when there is no readable board.json.
   */
  static open(dir, opts = {}) {
    const file = path.join(dir, BOARD_FILE);
    const state = readJson(file, null);
    if (!state || typeof state !== 'object' || !state.nodes) throw new Error(`no board at ${dir}`);
    const fresh = emptyState(state.name || path.basename(dir), state.project || '', state.createdAt);
    const merged = { ...fresh, ...state, settings: { ...fresh.settings, ...(state.settings || {}) } };
    const board = new Board(dir, merged, opts);
    ensureDir(path.join(board.dir, 'images'));
    ensureDir(path.join(board.dir, 'jobs'));
    if (board.recoverInterrupted().length) board.save();
    return board;
  }

  /** Opens the board <project>/<root>/<slug(name)> or creates it when missing. */
  static openOrCreate(project, name, opts = {}) {
    const dir = path.resolve(project, opts.root || DEFAULT_ROOT, slugify(name));
    if (fs.existsSync(path.join(dir, BOARD_FILE))) return Board.open(dir, opts);
    return Board.create(project, name, opts);
  }

  get file() {
    return path.join(this.dir, BOARD_FILE);
  }

  get name() {
    return this.state.name;
  }

  /** Writes board.json now (atomically) and cancels a pending debounced save. */
  save() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    writeJsonAtomic(this.file, this.state);
  }

  /** Schedules a save after `saveDelay` ms; repeated calls coalesce into one write. */
  saveSoon() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try {
        this.save();
      } catch (err) {
        this.emit('error-save', err);
      }
    }, this.saveDelay);
    if (this.saveTimer.unref) this.saveTimer.unref();
  }

  /** Writes a pending debounced save right away. No-op when nothing is pending. */
  flush() {
    if (this.saveTimer) this.save();
  }

  /** Bumps updatedAt, schedules a save and emits 'change'. */
  changed() {
    this.state.updatedAt = this.now();
    this.saveSoon();
    this.emit('change');
  }

  // ------------------------------------------------------------------ paths

  /** Resolves a board-relative path (absolute paths pass through). */
  abs(rel) {
    if (!rel) return null;
    return path.isAbsolute(rel) ? path.normalize(rel) : path.resolve(this.dir, rel);
  }

  /** Makes a path relative to the board folder (forward slashes); paths outside stay absolute. */
  rel(p) {
    if (!p) return null;
    const abs = path.resolve(this.dir, p);
    const r = path.relative(this.dir, abs);
    if (!r || r.startsWith('..') || path.isAbsolute(r)) return abs;
    return r.split(path.sep).join('/');
  }

  /** Folder for the files of an image (or other) node: images/<id>/ (created). */
  nodeDir(id) {
    return ensureDir(path.join(this.dir, 'images', id));
  }

  /** Folder for a job's prompt and log: jobs/<id>/ (created). */
  jobDir(id) {
    return ensureDir(path.join(this.dir, 'jobs', id));
  }

  // ------------------------------------------------------------------ ids

  /** Next id for a prefix: 'img-1', 'img-2', ... (counters live in the state). */
  nextId(prefix) {
    const c = this.state.counters;
    let n = (c[prefix] || 0) + 1;
    while (this.state.nodes[`${prefix}-${n}`] || this.state.jobs[`${prefix}-${n}`]) n++;
    c[prefix] = n;
    return `${prefix}-${n}`;
  }

  // ------------------------------------------------------------------ nodes

  /** The node with this id, or null. */
  get(id) {
    return this.state.nodes[id] || null;
  }

  /** The node with this id; throws when missing. */
  need(id) {
    const n = this.get(id);
    if (!n) throw new Error(`no node ${id}`);
    return n;
  }

  /** All nodes, optionally of one type, in creation order. */
  nodes(type) {
    const all = Object.values(this.state.nodes);
    return (type ? all.filter((n) => n.type === type) : all).sort((a, b) => a.createdAt - b.createdAt || 0);
  }

  /**
   * Adds a node. `parents` (ids, or {id, kind}) get an edge to the new node. A generate node
   * also gets edges from its briefId ('brief') and from refs that are node ids ('ref'). A node
   * with a `round` is listed in that round (the round is created when missing).
   * @param {string} type  one of NODE_TYPES
   * @param {object} [data]  type fields plus optional title, x, y, status
   * @param {{parents?: Array<string|{id: string, kind?: string}>}} [opts]
   * @returns {object} the new node
   */
  addNode(type, data = {}, opts = {}) {
    const spec = NODE_TYPES[type];
    if (!spec) throw new Error(`unknown node type: ${type}`);
    const parents = (opts.parents || []).map((p) => (typeof p === 'string' ? { id: p } : p));
    for (const p of parents) this.need(p.id);
    const id = this.nextId(spec.prefix);
    const node = normalizeNode({
      ...spec.data(),
      ...data,
      id,
      type,
      title: cleanText(data.title) || id,
      createdAt: this.now(),
      status: data.status || spec.status,
    });
    if (type === 'generate' && node.keyColor == null) node.keyColor = this.state.settings.keyColor || 'green';
    this.state.nodes[id] = node;
    const links = [...parents];
    if (type === 'generate') {
      if (node.briefId && this.get(node.briefId)) links.push({ id: node.briefId, kind: 'brief' });
      for (const r of node.refs) if (typeof r === 'string' && this.get(r)) links.push({ id: r, kind: 'ref' });
    }
    for (const p of links) this.link(p.id, id, p.kind, { silent: true });
    if (Number.isInteger(node.round)) this.addToRound(node.round, id, { silent: true });
    this.changed();
    return node;
  }

  /** Shallow-merges `patch` into a node (id, type and createdAt cannot change). */
  updateNode(id, patch = {}) {
    const node = this.need(id);
    const next = { ...node };
    for (const [k, v] of Object.entries(patch)) if (!LOCKED_FIELDS.has(k)) next[k] = v;
    next.updatedAt = this.now();
    normalizeNode(next);
    this.state.nodes[id] = next;
    if (Number.isInteger(next.round) && next.round !== node.round) this.addToRound(next.round, id, { silent: true });
    this.changed();
    return next;
  }

  /** Removes a node, its edges and its round entries. Returns true when it existed. */
  removeNode(id) {
    if (!this.state.nodes[id]) return false;
    delete this.state.nodes[id];
    this.state.edges = this.state.edges.filter((e) => e.from !== id && e.to !== id);
    for (const r of this.state.rounds) r.nodeIds = r.nodeIds.filter((n) => n !== id);
    this.changed();
    return true;
  }

  // ------------------------------------------------------------------ edges / lineage

  /**
   * Adds an edge from -> to (no duplicates, no self loops). `kind` defaults from the types:
   * brief, ref, output, sheet, layers, export or derive. Returns the edge.
   */
  link(from, to, kind, opts = {}) {
    const a = this.need(from);
    const b = this.need(to);
    if (from === to) throw new Error('cannot link a node to itself');
    const k = kind || inferEdgeKind(a, b);
    let edge = this.state.edges.find((e) => e.from === from && e.to === to && e.kind === k);
    if (!edge) {
      edge = { from, to, kind: k };
      this.state.edges.push(edge);
      if (!opts.silent) this.changed();
    }
    return edge;
  }

  /** Removes edges from -> to (of one kind, or all kinds). Returns how many went. */
  unlink(from, to, kind) {
    const before = this.state.edges.length;
    this.state.edges = this.state.edges.filter((e) => !(e.from === from && e.to === to && (!kind || e.kind === kind)));
    const gone = before - this.state.edges.length;
    if (gone) this.changed();
    return gone;
  }

  /** Parent nodes of `id` (sources of edges into it), optionally of one edge kind. */
  parentsOf(id, kind) {
    return this.state.edges
      .filter((e) => e.to === id && (!kind || e.kind === kind))
      .map((e) => this.get(e.from))
      .filter(Boolean);
  }

  /** Child nodes of `id` (targets of edges out of it), optionally of one edge kind. */
  childrenOf(id, kind) {
    return this.state.edges
      .filter((e) => e.from === id && (!kind || e.kind === kind))
      .map((e) => this.get(e.to))
      .filter(Boolean);
  }

  /**
   * Ancestors of a node, nearest first (breadth-first up the edges), stopping at briefs: a brief
   * is included but not walked past. The node itself is not included.
   */
  lineage(id) {
    this.need(id);
    const seen = new Set([id]);
    const out = [];
    let frontier = [id];
    while (frontier.length) {
      const next = [];
      for (const cur of frontier) {
        const curNode = this.get(cur);
        if (cur !== id && curNode && curNode.type === 'brief') continue;
        for (const p of this.parentsOf(cur)) {
          if (seen.has(p.id)) continue;
          seen.add(p.id);
          out.push(p);
          next.push(p.id);
        }
      }
      frontier = next;
    }
    return out;
  }

  /** The brief that governs a node: its own briefId, else the nearest brief in its lineage. */
  briefOf(id) {
    const node = this.need(id);
    if (node.type === 'brief') return node;
    if (node.briefId && this.get(node.briefId)) return this.get(node.briefId);
    return this.lineage(id).find((n) => n.type === 'brief') || null;
  }

  // ------------------------------------------------------------------ rounds

  /** The latest round number (0 when none yet). */
  currentRound() {
    const r = this.state.rounds;
    return r.length ? r[r.length - 1].n : 0;
  }

  /** Starts a new round and returns its number (1, 2, ...). */
  nextRound() {
    const n = this.currentRound() + 1;
    this.state.rounds.push({ n, createdAt: this.now(), nodeIds: [] });
    this.changed();
    return n;
  }

  /** Lists a node in round `n` (creating missing rounds up to n). */
  addToRound(n, id, opts = {}) {
    while (this.currentRound() < n) this.state.rounds.push({ n: this.currentRound() + 1, createdAt: this.now(), nodeIds: [] });
    const round = this.state.rounds.find((r) => r.n === n);
    if (!round) throw new Error(`no round ${n}`);
    if (!round.nodeIds.includes(id)) round.nodeIds.push(id);
    if (!opts.silent) this.changed();
    return round;
  }

  // ------------------------------------------------------------------ marks and taste

  /**
   * Marks an image node. `status` 'liked' with a reason adds a 'keep' taste line, 'rejected'
   * with a reason adds an 'avoid' line; flipping a mark drops the opposite lines that came from
   * this node, and 'new' clears them. `note` is appended to the node's notes, `starred` sets the star.
   * @param {string} id
   * @param {{status?: string, reason?: string, note?: string, starred?: boolean}} m
   * @returns {object} the updated node
   */
  mark(id, m = {}) {
    const node = this.need(id);
    if (node.type !== 'image') throw new Error(`only images can be marked (${id} is a ${node.type})`);
    const now = this.now();
    const reason = cleanText(m.reason);
    if (m.status != null) {
      if (!IMAGE_STATUSES.includes(m.status)) throw new Error(`bad mark status: ${m.status}`);
      node.status = m.status;
      node.reason = reason;
      const keepKind = m.status === 'liked' ? 'keep' : m.status === 'rejected' ? 'avoid' : null;
      this.state.taste = this.state.taste.filter((t) => !(t.from === id && t.auto && t.kind !== keepKind));
      if (keepKind && reason) {
        const dup = this.state.taste.find((t) => t.kind === keepKind && t.text.toLowerCase() === reason.toLowerCase());
        if (!dup) this.state.taste.push(this.tasteEntry(keepKind, reason, id, true));
      }
    } else if (reason) {
      node.reason = reason;
    }
    const note = cleanText(m.note);
    if (note) node.notes = [...(node.notes || []), { text: note, at: now }];
    if (m.starred != null) node.starred = !!m.starred;
    node.updatedAt = now;
    this.changed();
    return node;
  }

  tasteEntry(kind, text, from, auto = false) {
    if (kind !== 'keep' && kind !== 'avoid') throw new Error(`bad taste kind: ${kind}`);
    const t = cleanText(text);
    if (!t) throw new Error('taste text is empty');
    const entry = { id: this.nextId('taste'), kind, text: t, from: from || 'user', at: this.now(), enabled: true };
    if (auto) entry.auto = true;
    return entry;
  }

  /** Adds a taste line typed by the user (or given by Claude). Returns the entry. */
  addTaste(kind, text, from = 'user') {
    const entry = this.tasteEntry(kind, text, from);
    this.state.taste.push(entry);
    this.changed();
    return entry;
  }

  /** Edits a taste line ({kind, text, enabled}). An edited line is no longer tied to a mark. */
  updateTaste(id, patch = {}) {
    const entry = this.state.taste.find((t) => t.id === id);
    if (!entry) throw new Error(`no taste entry ${id}`);
    if (patch.kind != null) {
      if (patch.kind !== 'keep' && patch.kind !== 'avoid') throw new Error(`bad taste kind: ${patch.kind}`);
      entry.kind = patch.kind;
    }
    if (patch.text != null) {
      const t = cleanText(patch.text);
      if (!t) throw new Error('taste text is empty');
      entry.text = t;
    }
    if (patch.enabled != null) entry.enabled = !!patch.enabled;
    delete entry.auto;
    entry.at = this.now();
    this.changed();
    return entry;
  }

  /** Removes a taste line. Returns true when it existed. */
  removeTaste(id) {
    const before = this.state.taste.length;
    this.state.taste = this.state.taste.filter((t) => t.id !== id);
    if (this.state.taste.length === before) return false;
    this.changed();
    return true;
  }

  /** Enabled taste lines as plain text, for prompt building: {keep: [...], avoid: [...]}. */
  tasteLines() {
    const out = { keep: [], avoid: [] };
    for (const t of this.state.taste) if (t.enabled !== false) out[t.kind].push(t.text);
    return out;
  }

  // ------------------------------------------------------------------ jobs

  /**
   * Adds a job (status 'queued'). `data.nodeId` ties it to a node (its jobIds list gets the id).
   * Typical fields: {kind: 'generate'|'layers'|'vectorize'|..., nodeId, provider, variant}.
   */
  addJob(data = {}) {
    const id = this.nextId('job');
    const job = { status: 'queued', ...data, id, createdAt: this.now() };
    if (!JOB_STATUSES.includes(job.status)) throw new Error(`bad job status: ${job.status}`);
    this.state.jobs[id] = job;
    const node = job.nodeId && this.get(job.nodeId);
    if (node) node.jobIds = [...(Array.isArray(node.jobIds) ? node.jobIds : []), id];
    this.changed();
    return job;
  }

  /** The job with this id, or null. */
  job(id) {
    return this.state.jobs[id] || null;
  }

  /** Merges `patch` into a job; sets startedAt / endedAt when the status moves. */
  updateJob(id, patch = {}) {
    const job = this.state.jobs[id];
    if (!job) throw new Error(`no job ${id}`);
    if (patch.status != null && !JOB_STATUSES.includes(patch.status)) throw new Error(`bad job status: ${patch.status}`);
    const now = this.now();
    if (patch.status === 'running' && job.status !== 'running') job.startedAt = now;
    if (patch.status && !ACTIVE_JOB.has(patch.status) && ACTIVE_JOB.has(job.status)) job.endedAt = now;
    Object.assign(job, patch, { id, updatedAt: now });
    this.changed();
    return job;
  }

  /**
   * Turns every queued or running job into 'interrupted' (and its node too, when that node is
   * still queued or running). Called by Board.open. Returns the affected job ids.
   */
  recoverInterrupted() {
    const hit = [];
    const now = this.now();
    for (const job of Object.values(this.state.jobs)) {
      if (!ACTIVE_JOB.has(job.status)) continue;
      job.status = 'interrupted';
      job.endedAt = now;
      job.error = job.error || 'Vice stopped while this job was running. Retry it.';
      hit.push(job.id);
      const node = job.nodeId && this.get(job.nodeId);
      if (node && ACTIVE_JOB.has(node.status)) node.status = 'interrupted';
    }
    for (const node of Object.values(this.state.nodes)) {
      if (node.type !== 'image' && ACTIVE_JOB.has(node.status)) node.status = 'interrupted';
    }
    if (hit.length) this.state.updatedAt = now;
    return hit;
  }

  // ------------------------------------------------------------------ view

  /** Compact JSON for the UI: nodes (without long prompts), edges, rounds, taste, job summaries. */
  toView() {
    const s = this.state;
    const nodes = this.nodes().map((n) => {
      const v = { ...n };
      if (typeof v.promptSent === 'string') {
        v.hasPrompt = v.promptSent.length > 0;
        delete v.promptSent;
      }
      if (typeof v.prompt === 'string' && v.prompt.length > 400) v.prompt = `${v.prompt.slice(0, 400)}…`;
      return v;
    });
    const jobs = Object.values(s.jobs).map((j) => ({
      id: j.id,
      kind: j.kind || null,
      nodeId: j.nodeId || null,
      status: j.status,
      createdAt: j.createdAt,
      startedAt: j.startedAt || null,
      endedAt: j.endedAt || null,
      error: j.error || null,
      tokens: j.tokens || null,
    }));
    return {
      name: s.name,
      project: s.project,
      dir: this.dir,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      settings: { ...s.settings },
      nodes,
      edges: s.edges.map((e) => ({ ...e })),
      rounds: s.rounds.map((r) => ({ ...r, nodeIds: [...r.nodeIds] })),
      taste: s.taste.map((t) => ({ ...t })),
      jobs,
      running: jobs.filter((j) => ACTIVE_JOB.has(j.status)).length,
    };
  }
}

/**
 * Lists the boards under <project>/<root>/: [{name, slug, dir, updatedAt, nodes}], newest first.
 * Folders without a readable board.json are skipped.
 */
function listBoards(project, root = DEFAULT_ROOT) {
  const base = path.resolve(project, root || DEFAULT_ROOT);
  let entries;
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dir = path.join(base, e.name);
    const state = readJson(path.join(dir, BOARD_FILE), null);
    if (!state || !state.nodes) continue;
    out.push({
      name: state.name || e.name,
      slug: e.name,
      dir,
      updatedAt: state.updatedAt || state.createdAt || 0,
      nodes: Object.keys(state.nodes).length,
    });
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

module.exports = {
  Board,
  listBoards,
  slugify,
  emptyState,
  NODE_TYPES,
  GENERATE_MODES,
  KEY_COLORS,
  TRANSFORM_OPS,
  IMAGE_STATUSES,
  JOB_STATUSES,
  BOARD_FILE,
  DEFAULT_ROOT,
};
