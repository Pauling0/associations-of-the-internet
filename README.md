# Associations of the Internet

Speak or type a sentence and watch it as a sequence of GIFs: for every word, the first result GIPHY returns. A web version of the installation "Associations of the Net" (UdK Berlin, 2016).

## How it works

- `frontend/` is the page: plain HTML, CSS and JavaScript, no build step. Speech input uses the browser's Web Speech API; typing always works.
- `server.js` is a small Node service without dependencies. It serves the page and answers `GET /gif?word=…&lang=de-DE` with the first GIPHY result. The GIPHY key stays on the server and results are cached. GIPHY allows a fixed number of searches per hour; when they are used up, the page says at what time it continues.

## Conversation

The installation was a conversation between two people who only saw each other's GIFs. The page keeps that: a sentence can be put into a queue, a stranger sees it as GIFs only and replies with a sentence of their own. The wording is never shown to the other side. Every message can be answered exactly once, and the reply then waits for the next answer, so a conversation grows over time, possibly between many people. A whole conversation can be watched and shared as one sequence of GIFs, again without any words. Authors find replies through a private link that is kept in their browser.

Messages and the search cache are stored as JSON files in `DATA_DIR` (default `./data`).

## Run locally

Requires Node 20 or newer and a GIPHY API key (developers.giphy.com).

```bash
cp .env.example .env      # then put your key into .env
node --env-file=.env server.js
# open http://localhost:8080
```

## Deploy

The `Dockerfile` builds a container that listens on port 8080. Set `GIPHY_API_KEY` as an environment variable on the host and mount a volume at `/data` so messages survive a restart. Optional settings are listed at the top of `server.js`.

## Sharing

"Link kopieren" puts the sentence into the URL (`?text=…&lang=de`). The GIFs are looked up again when the link is opened, so the same sentence can show different images later.

GIFs are provided by GIPHY. The typeface Pixelify Sans is licensed under the SIL Open Font License (`frontend/fonts/OFL.txt`). Code: MIT, see `LICENSE`.
