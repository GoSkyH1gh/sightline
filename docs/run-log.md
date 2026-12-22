# Run log — agent/polish-1 (unattended polish run)

Start: Mon Dec 21 18:42:19 GTBST 2026. USER OVERRIDE (~00:15 GTBST): run extended overnight, hard stop 08:42 GTBST 2026-12-22 (14h). The original stop condition (>= 6h elapsed AND last 2 consecutive audit rounds with different lenses found zero new issues) is now a CHECKPOINT only: when it triggers, log an interim entry and CONTINUE with the next queued work item. Never push; keep the tree clean at every commit.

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

## 2026-12-21 21:34 — Phase 3 round 2a committed (5a95a2)
- PhotoGrid windowing (bounded mounted cells for 20k rows), poll memoization, Esc topmost-overlay routing (Lightbox/DocumentView now .overlay-full and rendered last in DOM), ErrorBoundary, sticky error flags, Show-all-photos on similar/visual results, first-run indexing state, busy aria.
- New specs focus(11)/states(7)/bugs(5)/perf(1); mock gained searchDelay. Gates: ui:check 107/107, backend 44/44, typecheck/lint/build clean.
- Fixed during bring-up: overlay DOM order (viewer was before modals, so Esc closed the wrong layer); desktop walkthrough now expects stacked settings-under-dups.
- Next: ux-flow findings (aria-live noise, double-click guards, dups double-reload, stale ?q=, dead code), then copy-voice batch with copy-unslop, then perf/backend follow-ups, fresh audit lenses.

## 2026-12-21 21:45 — ux-flow findings fixed
- Removed noisy aria-live from the index-status button (App live region covers it).
- Job actions (pause/resume/cancel/retry/stop-all) now have in-flight + 1s per-job-per-action guards; regression test proves 5 rapid clicks = 1 POST.
- Duplicates no longer reloads twice after a successful trash (single reload via live bump; failure path still reloads).
- Similar/visual search clears a stale ?q= from the URL (regression test).
- Filter effect: month/kind now filter client-side from raw results; only folder changes re-hit the server (dead branch removed).
- Removed dead getProgress export + Progress interface.
- ui:check 109/109, typecheck/lint clean. (Note: Playwright route.continue() double-invokes the counting handler; tests that count requests must fulfill directly.)

## 2026-12-21 21:55 — copy-voice batch
- Removed every dev-internals leak from UI copy: SIGHTLINE_DEV hints, "local server",
  "Python x.y" row (now a Privacy row: "stays on this device"), boot-screen wording,
  ApiError network messages, backend hardware reasons (no more DirectML), licenses
  group title regenerated via gen_licenses.py.
- Buttons now name action+object: Pause/Resume/Stop indexing, Retry job, Retry download,
  Open data folder, Stop all indexing (unchanged).
- Raw backend phases mapped to plain words in the indexing popover, with "5 of 23" format.
- Raw model ids hidden from model cards (kept as data-model-id for tests).
- "recommended" -> "Recommended"; device labels "GPU (DirectML)"/"CPU only" -> "GPU"/"CPU".
- "Show in folder" unified to "Open in folder" everywhere.
- Storage stats rewritten as a sentence; "N queued" -> "N jobs queued"; semicolon toast split;
  onboarding hardware-fallback line rewritten as sentences; OCR jargon dropped from the toggle hint.
- "Reset everything" row relabelled "Danger zone" (button keeps the action).
- Decisions: kept in-card "Delete" (card is the object; aria-label is "Delete <label>");
  kept generic "Try again" on shared RetryButton (the surrounding state names the object).
- Gates: ui:check 109/109, backend 44/44, typecheck/lint/build clean.

## 2026-12-21 22:20 — interaction batch (audit-interactions) + perf highs (audit-perf-read)
- Search race: one shared seq + abort across text/visual/similar lanes; only the newest response writes results (tested with reversed latency).
- Drop handling: overlay only for real file drags; image drop accepted by extension when MIME is empty; drops behind any open overlay are ignored; empty drop hints at Settings > Library; paste of an image triggers visual search (tested).
- Emptying the search field returns to browse mode (tested).
- Folder add/re-index/remove and model switch have in-flight guards (no double-queued jobs); error toasts now say what to do next.
- Modal scroll lock: useModal freezes body scroll + overscroll-behavior contain (tested: wheel over Settings doesn't scroll the grid).
- DocumentView: wheel scrolls the extracted-text panel itself.
- PhotoGrid: O(log n) windowing (memoized offset table + binary search, rAF-throttled scroll), measured month-header height instead of hardcoded 44, memoized Cell kills the per-render context-menu closure, roving tabindex (one tab stop per grid, tested).
- loadMore offset reads a ref (no skipped pages on concurrent refresh); Thumb retry timer cleared on unmount.
- Folder filter options with duplicate basenames show the parent dir.
- Perf: boot reconcile is one id-set difference over the FAISS id map (was per-row reconstruct); blob cache has per-kind hard caps (thumbs 600, full images 12) with true-LRU fallback; thumb IO rootMargin 400->150; mock honors top_k.
- Backend: atomic claim_next_job (BEGIN IMMEDIATE + conditional UPDATE); corrupt faiss.index quarantined instead of blanket metadata wipe; _save_index clones and writes outside the lock; PDF render caps both axes at 4096px; remove-file tombstone+delete in one transaction; generic 500s on explorer/similar routes; jobs.stop() unpauses; data-dir lock file (second process exits with a clear message); boot progress copy de-jargonated; gen_licenses friendly errors; embed.rs passes a held listen fd to uvicorn (port race gone), cargo check clean.
- Gates: ui:check 115/115, backend 44/44, typecheck/lint/build/cargo clean.

## 2026-12-21 22:30 — copy-leftover batch (audit-copy2)
- Human error copy for API validation failures (kind/month/threshold/confirmation/503s) instead of raw param names; "Use POST /api/model" route leak -> "Switch the model from Settings, under Search quality."
- Removed "pip" from the models description; storage hints no longer say vectors/database.
- "By image" -> "Search by image"; LibrarySection "Browse" -> "Browse folders", "Re-index" -> "Re-index folder".
- Em dashes removed from Titlebar tooltip/phase separator and index.html meta.
- PHASE_LABELS gains ocr: "Reading text in images".
- ApiError fallback: "Something went wrong (error N)"; Duplicates fallback sentence; ErrorBoundary shows generic copy and console.errors the real error; BackendDown raw traceback moved inside the collapsed startup-log details.
- Gates: ui:check 115/115, backend 44/44, typecheck/lint clean.

## 2026-12-21 22:50 — layout-audit batch (audit-round8) + perf mediums
- CSS: danger colors moved to --danger-* tokens (one definition per theme); popover
  shadows use --shadow-lg; invalid `translate: no` removed; .index-status
  nowrap (no titlebar layout shift); light-theme accent text uses --accent-text
  (AA contrast); filter chips truncate with ellipsis; select lists capped at
  100vw-16px with a measured horizontal clamp; select option labels ellipsize;
  focus-visible ring kept on both text inputs; viewer loading states have
  visible text (no bare spinners).
- Fixed a real bug the new tests caught: .overlay-full > div 860px cap also
  matched lightbox children (viewer capped at 860px on wide windows) — now
  scoped to .settings-view only; viewer fills the window at 2560px (tested).
- PhotoGrid ArrowUp/Down used offsetTop on position:relative cells (always ~0,
  vertical arrows did nothing) — now compares getBoundingClientRect (tested).
- Repaired a broken CSS brace from the chip patch (grid had collapsed to one
  column); brace-balance check added to the loop.
- Perf mediums: /status COUNT(*) has a 2s TTL cache invalidated on any files
  write; timeline refetch throttled to 10s; gridItems no longer re-sorts per
  page (backend order used); token refresh only on 401 with a 5s cooldown;
  remove/trash use lite id+hash lookups (no 200KB ocr_text); jobs wake paused
  waiters on cancel/stop.
- Gates: ui:check 118/118, backend 44/44, typecheck/lint clean.

## 2026-12-21 22:41 — corrupt/hostile-data batch (audit-round7 highs), commit 7ff3a30
- db.py: corrupt SQLite file quarantined to sightline.db.corrupt-<ts> (plus -wal/-shm) and recreated fresh; corrupt job payloads tolerated by list_jobs/has_pending_job and the queue worker.
- indexer: index checkpoint tmp names unique per writer (pid-thread-ns-seq) and GC'd at boot; reset_index bumps an epoch and a running index_folder aborts via _check_epoch instead of interleaving; _process_pdf checks cancel between pages and clamps page renders to 4096px on both axes; os.walk logs scan errors; unhashable files get unique err-<size>-<pathhash> sentinels.
- model_store: seeding from the default HF cache copies into a .seeding-<pid> dir then renames (no half-seeded model dirs).
- main: a model dir that fails to load at boot is quarantined (.corrupt-<ts>) and re-downloaded once; /api/render maps PdfiumError to 404.
- New pins: backend/tests/test_corrupt_data.py (9 tests). Gates: backend 53/53.

## 2026-12-21 23:19 — round-9 audits (concurrency + boot) fixed, commits 5332e9f + boot.spec
- Concurrency fixes: 400ms double-click guard on all two-step confirms (reset/factory/model delete/dups trash) + arm-timer cleanup; nested overlays restore prev body overflow; remove-from-index per-path guard with 404-as-done; single in-flight similar/visual search; settings PUT newest-wins; per-model busy sets with 404-as-success; status poll single-flight; blob/render in-flight promise dedup; viewer/doc detail fetch aborts per navigation; PhotoGrid initial window bounded to 60 rows.
- Backend races: find_duplicates reconstruct+search under indexer lock; epoch re-checked under lock before batch commit and deletion pass; _save_index version guard vs stale clone overwrite; /index cancels pending remove_folder for same folder; watcher enqueues first (atomic dedup) then marks dirty; failed model jobs no longer block delete; /api/storage 20s TTL cache + invalidation.
- Boot: backend now boots on a dedicated thread (embed::start_async + BackendState::starting) so the boot screen paints during import; readiness deadline 30min, timeout shows human copy and keeps polling; setup data-dir/tray failures become a managed failed state instead of a panic; data-dir/model-dir OSErrors -> plain-language startup errors; corrupt DB that can't be renamed starts fresh at suffixed path; model labels instead of raw ids in boot copy/onboarding/About; token write failure logged.
- Real bug found by new boot tests: "Finish without indexing" discarded the model picked in onboarding (finish(null)) — now passes the selection.
- New tests: boot.spec.ts (4: boot screen during slow boot via new mock bootDelay knob, settingsFail retry recovery, hardwareFail onboarding fallback + model POST, finish-skips-model-POST), 4 double-click guard specs in bugs.spec.ts, 3 backend race pins (56/56). Gates: ui:check 125/125, backend 56/56, typecheck/lint/cargo clean.

## 2026-12-22 00:10 — round-10 audits (copy/a11y + durability) fixed
- Copy: removed leftover jargon ("Database, vector index", "(OCR)" x4, "Embedding model",
  "Hugging Face" in model section, "search index" stat), section title unified to
  "Search quality", sentence-case microcopy fixed, toast punctuation unified,
  result-count wording unified ("N matches" / "N similar photos"), duplicates button
  now names the action ("Move duplicates to the recycle bin")
- A11y: thumb action buttons join the roving tabindex (one tab stop per cell);
  Select accessible name includes the current value + aria-controls to the listbox;
  indexing status transitions announced via aria-live (not per poll) and reflected
  in document.title; PHASE_LABELS shared via format.ts and used on model cards
- Durability: boot enqueues a catch-up scan for every registered folder (offline
  changes were invisible after restart); watcher honors auto_watch across restarts;
  is_installed requires weights + config.json (weights-only partial downloads no
  longer wedge model switching; boot and switch share one quarantine+retry loader);
  readiness error now includes the captured log tail (data-dir-lock message visible);
  thumb tmp GC covers .*.tmp.jpg; thumb tmp names unique per writer; _save_index
  rename under the lock; atomic token write; /api/thumb regenerates corrupt thumbs;
  settings save is one transaction; stale model-seed dirs GC'd at boot;
  localStorage writes guarded
- test_model_store fixtures updated to the stricter is_installed contract (weights need
  config.json) — recorded in docs/decisions.md
- Gates: backend 56/56, ui:check 125/125, typecheck/lint/cargo clean

## 2026-12-22 00:20 — REAL bug found by runtime headless smoke: uvicorn fd= path is Unix-only
- scripts/embed_smoke.sh runs the shell headless (SIGHTLINE_EMBED_TEST=1, fake model)
  and requires EMBED_READY. It FAILED: uvicorn's Config(fd=...) branch is
  `# pragma: py-win32` (Unix-only) and this Windows Python build lacks
  socket.AF_UNIX, so the in-process backend could not start on Windows at all
  since the fd-handoff commit. cargo check could not see this.
- Fix: uvicorn now binds 127.0.0.1:0 itself (no bind-release-rebind race at all) and
  the readiness thread learns the assigned port from uvicorn's "Uvicorn running on"
  log line via the log ring; BackendState.listener/bind_listener/raw_fd removed.
- Verified: EMBED_READY http://127.0.0.1:51550, smoke script green.

## 2026-12-22 00:15 — user override: run extended to 08:42 GTBST; 6h/2-clean-rounds rule becomes a checkpoint
- Round 11 audits spawned; then queue: security/exploit-surface audit of the backend API, packaging/build readiness (tauri.conf, icons, updater decision documented only), Windows embed-boot path audit + embed_smoke hardening, a11y deep-dive, perf at 50k+ scale, docs accuracy, test-coverage gaps, then rotating fresh lenses.

## 2026-12-22 00:14 — docs accuracy batch (queue item 5)
- README.md: features bullets rewritten to match the app (documents indexed, Relevance/Date views, duplicates in Settings, no Locations page); %APPDATA% -> %LOCALAPPDATA%; port-0 uvicorn boot described; API sketch table updated (removed /api/locations, added models/settings/storage/render/file/timeline rows); old Tests section replaced by full gate list (backend pytest, pnpm ui:check, embed_smoke.sh, typecheck/lint/build, cargo check); Limitations no longer claim documents are unplanned.
- frontend/README.md: stock Vite template text replaced with real layout/commands/gates doc.
- Committed as 416df8a. Round-11 security + packaging audits still running.

## 2026-12-22 00:20-00:45 — round-11 audits (security + packaging) fixed
- Backend security (12 findings, 0 high): app-level bearer auth with bytes-safe compare (non-ASCII creds now 401, was a 500), dev-only CORS origins in release, TrustedHost allowlist (127.0.0.1/localhost/tauri.localhost), token file only written in standalone mode (SIGHTLINE_EMBED), serve-time resolve-and-compare re-check on /image + /api/thumb + /api/render + /api/search-similar (symlink/TOCTOU), /index refuses its own data dir, error details no longer leak absolute paths, SQL f-string columns now whitelist-checked (no more assert), upload image decode moved off the event loop. New tests/test_security.py: 12 tests (68 passed total, 1 skip: symlink needs privilege Windows lacks). Commit ec83a78.
- Rust/packaging (11 findings, 2 high): HIGH boot bug fixed — frontend polled backend_base_url once at init and could keep the :8000 default forever, leaking the bearer token to anything on port 8000; now base URL + token are polled together until both are set, with a tauri-shell mock boot test proving no request hits :8000 (0c5c344, ui:check 126/126). Token now from OsRng (was thread_rng); SIGHTLINE_EMBED=1 set by shell; dev CORS origins now debug-build-only; bootstrap calls os.add_dll_directory explicitly; opener capability scoped to allow-reveal-item-in-dir; release profile lto=thin/codegen-units=1/strip; vcruntime140_threads.dll bundled (bundle json + build.rs); build-release.ps1 excludes tests/.pytest-tmp and nul; embed_smoke.sh hardened (mktemp, trap kills pid, fails fast) + new --release mode staging the real bundle layout (45622d2, 02f11cb). Decisions logged in docs/decisions.md (no updater in v1, connect-src rationale, no rate limiting, /index threat model).
- Gates: backend 68+1skip, ui:check 126/126, typecheck/lint/build clean, cargo check clean, debug embed_smoke EMBED_READY. Release-mode smoke running in background.

## 2026-12-22 00:50 — round-12 audits: a11y fixed (19 findings), release smoke green
- a11y deep-dive (19 findings: 1 high, 6 medium, 11 low) all fixed: HIGH Ctrl+K escaped the Settings/Duplicates modal trap; Esc now yields to an open Select listbox; thumb action buttons named per file; viewer/page counters aria-live; status button name+aria-controls; failed jobs in their own ul; model manager role=group; Row hints wired via aria-describedby (array children handled); batch input gets role=alert error; confirm buttons aria-live; overlay initial focus on dialog root; keyboard context menu uses cell rect; loading grid role=status; Select describedBy prop; border tokens raised to >=3:1 both themes (dark #666666/#7d8290, light #8a8a8a — measured, first light pick failed at 2.78:1 vs #f4f5f7 and was darkened); text-3 -> #9095a1 (4.78:1); forced-colors block. New tests/ui/a11y.spec.ts (12 tests). ui:check 138/138, typecheck/lint clean.
- Release-mode embed smoke PASSED in staged bundle layout (EMBED_READY on 127.0.0.1:62259) after staging the bundle '.' DLL mapping explicitly (first attempt proved the point: exe alone cannot resolve its static python310.dll import). scripts/embed_smoke.sh --release now stages exe+DLLs+pyembed+backend from the uv runtime offline.
- Round-12 perf audit measured at 50k rows: only 3 real slow spots — /api/duplicates 7.5s (efSearch), /api/files deep offset up to 196ms (keyset fix measured 1ms), /api/timeline 128ms (covering-index fix measured 2.1ms); boot's 50k cost ~160ms; frontend grid at 50k rows = 60fps/42MB heap (fine). Coverage audit: 31 gaps (7 high). Fixes queued next.

## 2026-12-22 01:10 — round-12 perf fixes (all from measurements)
- /api/files: keyset cursor (before=sort_date|id) alongside offset; frontend load-more now sends the cursor (pinned by perf.spec: no deep offsets, no duplicate tiles). Folder filter dropped COLLATE NOCASE to use idx_files_folder_sort. COUNT total computed before the cursor clause (both backend and mock). Backend: 196ms @49.8k offset -> O(limit).
- /api/timeline: GROUP BY on covering idx_files_ym + per-bucket LIMIT 1 sample instead of MIN(id) full scan (measured 128ms -> ~2ms).
- /api/duplicates: dup scan sets hnsw.efSearch=16 (restored in finally) — measured 7.5s -> ~2.1s at 50k, same groups; test pins efSearch restoration.
- hardware: detect_cached() with 24h disk cache in the data dir + in-process memo; /status and /api/hardware use it, /api/hardware?refresh=1 re-probes. Cuts the ~10s first-probe from boot on slow-PS machines.
- Frontend at 50k rows measured fine (60fps, 42MB heap) — no change needed. Gates: backend 73 passed+1 skip, ui:check 139/139, typecheck/lint/build clean.

## 2026-12-22 01:20 — coverage round-12 HIGH gaps done (backend)
- tests/test_flows.py (8 tests) closed the 5 backend HIGH gaps and caught 2 real bugs: removed_paths table (remove-from-index persisted, re-add only when mtime changes; cleared on remove-folder/reset/model-wipe) and switch-model rollback via payload prev_model/prev_device. Upload guards pinned: not-indexed 400, empty 400, >25MB 413, bomb 400 (not 500), top_k 422. Backend suite 81 passed + 1 skip.

## 2026-12-22 01:30 — coverage round-12 UI HIGH gaps done
- document.spec.ts (3 tests) + mockApi docs knob (synthetic pdf/txt rows; /api/render already fell back to placeholder.jpg). Onboarding primary path pinned in boot.spec.ts (choose-folders posts {model,device} once, PUT onboarded, Settings>Library opens with folder input focused) + finish-failure toast/stays/retry. ui:check 144/144. Round-13 chaos/durability audit spawned.

## 2026-12-22 01:40 — resilience tests (medium coverage gaps 8+9)
- resilience.spec.ts: 401 mid-session -> exactly one token refresh + retry, app keeps working, no refresh storm (5s cooldown held); backend down mid-session -> banner after 2 failed polls (idle interval 15s, hence 35s test timeout), Try again recovers. Mock knobs: failOnce401, setDown, tokenFetches.

## 2026-12-22 02:05 — round 13 chaos/durability fixes (backend batch)
- A1: tombstone+delete now one transaction at all 4 sites (index deletion pass, clone-source delete, remove_folder, _trash_files_sync); delete_file_ids/remove_vector_ids take commit=False; boot reconcile also drops db rows whose ids are tombstoned (ghost-entry fix).
- A2 HIGH: _load_boot_model — configured model unavailable at boot (crash mid-switch + offline restart) now falls back to any installed model and persists the choice; SystemExit only when nothing is installed. Refactored out of startup_event for testability.
- B1: batch commit re-checks removed_paths per row — mid-index remove no longer resurrected.
- B2/B3: remove-folder drops watch before enqueue + cancels pending index_folder jobs for the folder; accepts folders with a pending index job (no more 404-then-indexed); /index writes the folder row immediately.
- A3: hw cache tmp is unique + dot-prefixed (boot GC catches it) and self-cleans on replace failure.
- K: _faiss_search downcasts IndexIDMap2 to reach hnsw and restores efSearch in finally (was: never applied without downcast; find_duplicates pattern).
- backend/tests/test_chaos.py: 9 tests. Gates: pytest 90 passed + 1 skip.

## 2026-12-22 02:25 — round 13 chaos fixes (frontend batch)
- B4: refreshToken is single-flight (shared in-flight promise); the 5s cooldown now only gates *new* refreshes — requests 401ing with the fresh token still get their one retry (lastRefreshOk). Burst of 6 path-401s = one /dev/token call, all recover. Test: chaos.spec burst401 (mock 401s each distinct path once).
- G1: Thumb onError retries via loadRef + cancelledRef (effect-scoped cancelled flag broke retries — caught by vision corrupt-badge test); retries force-refetch bypassing blobCache (eviction-revoke or undecodable bytes). DocumentView img got onError -> existing loadError panel. Tests: thumbCorruptOnce knob + chaos.spec.
- H1: localStorage.getItem guarded in App view-pref read and theme.getThemePref (private-mode boot test).
- J: Settings unmount flushes pending debounced near_dup_threshold save (thresholdRef/onSaveRef). Test: slider fill + Esc within 600ms -> PUT observed.
- Gates: ui:check 150/150, typecheck/lint/build clean, cargo debug+release clean, embed_smoke debug+release OK, pytest 90+1.

## 2026-12-22 02:05 — round-12 medium coverage gaps (backend + UI wiring)
- backend test_coverage2.py (7 tests): hardware.recommend/resolve_device/device_label table; EXIF DateTimeOriginal/Model extraction + mtime fallback + GPS rational tuples (metadata_service now handles (num,den) tuples); /api/files kind/month/cluster/before validation (month regex tightened to real months 01-12) + folder/kind filters + cursor; /search 400 empty-index/empty-query + 422 top_k; reveal endpoints 404 oracle guards + success paths; compact job clears tombstones. pytest 97+1.
- frontend wiring.spec.ts (9 tests) with mockApi request recording + trashFail knob: model card Download/Set active+Apply/Delete post correct payloads; Stop all -> /api/stop-indexing; failed job Retry -> /api/jobs/:id/retry; partial trash failure shows human error; search+folder filter round-trips through URL hash on reload; drop image -> /api/search-image once; storage Rebuild/Clear index/Reset everything post /api/compact, /api/reset, /api/factory-reset with two-step confirm. REAL BUG: Duplicates partial-trash error was set then immediately wiped by load()'s setError(null) — now set after load. ui:check 159/159.
- Gates: pytest 97+1, ui:check 159/159, typecheck/lint/build, cargo debug+release, embed_smoke debug+release all green.
- Round-14 audit (kbd/i18n/desktop) findings queued: HIGH windowed-grid keyboard loss; toggle aria-describedby/label-in-name; target=_blank license links; user-select on chrome; dragstart not prevented; terminology split (logged to vision-questions).

## 2026-12-22 02:40 — round 14 audit (kbd/i18n/desktop) fixed
- HIGH: windowed grid (>600 rows) lost keyboard access after scrolling (focused cell unmounts -> focus to body, no tabindex=0 mounted). PhotoGrid now clamps the roving tab stop into the mounted window, reclaims focus onto the tab-stop cell when the window slides past the focused cell, and edge arrows (arrows/Home/End at window edge) slide the window + move the roving stop. Pin: a11y.spec windowed test (huge:3000, scroll mid-list, focus reclaimed, arrows work, Tab reaches grid).
- Toggle components now forward describedBy -> aria-describedby on the input; toggle aria-labels match visible row labels (label-in-name). Pin: a11y.spec toggle test. 'loading…' -> 'Loading…'.
- License links: no target=_blank anywhere (source grep pin); click -> opener plugin openUrl (capability opener:allow-open-url added); tauri-mode test asserts invoke plugin:opener|open_url and no webview navigation.
- user-select:none on chrome (button rule + brand/titlebar/search-wrap/gallery-head/month-head/settings-nav/section-head/filter-chip/index-status/drop-overlay); inputs/paths/code/ocr stay selectable. Pin: computed-style + dblclick-no-selection test.
- dragstart prevented app-wide (draggable elements excepted). Pin: defaultPrevented test.
- i18n: no extraction layer exists (~340 literals); terminology split (photos/library/files/index) + locale assumptions logged to docs/vision-questions.md instead of churning copy overnight.
- Gates: ui:check 165/165, typecheck/lint/build, cargo debug+release clean, embed_smoke debug OK, release running.

## 2026-12-22 02:50 — GPU detection hardening (user's original RX 9070 XT report)
- _ps_json now tries pwsh after powershell and passes -ExecutionPolicy Bypass (some systems only have PS7 or block scripts).
- Registry query no longer drops adapters with empty qwMemorySize (emits vram=0 so the card is at least known).
- _gpu merges CIM + registry + dxdiag by normalized adapter name (strip vendor prefix/(TM)/(R), repeated) — previously 'AMD Radeon (TM) RX 9070 XT' vs 'Radeon RX 9070 XT' created duplicate entries and the real 16 GB VRAM could be lost; dxdiag fallback still fires when best <= 4 GB. Adapter with known name but 0 VRAM is now reported instead of None.
- 4 tests in test_coverage2.py. pytest 101 passed + 1 skip.

## 2026-12-22 02:55 — round 15 batch + A4 (skipped-file accounting) committed

- Round-15 batch (48 patches): metadata_service stores orig_size (6000x4000 kept) and falls back to mtime on garbage/implausible EXIF dates; indexer keeps rows for unreadable-but-existing files (removed from deleted_paths, added to keep_ids); db.id_hash_by_path returns canonical path; main.py: human 422 sentence, thumb regen lookup COLLATE NOCASE, trash recycles DB path spelling, cursor `before.rsplit('|',1)` + friendly page-error, SystemExit message without raw exception; hardware device_label de-jargon'd ("GPU: name"); settings hint de-jargon'd; format.ts monthLabel guards NaN/out-of-range months; App.tsx C1 (library view refreshes when num_images grows while list empty/page-1-only) + C2 (search results filtered through removedPathsRef so trashed photos don't resurrect); ~20 toast punctuation fixes; Settings button labels; States "Trying again…"; new round15.spec.ts (5 tests: C1, C2, monthLabel NaN, DirectML source grep, toast punctuation scan) + 8 backend tests in test_coverage2.py.
- A4-lite: indexer counts skipped files (planning failures, per-file processing errors, zero-norm drops) and reports them in the job's final phase ("done - N files skipped"); finish_job gained a phase param so a handler-set final phase is preserved (was clobbered by status); 2 tests. UI surfacing of the skip note = proposal for the report, not built.
- A5 decision: PIL MAX_IMAGE_PIXELS stays the decode-bomb guard; skip count covers reporting. Logged in docs/decisions.md.
- Flake fix: hw-cache concurrent-refresh test failed once in full suite (Windows sharing violation on os.replace can drop the cache write); _write_hw_cache now retries replace ~6x with backoff. Full suite after fix: 111 passed + 1 skip.
- Gates: pytest 111+1, ui:check 170/170, typecheck/lint/build clean, cargo check debug+release clean, embed_smoke debug+release OK.

## 2026-12-22 03:25 — round 16: security audit fixes + docs accuracy

Fresh-lens audits (subagents audit-sec16, audit-docs16, read-only). Security fixes:
- HIGH-ish (defense-in-depth): _checked_source's resolve-and-compare was a tautology (resolve(x)==resolve(x)) — a junction/symlink swapped into any PARENT component redirected served bytes. Now compares normcase(resolve(p)) against the stored already-resolved path (_reparse_swapped), used by /image, /api/thumb, /api/render, /api/search-similar AND /api/trash before recycling. Regression test with a real mklink /J parent swap: /image 404s, trash refuses, target untouched.
- /index now also refuses EXISTING SUBDIRS of the data dir (thumbs/ etc.), not just the dir + ancestors; test pins it.
- Upload hardening: UploadLimitMiddleware rejects Content-Length > 25 MB + 1 MB slack with 413 BEFORE multipart spooling; concurrent decodes bounded by asyncio.Semaphore(4) (60 MP decode ~180 MB x 40 threads was ~7 GB worst case). Middleware unit test (413 on big CL, passthrough on small/GET).
- PDF page-count lie: text extraction capped at MAX_PDF_TEXT_PAGES=10_000 (render already capped at 3); test with a 20-page PDF + spy proves the cap fires.
- Accepted/documented: unverified faiss.read_index (same trust boundary as the data dir itself), dev-mode /dev/token surface (release never sets SIGHTLINE_DEV), token-holder info exposure in /api/jobs + /status + /api/storage.
- 4 new security/coverage tests. Docs accuracy (audit-docs16): README token-on-disk claim, ONNX provider claim (no CUDA shipped), tombstone threshold 10%->20%+1000 floor, 4-step build comment, API table (+ /status, /dev/token, /api/jobs/{id}/..., /api/remove-file, show-in-folder/reveal-data-dir), pytest invocation aligned to AGENTS.md, new env-var table (13 SIGHTLINE_* vars), embed_smoke qualified as fake-model; main.py + models.py docstrings; frontend/README layout (store.ts gone, real component list) + commands (+ ui:fixtures/ui:shots, /dev/token note); backend/README expanded; pyproject renamed supa-search-backend -> sightline-backend (uv lock updated); decisions.md corrected (60 MP cap is in code, CSP localhost, data-dir subdir + reparse controls).
- Gates: pytest 115 passed + 1 skip, ui:check 170/170, typecheck/lint/build clean, cargo debug+release clean, embed_smoke debug+release OK.

## 2026-12-22 03:50 — round 17a: accessibility deep-dive fixes (audit-a11y17)

- Focus trap leak fixed: Tab/Shift+Tab while the dialog ROOT is focused now wraps inside the modal (useModal.ts); pin in focus.spec (was: focus escaped to the grid behind the overlay).
- Light-theme primary-button hover contrast: --accent-hover #b07d00 -> #8a5f00 (white on it ~5.9:1; was 3.63:1 AA fail). Pin: a11y.spec hover contrast test, both themes, base+hover >= 4.5:1.
- Document viewer extracted-text panel: tabIndex=0 + role=region + aria-label, included in the Tab cycle, and its own onKeyDown scroll keys (global handlers could eat PageDown/arrows) — keyboard-only users can now scroll long OCR text. Pin: a11y.spec (focus + PageDown scrolls).
- Fullscreen boot/onboarding/backend-down screens now use h1 (were h2 with no h1 anywhere); in-shell empty states stay h2 under the shell h1. Pin: a11y.spec single-h1 assertions on boot + onboarding.
- Indexing status announced: visually-hidden role=status live region next to the status button (not inside — avoids duplicating visible text) + progressbar aria-valuetext "N of M files, P percent". Pin: a11y.spec.
- Re-index folder buttons get per-folder names ("Re-index folder: photos", label-in-name safe). Pin: a11y.spec.
- Switch hit area min-height 24px (WCAG 2.5.8). Pin: a11y.spec.
- Misc: app live region role=status; slider aria-valuetext "N percent"; batch-size error wired via aria-describedby; Filters button name "Filters, N active" + popover aria-controls/id.
- Gates: ui:check 177/177 (7 new pins), typecheck/lint/build clean.

## 2026-12-22 04:15 — round 17b: performance at scale (audit-perf17 measurements -> fixes)

- Composite indexes idx_files_sort_id (sort_date DESC, id DESC) and idx_files_ym_sort (month, sort_date DESC, id DESC): pagination ORDER BY and the timeline per-bucket sample no longer build a temp b-tree per page (EXPLAIN QUERY PLAN pins: no TEMP B-TREE). Measured before: offset 49.9k = 110 ms; timeline 77 ms of which 72 ms bucket sorts.
- Read-replica connection (query_only, WAL) for pure SELECTs outside tx/uncommitted writes; writer conn keeps all writes + transactions (tx-depth + pending-writes guards preserve read-your-own-writes). Cursors closed after fetch — an unclosed fetchone froze the WAL snapshot (regression caught: job-cancel read stale, job finished 'done'; fixed plus request_cancel now DB-first and _run uses conditional finish_job_if_running). Pins: 5 new tests in test_perf.py incl. 4-reader/1-writer concurrency and the snapshot regression.
- indexer planning loads removed_paths in ONE query (removed_paths_map) instead of one per file — boot rescan at 20k was 5.5 s, ~14 s projected at 50k.
- Re-measured at 50k rows with the audit harness: /api/files during indexing p50 107 -> 20 ms; 8-way concurrent /search p50 215 -> 176 ms (remainder is the deliberate indexer.lock around FAISS search — kept, documented in decisions.md). /api/timeline should drop ~77 -> ~5 ms via the new index.
- Not changed (measured, not worth it): COUNT(*) cache, FTS limit, duplicates ef=16, _save_index clone, thumb pipeline, cold boot (0.23 s @50k).
- Gates: pytest 120 passed + 1 skip, cargo debug+release clean, embed_smoke debug OK, release running.

## 2026-12-22 04:25 — round 17c: packaging & embed-boot hardening (audit-packaging17)

- build-release.ps1: $PSNativeCommandUseErrorActionPreference (PS>=7.3) + Assert-NativeExit wrapper on every native call (uv/pnpm/cargo) — $ErrorActionPreference alone never stopped on native failures; stale _pythons removed before install; post-build verification asserts the NSIS installer exists, prints its size, warns past 1.5 GB (NSIS ~2 GB ceiling). Parse-checked with pwsh.
- tauri.conf.json: version removed (Cargo.toml is the single source; a # comment broke JSON parsing — caught by cargo build, fixed).
- tauri.bundle.json DLL glob REVERTED to the explicit 5-entry list: Tauri 2.13 errors on a *.dll glob matching nothing in a fresh checkout (pyembed/ is only staged by build-release.ps1); explicit entries keep the loud failure when the runtime wasn't staged. zlib1.dll drift note logged instead.
- embed.rs: backend now binds its own 127.0.0.1:0 socket and reports the port over a new Reporter.report_port channel; readiness uses it first, uvicorn log-line scan kept as fallback (was: marker could scroll out of the 400-line ring during a chatty import). serve(sockets=[...]) verified with uvicorn 0.41. catch_unwind now logs the actual panic payload instead of a generic message. LogRing rotates backend.log at 5 MB during the session (was: only at startup).
- backend/main.py: embedded-mode startup log no longer claims "port 0 / token in .token".
- embed_smoke.sh: --release stages under a path WITH SPACES (PYTHONHOME/add_dll_directory robustness) and all failure paths now also tail backend.log (interpreter-init panic payload).
- Gates: pytest 120+1, cargo check debug+release 0 warnings, embed_smoke debug OK + release OK (space-path stage, EMBED_READY), ps1 parse OK, JSON configs parse.

## 2026-12-22 04:55 — round 18a: hostile-timing backend fixes (audit-stress18 + audit-flows18)

- HIGH factory-reset race: _factory_reset_sync now bumps indexer.epoch under the lock (like reset_index), AND the batch commit re-checks queue.cancel_requested inside the lock — an in-flight batch can no longer resurrect rows/vectors after a wipe. Pin: test_factory_reset_mid_batch_does_not_resurrect.
- Switch-model writes guarded by q.cancel_requested: rollback/model_name no longer written into a factory-wiped settings table. Pin: test_switch_model_rollback_skipped_when_cancel_in_flight (both branches).
- remove-folder now also aborts a RUNNING index_folder job for that folder (was: pending only; running job burned minutes re-indexing a removed folder). Pin: test_remove_folder_cancels_running_index_job.
- watcher add_watch: schedule wrapped in try/except OSError (TOCTOU on vanished root no longer 500s /index). Pin: test_add_watch_vanished_root_does_not_raise.
- Boot reconcile now deletes orphan thumbs (kill between ensure_thumb and row insert). Pin: test_boot_reconcile_removes_orphan_thumbs.
- Gates: pytest 125 passed + 1 skip, cargo debug+release clean, embed_smoke debug OK, release running.

## 2026-12-22 05:10 — round 18b: frontend hostile-timing fixes (audit-stress18)

- Lightbox + DocumentView now auto-retry a failed <img> (up to 3, force-refetch bypassing the blob cache) instead of a permanent error until manual "Try again" — same pattern as Thumb. Required the cancelledRef pattern (a local `cancelled` + effect re-run on loadedFor silently dropped the retry). Pin: chaos.spec imageCorruptOnce (new mock knob) — lightbox img loads after one corrupt /image, no error panel.
- Blob-cache eviction now refcounts in-flight <img> loads (blobUseStart/blobUseEnd wired in Thumb/Lightbox/DocumentView): the idle eviction pass never revokes a URL still feeding a loading img. force retries no longer join an in-flight promise that may resolve with the revoked URL (blobUrl/renderUrl force params).
- Remove-folder (LibrarySection X) now has the same two-step arm + 400ms double-click guard as every other destructive action. Pin: wiring.spec — fast double-click sends zero requests, deliberate second click sends exactly one.
- Gates: ui:check 179/179, typecheck/lint/build clean; embed_smoke release (18a batch) OK.
## 2026-12-22 05:11 — round 18c: copy pass (fresh lens: error/copy consistency)

- Backend: fmt_bytes switched to decimal units so download progress matches advertised model sizes and the frontend fmtBytes; settings validation errors now use UI-facing labels ("Files per batch must be a whole number"); job errors sanitized through _friendly_error (raw paths/tracebacks stay in backend.log only) and JobCancelled finishes jobs as cancelled instead of failed; friendlier endpoint details ("Nothing is indexed yet. Add a folder to start.", "Search didn't finish. Try again.", "The file was empty.", "Similar search works with photos only."); download progress phase names the model label not the raw id.
- Frontend: ApiError fallback is "Something went wrong. Try again." (never status codes/statusText, 3 sites); phaseLabel renders composed phases ("Done — N skipped", "Downloading Balanced…"); add-folder failure toast surfaces the backend's reason; model chip reads "Ready (630.0 MB on disk)"; all two-step destructive buttons announce the armed state inside the accessible name ("Reset everything — click again to confirm"); storage rows relabeled ("Rebuild the index", "Clear the index"); OCR toggle aligned with Settings ("Read text inside images"); duplicates badge "Keep"; NoResults hint names the real toggle ("Match text in images").
- Spec fallout fixed: duplicates trash button locator now keys on the stable "Move duplicates to the recycle bin" prefix (armed aria no longer contains "all but the first", which shifted .first() to the next group); partial-trash error regex updated. focus.spec context-menu failure was a flake — passed on re-run and in the full suite.
- Gates: pytest 128 passed + 1 skip (3 new pins: decimal fmt_bytes, validation labels, friendly job error), typecheck/lint/build clean, ui:check 179/179, cargo check 0 warnings. Commit 352d04a. Tree clean.
## 2026-12-22 05:41 — round 19: flow pins + structured phase contract + kbd/i18n audits (audit-flows18 lows, audit-kbd19, audit-i18n19)

- 19a flow pins (2d6dc8b): mock knobs pickFolderResult / settingsPutFail; failed settings PUT now resyncs from the server and Settings slider/batch inputs snap back (effects keyed on the settings object); pins for picker cancel/success, factory-reset returning to first-run setup, slider snap-back, folder casing dedup, UNC path 400 (not 500), compact during concurrent searches.
- 19b structured phase contract (2d6dc8b): jobs gain a migrated phase_args JSON column; composed phases are now machine token + args ('done'+{skipped}, 'downloading'+{label}) and the frontend renders from args — the English-regex contract flagged HIGH by audit-i18n19 is gone. _friendly_error no longer names backend.log in user copy. Pin: phase_args roundtrip + updated skipped-files test; model-cards asserts 'Downloading Fast' from args.
- 19c keyboard audit fixes (2cab6d7, audit-kbd19): Ctrl+Z/Ctrl+Shift+Z/Ctrl+Y banned outside text fields (was silently clearing the search + focus to body — HIGH); lightbox Z ignores modifiers; remove-from-index in the viewer lands focus on #main; onboarding autofocuses its primary action; '/' not swallowed when search disabled. Pins in desktop/viewer/boot specs.
- audit-i18n19 (report only, decisions stay in docs/vision-questions.md): no i18n layer exists (~400 literals); remaining translation blockers are ICU-style plurals/concatenations, hardcoded English months vs locale-dependent toLocaleString, quote/dash punctuation, aria-labels embedding raw backend values, and the photo/image/file/index/library terminology split (already an open question). RTL would need logical CSS properties + chevron flip. No shortcuts-help surface exists in the app.
- Gates: pytest 132 passed + 1 skip, ui:check 183/183, typecheck/lint/build clean, cargo untouched this round. Commits 2d6dc8b, 2cab6d7. Tree clean. Elapsed ~7h00m of the 14h override window (hard stop 08:42 GTBST).
## 2026-12-22 ~06:10 — round 20: shortcuts surface + durability & hostile-fs audits (audit-kbd19 follow-up, audit-dur20, audit-fs20)

- 75151bd (20a): Settings > About now lists the keyboard shortcuts actually wired up (/, Ctrl+K, arrows, Home/End, Enter, Esc, viewer nav, Z, right-click/Menu) with a pinned spec.
- 298f34f (20b/c): dur20 fixes — boot reconcile tombstones orphan FAISS vectors (F1), worker survives failed finish-writes via _safe_finish + guarded claim (F2), _friendly_error maps sqlite disk-full/read-only/I-O (F3), retry 400s on corrupt payload and remove-folder guards json_valid (F4), factory reset wipes removed_paths (F5), remove_vector_ids never enqueues compact inside a caller's tx (F6). fs20 fixes — walker prunes NTFS junction loops via _is_reparse_link (is_symlink misses junctions on py<3.12; verified with a real mklink /J loop), IMAGE_FORMATS += jfif/tif/tiff, trailing space/dot names explicitly skipped (normal Win32 stat/open can't reach them — indexing would yield unreadable rows), MAX_HASH_BYTES 2 GiB cap so huge files don't stall the single worker; frontend extOf aligned with the walker, jfif added to drop-to-search, weirdName mock knob + 640 px no-overflow/full-aria-label pin. Deleted stray ./nul junk files. dur20 INFO items verified clean: migrations idempotent, replica cursors closed, single-instance/port-0/token-slot sound, token file 0o600+atomic. fs20 INFO: decompression bomb capped (60M px), corrupt/zero-byte/huge PDFs and non-UTF8 txt all handled, no innerHTML/shell injection from filenames.
- Gates: pytest 141 passed + 1 skip, ui:check 185/185, typecheck/lint/build clean, cargo debug+release 0 warnings. Tree clean. Elapsed ~7h30m; hard stop 08:42 GTBST.

## 2026-12-22 ~07:05 — round 21: concurrency audit fixes + blob-cache overhaul (audit-conc21, audit-blob21)

- Backend (conc21): indexer clone path lock order fixed (db.lock never held across indexer.lock — reproduced ABBA deadlock); db.transaction() nesting guard + execute(commit=True) refusal inside an open tx; replica reads under rlock with None-check; watcher _flush single critical section (cancel popped timer + enqueue under _debounce_lock); jobs.stop() sets _cancel_requested; upload takes _decode_sem before buffering the body; /status, /progress, /api/jobs, GET /api/settings moved off the event loop via asyncio.to_thread. Pins: transaction-guard + watcher flush-after-remove tests. pytest 143 passed + 1 skip.
- Frontend (blob21): blob cache now refcounts in-use URLs, coalesces inflight fetches with aborted-signal skip, defers revokes, caps per-key fetch attempts, evicts idle entries on a 30 s sweep plus a hard LRU cap that never revokes a live <img>; renderUrl (PDF pages) folded into the same cache under /api/render|path|page|width; window.__sightlineBlobStats test hook. Viewer close-on-source-loss tracked via lightbox src ('results'|'library'|'other').
- Round-21 regression hunt (fixed this batch): load effects no longer key on loadedFor (a re-run aborted the very AbortController the <img> onError retry used, so corrupt-once recovery silently died) — one media AbortController per component aborted only on unmount, run-token guards retained, Try again goes through a reloadRef. blobFetchAttempts was double-incremented per forced retry (budget 4 hit after ~2 retries -> cached corrupt URL returned, same src -> onError never re-fired -> no error badge); now fetchBlobUrl is the single writer. chaos.spec delayed-/image test moved from a page.route overlay (route.continue() goes to the network, not the mock — ERR_CONNECTION_REFUSED) to a new imageDelay mock knob; request counts read from recorded mock requests.
- Gates: pytest 143 passed + 1 skip; typecheck/lint/build clean; ui:check full re-run after fixes; cargo debug+release 0 warnings; embed_smoke debug OK. Elapsed ~12h25m; hard stop 08:42 GTBST.

## 2026-12-22 ~07:55 — round 22: backend security audit live-probed (audit-sec22, ~70 probes against a real uvicorn boot)

- Verified solid (reproduced, no change needed): every route behind the app-level token check incl. pre-auth body rejection; 256-bit token + compare_digest; 127.0.0.1-only binding (embedded pre-bound port-0 socket); TrustedHost allowlist blocks DNS rebinding; no wildcard CORS in release (tauri://localhost only; dev ports only in dev); every path-serving endpoint gated on an indexed DB row + reparse swap check (traversal/absolute/UNC/NUL all 404, trash of non-indexed refused); no shell injection; upload 25 MB cap incl. chunked-without-CL, decode sem 4 + 60 MP cap; render page/width clamped; no token in any response or log; no WS/SSE.
- HIGH fixed: unbounded /search query froze the whole process (2 MB query -> FTS5 OR-expression took 471 s in SQLite alone; reproduced). Now SearchRequest.query max_length=512, db.fts_query caps at 32 OR-terms, indexer.search truncates to 512 as defense in depth. Pins: 422 above 512, fts token cap.
- MED fixed: /index now rejects UNC paths explicitly (400 "Network folders aren't supported") before the exists() check — no SMB session to a remote host. Pin updated (test_unc_path_rejected_cleanly_not_500) + new test_index_refuses_unc_path.
- LOW fixed: GET / is now token-gated (was an unauthenticated fingerprint oracle). Pin: test_root_requires_token.
- LOW fixed: /api/render width quantized to 200 px steps (bounds the page x width render cache) + _render_sem(2) bounds concurrent pypdfium renders. Pin: test_render_width_quantized.
- Documented, not changed (dev-mode/platform tradeoffs, listed in overnight-report): /dev/token+docs unauthenticated in SIGHTLINE_DEV=1 builds only; .token file 0600 not enforceable on Windows (parent %LOCALAPPDATA% ACL compensates; embedded mode writes no token file at all); token readable via same-user PEB on Windows (platform limit); token-gated endpoints expose data_dir/models_dir/indexed_folders to a compromised renderer (accepted for the intended client).
- Gates: pytest 148 passed + 1 skip, cargo debug+release 0 warnings, embed_smoke debug OK, ui:check re-running. Elapsed ~13h15m; hard stop 08:42 GTBST.
