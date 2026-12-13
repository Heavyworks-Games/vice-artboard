'use strict';
// Artboard tab: top bar (board picker, new board, settings), the dependency banner and the
// live state. The graph (graph.js) and the panels hook into render() through the RENDERERS list
// (core.js); app.js loads last, so S and render() exist only once the page has loaded.

const S = {
  dir: null, // the shown board folder
  view: null, // board view (lib/board.js toView + briefId)
  boards: [],
  deps: null,
  settings: null,
  features: {},
  skill: {},
  selected: new Set(), // selected node ids, in click order (graph.js)
};

const QS = new URLSearchParams(location.search);
const SESSION = QS.get('session') || '';

async function loadState() {
  const st = await api('state', SESSION);
  Object.assign(S, { dir: st.current, view: st.view, boards: st.boards || [], deps: st.deps, settings: st.settings, features: st.features || {}, skill: st.skill || {} });
  render();
}

async function showBoard(dir) {
  const view = await act('openBoard', { dir }, SESSION);
  if (!view) return;
  S.dir = view.dir;
  S.view = view;
  S.boards = await act('listBoards', view.project) || S.boards;
  render();
}

function render() {
  renderBoards();
  renderStatus();
  renderBanner();
  renderEmpty();
  for (const r of RENDERERS) r(S);
}

// ---------------------------------------------------------------- top bar

let boardMenuOpen = false;
function renderBoards() {
  const box = $('boards');
  const cur = S.view;
  const btn = h(
    'button',
    { class: `board-pick${boardMenuOpen ? ' on' : ''}`, title: cur ? cur.dir : 'No board', onclick: (e) => (e.stopPropagation(), (boardMenuOpen = !boardMenuOpen), renderBoards()) },
    h('span', { class: 'bp-title' }, cur ? cur.name : 'No board'),
    h('span', { class: 'bp-caret' }, '▾')
  );
  const menu = boardMenuOpen
    ? h(
        'div',
        { class: 'board-menu', onclick: (e) => e.stopPropagation() },
        h('div', { class: 'menu-sec' }, `Boards of ${cur ? cur.project : 'this project'}`),
        ...(S.boards.length ? S.boards : []).map((b) =>
          h(
            'button',
            { class: `menu-item${cur && b.dir === cur.dir ? ' on' : ''}`, title: b.dir, onclick: () => ((boardMenuOpen = false), showBoard(b.dir)) },
            h('span', {}, b.name),
            h('span', { class: 'sub' }, `${b.nodes} nodes · ${ago(b.updatedAt)}`)
          )
        ),
        S.boards.length ? null : h('div', { class: 'hint pad' }, 'No boards yet.')
      )
    : null;
  put(box, btn, menu);
}
document.addEventListener('click', () => {
  if (!boardMenuOpen) return;
  boardMenuOpen = false;
  renderBoards();
});

function renderStatus() {
  const v = S.view;
  put($('status'), v && v.running ? h('span', { class: 'pill run' }, h('i', { class: 'dot running' }), `${v.running} running`) : null);
}

async function newBoard() {
  let project = S.view && S.view.project;
  if (!project) project = await act('pickFolder');
  if (!project) return;
  const v = await ask('New board', [{ name: 'name', label: `Name (a folder under ${project})`, placeholder: 'e.g. logo, key-art, icons' }], 'Create');
  if (!v || !v.name.trim()) return;
  const view = await act('openBoard', { project, name: v.name.trim() }, SESSION);
  if (view) showBoard(view.dir);
}

// ---------------------------------------------------------------- dependency banner

function renderBanner() {
  const box = $('banner');
  const d = S.deps;
  const rows = [];
  if (d && d.python && !d.python.ok) {
    const line = d.python.installLine || '';
    rows.push(
      h(
        'div',
        { class: 'banner-row' },
        h('b', {}, 'Python image helpers not ready: '),
        h('span', {}, d.python.error || `missing ${(d.python.missing || []).join(', ')}`),
        line ? h('code', {}, line) : null,
        line ? h('button', { class: 'btn small', onclick: () => navigator.clipboard.writeText(line) }, 'Copy') : null
      )
    );
  }
  if (d && d.codex && !d.codex.ok) rows.push(h('div', { class: 'banner-row' }, h('b', {}, 'Codex not ready: '), h('span', {}, String(d.codex.error || '').split('\n')[0])));
  if (rows.length) rows.push(h('button', { class: 'btn small ghost', onclick: async () => ((S.deps = await act('deps', true)), renderBanner()) }, 'Check again'));
  put(box, ...rows);
  box.hidden = !rows.length;
}

// ---------------------------------------------------------------- settings

function settingsDialog() {
  const s = S.settings || {};
  const codex = s.codex || {};
  const f = {
    python: h('input', { type: 'text', value: s.python || '', placeholder: 'python (auto)' }),
    codexBin: h('input', { type: 'text', value: codex.bin || '', placeholder: 'codex' }),
    root: h('input', { type: 'text', value: s.root || '.artboard' }),
    concurrency: h('input', { type: 'number', min: 1, max: 8, value: s.concurrency || 4 }),
    exportDir: h('input', { type: 'text', value: s.exportDir || '' }),
    notify: h('input', { type: 'checkbox', checked: s.notify !== false }),
  };
  const skillBtn = h('button', { class: 'btn' }, S.skill.installed ? 'Remove /artboard skill' : 'Install /artboard skill');
  skillBtn.onclick = async () => {
    S.skill = (await act(S.skill.installed ? 'removeSkill' : 'installSkill')) || S.skill;
    skillBtn.textContent = S.skill.installed ? 'Remove /artboard skill' : 'Install /artboard skill';
  };
  const field = (label, el) => h('div', { class: 'field' }, h('label', {}, label), el);
  openModal(
    h('h2', {}, 'Artboard settings'),
    field('Python command or path', f.python),
    field('Codex CLI path', f.codexBin),
    h('div', { class: 'cols2' }, field('Storage folder (in the project)', f.root), field('Image jobs at the same time (1-8)', f.concurrency)),
    field('Default export folder (in the project)', f.exportDir),
    h('label', { class: 'toggle' }, f.notify, 'Notify when a round or a PSD is done'),
    h('div', { class: 'foot' }, skillBtn, h('span', { class: 'grow' }), h('button', { class: 'btn ghost', onclick: closeModal }, 'Cancel'), h('button', {
      class: 'btn primary',
      onclick: async () => {
        const saved = await act('saveSettings', {
          python: f.python.value.trim(),
          codex: { bin: f.codexBin.value.trim() },
          root: f.root.value.trim() || '.artboard',
          concurrency: Math.max(1, Math.min(8, Number(f.concurrency.value) || 4)),
          exportDir: f.exportDir.value.trim() || undefined,
          notify: f.notify.checked,
        });
        if (saved) S.settings = saved;
        closeModal();
      },
    }, 'Save'))
  );
}

// ---------------------------------------------------------------- empty state

function renderEmpty() {
  const box = $('empty');
  if (S.view) return (box.hidden = true);
  box.hidden = false;
  put(
    box,
    h(
      'div',
      { class: 'inner' },
      h('h1', {}, 'Art direction, as a board'),
      h('p', {}, 'Write a brief, generate variants with GPT through Codex, pick and reject with reasons, refine from references, then export a transparent PNG, a layered PSD or an SVG.'),
      h('p', { class: 'hint' }, SESSION ? '← Ask Claude in the chat, e.g. “make a logo for my game”.' : 'Open a board for a project folder to start.'),
      h('div', {}, h('button', { class: 'btn primary', onclick: newBoard }, 'New board'), ' ', h('button', { class: 'btn', onclick: settingsDialog }, 'Settings'))
    )
  );
}

// ---------------------------------------------------------------- live updates

window.vice.on('board', ({ dir, view }) => {
  if (!S.dir) S.dir = dir;
  if (dir !== S.dir) return;
  S.view = view;
  render();
});
window.vice.on('select', ({ sessionId, dir }) => {
  if (dir && (!sessionId || !SESSION || sessionId === SESSION)) showBoard(dir);
});
window.vice.on('deps', (d) => {
  S.deps = d;
  renderBanner();
});
window.vice.on('features', (f) => {
  S.features = f || {};
});
window.vice.on('preview', ({ dir, file }) => {
  if (!dir || dir === S.dir) showPreview(dir || S.dir, file, 'Sheet');
});

$('btn-new-board').onclick = newBoard;
$('btn-settings').onclick = settingsDialog;
document.addEventListener('visibilitychange', () => document.body.classList.toggle('idle', document.hidden));
loadState().catch((err) => alertBox(err));
