# Web Highlight

A Chrome extension for highlighting text on any web page and adding comments to highlights. It reads and writes the **webhighlights backup JSON format**, so existing backups import as-is and exports open in the old tool.

## Install

1. Clone this repo (`git clone https://github.com/varadgunjal/web-highlight`), then open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick the cloned folder. Keep the folder where it is, because Chrome runs the extension from it.
3. Open the extension's dashboard (toolbar icon → **All highlights**) → **Import backups…** → choose one or more `webhighlights-backup-*.json` (or `.json.gz`) files. You can also drag them onto the page. Highlights that appear in several backups are merged by ID, and the newest version wins.

To sync across devices, sign in to Chrome with sync turned on, and leave **Extensions** enabled under *Settings → You and Google → Sync*. Load the extension on each device. Highlights merge automatically.

## Use

| Action | How |
|---|---|
| Highlight | Drag to select text. Pick a color in the toolbar that appears. |
| Highlight + comment | Click the 💬 button in the toolbar, type, then press ⌘/Ctrl+Enter. |
| Edit, recolor, copy or delete | Click any highlight. |
| Read a comment | Hover the orange badge at the end of a highlight. |
| Keyboard | `Alt+Shift+H` highlights the selection. `Alt+Shift+C` highlights it and opens a comment. Rebind both at `chrome://extensions/shortcuts`. |
| Context menu | Right-click a selection → **Highlight selection**. |
| This page's highlights | The toolbar popup lists them. Click one to scroll to it. Faded entries weren't found on the current page. |
| Everything | The dashboard: search, edit comments, recolor, delete, import/export, sync status, settings. |

## Why it works on more pages

The old tool wrapped highlighted text in `<span>` elements and saved positions as `(tag, index, offset)`. That approach breaks when frameworks re-render the page, when content sits inside shadow DOM (Distill/web-component blogs such as the FineWeb post), or when the page changes. This extension does things differently:

- **No DOM mutation.** Highlights are painted with the CSS Custom Highlight API, so pages, React/Vue hydration and math layout are never disturbed.
- **Shadow DOM and iframes.** The text index walks the flat tree: light DOM, open and closed shadow roots, and slotted content. A selection that crosses a shadow boundary is captured with `getComposedRanges` and painted as one range per DOM tree. The content script runs in every frame, and iframe highlights are stored under the top page's URL.
- **Robust re-anchoring.** Each highlight is tried in this order:
  1. The legacy `startMeta`/`endMeta`, accepted only if the text still matches.
  2. A whitespace-insensitive quote search, disambiguated by stored prefix/suffix context.
  3. Case-insensitive search.
  4. Head/tail fuzzy matching.

  Highlights re-anchor after re-renders, on lazy-loaded content and after SPA navigation.
- **LaTeX.** KaTeX, MathJax (CHTML/SVG) and MathML all work, including your old MathJax highlights such as `pL∝nL1/T`. MathJax draws glyphs with CSS, which the Highlight API can't paint, so formula boxes inside a highlight get a blended overlay instead.

## Automatic backup

On the dashboard, use **Choose folder…** in the backup row. It opens by itself after install until a folder is set. The extension then keeps **one gzip-compressed file**, `webhighlights-backup.json.gz`, in that folder and rewrites it about 30 seconds after any change.
- The write is atomic, so the file is never left half-written.
- It contains the same data as **Export backup**, about 6× smaller. Import accepts `.json.gz` directly, and `gunzip` turns it into plain JSON for the old tool.
- The dashboard's backup row shows the folder, the file size and when the file was last saved. Unchanged data isn't rewritten, so that time only moves when something changed. **Back up now** forces a write.
- If Chrome stops allowing access to the folder, the toolbar icon shows **!** and the dashboard shows **Resume backups**.

## Storage and sync

- **Local:** `chrome.storage.local` (unlimited), one key per page, in compact records. Fields such as `type`/`mediaType` are omitted when they hold default values, and `highlightSource.text` is omitted when it equals `text`. A library of about 1,800 highlights takes a few MB locally.
- **Sync:** `chrome.storage.sync` is capped at about 100 KB in 8 KB items. The whole library is serialized, deflate-compressed and split into chunks. A few hundred highlights fit in full. A library of about 1,800 uses nearly all of it, with most long quotes sent as fingerprints.
  - If it outgrows the quota, the longest quotes sync as fingerprints (head, tail and length). The receiving device re-anchors with the fingerprint and restores the full text from the page.
  - If even that isn't enough, only the most recently edited highlights sync. The dashboard says so, and export/import still moves everything.
- **Merging:** the newest edit wins for each highlight, and deletions travel as tombstones, so two devices can edit at the same time safely.

## Format compatibility

Export writes `{marks, bookmarks, chromeSettings, pagecontents, aichats}` exactly like the original. Existing backups (1,700+ marks tested) round-trip byte-identically. Comments are read from and written to the old tool's own `notes` field (HTML), so they show up in either tool. Fields the old format lacks are added only when used:

- `anchor: {prefix, suffix}`: context used for re-anchoring.
- `frameUrl`: set for highlights inside iframes.

## Tests (Playwright)

```sh
cd tests && npm i && npx playwright install chromium
WH_BACKUP=/path/to/webhighlights-backup.json node t_stress.mjs   # LaTeX/shadow DOM/re-render/legacy marks
WH_BACKUP=/path/to/webhighlights-backup.json node t_sync.mjs     # two-profile sync, deletes, quota overflow
node t_fineweb.mjs                                              # FineWeb blog (iframe + shadow DOM)
node t_trunc.mjs                                                # sync fingerprint → full-text recovery
```

## Limitations

- Highlights in cross-origin iframes are tied to that iframe's path. If a site changes its iframe URL, those highlights won't load.
- Highlights only show on pages your browser can render. For example, bytebytego course pages need you to be logged in.
- The old format doesn't record deletions, so importing an older backup brings back highlights you deleted after it was made.
- If a page's wording changes substantially, highlights can't be found. They stay in the dashboard and are shown as faded in the popup.
