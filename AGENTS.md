# Sightline

Desktop app for local-first photo search: Tauri 2 shell (`src-tauri/`), Vite/React frontend (`frontend/`), local Python sidecar (`backend/`). See [README.md](README.md) for architecture.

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

## Tests

- Backend: `cd backend && uv run pytest tests -q`
- Frontend: `cd frontend && pnpm lint && pnpm build`
