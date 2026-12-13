'use strict';
// Artboard tab, shared helpers: DOM building (textContent only for anything from prompts or
// files), the backend api, the image cache (board files as data URLs), modals and formatting.
// Loaded before app.js; everything here is a global the other ui/*.js files use.

const $ = (id) => document.getElementById(id);
/** Render functions of the panels (graph.js, inspector.js, ...); app.js's render() calls each
 *  with the state S. Defined here because those files load before app.js. */
const RENDERERS = [];
const api = (method, ...args) => window.vice.invoke('api', method, ...args);

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
}
const put = (el, ...kids) => el.replaceChildren(...kids.flat().filter((k) => k != null && k !== false));
const svgEl = (tag, attrs) => {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
  return el;
};

const fmtMs = (ms) => {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
};
const fmtTok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 1e5 ? 0 : 1)}k` : String(n || 0));
const ago = (t) => {
  const s = Math.round((Date.now() - t) / 1000);
  return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : new Date(t).toLocaleDateString();
};
const cleanErr = (err) => String((err && err.message) || err).replace(/^Error invoking remote method 'api': (Error: )?/, '');

// ---------------------------------------------------------------- images (data URLs, cached)

const IMG_CACHE = new Map(); // `${dir}|${path}` -> Promise<dataUrl|null>
const IMG_MAX = 300;
/** A board image (board-relative or absolute path) as a data URL; null when it cannot be read. */
function imageUrl(dir, p) {
  if (!dir || !p) return Promise.resolve(null);
  const key = `${dir}|${p}`;
  if (IMG_CACHE.has(key)) return IMG_CACHE.get(key);
  const pr = api('image', dir, p).catch(() => null);
  IMG_CACHE.set(key, pr);
  while (IMG_CACHE.size > IMG_MAX) IMG_CACHE.delete(IMG_CACHE.keys().next().value);
  pr.then((u) => u == null && IMG_CACHE.delete(key));
  return pr;
}
/** An <img> that fills in when its data URL arrives. */
function thumbImg(dir, p, cls = 'thumb') {
  const img = h('img', { class: cls, alt: '', draggable: 'false' });
  if (!p) {
    img.classList.add('none');
    return img;
  }
  imageUrl(dir, p).then((u) => {
    if (u) img.src = u;
    else img.classList.add('none');
  });
  return img;
}

// ---------------------------------------------------------------- modals

function openModal(...kids) {
  put($('sheet'), ...kids);
  $('modal').hidden = false;
}
function closeModal() {
  $('modal').hidden = true;
  put($('sheet'));
}
function alertBox(err, title = 'Artboard') {
  openModal(h('h2', {}, title), h('div', { class: 'box err' }, cleanErr(err)), h('div', { class: 'foot' }, h('button', { class: 'btn primary', onclick: closeModal }, 'OK')));
}
/** Runs an api call; shows its error in a box. Returns the result or undefined. */
async function act(method, ...args) {
  try {
    return await api(method, ...args);
  } catch (err) {
    alertBox(err);
    return undefined;
  }
}
/** A small form in a modal; resolves with the values or null when cancelled. */
function ask(title, fields, okLabel = 'OK') {
  return new Promise((resolve) => {
    const inputs = fields.map((f) =>
      f.type === 'textarea'
        ? h('textarea', { placeholder: f.placeholder || '', value: f.value || '' })
        : f.type === 'select'
          ? h('select', {}, ...f.options.map((o) => h('option', { value: o.value }, o.label)))
          : h('input', { type: f.type || 'text', placeholder: f.placeholder || '', value: f.value == null ? '' : f.value, min: f.min, max: f.max })
    );
    fields.forEach((f, i) => f.type === 'select' && f.value != null && (inputs[i].value = f.value));
    const done = (v) => {
      closeModal();
      resolve(v);
    };
    const ok = () => done(Object.fromEntries(fields.map((f, i) => [f.name, inputs[i].value])));
    openModal(
      h('h2', {}, title),
      ...fields.map((f, i) => h('div', { class: 'field' }, h('label', {}, f.label), inputs[i])),
      h('div', { class: 'foot' }, h('button', { class: 'btn ghost', onclick: () => done(null) }, 'Cancel'), h('button', { class: 'btn primary', onclick: ok }, okLabel))
    );
    setTimeout(() => inputs[0] && inputs[0].focus(), 30);
  });
}
$('modal').addEventListener('pointerdown', (e) => {
  if (e.target === $('modal')) closeModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('modal').hidden) closeModal();
  else if (!$('preview').hidden) closePreview();
});

// ---------------------------------------------------------------- one big preview overlay

/** Shows one image file (a sheet) big, over the board. */
function showPreview(dir, file, caption) {
  const box = $('preview');
  // SESSION is app.js's global; this only runs after app.js has loaded.
  const openTab = () => act('openPreview', dir, file, SESSION).then((r) => typeof r === 'string' && r.startsWith('opened') && closePreview());
  put(
    box,
    h(
      'div',
      { class: 'pv-bar' },
      h('span', { class: 'pv-cap' }, caption || file),
      h('button', { class: 'btn ghost', title: 'Open this image as one Vice preview tab', onclick: openTab }, 'Open as tab'),
      h('button', { class: 'btn', onclick: closePreview }, 'Close')
    ),
    thumbImg(dir, file, 'pv-img')
  );
  box.hidden = false;
}
function closePreview() {
  $('preview').hidden = true;
  put($('preview'));
}
