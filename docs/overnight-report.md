# Overnight report — agent/polish-1

Run: Mon Dec 21 18:42:19 GTBST 2026 -> Tue Dec 22 08:0x GTBST 2026 (~13.5 h).
User override at ~00:15 GTBST: extend past the original stop condition (>= 6 h AND 2 consecutive clean different-lens audit rounds) to a hard stop of 08:42 GTBST 2026-12-22 (14 h total); the original condition stayed as a CHECKPOINT only (it never triggered — every round found something). Full per-round detail with timestamps: docs/run-log.md (347 lines, rounds 7-22 + phase 0-2 entries).

## What changed

Phases 0-2 (start of run): Playwright `pnpm ui:check` oracle with generated fixtures only (scripts/gen_fixtures.py: thousands of photos, very wide/tall images, corrupt files); phase-1 failing tests written first, then fixed one by one with a commit each; then the VISION.md implementation — Locations page/map/GPS removed, Timeline became the Date view of the main grid (Relevance/Date, month headers), Activity became titlebar indexing status + popover, Library and Duplicates moved into Settings with the Folder filter, first-run onboarding flow, empty/loading/error states for every screen, custom context menu on photos, persisted window size/position/view mode, minimum window size, keyboard map (arrows, Enter, Esc, "/", Ctrl+K).

Phase 3 audit loop (rounds 7-22, each: fresh read-only subagent lens -> failing test or probe first -> fix -> gates -> commit):

- Round 7 (corrupt/hostile data): SQLite quarantine+recreate, corrupt job payloads tolerated, unique/GC'd tmp files, reset epoch guard, PDF render clamp+cancel, atomic model seed, model-load quarantine, render 404 mapping.
- Round 8 (layout): dead CSS removed, unified settings width, per-theme danger tokens, light-theme contrast fixes.
- Round 9 (concurrency + boot): double-click-proof destructive confirms, single-flight searches/polls, settings PUT newest-wins, per-model busy sets, blob in-flight dedup, bounded initial grid window, backend FAISS lock, epoch checks under lock, remove-folder race fixes, watcher enqueue-first, boot on a dedicated thread with 30-min readiness + human-readable errors. Found+fixed a real bug: onboarding "Finish without indexing" discarded the picked model.
- Round 10 (copy/a11y + durability): jargon removal, roving tabindex, accessible Select, aria-live announcements, boot catch-up scan, auto_watch across restarts, atomic token write, thumb regen on corruption. Found+fixed a real Windows boot blocker: uvicorn's `fd=` handoff is Unix-only — replaced with port=0 + port learned from uvicorn's log line; scripts/embed_smoke.sh gates it (EMBED_READY verified).
- Rounds 11-13: security (round 11), packaging, a11y, perf, coverage, chaos lenses.
- Round 14 (kbd/i18n/desktop bans): banned browser shortcuts in the shell, desktop-behavior regression pins.
- Round 15 + A4: skipped-file accounting in job phases.
- Round 16: security audit fixes + docs accuracy (README vs actual behavior).
- Round 17a/b/c: accessibility deep-dive; performance at 53k rows measured and fixed; packaging & embed-boot hardening.
- Round 18a/b/c: hostile-timing backend fixes; lightbox/document auto-retry on corrupt images; blob-cache in-use refcounts; two-step arm on remove-folder; copy pass.
- Round 19: flow pins (picker cancel/success, factory-reset -> onboarding, slider snap-back, UNC 400, compact during search); structured phase contract (jobs.phase_args JSON column — no more English-regex parsing of phase strings in the frontend); keyboard audit fixes (Ctrl+Z no longer leaks outside text fields). i18n audit: remaining items are questions for the human (below), not implemented.
- Round 20: keyboard-shortcuts section in Settings > About (pinned); durability fixes (orphan FAISS vectors tombstoned at boot, worker survives failed finish-writes, friendly sqlite disk-full errors, factory reset wipes removed_paths); hostile-filesystem fixes (junction-loop pruning, jfif/tif/tiff, trailing space/dot names skipped, 2 GiB hash cap).
- Round 21: concurrency fixes (ABBA lock inversion fixed — reproduced deadlock, transaction nesting guards, watcher flush TOCTOU, upload semaphore, hot endpoints off the event loop via to_thread); frontend blob-cache overhaul (in-use refcounts, inflight coalescing with aborted-signal skip, deferred revokes, idle eviction sweep, hard LRU cap that never revokes a live <img>, PDF render cache folded in, per-key fetch budget). Fixed two subtle round-21 regressions before committing: load effects no longer re-run on loadedFor (that aborted the onError retry's AbortController), and blobFetchAttempts double-counting (which made permanently corrupt files never show the error badge).
- Round 22 (audit-sec22, ~70 live probes against a real uvicorn boot): verified the auth/CORS/host/traversal posture is solid; fixed the one HIGH — unbounded /search query froze the whole process (2 MB query -> FTS5 OR-expression took 471 s in SQLite alone; now query capped at 512 chars + 32 FTS terms + in-indexer truncation); MED — /index now rejects UNC paths (no SMB session to a remote host); LOW — GET / is now token-gated (was an unauthenticated fingerprint oracle); LOW — /api/render width quantized to 200 px steps + render semaphore(2) bounds the page x width cache and CPU.

## Key decisions

See docs/decisions.md. Notable: SQLite single connection with TTL caches; FAISS clone-on-save for lock-free reads (accepted memory spike); quarantine policy for corrupt DB/model files; 400 ms two-step destructive confirms; token in memory only for embedded builds (no .token file written); dev-mode /dev/token kept for the vite dev flow.

## BLOCKED.md

"Nothing currently blocked." No finding survived 5 attempts this run.

## Remaining known problems / trade-offs

- _save_index clones the FAISS index on save: memory spike on multi-GB indexes (accepted to keep search responsive during indexing).
- Long indexer.lock holds (compact / remove_folder) still stall searches for the duration (conc21 F3 — documented, chunking not implemented).
- Model lock can convoy concurrent searches during a model load/switch (conc21 F8 — documented).
- count_files can be ~2 s stale (by design).
- Skipped-file count (A4) is tracked but not surfaced as its own UI element yet.
- /dev/token, /docs, /openapi.json are unauthenticated in SIGHTLINE_DEV=1 builds only (any local process can steal the token there); release/embedded builds require the token everywhere.
- .token file mode 0600 is not enforceable on Windows (POSIX bits ignored); compensated by the %LOCALAPPDATA% parent ACL; embedded mode writes no token file at all.
- Token is in the process environment (readable by same-user processes via PEB on Windows) — platform limitation; per-launch random 256-bit token limits replay.
- Token-gated endpoints expose data_dir / models_dir / indexed_folders to a compromised renderer — accepted for the intended client.
- Unsigned installer will trigger Windows SmartScreen; NSIS installer has a 2 GB ceiling (relevant for bundled models).
- i18n: no extraction layer (~340 hardcoded literals); terminology split (photos/library/index) unresolved — see questions.
- Round-21 blob overhaul dropped per-navigation abort of stale media fetches (unmount-only abort now); requests are coalesced via inflight dedup and bounded by the per-key fetch budget, but rapid arrow navigation can still fetch each visited image once.

## Vision questions (docs/vision-questions.md)

Settings nav granularity vs VISION's coarser list; on-disk vs advertised model sizes on cards (~3x difference from HF blob+symlink layout); month grouping in Date view; duplicates keep-a-chosen-copy; per-model indexes vs re-index on switch; EXIF GPS/locations removed — needs a new vision entry if wanted; terminology noun to unify before translation; i18n readiness (no catalog, hardcoded English months, inline plurals).

## Proposals (docs/proposals.md)

Not implemented — require explicit user approval in chat.

## Final gates (at stop, all green)

- backend: `uv run pytest -q` — 148 passed, 1 skipped
- frontend: `pnpm typecheck`, `pnpm lint`, `pnpm build` clean; `pnpm ui:check` — 187 passed / 0 failed
- rust: `cargo check --no-default-features` and `--release` — 0 warnings
- `bash scripts/embed_smoke.sh 90` — embed smoke OK (EMBED_READY)
- Working tree clean; nothing pushed to any remote; branch agent/polish-1, HEAD f7c903d.
