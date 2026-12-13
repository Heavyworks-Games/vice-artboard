'use strict';

// Runs image generation jobs for a board: one job per variant of a Generate node, in parallel
// up to a global cap, through an image provider (lib/providers). A finished job is keyed and
// thumbnailed (py/artboard_img.py) and becomes an Image node linked from its Generate node.
//
//   jobs/<jobId>/prompt.txt   the exact prompt sent (a retry sends it again)
//   jobs/<jobId>/log.txt      the provider's output, plus [artboard] lines
//   events.jsonl              {seq, kind, job, node, text, at}, one per line, append-only;
//                             node is the generate node; job-done adds image, generate-done
//                             adds images[], failed[] and batch
//
// Event kinds: job-start, job-done, job-failed, job-cancelled, generate-done (every job of one
// start() batch has ended), layers-done (written by lib/layers-pipeline.js through event()),
// flatten-done (lib/flatten.js).
// bin/wait.js watches events.jsonl so Claude can wait in the background without spending
// turns; wait() does the same in-process for artboard_wait.
//
// Jobs of other nodes (startJobs, e.g. one per element of a Layers node) have a `purpose`: their
// picture stays on the job (no Image node, no round entry) and the batch end is the in-process
// 'batch-done' event instead of generate-done.
//
// Crash safety: the board state says which jobs were queued or running; Board.open turns them
// into 'interrupted' after a restart, and retry() runs them again from their prompt.txt.

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const { buildPrompt } = require('./prompt');
const { getProvider, DEFAULT_PROVIDER } = require('./providers');
const { runImg } = require('./py');
const { pngSize } = require('./png');
const { renameWithRetry } = require('./store');

const EVENTS_FILE = 'events.jsonl';
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 8;
const THUMB_SIZE = 256;
const KEEP_EVENTS = 1000;
const RETRYABLE = new Set(['failed', 'interrupted', 'cancelled']);
const ACTIVE = new Set(['queued', 'running']);
/** Event kinds that end a wait by default (what the lead needs to act on). */
const WAKE_KINDS = ['generate-done', 'job-failed', 'layers-done', 'flatten-done'];
const WAIT_SCRIPT = path.join(__dirname, '..', 'bin', 'wait.js');

function clampVariants(v, fallback = 4) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(4, Math.max(1, n));
}

function writeTextAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text);
  renameWithRetry(tmp, file);
}

function readEvents(file) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e && Number.isFinite(e.seq)) out.push(e);
    } catch {
      /* a torn last line after a crash */
    }
  }
  return out;
}

function fmtTokens(n) {
  return Number.isFinite(n) ? `${n.toLocaleString('en-US')} tokens` : 'tokens unknown';
}

function fmtMs(ms) {
  return Number.isFinite(ms) ? `${Math.round(ms / 1000)} s` : '';
}

function defaultImageSteps(getSettings) {
  return {
    key: (req) => runImg('key', req, { settings: getSettings(), timeoutMs: 180000 }),
    thumb: (req) => runImg('thumb', req, { settings: getSettings(), timeoutMs: 60000 }),
  };
}

/**
 * The shell command Claude runs in the background to wait for news of a board (see bin/wait.js).
 * Paths are double-quoted; board folders never contain double quotes on Windows.
 */
function waitCommand(boardDir, seq, timeoutSec = 3600) {
  return `node "${WAIT_SCRIPT}" "${boardDir}" ${Number(seq) || 0} ${Math.max(1, Math.round(timeoutSec))}`;
}

class JobRunner extends EventEmitter {
  /**
   * @param {object} o
   * @param {import('./board').Board} o.board
   * @param {object|Function} [o.settings]  settings object, or a function returning the current one:
   *   {provider, concurrency, python, codex: {...}} (see lib/providers/codex.js)
   * @param {(msg: string) => void} [o.log]
   * @param {(event: object) => void} [o.onEvent]  called for every event (after it is written)
   * @param {{key: Function, thumb: Function}} [o.imageSteps]  replaces the Python key/thumb steps (tests)
   * @param {(id: string) => object} [o.providers]  replaces getProvider (tests)
   */
  constructor({ board, settings = {}, log = () => {}, onEvent = () => {}, imageSteps, providers } = {}) {
    super();
    if (!board) throw new Error('JobRunner needs a board');
    this.board = board;
    this.getSettings = typeof settings === 'function' ? () => settings() || {} : () => settings || {};
    this.log = log;
    this.onEvent = onEvent;
    this.steps = imageSteps || defaultImageSteps(this.getSettings);
    this.providerFor = providers || getProvider;
    this.queue = [];
    /** jobId -> {controller, promise} */
    this.active = new Map();
    this.waiters = new Set();
    this.stopping = false;
    this.eventsFile = path.join(board.dir, EVENTS_FILE);
    this.events = readEvents(this.eventsFile).slice(-KEEP_EVENTS);
    this.seq = this.events.length ? this.events[this.events.length - 1].seq : 0;
  }

  get concurrency() {
    const n = Math.round(Number(this.getSettings().concurrency));
    return Number.isFinite(n) && n > 0 ? Math.min(MAX_CONCURRENCY, n) : DEFAULT_CONCURRENCY;
  }

  // ------------------------------------------------------------------ starting jobs

  /**
   * Queues one job per variant of a Generate node and starts as many as the cap allows.
   * Builds every prompt first, so an input error (no prompt, missing reference...) throws
   * before anything is queued.
   * @param {string} generateId
   * @param {{variants?: number}} [opts]  overrides the node's variant count (1-4)
   * @returns {{nodeId, jobIds: string[], round: number, batch: number, seq: number, provider: string}}
   *   seq: the last event before these jobs; wait({since: seq}) sees all of their events.
   */
  start(generateId, opts = {}) {
    if (this.stopping) throw new Error('the job runner is stopping');
    const board = this.board;
    const node = board.need(generateId);
    if (node.type !== 'generate') throw new Error(`${generateId} is a ${node.type}, not a generate node`);
    const settings = this.getSettings();
    const providerId = node.provider || board.state.settings.provider || settings.provider || DEFAULT_PROVIDER;
    this.providerFor(providerId); // throws for an unknown provider
    const count = clampVariants(opts.variants != null ? opts.variants : node.variants);
    const refs = this.resolveRefs(node);
    const brief = board.briefOf(generateId);
    const keyColor = node.keyColor || board.state.settings.keyColor || 'green';
    const prompts = [];
    for (let i = 0; i < count; i++) {
      prompts.push(
        buildPrompt({
          mode: node.mode,
          userPrompt: node.prompt,
          brief,
          taste: board.state.taste,
          keyColor,
          refs,
          element: node.element,
          kind: node.kind,
          texts: node.texts,
          aspect: node.aspect,
          fileName: 'out.png',
          variant: { index: i + 1, count },
        })
      );
    }

    let round = node.round;
    if (!Number.isInteger(round)) round = board.nextRound();
    const specs = prompts.map((prompt) => ({ prompt, keyColor, refs: refs.map((r) => r.path) }));
    return this.queueJobs(generateId, specs, { kind: 'generate', round, provider: providerId });
  }

  /**
   * Queues one job per spec for a node that is not a Generate node (e.g. a Layers node, one job
   * per element). Such jobs carry `purpose` (e.g. 'layer'): when one succeeds, its picture is
   * keyed and thumbnailed into the node's own folder and stored ON THE JOB (raw, keyed, thumb,
   * width, height) instead of becoming an Image node in a round. When every job of the batch
   * has ended, the runner emits the in-process event 'batch-done' {nodeId, batch, jobs} (no
   * generate-done); the owner of the node (lib/layers-pipeline.js) acts on it.
   * @param {string} nodeId
   * @param {Array<{prompt: string, refs?: string[], keyColor?: string, purpose: string}>} specs
   *   refs are absolute paths in -i order; other fields (element, group...) are kept on the job
   * @returns {{nodeId, jobIds: string[], batch: number, seq: number, provider: string}}
   */
  startJobs(nodeId, specs, { kind = 'layer', provider } = {}) {
    if (this.stopping) throw new Error('the job runner is stopping');
    const node = this.board.need(nodeId);
    if (node.type === 'generate') throw new Error('use start() for a generate node');
    if (!Array.isArray(specs) || !specs.length) throw new Error('startJobs needs at least one job');
    for (const s of specs) {
      if (!s || !String(s.prompt || '').trim()) throw new Error('every job needs a prompt');
      if (!s.purpose) throw new Error('every job needs a purpose');
      for (const r of s.refs || []) if (!fs.existsSync(r)) throw new Error(`reference image not found: ${r}`);
    }
    const providerId = provider || node.provider || this.board.state.settings.provider || this.getSettings().provider || DEFAULT_PROVIDER;
    this.providerFor(providerId);
    return this.queueJobs(nodeId, specs, { kind, round: Number.isInteger(node.round) ? node.round : null, provider: providerId });
  }

  /** Adds the jobs of one batch (prompt files written first) and starts them. */
  queueJobs(nodeId, specs, { kind, round, provider }) {
    const board = this.board;
    const node = board.need(nodeId);
    const batch = (Number(node.batch) || 0) + 1;
    const patch = { batch, status: 'queued', error: null };
    if (Number.isInteger(round)) patch.round = round;
    board.updateNode(nodeId, patch);

    const seq = this.seq;
    const jobIds = [];
    specs.forEach((spec, i) => {
      const { prompt, refs = [], keyColor, ...extra } = spec;
      const job = board.addJob({
        ...extra,
        kind,
        nodeId,
        provider,
        variant: i + 1,
        of: specs.length,
        batch,
        round: Number.isInteger(round) ? round : null,
        keyColor: keyColor || 'green',
        refs: refs.map((r) => board.rel(r)),
        attempt: 0,
      });
      const dir = board.jobDir(job.id);
      writeTextAtomic(path.join(dir, 'prompt.txt'), prompt);
      board.updateJob(job.id, { promptFile: board.rel(path.join(dir, 'prompt.txt')), logFile: board.rel(path.join(dir, 'log.txt')) });
      jobIds.push(job.id);
      this.queue.push(job.id);
    });
    this.log(`artboard: ${nodeId} queued ${jobIds.length} job(s): ${jobIds.join(', ')}`);
    this.pump();
    return { nodeId, jobIds, round, batch, seq, provider };
  }

  /**
   * Attached images of a Generate node, in -i order: [{path (absolute), label}].
   * A ref is an image node id (its raw, opaque image), a reference node id (its contact sheet
   * when it has one, e.g. a Steam board, else all its images),
   * a sheet node id (its sheet), a path (relative paths are inside the project) or {path, label}.
   */
  resolveRefs(node) {
    const board = this.board;
    const base = board.state.project || board.dir;
    const out = [];
    const addPath = (p, label, from) => {
      if (!p) throw new Error(`${from} has no image file yet`);
      const abs = path.isAbsolute(p) ? path.normalize(p) : path.resolve(from && board.get(from) ? board.dir : base, p);
      if (!fs.existsSync(abs)) throw new Error(`reference image not found: ${abs}`);
      out.push({ path: abs, label: label || '' });
    };
    for (const r of node.refs || []) {
      if (r && typeof r === 'object') {
        addPath(r.path, r.label, 'a reference');
        continue;
      }
      const ref = board.get(r);
      if (!ref) {
        addPath(String(r), '', 'a reference');
        continue;
      }
      if (ref.type === 'image') addPath(ref.raw || ref.keyed, '', ref.id);
      else if (ref.type === 'reference' && ref.sheet) addPath(ref.sheet, 'numbered contact sheet of reference images', ref.id);
      else if (ref.type === 'reference') for (const img of ref.images || []) addPath(img.path, img.label, ref.id);
      else if (ref.type === 'sheet') addPath(ref.file, 'numbered contact sheet', ref.id);
      else throw new Error(`cannot attach ${ref.id}: a ${ref.type} node has no image`);
    }
    return out;
  }

  /** Runs a failed, interrupted or cancelled job again with the prompt it was given. */
  retry(jobId) {
    if (this.stopping) throw new Error('the job runner is stopping');
    const board = this.board;
    const job = board.job(jobId);
    if (!job) throw new Error(`no job ${jobId}`);
    if (!RETRYABLE.has(job.status)) throw new Error(`job ${jobId} is ${job.status}; only failed, interrupted or cancelled jobs can be retried`);
    if (job.kind !== 'generate' && !job.purpose) throw new Error(`job ${jobId} is a ${job.kind} job; this runner cannot run it`);
    const promptFile = board.abs(job.promptFile);
    if (!promptFile || !fs.existsSync(promptFile)) throw new Error(`job ${jobId} has no saved prompt to send again`);
    const seq = this.seq;
    board.updateJob(jobId, { status: 'queued', error: null });
    this.syncNodeStatus(job.nodeId);
    this.queue.push(jobId);
    this.pump();
    return { jobId, nodeId: job.nodeId, seq };
  }

  /** Cancels a queued or running job. Returns true when there was something to cancel. */
  cancel(jobId) {
    const job = this.board.job(jobId);
    if (!job) throw new Error(`no job ${jobId}`);
    const running = this.active.get(jobId);
    if (running) {
      running.controller.abort();
      return true;
    }
    if (job.status !== 'queued') return false;
    this.queue = this.queue.filter((id) => id !== jobId);
    this.board.updateJob(jobId, { status: 'cancelled', error: 'cancelled before it started' });
    this.event('job-cancelled', job, null, `${jobId} cancelled before it started`);
    this.jobEnded(jobId);
    return true;
  }

  /** Cancels every queued and running job of a node. Returns the job ids it cancelled. */
  cancelNode(nodeId) {
    const ids = Object.values(this.board.state.jobs)
      .filter((j) => j.nodeId === nodeId && ACTIVE.has(j.status))
      .map((j) => j.id);
    return ids.filter((id) => this.cancel(id));
  }

  /**
   * Stops for shutdown: running jobs are killed and marked interrupted (retry() runs them again
   * later), queued ones too. Resolves when the running jobs have settled and the board is saved.
   */
  async stop({ timeoutMs = 10000 } = {}) {
    this.stopping = true;
    for (const id of this.queue) {
      const job = this.board.job(id);
      if (job && job.status === 'queued') this.board.updateJob(id, { status: 'interrupted', error: 'Vice stopped before this job started. Retry it.' });
    }
    this.queue = [];
    const pending = [...this.active.values()].map((a) => {
      a.controller.abort();
      return a.promise;
    });
    await Promise.race([Promise.allSettled(pending), new Promise((r) => setTimeout(r, timeoutMs))]);
    for (const w of this.waiters) w(true);
    this.board.save();
  }

  /** Ids of jobs that are queued or running in this runner. */
  busy() {
    return [...this.active.keys(), ...this.queue];
  }

  // ------------------------------------------------------------------ running

  pump() {
    while (!this.stopping && this.active.size < this.concurrency && this.queue.length) {
      const id = this.queue.shift();
      const job = this.board.job(id);
      if (!job || job.status !== 'queued') continue;
      const controller = new AbortController();
      const entry = { controller, promise: null };
      this.active.set(id, entry);
      entry.promise = this.runJob(id, controller.signal)
        .catch((err) => this.log(`artboard: job ${id} crashed: ${err.stack || err.message}`))
        .finally(() => {
          this.active.delete(id);
          this.jobEnded(id);
          this.pump();
        });
    }
  }

  async runJob(jobId, signal) {
    const board = this.board;
    const settings = this.getSettings();
    let job = board.job(jobId);
    const attempt = (Number(job.attempt) || 0) + 1;
    job = board.updateJob(jobId, { status: 'running', attempt, error: null });
    this.syncNodeStatus(job.nodeId);
    const dir = board.jobDir(jobId);
    const logFile = path.join(dir, 'log.txt');
    const writeLog = (line) => {
      try {
        fs.appendFileSync(logFile, `${line}\n`);
      } catch {
        /* the log is best effort */
      }
    };
    writeLog(`[artboard] ${new Date().toISOString()} attempt ${attempt} · ${job.provider} · take ${job.variant}/${job.of} of ${job.nodeId}`);
    this.event('job-start', job, null, `${jobId} started (take ${job.variant}/${job.of} of ${job.nodeId}, attempt ${attempt})`);

    let res;
    try {
      const provider = this.providerFor(job.provider);
      const prompt = fs.readFileSync(board.abs(job.promptFile), 'utf8');
      const refs = (job.refs || []).map((r) => board.abs(r));
      res = await provider.run({ prompt, refs, cwd: dir, outName: 'out.png', settings, onLog: writeLog, signal });
    } catch (err) {
      const cancelled = err.code === 'CANCELLED' || signal.aborted;
      if (cancelled && this.stopping) {
        writeLog('[artboard] stopped because Vice is shutting down');
        board.updateJob(jobId, { status: 'interrupted', error: 'Vice stopped while this job was running. Retry it.' });
        return;
      }
      if (cancelled) {
        writeLog('[artboard] cancelled');
        board.updateJob(jobId, { status: 'cancelled', error: 'cancelled' });
        this.event('job-cancelled', job, null, `${jobId} cancelled`);
        return;
      }
      writeLog(`[artboard] failed: ${err.message}`);
      board.updateJob(jobId, {
        status: 'failed',
        error: err.message,
        sessionId: err.sessionId || null,
        tokens: Number.isFinite(err.tokens) ? err.tokens : null,
      });
      this.event('job-failed', job, null, `${jobId} failed: ${err.message}`);
      return;
    }

    if (job.purpose) {
      const out = await this.finishPurpose(board.job(jobId), res, writeLog);
      board.updateJob(jobId, {
        ...out,
        status: 'done',
        tokens: res.tokens,
        ms: res.ms,
        sessionId: res.sessionId,
        recovered: !!res.recovered,
        error: null,
      });
      const what = job.element ? `${job.purpose} "${job.element}"` : job.purpose;
      const size = out.keyed ? 'keyed' : `not keyed: ${out.processError}`;
      this.event(
        'job-done',
        job,
        null,
        `${jobId} -> ${what} ${out.width}x${out.height} (${size}) · ${fmtTokens(res.tokens)} · ${fmtMs(res.ms)}${res.recovered ? ' · recovered from codex home' : ''}`,
        { file: out.raw, element: job.element || null }
      );
      return;
    }

    const image = await this.finishImage(board.job(jobId), res, writeLog);
    board.updateJob(jobId, {
      status: 'done',
      imageId: image.id,
      tokens: res.tokens,
      ms: res.ms,
      sessionId: res.sessionId,
      recovered: !!res.recovered,
      error: null,
    });
    const size = image.keyed ? `keyed ${image.keyedWidth}x${image.keyedHeight}` : `not keyed: ${image.processError}`;
    this.event(
      'job-done',
      job,
      null,
      `${jobId} ->${image.id} ${image.width}x${image.height} (${size}) · ${fmtTokens(res.tokens)} · ${fmtMs(res.ms)}${res.recovered ? ' · recovered from codex home' : ''}`,
      { image: image.id }
    );
  }

  /**
   * Keys the raw image, makes its thumbnail and adds the Image node: images/<id>/raw.png,
   * keyed.png, thumb.png. A failed key/thumb step (e.g. Python missing) still keeps the image
   * (it cost tokens): the node then has raw only and `processError`.
   */
  async finishImage(job, res, writeLog) {
    const board = this.board;
    const dir = path.dirname(res.file);
    const keyedTmp = path.join(dir, 'keyed.png');
    const thumbTmp = path.join(dir, 'thumb.png');
    let size = { width: 0, height: 0 };
    try {
      size = pngSize(res.file);
    } catch (err) {
      writeLog(`[artboard] could not read the PNG size: ${err.message}`);
    }
    let keyInfo = null;
    let thumbOk = false;
    let processError = null;
    try {
      keyInfo = await this.steps.key({ in: res.file, out: keyedTmp, color: job.keyColor || 'green' });
      if (keyInfo.empty) writeLog(`[artboard] warning: nothing was left after keying ${job.keyColor || 'green'}: the image may be all background`);
      await this.steps.thumb({ in: keyedTmp, out: thumbTmp, size: THUMB_SIZE });
      thumbOk = true;
    } catch (err) {
      processError = String(err.message || err).split('\n')[0];
      writeLog(`[artboard] key/thumb step failed: ${err.message}`);
    }

    const gen = board.get(job.nodeId);
    const prompt = fs.readFileSync(board.abs(job.promptFile), 'utf8');
    const node = board.addNode(
      'image',
      {
        width: size.width,
        height: size.height,
        round: job.round,
        promptSent: prompt,
        jobId: job.id,
        generateId: job.nodeId,
        variant: job.variant,
        mode: gen ? gen.mode : null,
        keyColor: job.keyColor || 'green',
        provider: job.provider,
        tokens: Number.isFinite(res.tokens) ? res.tokens : null,
        ms: res.ms,
        sessionId: res.sessionId || null,
        keyedWidth: keyInfo ? keyInfo.width : 0,
        keyedHeight: keyInfo ? keyInfo.height : 0,
        crop: keyInfo ? keyInfo.crop : null,
        empty: keyInfo ? !!keyInfo.empty : false,
        processError,
      },
      { parents: gen ? [{ id: gen.id, kind: 'output' }] : [] }
    );
    const nodeDir = board.nodeDir(node.id);
    const files = {};
    const move = (from, name) => {
      const to = path.join(nodeDir, name);
      try {
        renameWithRetry(from, to);
      } catch {
        fs.copyFileSync(from, to);
      }
      return board.rel(to);
    };
    files.raw = move(res.file, 'raw.png');
    if (keyInfo) files.keyed = move(keyedTmp, 'keyed.png');
    if (thumbOk) files.thumb = move(thumbTmp, 'thumb.png');
    writeLog(`[artboard] image node ${node.id}: ${files.raw}`);
    return board.updateNode(node.id, files);
  }

  /**
   * Finishes a job that has a purpose (a layer element...): moves its picture into the node's
   * folder as <jobId>-raw.png, keys it (not cropped: the canvas stays the model's) and makes a
   * thumbnail. Returns the job fields {raw, keyed, thumb, width, height, processError}.
   */
  async finishPurpose(job, res, writeLog) {
    const board = this.board;
    const dir = board.nodeDir(job.nodeId);
    const raw = path.join(dir, `${job.id}-raw.png`);
    const keyed = path.join(dir, `${job.id}-keyed.png`);
    const thumb = path.join(dir, `${job.id}-thumb.png`);
    try {
      renameWithRetry(res.file, raw);
    } catch {
      fs.copyFileSync(res.file, raw);
    }
    let size = { width: 0, height: 0 };
    try {
      size = pngSize(raw);
    } catch (err) {
      writeLog(`[artboard] could not read the PNG size: ${err.message}`);
    }
    const out = { raw: board.rel(raw), keyed: null, thumb: null, width: size.width, height: size.height, processError: null };
    try {
      const info = await this.steps.key({ in: raw, out: keyed, color: job.keyColor || 'green', crop: false });
      out.keyed = board.rel(keyed);
      out.empty = !!info.empty;
      if (info.empty) writeLog(`[artboard] warning: nothing was left after keying ${job.keyColor || 'green'}`);
      await this.steps.thumb({ in: keyed, out: thumb, size: THUMB_SIZE });
      out.thumb = board.rel(thumb);
    } catch (err) {
      out.processError = String(err.message || err).split('\n')[0];
      writeLog(`[artboard] key/thumb step failed: ${err.message}`);
    }
    writeLog(`[artboard] ${job.purpose} picture: ${out.raw}`);
    return out;
  }

  /**
   * Called whenever a job stops being active: node status and, at the end of a batch,
   * generate-done (generate nodes) or the in-process 'batch-done' event (other nodes).
   */
  jobEnded(jobId) {
    const job = this.board.job(jobId);
    if (!job || !job.nodeId) return;
    this.syncNodeStatus(job.nodeId);
    const batchJobs = Object.values(this.board.state.jobs).filter((j) => j.nodeId === job.nodeId && j.batch === job.batch);
    if (batchJobs.some((j) => ACTIVE.has(j.status))) return;
    if (this.stopping) return;
    const node = this.board.get(job.nodeId);
    if (node && node.type !== 'generate') {
      this.emit('batch-done', { nodeId: job.nodeId, batch: job.batch, jobs: batchJobs.map((j) => j.id) });
      return;
    }
    const done = batchJobs.filter((j) => j.status === 'done');
    const failed = batchJobs.filter((j) => j.status === 'failed' || j.status === 'interrupted');
    const cancelled = batchJobs.filter((j) => j.status === 'cancelled');
    const parts = [`${job.nodeId}: ${done.length}/${batchJobs.length} image(s)`];
    if (done.length) parts.push(done.map((j) => j.imageId).join(', '));
    if (failed.length) parts.push(`${failed.length} failed (${failed.map((j) => j.id).join(', ')})`);
    if (cancelled.length) parts.push(`${cancelled.length} cancelled`);
    this.event('generate-done', { id: null, nodeId: job.nodeId }, null, parts.join(' · '), {
      images: done.map((j) => j.imageId),
      failed: failed.map((j) => j.id),
      batch: job.batch,
    });
  }

  /** Sets a generate node's status from its jobs: running / queued / done / failed / idle. */
  syncNodeStatus(nodeId) {
    const node = this.board.get(nodeId);
    if (!node) return;
    const jobs = Object.values(this.board.state.jobs).filter((j) => j.nodeId === nodeId);
    if (node.type !== 'generate') {
      // the node's owner sets the final status (a Layers node still has its PSD to build)
      const st = jobs.some((j) => j.status === 'running') ? 'running' : jobs.some((j) => j.status === 'queued') ? 'queued' : null;
      if (st && node.status !== st) this.board.updateNode(nodeId, { status: st });
      return;
    }
    let status = 'idle';
    if (jobs.some((j) => j.status === 'running')) status = 'running';
    else if (jobs.some((j) => j.status === 'queued')) status = 'queued';
    else if (jobs.some((j) => j.status === 'done')) status = 'done';
    else if (jobs.some((j) => j.status === 'failed' || j.status === 'interrupted')) status = 'failed';
    if (node.status !== status) this.board.updateNode(nodeId, { status });
  }

  // ------------------------------------------------------------------ events and waiting

  /** Appends an event to events.jsonl, keeps it in memory, and wakes waiters. */
  event(kind, job, nodeId, text, extra = {}) {
    const e = {
      seq: ++this.seq,
      kind,
      job: (job && job.id) || null,
      node: nodeId || (job && job.nodeId) || null,
      text: String(text || ''),
      at: Date.now(),
      ...extra,
    };
    try {
      fs.appendFileSync(this.eventsFile, `${JSON.stringify(e)}\n`);
    } catch (err) {
      this.log(`artboard: could not write ${this.eventsFile}: ${err.message}`);
    }
    this.events.push(e);
    if (this.events.length > KEEP_EVENTS) this.events.splice(0, this.events.length - KEEP_EVENTS);
    for (const w of [...this.waiters]) w(false);
    try {
      this.onEvent(e);
    } catch (err) {
      this.log(`artboard: onEvent: ${err.message}`);
    }
    this.emit('event', e);
    return e;
  }

  /** Events after `since` (all kinds). */
  eventsSince(since = 0) {
    return this.events.filter((e) => e.seq > since);
  }

  /**
   * Resolves with {seq, events, timedOut} as soon as there are events after `since` of one of
   * `kinds` (default: any kind), or after `waitMs` (0: answer right away). `events` lists every
   * event after `since`, whatever its kind; `seq` is the latest event number to wait from next.
   */
  wait({ since = 0, waitMs = 0, kinds = null } = {}) {
    const wanted = kinds && kinds.length ? new Set(kinds) : null;
    const ready = () => this.eventsSince(since).some((e) => !wanted || wanted.has(e.kind));
    const answer = (timedOut) => ({ seq: this.seq, events: this.eventsSince(since), timedOut });
    if (ready() || !(waitMs > 0) || this.stopping) return Promise.resolve(answer(!ready() && waitMs > 0));
    return new Promise((resolve) => {
      let timer = null;
      const waiter = (stopped) => {
        if (!stopped && !ready()) return;
        clearTimeout(timer);
        this.waiters.delete(waiter);
        resolve(answer(!ready()));
      };
      timer = setTimeout(() => {
        this.waiters.delete(waiter);
        resolve(answer(!ready()));
      }, waitMs);
      this.waiters.add(waiter);
    });
  }
}

module.exports = { JobRunner, waitCommand, readEvents, EVENTS_FILE, WAKE_KINDS, WAIT_SCRIPT, DEFAULT_CONCURRENCY };
