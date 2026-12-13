'use strict';

// The artboard_* agent tools as registered with Vice Agent Tools (which prefixes each name with
// the module id: 'open' becomes artboard_open). The handlers live in backend.js. Descriptions
// are short on purpose: every chat with Agent Tools pays for them.

const ID = { type: 'string', description: 'Node id, e.g. img-3.' };
const KEY = { type: 'string', enum: ['green', 'magenta'], description: 'Flat background to key out. Default: green, magenta when the art uses green.' };
const VARIANTS = { type: 'integer', minimum: 1, maximum: 4, description: 'Parallel takes (1-4).' };

const TOOLS = [
  {
    name: 'open',
    description:
      'Open (or create) an Artboard board for a project and put the Artboard pane next to this chat. Call it first. Later artboard_* calls work on this board.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Absolute project folder (default: your working folder).' },
        board: { type: 'string', description: 'Board name (default: the newest board, else "main").' },
      },
    },
  },
  {
    name: 'brief',
    description:
      'Set the board brief (only the fields given change). It is added to every later generate prompt, with the taste memory. Also adds reference nodes: refs (image paths, e.g. a project screenshot; one node each) and steam (app ids or game names -> ONE numbered sheet of their Steam logos, opened for the user). Returns the new node ids, the number -> game map and misses.',
    inputSchema: {
      type: 'object',
      properties: {
        refs: { type: 'array', items: { type: 'string' }, description: 'Image files (absolute or project-relative) to add as Reference nodes.' },
        steam: { type: 'array', items: { type: 'string' }, description: 'Steam app ids or game names for a logo reference sheet.' },
        goal: { type: 'string', description: 'What the image is for and what it must convey.' },
        palette: { type: 'string' },
        must: { type: 'array', items: { type: 'string' } },
        mustNot: { type: 'array', items: { type: 'string' } },
        kind: { type: 'string', description: 'e.g. "game logo", "key art", "app icon".' },
        texts: { type: 'array', items: { type: 'string' }, description: 'Exact text in the image; the first is the title (spelled out letter by letter).' },
        create: { type: 'boolean', description: 'Start a new brief instead of editing the active one.' },
      },
    },
    timeoutMs: 300000, // a Steam board downloads one logo per game
  },
  {
    name: 'generate',
    description:
      'Generate images with GPT (Codex) in parallel, in a new round. The brief, taste memory and key-colour rules are added for you: write only what this round is about. Returns job ids and a background wait command.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        refs: { type: 'array', items: { type: 'string' }, description: 'Node ids (image, reference, sheet) or image paths to attach, in order.' },
        variants: VARIANTS,
        keyColor: KEY,
        mode: { type: 'string', enum: ['new', 'refine', 'recolor', 'restyle', 'variants'], description: 'Default new; the others work from refs[0].' },
        aspect: { type: 'string', enum: ['3:2', '1:1', '2:3'] },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'wait',
    description:
      'Wait (up to waitSeconds, max 100) for the running jobs of the board: returns the finished images (id, keyed PNG and thumb paths), failures and PSD results since the last call, once each.',
    inputSchema: { type: 'object', properties: { waitSeconds: { type: 'number' } } },
    timeoutMs: 115000,
  },
  {
    name: 'show',
    description:
      'With images: make ONE numbered contact sheet of them (1..n in that order) and open it for the user as one preview; returns the number -> id map. With id: that node\'s details (files, prompt sent, refs, jobs). With neither: the board overview.',
    inputSchema: {
      type: 'object',
      properties: {
        id: ID,
        images: { type: 'array', items: { type: 'string' }, description: 'Image ids for the sheet.' },
        title: { type: 'string' },
      },
    },
    timeoutMs: 150000,
  },
  {
    name: 'mark',
    description:
      "Record the user's verdict on images: like / reject with their reason (it becomes a keep / avoid line of the taste memory used by every later prompt), a note, or a star.",
    inputSchema: {
      type: 'object',
      properties: {
        id: ID,
        ids: { type: 'array', items: { type: 'string' }, description: 'Several images with the same verdict.' },
        status: { type: 'string', enum: ['like', 'reject', 'none'] },
        reason: { type: 'string', description: "The user's reason, in their words." },
        note: { type: 'string' },
        starred: { type: 'boolean' },
      },
    },
  },
  {
    name: 'branch',
    description:
      'New takes from an image (attached first): refine (apply the instruction, keep the rest), recolor (colours only), restyle, or variants (same idea, new takes).',
    inputSchema: {
      type: 'object',
      properties: {
        id: ID,
        mode: { type: 'string', enum: ['refine', 'recolor', 'restyle', 'variants'] },
        instruction: { type: 'string' },
        variants: VARIANTS,
        refs: { type: 'array', items: { type: 'string' }, description: 'Extra references after the image.' },
        keyColor: KEY,
      },
      required: ['id', 'mode'],
    },
  },
  {
    name: 'layers',
    description:
      'Layered PSD from an approved image: Codex draws each element ALONE (complete, incl. parts hidden behind others), then each is keyed and aligned onto the image. Elements bottom to top. Returns job ids + wait command; artboard_wait reports the PSD and per-layer errors. flatten: also a tone PSD (noise cleaned, a layer per flat colour); with id = a built layers node and no elements, just flattens it.',
    inputSchema: {
      type: 'object',
      properties: {
        id: ID,
        elements: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              group: { type: 'string', description: 'PSD group.' },
              description: { type: 'string', description: 'What exactly this element is, as seen in the image.' },
            },
            required: ['name'],
          },
        },
        keyColor: KEY,
        flatten: {
          type: 'object',
          description: 'Also flatten tones: {} for the defaults, or any of k, merge, scale.',
          properties: {
            k: { type: 'integer', minimum: 2, maximum: 32, description: 'Tones before merging (16).' },
            merge: { type: 'number', minimum: 0, maximum: 50, description: 'Merge tones closer than this dE (9).' },
            scale: { type: 'integer', minimum: 1, maximum: 4, description: 'Upscale (2).' },
          },
        },
      },
      required: ['id'],
    },
  },
  {
    name: 'vectorize',
    description: 'Vectorize an image to SVG (vtracer). Takes seconds; returns the SVG path.',
    inputSchema: {
      type: 'object',
      properties: {
        id: ID,
        mode: { type: 'string', enum: ['spline', 'polygon'] },
        color_precision: { type: 'integer', minimum: 1, maximum: 8 },
        filter_speckle: { type: 'integer', minimum: 0, maximum: 128 },
        corner_threshold: { type: 'integer', minimum: 0, maximum: 180 },
      },
      required: ['id'],
    },
    timeoutMs: 300000,
  },
  {
    name: 'export',
    description: 'Copy finals into a folder: png (transparent keyed PNG), psd (its layered PSD) or svg (vectorized when needed).',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, minItems: 1 },
        format: { type: 'string', enum: ['png', 'psd', 'svg'] },
        dir: { type: 'string', description: 'Folder (absolute or project-relative; default artboard-export in the project).' },
      },
      required: ['ids', 'format'],
    },
    timeoutMs: 300000,
  },
];

module.exports = { TOOLS };
