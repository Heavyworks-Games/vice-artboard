'use strict';

// Module settings (vice.storage 'settings') with their defaults. The Artboard service, the job
// runner and the Python helpers all read this shape:
//   root         board folder inside the project (default '.artboard')
//   python       python command ('' = look for python / python3 / py -3)
//   provider     image provider id (only 'codex' for now)
//   concurrency  image jobs at once (1-8, default 4)
//   notify       a Vice notification when a round or a PSD is ready
//   exportDir    default export folder, relative to the project
//   codex        {bin, home, model, args, env, command, timeoutMin} (lib/providers/codex.js)

const DEFAULTS = Object.freeze({
  root: '.artboard',
  python: '',
  provider: 'codex',
  concurrency: 4,
  notify: true,
  exportDir: 'artboard-export',
  codex: Object.freeze({ bin: '', home: '' }),
});

function str(v, fallback) {
  return typeof v === 'string' ? v.trim() : fallback;
}

/** Stored settings (any shape) -> complete settings. */
function mergeSettings(stored = {}) {
  const s = stored && typeof stored === 'object' ? stored : {};
  const codex = { ...DEFAULTS.codex, ...(s.codex && typeof s.codex === 'object' ? s.codex : {}) };
  const n = Math.round(Number(s.concurrency));
  return {
    ...DEFAULTS,
    ...s,
    root: str(s.root, '') || DEFAULTS.root,
    python: str(s.python, DEFAULTS.python),
    provider: str(s.provider, '') || DEFAULTS.provider,
    concurrency: Number.isFinite(n) && n > 0 ? Math.min(8, n) : DEFAULTS.concurrency,
    notify: s.notify == null ? DEFAULTS.notify : !!s.notify,
    exportDir: str(s.exportDir, '') || DEFAULTS.exportDir,
    codex,
  };
}

/** Applies a patch from the UI to the stored settings (codex is merged one level deep). */
function patchSettings(stored = {}, patch = {}) {
  const cur = stored && typeof stored === 'object' ? stored : {};
  const p = patch && typeof patch === 'object' ? patch : {};
  const next = { ...cur, ...p };
  if (p.codex && typeof p.codex === 'object') next.codex = { ...(cur.codex || {}), ...p.codex };
  return next;
}

module.exports = { DEFAULTS, mergeSettings, patchSettings };
