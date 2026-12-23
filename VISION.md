# Sightline vision

Owned by the human. Agents read this before any UI or product change and do not edit it. If you think something here is wrong, write it to `docs/vision-questions.md` and keep working under the current vision.

## What it is

Sightline finds your photos by describing them. You type "red bicycle against a brick wall" or "that whiteboard from the physics lab" and your own photos appear.

It is a search box and a grid. Everything else is a mode of that grid or a setting.

It runs entirely on your computer. No account, no upload, no telemetry. The only network use is downloading a model once.

## The one test

For every screen, button and option, ask: does this help someone find or look at a photo faster?

- Yes: it belongs in the main window.
- Only sometimes, or only for maintenance: it goes in Settings or behind a menu.
- No: it is cut.

When unsure, cut or hide. A smaller finished app beats a larger half-finished one.

## Principles

1. **Search is home.** The app always opens to the search field and your photos. There is no dashboard and no landing page.
2. **The grid is the product.** Thumbnails load fast, cells have fixed aspect ratios, and nothing shifts while loading or when an overlay opens.
3. **Quiet and local.** Indexing runs in the background and never blocks search. Status is one short sentence, not a panel.
4. **Few things, each finished.** Every surface has designed empty, loading and error states before anything new is added.
5. **A desktop app, not a website.** No browser behavior leaks through: no native selects, no default context menu, no page zoom, no reload shortcut.

## Shape of the app

One window, no page navigation and no sidebar of pages.

```
titlebar        app name                          indexing status (text)
search row      [ describe what you're looking for ]  By image  Match text in images  Filters  View
grid            photos
```

### Search row

- Search field: describe a photo in words. `/` and Ctrl+K focus it.
- By image: find photos similar to a chosen file or to a photo you are looking at.
- Match text in images: includes text found in photos (OCR) in the search.
- Filters: folder and date range. Add others only when a real need shows up.
- View: switches the grid between Relevance and Date.

### One grid, two arrangements

- **Relevance.** Ordered by match strength. This is the default whenever there is a query.
- **Date.** Grouped by month with sticky month headers, newest first. This is the default when there is no query, so an empty search is simply browsing your library by time. With a query, it shows only matches, grouped by month.

The Timeline page goes away. Its logic becomes the Date view.

### Photo viewer

Opens over the grid when you click a photo.

- The photo always fits the window, at any window size and any aspect ratio. Click or press Z to toggle 100% zoom, where panning stays inside the viewer.
- The page behind never scrolls. Esc closes it and focus returns to the thumbnail you opened.
- Left and right arrows move through the current results.
- Basic details: file name, date taken, folder, size.
- Actions: Open in folder, Copy path, Find similar, Remove from index. Remove from index never deletes the file.

### Indexing status

A short text in the titlebar: "Idle", "Indexing 5 of 23", "Paused". Amber text while active, no dots or spinners. Clicking it opens a small popover with per-folder progress and a Pause or Resume button. The Activity page goes away.

### Settings

A single Settings screen with three sections.

- **Library.** Folders (add, remove, reindex) and "Find duplicates", which opens a review screen from here. Folders are never a top-level destination.
- **Search quality.** The model picker (below).
- **About.** Version and third-party licenses.

### First run

With no folders, the window shows one focused screen: what Sightline does in a sentence, that everything stays on this computer, and an "Add a folder" button. After adding, the same screen shows indexing progress and, as soon as the first photos are searchable, turns into the normal window.

### Model picker

Three models: Fast, Balanced, Highest quality. Each is in exactly one state:

1. Not downloaded: shows the download size and a Download button.
2. Downloading: shows progress and a Cancel button.
3. Ready: shows Set active.
4. Active: shows an Active label and nothing else.
5. Failed: says what went wrong and offers Retry.

A model can only be active if it is downloaded and valid. The UI never shows Active together with Download. Switching the active model tells you up front that photos will be re-indexed and roughly how long that takes, and search keeps working during the re-index where possible.

## What is cut

| Surface                            | Decision                                                                                                                           |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Locations (page, map, GPS display) | Cut. It does not help find a photo by description. If location ever matters for search, it comes back as a Filter, via a proposal. |
| Timeline page                      | Becomes the Date view of the main grid.                                                                                            |
| Activity page                      | Becomes the titlebar indexing status.                                                                                              |
| Library page                       | Folders move to Settings and the Folder filter.                                                                                    |
| Duplicates page                    | Becomes a tool inside Settings under Library.                                                                                      |
| Skip-to-content link               | Removed. Keyboard users get arrow navigation in the grid instead.                                                                  |

## Non-goals

Cloud sync, accounts, sharing or export, albums, tags or ratings, photo editing, face recognition, maps, telemetry, mobile and web versions.

## Voice

Plain, specific and calm. Sentence case everywhere. Write sentences, not label fragments: "13 images in 1 folder". Errors say what happened, why, and what to do next. Buttons name the action and its object.

## What polished means

- Nothing overflows, clips or overlaps from 640 px wide up to 4K, at 100% to 175% display scaling.
- Opening any popover, menu, dialog or the viewer shifts nothing.
- Every screen has designed empty, loading and error states.
- Everything is reachable and usable by keyboard.
- Nothing in the app reveals that it is a webview.
