# UNO No Mercy

Real-time multiplayer UNO Show 'Em No Mercy for 2–10 players, running on Cloudflare's Free plan.

- `packages/engine` — pure rules engine (168-card deck, stacking, Mercy rule, 7-0, Colour Roulette), shared types and wire protocol.
- `apps/worker` — Cloudflare Worker: serves the client and routes each room code to its own `Room` Durable Object (WebSockets with hibernation, SQLite state, alarms for turn timers).
- `apps/web` — React + Vite + Tailwind client.

## Develop

```sh
npm install

# Terminal 1: API + Durable Objects on http://localhost:8787
npm run dev -w @nomercy/worker

# Terminal 2: client with hot reload on http://localhost:5173 (proxies /api to 8787)
npm run dev:web
```

`npm run dev` builds the client once and serves everything from the Worker on port 8787.

## Test

```sh
npm test          # engine + 1,000-game simulation, client connection tests, Durable Object tests
npm run typecheck
```

## Playing

Choose **Play vs Bots** on Home to start a private game with one Easy, Normal or Hard opponent. The browser remembers your difficulty. Enter a nickname once and future bot games start directly from Home. Quick play still looks for a public room.

On the results screen, guests can select **Ready for rematch**. The host can start a **Rematch** once all remaining players are connected and ready. Bots are always ready. The new deal keeps the room, settings, chat and scores, and clears the previous round’s activity log.

Nicknames are unique within a room, ignoring case. If a host disconnects, the longest-seated connected human becomes host. If everyone goes offline, the first person back takes over. Disconnected players must ready up again before the next deal. The host can remove offline seats in the lobby.

The client reconnects automatically after a connection drop and offers **Reconnect now** to retry immediately. It restores your saved seat if available and shows **Back home** for an expired invite. Requests stop waiting after 10 seconds. Check the table before retrying, since the original move may already have reached the server.

Use **Table** in the game header to choose Classic, Midnight, Royal, or Ruby. The previews apply immediately, affect only your view, and your choice is saved on this device.

Click your avatar in the lobby or beside your hand to pick an icon and background color. Save to share it with the room; the choice is remembered on this device for future rooms. Initials remain available.

## Deploy

```sh
npx wrangler login   # once
npm run deploy       # builds the client, then wrangler deploy
```

The app is served at `https://uno.zayarnaing.com` (a Workers custom domain; Cloudflare creates the DNS record and certificate on deploy). The `workers.dev` URL stays on but redirects pages there; its `/api` routes keep working.

## Rule choices

- With two active players, Wild Reverse +4 skips the opponent and returns the draw penalty (including any existing stack) to the player who played it. They may stack again or take the penalty.
- Stacking accepts a draw card of equal or higher value (+2 ≤ +4 ≤ +6 ≤ +10) that could also be played normally: a wild draw card, a coloured one in the colour in play, or the same card as the top one (blue +4 on red +4). A coloured +4 can also go on a +2 in any colour (blue +4 on red +2).
- The first discard is always a number card.
- Colour Roulette: the player who plays it doesn't pick a colour. The next player names one, flips until it appears, keeps every flipped card, and loses their turn; the named colour becomes the colour in play.
- Draw takes one card per tap, even when holding a playable card. The turn stays with you: play any legal card or draw again (the 25-card Mercy limit still applies).
- Match time (optional, set by the host: 5–20 minutes): when the clock runs out the game ends; the player with the fewest cards wins, ties go to the fewest card points (numbers at face value, coloured actions 20, wilds 50), then the earlier seat. A pending stack is dropped.
- Any active human can vote to finish now (scored like the match clock) or cancel (no winner, back to the lobby). A majority of active humans must agree within 30 seconds. The room recounts when someone leaves or is eliminated. A sole remaining human decides immediately.
- A timed-out player draws until playable but keeps the card; after 3 timeouts in a row their turns shrink to 3 seconds.
- Quick play puts you in a public room that's waiting for players, or opens a new one. A Quick play room you're alone in gets a Normal bot after 1 minute (once). Rooms from "Create a private room" are private until the host switches on Public; public rooms show under Open rooms on the home screen while they're in the lobby with a free seat.
- UNO is called with one card left; until then, anyone can catch you for +2.
- Bots: the host can add up to 2 computer players (Easy, Normal or Hard) in the lobby. They are always ready, move after a short think, call UNO (Easy ones sometimes forget), may catch players who forget, and sometimes throw something back. They don't vote, only play while someone is connected, and leave when the last person does. Their wins count on the scoreboard.
