'use strict';
// Job runner + Codex provider, against test/fake-codex.js (the real codex is never run).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const { Board } = require('../lib/board');
const { JobRunner, waitCommand, readEvents } = require('../lib/jobs');
const { checkDeps } = require('../lib/py');
const { solidPng } = require('../lib/png');
const codex = require('../lib/providers/codex');
const { getProvider, listProviders } = require('../lib/providers');

const FAKE = path.join(__dirname, 'fake-codex.js');
const WAIT = path.join(__dirname, '..', 'bin', 'wait.js');
const depsReady = checkDeps().then((d) => d.ok);

function setup(t, { mode = '', concurrency, env = {} } = {}) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'artboard-jobs-'));
  const home = path.join(project, 'codex-home');
  fs.mkdirSync(home);
  const board = Board.create(project, 'Jobs Test', { saveDelay: 10 });
  const settings = {
    concurrency,
    codex: { command: { bin: process.execPath, args: [FAKE] }, home, env: { FAKE_CODEX_MODE: mode, ...env } },
  };
  const runners = [];
  const makeRunner = (b = board) => {
    const r = new JobRunner({ board: b, settings });
    runners.push(r);
    return r;
  };
  t.after(async () => {
    for (const r of runners) for (const id of r.busy()) r.cancel(id);
    await new Promise((r) => setTimeout(r, 300));
    try {
      fs.rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* a killed process may still hold a file on Windows */
    }
  });
  return { project, home, board, settings, makeRunner };
}

function addGenerate(board, data = {}) {
  const brief = board.addNode('brief', { goal: 'A bold logo for the game Test Harbor', palette: 'navy, off-white', must: ['readable title'], mustNot: ['gradients'] });
  return board.addNode('generate', { prompt: 'Heavy slab title with a lighthouse', variants: 1, briefId: brief.id, ...data });
}

async function waitFor(runner, since, kinds = ['generate-done'], waitMs = 60000) {
  const res = await runner.wait({ since, waitMs, kinds });
  assert.ok(!res.timedOut, `timed out waiting for ${kinds.join('/')}; events: ${JSON.stringify(res.events)}`);
  return res;
}

function runNode(args) {
  return new Promise((resolve) => {
    execFile(process.execPath, args, { windowsHide: true, timeout: 30000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

// ------------------------------------------------------------------ provider unit tests

test('provider registry has codex only and rejects unknown ids', () => {
  assert.strictEqual(getProvider().id, 'codex');
  assert.strictEqual(getProvider('codex'), codex);
  assert.deepStrictEqual(listProviders().map((p) => p.id), ['codex']);
  assert.throws(() => getProvider('gemini'), /unknown image provider/);
});

test('codex parser reads the session id, tokens on the next line and errors', () => {
  const p = codex.createParser();
  for (const l of ['OpenAI Codex v0.172.0', 'session id: 0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b', 'tokens used', '12,345', 'ERROR: stream disconnected']) p.line(l);
  assert.strictEqual(p.st.sessionId, '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b');
  assert.strictEqual(p.st.tokens, 12345);
  assert.deepStrictEqual(p.st.errors, ['ERROR: stream disconnected']);
  const q = codex.createParser();
  q.line('tokens used: 9,001');
  q.line('{"type":"thread.started","thread_id":"abc-123-def-456"}');
  assert.strictEqual(q.st.tokens, 9001);
  assert.strictEqual(q.st.sessionId, 'abc-123-def-456');
});

test('codex args put the stdin prompt before every -i and keep the sandbox flags', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'artboard-codexhome-'));
  fs.writeFileSync(path.join(home, 'config.toml'), '[mcp_servers.vice]\ncommand = "x"\n[mcp_servers."odd name"]\n');
  const args = codex.execArgs(['C:/a.png', 'C:/b c.png'], { codex: { home, model: 'gpt-5' } });
  fs.rmSync(home, { recursive: true, force: true });
  assert.deepStrictEqual(args.slice(0, 4), ['exec', '--skip-git-repo-check', '-s', 'workspace-write']);
  assert.ok(args.includes('mcp_servers.vice.enabled=false'));
  assert.ok(args.includes('mcp_servers."odd name".enabled=false'));
  assert.deepStrictEqual(args.slice(args.indexOf('-m'), args.indexOf('-m') + 2), ['-m', 'gpt-5']);
  const dash = args.indexOf('-');
  assert.ok(dash > 0 && dash < args.indexOf('-i'));
  assert.deepStrictEqual(args.slice(dash + 1), ['-i', 'C:/a.png', '-i', 'C:/b c.png']);
});

test('codex command: override for tests, npm .cmd shim runs its .js with node', () => {
  const o = codex.resolveCommand({ codex: { command: { bin: 'X', args: ['y.js'] } } });
  assert.deepStrictEqual(o, { bin: 'X', args: ['y.js'], verbatim: false });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artboard-shim-'));
  const entry = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, '');
  const shim = path.join(dir, 'codex.cmd');
  fs.writeFileSync(shim, '@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
  assert.strictEqual(codex.shimTarget(shim), entry);
  if (process.platform === 'win32') {
    const r = codex.resolveCommand({ codex: { bin: shim } });
    assert.match(r.bin, /node(\.exe)?$/i);
    assert.deepStrictEqual(r.args, [entry]);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('codex available() runs --version through the command', async () => {
  const ok = await codex.available({ codex: { command: { bin: process.execPath, args: [FAKE] } } });
  assert.deepStrictEqual(ok, { ok: true, version: 'codex-cli 0.0.0-fake' });
  const missing = await codex.available({ codex: { command: { bin: path.join(os.tmpdir(), 'no-such-codex-binary.exe'), args: [] } } });
  assert.strictEqual(missing.ok, false);
  assert.match(missing.error, /not found/);
});

// ------------------------------------------------------------------ job runner

test('three variants run in parallel and become image nodes with keyed and thumb files', async (t) => {
  const { board, makeRunner } = setup(t);
  const gen = addGenerate(board, { variants: 3 });
  const runner = makeRunner();
  const res = runner.start(gen.id);
  assert.strictEqual(res.jobIds.length, 3);
  assert.strictEqual(res.round, 1);
  const { events } = await waitFor(runner, res.seq);

  const kinds = events.map((e) => e.kind);
  assert.deepStrictEqual(kinds.slice(0, 3), ['job-start', 'job-start', 'job-start'], 'all three started before any finished');
  assert.strictEqual(kinds.filter((k) => k === 'job-done').length, 3);
  assert.strictEqual(kinds[kinds.length - 1], 'generate-done');

  const images = board.childrenOf(gen.id, 'output');
  assert.strictEqual(images.length, 3);
  const python = await depsReady;
  for (const img of images) {
    assert.strictEqual(img.type, 'image');
    assert.strictEqual(img.status, 'new');
    assert.strictEqual(img.round, 1);
    assert.strictEqual(img.tokens, 12345);
    assert.strictEqual(img.width, 96);
    assert.strictEqual(img.height, 64);
    assert.match(img.promptSent, /Test Harbor/);
    assert.match(img.promptSent, /take \d of 3/);
    assert.ok(fs.existsSync(board.abs(img.raw)), 'raw.png exists');
    assert.strictEqual(img.raw, `images/${img.id}/raw.png`);
    const job = board.job(img.jobId);
    assert.strictEqual(job.status, 'done');
    assert.strictEqual(job.imageId, img.id);
    assert.ok(fs.existsSync(board.abs(job.promptFile)));
    assert.match(fs.readFileSync(board.abs(job.logFile), 'utf8'), /session id: /);
    if (python) {
      assert.ok(fs.existsSync(board.abs(img.keyed)), 'keyed.png exists');
      assert.ok(fs.existsSync(board.abs(img.thumb)), 'thumb.png exists');
      // the red 48x32 box plus the 24 px pad, clipped to the 96x64 image
      assert.strictEqual(img.keyedWidth, 96);
      assert.strictEqual(img.keyedHeight, 64);
      assert.strictEqual(img.processError, null);
    } else {
      assert.ok(img.processError, 'without Python the image is kept, with a processError');
    }
  }
  assert.strictEqual(board.get(gen.id).status, 'done');
  assert.strictEqual(board.state.rounds[0].nodeIds.length, 4); // generate + 3 images
  board.save();
  const saved = Board.open(board.dir);
  assert.strictEqual(saved.nodes('image').length, 3);
});

test('the global concurrency cap holds jobs back', async (t) => {
  const { board, makeRunner } = setup(t, { concurrency: 1 });
  const gen = addGenerate(board, { variants: 2 });
  const runner = makeRunner();
  let maxActive = 0;
  runner.on('event', () => (maxActive = Math.max(maxActive, runner.active.size)));
  const res = runner.start(gen.id);
  const { events } = await waitFor(runner, res.seq);
  const kinds = events.filter((e) => e.kind.startsWith('job-')).map((e) => e.kind);
  assert.deepStrictEqual(kinds, ['job-start', 'job-done', 'job-start', 'job-done']);
  assert.strictEqual(maxActive, 1);
});

test('codex gets the prompt on stdin before the -i flags, with refs in order', async (t) => {
  const { board, project, makeRunner } = setup(t);
  const approvedDir = board.nodeDir('img-99');
  solidPng(path.join(approvedDir, 'raw.png'), 32, 32, '#00ff00', [{ x: 8, y: 8, w: 16, h: 16, color: '#2040a0' }]);
  const approved = board.addNode('image', { raw: 'images/img-99/raw.png' });
  const extra = path.join(project, 'mood ref.png');
  solidPng(extra, 16, 16, '#888888');
  const gen = addGenerate(board, { mode: 'refine', prompt: 'thicker outline', refs: [approved.id, extra] });
  assert.ok(board.parentsOf(gen.id, 'ref').some((n) => n.id === approved.id));
  const runner = makeRunner();
  const res = runner.start(gen.id);
  await waitFor(runner, res.seq);
  const job = board.job(res.jobIds[0]);
  const rec = JSON.parse(fs.readFileSync(path.join(board.jobDir(job.id), 'fake-codex-argv.json'), 'utf8'));
  const a = rec.argv;
  assert.deepStrictEqual(a.slice(0, 4), ['exec', '--skip-git-repo-check', '-s', 'workspace-write']);
  const dash = a.indexOf('-');
  const firstI = a.indexOf('-i');
  assert.ok(dash > 0 && dash < firstI, `prompt (-) must come before -i: ${a.join(' ')}`);
  assert.deepStrictEqual(a.slice(firstI), ['-i', path.join(approvedDir, 'raw.png'), '-i', extra]);
  assert.strictEqual(rec.prompt, fs.readFileSync(board.abs(job.promptFile), 'utf8'));
  assert.match(rec.prompt, /thicker outline/);
  assert.match(rec.prompt, /Attached images/);
  assert.strictEqual(path.resolve(rec.cwd), board.jobDir(job.id));
});

test('an image codex did not save is recovered from generated_images/<session id>', async (t) => {
  const { board, home, makeRunner } = setup(t, { mode: 'nosave' });
  const gen = addGenerate(board);
  const runner = makeRunner();
  const res = runner.start(gen.id);
  await waitFor(runner, res.seq);
  const job = board.job(res.jobIds[0]);
  assert.strictEqual(job.status, 'done', job.error);
  assert.strictEqual(job.recovered, true);
  assert.ok(fs.existsSync(path.join(home, 'generated_images', job.sessionId, 'ig_0001.png')), 'the original stays in codex home');
  const img = board.get(job.imageId);
  assert.ok(fs.existsSync(board.abs(img.raw)));
  assert.match(fs.readFileSync(board.abs(job.logFile), 'utf8'), /recovered/);
});

test('a failed job is recorded and retry runs it again', async (t) => {
  const { board, settings, makeRunner } = setup(t, { mode: 'fail' });
  const gen = addGenerate(board);
  const runner = makeRunner();
  const res = runner.start(gen.id);
  const first = await waitFor(runner, res.seq);
  assert.ok(first.events.some((e) => e.kind === 'job-failed'));
  const jobId = res.jobIds[0];
  let job = board.job(jobId);
  assert.strictEqual(job.status, 'failed');
  assert.match(job.error, /fake codex was told to fail/);
  assert.ok(job.sessionId, 'the session id of the failed run is kept');
  assert.strictEqual(board.get(gen.id).status, 'failed');
  assert.match(first.events[first.events.length - 1].text, /0\/1 image\(s\).*1 failed/);
  assert.throws(() => runner.retry('job-404'), /no job/);

  settings.codex.env.FAKE_CODEX_MODE = '';
  const again = runner.retry(jobId);
  assert.ok(again.seq >= first.seq);
  await waitFor(runner, again.seq);
  job = board.job(jobId);
  assert.strictEqual(job.status, 'done');
  assert.strictEqual(job.attempt, 2);
  assert.strictEqual(board.get(gen.id).status, 'done');
  assert.strictEqual(board.childrenOf(gen.id, 'output').length, 1);
  assert.throws(() => runner.retry(jobId), /only failed, interrupted or cancelled/);
});

test('a failed key step keeps the raw image with a processError', async (t) => {
  const { board, settings } = setup(t);
  const gen = addGenerate(board);
  const fail = () => Promise.reject(new Error('Python 3 was not found (set the python path in settings)'));
  const runner = new JobRunner({ board, settings, imageSteps: { key: fail, thumb: fail } });
  const res = runner.start(gen.id);
  const { events } = await waitFor(runner, res.seq);
  const img = board.get(board.job(res.jobIds[0]).imageId);
  assert.ok(fs.existsSync(board.abs(img.raw)));
  assert.strictEqual(img.keyed, null);
  assert.strictEqual(img.thumb, null);
  assert.match(img.processError, /Python 3 was not found/);
  assert.match(events.find((e) => e.kind === 'job-done').text, /not keyed/);
});

test('bad input throws before anything is queued', (t) => {
  const { board, makeRunner } = setup(t);
  const runner = makeRunner();
  const refine = board.addNode('generate', { mode: 'refine', prompt: 'x' });
  assert.throws(() => runner.start(refine.id), /needs an attached reference/);
  const missing = board.addNode('generate', { prompt: 'x', refs: ['C:/nope/missing.png'] });
  assert.throws(() => runner.start(missing.id), /reference image not found/);
  const brief = board.addNode('brief', { goal: 'g' });
  assert.throws(() => runner.start(brief.id), /not a generate node/);
  assert.deepStrictEqual(board.state.jobs, {});
});

test('events go to events.jsonl with increasing seq; wait() times out and resolves on news', async (t) => {
  const { board, makeRunner } = setup(t);
  const runner = makeRunner();
  const empty = await runner.wait({ since: 0 });
  assert.deepStrictEqual(empty, { seq: 0, events: [], timedOut: false });
  const timed = await runner.wait({ since: 0, waitMs: 50 });
  assert.strictEqual(timed.timedOut, true);

  const gen = addGenerate(board, { variants: 2 });
  const pending = runner.wait({ since: 0, waitMs: 60000, kinds: ['generate-done'] });
  runner.start(gen.id);
  const res = await pending;
  assert.strictEqual(res.timedOut, false);
  const onDisk = readEvents(path.join(board.dir, 'events.jsonl'));
  assert.deepStrictEqual(onDisk.map((e) => e.seq), onDisk.map((_, i) => i + 1));
  assert.deepStrictEqual(onDisk.map((e) => e.kind).sort(), ['generate-done', 'job-done', 'job-done', 'job-start', 'job-start']);
  for (const e of onDisk) assert.strictEqual(e.node, gen.id);
  for (const e of onDisk.filter((x) => x.kind === 'job-done')) assert.strictEqual(board.get(e.image).type, 'image');
  const done = onDisk.find((e) => e.kind === 'generate-done');
  assert.strictEqual(done.images.length, 2);

  const later = new JobRunner({ board, settings: {} });
  assert.strictEqual(later.seq, onDisk.length, 'a new runner continues the seq');
  const quick = await later.wait({ since: onDisk.length - 1 });
  assert.strictEqual(quick.events.length, 1);
});

test('a running job becomes interrupted after reopening the board; cancel kills it', async (t) => {
  const { board, makeRunner } = setup(t, { mode: 'slow', env: { FAKE_CODEX_SLOW_MS: '30000' } });
  const gen = addGenerate(board);
  const runner = makeRunner();
  const res = runner.start(gen.id);
  const jobId = res.jobIds[0];
  assert.strictEqual(board.job(jobId).status, 'running');
  board.save();

  const reopened = Board.open(board.dir);
  assert.strictEqual(reopened.job(jobId).status, 'interrupted');
  assert.match(reopened.job(jobId).error, /Retry it/);
  assert.strictEqual(reopened.get(gen.id).status, 'interrupted');

  // give the fake time to start, then cancel: it must not run its full 30 s
  await new Promise((r) => setTimeout(r, 500));
  const t0 = Date.now();
  assert.strictEqual(runner.cancel(jobId), true);
  const out = await waitFor(runner, res.seq, ['job-cancelled'], 20000);
  assert.ok(Date.now() - t0 < 15000);
  assert.ok(out.events.some((e) => e.kind === 'job-cancelled'));
  assert.strictEqual(board.job(jobId).status, 'cancelled');
  assert.strictEqual(board.childrenOf(gen.id, 'output').length, 0);
});

test('stop() marks running jobs interrupted, and a reopened board retries them', async (t) => {
  const { board, settings, makeRunner } = setup(t, { mode: 'slow', env: { FAKE_CODEX_SLOW_MS: '30000' } });
  const gen = addGenerate(board, { variants: 2 });
  settings.concurrency = 1;
  const runner = makeRunner();
  const res = runner.start(gen.id);
  await new Promise((r) => setTimeout(r, 300));
  await runner.stop({ timeoutMs: 15000 });
  for (const id of res.jobIds) assert.strictEqual(board.job(id).status, 'interrupted');
  assert.throws(() => runner.start(gen.id), /stopping/);

  settings.codex.env.FAKE_CODEX_MODE = '';
  settings.concurrency = 4;
  const reopened = Board.open(board.dir);
  const runner2 = makeRunner(reopened);
  const r1 = runner2.retry(res.jobIds[0]);
  runner2.retry(res.jobIds[1]);
  await waitFor(runner2, r1.seq);
  // both retried jobs belong to batch 1: wait until neither is active
  for (let i = 0; i < 100 && runner2.busy().length; i++) await new Promise((r) => setTimeout(r, 100));
  for (const id of res.jobIds) assert.strictEqual(reopened.job(id).status, 'done');
  assert.strictEqual(reopened.childrenOf(gen.id, 'output').length, 2);
});

test('bin/wait.js exits 0 after a generate-done event and 2 on timeout', async (t) => {
  const { board, makeRunner } = setup(t);
  const gen = addGenerate(board);
  const runner = makeRunner();
  const res = runner.start(gen.id);
  const waiting = runNode([WAIT, board.dir, String(res.seq), '30']);
  await waitFor(runner, res.seq);
  const ok = await waiting;
  assert.strictEqual(ok.code, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /generate-done gen-\d+: /);
  const lines = ok.stdout.trim().split(/\r?\n/);
  assert.strictEqual(lines[lines.length - 1], 'Call artboard_wait to get the results.');

  const late = await runNode([WAIT, board.dir, String(runner.seq), '1']);
  assert.strictEqual(late.code, 2);
  assert.match(late.stdout, /Run this command again to keep waiting\./);

  const cmd = waitCommand(board.dir, 7, 600);
  assert.ok(cmd.startsWith('node "') && cmd.endsWith(`"${board.dir}" 7 600`), cmd);
});
