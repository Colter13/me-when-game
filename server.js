// "Me When..." — a party game server (Express + Socket.IO)
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const SHOWCASE_MS = Number(process.env.SHOWCASE_MS || 7000); // time each caption is in the spotlight
const SHOWCASE_INTRO_MS = Number(process.env.SHOWCASE_INTRO_MS || 3000); // "here come the captions" beat
const RESULTS_MS = Number(process.env.RESULTS_MS || 12000); // auto-advance from results
const LEADERBOARD_MS = Number(process.env.LEADERBOARD_MS || 10000); // auto-advance from leaderboard
const POINTS_PER_VOTE = 100;
const MAX_IMAGES = 30;
const MAX_CAPTION = 140;
const MIN_PLAYERS = 3;
const TIME_OPTIONS = [30, 60, 100, 120, 150]; // seconds the leader can pick from

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 12 * 1024 * 1024 });

/** rooms: code -> room */
const rooms = new Map();

function makeCode() {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code;
  do {
    code = Array.from({ length: 4 }, () => letters[Math.floor(Math.random() * letters.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function newRoom(code) {
  return {
    code,
    players: new Map(), // playerId -> { id, name, score, socketId, connected }
    order: [], // playerIds in join order
    leaderId: null,
    images: [], // { id, dataUrl, ownerId }
    pictureMode: 'leader', // 'leader' = leader uploads all, 'everyone' = each player adds one
    timeLimit: 60, // seconds for captions and voting
    phase: 'lobby',
    round: -1,
    captions: new Map(), // playerId -> text
    entries: [], // shuffled [{ id, authorId, text }]
    votes: new Map(), // voterId -> entryId
    showIndex: 0,
    deadline: null,
    timer: null,
    lastResults: null,
  };
}

const connectedPlayers = (room) => room.order.map((id) => room.players.get(id)).filter((p) => p && p.connected);
// Connected players taking part in the match (a leader who is "just hosting" sits out)
const activePlayers = (room) => connectedPlayers(room).filter((p) => !p.spectating);

function clearTimer(room) {
  if (room.timer) clearTimeout(room.timer);
  room.timer = null;
  room.deadline = null;
}

function setTimer(room, ms, fn) {
  clearTimer(room);
  room.deadline = Date.now() + ms;
  room.timer = setTimeout(() => {
    room.timer = null;
    room.deadline = null;
    fn();
  }, ms);
}

function leaderboard(room) {
  return room.order
    .map((id) => room.players.get(id))
    .filter((p) => !p.spectating)
    .map((p) => ({ id: p.id, name: p.name, score: p.score, connected: p.connected }))
    .sort((a, b) => b.score - a.score);
}

/** Public state, personalized per player. */
function stateFor(room, playerId) {
  const me = room.players.get(playerId);
  const s = {
    code: room.code,
    phase: room.phase,
    you: playerId,
    leaderId: room.leaderId,
    isLeader: room.leaderId === playerId,
    players: room.order.map((id) => {
      const p = room.players.get(id);
      return {
        id: p.id,
        name: p.name,
        score: p.score,
        connected: p.connected,
        spectating: !!p.spectating,
        contributed: room.images.some((img) => img.ownerId === id),
        submitted: room.phase === 'caption' ? room.captions.has(id) : room.phase === 'voting' ? room.votes.has(id) : false,
      };
    }),
    timeLimit: room.timeLimit,
    minPlayers: MIN_PLAYERS,
    spectating: !!(me && me.spectating),
    imageCount: room.images.length,
    round: room.round,
    totalRounds: room.images.length,
    deadline: room.deadline,
    now: Date.now(),
    score: me ? me.score : 0,
  };
  if (room.phase === 'lobby') {
    s.pictureMode = room.pictureMode;
    if (room.pictureMode === 'leader') {
      s.thumbs = room.images.map((img) => ({ id: img.id, dataUrl: img.dataUrl }));
    } else {
      // Keep everyone's pictures a surprise: you only see your own
      const mine = room.images.find((img) => img.ownerId === playerId);
      s.myPicture = mine ? mine.dataUrl : null;
    }
  }
  if (['caption', 'showcase', 'voting', 'results'].includes(room.phase)) {
    s.image = room.images[room.round].dataUrl;
  }
  if (room.phase === 'caption') {
    s.myCaption = room.captions.get(playerId) || null;
  }
  if (room.phase === 'showcase') {
    s.showIndex = room.showIndex;
    s.showTotal = room.entries.length;
    s.showText = room.entries[room.showIndex] ? room.entries[room.showIndex].text : null;
  }
  if (room.phase === 'voting') {
    s.entries = room.entries.map((e) => ({ id: e.id, text: e.text, mine: e.authorId === playerId }));
    s.myVote = room.votes.get(playerId) || null;
  }
  if (room.phase === 'results' || room.phase === 'leaderboard' || room.phase === 'gameover') {
    s.results = room.lastResults;
  }
  if (room.phase === 'leaderboard' || room.phase === 'gameover') {
    s.leaderboard = leaderboard(room);
  }
  return s;
}

function broadcast(room) {
  for (const p of room.players.values()) {
    if (p.connected && p.socketId) io.to(p.socketId).emit('state', stateFor(room, p.id));
  }
}

function ensureLeader(room) {
  const leader = room.players.get(room.leaderId);
  if (leader && leader.connected) return;
  const next = connectedPlayers(room)[0];
  if (next) room.leaderId = next.id;
}

// ---------- Game flow ----------

function startRound(room) {
  room.round += 1;
  if (room.round >= room.images.length) return endGame(room);
  room.phase = 'caption';
  room.captions = new Map();
  room.votes = new Map();
  room.entries = [];
  room.lastResults = null;
  setTimer(room, room.timeLimit * 1000, () => startShowcase(room));
  broadcast(room);
}

function maybeEndCaptions(room) {
  if (room.phase !== 'caption') return;
  const active = activePlayers(room);
  if (active.length > 0 && active.every((p) => room.captions.has(p.id))) startShowcase(room);
}

function startShowcase(room) {
  clearTimer(room);
  room.entries = shuffle(
    [...room.captions.entries()].map(([authorId, text], i) => ({ id: `e${room.round}_${i}`, authorId, text }))
  );
  if (room.entries.length === 0) return showResults(room);
  room.phase = 'showcase';
  room.showIndex = -1; // -1 = intro screen
  const step = () => {
    let ms = SHOWCASE_INTRO_MS;
    if (room.showIndex >= 0) {
      // Longer captions get a little extra time to sink in
      const words = room.entries[room.showIndex].text.split(' ').length;
      ms = SHOWCASE_MS + Math.min(4000, words * 150);
    }
    setTimer(room, ms, () => {
      room.showIndex += 1;
      if (room.showIndex >= room.entries.length) startVoting(room);
      else step();
    });
    broadcast(room); // after the timer is set, so clients get the deadline
  };
  step();
}

function eligibleVoters(room) {
  return activePlayers(room).filter((p) => room.entries.some((e) => e.authorId !== p.id));
}

function startVoting(room) {
  if (eligibleVoters(room).length === 0) return showResults(room);
  room.phase = 'voting';
  room.votes = new Map();
  setTimer(room, room.timeLimit * 1000, () => showResults(room));
  broadcast(room);
}

function maybeEndVoting(room) {
  if (room.phase !== 'voting') return;
  const voters = eligibleVoters(room);
  if (voters.every((p) => room.votes.has(p.id))) showResults(room);
}

function showResults(room) {
  clearTimer(room);
  const counts = new Map(room.entries.map((e) => [e.id, 0]));
  for (const entryId of room.votes.values()) counts.set(entryId, (counts.get(entryId) || 0) + 1);
  const results = room.entries.map((e) => {
    const votes = counts.get(e.id) || 0;
    const author = room.players.get(e.authorId);
    if (author) author.score += votes * POINTS_PER_VOTE;
    return {
      text: e.text,
      votes,
      points: votes * POINTS_PER_VOTE,
      author: author ? author.name : 'Unknown',
    };
  });
  results.sort((a, b) => b.votes - a.votes);
  room.lastResults = { round: room.round, entries: results };
  room.phase = 'results';
  setTimer(room, RESULTS_MS, () => showLeaderboard(room));
  broadcast(room);
}

function showLeaderboard(room) {
  clearTimer(room);
  if (room.round >= room.images.length - 1) return endGame(room);
  room.phase = 'leaderboard';
  setTimer(room, LEADERBOARD_MS, () => startRound(room));
  broadcast(room);
}

function endGame(room) {
  clearTimer(room);
  room.phase = 'gameover';
  room.images = []; // pictures are cleared after every game
  broadcast(room);
}

// ---------- Sockets ----------

io.on('connection', (socket) => {
  let room = null;
  let playerId = null;

  const err = (message) => socket.emit('errorMsg', message);
  const isLeader = () => room && room.leaderId === playerId;

  function attach(r, pid, name) {
    room = r;
    playerId = pid;
    socket.join(r.code);
    let p = r.players.get(pid);
    if (!p) {
      p = { id: pid, name, score: 0, socketId: socket.id, connected: true };
      r.players.set(pid, p);
      r.order.push(pid);
    } else {
      // Kick a stale socket using the same player id
      if (p.socketId && p.socketId !== socket.id) io.sockets.sockets.get(p.socketId)?.disconnect(true);
      p.socketId = socket.id;
      p.connected = true;
      if (name) p.name = name;
    }
    if (!r.leaderId) r.leaderId = pid;
    ensureLeader(r);
    socket.emit('joined', { code: r.code, playerId: pid });
    broadcast(r);
  }

  const cleanName = (n) => String(n || '').trim().slice(0, 20);

  socket.on('create', ({ name, playerId: pid }) => {
    name = cleanName(name);
    if (!name) return err('Please enter a name.');
    const r = newRoom(makeCode());
    rooms.set(r.code, r);
    attach(r, String(pid || socket.id), name);
  });

  socket.on('join', ({ code, name, playerId: pid }) => {
    code = String(code || '').trim().toUpperCase();
    name = cleanName(name);
    const r = rooms.get(code);
    if (!r) return err(`No game found with code ${code || '(blank)'}.`);
    pid = String(pid || socket.id);
    const existing = r.players.get(pid);
    if (!existing && !name) return err('Please enter a name.');
    const taken = [...r.players.values()].some(
      (p) => p.id !== pid && p.name.toLowerCase() === (name || '').toLowerCase()
    );
    if (taken) return err('That name is already taken in this game.');
    attach(r, pid, name || existing.name);
  });

  const newImage = (dataUrl) => ({ id: Math.random().toString(36).slice(2), dataUrl, ownerId: playerId });
  const isImage = (d) => typeof d === 'string' && d.startsWith('data:image/');

  // Replies through `ack` so the uploader knows the picture really arrived
  socket.on('addImages', (dataUrls, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    if (!room) return reply({ ok: false, retry: true }); // not (re)joined yet
    if (room.phase !== 'lobby') return reply({ ok: false, error: 'The game has already started.' });
    if (room.pictureMode === 'everyone') {
      // One picture per player: a new upload replaces your old one
      const d = [].concat(dataUrls || []).find(isImage);
      if (!d) return reply({ ok: false, error: "That file isn't a picture." });
      room.images = room.images.filter((img) => img.ownerId !== playerId);
      room.images.push(newImage(d));
      broadcast(room);
      return reply({ ok: true });
    }
    if (!isLeader()) return reply({ ok: false, error: 'Only the leader can upload pictures.' });
    for (const d of [].concat(dataUrls || [])) {
      if (!isImage(d)) continue;
      if (room.images.length >= MAX_IMAGES) {
        broadcast(room);
        return reply({ ok: false, error: `Max ${MAX_IMAGES} pictures.` });
      }
      room.images.push(newImage(d));
    }
    broadcast(room);
    reply({ ok: true });
  });

  socket.on('removeImage', (id) => {
    if (!room || room.phase !== 'lobby') return;
    if (room.pictureMode === 'everyone') {
      room.images = room.images.filter((img) => img.ownerId !== playerId);
    } else {
      if (!isLeader()) return;
      room.images = room.images.filter((img) => img.id !== id);
    }
    broadcast(room);
  });

  socket.on('setPictureMode', (mode) => {
    if (!isLeader() || room.phase !== 'lobby') return;
    if (!['leader', 'everyone'].includes(mode) || mode === room.pictureMode) return;
    room.pictureMode = mode;
    room.images = []; // switching modes starts the picture pile over
    broadcast(room);
  });

  socket.on('setTimeLimit', (secs) => {
    if (!isLeader()) return;
    const n = Number(secs);
    if (!TIME_OPTIONS.includes(n)) return;
    room.timeLimit = n;
    broadcast(room);
  });

  socket.on('transferLeader', (targetId) => {
    if (!isLeader()) return;
    const t = room.players.get(targetId);
    if (!t || !t.connected) return err('That player is not connected.');
    // In the lobby, handing off also hands back your seat in the game
    if (room.phase === 'lobby') room.players.get(playerId).spectating = false;
    room.leaderId = targetId;
    broadcast(room);
  });

  socket.on('setLeaderPlays', (plays) => {
    if (!isLeader() || room.phase !== 'lobby') return;
    room.players.get(playerId).spectating = !plays;
    broadcast(room);
  });

  socket.on('start', () => {
    if (!isLeader() || room.phase !== 'lobby') return;
    if (activePlayers(room).length < MIN_PLAYERS) return err(`You need at least ${MIN_PLAYERS} players to start.`);
    if (room.images.length === 0) return err('Upload at least one picture first.');
    for (const p of room.players.values()) p.score = 0;
    if (room.pictureMode === 'everyone') room.images = shuffle(room.images);
    room.round = -1;
    startRound(room);
  });

  socket.on('caption', (text) => {
    if (!room || room.phase !== 'caption') return;
    if (room.players.get(playerId).spectating) return err("You're hosting this match, so you don't caption.");
    text = String(text || '').replace(/\s+/g, ' ').trim();
    text = text.replace(/^me when\s*/i, '').slice(0, MAX_CAPTION);
    if (!text) return err('Write something!');
    room.captions.set(playerId, `Me when ${text}`);
    broadcast(room);
    maybeEndCaptions(room);
  });

  socket.on('vote', (entryId) => {
    if (!room || room.phase !== 'voting') return;
    if (room.players.get(playerId).spectating) return err("You're hosting this match, so you don't vote.");
    const entry = room.entries.find((e) => e.id === entryId);
    if (!entry) return;
    if (entry.authorId === playerId) return err("You can't vote for your own caption.");
    room.votes.set(playerId, entryId);
    broadcast(room);
    maybeEndVoting(room);
  });

  // Leader can skip ahead in any timed phase
  socket.on('advance', () => {
    if (!isLeader()) return;
    switch (room.phase) {
      case 'caption': return startShowcase(room);
      case 'showcase': return startVoting(room);
      case 'voting': return showResults(room);
      case 'results': return showLeaderboard(room);
      case 'leaderboard': return startRound(room);
    }
  });

  socket.on('playAgain', () => {
    if (!isLeader() || room.phase !== 'gameover') return;
    clearTimer(room);
    room.phase = 'lobby';
    room.round = -1;
    room.images = [];
    for (const p of room.players.values()) p.score = 0;
    room.lastResults = null;
    broadcast(room);
  });

  socket.on('disconnect', () => {
    if (!room) return;
    const p = room.players.get(playerId);
    if (!p || p.socketId !== socket.id) return;
    p.connected = false;
    p.socketId = null;
    const r = room;
    if (connectedPlayers(r).length === 0) {
      // Keep empty room for a while so refreshes can reconnect
      setTimeout(() => {
        if (connectedPlayers(r).length === 0) {
          clearTimer(r);
          rooms.delete(r.code);
        }
      }, 10 * 60 * 1000);
      return;
    }
    broadcast(r);
    maybeEndCaptions(r);
    maybeEndVoting(r);
    // Give the leader a few seconds to come back (e.g. page refresh) before handing off
    setTimeout(() => {
      const before = r.leaderId;
      ensureLeader(r);
      if (r.leaderId !== before) broadcast(r);
    }, 5000);
  });
});

server.listen(PORT, () => {
  const nets = require('os').networkInterfaces();
  const ips = Object.values(nets).flat().filter((n) => n && n.family === 'IPv4' && !n.internal).map((n) => n.address);
  console.log(`Me When... is running!`);
  console.log(`  On this computer:  http://localhost:${PORT}`);
  for (const ip of ips) console.log(`  On your Wi-Fi:     http://${ip}:${PORT}`);
});
