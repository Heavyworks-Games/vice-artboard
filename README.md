# Artboard for Vice

A [Vice](https://github.com/Heavyworks-Games/vice) module for **art-directing game images with
Claude**: logos, key art, icons. You and a Claude companion chat iterate on a live node graph:
brief → parallel GPT image takes → one numbered sheet per round → like / reject with reasons →
refine from a reference → final transparent PNG, layered PSD or SVG.

```
Claude (art director) ──artboard_generate──▶ Artboard ──▶ codex exec (GPT image) ×4 in parallel
                                                 │            flat #00FF00 / #FF00FF background
                                                 ├─▶ key, crop, thumb (Python helpers)
Claude ◀──artboard_wait── ids + paths ◀──────────┘
Claude ──artboard_show {images}──▶ ONE numbered contact sheet ──▶ the user
the user: "2 is close, 4 is too toony" ──artboard_mark──▶ taste memory ──▶ every later prompt
```

It automates the loop Claude ran by hand for 13 rounds to make the Crosshaven logo (see
`reference/`): briefs, Codex image generation in parallel, chroma keying, numbered contact
sheets, a list of likes and rejects, refining from references and a layered PSD at the end.

*Screenshot (to add): the Artboard tab with the Claude chat on the left and the board on the
right: a brief card, round columns of image thumbnails with liked / rejected badges, a sheet
node, and the inspector showing the prompt that was actually sent.*

## Features

- **A companion chat.** Opening Artboard puts a Claude chat on the left and the board on the
  right (like Crew). Its appended system prompt makes Claude the art director: it writes the
  brief, generates, critiques results before showing them and records your reasons.
- **Node graph.** Briefs and references in the first column, one column per round with the
  images next to their generate node, sheets, layers, transforms and exports to the right.
  Lineage edges (reference → variants, image → refine), live job status with timers, liked /
  rejected / starred badges, pan / zoom / fit, drag to arrange (positions are saved).
- **Buttons that cost no Claude tokens.** Like, reject and note (with reasons), star, branch
  (refine / recolor / restyle / variants), N more takes, retry, cancel, Layers → PSD, redraw a
  layer, rebuild the PSD, flatten tones, vectorize, re-key, resize, export PNG / PSD / SVG. Select several
  images (ctrl/shift-click) → **Sheet** makes one numbered contact sheet.
- **Inspector.** Click a node: the prompt actually sent, the references in attach order, each
  job's status, log tail, Codex tokens and duration, lineage links and files.
- **Taste memory.** Every like / reject reason becomes a "Keep doing:" / "Avoid:" line added to
  every later prompt. Edit, switch off or delete lines in the **Taste** tab.
- **References.** Image files, a pasted screenshot, or a **Steam reference board**: give app ids
  or game names, Artboard downloads each game's logo
  (`https://cdn.cloudflare.steamstatic.com/steam/apps/<appid>/logo.png`) and builds one
  numbered sheet (misses are skipped with a note). From the References tab, or by Claude through
  `artboard_brief` (`refs` / `steam`).
- **Layered PSD the right way.** Codex draws each element alone and complete (also the parts
  hidden behind others) with the approved image attached; each is keyed and aligned onto the
  image (SIFT + RANSAC similarity, ECC refine, outline fit for flat shapes) and stacked into a
  PSD with named groups and a hidden `reference` layer, with a per-layer alignment error. The
  flat image is never cut into colour zones.
- **Flatten tones (for retouching).** AI art looks flat, but every face holds faint noise (the
  hand-run logo had 122,221 distinct colours), so Magic Wand and Quick Selection cannot pick a
  face. **Flatten tones…** (on an image, a PNG transform or a built layers node, or the *Also
  flatten tones* option of Layers → PSD) cleans each element at 2× (mean-shift smoothing, K-means
  in CIELAB, merging tones closer than 9 ΔE, a 5×5 majority vote, folding specks under 60 px into
  the tone around them) and writes a second PSD: one group per element, one layer per flat tone
  named `dark|mid|light #rrggbb` (dark to light), plus a hidden `reference` layer. Each face is
  then ONE exact colour, so Magic Wand at tolerance 0 selects it in one click. K, merge distance
  and scale are set in the dialog; it runs in the background with a progress bar.
- **Survives restarts.** The board is JSON written atomically; a job that was running when Vice
  quit or crashed is marked *interrupted* and has a Retry button.

## Requirements

- Vice with the [Agent Tools](https://github.com/Heavyworks-Games/vice-agent-tools) module (for
  the `artboard_*` tools; the board works without it).
- The [Codex CLI](https://github.com/openai/codex) on the PATH (or set its path in Settings),
  logged in (`codex login`). Images use your Codex / ChatGPT quota: about 10-40k tokens and
  1-4 minutes per image.
- Python 3.12 with the image packages:

  ```
  python -m pip install --user numpy Pillow opencv-python psd-tools vtracer scipy
  ```

  Artboard checks them at startup; when some are missing the board shows the exact install line
  for the missing ones (with a Copy button). Without them images are still generated but not
  keyed, and sheets, PSDs and SVGs fail. Artboard never installs anything itself.

No npm dependencies.

## Install

Copy or link this folder into Vice's modules folder (`%APPDATA%\Vice Terminal\modules\artboard`
on Windows), or use **Modules → Load unpacked** in Vice and pick this folder. Restart Vice if it
was running. The `/artboard` skill is copied to `~/.claude/skills/artboard/` on first start;
remove or reinstall it from Artboard's settings.

## Usage

1. Open **Artboard** from the Vice sidebar (or type `/artboard` in a Claude chat in Vice). The
   companion chat opens on the left, the board on the right.
2. Tell Claude what you need ("a logo for my game Crosshaven, a stormy harbour city"). It opens
   a board (`artboard_open`), asks a few questions and writes the brief.
3. It generates 4 takes in parallel and waits in the background without spending turns.
4. It rejects broken takes itself, then shows the round as **one numbered sheet**.
5. React in plain words ("3 is close, but the red is too loud; 1 is too toony"). Claude records
   each verdict with your reason; the reasons become the taste memory.
6. Claude refines from the image you picked (refine / recolor only / restyle / new variants),
   attaching references when they help.
7. Finish with a transparent PNG, a layered PSD (Claude proposes the element list bottom to top)
   or an SVG, exported into a folder.

You can do every step from the board too: the **Brief & generate** tab (no selection) edits the
brief and starts a round; **References** adds files, a pasted screenshot or a Steam board; the
inspector's buttons act on the selected node.

## Storage

Boards live in the project, so they travel with it (add `.artboard/` to `.gitignore` if you do not
want them in git):

```
<project>/.artboard/<board>/
  board.json            nodes, edges, rounds, marks, taste memory, jobs (atomic writes)
  events.jsonl          finished / failed jobs, read by artboard_wait and bin/wait.js
  images/<node id>/     raw.png, keyed.png, thumb.png (images); sheet.png (sheets);
                        layers.psd, composite and per-element PNGs (layers); vector.svg,
                        tones.psd + flat.png (flatten tones) ...
  jobs/<job id>/        the prompt sent and the Codex log
<project>/artboard-export/  exported finals: <board>-r<round>-<id>.png|psd|svg
```

Paths inside `board.json` are relative to the board folder, so a board can be moved. The
storage folder and the export folder are settings.

## Agent tools

Registered through Agent Tools as `artboard_*`. Results are short: ids, absolute paths, sizes.

| Tool | Arguments | Example result |
| --- | --- | --- |
| `artboard_open` | `project?` (absolute folder, default the chat's folder), `board?` (name, default the newest or `main`) | `Board "logo" at C:/game/.artboard/logo · 14 node(s) · round 3 · 0 job(s) running` + brief, taste memory, last rounds |
| `artboard_brief` | `goal?`, `palette?`, `must?[]`, `mustNot?[]`, `kind?`, `texts?[]` (exact text, the first is the title), `create?` (new brief), `refs?[]` (image paths, e.g. a project screenshot: one Reference node each), `steam?[]` (app ids or game names: one numbered Steam logo sheet, opened as one preview). With only `refs` / `steam` the brief is left alone | `Brief brief-1 updated; every later generate gets it.` / `- ref-2: shot.png · 1920x1080 · …/images/ref-2/01-shot.png` / `Steam board ref-3: 5 logo(s), sheet …/images/ref-3/sheet.png, opened for the user as one preview tab.` / `Numbers: 1 = Game Alpha (111), 2 = 222 …` / `Skipped / notes: …` |
| `artboard_generate` | `prompt`, `refs?[]` (node ids or image paths, in order), `variants?` 1-4, `keyColor?` green\|magenta, `mode?` new\|refine\|recolor\|restyle\|variants, `aspect?` 3:2\|1:1\|2:3 | `gen-4 (round 3): 4 job(s) (job-9, job-10, job-11, job-12) on codex, key green.` + a background wait command |
| `artboard_wait` | `waitSeconds?` (max 100) | `gen-4 (round 3): 4 image(s)` / `- img-12 (take 1): keyed 1310x642: …/images/img-12/keyed.png · thumb … · 23,410 tok · 2 min 4 s` |
| `artboard_show` | `images?[]` (→ one numbered sheet), `title?`, or `id?` (node details), or nothing (overview) | `Sheet sheet-2: …/sheet.png (2048x1024), opened for the user as one preview tab.` / `Numbers: 1 = img-12, 2 = img-13 …` |
| `artboard_mark` | `id` or `ids[]`, `status?` like\|reject\|none, `reason?`, `note?`, `starred?` | `img-13: rejected ("red too loud")` / `Taste memory: 2 keep / 5 avoid (+1 line from this reason …)` |
| `artboard_branch` | `id`, `mode` refine\|recolor\|restyle\|variants, `instruction?`, `variants?`, `refs?[]`, `keyColor?` | `gen-5 (recolor of img-12, round 4): 2 job(s) …` + wait command |
| `artboard_layers` | `id`, `elements[]` `{name, group?, description?}` bottom to top, `keyColor?`, `flatten?` (`{}` or `{k, merge, scale}`: also a tone PSD; with `id` = a built layers node and no elements it only flattens that) | `layers-1: drawing 4 element(s) alone (bottom to top: plate < city < title < subtitle) on magenta; then key + align + PSD.` |
| `artboard_vectorize` | `id`, `mode?` spline\|polygon, `color_precision?`, `filter_speckle?`, `corner_threshold?` | `tf-2: SVG …/vector.svg (184 KB, 312 paths).` |
| `artboard_export` | `ids[]`, `format` png\|psd\|svg, `dir?` (absolute or project-relative) | `Exported 1 PSD file(s) to C:/game/artboard-export:` / `- img-12: …/logo-r3-img-12.psd (2.1 MB)` |

`artboard_wait` reports each result once per chat. When layers finish it reports the PSD and the
alignment error of every layer, and names layers with a high error (redraw them from the board).
When a flatten ends it reports the tone PSD, the flat PNG and the tones per element.
Each chat is bound to one board; tools called before `artboard_open` use the newest board in the
chat's folder (or create `.artboard/main`).

**Waiting without turns:** generate, branch and layers return a command such as
`node ".../bin/wait.js" "C:/game/.artboard/logo" 41`. Claude runs it in the background; it exits
when the round (or the PSD) is done, and Claude then calls `artboard_wait {waitSeconds: 0}`.

## Settings

Artboard's settings dialog (gear in the top bar):

| Setting | Default | |
| --- | --- | --- |
| Python command or path | auto (`python`, `python3`, `py -3`) | The interpreter with the packages above |
| Codex CLI path | `codex` on the PATH | npm `.cmd` shims on Windows work |
| Storage folder | `.artboard` | Boards folder inside the project |
| Image jobs at the same time | 4 (1-8) | Parallel Codex runs per board |
| Default export folder | `artboard-export` | Relative to the project |
| Notify | on | A Vice notification when a round or a PSD is done |

Stored settings also accept `codex.model` (passed as `-m`), `codex.args` (extra arguments),
`codex.env`, `codex.home` (instead of `$CODEX_HOME` / `~/.codex`) and `codex.timeoutMin`
(default 20).

## Image providers

Only GPT image generation through the Codex CLI is implemented
(`codex exec --skip-git-repo-check -s workspace-write - -i ref.png …` in the job's folder, the
prompt on stdin). Codex cannot make real transparency, so every prompt asks for a flat key-colour
background that Artboard keys out; when Codex fails to save the file, the image is recovered from
`~/.codex/generated_images/<session id>/`.

Providers live in `lib/providers/`. A provider is an object:

```js
{
  id: 'gemini',
  name: 'Gemini image',
  available(settings) /* -> Promise<{ok: true, version} | {ok: false, error}> */,
  run({ prompt, refs, cwd, outName, settings, onLog, signal })
    /* -> Promise<{file, sessionId, tokens, ms, log, recovered}>; writes <cwd>/<outName> */,
}
```

To add Gemini: write `lib/providers/gemini.js` with that interface, add it to `PROVIDERS` in
`lib/providers/index.js` and set the `provider` setting to `gemini`. Prompts, keying, jobs and
the board do not change.

## Layout of the code

- `backend.js`: the Vice side: tool handlers, the tab's API, live board views, dependency check,
  skill install, board flush on quit.
- `lib/board.js` (graph model, rounds, taste memory, crash recovery), `lib/store.js` (atomic
  JSON), `lib/prompt.js` (prompt builder: brief + taste memory + key-colour rules),
  `lib/jobs.js` (job runner), `lib/artboard.js` (the service), `lib/layers-pipeline.js`,
  `lib/transform.js`, `lib/flatten.js` (flatten tones, a background job), `lib/report.js` (tool result text), `lib/tool-specs.js`, `lib/settings.js`.
- `py/artboard_img.py` (deps, key, thumb, sheet, vectorize, resize, probe) and
  `py/artboard_layers.py` (align, psd, inspect) and `py/artboard_flatten.py` (flatten, psd),
  called through `lib/py.js`, `lib/layers.js` and `lib/flatten.js`.
- `ui/`: the tab (`core.js`, `graph.js`, `inspector.js`, `app.js`, `style.css`).
- `skill/SKILL.md`: the `/artboard` art-direction playbook. `bin/wait.js`: background wait.
- `reference/`: the hand-run scripts and prompts from the Crosshaven session the code was ported
  from (not used at runtime).

## Development

```
npm test
```

runs the graph model, the prompt builder (brief + taste memory), the job runner against
`test/fake-codex.js` (a fake executable that writes a PNG, and can fail, run slowly or "forget" to save it),
the service and the backend with a mocked Vice API, the Python key / sheet / vectorize / align
helpers on small fixture images, a PSD round-trip and the UI scripts. The real Codex CLI is never
run in tests, nothing goes to the network (Steam fetches are faked) and `~/.claude` is never
written. Tests that need Python are skipped when the packages are missing.

## License

MIT
