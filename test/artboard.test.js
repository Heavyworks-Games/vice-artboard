'use strict';
// The Artboard service against test/fake-codex.js and a fake fetch (no network, no real codex).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Artboard, splitList, safeName } = require('../lib/artboard');
const { checkDeps } = require('../lib/py');
const { solidPng, encodePng, solidRgba, pngSize } = require('../lib/png');

const FAKE = path.join(__dirname, 'fake-codex.js');
const depsReady = checkDeps().then((d) => d.ok);

function pngBytes(w, h, color) {
  return encodePng(w, h, solidRgba(w, h, color));
}

/** A fetch stand-in: Steam store search for 'Game Alpha', logos for 111 and 222, 404 otherwise. */
function fakeFetch(calls) {
  const reply = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => JSON.parse(body),
    arrayBuffer: async () => {
      const b = Buffer.isBuffer(body) ? body : Buffer.from(body);
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
    },
  });
  return async (url) => {
    calls.push(url);
    const u = new URL(url);
    if (u.hostname === 'store.steampowered.com') {
      const term = u.searchParams.get('term');
      if (term === 'Game Alpha') return reply(200, JSON.stringify({ total: 1, items: [{ id: 111, name: 'Game Alpha' }, { id: 999, name: 'Other' }] }));
      return reply(200, JSON.stringify({ total: 0, items: [] }));
    }
    const m = url.match(/\/apps\/(\d+)\/logo\.png$/);
    if (m && m[1] === '111') return reply(200, pngBytes(40, 20, '#3060c0'));
    if (m && m[1] === '222') return reply(200, pngBytes(30, 30, '#c06030'));
    return reply(404, 'not found');
  };
}

function setup(t, { env = {} } = {}) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'artboard-svc-'));
  const home = path.join(project, 'codex-home');
  fs.mkdirSync(home);
  const calls = [];
  const changes = [];
  const settings = { codex: { command: { bin: process.execPath, args: [FAKE] }, home, env: { FAKE_CODEX_MODE: '', ...env } } };
  const ab = new Artboard({
    settings: () => settings,
    fetch: fakeFetch(calls),
    saveDelay: 10,
    changeDelay: 5,
    onChange: (dir, view) => changes.push({ dir, view }),
  });
  const board = ab.openBoard({ project, name: 'Service Test' });
  t.after(async () => {
    await ab.shutdown({ timeoutMs: 3000 });
    try {
      fs.rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* a killed process may still hold a file on Windows */
    }
  });
  return { project, ab, board, calls, changes };
}

async function done(ab, board, res, waitMs = 60000) {
  const w = await ab.wait(board, { since: res.seq, waitMs, kinds: ['generate-done'] });
  assert.ok(!w.timedOut, `timed out; events: ${JSON.stringify(w.events)}`);
  const ev = w.events.find((e) => e.kind === 'generate-done' && e.node === res.node.id);
  assert.ok(ev, 'generate-done for the node');
  return ev;
}

function argvOf(board, jobId) {
  return JSON.parse(fs.readFileSync(path.join(board.jobDir(jobId), 'fake-codex-argv.json'), 'utf8'));
}

function promptOf(board, jobId) {
  return fs.readFileSync(path.join(board.jobDir(jobId), 'prompt.txt'), 'utf8');
}

// ------------------------------------------------------------------ pure helpers

test('splitList and safeName', () => {
  assert.deepStrictEqual(splitList('a; b\n- c\n\n'), ['a', 'b', 'c']);
  assert.deepStrictEqual(splitList(['  x ', '', 'y']), ['x', 'y']);
  assert.strictEqual(safeName('Çay ocağı logo.png'), 'ay_oca_logo.png');
  assert.strictEqual(safeName('***'), 'file');
});

// ------------------------------------------------------------------ boards and brief

test('openBoard reuses an open board, lists it, and the brief is one active node', async (t) => {
  const { project, ab, board, changes } = setup(t);
  assert.strictEqual(ab.openBoard({ project, name: 'Service Test' }), board);
  assert.strictEqual(ab.board(board.dir), board);
  const b1 = ab.brief(board, { goal: 'A logo for Harbor Lights', palette: 'navy, off-white', must: 'readable title; bold silhouette', mustNot: ['gradients'] });
  const b2 = ab.brief(board, { palette: 'navy, bone, rust' });
  assert.strictEqual(b2.id, b1.id);
  assert.strictEqual(b2.goal, 'A logo for Harbor Lights');
  assert.strictEqual(b2.palette, 'navy, bone, rust');
  assert.deepStrictEqual(b2.must, ['readable title', 'bold silhouette']);
  assert.strictEqual(board.nodes('brief').length, 1);
  assert.strictEqual(ab.view(board).briefId, b1.id);
  const b3 = ab.brief(board, { goal: 'Key art', create: true });
  assert.notStrictEqual(b3.id, b1.id);
  assert.strictEqual(ab.activeBrief(board).id, b3.id);
  board.flush();
  assert.deepStrictEqual(ab.listBoards(project).map((x) => x.slug), ['service-test']);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(changes.length >= 1 && changes[changes.length - 1].dir === board.dir);
});

// ------------------------------------------------------------------ generate / taste / branch

test('generate: the brief reaches the prompt file of the job and the node has promptSent', async (t) => {
  const { ab, board } = setup(t);
  ab.brief(board, { goal: 'A heavy slab logo for Harbor Lights', palette: 'navy and bone white', must: ['lighthouse beam'], mustNot: ['gradients'] });
  const res = ab.generate(board, { prompt: 'Title on a riveted plate', variants: 1 });
  assert.strictEqual(res.jobIds.length, 1);
  assert.strictEqual(res.round, 1);
  assert.match(res.waitCommand, /wait\.js/);
  const node = board.get(res.node.id);
  assert.strictEqual(node.briefId, ab.activeBrief(board).id);
  assert.ok(board.parentsOf(node.id, 'brief').length === 1);
  const prompt = promptOf(board, res.jobIds[0]);
  for (const s of ['A heavy slab logo for Harbor Lights', 'navy and bone white', 'lighthouse beam', 'gradients', 'Title on a riveted plate']) {
    assert.ok(prompt.includes(s), `prompt has "${s}"`);
  }
  assert.strictEqual(node.promptSent, prompt);
  assert.strictEqual(node.keyColor, 'green');
  const ev = await done(ab, board, res);
  assert.strictEqual(ev.images.length, 1);
  assert.strictEqual(argvOf(board, res.jobIds[0]).prompt, prompt);
  const r2 = ab.generate(board, { prompt: 'Same, forest and moss tones' , variants: 1 });
  assert.strictEqual(r2.round, 2);
  assert.strictEqual(board.get(r2.node.id).keyColor, 'magenta');
  await done(ab, board, r2);
});

test('generate rejects bad input before adding a node', (t) => {
  const { ab, board } = setup(t);
  assert.throws(() => ab.generate(board, { variants: 1 }), /needs a prompt or a brief goal/);
  assert.throws(() => ab.generate(board, { prompt: 'x', refs: ['nope/missing.png'] }), /reference not found/);
  assert.throws(() => ab.generate(board, { prompt: 'x', mode: 'refine' }), /needs an attached reference/);
  assert.strictEqual(board.nodes('generate').length, 0);
});

test('taste: a reject reason reaches the next generate prompt; mark none removes it', async (t) => {
  const { ab, board } = setup(t);
  ab.brief(board, { goal: 'A logo for Harbor Lights' });
  const r1 = ab.generate(board, { prompt: 'First take', variants: 1 });
  const ev = await done(ab, board, r1);
  const imgId = ev.images[0];
  const marked = ab.mark(board, imgId, { status: 'rejected', reason: 'too toony / candy colours / cartoon clouds', note: 'clouds look like cotton' });
  assert.strictEqual(marked.status, 'rejected');
  assert.strictEqual(marked.notes.length, 1);
  const kept = ab.addTaste(board, 'keep', 'heavy industrial slab letters');
  const r2 = ab.generate(board, { prompt: 'Second take', variants: 1 });
  const p2 = promptOf(board, r2.jobIds[0]);
  assert.match(p2, /Avoid/);
  assert.ok(p2.includes('too toony / candy colours / cartoon clouds'));
  assert.ok(p2.includes('heavy industrial slab letters'));
  await done(ab, board, r2);
  ab.updateTaste(board, kept.id, { enabled: false });
  ab.mark(board, imgId, { status: 'none' });
  assert.strictEqual(board.get(imgId).status, 'new');
  const r3 = ab.generate(board, { prompt: 'Third take', variants: 1 });
  const p3 = promptOf(board, r3.jobIds[0]);
  assert.ok(!p3.includes('too toony'));
  assert.ok(!p3.includes('heavy industrial slab letters'));
  await done(ab, board, r3);
  assert.ok(ab.removeTaste(board, kept.id));
});

test('branch(recolor) attaches the image with -i and links it as the parent', async (t) => {
  const { ab, board } = setup(t);
  ab.brief(board, { goal: 'A logo for Harbor Lights', kind: 'game logo', texts: 'HARBOR LIGHTS' });
  const r1 = ab.generate(board, { prompt: 'First take', variants: 1 });
  assert.strictEqual(board.get(r1.node.id).kind, 'game logo');
  const ev = await done(ab, board, r1);
  const imgId = ev.images[0];
  const img = board.get(imgId);
  const br = ab.branch(board, imgId, { mode: 'recolor', instruction: 'navy plate, bone letters, a muted rust accent', variants: 1 });
  const gen = board.get(br.node.id);
  assert.strictEqual(gen.mode, 'recolor');
  assert.strictEqual(gen.parentId, imgId);
  assert.deepStrictEqual(gen.refs, [imgId]);
  assert.deepStrictEqual(board.parentsOf(gen.id, 'ref').map((n) => n.id), [imgId]);
  assert.deepStrictEqual(gen.texts, ['HARBOR LIGHTS']);
  await done(ab, board, br);
  const rec = argvOf(board, br.jobIds[0]);
  const i = rec.argv.indexOf('-i');
  assert.ok(i > rec.argv.indexOf('-'), 'prompt before -i');
  assert.strictEqual(path.resolve(rec.argv[i + 1]), board.abs(img.raw));
  assert.match(rec.prompt, /navy plate, bone letters/);
  assert.throws(() => ab.branch(board, r1.node.id, { mode: 'recolor' }), /works from an image/);
  assert.throws(() => ab.branch(board, imgId, { mode: 'layer' }), /bad branch mode/);
});

// ------------------------------------------------------------------ details / export

test('details: prompt, refs, job log tail, tokens and duration', async (t) => {
  const { ab, board } = setup(t);
  ab.brief(board, { goal: 'A logo for Harbor Lights' });
  const r1 = ab.generate(board, { prompt: 'Detail take', variants: 1 });
  const ev = await done(ab, board, r1);
  const d = ab.details(board, ev.images[0]);
  assert.strictEqual(d.node.id, ev.images[0]);
  assert.match(d.promptSent, /Detail take/);
  assert.strictEqual(d.jobs.length, 1);
  assert.strictEqual(d.jobs[0].tokens, 12345);
  assert.ok(Number.isFinite(d.jobs[0].ms));
  assert.ok(d.jobs[0].log.some((l) => l.includes('[artboard]')));
  assert.strictEqual(d.tokens, 12345);
  assert.ok(fs.existsSync(d.files.raw));
  assert.deepStrictEqual(d.parents.map((p) => p.id), [r1.node.id]);
  const g = ab.details(board, r1.node.id);
  assert.match(g.promptSent, /Detail take/);
  assert.deepStrictEqual(g.children.map((c) => c.id), [ev.images[0]]);
});

test('export png copies readable files into a folder; psd/svg say what is missing', async (t) => {
  const { project, ab, board } = setup(t);
  ab.brief(board, { goal: 'A logo for Harbor Lights' });
  const r1 = ab.generate(board, { prompt: 'Export take', variants: 1 });
  const ev = await done(ab, board, r1);
  const imgId = ev.images[0];
  const out = path.join(project, 'exported');
  const res = await ab.export(board, [imgId], { format: 'png', dir: out });
  assert.strictEqual(res.files.length, 1);
  assert.strictEqual(path.basename(res.files[0].file), `service-test-r1-${imgId}.png`);
  const img = board.get(imgId);
  const size = pngSize(res.files[0].file);
  assert.deepStrictEqual(size, img.keyed ? { width: img.keyedWidth, height: img.keyedHeight } : { width: 96, height: 64 });
  const again = await ab.export(board, [imgId], { format: 'png', dir: out });
  assert.strictEqual(path.basename(again.files[0].file), `service-test-r1-${imgId}-2.png`);
  assert.strictEqual(res.node.type, 'export');
  assert.deepStrictEqual(board.parentsOf(res.node.id).map((n) => n.id), [imgId]);
  ab.setHook('vectorize', null); // the default hook vectorizes (see layers-pipeline.test.js)
  await assert.rejects(ab.export(board, [imgId], { format: 'svg', dir: out }), /vectorize first/);
  await assert.rejects(ab.export(board, [imgId], { format: 'psd', dir: out }), /build its layers first/);

  // a vectorize hook makes the SVG on demand
  ab.setHook('vectorize', async (b, id) => {
    const file = path.join(b.nodeDir(id), 'vector.svg');
    fs.writeFileSync(file, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    b.updateNode(id, { svg: b.rel(file) });
    return { file: b.rel(file) };
  });
  const svg = await ab.export(board, [imgId], { format: 'svg', dir: out });
  assert.match(fs.readFileSync(svg.files[0].file, 'utf8'), /<svg/);
});

// ------------------------------------------------------------------ references / steam / sheet

test('addReference copies files into the board; generate can attach it', async (t) => {
  const { project, ab, board } = setup(t);
  const src = path.join(project, 'shots', 'menu shot.png');
  fs.mkdirSync(path.dirname(src));
  solidPng(src, 50, 30, '#204080');
  const ref = await ab.addReference(board, { paths: ['shots/menu shot.png'], source: 'screenshot', label: 'main menu' });
  assert.strictEqual(ref.type, 'reference');
  assert.strictEqual(ref.images.length, 1);
  assert.strictEqual(ref.images[0].label, 'main menu');
  assert.strictEqual(ref.images[0].source, 'screenshot');
  assert.ok(fs.existsSync(board.abs(ref.images[0].path)));
  assert.deepStrictEqual([ref.images[0].width, ref.images[0].height], [50, 30]);
  if (await depsReady) assert.ok(ref.thumb && fs.existsSync(board.abs(ref.thumb)));
  await assert.rejects(ab.addReference(board, { paths: ['shots/none.png'] }), /image not found/);

  ab.brief(board, { goal: 'A logo for Harbor Lights' });
  const r = ab.generate(board, { prompt: 'Match the menu mood', refs: [ref.id], variants: 1 });
  await done(ab, board, r);
  const rec = argvOf(board, r.jobIds[0]);
  assert.strictEqual(path.resolve(rec.argv[rec.argv.indexOf('-i') + 1]), board.abs(ref.images[0].path));
  assert.match(rec.prompt, /main menu/);
});

test('steamBoard: one sheet from a name and an appid, a 404 is skipped with a note', async (t) => {
  const { ab, board, calls } = setup(t);
  const res = await ab.steamBoard(board, { games: ['Game Alpha', 222, '333', 'Nothing Like This'] });
  const node = res.node;
  assert.strictEqual(node.type, 'reference');
  assert.strictEqual(node.source, 'steam');
  assert.deepStrictEqual(node.images.map((i) => i.appid), ['111', '222']);
  assert.strictEqual(node.images[0].name, 'Game Alpha');
  assert.deepStrictEqual(node.sheetMap, [
    { n: 1, appid: '111', name: 'Game Alpha' },
    { n: 2, appid: '222', name: '' },
  ]);
  assert.ok(res.notes.some((n) => n.includes('333') && n.includes('404')));
  assert.ok(res.notes.some((n) => n.includes('Nothing Like This')));
  assert.ok(calls.some((u) => u.includes('storesearch') && u.includes('term=Game%20Alpha')));
  assert.ok(calls.includes('https://cdn.cloudflare.steamstatic.com/steam/apps/111/logo.png'));
  assert.deepStrictEqual(pngSize(board.abs(node.images[0].path)), { width: 40, height: 20 });
  if (!(await depsReady)) {
    t.diagnostic('python packages missing: sheet not checked');
    return;
  }
  assert.ok(res.sheet && fs.existsSync(res.sheet));
  assert.strictEqual(node.status, 'done');
  const s = pngSize(res.sheet);
  assert.deepStrictEqual(s, { width: 1800, height: 600 }); // 2 cols of 900x600
  await assert.rejects(ab.steamBoard(board, { games: ['333'] }), /no Steam logos found/);
});

test('sheet of 3 images: one numbered file and the number mapping on the node', async (t) => {
  const { ab, board } = setup(t);
  if (!(await depsReady)) {
    t.skip('python packages missing');
    return;
  }
  ab.brief(board, { goal: 'A logo for Harbor Lights' });
  const r = ab.generate(board, { prompt: 'Three takes', variants: 3 });
  const ev = await done(ab, board, r);
  assert.strictEqual(ev.images.length, 3);
  const order = [ev.images[2], ev.images[0], ev.images[1]];
  const res = await ab.sheet(board, order, { title: 'Round 1' });
  assert.ok(fs.existsSync(res.file));
  assert.deepStrictEqual(pngSize(res.file), { width: 1860, height: 300 }); // 3 cols of 620x300
  assert.deepStrictEqual(res.node.numbers, order.map((id, i) => ({ n: i + 1, id })));
  assert.deepStrictEqual(res.node.imageIds, order);
  assert.strictEqual(res.node.title, 'Round 1');
  assert.deepStrictEqual(board.parentsOf(res.node.id, 'sheet').map((n) => n.id).sort(), [...order].sort());
  assert.ok(res.node.thumb && fs.existsSync(board.abs(res.node.thumb)));
  await assert.rejects(ab.sheet(board, [r.node.id]), /has no image file/);
});

test('without Python: references keep their files, the Steam board has no sheet, sheet() throws', async (t) => {
  const { project, ab, board } = setup(t);
  ab.python = 'no-such-python-artboard-test';
  const src = path.join(project, 'a.png');
  solidPng(src, 20, 10, '#808080');
  const ref = await ab.addReference(board, { paths: [src] });
  assert.ok(fs.existsSync(board.abs(ref.images[0].path)));
  assert.strictEqual(ref.thumb, null);
  assert.ok(ref.processError);
  const res = await ab.steamBoard(board, { games: [111] });
  assert.strictEqual(res.sheet, null);
  assert.strictEqual(res.node.status, 'failed');
  assert.strictEqual(res.node.images.length, 1);
  assert.ok(res.notes.some((n) => n.includes('contact sheet')));
  const before = board.nodes('sheet').length;
  await assert.rejects(ab.sheet(board, [ref.id]), /could not make the sheet/);
  assert.strictEqual(board.nodes('sheet').length, before);
});

test('retry and cancel pass through to the job runner', async (t) => {
  const { ab, board } = setup(t, { env: { FAKE_CODEX_MODE: 'fail' } });
  ab.brief(board, { goal: 'A logo for Harbor Lights' });
  const r = ab.generate(board, { prompt: 'Will fail', variants: 1 });
  await done(ab, board, r);
  assert.strictEqual(board.job(r.jobIds[0]).status, 'failed');
  const again = ab.retry(board, r.jobIds[0]);
  assert.strictEqual(again.jobId, r.jobIds[0]);
  const w = await ab.wait(board, { since: again.seq, waitMs: 30000, kinds: ['generate-done'] });
  assert.ok(!w.timedOut);
  assert.strictEqual(ab.cancel(board, r.jobIds[0]), false);
});
