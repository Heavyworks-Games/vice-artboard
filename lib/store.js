'use strict';

// Small file helpers for Artboard's on-disk state: atomic JSON writes that survive a crash
// mid-write (the old file stays intact until the rename), and forgiving reads.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** Blocks the thread for `ms` milliseconds (used only between short rename retries). */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Creates `dir` (and its parents) when missing. Returns `dir`. */
function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Renames `from` to `to`, retrying a few times on the transient Windows errors raised while
 * an antivirus scanner or an indexer holds the target open.
 */
function renameWithRetry(from, to, tries = 8) {
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      if (i >= tries - 1 || !RETRY_CODES.has(err.code)) throw err;
      sleepSync(15 * (i + 1));
    }
  }
}

/**
 * Writes `obj` as pretty JSON to `file` atomically: write to a unique temp file next to it,
 * fsync, then rename over the target. The parent folder is created when missing.
 */
function writeJsonAtomic(file, obj) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const data = `${JSON.stringify(obj, null, 1)}\n`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, data, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    renameWithRetry(tmp, file);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* already failing */
      }
    }
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* best effort */
    }
    throw err;
  }
}

/** Reads and parses a JSON file; returns `fallback` when it is missing or not valid JSON. */
function readJson(file, fallback = null) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return fallback;
  }
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

module.exports = { writeJsonAtomic, readJson, ensureDir, renameWithRetry, sleepSync };
