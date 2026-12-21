# Proposals

Ideas not in VISION.md — proposed, not implemented.

- Keep per-model indexes so switching models doesn't force a full re-index (user deferred this as too complex for now).
- Duplicates: "keep this copy" per group instead of always keeping the first.
- A compact "review" mode that pages through duplicate groups one at a time with keyboard (arrow = next group, K = keep, T = trash).
- Optional map/locations view for photos with GPS EXIF (was removed in phase 2; only revisit with a vision update).
- Batch operations on search results (select multiple, trash/reveal/copy paths) via a selection mode in the grid.
- A second read-only SQLite connection for API reads if profiling ever shows lock contention behind indexer batches.
