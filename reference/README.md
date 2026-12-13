# Reference material (from the Crosshaven logo session, 2026-12-13)

Working, hand-run versions of what Artboard must automate. Port the logic; do not ship these files as-is.

- `key_chroma.py`: Codex image gen cannot make real transparency (it claims to, it lies). Ask for a flat
  #00FF00 (or #FF00FF when the art uses green) background and key it out: alpha from the spill, despill
  edges, crop with padding. `KEY=magenta` env switches the key colour.
- `contact_sheet.py`: numbered grid of results on grey cells, yellow numbers. The user reviews rounds as
  ONE sheet, not one tab per image.
- `layers_align_psd.py`: layered PSD. Each element is drawn alone by Codex (with the approved logo
  attached as reference, complete including hidden parts), then aligned onto the reference
  (SIFT + RANSAC similarity, ECC refine, bbox fallback for featureless shapes) and stacked with
  psd-tools. Codex does NOT keep position/scale; the aligner fixes it. Cutting the flat image by
  colour zones was tried and rejected by the user as sloppy.
- `vectorize_vtracer.py`: SVG trace settings that worked.
- `flatten_tones.py`: turns each aligned element into truly flat colours (mean shift, K-means in
  CIELAB, merge near tones, 5x5 majority, fold specks) and one PSD layer per tone, so Magic Wand
  at tolerance 0 picks a face. Splitting into tones WITHOUT the smoothing / vote / speck steps gave
  speckled, useless layers. Ported to `py/artboard_flatten.py`.
- `prompts/`: real prompts that produced good results (new concept, refine with reference, recolor only,
  restyle flatter, one layer alone).

How Codex was driven: `codex exec --skip-git-repo-check -s workspace-write "<prompt>" -i ref.png` in the
output folder (positional prompt BEFORE `-i`). Without `-s workspace-write` it cannot save. It sometimes
fails to save even then: the image is still in `~/.codex/generated_images/<session id>/`, and the session
id is printed in the log as `session id: ...`; recover the newest PNG from there. 4 parallel runs worked.
A run is ~10-40k Codex tokens and 1-4 minutes.
