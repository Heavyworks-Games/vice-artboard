'use strict';
// Artboard tab, the side panel (inspector): the selected node's details (api('details')): the
// prompt actually sent, references, jobs with their log tail, tokens and duration, and buttons
// that run jobs without Claude tokens (mark, branch, layers -> PSD, transforms, export, rerun,
// retry, cancel). With nothing selected it shows the board panel: brief editor, a new Generate
// form, references (files, clipboard screenshot, Steam board) and the taste memory list.
// Loaded after graph.js and before app.js: top-level code must not touch S.

const INS = {
  key: '', // signature of what is shown (the panel is rebuilt only when it changes)
  panel: '', // 'board' | 'multi' | node id: the scroll position is kept while it stays the same
  dirty: false, // a rebuild was skipped while the user was typing in the panel
  tab: 'board', // board panel tab: board | refs | taste
  detailsId: null,
  detailsSig: '',
  details: null,
  detailsVer: 0,
  seq: 0,
  poll: null,
};
/** Values typed into panel forms but not sent yet, so a rebuild does not lose them. */
const DRAFTS = new Map();
const INS_W = 'artboard.panelWidth';
const INS_OFF = 'artboard.panelHidden';
const BRANCH_MODES = [
  { value: 'refine', label: 'Refine: same design, fix what the note says' },
  { value: 'recolor', label: 'Recolor only: keep the drawing, change colours' },
  { value: 'restyle', label: 'Restyle: same idea in another style' },
  { value: 'variants', label: 'New variants: this image as the reference' },
];
const KEY_OPTIONS = [
  { value: '', label: 'Auto (green unless the art uses green)' },
  { value: 'green', label: 'Green #00FF00' },
  { value: 'magenta', label: 'Magenta #FF00FF' },
];
const ACTIVE = new Set(['running', 'queued']);

const baseName = (p) => String(p || '').split(/[\\/]/).pop();
const nodeById = (id) => (S.view && id ? S.view.nodes.find((n) => n.id === id) : null) || null;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const fmtNum = (x, d = 2) => (Number.isFinite(Number(x)) ? Number(x).toFixed(d) : '—');

// ================================================================ small builders

function sec(title, ...kids) {
  return h('div', { class: 'sec' }, title ? h('h3', {}, title) : null, ...kids);
}

/** A button that runs an async action once at a time (disabled while it runs). */
function actBtn(label, fn, o = {}) {
  const b = h('button', { class: `btn ${o.cls || ''}`.trim(), title: o.title || null, disabled: !!o.disabled }, label);
  b.onclick = async (e) => {
    e.stopPropagation();
    if (b.disabled) return;
    b.disabled = true;
    if (o.busy) b.textContent = o.busy;
    try {
      await fn();
    } finally {
      b.disabled = false;
      b.textContent = label;
    }
  };
  return b;
}

/** A link-like chip that selects a node on the board. */
function nodeLink(id, label) {
  const n = nodeById(id);
  if (!n) return h('span', { class: 'mute' }, label || id);
  return h('button', { class: 'linkbtn', title: n.title || id, onclick: () => selectNode(id) }, label || id);
}

function draft(k, init) {
  const key = `${S.dir}|${k}`;
  const cur = DRAFTS.get(key);
  if (cur && cur._dirty) return cur;
  const d = typeof init === 'function' ? init() : { ...init };
  DRAFTS.set(key, d);
  return d;
}
const dropDraft = (k) => DRAFTS.delete(`${S.dir}|${k}`);

/** Binds a form element to a draft field. */
function bindField(d, name, el) {
  el.value = d[name] == null ? '' : String(d[name]);
  const save = () => {
    d[name] = el.value;
    d._dirty = true;
  };
  el.addEventListener('input', save);
  el.addEventListener('change', save);
  return el;
}
const fInput = (d, name, attrs) => bindField(d, name, h('input', { type: 'text', ...(attrs || {}) }));
const fArea = (d, name, attrs) => bindField(d, name, h('textarea', attrs || {}));
const fSelect = (d, name, options) => bindField(d, name, h('select', {}, ...options.map((o) => h('option', { value: o.value }, o.label))));
const field = (label, el) => h('div', { class: 'field' }, h('label', {}, label), el);
const lines = (s) => String(s || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);

/** Reloads the board view now (the pushed one comes ~250 ms later), then selects a node. */
async function focusNode(id) {
  const v = await api('view', S.dir).catch(() => null);
  if (v && v.dir === S.dir) S.view = v;
  selectNode(id);
}

async function confirmBox(title, okLabel) {
  return (await ask(title, [], okLabel)) != null;
}

/** Export one or more nodes; the backend asks for the folder (null = cancelled). */
async function exportNodes(ids, format) {
  const res = await act('export', S.dir, ids, format);
  if (!res) return;
  openModal(
    h('h2', {}, `Exported ${plural(res.files.length, `${format.toUpperCase()} file`)}`),
    h('div', { class: 'box mono' }, res.dir),
    h('div', { class: 'files', style: 'margin-top:8px' }, ...res.files.map((f) => h('div', {}, baseName(f.file)))),
    h('div', { class: 'foot' }, h('button', { class: 'btn', onclick: () => api('openFolder', res.dir).catch((err) => alertBox(err)) }, 'Open folder'), h('button', { class: 'btn primary', onclick: closeModal }, 'OK'))
  );
}

function exportRow(ids, formats) {
  return h('div', { class: 'btnrow' }, ...formats.map((f) => actBtn(`Export ${f.toUpperCase()}`, () => exportNodes(ids, f), { cls: 'small', title: `Copy the ${f.toUpperCase()} into a folder you pick` })));
}

function removeBtn(n) {
  return actBtn(
    'Remove',
    async () => {
      if (!(await confirmBox(`Remove ${n.id}${n.title && n.title !== n.id ? ` (${n.title})` : ''} from the board?`, 'Remove'))) return;
      if ((await act('removeNode', S.dir, n.id)) !== undefined) selectNode(null);
    },
    { cls: 'small ghost danger', title: 'Remove this node (running jobs are cancelled)' }
  );
}

// ================================================================ shared detail sections

function picBox(p, onclick, label) {
  return h('div', { class: `ins-pic${p ? '' : ' empty'}`, title: p ? 'Click: show big' : '', onclick: p ? onclick : null }, p ? thumbImg(S.dir, p, 'pic') : h('span', {}, label || 'no picture yet'));
}

function statsRow(d) {
  if (!d || (d.tokens == null && d.ms == null && !(d.jobs || []).length)) return null;
  const jobs = d.jobs || [];
  const attempts = jobs.reduce((n, j) => Math.max(n, j.attempt || 0), 0);
  return h(
    'div',
    { class: 'grid3' },
    h('div', { class: 'stat' }, h('b', {}, d.tokens == null ? '—' : fmtTok(d.tokens)), h('span', {}, 'Codex tokens')),
    h('div', { class: 'stat' }, h('b', {}, d.ms == null ? '—' : fmtMs(d.ms)), h('span', {}, 'duration')),
    h('div', { class: 'stat' }, h('b', {}, String(jobs.length)), h('span', {}, attempts > 1 ? `jobs · ${attempts} tries` : 'jobs'))
  );
}

function promptSec(d) {
  if (!d || !d.promptSent) return null;
  return sec(
    'Prompt sent',
    h('div', { class: 'box mono prompt' }, d.promptSent),
    h('div', { class: 'btnrow' }, h('button', { class: 'btn small ghost', onclick: () => navigator.clipboard.writeText(d.promptSent) }, 'Copy prompt'))
  );
}

function refsSec(d) {
  const refs = (d && d.refs) || [];
  if (!refs.length) return null;
  return sec(
    `References (${refs.length}, attached in this order)`,
    h(
      'div',
      { class: 'refs' },
      ...refs.map((r, i) => {
        const rn = r.id ? nodeById(r.id) : null;
        const p = (rn && (rn.thumb || rn.keyed || rn.file)) || r.file;
        return h(
          'button',
          { class: 'ref', title: r.title || r.file || '', onclick: () => (rn ? selectNode(rn.id) : r.file ? showPreview(S.dir, r.file, r.label || baseName(r.file)) : null) },
          h('div', { class: 'ref-pic' }, p ? thumbImg(S.dir, p) : h('span', {}, '?')),
          h('span', { class: 'ref-cap' }, `${i + 1}. ${r.id || r.label || baseName(r.file)}`)
        );
      })
    )
  );
}

function jobRow(j) {
  const st = j.status || 'queued';
  const cls = st === 'done' ? 'good' : st === 'failed' ? 'bad' : st === 'interrupted' ? 'warn' : st === 'running' ? 'run' : 'wait';
  const acts = [];
  if (st === 'failed' || st === 'interrupted') acts.push(actBtn('Retry', () => act('retry', S.dir, j.id), { cls: 'small' }));
  if (ACTIVE.has(st)) acts.push(actBtn('Cancel', () => act('cancel', S.dir, j.id), { cls: 'small ghost' }));
  const log = j.log || [];
  return h(
    'div',
    { class: 'job' },
    h(
      'div',
      { class: 'job-hd' },
      h('span', { class: 'mono' }, j.id),
      j.variant ? h('span', { class: 'mute' }, `v${j.variant}${j.of ? `/${j.of}` : ''}`) : null,
      h('span', { class: `badge ${cls}` }, st),
      j.attempt > 1 ? h('span', { class: 'mute' }, `try ${j.attempt}`) : null,
      h('span', { class: 'grow' }),
      j.tokens != null ? h('span', { class: 'mute' }, `${fmtTok(j.tokens)} tok`) : null,
      j.ms != null ? h('span', { class: 'mute' }, fmtMs(j.ms)) : null,
      ...acts
    ),
    j.error ? h('div', { class: 'box err small' }, j.error) : null,
    j.recovered ? h('div', { class: 'hint' }, 'Codex did not save the file; the picture was recovered from its generated_images folder.') : null,
    log.length
      ? h('details', { class: 'job-log', open: ACTIVE.has(st) || st === 'failed' ? true : null }, h('summary', {}, `Log (last ${log.length} lines)`), h('div', { class: 'log' }, ...log.map((l) => h('div', { class: /error|fail|denied|panic/i.test(l) ? 'error' : 'out' }, l))))
      : null
  );
}

function jobsSec(d) {
  const jobs = (d && d.jobs) || [];
  if (!jobs.length) return null;
  return sec(`Jobs (${jobs.length})`, h('div', { class: 'jobs' }, ...jobs.map(jobRow)));
}

function lineageSec(d) {
  if (!d) return null;
  const ps = d.parents || [];
  const cs = d.children || [];
  if (!ps.length && !cs.length) return null;
  return sec(
    'Lineage',
    ps.length ? h('div', { class: 'chips' }, h('span', { class: 'mute' }, 'from'), ...ps.map((p) => nodeLink(p.id))) : null,
    cs.length ? h('div', { class: 'chips' }, h('span', { class: 'mute' }, 'to'), ...cs.map((c) => nodeLink(c.id))) : null
  );
}

function filesSec(d) {
  const files = (d && d.files) || {};
  const rows = [];
  for (const [k, v] of Object.entries(files)) {
    for (const p of Array.isArray(v) ? v : [v]) {
      if (!p) continue;
      rows.push(h('div', { class: 'file-row' }, h('span', { class: 'mute' }, k), h('span', { class: 'mono path', title: p }, p), h('button', { class: 'btn small ghost', title: 'Open with the default app', onclick: () => api('openFolder', p).catch((err) => alertBox(err)) }, 'Open')));
    }
  }
  return rows.length ? h('details', { class: 'sec files-sec' }, h('summary', {}, `Files (${rows.length})`), ...rows) : null;
}

function detailsSecs(d) {
  if (!d) return [h('div', { class: 'hint' }, 'Loading details…')];
  if (d.error) return [h('div', { class: 'box err' }, d.error)];
  return [statsRow(d), promptSec(d), refsSec(d), jobsSec(d), lineageSec(d), filesSec(d)];
}

// ================================================================ node panels

function imagePanel(n, d) {
  const marks = [];
  if (n.reason) marks.push(h('div', { class: `box ${n.status === 'rejected' ? 'err' : n.status === 'liked' ? 'good' : ''}` }, n.reason));
  const notes = n.notes || [];
  const b = draft(`branch:${n.id}`, { mode: 'refine', instruction: '', variants: '2' });
  const modeSel = fSelect(b, 'mode', BRANCH_MODES);
  const count = fInput(b, 'variants', { type: 'number', min: 1, max: 4 });
  modeSel.addEventListener('change', () => {
    if (!b._countSet) count.value = b.variants = modeSel.value === 'variants' ? '4' : '2';
  });
  count.addEventListener('input', () => (b._countSet = true));
  const branchForm = h(
    'div',
    { class: 'cardform' },
    field('Mode', modeSel),
    field('Instruction (what to change; may be empty for new variants)', fArea(b, 'instruction', { placeholder: 'e.g. less glossy, thicker outline, darker navy' })),
    h(
      'div',
      { class: 'row end' },
      h('label', { class: 'mute' }, 'Variants (1-4)'),
      count,
      actBtn(
        'Branch',
        async () => {
          const res = await act('branch', S.dir, n.id, { mode: b.mode || 'refine', instruction: (b.instruction || '').trim(), variants: Math.max(1, Math.min(4, Number(b.variants) || 2)) });
          if (!res) return;
          dropDraft(`branch:${n.id}`);
          await focusNode(res.node.id);
        },
        { cls: 'primary small', busy: 'Starting…' }
      )
    )
  );
  const info = [n.variant ? `variant ${n.variant}` : '', n.keyedWidth ? `${n.keyedWidth}×${n.keyedHeight} keyed` : '', n.keyColor ? `key ${n.keyColor}` : '', Number.isInteger(n.round) ? `round ${n.round}` : ''].filter(Boolean).join(' · ');
  const body = [
    picBox(n.keyed || n.raw || n.thumb, () => openNode(n.id)),
    info ? h('div', { class: 'hint center' }, info) : null,
    n.processError ? h('div', { class: 'box warn' }, `Not keyed: ${n.processError}`) : null,
    n.empty ? h('div', { class: 'box warn' }, 'Keying left nothing: the picture may use the key colour.') : null,
    marks.length || notes.length ? sec('Marks and notes', ...marks, ...notes.map((x) => h('div', { class: 'note' }, h('span', {}, x.text), x.at ? h('span', { class: 'mute' }, ago(x.at)) : null))) : null,
    sec('Branch from here', branchForm),
    sec(
      'Make',
      h(
        'div',
        { class: 'btnrow' },
        h('button', { class: 'btn small', title: 'Codex draws each element alone; they are keyed, aligned and stacked into a layered PSD', onclick: () => layersDialog(n) }, 'Layers → PSD…'),
        actBtn('Vectorize', async () => {
          const res = await act('transform', S.dir, n.id, { op: 'vectorize' });
          if (res) await focusNode(res.node.id);
        }, { cls: 'small', busy: 'Vectorizing…', title: 'Trace the keyed image into an SVG (vtracer)' }),
        actBtn('Re-key…', () => rekeyDialog(n), { cls: 'small', title: 'Key the raw image again with another colour' }),
        flattenBtn(n),
        actBtn('Resize…', () => resizeDialog(n), { cls: 'small' })
      ),
      exportRow([n.id], ['png', 'psd', 'svg'])
    ),
    ...detailsSecs(d),
  ];
  const liked = n.status === 'liked';
  const rejected = n.status === 'rejected';
  const actions = [
    actBtn(liked ? '♥ Liked' : '♥ Like', async () => {
      const v = await ask(`Like ${n.id}`, [{ name: 'reason', label: 'What works? (becomes a “keep doing” line for later prompts; may be empty)', type: 'textarea', value: liked ? n.reason || '' : '' }], 'Like');
      if (v) await act('mark', S.dir, n.id, { status: 'liked', reason: v.reason.trim() });
    }, { cls: `small${liked ? ' on' : ''}` }),
    actBtn(rejected ? '✕ Rejected' : '✕ Reject', async () => {
      const v = await ask(`Reject ${n.id}`, [{ name: 'reason', label: 'Why? (becomes an “avoid” line, e.g. “too toony, candy colours”)', type: 'textarea', value: rejected ? n.reason || '' : '' }], 'Reject');
      if (v) await act('mark', S.dir, n.id, { status: 'rejected', reason: v.reason.trim() });
    }, { cls: `small${rejected ? ' on bad' : ''}` }),
    liked || rejected ? actBtn('Clear mark', () => act('mark', S.dir, n.id, { status: 'none' }), { cls: 'small ghost' }) : null,
    actBtn(n.starred ? '★ Starred' : '☆ Star', () => act('mark', S.dir, n.id, { starred: !n.starred }), { cls: `small${n.starred ? ' on' : ''}` }),
    actBtn('Note…', async () => {
      const v = await ask(`Note on ${n.id}`, [{ name: 'note', label: 'Note', type: 'textarea' }], 'Add note');
      if (v && v.note.trim()) await act('mark', S.dir, n.id, { note: v.note.trim() });
    }, { cls: 'small' }),
    h('span', { class: 'grow' }),
    removeBtn(n),
  ];
  return { body, actions };
}

function generatePanel(n, d, jobs) {
  const full = d && d.node ? d.node : n;
  const imgs = S.view.nodes.filter((x) => x.type === 'image' && x.generateId === n.id);
  const retry = jobs.filter((j) => j.status === 'failed' || j.status === 'interrupted');
  const active = jobs.filter((j) => ACTIVE.has(j.status));
  const info = [full.mode || 'new', `${full.variants || 1} variant${full.variants === 1 ? '' : 's'}`, `key ${full.keyColor || 'auto'}`, full.kind || '', full.aspect || '', full.provider || ''].filter(Boolean).join(' · ');
  const body = [
    h('div', { class: 'hint' }, info),
    full.parentId ? h('div', { class: 'chips' }, h('span', { class: 'mute' }, 'branched from'), nodeLink(full.parentId)) : null,
    sec('Prompt', h('div', { class: 'box' }, full.prompt || '(no prompt: new variants of the reference)')),
    imgs.length
      ? sec(
          `Results (${imgs.length})`,
          h('div', { class: 'refs' }, ...imgs.map((x) => h('button', { class: `ref m-${x.status || 'new'}`, title: x.reason || x.id, onclick: () => selectNode(x.id) }, h('div', { class: 'ref-pic' }, thumbImg(S.dir, x.thumb || x.keyed || x.raw)), h('span', { class: 'ref-cap' }, `${x.id}${x.status === 'liked' ? ' ♥' : x.status === 'rejected' ? ' ✕' : ''}${x.starred ? ' ★' : ''}`))))
        )
      : null,
    ...detailsSecs(d),
  ];
  const actions = [
    actBtn(`${full.variants || 4} more variants`, async () => {
      const res = await act('rerun', S.dir, n.id);
      if (res) await focusNode(res.node.id);
    }, { cls: 'small primary', title: 'Run this generate again with the same prompt and references (a new round)' }),
    retry.length ? actBtn(`Retry ${retry.length} failed`, async () => {
      for (const j of retry) if ((await act('retry', S.dir, j.id)) === undefined) break;
    }, { cls: 'small' }) : null,
    active.length ? actBtn('Cancel', () => act('cancelNode', S.dir, n.id), { cls: 'small', title: `Stop ${plural(active.length, 'running or queued job')}` }) : null,
    h('span', { class: 'grow' }),
    removeBtn(n),
  ];
  return { body, actions };
}

function layersPanel(n, d, jobs) {
  const els = n.elements || [];
  const report = n.report || [];
  const running = jobs.some((j) => ACTIVE.has(j.status)) || n.status === 'running';
  const elRows = els.map((e, i) => {
    const st = e.status || 'queued';
    const cls = st === 'done' ? 'good' : st === 'failed' ? 'bad' : st === 'running' ? 'run' : 'wait';
    return h(
      'div',
      { class: 'layer-row' },
      h('span', { class: 'mute' }, String(i + 1)),
      h('div', { class: 'layer-pic' }, e.thumb ? thumbImg(S.dir, e.thumb) : null),
      h('div', { class: 'layer-txt' }, h('b', {}, e.name), e.group ? h('span', { class: 'mute' }, ` · ${e.group}`) : null, e.error ? h('div', { class: 'bad small' }, e.error) : null),
      h('span', { class: `badge ${cls}` }, st),
      actBtn('Redraw', async () => {
        await act('redrawLayer', S.dir, n.id, e.name);
      }, { cls: 'small', disabled: ACTIVE.has(st), title: 'Ask Codex to draw this element again; the PSD is rebuilt after' })
    );
  });
  const rep = report.length
    ? h(
        'table',
        { class: 'report' },
        h('tr', {}, h('th', {}, 'Layer'), h('th', {}, 'Method'), h('th', {}, 'Error'), h('th', {}, 'Scale')),
        ...report.map((r) =>
          r.missing
            ? h('tr', { class: 'bad' }, h('td', {}, r.name || r.missing), h('td', { colspan: '3' }, `missing: ${r.reason || ''}`))
            : h('tr', { class: r.redraw ? 'warn' : '' }, h('td', {}, `${r.name}${r.group ? ` (${r.group})` : ''}`), h('td', {}, r.method || ''), h('td', {}, fmtNum(r.error)), h('td', {}, fmtNum(r.scale)))
        )
      )
    : null;
  const redraw = report.filter((r) => r.redraw).map((r) => r.name);
  const body = [
    picBox(n.composite || n.thumb, () => openNode(n.id), running ? 'drawing layers…' : 'no PSD yet'),
    n.imageId ? h('div', { class: 'chips' }, h('span', { class: 'mute' }, 'from'), nodeLink(n.imageId), n.keyColor ? h('span', { class: 'mute' }, `key ${n.keyColor}`) : null) : null,
    n.partial ? h('div', { class: 'box warn' }, 'The PSD is partial: some layers are missing.') : null,
    n.flatten ? h('div', { class: 'hint' }, `Each PSD build is also flattened into a tone PSD (K ${n.flatten.k}, merge ${n.flatten.merge} dE, ×${n.flatten.scale}).`) : null,
    redraw.length ? h('div', { class: 'box warn' }, `Badly aligned, worth a redraw: ${redraw.join(', ')}`) : null,
    sec(`Elements, bottom to top (${els.length})`, h('div', { class: 'layers' }, ...elRows)),
    rep ? sec('Alignment report (error: lower is better)', rep) : null,
    ...detailsSecs(d),
  ];
  const actions = [
    actBtn('Rebuild PSD', () => act('rebuildLayers', S.dir, n.id), { cls: 'small', busy: 'Building…', disabled: running, title: 'Key, align and stack the drawings again' }),
    n.psd ? flattenBtn(n, running) : null,
    n.psd ? actBtn('Export PSD', () => exportNodes([n.id], 'psd'), { cls: 'small primary' }) : null,
    n.composite ? actBtn('Export PNG', () => exportNodes([n.id], 'png'), { cls: 'small' }) : null,
    h('span', { class: 'grow' }),
    removeBtn(n),
  ];
  return { body, actions };
}

function sheetPanel(n, d) {
  const body = [
    picBox(n.thumb || n.file, () => openNode(n.id)),
    sec('Numbers', h('div', { class: 'chips' }, ...(n.numbers || []).map((x) => h('span', { class: 'num' }, h('b', {}, String(x.n)), ' ', nodeLink(x.id))))),
    (n.missing || []).length ? h('div', { class: 'box warn' }, `Missing: ${n.missing.join(', ')}`) : null,
    ...detailsSecs(d),
  ];
  const actions = [n.file ? h('button', { class: 'btn small primary', onclick: () => openNode(n.id) }, 'Show big') : null, n.file ? actBtn('Export PNG', () => exportNodes([n.id], 'png'), { cls: 'small' }) : null, h('span', { class: 'grow' }), removeBtn(n)];
  return { body, actions };
}

function referencePanel(n, d) {
  const imgs = n.images || [];
  const body = [
    n.sheet ? picBox(n.sheet, () => showPreview(S.dir, n.sheet, n.title || n.id)) : null,
    n.processError ? h('div', { class: 'box warn' }, n.processError) : null,
    (n.notes || []).length ? h('div', { class: 'box warn' }, (Array.isArray(n.notes) ? n.notes : [n.notes]).map((x) => (typeof x === 'string' ? x : x.text)).join('\n')) : null,
    (n.sheetMap || []).length ? sec('Sheet numbers', h('div', { class: 'files' }, ...n.sheetMap.map((m) => h('div', {}, `${m.n}. ${m.name || ''}${m.appid ? ` (${m.appid})` : ''}`)))) : null,
    sec(
      `Images (${imgs.length})`,
      h('div', { class: 'refs' }, ...imgs.map((im, i) => h('button', { class: 'ref', title: im.original || im.path, onclick: () => showPreview(S.dir, im.path, im.label || im.name || baseName(im.path)) }, h('div', { class: 'ref-pic' }, thumbImg(S.dir, im.thumb || im.path)), h('span', { class: 'ref-cap' }, im.label || im.name || `${i + 1}. ${baseName(im.original || im.path)}`))))
    ),
    lineageSec(d),
  ];
  const actions = [
    h('button', {
      class: 'btn small primary',
      title: 'Open the New generate form with this reference attached',
      onclick: () => {
        const g = draft('generate', genInit);
        g.refs = [...new Set([...(g.refs || []), n.id])];
        g._dirty = true;
        INS.tab = 'board';
        selectNode(null);
      },
    }, 'Generate from this'),
    h('span', { class: 'grow' }),
    removeBtn(n),
  ];
  return { body, actions };
}

function briefPanel(n) {
  const active = S.view.briefId === n.id;
  return {
    body: [active ? h('div', { class: 'hint' }, 'The active brief: every new Generate uses it.') : h('div', { class: 'box warn' }, 'Not the active brief: new Generates use another one.'), briefEditor(n)],
    actions: [active ? null : actBtn('Make active', () => act('brief', S.dir, { id: n.id }), { cls: 'small primary' }), h('span', { class: 'grow' }), removeBtn(n)],
  };
}

function transformPanel(n, d) {
  if (n.op === 'flatten') return flattenPanel(n, d);
  const body = [
    n.file ? picBox(n.thumb || n.file, () => openNode(n.id)) : h('div', { class: 'ins-pic empty' }, h('span', {}, n.svg ? 'SVG (open it with the button below)' : 'no output')),
    h('div', { class: 'chips' }, h('span', { class: 'mode' }, n.op || 'transform'), n.sourceId ? h('span', { class: 'mute' }, 'from') : null, n.sourceId ? nodeLink(n.sourceId) : null, n.width ? h('span', { class: 'mute' }, `${n.width}×${n.height}`) : null),
    n.params && Object.keys(n.params).length ? sec('Settings', h('div', { class: 'box mono' }, JSON.stringify(n.params, null, 1))) : null,
    ...detailsSecs(d),
  ];
  const svgAbs = d && d.files && d.files.svg;
  const actions = [
    n.file ? actBtn('Export PNG', () => exportNodes([n.id], 'png'), { cls: 'small primary' }) : null,
    n.svg ? actBtn('Export SVG', () => exportNodes([n.id], 'svg'), { cls: 'small primary' }) : null,
    svgAbs ? h('button', { class: 'btn small', onclick: () => api('openFolder', svgAbs).catch((err) => alertBox(err)) }, 'Open SVG') : null,
    n.file && n.status === 'done' ? flattenBtn(n) : null,
    h('span', { class: 'grow' }),
    removeBtn(n),
  ];
  return { body, actions };
}

/** One swatch per tone: the exact colour, its layer name and pixel count. */
function toneChips(tones) {
  return h('div', { class: 'tones' }, ...(tones || []).map((t) => h('span', { class: 'tone', title: `${t.name} · ${t.pixels} px` }, h('i', { style: `background:${t.hex}` }), t.hex)));
}

function flattenPanel(n, d) {
  const running = n.status === 'running' || n.status === 'queued';
  const p = n.progress;
  const pct = p && p.total ? Math.round((100 * p.done) / p.total) : 0;
  const layers = n.layers || [];
  const body = [
    running ? h('div', { class: 'ins-pic empty' }, h('span', {}, 'flattening tones…')) : n.file ? picBox(n.thumb || n.file, () => openNode(n.id)) : h('div', { class: 'ins-pic empty' }, h('span', {}, 'no output')),
    h('div', { class: 'chips' }, h('span', { class: 'mode' }, 'flatten tones'), n.sourceId ? h('span', { class: 'mute' }, 'from') : null, n.sourceId ? nodeLink(n.sourceId) : null, n.width ? h('span', { class: 'mute' }, `${n.width}×${n.height}`) : null),
    running && p ? h('div', { class: 'progress' }, h('div', { class: 'bar' }, h('i', { style: `width:${pct}%` })), h('div', { class: 'hint' }, `${pct}% · ${p.text || ''}`)) : null,
    n.status === 'failed' || n.status === 'interrupted' ? h('div', { class: 'box warn' }, n.error || n.status) : null,
    n.params ? h('div', { class: 'hint' }, `K ${n.params.k} · merge ${n.params.merge} dE · ×${n.params.scale} · specks under ${n.params.speck} px folded`) : null,
    n.status === 'done'
      ? h('div', { class: 'hint' }, `${plural(n.tones || 0, 'flat tone layer')}${n.colors != null && n.colors > (n.tones || 0) ? ` · ${n.colors} colours in the flat PNG (the extra ones are soft edges and overlaps)` : ''}. Each face is one exact colour: Magic Wand at tolerance 0 selects it in one click.`)
      : null,
    ...layers.map((l) => sec(`${l.name}${l.group ? ` (${l.group})` : ''}: ${plural(l.colors || 0, 'tone')}`, toneChips(l.tones))),
    ...detailsSecs(d),
  ];
  const actions = [
    n.psd && n.status === 'done' ? actBtn('Export PSD', () => exportNodes([n.id], 'psd'), { cls: 'small primary' }) : null,
    n.file && n.status === 'done' ? actBtn('Export PNG', () => exportNodes([n.id], 'png'), { cls: 'small' }) : null,
    running ? actBtn('Cancel', () => act('cancelNode', S.dir, n.id), { cls: 'small' }) : null,
    !running && n.status !== 'done' ? actBtn('Run again', () => act('rerunFlatten', S.dir, n.id), { cls: 'small primary' }) : null,
    h('span', { class: 'grow' }),
    removeBtn(n),
  ];
  return { body, actions };
}

function exportPanel(n) {
  const files = n.files || [];
  return {
    body: [h('div', { class: 'box mono' }, n.dir || ''), sec(plural(files.length, 'file'), h('div', { class: 'files' }, ...files.map((f) => h('div', { title: typeof f === 'string' ? f : f.file }, baseName(typeof f === 'string' ? f : f.file)))))],
    actions: [n.dir ? h('button', { class: 'btn small primary', onclick: () => api('openFolder', n.dir).catch((err) => alertBox(err)) }, 'Open folder') : null, h('span', { class: 'grow' }), removeBtn(n)],
  };
}

// ================================================================ dialogs (modal forms)

/** Runs an api call from inside a modal: its error shows in the modal, which stays open. */
async function inModal(errBox, call) {
  errBox.hidden = true;
  try {
    return await call();
  } catch (err) {
    errBox.textContent = cleanErr(err);
    errBox.hidden = false;
    return undefined;
  }
}

/** The element list for Layers -> PSD: name + group (+ a description), bottom to top. */
function layersDialog(img) {
  const prev = S.view.nodes.filter((x) => x.type === 'layers' && x.imageId === img.id).pop();
  const rows = prev && (prev.elements || []).length ? prev.elements.map((e) => ({ name: e.name || '', group: e.group || '', description: e.description || '' })) : [{ name: '', group: '', description: '' }];
  let keyColor = '';
  const list = h('div', { class: 'el-list' });
  const err = h('div', { class: 'box err', hidden: true });
  const draw = () =>
    put(
      list,
      h('div', { class: 'el-row head' }, h('span', {}, '#'), h('span', {}, 'Element (drawn alone, complete)'), h('span', {}, 'Group'), h('span', {}, 'Description (optional)'), h('span', {})),
      ...rows.map((r, i) => {
        const inp = (k, ph) => {
          const el = h('input', { type: 'text', value: r[k], placeholder: ph });
          el.addEventListener('input', () => (r[k] = el.value));
          return el;
        };
        const move = (to) => () => {
          if (to < 0 || to >= rows.length) return;
          rows.splice(to, 0, rows.splice(i, 1)[0]);
          draw();
        };
        return h(
          'div',
          { class: 'el-row' },
          h('span', { class: 'mute' }, String(i + 1)),
          inp('name', i === 0 ? 'e.g. background badge' : 'e.g. title text'),
          inp('group', 'e.g. Emblem'),
          inp('description', 'what exactly it is'),
          h('span', { class: 'el-btns' }, h('button', { class: 'btn small ghost', title: 'Down (drawn earlier)', onclick: move(i - 1) }, '↑'), h('button', { class: 'btn small ghost', title: 'Up (drawn later)', onclick: move(i + 1) }, '↓'), h('button', { class: 'btn small ghost danger', title: 'Remove', onclick: () => (rows.splice(i, 1), rows.length || rows.push({ name: '', group: '', description: '' }), draw()) }, '✕'))
        );
      })
    );
  draw();
  const flat = { on: false, k: 16, merge: 9, scale: 2 };
  const flatNum = (k, min, max) => {
    const el = h('input', { type: 'number', value: flat[k], min, max });
    el.addEventListener('input', () => (flat[k] = el.value));
    return el;
  };
  const flatBox = h('input', { type: 'checkbox' });
  flatBox.addEventListener('change', () => (flat.on = flatBox.checked));
  const flatRow = h(
    'div',
    { class: 'field' },
    h('label', { class: 'check' }, flatBox, ' Also flatten tones (a second PSD: noise cleaned, one layer per flat colour, for retouching)'),
    h('div', { class: 'btnrow' }, h('span', { class: 'mute' }, 'K'), flatNum('k', 2, 32), h('span', { class: 'mute' }, 'merge ΔE'), flatNum('merge', 0, 50), h('span', { class: 'mute' }, 'scale'), flatNum('scale', 1, 4))
  );
  const keySel = h('select', { onchange: (e) => (keyColor = e.target.value) }, h('option', { value: '' }, 'Auto (magenta unless the art is pink/purple)'), h('option', { value: 'magenta' }, 'Magenta #FF00FF'), h('option', { value: 'green' }, 'Green #00FF00'));
  const start = h('button', { class: 'btn primary' }, 'Start layers');
  start.onclick = async () => {
    const elements = rows.filter((r) => r.name.trim()).map((r) => ({ name: r.name.trim(), group: r.group.trim() || undefined, description: r.description.trim() || undefined }));
    if (!elements.length) {
      err.textContent = 'Add at least one element.';
      err.hidden = false;
      return;
    }
    start.disabled = true;
    const o = {};
    if (keyColor) o.keyColor = keyColor;
    if (flat.on) o.flatten = flattenOpts(flat);
    const res = await inModal(err, () => api('layers', S.dir, img.id, elements, Object.keys(o).length ? o : undefined));
    start.disabled = false;
    if (!res) return;
    closeModal();
    await focusNode(res.node.id);
  };
  openModal(
    h('h2', {}, `Layers → PSD from ${img.id}`),
    h('p', { class: 'hint' }, 'Codex draws each element ALONE and complete (also the parts hidden behind others) with this image attached; each drawing is keyed, aligned onto the image and stacked into a PSD with named groups and a hidden reference layer. List the elements bottom to top.'),
    list,
    h('div', { class: 'btnrow' }, h('button', { class: 'btn small', onclick: () => (rows.push({ name: '', group: '', description: '' }), draw()) }, '＋ Element')),
    field('Key colour for the drawings', keySel),
    flatRow,
    err,
    h('div', { class: 'foot' }, h('button', { class: 'btn ghost', onclick: closeModal }, 'Cancel'), start)
  );
}

/** Flatten tones settings (K, merge distance, scale) shared by the dialogs. */
const FLATTEN_FIELDS = (o = {}) => [
  { name: 'k', label: 'Tones to find first (K, 2-32; near-duplicates are merged after)', type: 'number', value: o.k || 16, min: 2, max: 32 },
  { name: 'merge', label: 'Merge tones closer than (ΔE, 0-50; higher = fewer tones)', type: 'number', value: o.merge == null ? 9 : o.merge, min: 0, max: 50 },
  { name: 'scale', label: 'Work and output at this scale (1-4; 2 gives clean edges, slower)', type: 'number', value: o.scale || 2, min: 1, max: 4 },
];
const flattenOpts = (v) => ({ k: Number(v.k), merge: Number(v.merge), scale: Number(v.scale) });

function flattenBtn(n, disabled) {
  return actBtn('Flatten tones…', () => flattenDialog(n), {
    cls: 'small',
    disabled: !!disabled,
    title: 'Clean the AI colour noise: every face becomes ONE exact colour, and each tone becomes its own PSD layer (runs in the background)',
  });
}

async function flattenDialog(n) {
  const v = await ask(`Flatten tones of ${n.id}`, FLATTEN_FIELDS(n.flatten || {}), 'Flatten');
  if (!v) return;
  const res = await act('flatten', S.dir, n.id, flattenOpts(v));
  if (res) await focusNode(res.node.id);
}

async function rekeyDialog(n) {
  const v = await ask(`Re-key ${n.id}`, [{ name: 'color', label: 'Key colour of the raw picture’s background', type: 'select', options: KEY_OPTIONS.slice(1), value: n.keyColor === 'green' ? 'magenta' : 'green' }], 'Re-key');
  if (!v) return;
  const res = await act('transform', S.dir, n.id, { op: 'key', color: v.color });
  if (res) await focusNode(res.node.id);
}

async function resizeDialog(n) {
  const v = await ask(`Resize ${n.id}`, [
    { name: 'scale', label: 'Scale (e.g. 0.5 or 2), or leave empty and give a size', type: 'number', placeholder: '' },
    { name: 'width', label: 'Width (px)', type: 'number' },
    { name: 'height', label: 'Height (px)', type: 'number' },
  ], 'Resize');
  if (!v) return;
  const o = { op: 'resize' };
  if (v.scale) o.scale = Number(v.scale);
  else {
    if (v.width) o.width = Number(v.width);
    if (v.height) o.height = Number(v.height);
  }
  const res = await act('transform', S.dir, n.id, o);
  if (res) await focusNode(res.node.id);
}

// ================================================================ board panel (nothing selected)

function activeBrief() {
  const v = S.view;
  const id = v.briefId || (v.settings && v.settings.briefId);
  return nodeById(id) || v.nodes.filter((n) => n.type === 'brief').pop() || null;
}

function briefEditor(brief) {
  const k = `brief:${brief ? brief.id : 'new'}`;
  const d = draft(k, () => ({ goal: (brief && brief.goal) || '', palette: (brief && brief.palette) || '', must: ((brief && brief.must) || []).join('\n'), mustNot: ((brief && brief.mustNot) || []).join('\n') }));
  return h(
    'div',
    { class: 'cardform' },
    field('Goal', fArea(d, 'goal', { placeholder: 'e.g. the logo of Crosshaven: a dark, modern harbour-town title for a co-op shooter' })),
    field('Palette', fInput(d, 'palette', { placeholder: 'e.g. deep navy, bone white, one warm orange accent' })),
    h('div', { class: 'cols2' }, field('Must (one per line)', fArea(d, 'must')), field('Must not (one per line)', fArea(d, 'mustNot'))),
    h(
      'div',
      { class: 'row end' },
      d._dirty ? h('button', { class: 'btn small ghost', onclick: () => (dropDraft(k), (INS.key = ''), renderInspector()) }, 'Discard changes') : null,
      actBtn(brief ? 'Save brief' : 'Create brief', async () => {
        const res = await act('brief', S.dir, { id: brief ? brief.id : undefined, goal: d.goal || '', palette: d.palette || '', must: lines(d.must), mustNot: lines(d.mustNot) });
        if (res) {
          dropDraft(k);
          INS.key = '';
        }
      }, { cls: 'small primary' })
    )
  );
}

const genInit = () => ({ prompt: '', variants: '4', keyColor: '', refs: [] });

function generateForm() {
  const d = draft('generate', genInit);
  const v = S.view;
  const pickable = v.nodes.filter((n) => n.type === 'reference' || n.type === 'sheet' || (n.type === 'image' && (n.status === 'liked' || n.starred)));
  d.refs = (d.refs || []).filter((id) => nodeById(id));
  const refBoxes = pickable.map((n) => {
    const cb = h('input', { type: 'checkbox', checked: d.refs.includes(n.id) });
    cb.addEventListener('change', () => {
      d.refs = cb.checked ? [...d.refs, n.id] : d.refs.filter((x) => x !== n.id);
      d._dirty = true;
    });
    return h('label', { class: 'toggle ref-pick', title: n.title || n.id }, cb, h('span', { class: 'ref-mini' }, thumbImg(S.dir, n.thumb || n.keyed || n.sheet || n.file)), `${n.id}${n.type === 'image' ? (n.status === 'liked' ? ' ♥' : ' ★') : ''}`);
  });
  return h(
    'div',
    { class: 'cardform' },
    field('Prompt (the brief and the taste memory are added for you)', fArea(d, 'prompt', { placeholder: 'e.g. a bold wordmark “CROSSHAVEN” with a lighthouse beam cutting through fog' })),
    h('div', { class: 'cols2' }, field('Variants (1-4, in parallel)', fInput(d, 'variants', { type: 'number', min: 1, max: 4 })), field('Key colour', fSelect(d, 'keyColor', KEY_OPTIONS))),
    pickable.length ? field('Attach (in this order)', h('div', { class: 'ref-picks' }, ...refBoxes)) : null,
    h(
      'div',
      { class: 'row end' },
      actBtn('Generate', async () => {
        if (!(d.prompt || '').trim() && !d.refs.length) return alertBox('Write a prompt (or attach a reference).');
        const res = await act('generate', S.dir, { prompt: (d.prompt || '').trim(), variants: Math.max(1, Math.min(4, Number(d.variants) || 4)), keyColor: d.keyColor || undefined, refs: d.refs.length ? d.refs : undefined });
        if (!res) return;
        dropDraft('generate');
        await focusNode(res.node.id);
      }, { cls: 'small primary', busy: 'Starting…' })
    )
  );
}

function referencesTab() {
  const v = S.view;
  const refs = v.nodes.filter((n) => n.type === 'reference');
  const st = draft('steam', { games: '' });
  return [
    sec(
      'Add references',
      h(
        'div',
        { class: 'btnrow' },
        actBtn('Add files…', async () => {
          const paths = await act('pickFiles');
          if (!paths || !paths.length) return;
          const node = await act('addReference', S.dir, { paths });
          if (node && node.id) await focusNode(node.id);
        }, { cls: 'small', busy: 'Adding…' }),
        actBtn('Paste screenshot', async () => {
          const node = await act('pasteScreenshot', S.dir);
          if (node && node.id) await focusNode(node.id);
        }, { cls: 'small', busy: 'Adding…', title: 'The image on the clipboard (e.g. a screenshot of your game) as a reference' })
      )
    ),
    sec(
      'Steam reference board',
      h(
        'div',
        { class: 'cardform' },
        field('App ids or game names, one per line', fArea(st, 'games', { placeholder: '730\nHades\nDredge' })),
        h('div', { class: 'row end' }, actBtn('Build sheet', async () => {
          const list = lines(st.games);
          if (!list.length) return alertBox('Give at least one app id or game name.');
          const res = await act('steamBoard', S.dir, list);
          if (!res) return;
          dropDraft('steam');
          if (res.notes && res.notes.length) alertBox(res.notes.join('\n'), 'Steam board');
          await focusNode(res.node.id);
        }, { cls: 'small primary', busy: 'Fetching logos…', title: 'Fetch each game’s logo.png and make one numbered sheet' }))
      )
    ),
    refs.length ? sec(`On this board (${refs.length})`, h('div', { class: 'chips' }, ...refs.map((n) => nodeLink(n.id, `${n.id} · ${n.title || ''}`)))) : null,
  ];
}

function tasteRow(t) {
  const text = h('input', { type: 'text', value: t.text, class: 't-text' });
  text.addEventListener('change', () => {
    const val = text.value.trim();
    if (val && val !== t.text) act('updateTaste', S.dir, t.id, { text: val });
    else text.value = t.text;
  });
  text.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') text.blur();
    else if (e.key === 'Escape') {
      text.value = t.text;
      text.blur();
    }
  });
  const on = h('input', { type: 'checkbox', checked: t.enabled !== false, title: 'Used in prompts' });
  on.addEventListener('change', () => act('updateTaste', S.dir, t.id, { enabled: on.checked }));
  const from = t.from && t.from !== 'user' ? nodeLink(t.from) : h('span', { class: 'mute' }, 'you');
  return h(
    'div',
    { class: `taste-row${t.enabled === false ? ' off' : ''}` },
    on,
    h('button', { class: `btn small tk ${t.kind}`, title: 'Switch keep / avoid', onclick: () => act('updateTaste', S.dir, t.id, { kind: t.kind === 'keep' ? 'avoid' : 'keep' }) }, t.kind === 'keep' ? 'Keep' : 'Avoid'),
    text,
    from,
    h('button', { class: 'btn small ghost danger', title: 'Delete', onclick: () => act('removeTaste', S.dir, t.id) }, '✕')
  );
}

function tasteTab() {
  const taste = S.view.taste || [];
  const d = draft('taste', { kind: 'avoid', text: '' });
  const keep = taste.filter((t) => t.kind === 'keep');
  const avoid = taste.filter((t) => t.kind === 'avoid');
  const input = fInput(d, 'text', { placeholder: 'e.g. too AI-looking: shading too perfect' });
  const add = async () => {
    const text = (d.text || '').trim();
    if (!text) return;
    if ((await act('addTaste', S.dir, d.kind || 'avoid', text)) !== undefined) {
      dropDraft('taste');
      INS.key = '';
    }
  };
  input.addEventListener('keydown', (e) => e.key === 'Enter' && add());
  return [
    h('div', { class: 'hint' }, 'Every like / reject reason lands here. Enabled lines are added to later Generate prompts as “Keep doing:” and “Avoid:”.'),
    sec(`Keep doing (${keep.length})`, ...keep.map(tasteRow), keep.length ? null : h('div', { class: 'hint' }, 'Nothing yet.')),
    sec(`Avoid (${avoid.length})`, ...avoid.map(tasteRow), avoid.length ? null : h('div', { class: 'hint' }, 'Nothing yet.')),
    sec('Add a line', h('div', { class: 'taste-add' }, fSelect(d, 'kind', [{ value: 'avoid', label: 'Avoid' }, { value: 'keep', label: 'Keep' }]), input, actBtn('Add', add, { cls: 'small primary' }))),
  ];
}

function boardPanel() {
  const v = S.view;
  const brief = activeBrief();
  const taste = v.taste || [];
  const tabs = [
    ['board', 'Brief & generate'],
    ['refs', `References (${v.nodes.filter((n) => n.type === 'reference').length})`],
    ['taste', `Taste (${taste.length})`],
  ];
  const head = h(
    'div',
    { class: 'ins-hd' },
    h('div', { class: 'row' }, h('span', { class: 'tag' }, 'Board'), h('span', { class: 'mute' }, v.project || '')),
    h('h2', {}, v.name),
    h('div', { class: 'meta' }, `${plural(v.nodes.length, 'node')} · ${plural((v.rounds || []).length, 'round')}${v.running ? ` · ${v.running} running` : ''} · click a node for its details`)
  );
  const tabBar = h('div', { class: 'tabs' }, ...tabs.map(([k, label]) => h('button', { class: INS.tab === k ? 'on' : '', onclick: () => ((INS.tab = k), renderInspector()) }, label)));
  let body;
  if (INS.tab === 'refs') body = referencesTab();
  else if (INS.tab === 'taste') body = tasteTab();
  else body = [sec(brief ? `Brief (${brief.id})` : 'Brief', briefEditor(brief), brief ? h('div', { class: 'btnrow' }, actBtn('Start a new brief…', async () => {
    const r = await ask('New brief', [{ name: 'goal', label: 'Goal', type: 'textarea' }], 'Create');
    if (r && r.goal.trim()) await act('brief', S.dir, { create: true, goal: r.goal.trim() });
  }, { cls: 'small ghost' })) : null), sec('New generate', generateForm())];
  return { head, tabBar, body, actions: null };
}

function multiPanel(ids) {
  const nodes = ids.map(nodeById).filter(Boolean);
  const imgs = nodes.filter((n) => n.type === 'image').map((n) => n.id);
  const head = h('div', { class: 'ins-hd' }, h('div', { class: 'row' }, h('span', { class: 'tag' }, 'Selection')), h('h2', {}, plural(nodes.length, 'node')), h('div', { class: 'meta' }, 'ctrl/shift-click adds or removes · Esc clears'));
  const body = [
    sec('Selected, in click order', h('div', { class: 'refs' }, ...nodes.map((n) => h('button', { class: `ref m-${n.status || 'new'}`, onclick: () => selectNode(n.id) }, h('div', { class: 'ref-pic' }, thumbImg(S.dir, n.thumb || n.keyed || n.file)), h('span', { class: 'ref-cap' }, n.id))))),
    imgs.length ? sec('Export the images', exportRow(imgs, ['png', 'svg', 'psd'])) : null,
  ];
  const actions = [
    imgs.length >= 2 ? h('button', { class: 'btn small primary', onclick: () => makeSheet(imgs) }, `Sheet of ${imgs.length}`) : null,
    h('span', { class: 'grow' }),
    h('button', { class: 'btn small ghost', onclick: () => selectNode(null) }, 'Clear'),
  ];
  return { head, body, actions };
}

// ================================================================ render

function insEditing() {
  const a = document.activeElement;
  return !!(a && $('inspector').contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.type !== 'checkbox');
}

/** Fetches api('details') for the shown node when it changes; polls while its jobs run (log tail). */
function wantDetails(id, sig, running) {
  if (INS.detailsId === id && INS.detailsSig === sig) return;
  if (INS.detailsId !== id) INS.details = null;
  INS.detailsId = id;
  INS.detailsSig = sig;
  clearTimeout(INS.poll);
  const seq = ++INS.seq;
  const dir = S.dir;
  api('details', dir, id)
    .then((d) => d, (err) => ({ error: cleanErr(err) }))
    .then((d) => {
      if (seq !== INS.seq || dir !== S.dir) return;
      INS.details = d;
      INS.detailsVer++;
      renderInspector();
      if (running)
        INS.poll = setTimeout(() => {
          if (INS.detailsId !== id) return;
          INS.detailsSig = '';
          renderInspector();
        }, 3000);
    });
}

/** The view's jobs of a node (an image's own job too: its nodeId is the generate node). */
function shownJobs(v, n) {
  return nodeJobs(v, n.id).concat(n.jobId ? v.jobs.filter((j) => j.id === n.jobId && j.nodeId !== n.id) : []);
}

function nodePanel(n) {
  const v = S.view;
  const jobs = shownJobs(v, n);
  const d = INS.detailsId === n.id ? INS.details : null;
  const meta = [n.createdAt ? `made ${ago(n.createdAt)}` : '', n.updatedAt && n.updatedAt !== n.createdAt ? `changed ${ago(n.updatedAt)}` : ''].filter(Boolean).join(' · ');
  const head = h(
    'div',
    { class: 'ins-hd' },
    h('div', { class: 'row' }, h('span', { class: 'tag' }, TYPE_LABEL[n.type] || n.type), h('span', { class: 'mono mute' }, n.id), Number.isInteger(n.round) ? h('span', { class: 'mode' }, `R${n.round}`) : null, ...badges(n, jobs)),
    h('h2', {}, n.title || n.id),
    meta ? h('div', { class: 'meta' }, meta) : null
  );
  let p;
  if (n.type === 'image') p = imagePanel(n, d);
  else if (n.type === 'generate') p = generatePanel(n, d, jobs);
  else if (n.type === 'layers') p = layersPanel(n, d, jobs);
  else if (n.type === 'sheet') p = sheetPanel(n, d);
  else if (n.type === 'reference') p = referencePanel(n, d);
  else if (n.type === 'brief') p = briefPanel(n);
  else if (n.type === 'transform') p = transformPanel(n, d);
  else if (n.type === 'export') p = exportPanel(n);
  else p = { body: detailsSecs(d), actions: [h('span', { class: 'grow' }), removeBtn(n)] };
  return { head, body: p.body, actions: p.actions };
}

function renderInspector() {
  const box = $('inspector');
  if (!box || typeof S === 'undefined') return;
  const v = S.view;
  const ids = v ? [...S.selected].filter((id) => v.nodes.some((n) => n.id === id)) : [];
  let panel;
  let key;
  if (!v) {
    panel = 'none';
    key = 'none';
  } else if (ids.length > 1) {
    panel = 'multi';
    key = JSON.stringify([v.dir, ids, ids.map((id) => nodeById(id))]);
  } else if (ids.length === 1) {
    const n = nodeById(ids[0]);
    const jobs = shownJobs(v, n);
    panel = n.id;
    wantDetails(n.id, JSON.stringify([n, jobs]), n.status === 'running' || jobs.some((j) => ACTIVE.has(j.status)));
    key = JSON.stringify([v.dir, n, jobs, v.briefId, INS.detailsVer, n.type === 'generate' ? v.nodes.filter((x) => x.generateId === n.id) : 0]);
  } else {
    panel = 'board';
    const kinds = new Set(['brief', 'reference', 'sheet']);
    key = JSON.stringify([v.dir, v.name, INS.tab, v.briefId, v.taste, v.nodes.filter((n) => kinds.has(n.type) || (n.type === 'image' && (n.status === 'liked' || n.starred))), v.nodes.length, (v.rounds || []).length, v.running]);
  }
  if (ids.length !== 1 && INS.detailsId) {
    // nothing single selected: forget the details (and drop a fetch still on its way)
    clearTimeout(INS.poll);
    INS.seq++;
    INS.detailsId = null;
    INS.detailsSig = '';
    INS.details = null;
  }
  if (key === INS.key && panel === INS.panel) return;
  if (insEditing() && panel === INS.panel) {
    INS.dirty = true;
    return;
  }
  INS.dirty = false;
  const oldBody = box.querySelector('.ins-body');
  const scroll = oldBody && panel === INS.panel ? oldBody.scrollTop : 0;
  INS.panel = panel;
  INS.key = key;

  if (!v) {
    put(box, h('div', { class: 'ins-body' }, h('div', { class: 'hint' }, 'No board open.')));
    return;
  }
  const p = panel === 'board' ? boardPanel() : panel === 'multi' ? multiPanel(ids) : nodePanel(nodeById(ids[0]));
  const body = h('div', { class: 'ins-body' }, ...(p.body || []).flat());
  const actions = p.actions && p.actions.some(Boolean) ? h('div', { class: 'ins-actions' }, ...p.actions) : null;
  put(box, p.head, p.tabBar || null, body, actions);
  if (scroll) body.scrollTop = scroll;
}
RENDERERS.push(renderInspector);

$('inspector').addEventListener('focusout', () =>
  // later than the click that may have caused the blur, so that button still gets its click
  setTimeout(() => {
    if (INS.dirty && !insEditing()) {
      INS.key = '';
      renderInspector();
    }
  }, 300)
);

// ================================================================ side panel: width and hide (as Crew)

function syncPanel() {
  const box = $('inspector');
  const off = localStorage.getItem(INS_OFF) === '1';
  box.classList.toggle('collapsed', off);
  $('ins-resizer').classList.toggle('off', off || box.classList.contains('hidden'));
  const t = $('ins-toggle');
  t.classList.toggle('on', !off);
  t.title = off ? 'Show the side panel' : 'Hide the side panel';
  if (!G.moved) requestAnimationFrame(() => fit());
}
function setPanelHidden(off) {
  if (off) localStorage.setItem(INS_OFF, '1');
  else localStorage.removeItem(INS_OFF);
  syncPanel();
}
(function panelControls() {
  const box = $('inspector');
  const saved = Number(localStorage.getItem(INS_W));
  if (saved >= 220) box.style.width = `${saved}px`;
  $('ins-toggle').onclick = () => setPanelHidden(localStorage.getItem(INS_OFF) !== '1');
  const bar = $('ins-resizer');
  bar.addEventListener('dblclick', () => {
    box.style.width = '';
    localStorage.removeItem(INS_W);
    if (!G.moved) fit();
  });
  bar.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    bar.setPointerCapture(e.pointerId);
    bar.classList.add('drag');
    const main = box.parentElement.getBoundingClientRect();
    const move = (ev) => {
      const w = Math.round(Math.max(220, Math.min(main.width * 0.65, main.right - ev.clientX)));
      box.style.width = `${w}px`;
    };
    const up = () => {
      bar.classList.remove('drag');
      bar.removeEventListener('pointermove', move);
      bar.removeEventListener('pointerup', up);
      bar.removeEventListener('pointercancel', up);
      const w = parseInt(box.style.width, 10);
      if (w) localStorage.setItem(INS_W, String(w));
      if (!G.moved) fit();
    };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', up);
    bar.addEventListener('pointercancel', up);
  });
  syncPanel();
})();
