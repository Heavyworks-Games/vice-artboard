'use strict';
// Release checks: versions, the /artboard skill's frontmatter, and that the docs name every tool.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const VERSION = '0.1.0';

/** Parses `---\nkey: value\n---` frontmatter (one line per key) into an object, or null. */
function frontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!m) return null;
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (!kv) return null;
    out[kv[1]] = kv[2].trim();
  }
  return out;
}

test('vice-module.json and package.json are both version 0.1.0', () => {
  const mod = JSON.parse(read('vice-module.json'));
  const pkg = JSON.parse(read('package.json'));
  assert.strictEqual(mod.version, VERSION);
  assert.strictEqual(pkg.version, VERSION);
  assert.strictEqual(mod.id, 'artboard');
  assert.strictEqual(pkg.name, 'vice-artboard');
  assert.strictEqual(pkg.main, mod.backend);
  assert.strictEqual(pkg.license, 'MIT');
  assert.ok(pkg.engines && /^>=\s*20/.test(pkg.engines.node));
  assert.strictEqual(pkg.scripts.test, 'node --test "test/**/*.test.js"');
});

test('the manifest wires the backend, the UI and the Claude companion', () => {
  const mod = JSON.parse(read('vice-module.json'));
  for (const f of [mod.backend, mod.ui.entry, mod.icon]) assert.ok(fs.existsSync(path.join(ROOT, f)), `${f} exists`);
  assert.strictEqual(mod.ui.companion.tool, 'claude');
  const args = mod.ui.companion.args;
  assert.strictEqual(args[0], '--append-system-prompt');
  assert.match(args[1], /artboard_open/);
  assert.ok(mod.uses.includes('agent-tools'));
});

test('skill/SKILL.md has valid frontmatter (name artboard, a description with triggers)', () => {
  const text = read('skill/SKILL.md');
  const fm = frontmatter(text);
  assert.ok(fm, 'frontmatter block with one key: value per line');
  assert.strictEqual(fm.name, 'artboard');
  assert.ok(fm.description && fm.description.length > 40 && fm.description.length < 1024, 'description length');
  assert.match(fm.description, /\/artboard/);
  assert.match(fm.description, /logo/i);
  assert.ok(text.slice(text.indexOf('\n---', 3) + 4).trim().length > 500, 'the playbook has a body');
});

test('the skill and the README name every agent tool', () => {
  const { TOOLS } = require('../lib/tool-specs');
  const skill = read('skill/SKILL.md');
  const readme = read('README.md');
  for (const t of TOOLS) {
    assert.ok(skill.includes(`artboard_${t.name}`), `SKILL.md mentions artboard_${t.name}`);
    assert.ok(readme.includes(`\`artboard_${t.name}\``), `README.md documents artboard_${t.name}`);
  }
});

test('the README install line lists exactly the Python packages the module checks', () => {
  const { PIP_PACKAGES } = require('../lib/py');
  const line = `python -m pip install --user ${PIP_PACKAGES.join(' ')}`;
  assert.ok(read('README.md').includes(line), line);
  assert.ok(read('skill/SKILL.md').includes('python -m pip install --user'));
});

test('tests never run the real codex: every codex setting in the tests points at the fake', () => {
  const dir = __dirname;
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.test.js') && x !== path.basename(__filename))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    // A settings object that names codex must give it a command (the fake) or a non-codex bin.
    // Patches (saveSettings / patchSettings) merge into settings that already have the fake, and
    // execArgs / resolveCommand only build an argument list without starting anything.
    for (const m of src.matchAll(/^([^\n]*)codex:\s*\{([^\n]*)/gm)) {
      const [, before, body] = m;
      if (/(save|patch)Settings\(|\.(execArgs|resolveCommand)\(/.test(before)) continue;
      if (/command:|bin:\s*(shim|'X'|path\.join\(os\.tmpdir)/.test(body)) continue;
      assert.fail(`${f}: codex settings without the fake command: codex: {${body.slice(0, 80)}`);
    }
  }
});
