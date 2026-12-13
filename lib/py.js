'use strict';

// Runs Artboard's Python helpers (py/*.py) as child processes: JSON request on stdin, one JSON
// result on stdout, a short error message on stderr with a non-zero exit code.

const { spawn, execFile } = require('child_process');
const path = require('path');

const PY_DIR = path.join(__dirname, '..', 'py');
const IMG_SCRIPT = 'artboard_img.py';
const DEFAULT_TIMEOUT_MS = 120000;
const PIP_PACKAGES = ['numpy', 'Pillow', 'opencv-python', 'psd-tools', 'vtracer', 'scipy'];

const pythonCache = new Map();

/** Splits a python command setting like 'py -3' or '"C:\\Py 3\\python.exe" -X utf8' into argv. */
function splitCommand(text) {
  const parts = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(String(text))) !== null) parts.push(m[1] !== undefined ? m[1] : m[2]);
  return parts;
}

function candidates(settings) {
  if (settings && settings.python) {
    const parts = splitCommand(settings.python);
    return parts.length ? [parts] : [];
  }
  const list = [['python'], ['python3']];
  if (process.platform === 'win32') list.push(['py', '-3']);
  return list;
}

/** Runs `cmd args -c <code>` and resolves to trimmed stdout, or null when it fails. */
function probe(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      [...args, '-c', 'import sys; print("%d.%d.%d" % sys.version_info[:3])'],
      { windowsHide: true, timeout: timeoutMs },
      (err, stdout) => {
        const version = String(stdout || '').trim();
        resolve(!err && /^3\.\d+\.\d+$/.test(version) ? version : null);
      }
    );
  });
}

/**
 * Finds a working Python 3: settings.python when set, else 'python', 'python3', and on Windows
 * 'py -3'. Resolves to { cmd, args, version } or null. Cached per settings.python value
 * (pass { refresh: true } to look again).
 */
function findPython(settings = {}, { refresh = false, timeoutMs = 15000 } = {}) {
  const key = (settings && settings.python) || '';
  if (!refresh && pythonCache.has(key)) return pythonCache.get(key);
  const found = (async () => {
    for (const [cmd, ...args] of candidates(settings)) {
      const version = await probe(cmd, args, timeoutMs);
      if (version) return { cmd, args, version };
    }
    return null;
  })();
  pythonCache.set(key, found);
  found.then((v) => {
    if (!v && pythonCache.get(key) === found) pythonCache.delete(key); // retry next time
  });
  return found;
}

/** Clears the findPython cache (tests, or after the user changes the python setting). */
function resetPythonCache() {
  pythonCache.clear();
}

function scriptPath(script) {
  return path.isAbsolute(script) ? script : path.join(PY_DIR, script);
}

/** Parses the helper's stdout: the whole text, else the last non-empty line. */
function parseResult(stdout) {
  const text = stdout.trim();
  try {
    return JSON.parse(text);
  } catch (_) {
    const lines = text.split(/\r?\n/).filter((l) => l.trim());
    if (lines.length) return JSON.parse(lines[lines.length - 1]);
    throw new Error('empty output');
  }
}

/**
 * Runs `python <script> <cmd>` with `req` as JSON on stdin and resolves to the parsed JSON
 * result. Rejects with the helper's stderr text on failure. Options: timeoutMs, python
 * ({cmd, args} or a command string; default from findPython(settings)), settings, cwd,
 * onProgress (called with each '@progress {json}' stderr line, parsed), onSpawn (child).
 */
async function runPy(script, cmd, req = {}, opts = {}) {
  let py = opts.python;
  if (typeof py === 'string') {
    const [c, ...a] = splitCommand(py);
    py = { cmd: c, args: a };
  }
  if (!py) py = await findPython(opts.settings || {});
  if (!py) throw Object.assign(new Error('Python 3 was not found (set the python path in settings)'), { code: 'NO_PYTHON' });
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    const child = spawn(py.cmd, [...(py.args || []), scriptPath(script), cmd, '-'], {
      windowsHide: true,
      cwd: opts.cwd,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (opts.onSpawn) opts.onSpawn(child);
    const out = [];
    const err = [];
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(reject, Object.assign(new Error(`python ${cmd} timed out after ${timeoutMs} ms`), { code: 'TIMEOUT' }));
    }, timeoutMs);
    child.stdout.on('data', (d) => out.push(d));
    let errText = '';
    child.stderr.on('data', (d) => {
      if (!opts.onProgress) return err.push(d);
      // '@progress {json}' lines go to onProgress and stay out of the error text
      errText += d.toString('utf8');
      const lines = errText.split(/\r?\n/);
      errText = lines.pop();
      for (const line of lines) {
        const m = line.match(/^@progress (.*)$/);
        if (!m) {
          err.push(Buffer.from(`${line}\n`));
          continue;
        }
        try {
          opts.onProgress(JSON.parse(m[1]));
        } catch (_) {
          /* a bad progress line is ignored */
        }
      }
    });
    child.on('error', (e) => finish(reject, e));
    child.on('close', (code) => {
      const stdout = Buffer.concat(out).toString('utf8');
      if (errText) err.push(Buffer.from(errText));
      const stderr = Buffer.concat(err)
        .toString('utf8')
        .split(/\r?\n/)
        .filter((l) => !l.startsWith('@progress '))
        .join('\n')
        .trim();
      if (code !== 0) {
        const e = new Error(stderr || `python ${cmd} exited with code ${code}`);
        e.code = 'PY_FAILED';
        e.exitCode = code;
        return finish(reject, e);
      }
      try {
        finish(resolve, parseResult(stdout));
      } catch (e) {
        finish(reject, new Error(`python ${cmd} returned bad JSON: ${e.message}: ${stdout.slice(0, 300)}`));
      }
    });
    child.stdin.on('error', () => {}); // the child may exit before reading everything
    child.stdin.end(JSON.stringify(req));
  });
}

/** Runs a command of py/artboard_img.py. */
function runImg(cmd, req, opts) {
  return runPy(IMG_SCRIPT, cmd, req, opts);
}

/** The exact pip line that installs `missing`. */
function installLine(missing) {
  return `python -m pip install --user ${missing.join(' ')}`;
}

/**
 * Checks Python and the image packages. Resolves to
 * { ok, missing, installLine, python, error? } and never rejects.
 */
async function checkDeps(opts = {}) {
  let res;
  try {
    res = await runImg('deps', {}, { timeoutMs: 60000, ...opts });
  } catch (e) {
    const noPython = e.code === 'NO_PYTHON' || e.code === 'ENOENT';
    return {
      ok: false,
      missing: [...PIP_PACKAGES],
      installLine: installLine(PIP_PACKAGES),
      python: null,
      error: noPython ? 'Python 3 was not found. Install Python 3.10+ and the packages below.' : e.message,
    };
  }
  const missing = Array.isArray(res.missing) ? res.missing : [];
  return {
    ok: missing.length === 0,
    missing,
    installLine: missing.length ? installLine(missing) : '',
    python: res.python || null,
    executable: res.executable || null,
  };
}

module.exports = {
  PY_DIR,
  IMG_SCRIPT,
  PIP_PACKAGES,
  splitCommand,
  findPython,
  resetPythonCache,
  runPy,
  runImg,
  checkDeps,
  installLine,
};
