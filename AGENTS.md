# Tralalero: notes for AI agents

Real-time Kanban board and whiteboard. Browser app in `public/` (Preact + htm, plain ES modules, **no build step**),
backend in `src/` (one Cloudflare Durable Object per board, SQLite). UI text is in French; code and comments in English.
Live boards are in daily use: every change must keep existing boards working.

## Commands

- `npm run dev`: local server on http://localhost:8787 (create a board from the landing page; local boards persist in `.wrangler/`).
- `npm test`: all checks (`node --test`, includes an end-to-end run of the Worker). Run before saying you are done.
- Hourly copies (the Cron Trigger) never run locally on their own: `GET /cdn-cgi/local/scheduled?time=<ms>` on the dev
  server runs one as of that time.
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
| Automatic hourly copies (the `Vault` object, Cron Trigger, retention) | `src/worker.js` (end), `wrangler.jsonc` |
| State, live connection, `derive()` (board view model) | `public/js/store.js`, `public/js/replica.js` |
| Board screen, cards on it, drag and drop, header menu | `public/js/board.js` |
| Card dialog | `public/js/card.js` |
| Landing page and small dialogs (share, appearance, import/export…) | `public/js/dialogs.js` |
| Whiteboard, « Maquette » wireframe kit, HTML shapes | `public/js/canvas.js` (the HTML frame page and its CSP: `FRAME` in `src/worker.js`) |
| Mentions (`@Prénom`), unread counts, notifications | `lib.js` (parsing, counting), `useMentions`/`Rich` in `ui.js`, `alertFor()` in `store.js`; for AIs `inbox()` in `src/mcp.js` and `Board.aiRead()` |
| « Vue client » read-only link | `watch()` and `Board.sockets()` in `src/worker.js`, `views` table in the Vault; `S.readOnly` in the browser |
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
  Notifications are made by the browser from what it already received; nothing about the chat is sent anywhere else.
- **Copies outlive boards.** The Vault keeps every board's automatic copies apart from the board; deleting a board never
  deletes them, and restoring one goes through the board's own `PUT /backup`, so it obeys the same checks.
- **The client view only reads.** Its link is a random token, never the code, and reaches two things: a socket tagged
  `view` (whatever it sends is ignored; it never gets chat rows or presence) and the board's images. Anything new sent to
  browsers goes through `Board.send()` with a chat-free version for viewers; anything editable checks `S.readOnly`.
- **HTML shapes stay in their box.** They run in `<iframe sandbox="allow-scripts">` (no same-origin) loading `/api/frame`,
  whose own CSP blocks all network; never add `allow-same-origin`, never use `srcdoc` (it would inherit the app CSP),
  and never loosen `public/_headers` for them.
- **No new dependency or build step** unless the owner asks. Vendored libraries are committed in `public/vendor/`.
- Match the existing look (`public/app.css` tokens, glass over wallpaper, both themes) and keep UI text short French.
- Add or update a test for any logic change; keep existing tests passing unchanged.
- **No em dash (—) or en dash (–), anywhere**: UI text, comments, docs, commit messages, chat and anything an AI writes
  on a board. They read as AI-written. Use a colon, a comma, parentheses, a full stop or a plain hyphen instead.
