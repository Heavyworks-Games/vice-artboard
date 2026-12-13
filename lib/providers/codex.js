'use strict';

// GPT image generation through the Codex CLI:
//
//   codex exec --skip-git-repo-check -s workspace-write --color never - -i ref1.png -i ref2.png
//
// run inside the job's output folder. The prompt is the positional argument `-`, which makes
// codex read it from stdin: prompts have many lines, and on Windows an npm-installed codex is a
// .cmd shim whose arguments would go through cmd.exe quoting. The positional comes BEFORE the
// -i flags because `-i <FILE>...` swallows every value after it.
//
// Codex facts this file relies on (see reference/README.md):
// - without `-s workspace-write` it cannot save the image;
// - it prints `session id: <uuid>` and, at the end, `tokens used` with the number on the next line;
// - it sometimes fails to save even then, but the image is still in
//   <CODEX_HOME>/generated_images/<session id>/, so the newest PNG there is recovered.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

const ID = 'codex';
const DEFAULT_TIMEOUT_MIN = 20;
const MAX_LOG_CHARS = 200000;

/** The Codex home folder: settings.codex.home, else $CODEX_HOME, else ~/.codex. */
function codexHome(settings = {}) {
  const cfg = settings.codex || {};
  return path.resolve(cfg.home || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
}

// ------------------------------------------------------------------ finding the executable

function isFile(f) {
  try {
    return fs.statSync(f).isFile();
  } catch {
    return false;
  }
}

/** Finds a command like the OS shell would: PATH folders x PATHEXT on Windows. Null if missing. */
function findOnPath(name, env = process.env) {
  const win = process.platform === 'win32';
  const exts = win && !path.extname(name) ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  if (/[\\/]/.test(name)) {
    for (const ext of exts) if (isFile(name + ext)) return path.resolve(name + ext);
    return null;
  }
  const dirs = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const f = path.join(dir.replace(/^"|"$/g, ''), name + ext);
      if (isFile(f)) return f;
    }
  }
  return null;
}

/**
 * The JavaScript entry an npm / pnpm / yarn .cmd shim runs, e.g.
 * `"%dp0%\node_modules\@openai\codex\bin\codex.js" %*`. Null when the shim is not one of those.
 */
function shimTarget(cmdFile) {
  let text;
  try {
    text = fs.readFileSync(cmdFile, 'utf8');
  } catch {
    return null;
  }
  const m = text.match(/"%~?dp0%?\\?([^"%]+?\.(?:js|cjs|mjs))"/i);
  if (!m) return null;
  const target = path.resolve(path.dirname(cmdFile), m[1]);
  return isFile(target) ? target : null;
}

/**
 * How to start codex: {bin, args, verbatim}. settings.codex.command = {bin, args} replaces
 * everything (tests run the fake as process.execPath + test/fake-codex.js). Otherwise
 * settings.codex.bin (default 'codex') is looked up on PATH. On Windows a .cmd/.bat shim cannot
 * be spawned without a shell (Node refuses since the 2024 security fix), so an npm shim is
 * run as `node <its .js entry>`; any other batch file goes through cmd.exe with every argument
 * quoted (the prompt itself never does: it goes on stdin).
 */
function resolveCommand(settings = {}) {
  const cfg = settings.codex || {};
  if (cfg.command && cfg.command.bin) {
    return { bin: cfg.command.bin, args: [...(cfg.command.args || [])], verbatim: false };
  }
  const name = cfg.bin || 'codex';
  if (process.platform !== 'win32') return { bin: name, args: [], verbatim: false };
  const found = findOnPath(name);
  if (!found) return { bin: name, args: [], verbatim: false }; // spawn reports ENOENT
  if (!/\.(cmd|bat)$/i.test(found)) return { bin: found, args: [], verbatim: false };
  const entry = shimTarget(found);
  if (entry) {
    const localNode = path.join(path.dirname(found), 'node.exe');
    const node = isFile(localNode) ? localNode : findOnPath('node');
    if (node) return { bin: node, args: [entry], verbatim: false };
  }
  return { bin: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c'], batch: found, verbatim: true };
}

/** Quotes one argument for a cmd.exe command line (no shell features can leak through). */
function quoteForCmd(arg) {
  const s = String(arg);
  if (/["\r\n]/.test(s)) throw new Error(`cannot pass this argument through cmd.exe: ${s}`);
  return `"${s}"`; // inside quotes cmd.exe only expands %VAR%, which paths and flags here never contain
}

/** Final spawn spec for `codex <args>`: {bin, args, verbatim}. */
function spawnSpec(settings, args) {
  const c = resolveCommand(settings);
  if (c.batch) {
    const line = [c.batch, ...args].map(quoteForCmd).join(' ');
    return { bin: c.bin, args: [...c.args, `"${line}"`], verbatim: true };
  }
  return { bin: c.bin, args: [...c.args, ...args], verbatim: false };
}

/** Names of the MCP servers in <codex home>/config.toml, so an image run can switch them off. */
function mcpServers(home) {
  try {
    const toml = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
    const names = new Set();
    for (const m of toml.matchAll(/^\s*\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*[\].]/gm)) names.add(m[1] || m[2] || m[3]);
    return [...names];
  } catch {
    return [];
  }
}

/**
 * The arguments after the executable. The prompt is `-` (stdin) and comes before every -i.
 * MCP servers and the notify hook are switched off: they slow each start and are not needed
 * to draw. settings.codex.model and settings.codex.args (extra flags) are passed through.
 */
function execArgs(refs, settings = {}) {
  const cfg = settings.codex || {};
  const args = ['exec', '--skip-git-repo-check', '-s', 'workspace-write', '--color', 'never'];
  args.push('-c', 'notify=[]');
  for (const name of mcpServers(codexHome(settings))) {
    args.push('-c', `mcp_servers.${/^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name)}.enabled=false`);
  }
  if (cfg.model) args.push('-m', String(cfg.model));
  if (Array.isArray(cfg.args)) args.push(...cfg.args.map(String));
  args.push('-');
  for (const r of refs) args.push('-i', r);
  return args;
}

// ------------------------------------------------------------------ output parsing

const ERROR_RE = /^(?:\[[^\]]*\]\s*)?(?:error|fatal)\b\s*:?/i;
const LIMIT_RE = /usage limit|rate limit|quota exceeded|unexpected status|stream error|not logged in/i;

/** Reads codex's output lines (text mode, plus the JSON events of --json if a user turned it on). */
function createParser() {
  const st = { sessionId: null, tokens: null, errors: [], expectTokens: false };
  return {
    st,
    /** stream: 'out' | 'err'; the number after 'tokens used' comes on the same stream. */
    line(raw, stream = null) {
      const t = String(raw).trim();
      if (!t) return;
      if (st.expectTokens && (st.expectTokens === true || st.expectTokens === stream)) {
        st.expectTokens = false;
        const n = t.replace(/[,_.\s]/g, '');
        if (/^\d+$/.test(n)) {
          st.tokens = Number(n);
          return;
        }
      }
      if (t[0] === '{') {
        let ev = null;
        try {
          ev = JSON.parse(t);
        } catch {
          /* not JSON */
        }
        if (ev && typeof ev === 'object') {
          if (ev.type === 'thread.started' && ev.thread_id) st.sessionId = String(ev.thread_id);
          if (ev.type === 'turn.completed' && ev.usage) st.tokens = (st.tokens || 0) + (ev.usage.input_tokens || 0) + (ev.usage.output_tokens || 0);
          if (ev.type === 'turn.failed' || ev.type === 'error') st.errors.push(String((ev.error && ev.error.message) || ev.message || 'error'));
          return;
        }
      }
      let m = t.match(/^session id:\s*([0-9A-Za-z][0-9A-Za-z-]{7,})/i);
      if (m) {
        st.sessionId = m[1];
        return;
      }
      m = t.match(/^tokens used\s*:?\s*([\d,._ ]*)$/i);
      if (m) {
        const n = m[1].replace(/[,._\s]/g, '');
        if (n) st.tokens = Number(n);
        else st.expectTokens = stream || true;
        return;
      }
      if (ERROR_RE.test(t) || LIMIT_RE.test(t)) st.errors.push(t.length > 400 ? `${t.slice(0, 399)}…` : t);
    },
  };
}

// ------------------------------------------------------------------ finding the image

function listPngs(dir, depth = 0) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    const f = path.join(dir, e.name);
    if (e.isFile() && /\.png$/i.test(e.name)) {
      try {
        out.push({ file: f, mtimeMs: fs.statSync(f).mtimeMs });
      } catch {
        /* vanished */
      }
    } else if (e.isDirectory() && depth > 0) out.push(...listPngs(f, depth - 1));
  }
  return out;
}

/** PNG files of `dir` (top level) by name, with their mtimes: taken before a run starts. */
function snapshotPngs(dir) {
  return new Map(listPngs(dir).map((p) => [p.file, p.mtimeMs]));
}

/** The newest PNG of `dir` that is new or changed compared with `before`; null when none. */
function newestNewPng(dir, before) {
  const fresh = listPngs(dir).filter((p) => !before.has(p.file) || p.mtimeMs > before.get(p.file));
  fresh.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return fresh.length ? fresh[0].file : null;
}

/** The newest PNG under <home>/generated_images/<sessionId>/ (any depth up to 3); null when none. */
function recoverFromHome(home, sessionId) {
  if (!sessionId || !/^[0-9A-Za-z-]+$/.test(sessionId)) return null;
  const dir = path.join(home, 'generated_images', sessionId);
  const all = listPngs(dir, 3).sort((a, b) => b.mtimeMs - a.mtimeMs);
  return all.length ? all[0].file : null;
}

/** Moves (or copies when moving fails) `from` to `to`, replacing it. */
function placeFile(from, to, { copy = false } = {}) {
  if (path.resolve(from) === path.resolve(to)) return;
  if (!copy) {
    try {
      fs.renameSync(from, to);
      return;
    } catch {
      /* other drive or locked: copy */
    }
  }
  fs.copyFileSync(from, to);
}

// ------------------------------------------------------------------ processes

function killTree(proc) {
  if (!proc || proc.exitCode != null || proc.signalCode != null) return;
  if (process.platform === 'win32' && proc.pid) {
    execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {});
  } else {
    try {
      proc.kill('SIGKILL');
    } catch {
      /* gone */
    }
  }
}

function childEnv(settings) {
  const cfg = settings.codex || {};
  const env = { ...process.env };
  delete env.VICE_SESSION_ID;
  delete env.ELECTRON_RUN_AS_NODE;
  if (cfg.home) env.CODEX_HOME = codexHome(settings);
  if (cfg.env && typeof cfg.env === 'object') for (const [k, v] of Object.entries(cfg.env)) env[k] = v == null ? '' : String(v);
  return env;
}

function cancelledError() {
  return Object.assign(new Error('cancelled'), { code: 'CANCELLED' });
}

function notFoundHint(settings) {
  const name = (settings.codex && settings.codex.bin) || 'codex';
  return `the Codex CLI ("${name}") was not found. Install it (npm install -g @openai/codex), log in with \`codex login\`, or set its path in Artboard settings.`;
}

// ------------------------------------------------------------------ provider

/** Checks that codex runs: {ok, version} or {ok: false, error}. Never rejects. */
function available(settings = {}) {
  return new Promise((resolve) => {
    let spec;
    try {
      spec = spawnSpec(settings, ['--version']);
    } catch (err) {
      resolve({ ok: false, error: err.message });
      return;
    }
    execFile(
      spec.bin,
      spec.args,
      { windowsHide: true, timeout: 20000, env: childEnv(settings), windowsVerbatimArguments: spec.verbatim },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ ok: false, error: err.code === 'ENOENT' ? notFoundHint(settings) : String(stderr || err.message).trim().slice(0, 400) });
          return;
        }
        resolve({ ok: true, version: String(stdout || stderr).trim().split(/\r?\n/)[0] });
      }
    );
  });
}

/**
 * Generates one image. See lib/providers/index.js for the contract.
 * @param {object} o
 * @param {string} o.prompt         the full prompt (goes on stdin)
 * @param {string[]} [o.refs]       absolute paths of the images to attach, in -i order
 * @param {string} o.cwd            output folder; codex runs here
 * @param {string} [o.outName]      file name the image ends up as (default out.png)
 * @param {object} [o.settings]     {codex: {bin, command, home, model, args, env, timeoutMin}}
 * @param {(line: string) => void} [o.onLog]
 * @param {AbortSignal} [o.signal]
 */
async function run({ prompt, refs = [], cwd, outName = 'out.png', settings = {}, onLog = () => {}, signal } = {}) {
  if (!prompt || !String(prompt).trim()) throw new Error('empty prompt');
  if (!cwd) throw new Error('no output folder');
  if (signal && signal.aborted) throw cancelledError();
  for (const r of refs) if (!isFile(r)) throw new Error(`reference image not found: ${r}`);
  fs.mkdirSync(cwd, { recursive: true });
  const cfg = settings.codex || {};
  const home = codexHome(settings);
  const outFile = path.join(cwd, path.basename(outName));
  const spec = spawnSpec(settings, execArgs(refs, settings));
  const timeoutMs = Math.max(1, Number(cfg.timeoutMin) || DEFAULT_TIMEOUT_MIN) * 60000;
  const before = snapshotPngs(cwd);
  const started = Date.now();
  const parser = createParser();
  let log = '';
  const addLine = (line, stream) => {
    if (log.length < MAX_LOG_CHARS) log += `${line}\n`;
    parser.line(line, stream);
    try {
      onLog(line);
    } catch {
      /* a broken listener must not stop the run */
    }
  };

  const outcome = await new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(spec.bin, spec.args, {
        cwd,
        env: childEnv(settings),
        windowsHide: true,
        windowsVerbatimArguments: spec.verbatim,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ spawnError: err });
      return;
    }
    let spawnError = null;
    let timedOut = false;
    let cancelled = false;
    const bufs = { out: '', err: '' };
    const feed = (key, chunk) => {
      bufs[key] += chunk;
      let i;
      while ((i = bufs[key].indexOf('\n')) >= 0) {
        const line = bufs[key].slice(0, i).replace(/\r$/, '');
        bufs[key] = bufs[key].slice(i + 1);
        addLine(line, key);
      }
    };
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (d) => feed('out', d));
    proc.stderr.on('data', (d) => feed('err', d));
    proc.on('error', (err) => {
      spawnError = err;
    });
    const onAbort = () => {
      cancelled = true;
      killTree(proc);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(proc);
    }, timeoutMs);
    proc.stdin.on('error', () => {}); // codex may exit before reading all of it
    proc.stdin.end(String(prompt));
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      for (const key of ['out', 'err']) if (bufs[key].trim()) addLine(bufs[key].replace(/\r$/, ''), key);
      resolve({ code, spawnError, timedOut, cancelled });
    });
  });

  const ms = Date.now() - started;
  const { sessionId, tokens, errors } = parser.st;
  if (outcome.cancelled || (signal && signal.aborted)) throw cancelledError();
  if (outcome.spawnError) {
    const e = outcome.spawnError;
    throw Object.assign(new Error(e.code === 'ENOENT' ? notFoundHint(settings) : `could not start codex: ${e.message}`), { code: e.code || 'SPAWN' });
  }

  let file = newestNewPng(cwd, before);
  let recovered = false;
  if (file) {
    placeFile(file, outFile);
  } else {
    const saved = recoverFromHome(home, sessionId);
    if (saved) {
      placeFile(saved, outFile, { copy: true });
      recovered = true;
      addLine(`[artboard] codex did not save the image here; recovered ${saved}`);
    }
  }
  if (!isFile(outFile) || (!file && !recovered)) {
    const why = outcome.timedOut
      ? `timed out after ${Math.round(timeoutMs / 60000)} min`
      : errors.length
        ? errors[errors.length - 1]
        : `exit code ${outcome.code}`;
    const where = sessionId ? ` (nothing in ${path.join(home, 'generated_images', sessionId)} either)` : ' (no session id was printed, so nothing could be recovered)';
    throw Object.assign(new Error(`codex made no image: ${why}${where}`), { code: outcome.timedOut ? 'TIMEOUT' : 'NO_IMAGE', sessionId, tokens, log });
  }
  if (outcome.code !== 0) addLine(`[artboard] codex exited with code ${outcome.code}, but an image was saved; using it`);
  return { file: outFile, sessionId: sessionId || null, tokens: tokens == null ? null : tokens, ms, log, recovered, exitCode: outcome.code };
}

module.exports = {
  id: ID,
  name: 'GPT image (Codex CLI)',
  available,
  run,
  // exported for tests and the settings UI
  codexHome,
  findOnPath,
  shimTarget,
  resolveCommand,
  spawnSpec,
  execArgs,
  createParser,
  recoverFromHome,
  killTree,
};
