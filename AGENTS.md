# Sightline

Desktop app for local-first semantic photo search: Tauri 2 shell (`src-tauri/`, embeds the Python backend in-process via PyO3), Vite/React frontend (`frontend/`), Python FastAPI backend (`backend/`). See [README.md](README.md) for architecture.

**Read [VISION.md](VISION.md) before any UI or product change.** It defines what the app is, which surfaces exist and what is cut. If a task conflicts with it, the vision wins.

## Working unattended

You are usually running with nobody watching.

- Do not stop to ask questions. Choose the option that best fits VISION.md and record non-obvious choices in `docs/decisions.md` (what, why, date; two lines at most).
- Protected, do not edit: `VISION.md`, this file, and the assertions in existing tests. Never loosen a test to make it pass. Fix the code, or if the test is wrong, write why in `docs/decisions.md` and tighten or replace it with a stricter one.
- If you think the vision is wrong, write it to `docs/vision-questions.md` and keep working under the current vision.
- If the same failure survives 5 attempts, append what you tried and your best hypothesis to `BLOCKED.md`, then move on to the next task.
- Work on a branch named `agent/<topic>`. Commit after each fix with a message saying what changed and why. Never force-push.
- Do not add features, pages or settings that VISION.md doesn't list. Propose them in `docs/proposals.md` instead.
- Do not change git identity settings. Do not write absolute local paths, usernames or real names into committed files, docs or screenshots.
- **Never open the user's personal photo folders.** Test with generated fixtures (`scripts/gen_fixtures.py`; create it if missing) and public-domain images only. Screenshots go to the model provider, so they must show fixtures only.

## UI rules — apply to every UI change

Use at least one anti-slop pattern per change, and never ship the banned ones:

- **No ALL-CAPS text.** No `text-transform: uppercase` on headings, labels or badges. Sentence case, muted color, small size instead.
- **No status dots**, especially green pulsing ones. Status is text: "Indexing 5 of 23", "Paused", "Idle". Color the text amber when something is active.
- **No dot-separated microcopy** ("13 images · 1 folder"). Write a sentence: "13 images in 1 folder".
- **Sentence case** for headings and buttons. Buttons name the action and its object ("Stop indexing", not "Stop" or "Submit").
- **Every screen has designed empty, loading and error states**: say what happened, why, and offer the next action. No frozen screens, no bare spinners.
- **No layout shift**: fixed aspect-ratio cells, skeletons, stable scrollbar gutter. Honor `prefers-reduced-motion`.
- **Accessibility**: accessible names on every control, `aria-live` for indexing status and result counts, focus-visible rings, keyboard-navigable grids and dialogs, contrast-checked colors. This is an app, not a document: no skip link and no landmark boilerplate for its own sake.
- When writing or changing UI copy, load the `copy-unslop` skill. For layout and visual taste, load `ui-taste`.
- Use the design tokens for colors, spacing, radii and type sizes. No raw hex values or magic numbers in components. If no token file exists yet, create one first and use it everywhere.

## Desktop rules — it must not feel like a webview

- **No browser behavior.** Disable the default context menu app-wide, and provide a real context menu where right-click makes sense (on a photo: Open in folder, Copy path, Find similar, Remove from index). Disable page zoom (Ctrl+scroll, pinch, Ctrl+plus and minus), reload (F5, Ctrl+R), print and view-source. Disable text selection on chrome such as buttons and nav, but not in inputs or copyable values. No native image or link drag ghosts unless the drag is intentional.
- **No native controls for choices.** No `<select>`, `alert`, `confirm` or `prompt`. Use the shared primitives (one Select, Popover, Dialog, Tooltip, ContextMenu). If one is missing, add it once in the shared components and reuse it; never inline a one-off.
- **Overlays never shift layout.** Opening a select, popover, menu, dialog or the photo viewer must not move or resize anything else, and must not toggle a scrollbar. Popovers are portaled, collision-aware and stay inside the window.
- **Modal means modal.** The photo viewer and dialogs lock background scroll, trap focus, close on Esc and return focus to what opened them.
- **Photos fit.** Anything that shows a photo fits its container at any window size and aspect ratio and never overflows the viewport.
- **Window sizes.** Works from 640 px wide to 4K and 100% to 175% scaling. No horizontal scroll, nothing clipped or overlapping. Inputs shrink or truncate with ellipsis, never get cut off mid-control. Set a minimum window size in `tauri.conf.json`.
- **Remember state.** Persist window size and position, view mode, and last-used filters across launches.
- **Keyboard.** Arrow keys move through the grid, Enter opens, Esc closes, `/` and Ctrl+K focus search.

## Verifying UI changes

`cd frontend && pnpm ui:check` runs Playwright layout and state tests against the Vite app with mocked backend data and generated fixtures. It asserts geometry and state: no overflow or overlap at 640, 800, 1024, 1280, 1920 and 2560 px, overlays don't shift other elements, the photo fits the viewport, background scroll is locked, model cards only show valid state combinations, and the lint-style bans above. If `ui:check` doesn't exist yet, building it is the first task before any other UI work.

Every bug fix ships with a test that failed before the fix, when the bug is detectable by geometry or state.

For visual judgment, run the app and look at the real UI:

```bash
cd backend && SIGHTLINE_DEV=1 SIGHTLINE_FAKE_MODEL=1 SIGHTLINE_OCR=0 uv run python main.py  # serves :8000
cd frontend && pnpm dev                                                                     # serves :5173
```

These commands may be outdated since the backend moved in-process. If they fail, find the current way to run the frontend against fixtures and fix this section as part of the same task.

Open http://localhost:5173 in the preview browser, walk every view, and screenshot each state you touched (empty, loading and error included). If you can't view images, rely on `ui:check` plus DOM and geometry assertions instead of claiming visual verification.

## Feature process — mandatory for every feature or flow

1. **Implement** backend and frontend together; no feature is "backend only" or "API only".
2. **Test with fixtures.** Use generated and public-domain fixtures, including edge cases: empty library, huge library, corrupt or unreadable files, very wide and very tall photos, missing model. Cover empty, loading and error states, not just the happy path.
3. **Look at it.** Capture screenshots of every state you touched and judge the design. If a screen looks like "a bunch of text sitting there", has dead space or looks unfinished, redesign it before moving on. Iterate until it looks intentional.
4. **Review pass before the next feature**, ideally by a fresh subagent with no memory of the implementation: walk every flow end to end and check for bugs, dead buttons, half-finished flows, missing states, accessibility gaps, and direction problems (does it match VISION.md?). Fix findings in the same pass; do not accumulate a "fix later" list.
5. **Gates:** `uv run pytest tests -q` in `backend/`, plus `pnpm lint`, `pnpm build` and `pnpm ui:check` in `frontend/`, all pass. Then commit.

A feature is done when the tests pass and the screenshots show it working and looking deliberate, not when the code compiles.

## Tests

- Backend: `cd backend && uv run pytest tests -q`
- Frontend: `cd frontend && pnpm lint && pnpm build && pnpm ui:check`

## Licenses

- Never add a copyleft (GPL/AGPL/LGPL-only) runtime dependency to the shipped app. Check before adding one (pymupdf was AGPL and was replaced by pypdfium2 for this reason; pymupdf stays dev-only for tests).
- After changing any dependency (backend `pyproject.toml`, `frontend/package.json`, `src-tauri/Cargo.toml`), regenerate the in-app license inventory and commit it:
  `cd backend && uv run python ../scripts/gen_licenses.py`
  It is shown in Settings under "Third-party licenses" (`frontend/src/licenses.json`).
