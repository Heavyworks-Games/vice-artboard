'use strict';
// backend.js with a mocked `vice` / `electron`: the agent tools end to end against the fake
// codex (test/fake-codex.js). The real codex and the user's ~/.claude are never touched.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { checkDeps } = require('../lib/py');
const { encodePng, solidRgba } = require('../lib/png');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artboard-backend-'));
const project = path.join(root, 'Proje Çalışma'); // non-ASCII on purpose
fs.mkdirSync(project);
const codexHome = path.join(root, 'codex-home');
fs.mkdirSync(codexHome);
const FAKE = path.join(__dirname, 'fake-codex.js');

const storage = {
  skillRemoved: true, // never write the real ~/.claude in tests
  settings: { notify: true, codex: { command: { bin: process.execPath, args: [FAKE] }, home: codexHome, env: { FAKE_CODEX_MODE: '' } } },
};
const beside = [];
const previews = [];
const sent = [];
const notes = [];
const handlers = {};
const registered = [];
const vice = {
  moduleId: 'artboard',
  moduleDir: path.join(__dirname, '..'),
  dataDir: path.join(root, 'data'),
  ui: { send: (ch, p) => sent.push([ch, p]), open: async () => {} },
  storage: { get: (k, f) => (k in storage ? JSON.parse(JSON.stringify(storage[k])) : f), set: (k, v) => (storage[k] = JSON.parse(JSON.stringify(v))) },
  log: () => {},
  exports: { handle: (name, fn) => (handlers[name] = fn) },
  modules: { isAvailable: (id) => id === 'agent-tools', call: async (id, method, args) => registered.push([id, method, args]) },
  sessions: { get: async (id) => (id === 'tab-1' ? { id, cwd: project, tool: 'claude' } : null) },
  workspace: { openBeside: async (id) => beside.push(id), openPreview: async (file, line, o) => previews.push([file, o]) },
  notify: async (title, body) => notes.push([title, body]),
  on: () => {},
};
fs.mkdirSync(vice.dataDir, { recursive: true });
const electron = { app: { on: () => {} }, ipcMain: { handle: () => {} }, dialog: {}, shell: {}, clipboard: {} };
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vice') return vice;
  if (request === 'electron') return electron;
  return origLoad.call(this, request, parent, isMain);
};
const { tools, TOOLS, artboard, api } = require('../backend');

const meta = { agent: 'claude', sessionId: 'tab-1', callId: 'x' };
const depsReady = checkDeps().then((d) => d.ok);

/** Calls artboard_wait until nothing is running (or 60 tries). */
async function waitAll() {
  let out = '';
  let all = '';
  for (let i = 0; i < 60; i++) {
    out = await tools.wait({ waitSeconds: 10 }, meta);
    all += `${out}\n`;
    if (/Nothing is running/.test(out)) break;
  }
  return all;
}

test.after(async () => {
  await artboard.shutdown({ timeoutMs: 3000 });
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* a killed process may still hold a file on Windows */
  }
});

// ------------------------------------------------------------------ declarations

test('the manifest is a Vice module with a Claude companion and agent tools', () => {
  const m = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vice-module.json'), 'utf8'));
  assert.equal(m.id, 'artboard');
  assert.equal(m.name, 'Artboard');
  assert.equal(m.backend, 'backend.js');
  assert.equal(m.backgroundStart, true);
  assert.equal(m.ui.entry, 'ui/index.html');
  assert.equal(m.ui.companion.tool, 'claude');
  const i = m.ui.companion.args.indexOf('--append-system-prompt');
  assert.ok(i >= 0, 'companion appends a system prompt');
  const prompt = m.ui.companion.args[i + 1];
  assert.match(prompt, /artboard_open/);
  assert.match(prompt, /ToolSearch/);
  assert.match(prompt, /artboard_mark/);
  assert.ok(prompt.length < 2000, 'about as long as Crew\'s');
  assert.deepEqual(m.uses, ['agent-tools']);
  for (const p of ['terminal', 'notifications', 'filesystem', 'shell']) assert.ok(m.permissions.includes(p), p);
  assert.ok(fs.existsSync(path.join(__dirname, '..', m.icon)));
  const pkg = require('../package.json');
  assert.equal(pkg.version, m.version);
  const skill = fs.readFileSync(path.join(__dirname, '..', 'skill', 'SKILL.md'), 'utf8');
  assert.match(skill, /^---\r?\nname: artboard\r?\n/);
});

test('tools are declared compactly, with valid schemas, and registered with agent-tools', () => {
  assert.deepEqual(
    TOOLS.map((t) => t.name),
    ['open', 'brief', 'generate', 'wait', 'show', 'mark', 'branch', 'layers', 'vectorize', 'export']
  );
  const size = JSON.stringify(TOOLS).length;
  assert.ok(size < 9000, `tool specs cost ~${Math.round(size / 4)} tokens`);
  const walk = (s, where) => {
    assert.ok(s && typeof s === 'object', where);
    if (s.type === 'object') {
      for (const [k, v] of Object.entries(s.properties || {})) walk(v, `${where}.${k}`);
      for (const r of s.required || []) assert.ok(s.properties && r in s.properties, `${where} requires unknown ${r}`);
    }
    if (s.type === 'array') walk(s.items, `${where}[]`);
    assert.ok(['object', 'string', 'number', 'integer', 'boolean', 'array'].includes(s.type), `${where}: type ${s.type}`);
  };
  for (const t of TOOLS) {
    assert.match(t.name, /^[a-z]+$/);
    assert.ok(t.description && t.description.length <= 400, `${t.name} description`);
    assert.equal(t.inputSchema.type, 'object');
    walk(t.inputSchema, t.name);
    assert.equal(typeof tools[t.name], 'function', `handler for ${t.name}`);
    assert.equal(typeof handlers[`tool:${t.name}`], 'function', `exported tool:${t.name}`);
    if (t.timeoutMs) assert.ok(t.timeoutMs > 0 && t.timeoutMs <= 30 * 60000);
  }
  const reg = registered.find(([id, method]) => id === 'agent-tools' && method === 'registerTools');
  assert.ok(reg, 'registerTools called');
  assert.equal(reg[2][0], TOOLS);
});

// ------------------------------------------------------------------ the loop

test('open: a board for the chat folder, the pane beside the chat, the board selected', async () => {
  const out = await tools.open({}, meta);
  assert.match(out, /Board "main" at /);
  assert.match(out, /next to this chat/);
  assert.deepEqual(beside, ['tab-1']);
  const dir = path.join(project, '.artboard', 'main');
  assert.ok(fs.existsSync(path.join(dir, 'board.json')));
  assert.ok(sent.some(([ch, p]) => ch === 'select' && p.dir === dir && p.sessionId === 'tab-1'));
  assert.match(await tools.open({ project }, {}), /not a Vice session/);
  const st = await api.state('tab-1');
  assert.equal(st.current, dir);
  assert.equal(st.view.name, 'main');
  assert.ok(st.deps && 'python' in st.deps);
  // through the exported handler, like Vice calls it
  assert.match(await handlers['tool:show'](null, {}, meta), /Board "main"/);
});

test('brief, then generate -> wait -> images, with the brief in the prompt sent', async () => {
  const b = await tools.brief({ goal: 'A logo for Harbor Lights', palette: 'navy, bone', must: ['lighthouse beam'], mustNot: ['gradients'], texts: ['HARBOR LIGHTS'] }, meta);
  assert.match(b, /Brief brief-1 created/);
  assert.match(await tools.brief({ palette: 'navy, bone, rust' }, meta), /Brief brief-1 updated/);

  const g = await tools.generate({ prompt: 'Title on a riveted plate', variants: 2 }, meta);
  assert.match(g, /gen-1 \(round 1\): 2 job\(s\)/);
  assert.match(g, /run_in_background/);
  assert.match(g, /wait\.js" ".*main" \d+/);
  assert.match(g, /artboard_wait/);

  const text = await waitAll();
  assert.match(text, /gen-1 \(round 1\): 2 image\(s\)/);
  assert.match(text, /- img-1/);
  assert.match(text, /- img-2/);
  assert.match(text, /Nothing is running/);
  // reported once
  assert.match(await tools.wait({ waitSeconds: 0 }, meta), /Nothing new/);

  const board = artboard.board(path.join(project, '.artboard', 'main'));
  const prompt = board.get('img-1').promptSent;
  assert.match(prompt, /Harbor Lights/);
  assert.match(prompt, /navy, bone, rust/);
  if (await depsReady) {
    assert.match(text, /keyed \d+x\d+: .*keyed\.png · thumb .*thumb\.png/);
  }
  const details = await tools.show({ id: 'img-1' }, meta);
  assert.match(details, /img-1 image/);
  assert.match(details, /Prompt sent/);
  assert.match(details, /Jobs: job-\d+ done/);
  await new Promise((r) => setTimeout(r, 400)); // board views are pushed at most every 250 ms
  assert.ok(sent.some(([ch, p]) => ch === 'board' && p.view && p.view.nodes.some((n) => n.id === 'img-1')), 'board view pushed to the tab');
  assert.ok(notes.some(([t]) => /Artboard/.test(t)), 'a notification for the finished round');
});

test('mark -> taste memory, and the next prompt avoids it', async () => {
  const out = await tools.mark({ id: 'img-2', status: 'reject', reason: 'too toony, candy colours' }, meta);
  assert.match(out, /img-2: rejected \("too toony, candy colours"\)/);
  assert.match(out, /0 keep \/ 1 avoid/);
  const liked = await tools.mark({ ids: ['img-1'], status: 'like', reason: 'heavy slab letters', starred: true }, meta);
  assert.match(liked, /img-1: liked .*starred/);
  assert.match(liked, /1 keep \/ 1 avoid/);
  await assert.rejects(tools.mark({ id: 'img-1' }, meta), /Give status/);

  const board = artboard.board(path.join(project, '.artboard', 'main'));
  const b = await tools.branch({ id: 'img-1', mode: 'variants', variants: 1 }, meta);
  assert.match(b, /gen-2 \(variants of img-1, round 2\): 1 job/);
  const job = board.job(board.get('gen-2').jobIds[0]);
  const prompt = fs.readFileSync(board.abs(job.promptFile), 'utf8');
  assert.match(prompt, /too toony, candy colours/);
  assert.match(prompt, /heavy slab letters/);
  const text = await waitAll();
  assert.match(text, /gen-2 \(round 2\): 1 image/);
  const overview = await tools.show({}, meta);
  assert.match(overview, /avoid: too toony/);
  assert.match(overview, /Round 2: img-3/);
});

test('show images: ONE numbered sheet opened as one preview', async (t) => {
  if (!(await depsReady)) return t.skip('Python image helpers missing');
  const out = await tools.show({ images: ['img-1', 'img-2', 'img-3'] }, meta);
  assert.match(out, /Sheet sheet-1: .*sheet\.png \(\d+x\d+\), opened for the user as one preview tab/);
  assert.match(out, /Numbers: 1 = img-1, 2 = img-2, 3 = img-3/);
  assert.equal(previews.length, 1);
  assert.match(previews[0][0], /sheet\.png$/);
  assert.equal(previews[0][1].sessionId, 'tab-1');
});

test('export png into a folder; svg through vectorize', async (t) => {
  const out = await tools.export({ ids: ['img-1'], format: 'png', dir: 'finals' }, meta);
  assert.match(out, /Exported 1 PNG file\(s\) to .*finals/);
  const file = out.match(/- img-1: (.+\.png) \(/)[1];
  assert.ok(fs.existsSync(file));
  assert.ok(file.startsWith(path.join(project, 'finals')));
  await assert.rejects(tools.export({ ids: ['img-1'], format: 'psd' }, meta), /no PSD yet/);
  if (!(await depsReady)) return t.skip('Python image helpers missing');
  const v = await tools.vectorize({ id: 'img-1', color_precision: 6 }, meta);
  assert.match(v, /tf-1: SVG .*vector\.svg/);
  const svg = await tools.export({ ids: ['img-1'], format: 'svg' }, meta);
  assert.match(svg, /artboard-export/);
});

test('ui api: image data URL inside the board only, taste edits, settings', async () => {
  const dir = path.join(project, '.artboard', 'main');
  const board = artboard.board(dir);
  const url = api.image(dir, board.get('img-1').raw);
  assert.match(url, /^data:image\/png;base64,/);
  assert.throws(() => api.image(dir, path.join(root, 'codex-home', 'x.png')), /not part of this board/);
  const entry = api.addTaste(dir, 'avoid', 'red too loud');
  api.updateTaste(dir, entry.id, { text: 'red is too loud' });
  assert.ok(artboard.view(dir).taste.some((x) => x.text === 'red is too loud'));
  assert.equal(api.removeTaste(dir, entry.id), true);
  const s = api.saveSettings({ concurrency: 2, codex: { model: 'gpt-x' } });
  assert.equal(s.concurrency, 2);
  assert.equal(s.codex.model, 'gpt-x');
  assert.equal(s.codex.command.bin, process.execPath, 'codex settings are merged, not replaced');
  api.saveSettings({ codex: { model: '' } });
  const d = await api.deps(false);
  assert.ok(d.codex && d.codex.ok, `fake codex found: ${JSON.stringify(d.codex)}`);
});

test('brief refs + steam: reference nodes and ONE numbered Steam logo sheet (fake fetch)', async () => {
  const dir = path.join(project, '.artboard', 'main');
  const board = artboard.board(dir);
  const briefBefore = JSON.stringify(artboard.activeBrief(board));
  const calls = [];
  const reply = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => JSON.parse(body),
    arrayBuffer: async () => {
      const b = Buffer.isBuffer(body) ? body : Buffer.from(body);
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
    },
  });
  const origFetch = artboard.fetchFn;
  artboard.fetchFn = async (url) => {
    calls.push(url);
    const u = new URL(url);
    if (u.hostname === 'store.steampowered.com') {
      const term = u.searchParams.get('term');
      return reply(200, JSON.stringify(term === 'Game Alpha' ? { total: 1, items: [{ id: 111, name: 'Game Alpha' }] } : { total: 0, items: [] }));
    }
    const m = url.match(/\/apps\/(\d+)\/logo\.png$/);
    if (m && m[1] === '111') return reply(200, encodePng(40, 20, solidRgba(40, 20, '#3060c0')));
    if (m && m[1] === '222') return reply(200, encodePng(30, 30, solidRgba(30, 30, '#c06030')));
    return reply(404, 'not found');
  };
  try {
    const shot = path.join(project, 'shot.png');
    fs.writeFileSync(shot, encodePng(24, 16, solidRgba(24, 16, '#808080')));
    const previewsBefore = previews.length;
    const out = await tools.brief({ refs: ['shot.png', 'missing.png'], steam: ['Game Alpha', '222', '333', 'Nope Game'] }, meta);
    assert.doesNotMatch(out, /Brief brief-\d+ (created|updated)/, 'refs/steam alone leave the brief alone');
    assert.equal(JSON.stringify(artboard.activeBrief(board)), briefBefore);
    const refId = out.match(/- (ref-\d+): shot\.png · 24x16 · /)[1];
    const ref = board.get(refId);
    assert.equal(ref.type, 'reference');
    assert.ok(fs.existsSync(board.abs(ref.images[0].path)));
    assert.match(out, /Failed: ref missing\.png: image not found/);
    const steamId = out.match(/Steam board (ref-\d+): 2 logo\(s\)/)[1];
    assert.match(out, /Numbers: 1 = Game Alpha \(111\), 2 = 222/);
    assert.match(out, /Skipped \/ notes: .*333.*no logo \(HTTP 404\).*"Nope Game": not found on Steam/);
    const node = board.get(steamId);
    assert.equal(node.source, 'steam');
    assert.deepEqual(node.sheetMap.map((m) => m.appid), ['111', '222']);
    assert.ok(calls.every((u) => /steampowered\.com|steamstatic\.com/.test(u)));
    if (await depsReady) {
      assert.match(out, /sheet .*sheet\.png, opened for the user as one preview tab/);
      assert.equal(previews.length, previewsBefore + 1, 'the Steam sheet opens as one preview');
    }
    // a brief field with refs: both happen
    const both = await tools.brief({ palette: 'navy, bone, rust', refs: [shot] }, meta);
    assert.match(both, /Brief brief-1 updated/);
    assert.match(both, /- ref-\d+: shot\.png/);
    // nothing usable: a clear error
    await assert.rejects(tools.brief({ steam: ['Nope Game'] }, meta), /steam: no Steam logos found/);
  } finally {
    artboard.fetchFn = origFetch;
  }
});

test('errors are clear', async () => {
  await assert.rejects(tools.brief({ goal: 'x' }, { agent: 'claude', sessionId: 'nobody' }), /call artboard_open first/);
  await assert.rejects(tools.generate({ prompt: 'x', refs: ['nope-9'] }, meta), /reference not found/);
  await assert.rejects(tools.branch({ id: 'brief-1', mode: 'refine' }, meta), /branch works from an image/);
  await assert.rejects(tools.open({ project: path.join(root, 'missing') }, meta), /project folder not found/);
});
