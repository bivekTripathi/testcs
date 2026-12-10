'use strict';
/*
 * Christmas Quiz server: static files + authoritative WebSocket game engine.
 * The server owns the timer, answer validation, scoring and all game state.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('./ws-lite');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const ROOT = __dirname;
const INTRO_MS = 3000;
const MAX_PLAYERS = 100;
const ENDED_TTL = 2 * 60 * 60 * 1000;
const IDLE_TTL = 8 * 60 * 60 * 1000;

const AVATARS = ['🎅', '🤶', '🧝', '🦌', '⛄', '🎄', '🎁', '⭐', '🔔', '🍪', '🥛', '🧦', '🕯️', '❄️', '🐧', '🐻‍❄️', '🦊', '🐱', '🐶', '🦄', '🐼', '🐸', '🦉', '🐙'];
const TEAM_DEFS = [
  { name: 'Red Reindeer', color: '#e63946', icon: '🦌' },
  { name: 'Green Elves', color: '#2a9d5c', icon: '🧝' },
  { name: 'Blue Snowflakes', color: '#3a86ff', icon: '❄️' },
  { name: 'Golden Stars', color: '#f4a300', icon: '⭐' },
  { name: 'Purple Penguins', color: '#8e5bd9', icon: '🐧' },
  { name: 'Orange Gingerbreads', color: '#ef7d22', icon: '🍪' }
];
const MODES = ['classic', 'team', 'christmas', 'speed', 'elimination'];
const TYPES = ['mc', 'tf', 'image', 'guess', 'multi', 'fastest', 'poll', 'song', 'emoji', 'trivia'];
const MELODIES = ['jingle', 'silent', 'wish', 'deck', 'joy'];
const DIFF_MULT = { easy: 1, medium: 1.1, hard: 1.25 };

// ---------------------------------------------------------------- static files
const STATIC = {
  '/': 'index.html', '/index.html': 'index.html', '/host.html': 'host.html', '/player.html': 'player.html',
  '/style.css': 'style.css', '/script.js': 'script.js', '/quiz.js': 'quiz.js', '/leaderboard.js': 'leaderboard.js',
  '/host.js': 'host.js', '/player.js': 'player.js', '/questions.json': 'questions.json', '/favicon.svg': 'favicon.svg'
};
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml' };

function lanAddresses() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const i of ifs[name] || []) {
      if (i.family === 'IPv4' && !i.internal) out.push(i.address);
    }
  }
  return out;
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  let pathname;
  try { pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch (e) { return json(res, 400, { error: 'bad request' }); }
  if (pathname.startsWith('/api/')) {
    res.setHeader('Vary', 'Origin');
    if (req.headers.origin === 'https://viewpoint-conf.oceania.cshare.net') {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
    }
  }
  if (pathname === '/api/info') return json(res, 200, { port: PORT, addresses: lanAddresses(), games: games.size });
  const m = pathname.match(/^\/api\/game\/(\d{6})$/);
  if (m) {
    const g = games.get(m[1]);
    if (!g) return json(res, 200, { exists: false });
    return json(res, 200, {
      exists: true, ended: g.phase === 'ended', mode: g.settings.mode, phase: g.phase,
      lateJoin: g.settings.lateJoin, teams: g.settings.mode === 'team' ? teamList(g).map(t => ({ index: t.index, name: t.name, color: t.color, icon: t.icon, count: t.count })) : []
    });
  }
  const file = STATIC[pathname];
  if (!file) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
  fs.readFile(path.join(ROOT, file), (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

// ---------------------------------------------------------------- helpers
const games = new Map();
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const num = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? clamp(n, lo, hi) : d; };
const token = () => crypto.randomBytes(16).toString('hex');

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

function normalize(s) {
  const n = String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim();
  return n || String(s).trim().toLowerCase();
}

function lev(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return dp[a.length][b.length];
}

function textMatches(input, answers) {
  const n = normalize(input);
  return answers.some(a => {
    const t = normalize(a);
    return n === t || (t.length >= 5 && lev(n, t) <= 1);
  });
}

// ---------------------------------------------------------------- validation
function sanitizeQuestion(q, i) {
  const fail = msg => { throw new Error(`Question ${i + 1}: ${msg}`); };
  if (!q || typeof q !== 'object') fail('invalid question');
  const type = TYPES.includes(q.type) ? q.type : 'mc';
  const out = {
    type, text: str(q.text, 300), image: '', emoji: str(q.emoji, 60), options: [], correct: [], answers: [],
    time: Math.round(num(q.time, 5, 180, 20)), points: q.points === undefined || q.points === null || q.points === '' ? null : Math.round(num(q.points, 0, 10000, 1000)),
    difficulty: ['easy', 'medium', 'hard'].includes(q.difficulty) ? q.difficulty : 'easy',
    hint: str(q.hint, 200), explanation: str(q.explanation, 400), melody: MELODIES.includes(q.melody) ? q.melody : ''
  };
  if (!out.text) fail('question text is required');
  if (typeof q.image === 'string' && q.image) {
    if (!/^(data:image\/(png|jpe?g|gif|webp|svg\+xml)[;,]|https?:\/\/)/i.test(q.image)) fail('image must be an uploaded image or http(s) URL');
    if (q.image.length > 700000) fail('image too large (max ~500KB)');
    out.image = q.image;
  }
  const opts = Array.isArray(q.options) ? q.options.map(o => str(String(o == null ? '' : o), 100)).filter(Boolean).slice(0, 6) : [];
  const correct = Array.isArray(q.correct) ? [...new Set(q.correct.map(Number).filter(Number.isInteger))] : [];
  const answers = Array.isArray(q.answers) ? q.answers.map(a => str(String(a), 100)).filter(Boolean).slice(0, 20) : [];

  if (type === 'tf') {
    out.options = ['True', 'False'];
    if (!correct.length || ![0, 1].includes(correct[0])) fail('choose True or False as the correct answer');
    out.correct = [correct[0]];
  } else if (type === 'guess') {
    if (!answers.length) fail('add at least one accepted answer');
    out.answers = answers;
  } else if (type === 'poll') {
    if (opts.length < 2) fail('a poll needs at least 2 options');
    out.options = opts;
  } else if (type === 'multi') {
    if (opts.length < 2) fail('needs at least 2 options');
    out.options = opts;
    out.correct = correct.filter(c => c >= 0 && c < opts.length);
    if (!out.correct.length) fail('select at least one correct option');
  } else if (opts.length >= 2) {
    out.options = opts;
    const c = correct.find(x => x >= 0 && x < opts.length);
    if (c === undefined) fail('select the correct option');
    out.correct = [c];
  } else if (answers.length) {
    out.answers = answers;
  } else {
    fail('needs at least 2 options or an accepted answer');
  }
  out.format = type === 'poll' ? 'poll' : type === 'multi' ? 'multi' : out.options.length ? 'choice' : 'text';
  return out;
}

function sanitizeSettings(s) {
  s = s && typeof s === 'object' ? s : {};
  const sc = s.scoring && typeof s.scoring === 'object' ? s.scoring : {};
  return {
    mode: MODES.includes(s.mode) ? s.mode : 'classic',
    teamCount: Math.round(num(s.teamCount, 2, 6, 4)),
    shuffleQuestions: !!s.shuffleQuestions,
    shuffleAnswers: s.shuffleAnswers !== false,
    autoAdvance: Math.round(num(s.autoAdvance, 0, 30, 0)),
    timeOverride: Math.round(num(s.timeOverride, 0, 180, 0)),
    lateJoin: s.lateJoin !== false,
    scoring: {
      base: Math.round(num(sc.base, 0, 10000, 1000)),
      speedBonus: Math.round(num(sc.speedBonus, 0, 5000, 500)),
      streakEvery: Math.round(num(sc.streakEvery, 0, 20, 3)),
      streakBonus: Math.round(num(sc.streakBonus, 0, 5000, 200)),
      difficulty: !!sc.difficulty
    }
  };
}

// ---------------------------------------------------------------- game engine
function newPin() {
  for (let i = 0; i < 1000; i++) {
    const pin = String(crypto.randomInt(100000, 1000000));
    if (!games.has(pin)) return pin;
  }
  throw new Error('No free PIN');
}

function prepareQuestions(g) {
  const qs = g.sourceQuestions.map(q => JSON.parse(JSON.stringify(q)));
  if (g.settings.shuffleQuestions) shuffle(qs);
  for (const q of qs) {
    if (g.settings.mode === 'speed') q.time = Math.min(q.time, 10);
    if (g.settings.timeOverride) q.time = g.settings.timeOverride;
    if (g.settings.shuffleAnswers && q.options.length && q.type !== 'tf') {
      const idx = shuffle(q.options.map((_, i) => i));
      q.options = idx.map(i => q.options[i]);
      q.correct = q.correct.map(c => idx.indexOf(c));
    }
  }
  g.questions = qs;
}

function createGame(ws, msg) {
  const list = Array.isArray(msg.quiz && msg.quiz.questions) ? msg.quiz.questions : null;
  if (!list || !list.length) throw new Error('The quiz has no questions.');
  if (list.length > 200) throw new Error('Too many questions (max 200).');
  const g = {
    pin: newPin(), hostToken: token(), hostWs: null, title: str(msg.quiz.title, 80) || 'Quiz',
    sourceQuestions: list.map(sanitizeQuestion), settings: sanitizeSettings(msg.settings),
    players: new Map(), phase: 'lobby', qIndex: -1, questions: [], answers: new Map(), paused: false,
    remaining: 0, duration: 0, qEnd: 0, hintShown: false, reveal: null, finishAfter: false, timers: {}, autoAt: 0, introAt: 0,
    created: Date.now(), updated: Date.now(), dirty: false, liveDirty: false, flush: null
  };
  prepareQuestions(g);
  games.set(g.pin, g);
  bindHost(g, ws);
  return g;
}

function bindHost(g, ws) {
  if (g.hostWs && g.hostWs !== ws) { try { g.hostWs.close(4000, 'replaced'); } catch (e) { /* ignore */ } }
  g.hostWs = ws; ws.role = 'host'; ws.game = g;
}

function teamList(g) {
  const n = g.settings.teamCount;
  return TEAM_DEFS.slice(0, n).map((t, index) => {
    const members = [...g.players.values()].filter(p => p.team === index);
    const total = members.reduce((s, p) => s + p.score, 0);
    return { index, name: t.name, color: t.color, icon: t.icon, count: members.length, total, score: members.length ? Math.round(total / members.length) : 0 };
  });
}

function rankPlayers(g) {
  const elim = g.settings.mode === 'elimination';
  const list = [...g.players.values()].sort((a, b) => {
    if (elim && a.eliminated !== b.eliminated) return a.eliminated ? 1 : -1;
    if (elim && a.eliminated && b.eliminated && a.elimRound !== b.elimRound) return b.elimRound - a.elimRound;
    return b.score - a.score || a.joined - b.joined;
  });
  list.forEach((p, i) => { p.rank = i + 1; });
  return list;
}

function row(p) {
  return { id: p.id, name: p.name, avatar: p.avatar, team: p.team, score: p.score, rank: p.rank, prevRank: p.prevRank || p.rank, delta: p.lastPoints || 0, eliminated: p.eliminated, connected: p.connected, streak: p.streak };
}

function aliveCount(g) { return [...g.players.values()].filter(p => !p.eliminated).length; }

function timeLeft(g) {
  if (g.phase !== 'question') return 0;
  return g.paused ? g.remaining : Math.max(0, g.qEnd - Date.now());
}

function publicQuestion(g) {
  const q = g.questions[g.qIndex];
  if (!q) return null;
  return {
    index: g.qIndex, type: q.type, format: q.format, text: q.text, image: q.image, emoji: q.emoji, options: q.options,
    time: q.time, points: q.points === null ? g.settings.scoring.base : q.points, difficulty: q.difficulty,
    hint: g.hintShown ? q.hint : '', hasHint: !!q.hint, melody: q.melody
  };
}

function snapshot(g, p) {
  const isHost = !p;
  const ranked = rankPlayers(g);
  const rows = ranked.map(row);
  const s = {
    t: 'state', role: isHost ? 'host' : 'player', pin: g.pin, title: g.title, phase: g.phase, mode: g.settings.mode,
    festive: g.settings.mode === 'christmas', settings: g.settings, total: g.questions.length, qIndex: g.qIndex,
    paused: g.paused, playerCount: g.players.size, connectedCount: ranked.filter(x => x.connected).length,
    aliveCount: aliveCount(g), teams: g.settings.mode === 'team' ? teamList(g) : [], finishAfter: g.finishAfter,
    autoLeft: g.autoAt ? Math.max(0, g.autoAt - Date.now()) : 0, introLeft: g.phase === 'intro' ? Math.max(0, g.introAt - Date.now()) : 0
  };
  if (g.phase === 'intro' || g.phase === 'question' || g.phase === 'reveal') {
    s.question = publicQuestion(g);
    if (g.phase === 'intro') s.question = { index: g.qIndex, type: g.questions[g.qIndex].type, time: g.questions[g.qIndex].time };
  }
  if (g.phase === 'question') { s.timeLeft = timeLeft(g); s.duration = g.duration; }
  if (g.phase === 'reveal') s.reveal = g.reveal;
  if (isHost) {
    s.players = rows;
    s.answeredCount = g.answers.size;
    s.eligibleCount = [...g.players.values()].filter(x => !x.eliminated).length;
    s.counts = liveCounts(g);
    if (g.phase === 'ended') s.results = buildResults(g);
  } else {
    s.board = g.phase === 'ended' ? rows.slice(0, 10) : rows.slice(0, 5);
    s.players = g.phase === 'lobby' ? rows.map(r => ({ id: r.id, name: r.name, avatar: r.avatar, team: r.team })) : undefined;
    s.me = Object.assign(row(p), {
      answered: g.answers.has(p.id), last: p.last || null, answer: g.answers.has(p.id) ? g.answers.get(p.id).raw : null,
      teamInfo: p.team !== null && g.settings.mode === 'team' ? teamList(g)[p.team] : null
    });
  }
  return s;
}

function liveCounts(g) {
  const q = g.questions[g.qIndex];
  if (!q || !q.options.length) return [];
  const c = q.options.map(() => 0);
  for (const a of g.answers.values()) {
    if (Array.isArray(a.value)) a.value.forEach(i => { if (c[i] !== undefined) c[i]++; });
  }
  return c;
}

function send(ws, obj) {
  if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(obj)); } catch (e) { /* ignore */ } }
}

function broadcastNow(g) {
  g.dirty = false;
  if (g.flush) { clearTimeout(g.flush); g.flush = null; }
  g.updated = Date.now();
  send(g.hostWs, snapshot(g, null));
  for (const p of g.players.values()) send(p.ws, snapshot(g, p));
}

// Coalesces bursts (e.g. 50 players joining) into one broadcast.
function broadcast(g, immediate) {
  if (immediate) return broadcastNow(g);
  if (g.flush) return;
  g.flush = setTimeout(() => broadcastNow(g), 80);
}

function sendLive(g) {
  if (g.liveFlush) return;
  g.liveFlush = setTimeout(() => {
    g.liveFlush = null;
    send(g.hostWs, { t: 'live', answeredCount: g.answers.size, eligibleCount: [...g.players.values()].filter(x => !x.eliminated).length, counts: liveCounts(g), players: rankPlayers(g).map(row) });
  }, 100);
}

function clearTimers(g) {
  for (const k of Object.keys(g.timers)) { clearTimeout(g.timers[k]); delete g.timers[k]; }
  g.autoAt = 0;
}

function scheduleAuto(g, fn) {
  const secs = g.settings.autoAdvance;
  if (!secs) return;
  g.autoAt = Date.now() + secs * 1000;
  g.timers.auto = setTimeout(() => { g.autoAt = 0; if (!g.paused) fn(); }, secs * 1000);
}

function startIntro(g) {
  clearTimers(g);
  if (g.qIndex + 1 >= g.questions.length) return endGame(g);
  g.qIndex++;
  g.phase = 'intro';
  g.paused = false;
  g.answers = new Map();
  g.hintShown = false;
  g.reveal = null;
  g.firstCorrect = null;
  rankPlayers(g);
  for (const p of g.players.values()) { p.prevRank = p.rank; p.lastPoints = 0; p.last = null; }
  g.introAt = Date.now() + INTRO_MS;
  g.timers.intro = setTimeout(() => startQuestion(g), INTRO_MS);
  broadcast(g, true);
}

function scheduleQuestionTimers(g) {
  const q = g.questions[g.qIndex];
  g.timers.q = setTimeout(() => endQuestion(g), g.remaining + 20);
  if (q.hint && !g.hintShown) {
    const delay = Math.max(0, g.remaining - g.duration / 2);
    g.timers.hint = setTimeout(() => showHint(g), delay);
  }
}

function startQuestion(g) {
  clearTimers(g);
  const q = g.questions[g.qIndex];
  g.phase = 'question';
  g.duration = q.time * 1000;
  g.remaining = g.duration;
  g.qEnd = Date.now() + g.duration;
  g.paused = false;
  scheduleQuestionTimers(g);
  broadcast(g, true);
}

function showHint(g) {
  if (g.phase !== 'question' || g.hintShown || !g.questions[g.qIndex].hint) return;
  g.hintShown = true;
  broadcast(g, true);
}

function pauseGame(g) {
  if (g.phase !== 'question' || g.paused) return;
  g.remaining = Math.max(0, g.qEnd - Date.now());
  g.paused = true;
  clearTimeout(g.timers.q); clearTimeout(g.timers.hint);
  broadcast(g, true);
}

function resumeGame(g) {
  if (g.phase !== 'question' || !g.paused) return;
  g.paused = false;
  g.qEnd = Date.now() + g.remaining;
  scheduleQuestionTimers(g);
  broadcast(g, true);
}

function scoreAnswer(g, q, p, ms) {
  const sc = g.settings.scoring;
  const base = q.points === null ? sc.base : q.points;
  const frac = clamp(1 - ms / g.duration, 0, 1);
  const speedMax = g.settings.mode === 'speed' ? sc.speedBonus * 2 : sc.speedBonus;
  let pts = base + Math.round(speedMax * frac);
  if (sc.difficulty) pts = Math.round(pts * DIFF_MULT[q.difficulty]);
  p.streak++;
  let streakBonus = 0;
  if (sc.streakEvery > 0 && p.streak % sc.streakEvery === 0) streakBonus = sc.streakBonus;
  return { points: pts + streakBonus, streakBonus };
}

function handleAnswer(g, p, msg) {
  if (g.phase !== 'question' || g.paused) return send(p.ws, { t: 'error', code: 'closed', message: 'This question is not accepting answers.' });
  if (p.eliminated) return send(p.ws, { t: 'error', code: 'eliminated', message: 'You have been eliminated.' });
  if (g.answers.has(p.id)) return send(p.ws, { t: 'error', code: 'duplicate', message: 'You already answered.' });
  const now = Date.now();
  if (now > g.qEnd + 250) return send(p.ws, { t: 'error', code: 'late', message: 'Too late!' });
  const q = g.questions[g.qIndex];
  let value = null, raw = '', correct = null;
  const a = msg.answer;
  if (q.format === 'text') {
    raw = str(typeof a === 'string' ? a : '', 100);
    if (!raw) return send(p.ws, { t: 'error', code: 'invalid', message: 'Type an answer first.' });
    value = raw;
    correct = textMatches(raw, q.answers);
  } else {
    const arr = (q.format === 'multi' ? (Array.isArray(a) ? a : []) : [a]).map(Number);
    const set = [...new Set(arr)];
    if (!set.length || set.some(i => !Number.isInteger(i) || i < 0 || i >= q.options.length)) return send(p.ws, { t: 'error', code: 'invalid', message: 'Invalid answer.' });
    value = set.sort((x, y) => x - y);
    raw = value.map(i => q.options[i]).join(' + ');
    if (q.format !== 'poll') correct = value.length === q.correct.length && value.every(i => q.correct.includes(i));
  }
  if (q.type === 'fastest' && correct && g.firstCorrect) correct = false;
  const ms = clamp(g.duration - (g.paused ? g.remaining : Math.max(0, g.qEnd - now)), 0, g.duration);
  const rec = { value, raw, correct, ms, points: 0, streakBonus: 0 };
  if (correct) {
    const r = scoreAnswer(g, q, p, ms);
    rec.points = r.points; rec.streakBonus = r.streakBonus;
    p.score += r.points; p.lastPoints = r.points;
    if (q.type === 'fastest') g.firstCorrect = p.id;
  } else if (correct === false) {
    p.streak = 0;
  }
  g.answers.set(p.id, rec);
  p.last = { answered: true, correct, points: rec.points, streakBonus: rec.streakBonus, streak: p.streak };
  p.log[g.qIndex] = { answer: raw, correct, points: rec.points, ms };
  send(p.ws, { t: 'ack', correct, points: rec.points, streakBonus: rec.streakBonus, streak: p.streak, poll: q.format === 'poll' });
  sendLive(g);
  const pending = [...g.players.values()].filter(x => !x.eliminated && x.connected && !g.answers.has(x.id));
  if ((q.type === 'fastest' && correct) || pending.length === 0) {
    clearTimeout(g.timers.q);
    g.timers.q = setTimeout(() => endQuestion(g), 600);
  }
}

function endQuestion(g) {
  if (g.phase !== 'question') return;
  clearTimers(g);
  g.paused = false;
  const q = g.questions[g.qIndex];
  const isPoll = q.format === 'poll';
  const elimMode = g.settings.mode === 'elimination';
  const losers = [];
  for (const p of g.players.values()) {
    if (p.eliminated) continue;
    const rec = g.answers.get(p.id);
    if (!rec) {
      if (!isPoll) p.streak = 0;
      p.last = { answered: false, correct: isPoll ? null : false, points: 0, streak: p.streak };
      p.log[g.qIndex] = { answer: '', correct: isPoll ? null : false, points: 0, ms: null };
    }
    if (elimMode && !isPoll && !(rec && rec.correct)) losers.push(p);
  }
  let eliminatedNames = [];
  if (elimMode && losers.length) {
    if (losers.length < aliveCount(g)) {
      losers.forEach(p => { p.eliminated = true; p.elimRound = g.qIndex + 1; });
      eliminatedNames = losers.map(p => p.name);
    }
    if (aliveCount(g) <= 1 && g.players.size > 1) g.finishAfter = true;
  }
  let distribution = [], textAnswers = [];
  if (q.options.length) distribution = liveCounts(g);
  else {
    const freq = new Map();
    for (const a of g.answers.values()) freq.set(a.raw.toLowerCase(), (freq.get(a.raw.toLowerCase()) || 0) + 1);
    textAnswers = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([text, count]) => ({ text, count }));
  }
  g.reveal = {
    correct: q.correct, answers: q.answers, explanation: q.explanation, distribution, textAnswers,
    answered: g.answers.size, correctCount: [...g.answers.values()].filter(a => a.correct).length, eliminated: eliminatedNames,
    fastest: g.firstCorrect ? (g.players.get(g.firstCorrect) || {}).name || null : null
  };
  g.phase = 'reveal';
  broadcast(g, true);
  scheduleAuto(g, () => toLeaderboard(g));
}

function toLeaderboard(g) {
  if (g.phase !== 'reveal') return;
  clearTimers(g);
  g.phase = 'leaderboard';
  broadcast(g, true);
  scheduleAuto(g, () => nextFromLeaderboard(g));
}

function nextFromLeaderboard(g) {
  if (g.phase !== 'leaderboard') return;
  if (g.finishAfter || g.qIndex + 1 >= g.questions.length) return endGame(g);
  startIntro(g);
}

function endGame(g) {
  clearTimers(g);
  g.phase = 'ended';
  g.paused = false;
  g.endedAt = Date.now();
  rankPlayers(g);
  broadcast(g, true);
}

function buildResults(g) {
  const ranked = rankPlayers(g);
  return {
    title: g.title, pin: g.pin, mode: g.settings.mode, date: new Date(g.created).toISOString(),
    questions: g.questions.map(q => ({ text: q.text, type: q.type })),
    players: ranked.map(p => ({ rank: p.rank, name: p.name, team: p.team !== null && g.settings.mode === 'team' ? TEAM_DEFS[p.team].name : '', score: p.score, eliminated: p.eliminated, log: g.questions.map((_, i) => p.log[i] || null) })),
    teams: g.settings.mode === 'team' ? teamList(g).sort((a, b) => b.score - a.score) : []
  };
}

function restartGame(g) {
  clearTimers(g);
  prepareQuestions(g);
  g.phase = 'lobby'; g.qIndex = -1; g.answers = new Map(); g.reveal = null; g.paused = false; g.finishAfter = false; g.endedAt = null;
  for (const [id, p] of g.players) {
    if (!p.connected) { g.players.delete(id); continue; }
    Object.assign(p, { score: 0, streak: 0, eliminated: false, elimRound: 0, rank: 0, prevRank: 0, lastPoints: 0, last: null, log: [] });
  }
  broadcast(g, true);
}

function removePlayer(g, p, reason) {
  g.players.delete(p.id);
  if (p.ws) { send(p.ws, { t: 'kicked', reason }); p.ws.game = null; p.ws.player = null; }
  p.ws = null;
  broadcast(g);
  if (g.phase === 'question') sendLive(g);
}

// ---------------------------------------------------------------- message handlers
function joinPlayer(ws, msg) {
  const g = games.get(String(msg.pin || ''));
  if (!g) return send(ws, { t: 'error', code: 'nogame', message: 'Game not found. Check the PIN.' });
  if (g.phase === 'ended') return send(ws, { t: 'error', code: 'ended', message: 'This game has already ended.' });
  if (g.phase !== 'lobby' && !g.settings.lateJoin) return send(ws, { t: 'error', code: 'started', message: 'This game has already started.' });
  if (g.players.size >= MAX_PLAYERS) return send(ws, { t: 'error', code: 'full', message: 'This game is full.' });
  const name = str(msg.name, 20).replace(/\s+/g, ' ');
  if (name.length < 1) return send(ws, { t: 'error', code: 'name', message: 'Please enter a nickname.' });
  if ([...g.players.values()].some(p => p.name.toLowerCase() === name.toLowerCase())) return send(ws, { t: 'error', code: 'name', message: 'That nickname is taken.' });
  const avatar = AVATARS.includes(msg.avatar) ? msg.avatar : AVATARS[crypto.randomInt(AVATARS.length)];
  let team = null;
  if (g.settings.mode === 'team') {
    const teams = teamList(g);
    team = Number.isInteger(msg.team) && msg.team >= 0 && msg.team < teams.length ? msg.team : teams.sort((a, b) => a.count - b.count)[0].index;
  }
  const p = {
    id: token().slice(0, 8), token: token(), name, avatar, team, score: 0, streak: 0, eliminated: false, elimRound: 0, rank: 0, prevRank: 0,
    lastPoints: 0, last: null, log: [], connected: true, ws, joined: Date.now()
  };
  g.players.set(p.id, p);
  ws.role = 'player'; ws.game = g; ws.player = p;
  send(ws, { t: 'joined', token: p.token, pin: g.pin, id: p.id });
  broadcast(g, true);
}

function rejoinPlayer(ws, msg) {
  const g = games.get(String(msg.pin || ''));
  const p = g && [...g.players.values()].find(x => x.token === msg.token);
  if (!g || !p) return send(ws, { t: 'error', code: 'norejoin', message: 'Could not restore your session.' });
  if (p.ws && p.ws !== ws) { p.ws.player = null; p.ws.game = null; try { p.ws.close(4000, 'replaced'); } catch (e) { /* ignore */ } }
  p.ws = ws; p.connected = true; ws.role = 'player'; ws.game = g; ws.player = p;
  send(ws, { t: 'joined', token: p.token, pin: g.pin, id: p.id });
  broadcast(g, true);
}

function handleHost(g, msg) {
  switch (msg.t) {
    case 'host:start':
      if (g.phase === 'lobby') startIntro(g);
      break;
    case 'host:next':
      if (g.phase === 'lobby') startIntro(g);
      else if (g.phase === 'question') endQuestion(g);
      else if (g.phase === 'reveal') toLeaderboard(g);
      else if (g.phase === 'leaderboard') nextFromLeaderboard(g);
      break;
    case 'host:nextq':
      if (g.phase === 'question') endQuestion(g);
      if (g.phase === 'reveal' || g.phase === 'leaderboard') {
        clearTimers(g);
        if (g.finishAfter || g.qIndex + 1 >= g.questions.length) endGame(g); else startIntro(g);
      }
      break;
    case 'host:pause': pauseGame(g); break;
    case 'host:resume': resumeGame(g); break;
    case 'host:hint': showHint(g); break;
    case 'host:end': if (g.phase !== 'ended') endGame(g); break;
    case 'host:restart': restartGame(g); break;
    case 'host:settings':
      if (g.phase === 'lobby') {
        g.settings = sanitizeSettings(msg.settings);
        for (const p of g.players.values()) {
          p.team = g.settings.mode === 'team' ? (Number.isInteger(p.team) && p.team < g.settings.teamCount ? p.team : teamList(g).sort((a, b) => a.count - b.count)[0].index) : null;
        }
        prepareQuestions(g);
        broadcast(g, true);
      }
      break;
    case 'host:kick': {
      const p = g.players.get(String(msg.id));
      if (p) removePlayer(g, p, 'You were removed by the host.');
      break;
    }
    case 'host:close':
      games.delete(g.pin); clearTimers(g);
      for (const p of g.players.values()) send(p.ws, { t: 'kicked', reason: 'The host closed the game.' });
      break;
    default: break;
  }
}

function onMessage(ws, raw) {
  const now = Date.now();
  if (now - (ws.rateT || 0) > 1000) { ws.rateT = now; ws.rateN = 0; }
  if (++ws.rateN > 40) return;
  let msg;
  try { msg = JSON.parse(raw); } catch (e) { return; }
  if (!msg || typeof msg.t !== 'string') return;
  try {
    switch (msg.t) {
      case 'host:create': {
        const g = createGame(ws, msg);
        send(ws, { t: 'created', pin: g.pin, hostToken: g.hostToken });
        broadcast(g, true);
        return;
      }
      case 'host:resumeSession': {
        const g = games.get(String(msg.pin || ''));
        if (!g || g.hostToken !== msg.hostToken) return send(ws, { t: 'error', code: 'norejoin', message: 'Host session not found.' });
        bindHost(g, ws);
        send(ws, { t: 'created', pin: g.pin, hostToken: g.hostToken });
        broadcast(g, true);
        return;
      }
      case 'player:join': return joinPlayer(ws, msg);
      case 'player:rejoin': return rejoinPlayer(ws, msg);
      case 'player:answer':
        if (ws.player && ws.game) handleAnswer(ws.game, ws.player, msg);
        return;
      case 'player:team': {
        const p = ws.player, g = ws.game;
        if (p && g && g.phase === 'lobby' && g.settings.mode === 'team' && Number.isInteger(msg.team) && msg.team >= 0 && msg.team < g.settings.teamCount) {
          p.team = msg.team; broadcast(g);
        }
        return;
      }
      case 'ping': return send(ws, { t: 'pong' });
      default:
        if (msg.t.startsWith('host:') && ws.role === 'host' && ws.game && ws.game.hostWs === ws) handleHost(ws.game, msg);
    }
  } catch (e) {
    send(ws, { t: 'error', code: 'bad', message: e.message || 'Something went wrong.' });
  }
}

function onClose(ws) {
  const g = ws.game;
  if (!g) return;
  if (ws.role === 'host' && g.hostWs === ws) { g.hostWs = null; return; }
  const p = ws.player;
  if (p && p.ws === ws) {
    p.ws = null; p.connected = false;
    broadcast(g);
    if (g.phase === 'lobby') {
      setTimeout(() => { if (!p.connected && g.phase === 'lobby' && g.players.get(p.id) === p) { g.players.delete(p.id); broadcast(g); } }, 60000);
    }
    if (g.phase === 'question') {
      const pending = [...g.players.values()].filter(x => !x.eliminated && x.connected && !g.answers.has(x.id));
      if (!pending.length && g.answers.size) { clearTimeout(g.timers.q); g.timers.q = setTimeout(() => endQuestion(g), 600); }
    }
  }
}

// ---------------------------------------------------------------- websocket server
const wss = new WebSocketServer({ server, maxPayload: 30 * 1024 * 1024, perMessageDeflate: false });
wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', data => onMessage(ws, data.toString()));
  ws.on('close', () => onClose(ws));
  ws.on('error', () => { /* handled by close */ });
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (e) { /* ignore */ }
  }
  const now = Date.now();
  for (const [pin, g] of games) {
    if ((g.phase === 'ended' && now - g.endedAt > ENDED_TTL) || now - g.updated > IDLE_TTL) { clearTimers(g); games.delete(pin); }
  }
}, 20000);

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => {
    console.log('\n🎄 Christmas Quiz is running!\n');
    console.log(`   Host (this computer):  http://localhost:${PORT}/`);
    for (const a of lanAddresses()) console.log(`   Players (same Wi-Fi):  http://${a}:${PORT}/`);
    console.log('');
  });
}

module.exports = { server, sanitizeQuestion, textMatches };
