'use strict';

// The Artboard service: the one place the backend, the agent tools and the UI buttons call to
// change a board. It keeps the open boards (one JobRunner each) and implements the node
// operations: brief, references (files, screenshots, a Steam logo board), generate, branch,
// mark + taste memory, contact sheets, details and export. Layers -> PSD lives in
// lib/layers-pipeline.js and the Transform operations (key, vectorize, resize) in
// lib/transform.js; this class exposes them. export(svg) vectorizes an image without an SVG
// through hooks.vectorize, which defaults to this.vectorize().
//
// No Electron and no `vice` object here: everything it needs is injected, so tests drive it
// with a fake codex and a fake fetch.

const fs = require('fs');
const path = require('path');
const { Board, listBoards, slugify, DEFAULT_ROOT } = require('./board');
const { JobRunner, waitCommand, WAKE_KINDS } = require('./jobs');
const { buildPrompt, pickKeyColor } = require('./prompt');
const { runImg } = require('./py');
const { pngSize } = require('./png');
const { ensureDir } = require('./store');
const pipeline = require('./layers-pipeline');
const transforms = require('./transform');
const flattenTones = require('./flatten');

const STEAM_SEARCH = 'https://store.steampowered.com/api/storesearch/?term=%s&l=english&cc=us';
const STEAM_LOGO = 'https://cdn.cloudflare.steamstatic.com/steam/apps/%s/logo.png';
const FETCH_TIMEOUT_MS = 20000;
const THUMB_SIZE = 256;
const BRANCH_MODES = ['refine', 'recolor', 'restyle', 'variants'];
const EXPORT_FORMATS = ['png', 'psd', 'svg'];
const IMAGE_EXT = /\.(png|jpe?g|webp|bmp|gif)$/i;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ATTACHABLE = new Set(['image', 'reference', 'sheet']);

// ------------------------------------------------------------------ small helpers

function oneLine(s) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
}

/** A string (one item per line or ';'-separated) or an array -> clean list. */
function splitList(v) {
  if (v == null) return [];
  const items = Array.isArray(v) ? v : String(v).split(/\r?\n|;/);
  return items.map((x) => oneLine(x).replace(/^[-*•]\s*/, '')).filter(Boolean);
}

function short(s, n = 48) {
  const t = oneLine(s);
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

/** A file-name-safe version of a name (ASCII letters, digits, dot, dash, underscore). */
function safeName(name, fallback = 'file') {
  const s = String(name || '')
    .replace(/[^\w.-]+/g, '_')
    .replace(/^[_.]+|_+$/g, '')
    .slice(0, 80);
  return s || fallback;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** `<dir>/<base><ext>`, or `<base>-2<ext>`, `-3`... when taken (never overwrites). */
function uniquePath(dir, base, ext) {
  let p = path.join(dir, `${base}${ext}`);
  for (let i = 2; fs.existsSync(p); i++) p = path.join(dir, `${base}-${i}${ext}`);
  return p;
}

function tailLines(file, n) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    return lines.slice(-n);
  } catch {
    return [];
  }
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function sizeOf(file) {
  try {
    return pngSize(file);
  } catch {
    return { width: 0, height: 0 };
  }
}

function isAppId(g) {
  return (typeof g === 'number' && Number.isInteger(g) && g > 0) || (typeof g === 'string' && /^\d+$/.test(g.trim()));
}

// ------------------------------------------------------------------ service

class Artboard {
  /**
   * @param {object} [o]
   * @param {() => object} [o.settings]  returns the current module settings
   *   ({root, python, provider, concurrency, codex: {...}}); an object is accepted too
   * @param {(msg: string) => void} [o.log]
   * @param {(boardDir: string, view: object) => void} [o.onChange]  a board changed (coalesced)
   * @param {Function} [o.fetch]  fetch() used for Steam (defaults to the global fetch)
   * @param {string} [o.python]  python command, overrides settings.python
   * @param {(cmd: string, req: object, opts?: object) => Promise<object>} [o.img]  replaces
   *   runImg (py/artboard_img.py) for tests
   * @param {object} [o.imageSteps]  passed to every JobRunner (tests)
   * @param {Function} [o.providers]  passed to every JobRunner (tests)
   * @param {number} [o.saveDelay]  board save debounce (ms)
   * @param {number} [o.changeDelay]  onChange coalescing delay (ms, default 40)
   * @param {{vectorize?: Function}} [o.hooks]  vectorize(board, id) -> Promise<{file}>;
   *   export(svg) calls it when an image has no SVG yet (default: this.vectorize)
   * @param {{buildPsd?: Function, inspectPsd?: Function}} [o.layersApi]  replaces lib/layers.js
   */
  constructor(o = {}) {
    const s = o.settings;
    this.settingsFn = typeof s === 'function' ? s : () => s || {};
    this.log = o.log || (() => {});
    this.onChange = o.onChange || (() => {});
    this.fetchFn = o.fetch || (typeof fetch === 'function' ? fetch : null);
    this.python = o.python || null;
    this.imgFn = o.img || null;
    this.imageSteps = o.imageSteps;
    this.providers = o.providers;
    this.saveDelay = o.saveDelay;
    this.changeDelay = o.changeDelay == null ? 40 : o.changeDelay;
    this.hooks = { vectorize: (board, id) => this.vectorize(board, id).then((r) => ({ file: r.node.svg })), ...(o.hooks || {}) };
    this.layersApi = { ...pipeline.defaultLayersApi, ...(o.layersApi || {}) };
    this.flattenApi = { ...flattenTones.defaultFlattenApi, ...(o.flattenApi || {}) };
    /** `${board dir}\0${flatten node id}` -> {child, cancelled, interrupted, dir, promise} */
    this.flattens = new Map();
    /** board dir -> {board, runner, timer, onChange} */
    this.boards = new Map();
    /** `${board dir}\0${layers id}` -> {promise, again, dir}: PSD builds in progress */
    this.layerBuilds = new Map();
  }

  /** The current settings, with the python override applied. */
  getSettings() {
    const s = this.settingsFn() || {};
    return this.python ? { ...s, python: this.python } : s;
  }

  /** Runs a command of py/artboard_img.py (or the injected img function). */
  img(cmd, req, opts = {}) {
    if (this.imgFn) return this.imgFn(cmd, req, opts);
    return runImg(cmd, req, { settings: this.getSettings(), timeoutMs: opts.timeoutMs });
  }

  /** Sets a hook (e.g. 'vectorize') after construction. */
  setHook(name, fn) {
    if (fn) this.hooks[name] = fn;
    else delete this.hooks[name];
  }

  // ------------------------------------------------------------------ boards

  /**
   * Opens the board <project>/<root>/<slug(name)>, creating it when missing. An already open
   * board is returned as it is.
   * @returns {Board}
   */
  openBoard({ project, name = 'main', root } = {}) {
    if (!project) throw new Error('openBoard needs a project folder');
    const r = root || this.getSettings().root || DEFAULT_ROOT;
    const dir = path.resolve(project, r, slugify(name));
    const open = this.boards.get(dir);
    if (open) return open.board;
    const opts = this.saveDelay == null ? {} : { saveDelay: this.saveDelay };
    const board = Board.openOrCreate(project, name, { ...opts, root: r });
    this.attach(board);
    return board;
  }

  /** Opens a board by its folder (holding board.json). */
  openDir(dir) {
    const abs = path.resolve(dir);
    const open = this.boards.get(abs);
    if (open) return open.board;
    const board = Board.open(abs, this.saveDelay == null ? {} : { saveDelay: this.saveDelay });
    this.attach(board);
    return board;
  }

  attach(board) {
    const entry = { board, runner: null, timer: null, onChange: null };
    entry.runner = new JobRunner({
      board,
      settings: () => this.getSettings(),
      log: this.log,
      imageSteps: this.imageSteps,
      providers: this.providers,
    });
    entry.runner.on('batch-done', (info) => pipeline.onBatchDone(this, board, info));
    entry.onChange = () => this.scheduleChange(entry);
    board.on('change', entry.onChange);
    board.on('error-save', (err) => this.log(`artboard: could not save ${board.file}: ${err.message}`));
    this.boards.set(board.dir, entry);
    this.log(`artboard: opened board ${board.name} at ${board.dir}`);
    return entry;
  }

  scheduleChange(entry) {
    if (entry.timer) return;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (this.boards.get(entry.board.dir) !== entry) return;
      try {
        this.onChange(entry.board.dir, this.view(entry.board));
      } catch (err) {
        this.log(`artboard: onChange: ${err.message}`);
      }
    }, this.changeDelay);
    if (entry.timer.unref) entry.timer.unref();
  }

  /** The open-board entry for a Board or a board folder; throws when it is not open. */
  entry(b) {
    const dir = typeof b === 'string' ? path.resolve(b) : b && b.dir;
    const e = dir && this.boards.get(dir);
    if (!e) throw new Error(`board not open: ${dir || b}`);
    return e;
  }

  /** The Board for a Board or an open board folder. */
  board(b) {
    return this.entry(b).board;
  }

  /** The JobRunner of an open board. */
  runner(b) {
    return this.entry(b).runner;
  }

  /** Open boards: [{name, dir, running}]. */
  openBoards() {
    return [...this.boards.values()].map((e) => ({ name: e.board.name, dir: e.board.dir, running: e.runner.busy().length }));
  }

  /** Boards saved under <project>/<root>/, newest first. */
  listBoards(project, root) {
    return listBoards(project, root || this.getSettings().root || DEFAULT_ROOT);
  }

  /** Stops a board's jobs (they become interrupted), saves it and forgets it. */
  async closeBoard(b, opts = {}) {
    const e = this.entry(b);
    await e.runner.stop(opts);
    // a PSD build in progress gets a short grace period; an unfinished one is 'interrupted'
    // after the next open (rebuildLayers runs it again)
    const builds = pipeline.pendingBuilds(this, e.board);
    if (builds.length) await Promise.race([Promise.allSettled(builds), new Promise((r) => setTimeout(r, opts.timeoutMs || 10000))]);
    // a running flatten is stopped and left 'interrupted' (rerunFlatten starts it again)
    for (const [k, f] of [...this.flattens]) if (f.dir === e.board.dir) flattenTones.interruptFlatten(this, e.board, k.split('\0')[1]);
    clearTimeout(e.timer);
    e.board.off('change', e.onChange);
    e.board.flush();
    this.boards.delete(e.board.dir);
  }

  /** Closes every open board (for shutdown). */
  async shutdown(opts = {}) {
    for (const e of [...this.boards.values()]) {
      try {
        await this.closeBoard(e.board, opts);
      } catch (err) {
        this.log(`artboard: closing ${e.board.dir}: ${err.message}`);
      }
    }
  }

  /** The view the UI renders: board.toView() plus the active brief id. */
  view(b) {
    const board = this.board(b);
    const brief = this.activeBrief(board);
    return { ...board.toView(), briefId: brief ? brief.id : null };
  }

  // ------------------------------------------------------------------ brief

  /** The active brief: settings.briefId when it still exists, else the newest brief node. */
  activeBrief(b) {
    const board = this.board(b);
    const id = board.state.settings.briefId;
    const node = id && board.get(id);
    if (node && node.type === 'brief') return node;
    const all = board.nodes('brief');
    return all.length ? all[all.length - 1] : null;
  }

  /**
   * Creates or updates the board's brief (a board has one active brief; later Generate nodes
   * link to it). Only the fields given change. `id` updates that brief and makes it active;
   * `create: true` starts a new brief. Optional `kind` ('game logo') and `texts` (exact title
   * text) are used by later generates that do not set their own.
   */
  brief(b, o = {}) {
    const board = this.board(b);
    let node = null;
    if (o.id) {
      node = board.need(o.id);
      if (node.type !== 'brief') throw new Error(`${o.id} is a ${node.type}, not a brief`);
    } else if (!o.create) {
      node = this.activeBrief(board);
    }
    const patch = {};
    if (o.goal != null) patch.goal = String(o.goal).trim();
    if (o.palette != null) patch.palette = String(o.palette).trim();
    if (o.must != null) patch.must = splitList(o.must);
    if (o.mustNot != null) patch.mustNot = splitList(o.mustNot);
    if (o.kind != null) patch.kind = oneLine(o.kind);
    if (o.texts != null) patch.texts = splitList(o.texts);
    if (o.title != null) patch.title = oneLine(o.title);
    const goal = patch.goal != null ? patch.goal : node ? node.goal : '';
    if (!patch.title && goal && (!node || !node.titleSet)) patch.title = `Brief: ${short(goal, 40)}`;
    if (o.title != null) patch.titleSet = true;
    if (node) node = board.updateNode(node.id, patch);
    else node = board.addNode('brief', patch);
    if (board.state.settings.briefId !== node.id) {
      board.state.settings.briefId = node.id;
      board.changed();
    }
    return node;
  }

  // ------------------------------------------------------------------ references

  /** Makes a thumbnail; returns the board-relative path or null (Python missing...). */
  async thumb(board, src, out, errors) {
    try {
      await this.img('thumb', { in: src, out, size: THUMB_SIZE }, { timeoutMs: 60000 });
      return board.rel(out);
    } catch (err) {
      if (errors) errors.push(String(err.message || err).split('\n')[0]);
      return null;
    }
  }

  /**
   * Copies image files into the board (images/<ref id>/NN-name.ext), makes thumbnails and adds
   * a Reference node. Relative paths are inside the project folder.
   * @param {{paths: string[], source?: 'file'|'screenshot', label?: string, labels?: string[], title?: string}} o
   * @returns {Promise<object>} the Reference node
   */
  async addReference(b, o = {}) {
    const board = this.board(b);
    const paths = (Array.isArray(o.paths) ? o.paths : [o.paths]).filter(Boolean).map(String);
    if (!paths.length) throw new Error('addReference needs at least one image path');
    const source = o.source === 'screenshot' ? 'screenshot' : 'file';
    const base = board.state.project || board.dir;
    const files = paths.map((p) => {
      const abs = path.isAbsolute(p) ? path.normalize(p) : path.resolve(base, p);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`image not found: ${abs}`);
      if (!IMAGE_EXT.test(abs)) throw new Error(`not an image file (png, jpg, webp, bmp, gif): ${abs}`);
      return abs;
    });
    const labels = Array.isArray(o.labels) ? o.labels : [];
    const title = oneLine(o.title) || oneLine(o.label) || (source === 'screenshot' ? 'Screenshot' : `Reference: ${path.basename(files[0])}`);
    const node = board.addNode('reference', { title, source, status: 'running' });
    const dir = board.nodeDir(node.id);
    const errors = [];
    const images = [];
    for (let i = 0; i < files.length; i++) {
      const src = files[i];
      const ext = path.extname(src).toLowerCase();
      const stem = safeName(path.basename(src, path.extname(src)), 'image');
      const dest = path.join(dir, `${pad2(i + 1)}-${stem}${ext}`);
      fs.copyFileSync(src, dest);
      const thumb = await this.thumb(board, dest, path.join(dir, `${pad2(i + 1)}-thumb.png`), errors);
      const size = ext === '.png' ? sizeOf(dest) : { width: 0, height: 0 };
      images.push({
        path: board.rel(dest),
        thumb,
        label: oneLine(labels[i]) || (files.length === 1 ? oneLine(o.label) : '') || path.basename(src),
        source,
        original: src,
        width: size.width,
        height: size.height,
      });
    }
    return board.updateNode(node.id, {
      images,
      thumb: images[0].thumb,
      status: 'done',
      processError: errors.length ? errors[0] : null,
    });
  }

  async fetchWithTimeout(url) {
    if (!this.fetchFn) throw new Error('fetch is not available');
    const opts = {};
    if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) opts.signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    return this.fetchFn(url, opts);
  }

  /** Steam store search: the first hit for a game name -> {appid, name}, or null. */
  async steamLookup(name) {
    const url = STEAM_SEARCH.replace('%s', encodeURIComponent(name));
    const res = await this.fetchWithTimeout(url);
    if (!res.ok) throw new Error(`store search HTTP ${res.status}`);
    const json = await res.json();
    const hit = json && Array.isArray(json.items) ? json.items[0] : null;
    return hit && hit.id ? { appid: String(hit.id), name: String(hit.name || name) } : null;
  }

  /**
   * Builds a Steam logo reference board: each game (an appid, or a name resolved through the
   * Steam store search, first hit) gets its library logo downloaded; misses are skipped with a
   * note. The logos go on ONE numbered contact sheet and into one Reference node
   * {images, sheet, sheetMap: [{n, appid, name}], notes}.
   * @param {{games: Array<string|number>, title?: string, cols?: number}} o
   * @returns {Promise<{node: object, sheet: string|null, notes: string[]}>}
   */
  async steamBoard(b, o = {}) {
    const board = this.board(b);
    const games = (Array.isArray(o.games) ? o.games : splitList(o.games)).filter((g) => g != null && String(g).trim());
    if (!games.length) throw new Error('steamBoard needs at least one game (appid or name)');
    const notes = [];
    const found = [];
    const seen = new Set();
    for (const g of games) {
      let game;
      try {
        if (isAppId(g)) game = { appid: String(g).trim(), name: '' };
        else {
          game = await this.steamLookup(String(g).trim());
          if (!game) {
            notes.push(`"${g}": not found on Steam`);
            continue;
          }
        }
      } catch (err) {
        notes.push(`"${g}": search failed (${err.message})`);
        continue;
      }
      if (seen.has(game.appid)) continue;
      seen.add(game.appid);
      try {
        const res = await this.fetchWithTimeout(STEAM_LOGO.replace('%s', game.appid));
        if (!res.ok) {
          notes.push(`${game.name || game.appid} (${game.appid}): no logo (HTTP ${res.status})`);
          continue;
        }
        const bytes = Buffer.from(await res.arrayBuffer());
        if (bytes.length < PNG_SIG.length || !bytes.subarray(0, 8).equals(PNG_SIG)) {
          notes.push(`${game.name || game.appid} (${game.appid}): logo is not a PNG`);
          continue;
        }
        found.push({ ...game, bytes });
      } catch (err) {
        notes.push(`${game.name || game.appid} (${game.appid}): download failed (${err.message})`);
      }
    }
    if (!found.length) throw new Error(`no Steam logos found${notes.length ? `: ${notes.join('; ')}` : ''}`);

    const title = oneLine(o.title) || `Steam logos (${found.length})`;
    const node = board.addNode('reference', { title, source: 'steam', status: 'running' });
    const dir = board.nodeDir(node.id);
    const images = [];
    const sheetMap = [];
    found.forEach((g, i) => {
      const n = i + 1;
      const file = path.join(dir, `${pad2(n)}-${g.appid}.png`);
      fs.writeFileSync(file, g.bytes);
      const size = sizeOf(file);
      const label = g.name ? `${g.name} (Steam ${g.appid})` : `Steam app ${g.appid}`;
      images.push({ path: board.rel(file), thumb: null, label, source: 'steam', appid: g.appid, name: g.name, width: size.width, height: size.height });
      sheetMap.push({ n, appid: g.appid, name: g.name });
    });

    let sheet = null;
    let thumb = null;
    let sheetError = null;
    try {
      const out = path.join(dir, 'sheet.png');
      const items = images.map((img, i) => ({ path: board.abs(img.path), label: String(i + 1) }));
      const req = { items, out };
      if (o.cols) req.cols = o.cols;
      await this.img('sheet', req, { timeoutMs: 120000 });
      sheet = board.rel(out);
      thumb = await this.thumb(board, out, path.join(dir, 'sheet-thumb.png'));
    } catch (err) {
      sheetError = String(err.message || err).split('\n')[0];
      notes.push(`the contact sheet could not be made: ${sheetError}`);
    }
    const updated = board.updateNode(node.id, { images, sheet, sheetMap, thumb, notes, status: sheet ? 'done' : 'failed', processError: sheetError });
    this.log(`artboard: ${node.id} Steam board with ${images.length} logo(s)${notes.length ? `; ${notes.length} note(s)` : ''}`);
    return { node: updated, sheet: sheet ? board.abs(sheet) : null, notes };
  }

  // ------------------------------------------------------------------ generate / branch

  /** Checks refs (node ids of image/reference/sheet nodes, or paths) and returns them cleaned. */
  cleanRefs(board, refs) {
    const list = refs == null ? [] : Array.isArray(refs) ? refs : [refs];
    const base = board.state.project || board.dir;
    return list
      .filter((r) => r != null && r !== '')
      .map((r) => {
        if (r && typeof r === 'object') return r;
        const s = String(r).trim();
        const node = board.get(s);
        if (node) {
          if (!ATTACHABLE.has(node.type)) throw new Error(`cannot attach ${s}: a ${node.type} node has no image`);
          return s;
        }
        const abs = path.isAbsolute(s) ? path.normalize(s) : path.resolve(base, s);
        if (!fs.existsSync(abs)) throw new Error(`reference not found: ${s} (not a node id or an existing file)`);
        return abs;
      });
  }

  /**
   * Adds a Generate node and starts its jobs (one per variant, in parallel) in a new round.
   * The prompt is built from the user prompt + the active brief + the taste memory; the first
   * variant's prompt is stored on the node as promptSent.
   * @param {object} o
   * @param {string} [o.prompt]
   * @param {Array} [o.refs]        node ids (image, reference, sheet) or file paths, in -i order
   * @param {number} [o.variants]   1-4 (default 4)
   * @param {string} [o.keyColor]   'green'|'magenta' (default: pickKeyColor(brief, prompt))
   * @param {string} [o.mode]       'new' (default) | refine | recolor | restyle | variants | layer
   * @param {string} [o.parent]     node this one branches from (lineage)
   * @param {string} [o.kind] [o.aspect] [o.element] [o.title] [o.briefId]
   * @param {string|string[]} [o.texts]
   * @returns {{node, jobIds, round, seq, waitCommand}}
   */
  generate(b, o = {}) {
    const board = this.board(b);
    const runner = this.runner(board);
    const mode = o.mode || 'new';
    const prompt = String(o.prompt || '').trim();
    const brief = o.briefId ? board.need(o.briefId) : this.activeBrief(board);
    if (brief && brief.type !== 'brief') throw new Error(`${o.briefId} is not a brief`);
    const refs = this.cleanRefs(board, o.refs);
    const keyColor = o.keyColor || pickKeyColor(brief, prompt);
    const texts = o.texts != null ? splitList(o.texts) : brief && Array.isArray(brief.texts) && brief.texts.length ? brief.texts : undefined;
    const kind = oneLine(o.kind) || (brief && brief.kind) || undefined;
    const fields = {
      prompt,
      refs,
      variants: o.variants == null ? 4 : o.variants,
      keyColor,
      mode,
      briefId: brief ? brief.id : null,
      kind,
      texts,
      aspect: o.aspect || undefined,
      element: o.element || undefined,
      parentId: o.parent || null,
    };
    if (o.parent) board.need(o.parent);

    // Dry run: an input error (no prompt, missing file, bad mode...) throws before any node exists.
    buildPrompt({
      mode,
      userPrompt: prompt,
      brief,
      taste: board.state.taste,
      keyColor,
      refs: runner.resolveRefs({ refs }),
      element: fields.element,
      kind,
      texts,
      aspect: fields.aspect,
      fileName: 'out.png',
    });

    const title = oneLine(o.title) || `${mode === 'new' ? 'Generate' : mode[0].toUpperCase() + mode.slice(1)}: ${short(prompt || (brief && brief.goal) || '', 40)}`;
    const parents = o.parent && !refs.includes(o.parent) ? [{ id: o.parent, kind: 'derive' }] : [];
    const node = board.addNode('generate', { ...fields, title }, { parents });
    let started;
    try {
      started = runner.start(node.id, { variants: fields.variants });
    } catch (err) {
      board.removeNode(node.id);
      throw err;
    }
    const firstJob = board.job(started.jobIds[0]);
    const promptSent = firstJob ? readText(board.abs(firstJob.promptFile)) : '';
    const updated = board.updateNode(node.id, { promptSent });
    this.log(`artboard: ${node.id} (${mode}) round ${started.round}: ${started.jobIds.length} job(s)`);
    return {
      node: updated,
      jobIds: started.jobIds,
      round: started.round,
      seq: started.seq,
      provider: started.provider,
      waitCommand: waitCommand(board.dir, started.seq),
    };
  }

  /**
   * Generates from an image: the image is attached first (-i) and linked as the parent.
   * mode: refine (default) | recolor | restyle | variants. The new node inherits kind, texts
   * and aspect from the image's generate node; the key colour stays the image's unless the
   * instruction brings green into the art.
   * @param {{mode?: string, instruction?: string, variants?: number, keyColor?: string, refs?: Array}} o
   */
  branch(b, imageId, o = {}) {
    const board = this.board(b);
    const img = board.need(imageId);
    if (img.type !== 'image') throw new Error(`${imageId} is a ${img.type}; branch works from an image`);
    const mode = o.mode || 'refine';
    if (!BRANCH_MODES.includes(mode)) throw new Error(`bad branch mode: ${mode} (${BRANCH_MODES.join(', ')})`);
    const gen = img.generateId ? board.get(img.generateId) : null;
    const instruction = String(o.instruction || o.prompt || '').trim();
    const brief = this.activeBrief(board);
    let keyColor = o.keyColor;
    if (!keyColor) keyColor = pickKeyColor(brief, instruction) === 'magenta' ? 'magenta' : img.keyColor || 'green';
    const extra = o.refs == null ? [] : Array.isArray(o.refs) ? o.refs : [o.refs];
    return this.generate(board, {
      prompt: instruction,
      refs: [imageId, ...extra.filter((r) => r !== imageId)],
      variants: o.variants == null ? (mode === 'variants' ? 4 : 2) : o.variants,
      keyColor,
      mode,
      parent: imageId,
      kind: o.kind || (gen && gen.kind) || undefined,
      texts: o.texts != null ? o.texts : gen && gen.texts ? gen.texts : undefined,
      aspect: o.aspect || (gen && gen.aspect) || undefined,
      title: o.title,
    });
  }

  // ------------------------------------------------------------------ marks and taste

  /**
   * Marks an image: status 'liked' | 'rejected' | 'none' (clears), with a reason that becomes a
   * taste line; `note` is appended; `starred` sets the star.
   */
  mark(b, id, o = {}) {
    const board = this.board(b);
    const m = { reason: o.reason, note: o.note, starred: o.starred };
    if (o.status != null) {
      const st = o.status === 'none' || o.status === 'clear' ? 'new' : o.status === 'like' ? 'liked' : o.status === 'reject' ? 'rejected' : o.status;
      m.status = st;
    }
    return board.mark(id, m);
  }

  addTaste(b, kind, text) {
    return this.board(b).addTaste(kind, text);
  }

  updateTaste(b, id, patch) {
    return this.board(b).updateTaste(id, patch);
  }

  removeTaste(b, id) {
    return this.board(b).removeTaste(id);
  }

  // ------------------------------------------------------------------ sheet

  /** The best displayable file of a node: keyed > sheet file > raw. */
  imageFile(board, node) {
    if (node.type === 'image') return node.keyed || node.raw;
    if (node.type === 'sheet') return node.file;
    if (node.type === 'reference') return node.sheet || (node.images && node.images[0] && node.images[0].path);
    return node.composite || node.file || null;
  }

  /**
   * Makes ONE numbered contact sheet (1..n in the given order) of images and adds a Sheet node
   * with the number mapping. Returns {node, file (absolute), numbers}.
   * @param {string[]} imageIds
   * @param {{title?: string, cols?: number}} [o]
   */
  async sheet(b, imageIds, o = {}) {
    const board = this.board(b);
    const ids = (Array.isArray(imageIds) ? imageIds : [imageIds]).filter(Boolean).map(String);
    if (!ids.length) throw new Error('a sheet needs at least one image');
    const items = ids.map((id, i) => {
      const node = board.need(id);
      const file = this.imageFile(board, node);
      if (!file) throw new Error(`${id} has no image file`);
      return { path: board.abs(file), label: String(i + 1) };
    });
    const numbers = ids.map((id, i) => ({ n: i + 1, id }));
    const round = board.currentRound() || null;
    const title = oneLine(o.title) || `Sheet: ${ids.length} image(s)${round ? `, round ${round}` : ''}`;
    const node = board.addNode('sheet', { imageIds: ids, numbers, title, status: 'running' }, { parents: [...new Set(ids)].map((id) => ({ id, kind: 'sheet' })) });
    const dir = board.nodeDir(node.id);
    const out = path.join(dir, 'sheet.png');
    let res;
    try {
      const req = { items, out };
      if (o.cols) req.cols = o.cols;
      res = await this.img('sheet', req, { timeoutMs: 120000 });
    } catch (err) {
      board.removeNode(node.id);
      throw new Error(`could not make the sheet: ${String(err.message || err).split('\n')[0]}`);
    }
    const thumb = await this.thumb(board, out, path.join(dir, 'thumb.png'));
    const updated = board.updateNode(node.id, {
      file: board.rel(out),
      thumb,
      width: res.width || 0,
      height: res.height || 0,
      missing: res.missing || [],
      status: 'done',
    });
    return { node: updated, file: out, numbers };
  }

  // ------------------------------------------------------------------ details

  /**
   * Everything about a node for artboard_show and the inspector: the node (with the full prompt
   * sent), absolute file paths, resolved refs, parents/children, and its jobs with a log tail,
   * tokens and duration.
   */
  details(b, id, { logLines = 30 } = {}) {
    const board = this.board(b);
    const node = board.need(id);
    const files = {};
    for (const k of ['raw', 'keyed', 'thumb', 'file', 'sheet', 'psd', 'svg', 'composite']) {
      if (typeof node[k] === 'string' && node[k]) files[k] = board.abs(node[k]);
    }
    if (node.type === 'reference') files.images = (node.images || []).map((i) => board.abs(i.path));
    if (node.type === 'export') files.exported = (node.files || []).map((f) => (typeof f === 'string' ? f : f.file));

    let refs = [];
    const gen = node.type === 'generate' ? node : node.type === 'image' && node.generateId ? board.get(node.generateId) : null;
    if (gen) {
      refs = (gen.refs || []).map((r) => {
        const ref = typeof r === 'string' ? board.get(r) : null;
        if (ref) return { id: ref.id, type: ref.type, title: ref.title, file: this.imageFile(board, ref) ? board.abs(this.imageFile(board, ref)) : null };
        return { file: typeof r === 'string' ? r : r.path, label: r && r.label ? r.label : '' };
      });
    }

    const jobIds = node.type === 'image' ? [node.jobId].filter(Boolean) : Array.isArray(node.jobIds) ? node.jobIds : [];
    const jobs = jobIds
      .map((jid) => board.job(jid))
      .filter(Boolean)
      .map((j) => ({
        id: j.id,
        kind: j.kind || null,
        status: j.status,
        variant: j.variant || null,
        of: j.of || null,
        attempt: j.attempt || 0,
        provider: j.provider || null,
        error: j.error || null,
        imageId: j.imageId || null,
        tokens: Number.isFinite(j.tokens) ? j.tokens : null,
        ms: Number.isFinite(j.ms) ? j.ms : j.startedAt && j.endedAt ? j.endedAt - j.startedAt : null,
        sessionId: j.sessionId || null,
        recovered: !!j.recovered,
        refs: (j.refs || []).map((r) => board.abs(r)),
        promptFile: j.promptFile ? board.abs(j.promptFile) : null,
        logFile: j.logFile ? board.abs(j.logFile) : null,
        log: j.logFile ? tailLines(board.abs(j.logFile), logLines) : [],
      }));

    let promptSent = typeof node.promptSent === 'string' ? node.promptSent : '';
    if (!promptSent && jobs[0] && jobs[0].promptFile) promptSent = readText(jobs[0].promptFile);
    const tokens = jobs.reduce((sum, j) => sum + (j.tokens || 0), 0);
    const ms = jobs.reduce((sum, j) => sum + (j.ms || 0), 0);
    return {
      node: { ...node },
      promptSent,
      files,
      refs,
      parents: board.parentsOf(id).map((n) => ({ id: n.id, type: n.type, title: n.title })),
      children: board.childrenOf(id).map((n) => ({ id: n.id, type: n.type, title: n.title, status: n.status })),
      jobs,
      tokens: jobs.some((j) => j.tokens != null) ? tokens : null,
      ms: jobs.some((j) => j.ms != null) ? ms : null,
    };
  }

  // ------------------------------------------------------------------ export

  /** A PSD made for this node: its own psd, or the newest layers / tone-PSD child that has one. */
  psdFor(board, node) {
    if (node.psd) return node.psd;
    const kids = board.childrenOf(node.id).filter((n) => (n.type === 'layers' || (n.type === 'transform' && n.op === 'flatten')) && n.psd && n.status !== 'failed');
    return kids.length ? kids[kids.length - 1].psd : null;
  }

  /** An SVG made for this node: its own svg, or the newest vectorize transform child's output. */
  svgFor(board, node) {
    if (node.svg) return node.svg;
    const kids = board
      .childrenOf(node.id)
      .filter((n) => n.type === 'transform' && n.op === 'vectorize' && n.status !== 'failed');
    for (let i = kids.length - 1; i >= 0; i--) {
      const k = kids[i];
      const out = k.svg || (Array.isArray(k.outputs) ? k.outputs.find((p) => /\.svg$/i.test(String(p))) : null);
      if (out) return out;
    }
    return null;
  }

  /**
   * Copies the keyed PNG / the PSD / the SVG of each node into `dir` with readable names
   * (<board>-r<round>-<id>.<ext>, never overwriting) and adds an Export node.
   * An image without an SVG is vectorized through hooks.vectorize when it is set.
   * @param {string[]} ids
   * @param {{format?: 'png'|'psd'|'svg', dir: string, name?: string}} o
   * @returns {Promise<{node, dir, files: Array<{id, file, bytes}>}>}
   */
  async export(b, ids, o = {}) {
    const board = this.board(b);
    const format = String(o.format || 'png').toLowerCase();
    if (!EXPORT_FORMATS.includes(format)) throw new Error(`bad export format: ${format} (${EXPORT_FORMATS.join(', ')})`);
    if (!o.dir) throw new Error('export needs a folder (dir)');
    const list = (Array.isArray(ids) ? ids : [ids]).filter(Boolean).map(String);
    if (!list.length) throw new Error('nothing to export');
    const dir = path.isAbsolute(o.dir) ? path.normalize(o.dir) : path.resolve(board.state.project || board.dir, o.dir);

    // Find every source first, so a missing one fails before anything is copied.
    const sources = [];
    for (const id of list) {
      const node = board.need(id);
      let src = null;
      if (format === 'png') {
        src = this.imageFile(board, node);
        if (!src) throw new Error(`${id} has no PNG to export`);
      } else if (format === 'psd') {
        src = this.psdFor(board, node);
        if (!src) throw new Error(`${id} has no PSD yet: build its layers first`);
      } else {
        src = this.svgFor(board, node);
        if (!src && !this.hooks.vectorize) throw new Error(`${id} has no SVG yet: vectorize first`);
      }
      sources.push({ id, node, src });
    }
    for (const s of sources) {
      if (!s.src) {
        const res = await this.hooks.vectorize(board, s.id);
        s.src = (res && (res.file || res.svg)) || (typeof res === 'string' ? res : null) || this.svgFor(board, s.node);
        if (!s.src) throw new Error(`${s.id}: vectorizing gave no SVG`);
      }
      if (!fs.existsSync(board.abs(s.src))) throw new Error(`${s.id}: file missing: ${board.abs(s.src)}`);
    }

    ensureDir(dir);
    const prefix = safeName(o.name || slugify(board.name), 'artboard');
    const files = [];
    for (const s of sources) {
      const round = Number.isInteger(s.node.round) ? `-r${s.node.round}` : '';
      const dest = uniquePath(dir, `${prefix}${round}-${s.id}`, `.${format}`);
      fs.copyFileSync(board.abs(s.src), dest);
      files.push({ id: s.id, file: dest, bytes: fs.statSync(dest).size });
    }
    const node = board.addNode(
      'export',
      { format, dir, files, title: `Export ${format.toUpperCase()}: ${files.length} file(s)`, status: 'done' },
      { parents: [...new Set(list)].map((id) => ({ id, kind: 'export' })) }
    );
    this.log(`artboard: ${node.id} exported ${files.length} ${format} file(s) to ${dir}`);
    return { node, dir, files };
  }

  // ------------------------------------------------------------------ layers -> PSD

  /**
   * Starts a layered-PSD run from an approved image (see lib/layers-pipeline.js): one image-model
   * job per element (bottom to top), then key + align + PSD when they have all ended, announced
   * by a 'layers-done' event.
   * @param {{elements: Array<string|{name, group?, description?}>, keyColor?: string, title?: string}} o
   * @returns {{node, jobIds, seq, waitCommand}}
   */
  layers(b, imageId, o = {}) {
    return pipeline.startLayers(this, b, imageId, o);
  }

  /** Draws one element of a layers node again; the PSD is rebuilt when it ends. */
  redrawLayer(b, layersId, elementName, o = {}) {
    return pipeline.redrawLayer(this, b, layersId, elementName, o);
  }

  /** Builds a layers node's PSD again from the drawings it has (e.g. after a restart). */
  rebuildLayers(b, layersId) {
    const node = this.board(b).need(layersId);
    if (node.type !== 'layers') throw new Error(`${layersId} is a ${node.type}, not a layers node`);
    return pipeline.scheduleBuild(this, b, layersId);
  }

  /** The layer tree of a layers node's PSD (lib/layers.js inspectPsd). */
  async inspectLayers(b, layersId) {
    const board = this.board(b);
    const node = board.need(layersId);
    if (!node.psd) throw new Error(`${layersId} has no PSD yet`);
    return this.layersApi.inspectPsd(board.abs(node.psd), { settings: this.getSettings() });
  }

  // ------------------------------------------------------------------ transforms

  /**
   * Adds a Transform node: {op: 'key', color} re-keys the raw image, {op: 'vectorize', ...vtracer
   * settings} makes an SVG, {op: 'resize', width|height|scale} a resized PNG (lib/transform.js).
   * @returns {Promise<{node, file}>}
   */
  transform(b, id, o = {}) {
    return transforms.transform(this, b, id, o);
  }

  /**
   * Flattens tones in the background (lib/flatten.js): an image, a PNG transform or a built
   * layers node becomes a tone PSD (one layer per flat tone) + a flat PNG, announced by a
   * 'flatten-done' event. o: {k, merge, scale, speck, title}.
   * @returns {{node, seq, waitCommand, promise}}
   */
  flatten(b, id, o = {}) {
    return flattenTones.startFlatten(this, b, id, o);
  }

  /** Runs a failed or interrupted flatten node again with its settings. */
  rerunFlatten(b, nodeId) {
    return flattenTones.rerunFlatten(this, b, nodeId);
  }

  /** Vectorizes a node into an SVG (a Transform node); export(svg) uses this. */
  vectorize(b, id, opts = {}) {
    return transforms.transform(this, b, id, { ...opts, op: 'vectorize' });
  }

  // ------------------------------------------------------------------ jobs

  retry(b, jobId) {
    return this.runner(b).retry(jobId);
  }

  cancel(b, jobId) {
    return this.runner(b).cancel(jobId);
  }

  cancelNode(b, nodeId) {
    if (flattenTones.cancelFlatten(this, b, nodeId)) return [nodeId];
    return this.runner(b).cancelNode(nodeId);
  }

  /** Waits for board events (see JobRunner.wait); kinds default to generate-done / job-failed. */
  wait(b, o = {}) {
    return this.runner(b).wait({ kinds: WAKE_KINDS, ...o });
  }
}

module.exports = { Artboard, splitList, safeName, STEAM_SEARCH, STEAM_LOGO, BRANCH_MODES, EXPORT_FORMATS };
