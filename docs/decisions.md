# Decisions

Non-obvious choices made while working unattended. Two lines max each: what, why, date.

- Settings has 7 categorized sections (Library, Search quality, Indexing, Search, Appearance, Storage & privacy, About) while VISION.md lists ~3 — kept the richer categorization because the user explicitly asked for categorized settings; each maps onto a VISION area. (2026-12-21)
- In-card model buttons stay short ("Delete", "Download", "Set active") because the card is the object and the aria-label carries "Delete <label>" etc.; the settings list, not a sentence, is the context. (2026-12-21)
- Generic "Try again" on RetryButton is kept because the error state names the object ("Couldn't load your settings"); the button itself stays constant. (2026-12-21)
- Esc handling stays as topmost-overlay routing across document listeners (Lightbox/DocumentView/overlays rendered last in DOM) instead of a single dispatcher — tested and working; a central registry was considered but adds indirection for no user-visible gain. (2026-12-21)
- Paused-job wake keeps a 0.5 s safety poll in addition to event-driven wake — tests drive resume via the DB directly and the poll is the backstop if an event is ever missed; cost is one cheap SELECT per 0.5 s per paused job. (2026-12-21)
- _save_index still clones the FAISS index for writes outside the lock; on a multi-GB index that clone is a memory spike — accepted because it keeps search responsive during saves, and the write itself is tmp+rename with a version guard. (2026-12-21)
- SQLite stays on a single shared connection behind one RLock (serializes reads behind indexer batch commits) rather than a second read-only connection — simpler and the TTL caches absorb the read load; revisit if /api/files ever shows up in profiles. (2026-12-21)
- /api/files still does a per-page COUNT(*) per request; at 50k+ rows it is the one remaining per-request aggregate — kept for correct pagination totals. (2026-12-21)
- Readiness deadline is 30 min and a timeout no longer bricks the launch (the probe keeps polling), because a slow first-run model download used to cross the old 600 s hard fail. (2026-12-21)
- Two-step destructive confirms ignore a second click landing <400 ms after arming, so a double-click can never fire reset/trash/delete. (2026-12-21)
- Onboarding "Finish without indexing" passes the selected model+device (it used to discard them); a picked model must never be silently dropped. (2026-12-21)
- Corrupt state on disk is quarantined with a .corrupt-<ts> suffix (db file, faiss index, model dir) and rebuilt fresh, instead of crashing or silently serving garbage. (2026-12-21)
- Document viewer (PDF/doc text side panel) is kept even though VISION.md focuses on photos — documents are indexed and searchable, so viewing them in-app is the coherent choice. (2026-12-21)
- is_installed now requires weights + config.json (a weights-only partial download is not loadable and used to wedge model switching until restart); test fixtures updated to match the stricter contract. (2026-12-22)

- No auto-updater in v1: releases are manual NSIS downloads; tauri-plugin-updater is deliberately not wired (needs signing keys + a release host, and the app is local-first). Revisit when a distribution channel exists. (2026-12-22)
- CSP connect-src allows http://127.0.0.1:* because the backend port is random per launch; the bearer token is the real barrier, and the shell now polls backend_base_url so the token is never sent to the default port. (2026-12-22)
- No HTTP rate limiting: the API is bearer-token-gated and single-user local; naive limits would break search-as-you-type. Event-loop DoS fixed at the source instead (upload decode moved to a worker thread). (2026-12-22)
- POST /index accepts any existing folder (consent happens via the OS folder picker in the UI); it refuses Sightline's own data dir. Accepted residual risk: a same-user process holding the token can already read those files itself. Symlink swaps at serve time are refused by a resolve-and-compare re-check on /image, /api/thumb, /api/render, /api/search-similar. (2026-12-22)
- Bearer token is generated from OsRng in Rust (was thread_rng) and, in embedded mode, never written to disk (SIGHTLINE_EMBED=1 skips the .token file; the standalone dev server still writes it). (2026-12-22)
- Uninstalling the app does not remove the index data (%LOCALAPPDATA%\com.sightline.app\index_data, can be GBs with models+thumbnails) — documented in README instead of an NSIS uninstall hook. (2026-12-22)
- Decode bombs: PIL's default MAX_IMAGE_PIXELS (~178 MP) still applies at decode; files over it raise during indexing and are now counted in the job's final phase ("done - N files skipped") instead of only appearing in logs. No extra 60/120 MP tiering was added — the built-in limit plus the skip count covers the realistic failure mode. (2026-12-22)
- Skipped-file count is surfaced via the job phase string ("done - N files skipped") rather than a new jobs column; finish_job now preserves a handler-set final phase instead of clobbering it with the status. hw-cache writes retry os.replace briefly because Windows sharing violations can otherwise drop the cache under concurrent refreshes. (2026-12-22)
