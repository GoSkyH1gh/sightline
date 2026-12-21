# Overnight report — agent/polish-1

Run: Mon Dec 21 18:42:19 GTBST 2026 -> Tue Dec 22 (stop condition: >= 6h AND last 2 consecutive different-lens audit rounds clean; hard stop 04:42).

## What changed (summary; full detail in docs/run-log.md)

Phases 0-2 (earlier in the run): Playwright `ui:check` oracle with generated fixtures (incl. thousands of photos, wide/tall/corrupt files), phase-1 failing tests fixed one by one, then the VISION implementation (Locations removed, Timeline -> Date view of the grid, Activity -> titlebar status, Library/Duplicates into Settings + folder filter, first-run/onboarding, empty/loading/error states everywhere, context menu, persisted window state, keyboard map).

Phase 3 audit loop (this session's rounds):
- Round 7 (corrupt/hostile data): SQLite quarantine+recreate, corrupt job payloads tolerated, unique/GC'd tmp files, reset epoch guard, PDF render clamp + cancel, atomic model seed, model-load quarantine, render 404 mapping. 9 backend pins (56/56).
- Round 8 (layout): dead CSS removed (~150 lines incl. media-query rules), merged duplicate media queries, unified settings width, danger tokens per theme, light-theme contrast, plus the earlier layout batch.
- Round 9 (concurrency + boot): double-click-proof destructive confirms, single in-flight similar/visual search, remove-from-index guard + 404-as-done, settings PUT newest-wins, per-model busy sets, poll single-flight, blob in-flight dedup, bounded initial grid window, backend FAISS lock for duplicates, epoch check under lock, save-version guard, remove-folder race fix, watcher enqueue-first, failed-job delete unblocked, storage TTL cache; boot on a dedicated thread, 30min readiness with human copy + keep-polling, setup failures non-fatal, plain-language startup errors.
- Round 9 tests: boot.spec.ts (slow boot screen, settings-failure retry, hardware-failure onboarding, finish flow), 4 double-click specs. Real bug found: onboarding "Finish without indexing" discarded the picked model.
- Round 10 (copy/a11y + durability): jargon removal, unified wording, roving tabindex on thumb actions, Select accessible name + listbox ownership, aria-live status announcements + document.title, shared phase labels; boot catch-up scan for offline changes, auto_watch across restarts, stricter is_installed, shared model quarantine loader, readiness error shows log tail, atomic token write, thumb regen on corruption, atomic settings save.
- Runtime smoke found a real boot blocker on Windows: uvicorn's `fd=` handoff is Unix-only; replaced with port=0 + port learned from uvicorn's log line (scripts/embed_smoke.sh now gates this; EMBED_READY verified).

## Key decisions
See docs/decisions.md (settings sections, button copy, Esc routing, pause poll, save-clone trade-off, SQLite single connection, 400ms confirm threshold, quarantine policy, etc.).

## BLOCKED.md
Nothing blocked. See BLOCKED.md.

## Remaining known problems / trade-offs
- _save_index clones the FAISS index for lock-free writes: a memory spike on multi-GB indexes (accepted to keep search responsive).
- Single SQLite connection serializes API reads behind indexer batch commits; TTL caches absorb it.
- /api/files does a per-page COUNT(*) per request (needed for correct totals).
- Paused jobs still wake on a 0.5s safety poll in addition to events.
- Readiness deadline is 30 min; a truly hung backend still needs an app restart.
- Durability audit's informational item: dxdiag temp file on kill -9 (OS cleans up).

## Vision questions
See docs/vision-questions.md (settings granularity, on-disk vs advertised model sizes, month grouping, duplicates keep-choice, per-model indexes, map view).

## Proposals (not implemented, not in VISION)
See docs/proposals.md.

## Final gates (at stop)
- backend pytest: see run-log tail (56/56 at last run)
- frontend: typecheck/lint/build clean, ui:check 125/125 at last run
- cargo check --no-default-features clean; scripts/embed_smoke.sh green (EMBED_READY)
- Final audit rounds: ROUND11A / ROUND11B results here.
