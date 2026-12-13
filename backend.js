'use strict';
// Artboard for Vice: a node-graph art-direction board. The user and a Claude companion chat
// iterate on game images (logos, key art, icons): brief -> parallel GPT image takes through the
// Codex CLI -> one numbered sheet per round -> like / reject with reasons (taste memory) ->
// refine from references -> final transparent PNG, layered PSD or SVG.
//
// This file wires the Artboard service (lib/artboard.js) into Vice: the artboard_* agent tools
// (through Agent Tools), the tab's API, live board updates, the dependency check, the
// /artboard skill and the companion launch.

const vice = require('vice');
const { app, ipcMain, dialog, shell, clipboard } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { Artboard } = require('./lib/artboard');
const { checkDeps, resetPythonCache } = require('./lib/py');
const { getProvider } = require('./lib/providers');
const pipeline = require('./lib/layers-pipeline');
const { pendingFlattens } = require('./lib/flatten');
const { mergeSettings, patchSettings } = require('./lib/settings');
const { TOOLS } = require('./lib/tool-specs');
const R = require('./lib/report');

const send = (ch, payload) => {
  try {
    vice.ui.send(ch, payload);
  } catch {
    /* no tab open */
  }
};
const avail = (id) => {
  try {
    return !!(vice.modules && vice.modules.isAvailable(id));
  } catch {
    return false;
  }
};
const log = (...a) => {
  try {
    vice.log(...a);
  } catch {
    /* no log */
  }
};

const settings = () => mergeSettings(vice.storage.get('settings', {}) || {});

// ------------------------------------------------------------------ the service

const artboard = new Artboard({
  settings,
  log: (msg) => log(msg),
  changeDelay: 250, // the tab gets at most four board views a second
  onChange: (dir, view) => send('board', { dir, view }),
});

/** Boards whose runner events we listen to (notifications, UI log). */
const watched = new WeakSet();
function watch(board) {
  if (watched.has(board)) return board;
  watched.add(board);
  artboard.runner(board).on('event', (e) => {
    send('event', { dir: board.dir, event: e });
    if ((e.kind === 'generate-done' || e.kind === 'layers-done' || e.kind === 'flatten-done') && settings().notify && typeof vice.notify === 'function') {
      Promise.resolve(vice.notify(`Artboard: ${board.name}`, R.cut(e.text, 200))).catch(() => {});
    }
  });
  return board;
}

/** Opens a board of a project: by name, else the newest one, else a new "main". */
function openFor(project, name) {
  const proj = path.resolve(project);
  if (!fs.existsSync(proj) || !fs.statSync(proj).isDirectory()) throw new Error(`project folder not found: ${proj}`);
  if (name) return watch(artboard.openBoard({ project: proj, name }));
  const list = artboard.listBoards(proj);
  if (list.length) return watch(artboard.openDir(list[0].dir));
  return watch(artboard.openBoard({ project: proj, name: 'main' }));
}

/** An open Board for a folder holding board.json (re-opened when it was closed). */
function boardAt(dir) {
  if (!dir) throw new Error('no board folder given');
  const abs = path.resolve(String(dir));
  if (!fs.existsSync(path.join(abs, 'board.json')) && !artboard.boards.has(abs)) throw new Error(`no board at ${abs}`);
  return watch(artboard.openDir(abs));
}

// ------------------------------------------------------------------ the board of each chat

// sessionId -> board folder; '_' is the last board used anywhere (chats outside Vice, a tab
// without a session). Kept in storage so a restarted Vice finds them again.
const MAX_BINDINGS = 200;
const bindings = new Map(Object.entries(vice.storage.get('sessionBoards', {}) || {}));
function bind(sessionId, dir) {
  if (sessionId) bindings.delete(sessionId);
  if (sessionId) bindings.set(sessionId, dir);
  bindings.set('_', dir);
  while (bindings.size > MAX_BINDINGS) bindings.delete(bindings.keys().next().value);
  vice.storage.set('sessionBoards', Object.fromEntries(bindings));
}

async function sessionCwd(meta = {}) {
  if (!meta.sessionId || !vice.sessions || typeof vice.sessions.get !== 'function') return '';
  try {
    const s = await vice.sessions.get(meta.sessionId);
    return (s && s.cwd) || '';
  } catch {
    return '';
  }
}

/** The board a tool call works on: the chat's board, else one for the chat's folder. */
async function boardFor(meta = {}) {
  const dir = meta.sessionId ? bindings.get(meta.sessionId) : bindings.get('_');
  if (dir && (artboard.boards.has(dir) || fs.existsSync(path.join(dir, 'board.json')))) return boardAt(dir);
  const cwd = await sessionCwd(meta);
  if (cwd) {
    const board = openFor(cwd);
    bind(meta.sessionId, board.dir);
    return board;
  }
  throw new Error('No board yet: call artboard_open first (project: the absolute project folder).');
}

// What each chat has already been told about each board (artboard_wait reports news once).
const cursors = new Map();
const cursorKey = (meta, board) => `${meta.sessionId || '_'}\0${board.dir}`;
function noteStart(meta, board, seq) {
  const k = cursorKey(meta, board);
  if (!cursors.has(k) || cursors.get(k) > seq) cursors.set(k, seq);
}

// ------------------------------------------------------------------ waiting without turns

let nodeBin = null;
execFile(process.platform === 'win32' ? 'where' : 'which', ['node'], { windowsHide: true }, (err, out) => {
  if (!err && String(out).trim()) nodeBin = 'node';
});

const fwd = (p) => String(p).replace(/\\/g, '/');
function waitCommand(boardDir, seq) {
  const script = path.join(vice.moduleDir || __dirname, 'bin', 'wait.js');
  const args = `"${fwd(script)}" "${fwd(boardDir)}" ${Number(seq) || 0}`;
  if (nodeBin) return `node ${args}`;
  const exe = fwd((vice.agents && vice.agents.viceExecutable) || process.execPath);
  return `ELECTRON_RUN_AS_NODE=1 "${exe}" ${args}`;
}

const waitHint = (board, seq, agent) =>
  agent === 'claude'
    ? `To wait without spending turns, run this with Bash in the background (run_in_background), then call artboard_wait when it ends:\n${waitCommand(board.dir, seq)}`
    : 'Then call artboard_wait to get the results.';

// ------------------------------------------------------------------ dependencies

let deps = { checking: true, python: null, codex: null, at: 0 };
let depsPromise = null;
function refreshDeps() {
  if (depsPromise) return depsPromise;
  const s = settings();
  deps = { ...deps, checking: true };
  const provider = (() => {
    try {
      return getProvider(s.provider);
    } catch {
      return getProvider('codex');
    }
  })();
  depsPromise = Promise.all([
    checkDeps({ settings: s }),
    typeof provider.available === 'function' ? provider.available(s) : Promise.resolve({ ok: true }),
  ])
    .then(([python, codex]) => {
      deps = { checking: false, python, codex, at: Date.now() };
      if (!python.ok) log(`artboard: Python helpers not ready: ${python.error || `missing ${python.missing.join(', ')}`}`);
      if (!codex.ok) log(`artboard: codex not ready: ${codex.error}`);
      send('deps', deps);
      return deps;
    })
    .catch((err) => {
      deps = { checking: false, python: null, codex: null, error: err.message, at: Date.now() };
      return deps;
    })
    .finally(() => {
      depsPromise = null;
    });
  return depsPromise;
}
setTimeout(() => refreshDeps(), 2000).unref?.();

/** Short warnings for tool results when something is not ready. */
function depsWarnings() {
  const out = [];
  if (deps.python && !deps.python.ok) {
    out.push(`Python image helpers are not ready (${deps.python.error || `missing ${deps.python.missing.join(', ')}`}): images are not keyed and sheets/PSD/SVG fail. Ask the user to run: ${deps.python.installLine}`);
  }
  if (deps.codex && !deps.codex.ok) out.push(`Image model not ready: ${R.cut(deps.codex.error, 300)}`);
  return out;
}

// ------------------------------------------------------------------ the pane

let pendingSelect = null; // a board a tab that is still loading should show: {sessionId, dir, t}
function select(sessionId, dir) {
  pendingSelect = { sessionId: sessionId || '', dir, t: Date.now() };
  send('select', { sessionId: sessionId || '', dir });
}

async function openPane(meta) {
  if (!meta.sessionId) return 'This chat is not a Vice session; open the Artboard tab from the Vice sidebar to see the board.';
  if (vice.workspace && typeof vice.workspace.openBeside === 'function') {
    try {
      await vice.workspace.openBeside(meta.sessionId);
      return 'The Artboard pane is open next to this chat.';
    } catch (err) {
      log('artboard: openBeside failed:', err && err.message);
    }
  }
  await Promise.resolve(vice.ui.open && vice.ui.open()).catch(() => {});
  return 'Opened the Artboard tab.';
}

/** Shows one file (a sheet) as ONE preview: a Vice preview tab, else in the board + the OS viewer. */
async function openPreview(file, meta = {}, board = null) {
  if (vice.workspace && typeof vice.workspace.openPreview === 'function') {
    try {
      await vice.workspace.openPreview(file, undefined, { sessionId: meta.sessionId });
      return 'opened for the user as one preview tab';
    } catch (err) {
      log('artboard: openPreview failed:', err && err.message);
    }
  }
  send('preview', { dir: board ? board.dir : null, file });
  if (shell && typeof shell.openPath === 'function') {
    try {
      await shell.openPath(file);
    } catch {
      /* no viewer */
    }
  }
  return 'shown in the Artboard pane and the image viewer';
}

// ------------------------------------------------------------------ agent tools

const clampInt = (v, lo, hi, def) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
};

/** artboard_layers' flatten argument: true / {k, merge, scale} -> settings object, else null. */
function flattenArg(v) {
  if (v === true || v === 'true') return {};
  if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  return null;
}

/** A list argument: an array, or one string with an item per line (or ';'). */
function listArg(v) {
  if (v == null) return [];
  const items = Array.isArray(v) ? v : String(v).split(/\r?\n|;/);
  return items.map((x) => String(x == null ? '' : x).trim()).filter(Boolean);
}

// artboard_brief fields that edit the brief itself (refs / steam only add reference nodes).
const BRIEF_FIELDS = ['goal', 'palette', 'must', 'mustNot', 'kind', 'texts', 'create', 'title', 'id'];
const MAX_STEAM_GAMES = 24;

function startedText(board, res, what, meta) {
  const lines = [`${what}: ${res.jobIds.length} job(s) (${res.jobIds.join(', ')})${res.provider ? ` on ${res.provider}` : ''}${res.node.keyColor ? `, key ${res.node.keyColor}` : ''}.`];
  lines.push(...depsWarnings());
  lines.push(waitHint(board, res.seq, meta.agent));
  return lines.join('\n');
}

const tools = {
  async open(args, meta) {
    let project = String(args.project || '').trim();
    const cwd = await sessionCwd(meta);
    if (!project) project = cwd;
    if (!project) throw new Error('Give project: the absolute project folder.');
    if (!path.isAbsolute(project)) project = path.resolve(cwd || process.cwd(), project);
    const board = openFor(project, args.board ? String(args.board) : '');
    bind(meta.sessionId, board.dir);
    const where = await openPane(meta);
    select(meta.sessionId, board.dir);
    if (!deps.at) await Promise.race([refreshDeps(), new Promise((r) => setTimeout(r, 15000).unref?.())]);
    const running = artboard.runner(board).busy().length;
    return [R.overview(board, artboard.activeBrief(board), { running }), where, ...depsWarnings()].join('\n');
  },

  async brief(args, meta) {
    const board = await boardFor(meta);
    const refs = listArg(args.refs);
    const steam = listArg(args.steam);
    if (steam.length > MAX_STEAM_GAMES) throw new Error(`steam: at most ${MAX_STEAM_GAMES} games per board (got ${steam.length}).`);
    const out = [];
    // Only touch the brief when a brief field is given: refs / steam alone just add references.
    if (BRIEF_FIELDS.some((k) => args[k] != null) || (!refs.length && !steam.length)) {
      const before = artboard.activeBrief(board);
      const node = artboard.brief(board, args);
      const verb = before && before.id === node.id ? 'updated' : 'created';
      out.push(`Brief ${node.id} ${verb}; every later generate gets it.`, R.briefLine(node));
      if (node.texts && node.texts.length) out.push(`Texts: ${node.texts.join(' | ')}`);
    }
    const errors = [];
    if (refs.length) {
      const added = [];
      for (const p of refs) {
        try {
          added.push(await artboard.addReference(board, { paths: [p], source: 'file' }));
        } catch (err) {
          errors.push(`ref ${p}: ${err.message}`);
        }
      }
      if (added.length) out.push(`Reference node(s) (attach by id in generate/branch refs):`, ...added.map((n) => R.referenceLine(board, n)));
    }
    if (steam.length) {
      try {
        const res = await artboard.steamBoard(board, { games: steam });
        const opened = res.sheet ? await openPreview(res.sheet, meta, board) : '';
        out.push(...R.steamLines(board, res, opened));
      } catch (err) {
        errors.push(`steam: ${err.message}`);
      }
    }
    if (errors.length && !out.length) throw new Error(errors.join('\n'));
    if (errors.length) out.push(`Failed: ${errors.map((e) => R.cut(e, 200)).join('; ')}`);
    return out.join('\n');
  },

  async generate(args, meta) {
    const board = await boardFor(meta);
    const res = artboard.generate(board, {
      prompt: args.prompt,
      refs: args.refs,
      variants: args.variants == null ? undefined : clampInt(args.variants, 1, 4, 4),
      keyColor: args.keyColor,
      mode: args.mode,
      aspect: args.aspect,
    });
    noteStart(meta, board, res.seq);
    return startedText(board, res, `${res.node.id} (round ${res.round})`, meta);
  },

  async wait(args, meta) {
    const board = await boardFor(meta);
    const runner = artboard.runner(board);
    const k = cursorKey(meta, board);
    const since = cursors.has(k) ? cursors.get(k) : runner.seq;
    const background = () => pipeline.pendingBuilds(artboard, board).length + pendingFlattens(artboard, board).length;
    const busy = () => runner.busy().length + background();
    const waitSec = Math.max(0, Math.min(100, args.waitSeconds == null ? 90 : Number(args.waitSeconds) || 0));
    const w = await artboard.wait(board, { since, waitMs: busy() ? waitSec * 1000 : 0 });
    cursors.set(k, w.seq);
    const lines = R.eventsReport(board, w.events);
    const still = busy();
    if (!lines.length) lines.push(still ? `No results yet${w.timedOut ? ` after ${waitSec} s` : ''}.` : 'Nothing new since your last artboard_wait.');
    if (still) {
      const extra = [pipeline.pendingBuilds(artboard, board).length ? 'a PSD build' : '', pendingFlattens(artboard, board).length ? 'flatten tones' : ''].filter(Boolean);
      lines.push(`Still running: ${runner.busy().length} job(s)${extra.length ? ` + ${extra.join(' + ')}` : ''}.`);
      lines.push(waitHint(board, w.seq, meta.agent));
    } else {
      lines.push('Nothing is running. Next: look at the results (Read the thumbs), reject clear failures yourself with artboard_mark, then show the round as ONE sheet with artboard_show {images: [...]}.');
    }
    return lines.join('\n');
  },

  async show(args, meta) {
    const board = await boardFor(meta);
    if (Array.isArray(args.images) && args.images.length) {
      const res = await artboard.sheet(board, args.images, { title: args.title });
      const how = await openPreview(res.file, meta, board);
      const n = res.node;
      const lines = [`Sheet ${n.id}: ${res.file} (${n.width}x${n.height}), ${how}.`, `Numbers: ${res.numbers.map((x) => `${x.n} = ${x.id}`).join(', ')}`];
      if (n.missing && n.missing.length) lines.push(`Missing files: ${n.missing.join(', ')}`);
      return lines.join('\n');
    }
    if (args.id) return R.detailsText(board, artboard.details(board, String(args.id)));
    return R.overview(board, artboard.activeBrief(board), { running: artboard.runner(board).busy().length });
  },

  async mark(args, meta) {
    const board = await boardFor(meta);
    const ids = [...new Set([...(args.id ? [args.id] : []), ...(Array.isArray(args.ids) ? args.ids : [])].map(String))];
    if (!ids.length) throw new Error('Give id (or ids).');
    if (args.status == null && args.reason == null && args.note == null && args.starred == null) throw new Error('Give status, reason, note or starred.');
    const tasteBefore = board.state.taste.length;
    const lines = [];
    for (const id of ids) {
      const node = artboard.mark(board, id, { status: args.status, reason: args.reason, note: args.note, starred: args.starred });
      lines.push(`${node.id}: ${node.status}${node.reason ? ` ("${R.cut(node.reason, 80)}")` : ''}${node.starred ? ', starred' : ''}`);
    }
    const added = board.state.taste.length - tasteBefore;
    lines.push(`Taste memory: ${R.tasteCount(board)}${added > 0 ? ` (+${added} line from this reason, used by every later prompt)` : ''}.`);
    return lines.join('\n');
  },

  async branch(args, meta) {
    const board = await boardFor(meta);
    const res = artboard.branch(board, String(args.id), {
      mode: args.mode,
      instruction: args.instruction,
      variants: args.variants == null ? undefined : clampInt(args.variants, 1, 4, 2),
      refs: args.refs,
      keyColor: args.keyColor,
    });
    noteStart(meta, board, res.seq);
    return startedText(board, res, `${res.node.id} (${args.mode || 'refine'} of ${args.id}, round ${res.round})`, meta);
  },

  async layers(args, meta) {
    const board = await boardFor(meta);
    const flatten = flattenArg(args.flatten);
    const target = board.get(String(args.id));
    const noElements = !Array.isArray(args.elements) || !args.elements.length;
    if (flatten && noElements && target && target.type !== 'image') {
      // flatten tones of something that exists already (a built layers node, a PNG transform)
      const res = artboard.flatten(board, target.id, flatten);
      noteStart(meta, board, res.seq);
      return [
        `${res.node.id}: flattening tones of ${target.id} in the background (K ${res.node.params.k}, merge ${res.node.params.merge} dE, x${res.node.params.scale}); a tone PSD with one layer per flat colour follows.`,
        ...depsWarnings(),
        waitHint(board, res.seq, meta.agent),
      ].join('\n');
    }
    const res = artboard.layers(board, String(args.id), { elements: args.elements, keyColor: args.keyColor, flatten: flatten || undefined });
    noteStart(meta, board, res.seq);
    const els = (res.node.elements || []).map((e) => e.name).join(' < ');
    return [
      `${res.node.id}: drawing ${res.jobIds.length} element(s) alone (bottom to top: ${els}) on ${res.node.keyColor}; then key + align + PSD${res.node.flatten ? ' + flatten tones (a second, flat-tone PSD)' : ''}.`,
      ...depsWarnings(),
      waitHint(board, res.seq, meta.agent),
    ].join('\n');
  },

  async vectorize(args, meta) {
    const board = await boardFor(meta);
    const { id, ...opts } = args;
    const res = await artboard.vectorize(board, String(id), opts);
    const bytes = R.fileBytes(res.file);
    return `${res.node.id}: SVG ${res.file}${Number.isFinite(bytes) ? ` (${R.fmtBytes(bytes)}${res.node.paths ? `, ${res.node.paths} paths` : ''})` : ''}.`;
  },

  async export(args, meta) {
    const board = await boardFor(meta);
    const dir = args.dir || settings().exportDir;
    const res = await artboard.export(board, args.ids, { format: args.format, dir });
    const lines = [`Exported ${res.files.length} ${String(args.format).toUpperCase()} file(s) to ${res.dir}:`];
    for (const f of res.files) lines.push(`- ${f.id}: ${f.file} (${R.fmtBytes(f.bytes)})`);
    return lines.join('\n');
  },
};

for (const t of TOOLS) {
  vice.exports.handle(`tool:${t.name}`, async (_ctx, args = {}, meta = {}) => tools[t.name](args || {}, meta || {}));
}

async function registerTools() {
  try {
    if (!avail('agent-tools')) return;
    await vice.modules.call('agent-tools', 'registerTools', [TOOLS]);
  } catch (err) {
    log('agent-tools registration skipped:', err && (err.code || err.message));
  }
}
registerTools();
const features = () => ({ agentTools: avail('agent-tools'), preview: !!(vice.workspace && typeof vice.workspace.openPreview === 'function') });
if (typeof vice.on === 'function') {
  vice.on('modules-change', () => {
    registerTools();
    send('features', features());
  });
}

// ------------------------------------------------------------------ the /artboard skill for Claude Code

const SKILL_SRC = path.join(vice.moduleDir || __dirname, 'skill', 'SKILL.md');
const MARK = '<!-- installed by Vice Artboard -->';
async function claudeHomes() {
  const dirs = [path.join(os.homedir(), '.claude')];
  try {
    if (vice.agents && typeof vice.agents.claudeConfigDirs === 'function') for (const d of await vice.agents.claudeConfigDirs()) if (d) dirs.push(d);
  } catch {
    /* no permission or old Vice */
  }
  return [...new Set(dirs.map((d) => path.normalize(d)))];
}
const skillFile = (home) => path.join(home, 'skills', 'artboard', 'SKILL.md');

async function skillState() {
  const homes = await claudeHomes();
  return { installed: homes.some((h) => fs.existsSync(skillFile(h))) };
}
async function installSkill() {
  const text = `${fs.readFileSync(SKILL_SRC, 'utf8').trimEnd()}\n\n${MARK}\n`;
  for (const h of await claudeHomes()) {
    if (!fs.existsSync(h)) continue;
    const f = skillFile(h);
    if (fs.existsSync(f) && !fs.readFileSync(f, 'utf8').includes(MARK)) continue; // the user's own file
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
  return skillState();
}
async function removeSkill() {
  for (const h of await claudeHomes()) {
    const f = skillFile(h);
    try {
      if (fs.readFileSync(f, 'utf8').includes(MARK)) fs.rmSync(path.dirname(f), { recursive: true, force: true });
    } catch {
      /* not there */
    }
  }
  return skillState();
}
// On by default (so /artboard works in any chat), kept up to date; not again once the user removed it.
if (!vice.storage.get('skillRemoved', false)) installSkill().catch(() => {});
if (typeof vice.on === 'function') vice.on('uninstall', () => removeSkill());

// ------------------------------------------------------------------ launches (companion / New menu)

let pendingLaunch = null;
if (typeof vice.on === 'function') {
  vice.on('launch', ({ cwd, sessionId } = {}) => {
    if (sessionId) {
      // Claude on the left, our tab on the right: give that chat the board of its folder.
      if (!vice.storage.get('skillRemoved', false)) {
        skillState()
          .then((s) => !s.installed && installSkill())
          .catch(() => {});
      }
      try {
        const board = cwd ? openFor(cwd) : bindings.get(sessionId) ? boardAt(bindings.get(sessionId)) : null;
        if (board) {
          bind(sessionId, board.dir);
          select(sessionId, board.dir);
        }
      } catch (err) {
        log('artboard: launch:', err.message);
      }
      return;
    }
    pendingLaunch = { cwd: cwd || '', t: Date.now() };
    send('launch', pendingLaunch);
  });
}

// ------------------------------------------------------------------ the tab's API

const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp', '.svg': 'image/svg+xml' };
const MAX_IMAGE_BYTES = 40 * 1024 * 1024;

const inside = (child, parent) => {
  const rel = path.relative(parent, child);
  return !!parent && (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)));
};

/** A file of a board (board-relative or absolute inside the board / its project) for the tab. */
function boardFile(board, p) {
  const file = path.isAbsolute(String(p)) ? path.normalize(String(p)) : board.abs(String(p));
  if (!inside(file, board.dir) && !inside(file, board.state.project || board.dir)) throw new Error('that file is not part of this board');
  return file;
}

const api = {
  /** Everything the tab needs at start. sessionId: the chat it sits next to (if any). */
  async state(sessionId) {
    const sid = typeof sessionId === 'string' ? sessionId : '';
    let dir = (sid && bindings.get(sid)) || null;
    if (!dir && sid) {
      const cwd = await sessionCwd({ sessionId: sid });
      if (cwd) {
        try {
          dir = openFor(cwd).dir;
          bind(sid, dir);
        } catch (err) {
          log('artboard: state:', err.message);
        }
      }
    }
    if (!dir) dir = bindings.get('_') || null;
    const sel = pendingSelect && Date.now() - pendingSelect.t < 60000 && (!pendingSelect.sessionId || !sid || pendingSelect.sessionId === sid) ? pendingSelect.dir : null;
    if (sel) {
      dir = sel;
      pendingSelect = null;
    }
    let view = null;
    if (dir) {
      try {
        view = artboard.view(boardAt(dir));
      } catch {
        view = null;
      }
    }
    const launch = pendingLaunch && Date.now() - pendingLaunch.t < 60000 ? pendingLaunch : null;
    pendingLaunch = null;
    return {
      current: view ? view.dir : null,
      view,
      boards: view && view.project ? artboard.listBoards(view.project) : [],
      open: artboard.openBoards(),
      launch,
      deps,
      settings: settings(),
      features: features(),
      skill: await skillState(),
    };
  },
  launchSeen() {
    pendingLaunch = null;
    return true;
  },
  listBoards: (project) => artboard.listBoards(project),
  /** Opens (or creates) a board and makes it this tab's / chat's board. */
  openBoard({ project, name, dir } = {}, sessionId) {
    const board = dir ? boardAt(dir) : name ? watch(artboard.openBoard({ project: path.resolve(project), name })) : openFor(project);
    bind(typeof sessionId === 'string' ? sessionId : '', board.dir);
    return artboard.view(board);
  },
  view: (dir) => artboard.view(boardAt(dir)),
  details: (dir, id) => artboard.details(boardAt(dir), id),
  /** A board image as a data URL (thumbs, sheets, finals). */
  image(dir, p) {
    const board = boardAt(dir);
    const file = boardFile(board, p);
    const type = IMAGE_TYPES[path.extname(file).toLowerCase()];
    if (!type) throw new Error('not an image file');
    const st = fs.statSync(file);
    if (st.size > MAX_IMAGE_BYTES) throw new Error('image too big to show');
    return `data:${type};base64,${fs.readFileSync(file).toString('base64')}`;
  },
  brief: (dir, o) => artboard.brief(boardAt(dir), o || {}),
  mark: (dir, id, m) => artboard.mark(boardAt(dir), id, m || {}),
  addTaste: (dir, kind, text) => artboard.addTaste(boardAt(dir), kind, text),
  updateTaste: (dir, id, patch) => artboard.updateTaste(boardAt(dir), id, patch || {}),
  removeTaste: (dir, id) => artboard.removeTaste(boardAt(dir), id),
  /** Board node layout from the graph (x, y) or a title edit. */
  moveNode(dir, id, x, y) {
    const board = boardAt(dir);
    board.updateNode(id, { x: Math.round(Number(x) || 0), y: Math.round(Number(y) || 0) });
    return true;
  },
  removeNode(dir, id) {
    const board = boardAt(dir);
    artboard.cancelNode(board, id);
    return board.removeNode(id);
  },
  generate(dir, o) {
    const res = artboard.generate(boardAt(dir), o || {});
    return { node: res.node, jobIds: res.jobIds, round: res.round };
  },
  branch(dir, id, o) {
    const res = artboard.branch(boardAt(dir), id, o || {});
    return { node: res.node, jobIds: res.jobIds, round: res.round };
  },
  /** N more takes like this image. */
  moreVariants(dir, id, n) {
    return api.branch(dir, id, { mode: 'variants', variants: clampInt(n, 1, 4, 4) });
  },
  recolor(dir, id, instruction, n) {
    return api.branch(dir, id, { mode: 'recolor', instruction, variants: n == null ? undefined : clampInt(n, 1, 4, 2) });
  },
  /** Runs a generate node again with the same settings (a new round). */
  rerun(dir, genId) {
    const board = boardAt(dir);
    const g = board.need(genId);
    if (g.type !== 'generate') throw new Error(`${genId} is a ${g.type}, not a generate node`);
    return api.generate(dir, { prompt: g.prompt, refs: g.refs, variants: g.variants, keyColor: g.keyColor, mode: g.mode, kind: g.kind, texts: g.texts, aspect: g.aspect, parent: g.parentId || undefined });
  },
  layers(dir, id, elements, o) {
    const res = artboard.layers(boardAt(dir), id, { ...(o || {}), elements });
    return { node: res.node, jobIds: res.jobIds };
  },
  redrawLayer(dir, layersId, name) {
    const res = artboard.redrawLayer(boardAt(dir), layersId, name);
    return { node: res.node, jobIds: res.jobIds };
  },
  async rebuildLayers(dir, layersId) {
    await artboard.rebuildLayers(boardAt(dir), layersId);
    return true;
  },
  async transform(dir, id, o) {
    const res = await artboard.transform(boardAt(dir), id, o || {});
    return { node: res.node, file: res.file };
  },
  /** Flattens tones of an image / PNG transform / built layers node in the background. */
  flatten(dir, id, o) {
    const res = artboard.flatten(boardAt(dir), id, o || {});
    return { node: res.node };
  },
  rerunFlatten(dir, id) {
    const res = artboard.rerunFlatten(boardAt(dir), id);
    return { node: res.node };
  },
  async sheet(dir, ids, o) {
    const res = await artboard.sheet(boardAt(dir), ids, o || {});
    return { node: res.node, file: res.file, numbers: res.numbers };
  },
  /** Opens a board file as one preview tab (sheets). */
  async openPreview(dir, p, sessionId) {
    const board = boardAt(dir);
    return openPreview(boardFile(board, p), { sessionId: typeof sessionId === 'string' ? sessionId : undefined }, board);
  },
  /** Exports to `folder`, or to a folder the user picks (null when they cancel). */
  async export(dir, ids, format, folder) {
    let out = folder;
    if (!out) {
      const r = await dialog.showOpenDialog({ title: 'Export to folder', properties: ['openDirectory', 'createDirectory'] });
      if (r.canceled || !r.filePaths.length) return null;
      out = r.filePaths[0];
    }
    const res = await artboard.export(boardAt(dir), ids, { format, dir: out });
    return { node: res.node, dir: res.dir, files: res.files };
  },
  retry: (dir, jobId) => artboard.retry(boardAt(dir), jobId),
  cancel: (dir, jobId) => artboard.cancel(boardAt(dir), jobId),
  cancelNode: (dir, nodeId) => artboard.cancelNode(boardAt(dir), nodeId),
  async pickFiles() {
    const r = await dialog.showOpenDialog({ title: 'Reference images', properties: ['openFile', 'multiSelections'], filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif'] }] });
    return r.canceled ? null : r.filePaths;
  },
  async pickFolder() {
    const r = await dialog.showOpenDialog({ properties: ['openDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  },
  addReference: (dir, o) => artboard.addReference(boardAt(dir), o || {}),
  /** The clipboard image (e.g. a project screenshot) as a Reference node. */
  async pasteScreenshot(dir, label) {
    const board = boardAt(dir);
    const img = clipboard && typeof clipboard.readImage === 'function' ? clipboard.readImage() : null;
    if (!img || (typeof img.isEmpty === 'function' && img.isEmpty())) throw new Error('The clipboard has no image. Copy a screenshot first.');
    const tmp = path.join(os.tmpdir(), `artboard-paste-${process.pid}-${Date.now()}.png`);
    fs.writeFileSync(tmp, img.toPNG());
    try {
      return await artboard.addReference(board, { paths: [tmp], source: 'screenshot', label: label || 'Screenshot', title: label || 'Screenshot' });
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  },
  async steamBoard(dir, games, o) {
    const res = await artboard.steamBoard(boardAt(dir), { ...(o || {}), games });
    return { node: res.node, sheet: res.sheet, notes: res.notes };
  },
  /** The dependency check (again with refresh). */
  async deps(refresh) {
    if (refresh || !deps.at) {
      resetPythonCache();
      await refreshDeps();
    }
    return deps;
  },
  saveSettings(patch) {
    const before = settings();
    vice.storage.set('settings', patchSettings(vice.storage.get('settings', {}) || {}, patch));
    const after = settings();
    if (before.python !== after.python || JSON.stringify(before.codex) !== JSON.stringify(after.codex) || before.provider !== after.provider) {
      resetPythonCache();
      refreshDeps();
    }
    return after;
  },
  async openFolder(p) {
    if (p && fs.existsSync(p)) await shell.openPath(p);
    return true;
  },
  installSkill() {
    vice.storage.set('skillRemoved', false);
    return installSkill();
  },
  removeSkill() {
    vice.storage.set('skillRemoved', true);
    return removeSkill();
  },
};

if (ipcMain && typeof ipcMain.handle === 'function') {
  ipcMain.handle('api', async (_e, method, ...args) => {
    if (!Object.prototype.hasOwnProperty.call(api, method)) throw new Error(`Unknown method ${method}`);
    return api[method](...args);
  });
}

// ------------------------------------------------------------------ shutdown

// Running jobs become 'interrupted' (Retry runs them again); every board is saved.
const flush = () => {
  for (const e of artboard.boards.values()) {
    try {
      e.board.flush();
    } catch {
      /* best effort */
    }
  }
};
if (app && typeof app.on === 'function') {
  app.on('before-quit', () => {
    artboard.shutdown({ timeoutMs: 2000 }).catch(() => {});
    flush();
  });
}
process.on('exit', flush);

module.exports = { api, tools, TOOLS, artboard };
