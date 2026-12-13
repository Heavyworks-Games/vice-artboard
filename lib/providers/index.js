'use strict';

// Image model providers. Each provider turns one finished prompt (plus attached reference
// images) into one PNG file, and knows nothing about boards, keying or nodes: lib/jobs.js does
// that part. The interface:
//
//   {
//     id: 'codex',
//     name: 'GPT image (Codex CLI)',
//     available(settings) -> Promise<{ok: true, version} | {ok: false, error}>
//     run({prompt, refs: [absolute paths], cwd, outName, settings, onLog, signal})
//       -> Promise<{file, sessionId, tokens, ms, log, recovered}>
//   }
//
// run() writes the image as <cwd>/<outName> and resolves with its absolute path. It rejects
// with an Error whose message is fit to show the user; err.code is 'CANCELLED' when `signal`
// aborted it. `onLog(line)` receives every output line as it arrives.
//
// Only Codex (GPT image generation through `codex exec`) is implemented. Gemini plugs in here
// later: add lib/providers/gemini.js with the same interface and list it in PROVIDERS below.

const codex = require('./codex');

const PROVIDERS = { codex };

const DEFAULT_PROVIDER = 'codex';

/** The provider with this id (default 'codex'); throws for an unknown id. */
function getProvider(id) {
  const p = PROVIDERS[id || DEFAULT_PROVIDER];
  if (!p) throw new Error(`unknown image provider: ${id} (available: ${Object.keys(PROVIDERS).join(', ')})`);
  return p;
}

/** [{id, name}] of every provider, for settings and the UI. */
function listProviders() {
  return Object.values(PROVIDERS).map((p) => ({ id: p.id, name: p.name }));
}

module.exports = { getProvider, listProviders, PROVIDERS, DEFAULT_PROVIDER };
