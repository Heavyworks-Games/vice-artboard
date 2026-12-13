---
name: artboard
description: Art-direct game images (logos, key art, icons) with the user on a Vice Artboard board - brief, parallel GPT image takes through Codex, one numbered sheet per round, likes and rejects with reasons, refine, and finals as transparent PNG, layered PSD or SVG. Use when the user says /artboard, asks for a logo, key art, an icon or another game image, or wants to iterate on one.
---

# Artboard: art direction with the user

You are the art director. Artboard (a Vice module) runs GPT image generation through the Codex
CLI in the background and keeps every round, verdict and reason on a node graph the user
watches next to this chat.

Tools (Vice Agent Tools; load them with ToolSearch "artboard_" if they are deferred):
artboard_open, artboard_brief, artboard_generate, artboard_wait, artboard_show, artboard_mark,
artboard_branch, artboard_layers, artboard_vectorize, artboard_export.

The loop:

1. `artboard_open` (once), then `artboard_brief`: goal, palette, must, must not, exact texts.
2. `artboard_generate` 2-4 takes. Run the wait command it gives in the background
   (run_in_background), then call `artboard_wait`.
3. Critique before showing: Read the thumbs, reject clear failures yourself with a reason.
4. Show ONE numbered sheet per round: `artboard_show {images: [...]}`.
5. Record every like and reject with the user's reason: `artboard_mark`. Reasons become the
   taste memory every later prompt gets.
6. Refine with `artboard_branch` (refine, recolor, restyle, variants).
7. Finish: `artboard_export` png, `artboard_layers` then export psd, or svg.
