# Tralalero

A real-time Kanban board and whiteboard for small teams, with a built-in MCP server so AI assistants can work on it too.

Open a link, pick your name, and everyone sees every change as it happens. The interface is in French.

## Features

- Lists and cards with drag and drop, labels, members, due dates, checklists, comments and covers
- Live sync, presence, a team chat and an activity log
- `@Prénom` mentions in the chat and in comments, an unread count on « Discussion » and in the tab title, and optional system notifications when you are mentioned
- A shared whiteboard: shapes, sticky notes, text, arrows, freehand drawing and images, a « Maquette » kit of wireframe pieces (button, text field, navbar, card, table, image, phone and desktop frames) and live HTML/CSS/JS pages that run isolated from the board
- A read-only « Vue client » link for a client or teacher: the board, cards, Bilan and whiteboard live, without the code, the chat or any way to edit; turned off or renewed from Partager
- Search, filters, bulk actions, a trash bin and JSON import/export
- A merge request link on each card, a Markdown export for the team's repository, and full backups (everything but the chat) that bring a lost or deleted board back in one step
- Automatic hourly copies of every board that changed, kept apart from the board (every hour for a day, then one a day for a week), restorable even after the board was deleted
- A card limit per list (work in progress), shown as « 4 / 3 » when a list holds too much, and a « Bloqué » status with its reason on cards
- A « Bilan » of the project: key figures, a burn-up chart, cards done per day and per member, cards waiting in review, blocked cards, downloadable as an image
- Glass design over photo wallpapers, light and dark themes
- Works offline and installs on a phone's home screen
- An MCP server per board: Claude, ChatGPT or Gemini can do everything a person can, signed as `Claude (Marie)`, including drawing a mockup screen or an HTML page in one call; at the start of a task it sees the messages that mention its user

## Tech Stack

- HTML
- CSS
- JavaScript (Preact + htm, no build step)
- Cloudflare Workers and Durable Objects (SQLite)
- Model Context Protocol (MCP)

## Usage

Requires Node.js 22 or newer.

```bash
npm install
npm run dev      # http://localhost:8787
npm test
```

Deploy to Cloudflare's free plan:

```bash
npx wrangler login
npm run deploy
```

To connect an AI, open a board, click **Partager**, then **Connecter une IA** and paste the copied message to your assistant.

## Project Structure

```text
tralalero/
├── public/
│   ├── index.html
│   ├── app.css
│   ├── js/
│   │   ├── main.js        app shell, routing, shortcuts
│   │   ├── store.js       state and live connection
│   │   ├── board.js       header, lists, cards, chat
│   │   ├── card.js        card dialog
│   │   ├── canvas.js      whiteboard
│   │   └── ...
│   ├── vendor/            bundled third-party code
│   └── wallpapers/
├── src/
│   ├── worker.js          backend (one Durable Object per board)
│   └── mcp.js             MCP server for AI assistants
├── tools/
├── test/
└── README.md
```

## Development

This project was vibecoded with AI, but I use it frequently and I love it!

## License

This project uses the Inter typeface (SIL Open Font License), Phosphor icons (MIT) and wallpapers from Unsplash (Unsplash License).
