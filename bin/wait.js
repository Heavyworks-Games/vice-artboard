#!/usr/bin/env node
'use strict';
// Wait for news of an Artboard board without spending agent turns. Claude runs this in the
// background (Claude Code: Bash with run_in_background) and calls artboard_wait when it exits.
//
//   node wait.js <board folder> <seq> [timeoutSeconds=3600]
//
// Exits 0 as soon as <board folder>/events.jsonl has a generate-done, layers-done, flatten-done or job-failed
// event after <seq>, printing every event after <seq>; exits 2 on timeout.

const fs = require('fs');
const path = require('path');

const [dir, sinceArg, timeoutArg] = process.argv.slice(2);
if (!dir) {
  console.error('usage: wait.js <board folder> <seq> [timeoutSeconds]');
  process.exit(64);
}
const since = Number(sinceArg) || 0;
const deadline = Date.now() + (Number(timeoutArg) || 3600) * 1000;
const file = path.join(dir, 'events.jsonl');
const WAKE = new Set(['generate-done', 'job-failed', 'layers-done', 'flatten-done']);
const POLL_MS = 1000;

function check() {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  const news = text
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter((e) => e && e.seq > since);
  if (!news.some((e) => WAKE.has(e.kind))) return false;
  for (const e of news) {
    if (e.kind === 'job-start') continue;
    console.log(`${e.kind}${e.node ? ` ${e.node}` : ''}: ${String(e.text || '').split('\n')[0].slice(0, 300)}`);
  }
  console.log(`Latest seq: ${news[news.length - 1].seq}.`);
  console.log('Call artboard_wait to get the results.');
  return true;
}

(function loop() {
  if (check()) process.exit(0);
  if (Date.now() > deadline) {
    console.log('No news yet. Run this command again to keep waiting.');
    process.exit(2);
  }
  setTimeout(loop, POLL_MS);
})();
