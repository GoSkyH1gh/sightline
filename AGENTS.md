# Sightline

Desktop app for local-first photo search: Tauri 2 shell (`src-tauri/`, embeds the Python backend in-process via PyO3), Vite/React frontend (`frontend/`), Python FastAPI backend (`backend/`). See [README.md](README.md) for architecture.

## UI rules — apply to every UI change

Use at least one anti-slop pattern per change, and never ship the banned ones:

- **No ALL-CAPS text.** No `text-transform: uppercase` on headings, labels, or badges. Sentence case, muted color, small size instead.
- **No status dots**, especially green pulsing ones. Status is text: "Indexing 5/23", "Paused", "Idle". Color the text amber when something is active.
- **No dot-separated microcopy** ("13 images · 1 folder"). Write a sentence: "13 images in 1 folder".
- **Sentence case** for headings and buttons. Buttons name the action and its object ("Stop indexing", not "Stop" / "Submit").
- **Every screen has designed empty, loading, and error states**: say what happened, why, and offer the next action. No frozen screens, no bare spinners.
- **No layout shift**: fixed aspect-ratio cells, skeletons, stable scrollbar gutter. Honor `prefers-reduced-motion`.
- **Accessibility**: landmarks, skip link, `aria-live` announcements, focus-visible rings, keyboard-navigable grids and dialogs, contrast-checked colors.
- When writing or changing UI copy, load the `copy-unslop` skill. For layout and visual taste, load `ui-taste`.

## Verifying UI changes

Run the app, then look at the real UI in the browser preview before claiming it works:

```bash
cd backend && SIGHTLINE_DEV=1 SIGHTLINE_FAKE_MODEL=1 SIGHTLINE_OCR=0 uv run python main.py  # serves :8000
cd frontend && pnpm dev                                                                     # serves :5173
```

Open http://localhost:5173 in the preview browser, walk every view, and screenshot each state you touched (empty/loading/error included). `pnpm lint` and `pnpm build` must pass.

## Feature process — mandatory for every feature or flow

1. **Implement** backend + frontend together; no feature is "backend only" or "API only".
2. **Test with real files.** Use real, non-confidential files (samples from the user's Downloads, real photo folders with GPS, generated fixtures for edge cases). Never test only with synthetic happy paths; cover empty/loading/error states too.
3. **Screenshot-verify in the preview browser.** Drive the real UI, capture a screenshot of every state you touched, and actually look at the images. Judge the design: if a screen looks like "a bunch of text sitting there", dead space, or unfinished, redesign it — do not move on. Iterate: screenshot, judge, fix, re-screenshot until it looks intentional.
4. **Review pass before moving to the next feature** (do it yourself or spawn a subagent): walk every flow end-to-end in the UI, and check for bugs, dead buttons, half-finished flows, missing empty/error states, lazy UI, a11y gaps, and direction problems (is this the right product shape?). Fix findings in the same pass; do not accumulate a "fix later" list.
5. **Gates:** backend `uv run pytest tests -q` passes, `pnpm lint` and `pnpm build` pass, then commit.

A feature is done when the screenshots show it working and looking deliberate — not when the code compiles.

## Tests

- Backend: `cd backend && uv run pytest tests -q`
- Frontend: `cd frontend && pnpm lint && pnpm build`

## Licenses

- Never add a copyleft (GPL/AGPL/LGPL-only) runtime dependency to the shipped app — check before adding one (pymupdf was AGPL and was replaced by pypdfium2 for this reason; pymupdf stays dev-only for tests).
- After changing any dependency (backend `pyproject.toml`, `frontend/package.json`, `src-tauri/Cargo.toml`), regenerate the in-app license inventory and commit it:
  `cd backend && uv run python ../scripts/gen_licenses.py`
  It is shown in Settings under "Third-party licenses" (`frontend/src/licenses.json`).
