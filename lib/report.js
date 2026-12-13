'use strict';

// Short text results for the artboard_* agent tools: ids, absolute paths, sizes and counts, a
// few lines each (like Crew's tools), so the lead chat spends few tokens on bookkeeping.
// Pure functions over a Board and the service's results; backend.js only wires them.

const fs = require('fs');

function oneLine(s) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
}

function cut(s, n) {
  const t = oneLine(s);
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function fmtTok(n) {
  return Number.isFinite(n) && n > 0 ? `${n.toLocaleString('en-US')} tok` : '';
}

function fmtMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const s = Math.round(ms / 1000);
  return s >= 120 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
}

function fmtBytes(b) {
  if (!Number.isFinite(b)) return '';
  if (b >= 1024 * 1024) return `${(b / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(b / 1024))} KB`;
}

function fileBytes(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return NaN;
  }
}

const join = (parts, sep = ' · ') => parts.filter(Boolean).join(sep);

/** Absolute path of a board-relative file, or ''. */
function abs(board, rel) {
  return rel ? board.abs(rel) : '';
}

/** One line for an image node: id, size, keyed PNG + thumb paths, tokens, time. */
function imageLine(board, node) {
  if (!node) return '';
  const take = node.variant ? ` (take ${node.variant})` : '';
  const mark = node.status && node.status !== 'new' ? ` [${node.status}${node.reason ? `: ${cut(node.reason, 60)}` : ''}]` : '';
  let files;
  if (node.keyed) {
    files = `keyed ${node.keyedWidth || node.width}x${node.keyedHeight || node.height}: ${abs(board, node.keyed)}${node.thumb ? ` · thumb ${abs(board, node.thumb)}` : ''}`;
  } else {
    files = `NOT keyed (${cut(node.processError || 'no key step', 100)}) · raw ${node.width}x${node.height}: ${abs(board, node.raw)}`;
  }
  const warn = node.empty ? ' · WARNING: nothing left after keying' : '';
  return `- ${node.id}${take}${mark}: ${join([files + warn, fmtTok(node.tokens), fmtMs(node.ms)])}`;
}

/** First line of a job's error. */
function jobError(job) {
  return cut(String((job && job.error) || 'failed').split('\n')[0], 200);
}

/**
 * The lines for the events of one artboard_wait call: every generate-done with its images and
 * failures, every layers-done with its PSD and per-layer errors, every flatten-done, and job
 * failures not covered by a generate-done yet.
 */
function eventsReport(board, events) {
  const out = [];
  const coveredJobs = new Set();
  for (const e of events) {
    if (e.kind === 'generate-done') {
      const gen = board.get(e.node);
      const images = (e.images || []).map((id) => board.get(id)).filter(Boolean);
      const failed = e.failed || [];
      out.push(`${e.node}${gen && gen.round ? ` (round ${gen.round})` : ''}: ${images.length} image(s)${failed.length ? `, ${failed.length} failed` : ''}`);
      for (const img of images) out.push(imageLine(board, img));
      for (const jid of failed) {
        coveredJobs.add(jid);
        out.push(`- ${jid} failed: ${jobError(board.job(jid))}`);
      }
    } else if (e.kind === 'layers-done') {
      const parts = String(e.text || '').split(' · ');
      out.push(parts[0]);
      if (e.psd) out.push(`PSD: ${e.psd}${Number.isFinite(fileBytes(e.psd)) ? ` (${fmtBytes(fileBytes(e.psd))})` : ''}`);
      for (const p of parts.slice(1)) out.push(`- ${p}`);
      if (e.redraw && e.redraw.length) out.push(`High alignment error: ${e.redraw.join(', ')} (look at them; redraw from the Artboard pane if needed).`);
    } else if (e.kind === 'flatten-done') {
      const parts = String(e.text || '').split(' · ');
      out.push(parts[0]);
      if (e.psd) out.push(`Tone PSD: ${e.psd}${Number.isFinite(fileBytes(e.psd)) ? ` (${fmtBytes(fileBytes(e.psd))})` : ''}`);
      if (e.png) out.push(`Flat PNG: ${e.png}`);
      for (const p of parts.slice(1)) out.push(`- ${p}`);
    }
  }
  for (const e of events) {
    if (e.kind !== 'job-failed' || !e.job || coveredJobs.has(e.job)) continue;
    const later = events.some((x) => x.kind === 'generate-done' && x.seq > e.seq && x.node === e.node);
    if (!later) out.push(`- ${e.job} failed: ${jobError(board.job(e.job)) || cut(e.text, 200)}`);
  }
  return out;
}

/** Brief as one or two lines. */
function briefLine(brief) {
  if (!brief) return 'No brief yet (artboard_brief).';
  return join(
    [
      `Brief ${brief.id}: ${cut(brief.goal, 160) || '(no goal)'}`,
      brief.palette ? `palette ${cut(brief.palette, 80)}` : '',
      brief.must && brief.must.length ? `must: ${cut(brief.must.join('; '), 160)}` : '',
      brief.mustNot && brief.mustNot.length ? `must not: ${cut(brief.mustNot.join('; '), 160)}` : '',
    ],
    ' | '
  );
}

/** One line for a file Reference node: id, label, size, the board copy. */
function referenceLine(board, node) {
  const img = (node.images || [])[0] || {};
  const size = img.width && img.height ? `${img.width}x${img.height}` : '';
  const warn = node.processError ? `no thumbnail (${cut(node.processError, 80)})` : '';
  return `- ${node.id}: ${join([cut(img.label || node.title, 80), size, abs(board, img.path), warn])}`;
}

/** The lines for a Steam reference board (Artboard.steamBoard result). */
function steamLines(board, res, opened) {
  const n = res.node;
  const map = (n.sheetMap || []).map((m) => `${m.n} = ${m.name ? `${m.name} (${m.appid})` : m.appid}`);
  const out = [`Steam board ${n.id}: ${map.length} logo(s)${res.sheet ? `, sheet ${res.sheet}${opened ? `, ${opened}` : ''}` : ', no sheet'}.`];
  if (map.length) out.push(`Numbers: ${map.join(', ')}`);
  if (res.notes && res.notes.length) out.push(`Skipped / notes: ${res.notes.map((x) => cut(x, 120)).join('; ')}`);
  return out;
}

function tasteCount(board) {
  const t = board.state.taste.filter((x) => x.enabled !== false);
  return `${t.filter((x) => x.kind === 'keep').length} keep / ${t.filter((x) => x.kind === 'avoid').length} avoid`;
}

/** The board at a glance (artboard_show without arguments, artboard_open). */
function overview(board, brief, { running = 0, rounds = 2 } = {}) {
  const s = board.state;
  const out = [
    `Board "${s.name}" at ${board.dir} · ${Object.keys(s.nodes).length} node(s) · round ${board.currentRound()} · ${running} job(s) running`,
    briefLine(brief),
  ];
  const taste = s.taste.filter((x) => x.enabled !== false);
  if (taste.length) {
    out.push(`Taste memory (${tasteCount(board)}):`);
    for (const t of taste.slice(-12)) out.push(`- ${t.kind === 'keep' ? 'keep' : 'avoid'}: ${cut(t.text, 120)}`);
  }
  for (const r of s.rounds.slice(-rounds)) {
    const imgs = r.nodeIds.map((id) => board.get(id)).filter((n) => n && n.type === 'image');
    if (!imgs.length) continue;
    out.push(`Round ${r.n}: ${imgs.map((n) => `${n.id}${n.status !== 'new' ? ` (${n.status})` : ''}${n.starred ? '*' : ''}`).join(', ')}`);
  }
  return out.join('\n');
}

/** artboard_show {id}: one node's details (Artboard.details result) as text. */
function detailsText(board, d, { promptChars = 1500 } = {}) {
  const n = d.node;
  const head = [`${n.id} ${n.type} "${cut(n.title, 80)}"`, `status ${n.status}${n.reason ? ` ("${cut(n.reason, 120)}")` : ''}`];
  if (n.starred) head.push('starred');
  if (n.round) head.push(`round ${n.round}`);
  if (n.variant) head.push(`take ${n.variant}`);
  if (n.mode && n.type !== 'image') head.push(`mode ${n.mode}`);
  if (n.keyColor) head.push(`key ${n.keyColor}`);
  if (n.width && n.height) head.push(`${n.width}x${n.height}`);
  const out = [join(head)];
  if (n.type === 'brief') out.push(briefLine(n));
  if (n.type === 'generate' && n.prompt) out.push(`Prompt: ${cut(n.prompt, 400)}`);
  const files = Object.entries(d.files || {})
    .filter(([, v]) => typeof v === 'string')
    .map(([k, v]) => `${k} ${v}`);
  if (files.length) out.push(`Files: ${files.join('; ')}`);
  if (d.files && Array.isArray(d.files.images) && d.files.images.length) out.push(`Images: ${d.files.images.join('; ')}`);
  if (d.files && Array.isArray(d.files.exported) && d.files.exported.length) out.push(`Exported: ${d.files.exported.join('; ')}`);
  if (n.type === 'reference' && Array.isArray(n.sheetMap) && n.sheetMap.length) out.push(`Sheet numbers: ${n.sheetMap.map((m) => `${m.n} = ${m.name || m.appid}`).join(', ')}`);
  if (n.type === 'sheet' && Array.isArray(n.numbers)) out.push(`Numbers: ${n.numbers.map((m) => `${m.n} = ${m.id}`).join(', ')}`);
  if (n.type === 'layers') {
    if (Array.isArray(n.report) && n.report.length) {
      out.push('Layers (bottom to top):');
      for (const r of n.report) out.push(`- ${r.name}${r.group ? ` [${r.group}]` : ''}: ${r.missing ? `missing (${cut(r.reason, 80)})` : `${r.method} err ${r.error == null ? 'n/a' : r.error}${r.redraw ? ' redraw?' : ''}`}`);
    } else if (Array.isArray(n.elements)) {
      out.push(`Elements: ${n.elements.map((e) => `${e.name} (${e.status})`).join(', ')}`);
    }
  }
  if (d.refs && d.refs.length) out.push(`Refs: ${d.refs.map((r) => (r.id ? `${r.id} (${r.type})` : r.file)).join(', ')}`);
  if (d.parents && d.parents.length) out.push(`From: ${d.parents.map((p) => `${p.id} (${p.type})`).join(', ')}`);
  if (d.children && d.children.length) out.push(`Children: ${d.children.map((c) => `${c.id} (${c.type}${c.status ? `, ${c.status}` : ''})`).join(', ')}`);
  if (Array.isArray(n.notes) && n.notes.length) out.push(`Notes: ${n.notes.map((x) => cut(x.text || x, 120)).join(' | ')}`);
  if (n.processError) out.push(`Processing error: ${cut(n.processError, 200)}`);
  if (n.error) out.push(`Error: ${cut(n.error, 200)}`);
  if (d.jobs && d.jobs.length) {
    out.push(`Jobs: ${d.jobs.map((j) => join([`${j.id} ${j.status}`, j.provider, fmtTok(j.tokens), fmtMs(j.ms), j.error ? cut(j.error, 80) : ''], ' ')).join('; ')}`);
  }
  if (d.promptSent) {
    const p = d.promptSent.trim();
    out.push(`Prompt sent${p.length > promptChars ? ` (first ${promptChars} of ${p.length} chars)` : ''}:\n${p.slice(0, promptChars)}`);
  }
  return out.join('\n');
}

module.exports = { oneLine, cut, fmtTok, fmtMs, fmtBytes, fileBytes, imageLine, eventsReport, briefLine, referenceLine, steamLines, tasteCount, overview, detailsText };
