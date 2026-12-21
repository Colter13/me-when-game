/* global io */
const socket = io();
const $app = document.getElementById('app');
const $room = document.getElementById('roomInfo');
const $toast = document.getElementById('toast');

// Stable identity so a page refresh puts you back in your game
let playerId = localStorage.getItem('mw_pid');
if (!playerId) {
  playerId = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2)) + '';
  localStorage.setItem('mw_pid', playerId);
}

let state = null;
let clockOffset = 0; // server time - local time
let draft = ''; // caption being typed
let draftRound = -1;
let uploading = false;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toast(msg) {
  $toast.textContent = msg;
  $toast.classList.remove('hidden');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => $toast.classList.add('hidden'), 3000);
}

// ---------- Socket events ----------
socket.on('connect', () => {
  const code = sessionStorage.getItem('mw_code');
  if (code) socket.emit('join', { code, playerId, name: localStorage.getItem('mw_name') || '' });
});
let joinedSid = null; // socket id the server has attached to our game
socket.on('joined', ({ code }) => {
  joinedSid = socket.id;
  sessionStorage.setItem('mw_code', code);
  const url = new URL(location.href);
  url.searchParams.set('code', code);
  history.replaceState(null, '', url);
});
socket.on('errorMsg', (m) => {
  toast(m);
  // Failed auto-rejoin (e.g. server restarted): forget the old code
  if (!state && m.startsWith('No game found')) sessionStorage.removeItem('mw_code');
});
socket.on('state', (s) => {
  clockOffset = s.now - Date.now();
  state = s;
  render();
});
socket.on('disconnect', () => toast('Connection lost... reconnecting'));

// ---------- Helpers ----------
function secondsLeft() {
  if (!state || !state.deadline) return null;
  return Math.max(0, Math.ceil((state.deadline - (Date.now() + clockOffset)) / 1000));
}
function timerHtml() {
  return state.deadline ? `<div class="timer" id="timer"></div>` : '';
}
setInterval(() => {
  const el = document.getElementById('timer');
  if (!el) return;
  const s = secondsLeft();
  if (s == null) return;
  el.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  el.classList.toggle('low', s <= 10);
}, 200);

const me = () => state.players.find((p) => p.id === state.you);
const leaderName = () => (state.players.find((p) => p.id === state.leaderId) || {}).name || '?';

function playerList(showStatus) {
  return `<ul class="players">${state.players
    .map((p) => {
      const cls = [p.connected ? '' : 'off', showStatus && p.submitted ? 'done' : '', p.spectating ? 'host' : ''].join(' ');
      return `<li class="${cls}"><span>${esc(p.name)} ${p.id === state.leaderId ? '<span class="badge">LEADER</span>' : ''} ${
        p.spectating ? '<span class="badge host">HOSTING</span>' : ''
      } ${
        p.id === state.you ? '<span class="badge you">YOU</span>' : ''
      }</span>${showStatus && p.submitted ? '<span class="check">✓</span>' : ''}${
        state.phase === 'lobby' && state.pictureMode === 'everyone' ? `<span title="${p.contributed ? 'Picture added' : 'No picture yet'}">${p.contributed ? '📷' : '⏳'}</span>` : ''
      }${
        state.isLeader && state.phase === 'lobby' && p.id !== state.you && p.connected
          ? `<button class="small secondary" data-act="makeLeader" data-id="${esc(p.id)}">Make leader</button>`
          : ''
      }</li>`;
    })
    .join('')}</ul>`;
}

function leaderControls(label) {
  if (!state.isLeader) return '';
  const others = state.players.filter((p) => p.id !== state.you && p.connected);
  return `<div class="leaderBar">
    ${label ? `<button class="secondary" data-act="advance">${label}</button>` : ''}
    ${
      others.length && state.phase !== 'lobby'
        ? `<select id="handoff" style="width:auto"><option value="">Hand off leader to...</option>${others
            .map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`)
            .join('')}</select>`
        : ''
    }
  </div>`;
}

const roundLabel = () => `<div class="roundLabel">Round ${state.round + 1} of ${state.totalRounds}</div>`;

// ---------- Screens ----------
function homeScreen() {
  const code = new URLSearchParams(location.search).get('code') || '';
  const name = localStorage.getItem('mw_name') || '';
  return `<div class="card stack">
    <h2>Join the party</h2>
    <input type="text" id="name" placeholder="Your name" maxlength="20" value="${esc(name)}" autocomplete="off" />
    <div class="row">
      <input class="grow" type="text" id="code" placeholder="Game code" maxlength="4" value="${esc(code)}" style="text-transform:uppercase;letter-spacing:4px" autocomplete="off" />
      <button data-act="join">Join game</button>
    </div>
    <div class="or">— or —</div>
    <button class="pink" style="width:100%" data-act="create">Start a new game (you'll be the leader)</button>
  </div>
  <div class="card muted">
    <b>How to play:</b> the leader uploads pictures. Each picture is a round. Everyone writes a caption that starts with
    <b>"Me when..."</b>, then the captions are shown anonymously and everyone votes for their favorite.
    Each vote is worth 100 points. Most points at the end wins!
  </div>`;
}

function lobbyScreen() {
  const times = [30, 60, 100, 120, 150];
  const everyone = state.pictureMode === 'everyone';
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const connected = state.players.filter((p) => p.connected);
  const playing = connected.filter((p) => !p.spectating);
  const contributed = state.players.filter((p) => p.contributed).length;

  // Picture section: leader uploads all, or each player adds one of their own
  const myPictureCard = `<div class="card">
      <h3>Your picture</h3>
      <p class="muted" style="margin-top:0">Pick one picture from your camera roll. Nobody sees it until its round.</p>
      ${state.myPicture ? `<img class="picture" src="${state.myPicture}" alt="Your picture" style="max-height:30vh;margin-bottom:12px" />` : ''}
      <div class="row">
        <button class="grow ${state.myPicture ? 'secondary' : ''}" data-act="pick" ${uploading ? 'disabled' : ''}>${
    uploading ? 'Uploading...' : state.myPicture ? '🔄 Change picture' : '📷 Add your picture'
  }</button>
        ${state.myPicture ? '<button class="secondary" data-act="rmImg">Remove</button>' : ''}
      </div>
    </div>`;

  const leaderUploads = `
        <div class="row" style="margin-top:14px">
          <label class="grow"><button class="secondary" style="width:100%" data-act="pick" ${uploading ? 'disabled' : ''}>${uploading ? 'Uploading...' : '📷 Upload pictures'}</button></label>
        </div>
        <div class="thumbs">${(state.thumbs || [])
          .map((t, i) => `<div class="t"><img src="${t.dataUrl}" alt="" /><span class="n">${i + 1}</span><button data-act="rmImg" data-id="${esc(t.id)}">✕</button></div>`)
          .join('')}</div>`;

  const leaderPanel = state.isLeader
    ? `<div class="card">
        <h3>Leader setup</h3>
        <label>Are you playing too?</label>
        <div class="segmented">
          <button class="${state.spectating ? '' : 'on'}" data-act="leaderPlays" data-id="yes">I'm playing</button>
          <button class="${state.spectating ? 'on' : ''}" data-act="leaderPlays" data-id="no">Just hosting</button>
        </div>
        <p class="muted small">${state.spectating ? "You'll run the game and see everything, but won't caption, vote or score." : 'You caption and vote like everyone else.'}</p>
        <label>Who brings the pictures?</label>
        <div class="segmented">
          <button class="${everyone ? '' : 'on'}" data-act="mode" data-id="leader">I'll upload them</button>
          <button class="${everyone ? 'on' : ''}" data-act="mode" data-id="everyone">Everyone adds one</button>
        </div>
        <p class="muted small">Switching clears the pictures uploaded so far.</p>
        <label>Time limit per caption / vote
          <select id="timeLimit">${times
            .map((t) => `<option value="${t}" ${t === state.timeLimit ? 'selected' : ''}>${t} seconds</option>`)
            .join('')}</select>
        </label>
        ${everyone ? `<p class="muted">${contributed} of ${plural(connected.length, 'player')} have added a picture.</p>` : leaderUploads}
        <p class="muted">${plural(state.imageCount, 'picture')} = ${plural(state.imageCount, 'round')}</p>
        ${
          playing.length < state.minPlayers
            ? `<p class="muted center">Waiting for ${plural(state.minPlayers - playing.length, 'more player')} (you need at least ${state.minPlayers} to play)</p>`
            : ''
        }
        <button style="width:100%" data-act="start" ${state.imageCount && playing.length >= state.minPlayers ? '' : 'disabled'}>Everyone's in, start the game!</button>
      </div>`
    : `<div class="card center">
        <h2>Waiting for ${esc(leaderName())} to start the game...</h2>
        <p class="muted">${
          everyone ? `${contributed} of ${plural(connected.length, 'player')} have added a picture` : `${plural(state.imageCount, 'picture')} uploaded`
        } · ${state.timeLimit}s time limit</p>
      </div>`;

  const joinBanner = state.spectating
    ? `<div class="joinBanner"><span>Join at <b>${esc(location.host)}</b></span><span>Code <b class="code">${esc(state.code)}</b></span></div>`
    : '';
  return `${joinBanner}<div class="card">
      <h3>Players (${connected.length})</h3>
      ${playerList(false)}
      <p class="muted" style="margin-bottom:0">Friends join at <b>${esc(location.origin)}</b> with code <b>${esc(state.code)}</b></p>
    </div>${everyone ? myPictureCard : ''}${leaderPanel}`;
}

function captionScreen() {
  if (draftRound !== state.round) {
    draft = '';
    draftRound = state.round;
  }
  const mine = state.myCaption;
  const waiting = state.players.filter((p) => p.connected && !p.spectating && !p.submitted).length;
  return `<div class="card">
      <div class="row" style="justify-content:space-between">${roundLabel()}${timerHtml()}</div>
      <img class="picture" src="${state.image}" alt="Round picture" style="margin-top:10px" />
    </div>
    ${
      state.spectating
        ? (() => {
            const players = state.players.filter((p) => p.connected && !p.spectating);
            const done = players.length - waiting;
            return `<div class="card center hostStatus"><h3>Write your captions on your phones!</h3>
              <div class="bigCount">${done}<span>/${players.length}</span></div>
              <p class="muted">captions in</p></div>`;
          })()
        : `<div class="card stack">
      ${
        mine
          ? `<div class="center"><h2>Submitted! ✓</h2><p class="bigCaption" style="padding:10px;font-size:24px">${esc(mine)}</p>
             <p class="muted">Waiting on ${waiting} more player${waiting === 1 ? '' : 's'}... You can still change it.</p></div>`
          : '<h2>Caption this!</h2>'
      }
      <div class="captionInput">
        <span class="prefix">Me when</span>
        <input type="text" id="caption" maxlength="140" placeholder="...you finish the whole bag of chips" autocomplete="off" value="${esc(draft)}" />
      </div>
      <button style="width:100%" data-act="submitCaption">${mine ? 'Update caption' : 'Submit'}</button>
    </div>`
    }
    <div class="card"><h3>Who's done</h3>${playerList(true)}${leaderControls('Skip timer ⏭')}</div>`;
}

function showcaseScreen() {
  const skip = state.isLeader ? '<button class="small skipBtn" data-act="advance">Skip to voting ⏭</button>' : '';
  if (state.showIndex < 0) {
    return `<div class="spotlight intro">
        ${roundLabel()}
        <div class="introTitle">Here come the captions...</div>
        <p>${state.showTotal} caption${state.showTotal === 1 ? '' : 's'}, no names. Pick your favorite after.</p>
        ${skip}
      </div>`;
  }
  // Reveal the caption word by word after "Me when"
  const rest = String(state.showText || '').replace(/^Me when\s*/i, '');
  const words = rest.split(' ').filter(Boolean);
  const msLeft = Math.max(0, state.deadline - (Date.now() + clockOffset));
  return `<div class="spotlight">
      <div class="row" style="justify-content:space-between">${roundLabel()}<span class="count">${state.showIndex + 1} / ${state.showTotal}</span></div>
      <img class="picture" src="${state.image}" alt="Round picture" />
      <div class="spotCaption">
        <span class="me">Me when</span>
        ${words.map((w, i) => `<span class="w" style="animation-delay:${0.7 + i * 0.16}s">${esc(w)}</span>`).join(' ')}
      </div>
      <div class="progress"><div style="animation-duration:${msLeft}ms"></div></div>
      ${skip}
    </div>`;
}

function votingScreen() {
  const voted = !!state.myVote;
  return `<div class="card">
      <div class="row" style="justify-content:space-between">${roundLabel()}${timerHtml()}</div>
      <img class="picture" src="${state.image}" alt="Round picture" style="margin-top:10px;max-height:34vh" />
    </div>
    <div class="card">
      <h2>${state.spectating ? 'Players are voting...' : voted ? 'Vote locked in! (tap another to change)' : 'Vote for your favorite!'}</h2>
      <div class="choices${state.entries.length > 5 ? ' many' : ''}">${state.entries
        .map(
          (e) => `<button class="choice ${state.myVote === e.id ? 'picked' : ''} ${e.mine ? 'mine' : ''}" data-act="${state.spectating ? '' : 'vote'}" data-id="${esc(e.id)}" ${
            e.mine ? 'disabled' : ''
          }>${esc(e.text)}${e.mine ? '<small>Your caption</small>' : ''}</button>`
        )
        .join('')}</div>
    </div>
    ${
      state.spectating
        ? (() => {
            // Big screen: a one-line count leaves more room for the answers
            const voters = state.players.filter((p) => p.connected && !p.spectating);
            return `<div class="card"><h3>${voters.filter((p) => p.submitted).length} of ${voters.length} players have voted</h3>${leaderControls('End voting ⏭')}</div>`;
          })()
        : `<div class="card"><h3>Who's voted</h3>${playerList(true)}${leaderControls('End voting ⏭')}</div>`
    }`;
}

function resultsScreen() {
  const r = state.results;
  const top = r.entries.length ? r.entries[0].votes : 0;
  return `<div class="card">
      ${roundLabel()}
      <img class="picture" src="${state.image}" alt="Round picture" style="margin-top:10px;max-height:34vh" />
    </div>
    <div class="card stack">
      <h2>The votes are in!</h2>
      ${
        r.entries.length
          ? '<div class="resultsList' + (r.entries.length > 5 ? ' many' : '') + '">' + r.entries
              .map(
                (e, i) => `<div class="result ${e.votes && e.votes === top ? 'top' : ''}" style="animation-delay:${i * 0.15}s">
            <div><div class="txt">${esc(e.text)}</div>
              <div class="who">— ${esc(e.author)}</div></div>
            <div class="v">${e.votes} vote${e.votes === 1 ? '' : 's'}${e.points ? `<small>+${e.points}</small>` : ''}</div>
          </div>`
              )
              .join('') + '</div>'
          : '<p class="muted">Nobody submitted a caption this round!</p>'
      }
      ${leaderControls('Show leaderboard ⏭')}
    </div>`;
}

function leaderboardList() {
  return `<ol class="lb">${state.leaderboard
    .map(
      (p, i) => `<li class="${i === 0 && p.score > 0 ? 'first' : ''}" style="animation-delay:${i * 0.1}s"><span class="rank">#${i + 1}</span><span class="name">${esc(
        p.name
      )}${p.id === state.you ? ' <span class="badge you">YOU</span>' : ''}</span><span class="pts">${p.score}</span></li>`
    )
    .join('')}</ol>`;
}

function leaderboardScreen() {
  return `<div class="card">
      <div class="row" style="justify-content:space-between"><h2>Leaderboard</h2>${timerHtml()}</div>
      <p class="muted">After round ${state.round + 1} of ${state.totalRounds}. Next round starting soon...</p>
      ${leaderboardList()}
      ${leaderControls('Start next round ⏭')}
    </div>`;
}

function gameoverScreen() {
  const lb = state.leaderboard;
  const best = lb.length ? lb[0].score : 0;
  const winners = lb.filter((p) => p.score === best).map((p) => p.name);
  return `<div class="card center">
      <h3>Game over</h3>
      <div class="winner">🏆 ${esc(winners.join(' & '))} ${winners.length > 1 ? 'tie' : 'wins'}!</div>
    </div>
    <div class="card"><h2>Final scores</h2>${leaderboardList()}
      ${state.isLeader ? '<div class="leaderBar"><button data-act="playAgain">Back to lobby (new pictures)</button></div>' : '<p class="muted">The leader can start a new game.</p>'}
    </div>`;
}

// ---------- Render ----------
// ---------- Background music (plays on the leader's screen only) ----------
const MUSIC_URL = 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Vibing%20Over%20Venus.mp3';
const music = new Audio(MUSIC_URL);
music.loop = true;
music.preload = 'none';
let musicOn = localStorage.getItem('mw_music') !== 'off';
function updateMusic() {
  const shouldPlay = !!(state && state.isLeader && musicOn);
  // Turn it down while captions are in the spotlight
  music.volume = state && state.phase === 'showcase' ? 0.18 : 0.35;
  if (shouldPlay && music.paused) music.play().catch(() => {}); // browsers wait for a tap before playing
  else if (!shouldPlay && !music.paused) music.pause();
}
document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-act="music"]');
  if (btn) {
    musicOn = !musicOn;
    localStorage.setItem('mw_music', musicOn ? 'on' : 'off');
    btn.textContent = musicOn ? '🎵 Music on' : '🔇 Music off';
    render();
  }
  updateMusic();
});

// Shrink the right-hand column's text until every answer fits on the host screen
function fitSide() {
  const side =
    document.querySelector('body.split .side') ||
    document.querySelector('body.fit[data-phase="leaderboard"] main, body.fit[data-phase="gameover"] main');
  if (!side) return;
  let fs = 1;
  side.style.setProperty('--fs', fs);
  while (side.scrollHeight > side.clientHeight + 1 && fs > 0.45) {
    fs -= 0.05;
    side.style.setProperty('--fs', fs);
  }
}
window.addEventListener('resize', fitSide);
if (document.fonts) document.fonts.ready.then(fitSide);

let lastShowKey = null;
function render() {
  updateMusic();
  // Don't restart the caption spotlight animation when something unrelated updates
  const showKey = state && state.phase === 'showcase' ? `${state.round}:${state.showIndex}` : null;
  if (showKey && showKey === lastShowKey) return;
  lastShowKey = showKey;
  // Preserve focus/caret in text inputs across re-renders
  const active = document.activeElement;
  const focusId = active && active.id;
  const sel = active && 'selectionStart' in active ? [active.selectionStart, active.selectionEnd] : null;

  // A hosting leader's screen becomes the big shared display (TV / laptop)
  document.body.classList.toggle('display', !!(state && state.spectating));
  if (!state) {
    $room.innerHTML = '';
    $app.innerHTML = homeScreen();
  } else {
    $room.innerHTML = `${
      state.isLeader ? `<button class="small musicBtn" data-act="music">${musicOn ? '🎵 Music on' : '🔇 Music off'}</button>` : ''
    }Code <b>${esc(state.code)}</b> · ${esc(me() ? me().name : '')}`;
    const screens = {
      lobby: lobbyScreen,
      caption: captionScreen,
      showcase: showcaseScreen,
      voting: votingScreen,
      results: resultsScreen,
      leaderboard: leaderboardScreen,
      gameover: gameoverScreen,
    };
    const newPhase = document.body.dataset.phase !== state.phase;
    $app.innerHTML = screens[state.phase]();
    document.body.dataset.phase = state.phase;
    // Big-screen host display: fit everything in one window
    const display = !!state.spectating;
    const split = display && ['caption', 'voting', 'results'].includes(state.phase);
    document.body.classList.toggle('fit', display && state.phase !== 'lobby');
    document.body.classList.toggle('split', split);
    if (split) {
      // Picture card on the left; gather the rest into one right-hand column
      const side = document.createElement('div');
      side.className = 'side';
      [...$app.children].slice(1).forEach((el) => side.appendChild(el));
      $app.appendChild(side);
    }
    fitSide();
    if (newPhase) window.scrollTo(0, 0); // start each new screen at the top
  }

  if (focusId) {
    const el = document.getElementById(focusId);
    if (el) {
      el.focus();
      if (sel && el.setSelectionRange) try { el.setSelectionRange(sel[0], sel[1]); } catch (_) {}
    }
  }
  const timerEl = document.getElementById('timer');
  if (timerEl) {
    const s = secondsLeft();
    timerEl.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }
}

// ---------- Input ----------
$app.addEventListener('input', (e) => {
  if (e.target.id === 'caption') draft = e.target.value;
});

$app.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  if (e.target.id === 'caption') submitCaption();
  if (e.target.id === 'code' || e.target.id === 'name') join(e.target.id === 'name' && !document.getElementById('code').value ? 'create' : 'join');
});

$app.addEventListener('change', (e) => {
  if (e.target.id === 'timeLimit') socket.emit('setTimeLimit', Number(e.target.value));
  if (e.target.id === 'handoff' && e.target.value) {
    const p = state.players.find((x) => x.id === e.target.value);
    if (confirm(`Make ${p ? p.name : 'them'} the leader?`)) socket.emit('transferLeader', e.target.value);
    else e.target.value = '';
  }
});

$app.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  const id = btn.dataset.id;
  switch (act) {
    case 'create': return join('create');
    case 'join': return join('join');
    case 'pick': return pickFiles();
    case 'rmImg': return socket.emit('removeImage', id);
    case 'mode': return socket.emit('setPictureMode', id);
    case 'leaderPlays': return socket.emit('setLeaderPlays', id === 'yes');
    case 'start': return socket.emit('start');
    case 'makeLeader': return socket.emit('transferLeader', id);
    case 'submitCaption': return submitCaption();
    case 'vote': return socket.emit('vote', id);
    case 'advance': return socket.emit('advance');
    case 'playAgain': return socket.emit('playAgain');
  }
});

function join(kind) {
  const name = document.getElementById('name').value.trim();
  const code = document.getElementById('code').value.trim().toUpperCase();
  if (!name) return toast('Enter your name first.');
  localStorage.setItem('mw_name', name);
  if (kind === 'create') socket.emit('create', { name, playerId });
  else {
    if (!code) return toast('Enter the game code.');
    socket.emit('join', { code, name, playerId });
  }
}

function submitCaption() {
  const el = document.getElementById('caption');
  const text = (el ? el.value : draft).trim();
  if (!text) return toast('Finish the sentence: "Me when..."');
  socket.emit('caption', text);
  if (el) el.blur();
}

// Shrink pictures in the browser before upload so rounds load fast for everyone
function resizeImage(file, maxSide = 1280) {
  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale);
      c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      toast(`Couldn't read ${file.name}`);
      resolve(null);
    };
    img.src = url;
  });
}

// The file picker lives outside the re-rendered page, so a lobby update while
// the phone's photo picker is open can't throw away the chosen picture.
const $files = document.getElementById('files');
function pickFiles() {
  $files.multiple = !(state && state.pictureMode === 'everyone');
  $files.value = '';
  $files.click();
}
$files.addEventListener('change', () => {
  const files = [...$files.files];
  $files.value = '';
  uploadFiles(files);
});

// Wait until we're connected AND the server has put us back in the game
// (phones often drop the connection while the photo picker is open).
function waitUntilJoined(maxMs = 20000) {
  return new Promise((resolve) => {
    const start = Date.now();
    const check = () => {
      if (socket.connected && joinedSid === socket.id) return resolve(true);
      if (Date.now() - start > maxMs) return resolve(false);
      setTimeout(check, 200);
    };
    check();
  });
}

async function sendPicture(dataUrl) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    if (!(await waitUntilJoined())) continue;
    try {
      const res = await socket.timeout(30000).emitWithAck('addImages', [dataUrl]);
      if (res && res.ok) return true;
      if (res && res.error) {
        toast(res.error);
        return false;
      }
    } catch (_) {
      // no reply in time: try again
    }
    await new Promise((r) => setTimeout(r, 800));
  }
  toast("Couldn't upload that picture. Check your connection and try again.");
  return false;
}

async function uploadFiles(fileList) {
  // Some phones report an empty type for photos, so only skip files that are clearly not images
  let files = [...fileList].filter((f) => !f.type || f.type.startsWith('image/'));
  if (!files.length) return;
  if (state && state.pictureMode === 'everyone') files = files.slice(0, 1); // one picture each
  uploading = true;
  render();
  let done = 0;
  for (const f of files) {
    const d = await resizeImage(f);
    if (d && (await sendPicture(d))) done++;
  }
  uploading = false;
  render();
  if (files.length > 1 && done < files.length) toast(`Uploaded ${done} of ${files.length} pictures.`);
}

render();
