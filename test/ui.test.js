'use strict';
// The tab has no DOM tests (like Crew's); these check its wiring: index.html points only at
// files that exist, and every api('method') call in ui/*.js names a method of backend.js's api.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const UI = path.join(__dirname, '..', 'ui');
const read = (f) => fs.readFileSync(f, 'utf8');

test('index.html references only existing files, and loads core.js before app.js', () => {
  const html = read(path.join(UI, 'index.html'));
  const refs = [...html.matchAll(/(?:src|href)="([^"#:]+)"/g)].map((m) => m[1]);
  assert.ok(refs.includes('style.css') && refs.includes('app.js'), 'style.css and app.js are linked');
  for (const r of refs) assert.ok(fs.existsSync(path.resolve(UI, r)), `missing file referenced by index.html: ${r}`);
  const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
  assert.strictEqual(scripts[0], 'core.js');
  assert.strictEqual(scripts[scripts.length - 1], 'app.js');
  assert.match(html, /Content-Security-Policy/);
});

test('every api method the UI calls exists in backend.js', () => {
  const backend = read(path.join(__dirname, '..', 'backend.js'));
  const block = backend.slice(backend.indexOf('const api = {'), backend.indexOf('\n};', backend.indexOf('const api = {')));
  const methods = new Set([...block.matchAll(/^ {2}(?:async )?([A-Za-z_]\w*)(?:\(|: )/gm)].map((m) => m[1]));
  assert.ok(methods.has('state') && methods.has('image'), 'parsed the api object');
  const called = new Set();
  for (const f of fs.readdirSync(UI).filter((x) => x.endsWith('.js'))) {
    for (const m of read(path.join(UI, f)).matchAll(/\b(?:api|act)\(\s*'([A-Za-z_]\w*)'/g)) called.add(m[1]);
  }
  assert.ok(called.size > 3, 'found api calls in ui/*.js');
  for (const m of called) assert.ok(methods.has(m), `ui calls api('${m}') but backend.js api has no ${m}`);
});

test('ui scripts parse', () => {
  for (const f of fs.readdirSync(UI).filter((x) => x.endsWith('.js'))) {
    assert.doesNotThrow(() => new Function(read(path.join(UI, f))), `${f} has a syntax error`);
  }
});
