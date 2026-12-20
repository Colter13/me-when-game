# Me When...

A Jackbox-style party game. Everyone joins from their phone or laptop, the leader uploads pictures, and each picture is a round where players caption it starting with **"Me when..."**. Captions are shown one at a time anonymously, everyone votes for their favorite, and each vote is worth 100 points.

## Run it

You need [Node.js](https://nodejs.org) 18 or newer.

```bash
npm install
npm start
```

The server prints two addresses:

- `http://localhost:3000` for the computer running the game
- `http://<your-ip>:3000` for friends on the same Wi-Fi

To play with people who aren't on your Wi-Fi, run a tunnel such as `npx localtunnel --port 3000` or `cloudflared tunnel --url http://localhost:3000` and share the link it gives you.

## How a game works

1. The first person clicks **Start a new game** and becomes the leader. They get a 4-letter code to share.
2. Everyone else enters their name and the code. You need at least 3 players to start.
3. The leader picks who brings the pictures, picks the time limit, and clicks **Start**. Each picture is one round.
   - **I'll upload them:** the leader uploads all the pictures.
   - **Everyone adds one:** each player picks one picture from their camera roll. Nobody sees the others' pictures until their round, and the order is shuffled.
4. Each round:
   - **Caption:** everyone finishes "Me when..." for the picture. The round moves on when everyone has submitted or time runs out.
   - **Showcase:** each caption gets its own spotlight, one at a time with no names, revealed word by word.
   - **Vote:** everyone votes for their favorite (not your own). Same time limit.
   - **Results:** every caption is shown with its author's name and vote count.
   - **Leaderboard:** current standings, then the next round starts.
5. After the last picture, the winner is shown. Pictures are cleared, and the leader can go back to the lobby for a new game.

### Leader powers

- Choose who brings the pictures, upload and remove pictures, and set the time limit (lobby).
- Choose **I'm playing** or **Just hosting** (lobby). A hosting leader runs the game and sees everything but doesn't caption, vote or appear on the leaderboard, and doesn't count toward the 3-player minimum. Their screen turns into a big shared display for a TV or laptop: a large join banner with the code, a big picture, a live "captions in" counter, a full-screen caption spotlight, and large results.
- Hand the leader role to someone else at any time ("Make leader" in the lobby, or the "Hand off leader to..." menu during the game).
- Skip ahead in any phase (skip the timer, end voting, etc.).
- If the leader disconnects for more than 5 seconds, leadership passes to the next connected player automatically.

Refreshing the page puts you back in your game.

## Music

The leader's screen plays "Vibing Over Venus" on a loop (quieter during the caption spotlight). The leader can turn it on or off with the music button at the top; the choice is remembered. Browsers only start audio after a tap, so it begins on the leader's first click.

Music: "Vibing Over Venus" by Kevin MacLeod (incompetech.com), licensed under Creative Commons: By Attribution 4.0. The credit is shown at the bottom of every page.

## Settings

Environment variables (optional):

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | 3000 | Port to listen on |
| `SHOWCASE_INTRO_MS` | 3000 | How long the "Here come the captions..." screen shows |
| `SHOWCASE_MS` | 7000 | How long each caption is in the spotlight (longer captions get up to 4 extra seconds) |
| `RESULTS_MS` | 12000 | How long results stay up before the leaderboard |
| `LEADERBOARD_MS` | 10000 | How long the leaderboard stays up before the next round |

## Files

- `server.js`: game server (Express + Socket.IO). All game state lives in memory.
- `public/`: the web page (`index.html`, `app.js`, `style.css`).
- `public/fonts/`: Lilita One (headings) and Nunito (text), bundled so the game works without internet. Both use the SIL Open Font License.
