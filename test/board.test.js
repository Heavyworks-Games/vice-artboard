'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Board, listBoards, slugify } = require('../lib/board');
const { writeJsonAtomic, readJson } = require('../lib/store');

function tmpProject(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artboard-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function newBoard(t, name = 'Logo') {
  const board = Board.create(tmpProject(t), name, { saveDelay: 5 });
  t.after(() => clearTimeout(board.saveTimer));
  return board;
}

test('store: atomic write, read with fallback, no temp files left', (t) => {
  const dir = tmpProject(t);
  const file = path.join(dir, 'a', 'b.json');
  writeJsonAtomic(file, { x: 1 });
  writeJsonAtomic(file, { x: 2, s: 'é' });
  assert.deepStrictEqual(readJson(file), { x: 2, s: 'é' });
  assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), ['b.json']);
  assert.strictEqual(readJson(path.join(dir, 'missing.json'), 'fb'), 'fb');
  fs.writeFileSync(path.join(dir, 'bad.json'), '{nope');
  assert.deepStrictEqual(readJson(path.join(dir, 'bad.json'), {}), {});
});

test('create makes the folder layout; a second create fails; slug names', (t) => {
  const project = tmpProject(t);
  const board = Board.create(project, 'Crosshaven Logo!');
  assert.strictEqual(board.dir, path.join(project, '.artboard', 'crosshaven-logo'));
  assert.ok(fs.existsSync(path.join(board.dir, 'board.json')));
  assert.ok(fs.statSync(path.join(board.dir, 'images')).isDirectory());
  assert.ok(fs.statSync(path.join(board.dir, 'jobs')).isDirectory());
  assert.strictEqual(board.name, 'Crosshaven Logo!');
  assert.strictEqual(board.state.settings.keyColor, 'green');
  assert.throws(() => Board.create(project, 'Crosshaven Logo!'), /already exists/);
  assert.strictEqual(slugify('  ../..  '), 'board');
  const custom = Board.create(project, 'x', { root: 'art' });
  assert.strictEqual(custom.dir, path.join(project, 'art', 'x'));
});

test('ids are short, readable and per type', (t) => {
  const b = newBoard(t);
  assert.strictEqual(b.addNode('brief', { goal: 'g' }).id, 'brief-1');
  assert.strictEqual(b.addNode('generate', { prompt: 'p' }).id, 'gen-1');
  assert.strictEqual(b.addNode('image').id, 'img-1');
  assert.strictEqual(b.addNode('image').id, 'img-2');
  assert.strictEqual(b.addNode('reference').id, 'ref-1');
  assert.strictEqual(b.addJob({ kind: 'generate' }).id, 'job-1');
  assert.throws(() => b.addNode('banana'), /unknown node type/);
});

test('nodes get defaults and validation', (t) => {
  const b = newBoard(t);
  const g = b.addNode('generate', { prompt: 'logo', variants: 9 });
  assert.strictEqual(g.variants, 4);
  assert.strictEqual(g.keyColor, 'green');
  assert.strictEqual(g.mode, 'new');
  assert.deepStrictEqual(g.jobIds, []);
  assert.strictEqual(b.addNode('generate', { variants: 0 }).variants, 1);
  assert.throws(() => b.addNode('generate', { keyColor: 'blue' }), /keyColor/);
  assert.throws(() => b.addNode('generate', { mode: 'dance' }), /mode/);
  const img = b.addNode('image');
  assert.strictEqual(img.status, 'new');
  assert.strictEqual(img.title, img.id);
  const brief = b.addNode('brief', { must: 'one thing', mustNot: [' a ', ''] });
  assert.deepStrictEqual(brief.must, ['one thing']);
  assert.deepStrictEqual(brief.mustNot, ['a']);
  const u = b.updateNode(img.id, { id: 'hack', type: 'brief', title: 'Hero', width: 10 });
  assert.strictEqual(u.id, img.id);
  assert.strictEqual(u.type, 'image');
  assert.strictEqual(u.title, 'Hero');
  assert.strictEqual(b.get(img.id).width, 10);
  assert.throws(() => b.updateNode('img-99', {}), /no node/);
});

test('add, link and lineage walk up to the brief', (t) => {
  const b = newBoard(t);
  const top = b.addNode('brief', { goal: 'older brief' });
  const brief = b.addNode('brief', { goal: 'logo' }, { parents: [top.id] });
  const ref = b.addNode('reference', { images: [{ path: 'C:/x.png', label: 'x', source: 'file' }] });
  const gen = b.addNode('generate', { prompt: 'p', briefId: brief.id, refs: [ref.id, 'C:/other.png'] });
  assert.deepStrictEqual(
    b.parentsOf(gen.id).map((n) => n.id).sort(),
    [brief.id, ref.id].sort(),
  );
  assert.strictEqual(b.parentsOf(gen.id, 'brief')[0].id, brief.id);
  assert.strictEqual(b.parentsOf(gen.id, 'ref')[0].id, ref.id);
  const img = b.addNode('image', {}, { parents: [gen.id] });
  assert.strictEqual(b.state.edges.find((e) => e.to === img.id).kind, 'output');
  const gen2 = b.addNode('generate', { prompt: 'refine', mode: 'refine' }, { parents: [{ id: img.id, kind: 'ref' }] });
  const img2 = b.addNode('image', {}, { parents: [gen2.id] });
  assert.deepStrictEqual(b.childrenOf(gen.id).map((n) => n.id), [img.id]);

  const lin = b.lineage(img2.id).map((n) => n.id);
  assert.deepStrictEqual(lin.slice(0, 3), [gen2.id, img.id, gen.id]);
  assert.ok(lin.includes(brief.id));
  assert.ok(lin.includes(ref.id));
  assert.ok(!lin.includes(top.id), 'lineage stops at the brief');
  assert.strictEqual(b.briefOf(img2.id).id, brief.id);
  assert.strictEqual(b.briefOf(gen.id).id, brief.id);

  // linking is idempotent, self loops are refused
  const n = b.state.edges.length;
  b.link(gen.id, img.id);
  assert.strictEqual(b.state.edges.length, n);
  assert.throws(() => b.link(img.id, img.id), /itself/);
  assert.throws(() => b.addNode('image', {}, { parents: ['gen-404'] }), /no node/);
});

test('removeNode drops its edges and round entries', (t) => {
  const b = newBoard(t);
  const gen = b.addNode('generate', { prompt: 'p', round: 1 });
  const a = b.addNode('image', { round: 1 }, { parents: [gen.id] });
  const c = b.addNode('image', { round: 1 }, { parents: [gen.id] });
  const sheet = b.addNode('sheet', { imageIds: [a.id, c.id] }, { parents: [a.id, c.id] });
  assert.strictEqual(b.state.edges.length, 4);
  assert.strictEqual(b.removeNode(a.id), true);
  assert.strictEqual(b.get(a.id), null);
  assert.ok(b.state.edges.every((e) => e.from !== a.id && e.to !== a.id));
  assert.strictEqual(b.state.edges.length, 2);
  assert.deepStrictEqual(b.state.rounds[0].nodeIds, [gen.id, c.id]);
  assert.deepStrictEqual(b.childrenOf(c.id).map((n) => n.id), [sheet.id]);
  assert.strictEqual(b.removeNode(a.id), false);
  // ids are never reused
  assert.strictEqual(b.addNode('image').id, 'img-3');
});

test('round numbering', (t) => {
  const b = newBoard(t);
  assert.strictEqual(b.currentRound(), 0);
  assert.strictEqual(b.nextRound(), 1);
  assert.strictEqual(b.nextRound(), 2);
  assert.strictEqual(b.currentRound(), 2);
  const g = b.addNode('generate', { prompt: 'p', round: 2 });
  assert.deepStrictEqual(b.state.rounds[1].nodeIds, [g.id]);
  b.addNode('image', { round: 4 });
  assert.deepStrictEqual(b.state.rounds.map((r) => r.n), [1, 2, 3, 4]);
  assert.strictEqual(b.nextRound(), 5);
});

test('mark gives keep / avoid taste lines; notes and stars are stored', (t) => {
  const b = newBoard(t);
  const a = b.addNode('image');
  const c = b.addNode('image');
  b.mark(a.id, { status: 'liked', reason: 'bold silhouette' });
  b.mark(c.id, { status: 'rejected', reason: 'too toony / candy colours' });
  assert.deepStrictEqual(b.tasteLines(), { keep: ['bold silhouette'], avoid: ['too toony / candy colours'] });
  assert.strictEqual(b.get(a.id).status, 'liked');
  assert.strictEqual(b.get(c.id).reason, 'too toony / candy colours');
  const entry = b.state.taste[0];
  assert.match(entry.id, /^taste-\d+$/);
  assert.strictEqual(entry.from, a.id);
  assert.strictEqual(entry.kind, 'keep');

  // a note is only stored, a star toggles, neither adds taste
  b.mark(a.id, { note: 'try it in white', starred: true });
  assert.strictEqual(b.state.taste.length, 2);
  assert.deepStrictEqual(b.get(a.id).notes.map((n) => n.text), ['try it in white']);
  assert.strictEqual(b.get(a.id).starred, true);
  assert.strictEqual(b.get(a.id).status, 'liked');

  // no reason, no taste line; duplicates are not added twice
  b.mark(b.addNode('image').id, { status: 'rejected' });
  b.mark(b.addNode('image').id, { status: 'rejected', reason: 'Too toony / candy colours' });
  assert.strictEqual(b.tasteLines().avoid.length, 1);

  // changing your mind drops the opposite line from that image; 'new' clears it
  b.mark(a.id, { status: 'rejected', reason: 'red too loud' });
  assert.deepStrictEqual(b.tasteLines(), { keep: [], avoid: ['too toony / candy colours', 'red too loud'] });
  b.mark(a.id, { status: 'new' });
  assert.deepStrictEqual(b.tasteLines().avoid, ['too toony / candy colours']);

  assert.throws(() => b.mark(a.id, { status: 'meh' }), /bad mark status/);
  const gen = b.addNode('generate', { prompt: 'p' });
  assert.throws(() => b.mark(gen.id, { status: 'liked' }), /only images/);
});

test('taste list can be added to, edited, disabled and removed', (t) => {
  const b = newBoard(t);
  const e = b.addTaste('avoid', '  photoreal city overpowers the logo ');
  assert.strictEqual(e.text, 'photoreal city overpowers the logo');
  assert.strictEqual(e.from, 'user');
  b.addTaste('keep', 'flat shapes');
  b.updateTaste(e.id, { text: 'no photoreal city behind the logo' });
  assert.deepStrictEqual(b.tasteLines().avoid, ['no photoreal city behind the logo']);
  b.updateTaste(e.id, { enabled: false });
  assert.deepStrictEqual(b.tasteLines(), { keep: ['flat shapes'], avoid: [] });
  b.updateTaste(e.id, { enabled: true, kind: 'keep' });
  assert.deepStrictEqual(b.tasteLines().keep, ['no photoreal city behind the logo', 'flat shapes'], 'list order is kept');
  assert.strictEqual(b.removeTaste(e.id), true);
  assert.strictEqual(b.removeTaste(e.id), false);
  assert.deepStrictEqual(b.tasteLines(), { keep: ['flat shapes'], avoid: [] });
  assert.throws(() => b.addTaste('maybe', 'x'), /bad taste kind/);
  assert.throws(() => b.addTaste('keep', '   '), /empty/);
  assert.throws(() => b.updateTaste('taste-404', {}), /no taste entry/);

  // an edited line is the user's now: flipping the mark no longer removes it
  const img = b.addNode('image');
  b.mark(img.id, { status: 'liked', reason: 'clean edges' });
  const auto = b.state.taste.find((x) => x.from === img.id);
  b.updateTaste(auto.id, { text: 'crisp clean edges' });
  b.mark(img.id, { status: 'rejected' });
  assert.ok(b.tasteLines().keep.includes('crisp clean edges'));
});

test('jobs: add, update timestamps, tie to their node', (t) => {
  const b = newBoard(t);
  const gen = b.addNode('generate', { prompt: 'p' });
  const job = b.addJob({ kind: 'generate', nodeId: gen.id, variant: 1 });
  assert.strictEqual(job.status, 'queued');
  assert.deepStrictEqual(b.get(gen.id).jobIds, [job.id]);
  b.updateJob(job.id, { status: 'running' });
  assert.ok(b.job(job.id).startedAt);
  b.updateJob(job.id, { status: 'done', tokens: 12000 });
  assert.ok(b.job(job.id).endedAt);
  assert.strictEqual(b.job(job.id).tokens, 12000);
  assert.throws(() => b.updateJob(job.id, { status: 'weird' }), /bad job status/);
  assert.throws(() => b.updateJob('job-404', {}), /no job/);
});

test('save + reopen round-trip keeps everything', async (t) => {
  const b = newBoard(t, 'round trip');
  const brief = b.addNode('brief', { goal: 'logo', palette: 'teal, bone', must: ['readable'], mustNot: ['brass'] });
  const gen = b.addNode('generate', { prompt: 'p', briefId: brief.id, round: b.nextRound(), x: 10, y: 20 });
  const img = b.addNode('image', { raw: 'images/img-1/raw.png', round: 1, promptSent: 'full prompt' }, { parents: [gen.id] });
  b.mark(img.id, { status: 'liked', reason: 'good weight', note: 'n1' });
  b.addJob({ kind: 'generate', nodeId: gen.id, status: 'done' });

  // the debounced save lands on its own
  await new Promise((r) => setTimeout(r, 40));
  assert.strictEqual(b.saveTimer, null);
  const again = Board.open(b.dir);
  assert.deepStrictEqual(again.state, b.state);
  assert.strictEqual(again.get(img.id).notes[0].text, 'n1');
  assert.deepStrictEqual(again.lineage(img.id).map((n) => n.id), [gen.id, brief.id]);
  assert.strictEqual(again.nextId('img'), 'img-2', 'counters survive');

  // flush writes a pending save right away
  b.addTaste('avoid', 'cartoon clouds');
  assert.ok(b.saveTimer);
  b.flush();
  assert.strictEqual(b.saveTimer, null);
  assert.deepStrictEqual(Board.open(b.dir).tasteLines().avoid, ['cartoon clouds']);
  assert.ok(!fs.readdirSync(b.dir).some((f) => f.includes('.tmp-')));
  assert.throws(() => Board.open(path.join(b.dir, 'nope')), /no board/);
});

test('a running job becomes interrupted on reopen', (t) => {
  const b = newBoard(t);
  const gen = b.addNode('generate', { prompt: 'p' });
  const running = b.addJob({ kind: 'generate', nodeId: gen.id });
  const queued = b.addJob({ kind: 'generate', nodeId: gen.id });
  const done = b.addJob({ kind: 'generate', nodeId: gen.id });
  b.updateJob(running.id, { status: 'running' });
  b.updateJob(done.id, { status: 'running' });
  b.updateJob(done.id, { status: 'done' });
  b.updateNode(gen.id, { status: 'running' });
  b.save(); // simulate a crash right after this point: no flush, no clean stop

  const again = Board.open(b.dir);
  assert.strictEqual(again.job(running.id).status, 'interrupted');
  assert.strictEqual(again.job(queued.id).status, 'interrupted');
  assert.match(again.job(running.id).error, /Retry/);
  assert.strictEqual(again.job(done.id).status, 'done');
  assert.strictEqual(again.get(gen.id).status, 'interrupted');
  // the recovery was persisted
  assert.strictEqual(readJson(path.join(b.dir, 'board.json')).jobs[running.id].status, 'interrupted');
  // and a retried job can run again
  again.updateJob(running.id, { status: 'running' });
  assert.strictEqual(again.job(running.id).status, 'running');
  clearTimeout(again.saveTimer);
});

test('relative paths resolve against the board folder', (t) => {
  const b = newBoard(t);
  const raw = path.join(b.nodeDir('img-1'), 'raw.png');
  fs.writeFileSync(raw, 'png');
  const rel = b.rel(raw);
  assert.strictEqual(rel, 'images/img-1/raw.png');
  assert.strictEqual(b.abs(rel), raw);
  assert.strictEqual(fs.readFileSync(b.abs(rel), 'utf8'), 'png');
  const outside = path.resolve(b.dir, '..', '..', 'shot.png');
  assert.strictEqual(b.rel(outside), outside, 'paths outside the board stay absolute');
  assert.strictEqual(b.abs(outside), outside);
  assert.strictEqual(b.abs(null), null);
  assert.ok(fs.statSync(b.jobDir('job-1')).isDirectory());

  // a moved board still resolves its files
  const moved = path.join(path.dirname(b.dir), 'moved');
  b.flush();
  clearTimeout(b.saveTimer);
  fs.renameSync(b.dir, moved);
  const again = Board.open(moved);
  assert.strictEqual(again.abs(rel), path.join(moved, 'images', 'img-1', 'raw.png'));
  assert.ok(fs.existsSync(again.abs(rel)));
  assert.strictEqual(again.state.dir, moved);
});

test('toView is compact; listBoards finds boards', (t) => {
  const project = tmpProject(t);
  const b = Board.create(project, 'One', { saveDelay: 5 });
  t.after(() => clearTimeout(b.saveTimer));
  const gen = b.addNode('generate', { prompt: 'x'.repeat(1000) });
  b.addNode('image', { promptSent: 'secret long prompt' }, { parents: [gen.id] });
  const job = b.addJob({ kind: 'generate', nodeId: gen.id, prompt: 'big' });
  b.updateJob(job.id, { status: 'running' });
  const v = b.toView();
  assert.strictEqual(v.name, 'One');
  assert.strictEqual(v.nodes.length, 2);
  const img = v.nodes.find((n) => n.type === 'image');
  assert.strictEqual(img.promptSent, undefined);
  assert.strictEqual(img.hasPrompt, true);
  assert.ok(v.nodes.find((n) => n.type === 'generate').prompt.length < 500);
  assert.strictEqual(v.jobs[0].prompt, undefined);
  assert.strictEqual(v.running, 1);
  assert.strictEqual(v.edges.length, 1);
  JSON.stringify(v);

  b.flush();
  Board.create(project, 'Two');
  fs.mkdirSync(path.join(project, '.artboard', 'junk'));
  const list = listBoards(project);
  assert.deepStrictEqual(list.map((x) => x.slug).sort(), ['one', 'two']);
  assert.strictEqual(list.find((x) => x.slug === 'one').nodes, 2);
  assert.deepStrictEqual(listBoards(path.join(project, 'none')), []);
});

test('change events fire on mutations', (t) => {
  const b = newBoard(t);
  let n = 0;
  b.on('change', () => n++);
  b.addNode('image');
  b.nextRound();
  assert.strictEqual(n, 2);
});
