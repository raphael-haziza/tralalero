# Tralalero: notes for AI agents

Real-time Kanban board and whiteboard. Browser app in `public/` (Preact + htm, plain ES modules, **no build step**),
backend in `src/` (one Cloudflare Durable Object per board, SQLite). UI text is in French; code and comments in English.
Live boards are in daily use: every change must keep existing boards working.

## Commands

- `npm run dev`: local server on http://localhost:8787 (create a board from the landing page; local boards persist in `.wrangler/`).
- `npm test`: all checks (`node --test`, includes an end-to-end run of the Worker). Run before saying you are done.
- `npm run vendor`: regenerates `public/vendor/*.js` and `public/js/icons.js`. Needed after adding a Phosphor icon to
  the list in `tools/vendor.mjs`; never edit `icons.js` by hand.
- `npm run deploy`: publishes to the live site for every user. Only when the owner asks.

## Where things are

| Change | File |
|---|---|
| Data model and op format (the contract) | `public/js/ops.js` (shared by browser and Worker) |
| Something a person can do (creates ops) | `public/js/actions.js` |
| The same thing for AI assistants (MCP tools) | `src/mcp.js` |
| HTTP routes, storage, sync, trash, images, backup | `src/worker.js` |
| State, live connection, `derive()` (board view model) | `public/js/store.js`, `public/js/replica.js` |
| Board screen, cards on it, drag and drop, header menu | `public/js/board.js` |
| Card dialog | `public/js/card.js` |
| Landing page and small dialogs (share, appearance, import/export…) | `public/js/dialogs.js` |
| Whiteboard | `public/js/canvas.js` |
| Bilan dialog / its figures | `public/js/bilan.js` / `public/js/stats.js` |
| JSON import/export, Markdown export | `public/js/import.js` |
| Shared UI pieces / small helpers | `public/js/ui.js` / `public/js/lib.js` |
| Styles (one file, light and dark) | `public/app.css` |
| Tests | `test/logic.test.mjs` (pure logic), `test/features.test.mjs`, `test/server.test.mjs` (Worker) |

## Rules

- **Additive data changes only.** A board is a flat map of rows (`meta`, `list:`, `card:`, `label:`, `member:`, `chat:`,
  `act:`, `shape:`). New data goes in new optional fields; old rows without them must still load, render and export.
  Never rename or repurpose a field. Document new fields in the comment at the top of `ops.js`.
- **One op format everywhere.** Every change is a batch of ops (`{k, v}`, `{k, p}` merge-patch, `{k, d: 1}`) applied by
  `applyOp`. Use merge-patch objects keyed by id (like `checks`, `comments`, `moves`) rather than arrays, so two people
  editing at once don't overwrite each other.
- **The MCP can do what a person can.** A new user action gets its MCP tool or field in `src/mcp.js`, with the same
  activity entry (`act:` row, French text) as the browser.
- **The chat is confidential:** never include `chat:` rows in backups, exports or anything meant to be committed elsewhere.
- **No new dependency or build step** unless the owner asks. Vendored libraries are committed in `public/vendor/`.
- Match the existing look (`public/app.css` tokens, glass over wallpaper, both themes) and keep UI text short French.
- Add or update a test for any logic change; keep existing tests passing unchanged.
