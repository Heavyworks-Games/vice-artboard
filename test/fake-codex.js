'use strict';
// A stand-in for `codex exec` in tests (the real codex is never run). Start it as
// process.execPath + this file, through settings.codex.command = {bin, args: [this file]}.
//
// It reads the prompt from stdin when the positional prompt is `-` (else uses the positional),
// records {argv, prompt, cwd, codexHome} into <cwd>/fake-codex-argv.json, prints
// `session id: <uuid>`, writes a small PNG (96x64, #00FF00 background, a red box) into the
// current folder, prints `tokens used` and `12,345`, and exits 0.
//
// FAKE_CODEX_MODE switches:
//   nosave  write the PNG only into $CODEX_HOME/generated_images/<session id>/ (like codex
//           failing to save it) and still exit 0
//   fail    print an error and exit 1 without an image
//   slow    wait FAKE_CODEX_SLOW_MS (default 4000) before writing the image
//   nosession  like fail, but without printing a session id
// FAKE_CODEX_SIZE=WxH changes the image size; FAKE_CODEX_COLOR the box colour (#rrggbb).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { solidPng } = require('../lib/png');

const argv = process.argv.slice(2);
const mode = process.env.FAKE_CODEX_MODE || '';
const home = process.env.CODEX_HOME || path.join(require('os').homedir(), '.codex');

if (argv[0] === '--version') {
  console.log('codex-cli 0.0.0-fake');
  process.exit(0);
}

function positional(args) {
  // the first argument after `exec` that is not a flag or a flag value
  const withValue = new Set(['-s', '--sandbox', '-c', '--config', '-m', '--model', '-i', '--image', '--color', '-C', '--cd', '-p', '--profile']);
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (withValue.has(a)) {
      i++;
      continue;
    }
    if (a === '-' || !a.startsWith('-')) return { value: a, index: i };
  }
  return null;
}

function readStdin() {
  return new Promise((resolve) => {
    let text = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => (text += d));
    process.stdin.on('end', () => resolve(text));
    process.stdin.on('error', () => resolve(text));
  });
}

(async () => {
  const pos = positional(argv);
  const prompt = pos && pos.value !== '-' ? pos.value : await readStdin();
  fs.writeFileSync(
    path.join(process.cwd(), 'fake-codex-argv.json'),
    JSON.stringify({ argv, prompt, cwd: process.cwd(), codexHome: home, positionalIndex: pos ? pos.index : -1 }, null, 2)
  );

  const session = crypto.randomUUID();
  console.error('OpenAI Codex (fake)');
  console.error('--------');
  console.error(`workdir: ${process.cwd()}`);
  console.error('sandbox: workspace-write');
  if (mode !== 'nosession') console.error(`session id: ${session}`);
  console.error('--------');
  console.error('user');
  console.error(prompt.split('\n')[0]);

  if (mode === 'fail' || mode === 'nosession') {
    console.error('ERROR: fake codex was told to fail');
    process.exit(1);
  }
  if (mode === 'slow') await new Promise((r) => setTimeout(r, Number(process.env.FAKE_CODEX_SLOW_MS) || 4000));

  const [w, h] = String(process.env.FAKE_CODEX_SIZE || '96x64').split('x').map(Number);
  const name = (prompt.match(/save[^\n]*?\b([\w.-]+\.png)\b/i) || [])[1] || 'out.png';
  const boxColor = process.env.FAKE_CODEX_COLOR || '#d02020';
  const box = { x: Math.round(w / 4), y: Math.round(h / 4), w: Math.round(w / 2), h: Math.round(h / 2), color: boxColor };
  if (mode === 'nosave') {
    const dir = path.join(home, 'generated_images', session);
    fs.mkdirSync(dir, { recursive: true });
    solidPng(path.join(dir, 'ig_0001.png'), w, h, '#00ff00', [box]);
    console.error('codex');
    console.error('I could not write the file into the workspace.');
  } else {
    solidPng(path.join(process.cwd(), name), w, h, '#00ff00', [box]);
    console.error('codex');
    console.error(`Saved ${name}.`);
  }
  console.error('tokens used');
  console.error('12,345');
  console.log('Done.');
  process.exit(0);
})();
