# Vision questions

Open questions where VISION.md is ambiguous or the vision may need revisiting. Work continued under the current vision in each case.

- VISION.md lists the settings areas more coarsely than the 7-section settings nav the user asked for — confirm the categorized nav is the intended end state, or should settings collapse to fewer sections?
- Should "on disk" sizes on model cards show advertised size or real disk usage? (Currently real, deduped by inode.) The two differ ~3x for HF-cache-layout models because of blob+symlink duplication; we show real usage, but the card also quotes the advertised size — is showing both confusing?
- Timeline/Date view: VISION wants month headers in the main grid; is grouping by month also wanted for the "Date" view specifically, or only chronological order with headers?
- Should duplicates review support keeping a chosen copy instead of always "first"? Currently "Trash all but first" is the only group action.
- Should there be a way to switch between per-model indexes instead of re-indexing on model switch? Deferred as too complex for now per user; revisit if libraries grow large.
- Locations/map/GPS was removed per phase 2; if EXIF GPS browsing is wanted later it needs a new vision entry (and a map component decision).
- Terminology (round 14 i18n lens): the library is called "Your photos" (grid heading), "your library" (empty state), "N files" (counts) and "the index" (several toasts/hints). Which noun should win everywhere before strings get extracted for translation?
- i18n readiness (round 14): no extraction layer exists (~340 hardcoded literals across 14 files); dates use toLocaleString() with the webview locale and month names are hardcoded English; plurals/quotes are inline conditionals. Ship English-only, or add a message catalog + explicit locale (Intl.DateTimeFormat) in a future pass?
