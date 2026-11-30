/**
 * Scribble-like server (Express + Socket.IO) - optimized version
 *
 * Main changes vs. v1:
 *  1. Tick-based batching: strokes + chat are queued per room and flushed
 *     every FLUSH_MS as ONE emit (far fewer packets / syscalls / JSON encodes).
 *  2. Debounced roomState broadcasts (join storms / guess bursts collapse into one).
 *  3. WebSocket-only transport, compression off, payload size cap.
 *  4. Stroke history is bounded and cleared each round (was an unbounded memory leak).
 *  5. Drawer-only strokes, per-socket rate limiting, input validation.
 *  6. Bug fixes: correct guess no longer leaked via chat, CORS trailing slash,
 *     duplicate round timers, drawer leaving mid-round, 60s/120s mismatch.
 */

const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const cors = require("cors");
const { nanoid } = require("nanoid");
require("dotenv").config();

// ---------- config ----------
const PORT = process.env.PORT || 4000;
// Origins never have a trailing slash -> the old value could never match.
const CLIENT_ORIGIN = (process.env.CLIENT_ORIGIN || "https://play-area-lxpq.vercel.app").replace(/\/+$/, "");
const FLUSH_MS = Number(process.env.FLUSH_MS ?? 25);       // batching window (set 0 to ~disable for A/B tests)
const STATE_DEBOUNCE_MS = 50;                                // coalesce roomState broadcasts
const ROUND_MS = 120 * 1000;
const NEXT_ROUND_DELAY_MS = 3500;
const MAX_STORED_STROKES = 20000;                            // per round, protects memory
const MAX_POINTS_PER_STROKE = 200;
const MAX_TEXT_LEN = 200;

const app = express();
app.use(cors({ origin: CLIENT_ORIGIN }));
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: [CLIENT_ORIGIN], methods: ["GET", "POST"] },
  transports: ["websocket"],      // skip HTTP long-polling handshake + upgrade
  perMessageDeflate: false,       // tiny messages: compression costs more CPU than it saves
  maxHttpBufferSize: 1e5,         // 100 KB, reject oversized payloads
  pingInterval: 25000,
  pingTimeout: 20000
});

const WORDS = [
  "apple", "bicycle", "computer", "guitar", "pizza", "mountain", "elephant",
  "rainbow", "airplane", "castle", "camera", "garden", "chocolate", "piano"
];

/**
 * rooms[roomId] = {
 *   id, players[], creatorId, drawerIndex, round{...}, strokes[],
 *   outbox{strokes[], chats[]}, flushTimer, stateTimer, nextTimer
 * }
 */
const rooms = Object.create(null);

// ---------- helpers ----------
const currentDrawer = (room) => room.players[room.drawerIndex] || null;

// Simple fixed-window rate limiter stored on the socket.
function allow(socket, key, max, perMs) {
  const now = Date.now();
  const buckets = (socket.data.buckets ??= {});
  const w = (buckets[key] ??= { start: now, count: 0 });
  if (now - w.start > perMs) {
    w.start = now;
    w.count = 0;
  }
  return ++w.count <= max;
}

const cleanText = (t) => String(t ?? "").slice(0, MAX_TEXT_LEN);

function publicState(room) {
  const drawer = currentDrawer(room);
  return {
    id: room.id,
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      score: p.score,
      hasGuessed: p.hasGuessed,
      isDrawer: drawer?.id === p.id
    })),
    round: {
      active: room.round.active,
      startedAt: room.round.startedAt,
      duration: room.round.duration,
      drawerId: drawer?.id || null,
      wordLength: room.round.active ? room.round.word.length : null,
      revealedWord: room.round.active ? null : room.round.word
    }
  };
}

// Immediate broadcast (round transitions - clients need this right now).
function broadcastRoomStateNow(room) {
  if (rooms[room.id] !== room) return;
  io.to(room.id).emit("roomState", publicState(room));
}

// Debounced broadcast (joins / leaves / guesses): many calls -> one emit.
function scheduleRoomState(room) {
  if (room.stateTimer) return;
  room.stateTimer = setTimeout(() => {
    room.stateTimer = null;
    broadcastRoomStateNow(room);
  }, STATE_DEBOUNCE_MS);
}

// ---------- batched outbox ----------
function queueEmit(room, kind, item) {
  room.outbox[kind].push(item);
  if (!room.flushTimer) {
    room.flushTimer = setTimeout(() => flushOutbox(room), FLUSH_MS);
  }
}

function flushOutbox(room) {
  room.flushTimer = null;
  if (rooms[room.id] !== room) return;

  const { strokes, chats } = room.outbox;

  if (strokes.length) {
    room.outbox.strokes = [];
    const drawer = currentDrawer(room);
    const target = io.to(room.id);
    // drawer already has these strokes locally
    (drawer ? target.except(drawer.socketId) : target).emit("strokes", strokes);
  }

  if (chats.length) {
    room.outbox.chats = [];
    io.to(room.id).emit("chatMessages", chats);
  }
}

function destroyRoom(room) {
  clearTimeout(room.round.timer);
  clearTimeout(room.flushTimer);
  clearTimeout(room.stateTimer);
  clearTimeout(room.nextTimer);
  delete rooms[room.id];
}

// ---------- game logic ----------
function startRound(room) {
  if (rooms[room.id] !== room || room.round.active) return; // guards duplicate timers
  clearTimeout(room.nextTimer);
  room.nextTimer = null;

  if (room.players.length < 2) {
    io.to(room.id).emit("toast", { type: "error", text: "Need at least 2 players to start a round." });
    return;
  }

  room.players.forEach((p) => (p.hasGuessed = false));

  // fresh canvas each round (also keeps stroke history bounded)
  room.strokes = [];
  room.outbox.strokes = [];
  io.to(room.id).emit("clearCanvas");

  const word = WORDS[Math.floor(Math.random() * WORDS.length)];
  room.round.word = word;
  room.round.active = true;
  room.round.startedAt = Date.now();
  room.round.duration = ROUND_MS;

  const drawer = currentDrawer(room);
  io.to(drawer.socketId).emit("wordForDrawer", { word });
  io.to(room.id).emit("roundStarted", {
    drawerId: drawer.id,
    duration: room.round.duration,
    wordLength: word.length
  });
  broadcastRoomStateNow(room);

  clearTimeout(room.round.timer);
  room.round.timer = setTimeout(() => endRound(room, null), room.round.duration);
}

function computePoints(room, remainingMs) {
  const pointsForGuesser = 100 + Math.round((remainingMs / room.round.duration) * 600);
  return { pointsForGuesser, pointsForDrawer: Math.round(pointsForGuesser / 2) };
}

function endRound(room, endedByPlayerId) {
  if (rooms[room.id] !== room || !room.round.active) return;
  room.round.active = false;
  clearTimeout(room.round.timer);
  room.round.timer = null;

  io.to(room.id).emit("roundEnded", { word: room.round.word, endedBy: endedByPlayerId || null });

  room.drawerIndex = (room.drawerIndex + 1) % room.players.length;
  broadcastRoomStateNow(room);

  clearTimeout(room.nextTimer);
  room.nextTimer = setTimeout(() => {
    room.nextTimer = null;
    startRound(room);
  }, NEXT_ROUND_DELAY_MS);
}

// Shared by leaveRoom + disconnect (was duplicated before, and drawer-leave was unhandled)
function removePlayer(socket, verb) {
  const { roomId, playerId } = socket.data;
  const room = rooms[roomId];
  if (!room) return false;

  const idx = room.players.findIndex((p) => p.id === playerId);
  if (idx === -1) return false;

  const [left] = room.players.splice(idx, 1);
  socket.leave(roomId);
  socket.data.roomId = null;
  socket.data.playerId = null;

  io.to(roomId).emit("toast", { type: "info", text: `${left.name} ${verb}.` });

  if (room.players.length === 0) {
    destroyRoom(room);
    return true;
  }

  const wasDrawer = idx === room.drawerIndex;
  if (idx < room.drawerIndex) room.drawerIndex--;
  room.drawerIndex %= room.players.length;

  if (room.round.active && (wasDrawer || room.players.length < 2)) {
    // endRound() advances drawerIndex; step back so the next player isn't skipped
    if (wasDrawer) room.drawerIndex = (room.drawerIndex - 1 + room.players.length) % room.players.length;
    endRound(room, null);
  } else {
    scheduleRoomState(room);
  }
  return true;
}

// ---------- sockets ----------
io.on("connection", (socket) => {
  socket.on("createRoom", ({ name } = {}, cb) => {
    const roomId = nanoid(6).toUpperCase();
    const playerId = nanoid(8);
    const playerName = cleanText(name) || "Host";

    const room = {
      id: roomId,
      players: [{ id: playerId, name: playerName, socketId: socket.id, score: 0, hasGuessed: false }],
      creatorId: playerId,
      drawerIndex: 0,
      round: { active: false, word: null, startedAt: null, duration: ROUND_MS, timer: null },
      strokes: [],
      outbox: { strokes: [], chats: [] },
      flushTimer: null,
      stateTimer: null,
      nextTimer: null
    };
    rooms[roomId] = room;

    socket.join(roomId);
    socket.data = { playerId, roomId, name: playerName, buckets: {} };

    cb && cb({ ok: true, roomId, playerId });
    broadcastRoomStateNow(room);
  });

  socket.on("joinRoom", ({ roomId, name } = {}, cb) => {
    const room = rooms[roomId];
    if (!room) return cb && cb({ ok: false, error: "Room not found" });

    const playerId = nanoid(8);
    const playerName = cleanText(name) || "Player";
    room.players.push({ id: playerId, name: playerName, socketId: socket.id, score: 0, hasGuessed: false });

    socket.join(roomId);
    socket.data = { playerId, roomId, name: playerName, buckets: {} };

    cb && cb({ ok: true, roomId, playerId });
    io.to(roomId).emit("toast", { type: "info", text: `${playerName} joined the room.` });
    scheduleRoomState(room); // 100 joins in a burst -> a handful of broadcasts, not 100
  });

  socket.on("leaveRoom", (_, cb) => {
    const ok = removePlayer(socket, "left");
    cb && cb({ ok });
  });

  socket.on("startRound", (_, cb) => {
    const room = rooms[socket.data.roomId];
    if (!room || socket.data.playerId !== room.creatorId) return cb && cb({ ok: false });
    startRound(room);
    cb && cb({ ok: true });
  });

  // strokes: { color, size, points:[{x,y}], isEnd } - only the drawer may draw
  socket.on("stroke", (stroke) => {
    const room = rooms[socket.data.roomId];
    if (!room || !room.round.active) return;
    if (currentDrawer(room)?.id !== socket.data.playerId) return;
    if (!stroke || (stroke.points && stroke.points.length > MAX_POINTS_PER_STROKE)) return;

    if (room.strokes.length < MAX_STORED_STROKES) room.strokes.push(stroke);
    queueEmit(room, "strokes", stroke);
  });

  // clients may also send an array of strokes (client-side batching)
  socket.on("strokes", (batch) => {
    if (!Array.isArray(batch) || batch.length > 100) return;
    const room = rooms[socket.data.roomId];
    if (!room || !room.round.active) return;
    if (currentDrawer(room)?.id !== socket.data.playerId) return;

    for (const stroke of batch) {
      if (!stroke || (stroke.points && stroke.points.length > MAX_POINTS_PER_STROKE)) continue;
      if (room.strokes.length < MAX_STORED_STROKES) room.strokes.push(stroke);
      queueEmit(room, "strokes", stroke);
    }
  });

  socket.on("requestStrokes", (_, cb) => {
    const room = rooms[socket.data.roomId];
    if (!room) return cb && cb({ ok: false });
    cb && cb({ ok: true, strokes: room.strokes });
  });

  socket.on("chatMessage", ({ text } = {}) => {
    const room = rooms[socket.data.roomId];
    if (!room || !allow(socket, "chat", 5, 1000)) return;
    const clean = cleanText(text);
    if (!clean) return;
    queueEmit(room, "chats", { id: nanoid(10), from: socket.data.name || "Anon", text: clean, ts: Date.now() });
  });

  socket.on("guess", ({ text } = {}, cb) => {
    const room = rooms[socket.data.roomId];
    if (!room) return cb && cb({ ok: false });
    if (!room.round.active) return cb && cb({ ok: false, error: "No active round" });
    if (!allow(socket, "guess", 5, 1000)) return cb && cb({ ok: false, error: "Slow down" });

    const player = room.players.find((p) => p.id === socket.data.playerId);
    if (!player) return cb && cb({ ok: false });

    const drawer = currentDrawer(room);
    if (drawer.id === player.id) return cb && cb({ ok: false, error: "Drawer cannot guess" });
    if (player.hasGuessed) return cb && cb({ ok: false, error: "Already guessed correctly" });

    const guess = cleanText(text).trim().toLowerCase();
    if (!guess) return cb && cb({ ok: true, correct: false });

    if (guess !== room.round.word.toLowerCase()) {
      // wrong guesses show up as chat (batched)
      queueEmit(room, "chats", { id: nanoid(10), from: player.name, text: guess, ts: Date.now() });
      return cb && cb({ ok: true, correct: false });
    }

    // Correct: DO NOT echo the guess to chat (v1 leaked the answer to everyone).
    const remaining = Math.max(0, room.round.startedAt + room.round.duration - Date.now());
    const { pointsForGuesser, pointsForDrawer } = computePoints(room, remaining);

    player.score += pointsForGuesser;
    drawer.score += pointsForDrawer;
    player.hasGuessed = true;

    io.to(room.id).emit("correctGuess", {
      playerId: player.id,
      name: player.name,
      pointsForGuesser,
      pointsForDrawer
    });

    if (room.players.every((p) => p.id === drawer.id || p.hasGuessed)) {
      endRound(room, player.id);
    } else {
      scheduleRoomState(room);
    }
    cb && cb({ ok: true, correct: true });
  });

  socket.on("disconnect", () => removePlayer(socket, "disconnected"));
});

app.get("/", (req, res) => res.send({ ok: true, message: "Scribble server running" }));

// lightweight metrics endpoint - handy for before/after numbers on a resume
app.get("/metrics", (req, res) => {
  const mem = process.memoryUsage();
  res.send({
    rooms: Object.keys(rooms).length,
    sockets: io.engine.clientsCount,
    rssMB: +(mem.rss / 1048576).toFixed(1),
    heapUsedMB: +(mem.heapUsed / 1048576).toFixed(1),
    flushMs: FLUSH_MS
  });
});

server.listen(PORT, () => console.log("Server listening on", PORT, "| client origin:", CLIENT_ORIGIN, "| FLUSH_MS:", FLUSH_MS));