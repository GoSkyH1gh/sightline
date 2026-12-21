# Run log — agent/polish-1 (unattended polish run)

Start: Mon Dec 21 18:42:19 GTBST 2026. Hard stop: 04:42 GTBST (10h). Stop condition: >= 6h elapsed AND last 2 consecutive audit rounds (different lenses) found zero new issues.

## Phase log

- 18:42 — Phase 0 done (7cf770c): ui:check oracle — Playwright + mockApi.ts + scripts/gen_fixtures.py (80 synthetic fixtures: photos/screenshots/wide 6000x400/tall 400x6000/corrupt/duplicates; gitignored). 4 smoke tests.
- 19:04 — Phase 1 failing tests committed (b43717d): viewer fit/scroll-lock/Esc-focus, overlay shift+bounds, model-card 5 states, layout at 6 widths x 100/125/150%, desktop behavior bans. 31 pass / 47 fail.
- 19:18 — Phase 1 all green (94c89e2), one commit per fix:
  - 06b43ea desktop guards (contextmenu/F5/Ctrl+R/zoom/print/view-source/ctrl+wheel/pinch prevented; skip link removed)
  - 3c6b696 viewer: absolute-fit img (tall image overflowed), wheel lock on backdrop
  - b840710 + a17e767 topbar wraps (no overlap/overflow 640..2560), tauri min size 640x480
  - 62cdb34 selects collision-aware (drop-up), list-only scrolling; overlay tests 9/9
  - 94c89e2 model cards: exact 5-state machine; backend dir_size inode-dedupe + skip/prune pytorch_model.bin (3x size bug fixed, 44 backend tests)
- 19:19 — Phase 2 starts: vision implementation in order (Locations out, Date view, titlebar status, Settings moves, states, context menu+persist, keyboard).

## Completed tasks

- Phase 0 oracle (ui:check harness + fixtures)
- Phase 1 all five known-problem groups as passing tests

## Decisions

- 19:18 Model on-disk size: skip pytorch_model.bin when model.safetensors exists (loader prefers safetensors) + inode-deduped dir_size. Advertised sizes are decimal; fmtBytes now decimal too.
- Playwright opens overlays via el.click() in no-shift tests so the harness's own scroll-into-view isn't counted as layout shift.

## 2026-12-21 19:38 — Phase 2.2–2.4 committed (1bc39a2)
One-window shell landed: titlebar (brand + index status popover + settings gear), search row
(filters popover + by-image + OCR toggle + View select), single PhotoGrid (flat Relevance /
month-grouped Date), overlays for Settings (Library first) and Duplicates, photo context menu,
POST /api/remove-file. Fixed during bring-up: dual gallery-head while a search loads; filters
popover overflowing the left window edge at 640px (now clamped). vision.spec.ts grew to 11
conformance tests. Gates: ui:check 80/80, backend pytest 45/45, typecheck/lint/build clean.

## 2026-12-21 19:52 — Phase 2.5–2.7 done (commit above)
States/copy polish: corrupt-thumb badge + test, sidebar copy removed, dead CSS removed,
native search-cancel hidden. Window-state plugin confirmed registered; view/filters
persistence tested; keyboard suite green. Screenshots of all surfaces in
frontend/tests/artifacts/screenshots (regenerate: pnpm ui:shots). ui:check 81/81.
Phase 2 complete -> Phase 3 audit loop next.

## 2026-12-21 20:55 — Phase 3 round 1 complete (f26ae0e, e50482c, states commit)
Round 1 lenses: keyboard/a11y (13 findings), states (14), geometry (4). Fixed and committed:
modal overlays (useModal), menu arrow keys + focus ring + scroll/resize close, shortcut leak
into modals, one-Esc-one-layer, viewer Z-zoom + copy/remove actions + folder/size details,
DocumentView scroll lock, Select two-sided clamp + resize re-clamp, toasts below titlebar,
vision status wording, failed-job visibility, human network-error copy, sticky error states
for search/library/duplicates/storage, models fallback fix, browser-mode folder CTA,
filters identity fix. ui:check 101/101, typecheck/lint/build clean.
