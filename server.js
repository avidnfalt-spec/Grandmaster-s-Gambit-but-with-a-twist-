const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const bcrypt = require("bcryptjs");
const fs = require("fs");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const USERS_FILE = path.join(__dirname, "users.json");
let users = {};
if (fs.existsSync(USERS_FILE)) {
  try {
    users = JSON.parse(fs.readFileSync(USERS_FILE, "utf8"));
  } catch (err) {
    users = {};
  }
}

function saveUsers() {
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
}

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "Grandmasters-Gambit-but-with-a-twist.html"));
});

app.post("/api/register", async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password || String(username).trim().length < 3 || String(password).length < 4) {
    return res.status(400).json({ error: "Username (min 3 chars) and password (min 4 chars) required." });
  }
  const cleanName = String(username).trim();
  const key = cleanName.toLowerCase();
  if (users[key]) {
    return res.status(400).json({ error: "Username already taken." });
  }
  const hash = await bcrypt.hash(String(password), 10);
  users[key] = { username: cleanName, passwordHash: hash, xp: 0, history: [] };
  saveUsers();
  res.json({ success: true, user: { username: cleanName, xp: 0, history: [] } });
});

app.post("/api/login", async (req, res) => {
  const { username, password } = req.body || {};
  const key = String(username || "").trim().toLowerCase();
  const user = users[key];
  if (!user || !(await bcrypt.compare(String(password || ""), user.passwordHash))) {
    return res.status(401).json({ error: "Invalid username or password." });
  }
  res.json({
    success: true,
    user: { username: user.username, xp: user.xp || 0, history: user.history || [] }
  });
});

app.post("/api/save-stats", (req, res) => {
  const { username, xp, history } = req.body || {};
  const key = String(username || "").trim().toLowerCase();
  if (users[key]) {
    if (typeof xp === "number") users[key].xp = xp;
    if (Array.isArray(history)) users[key].history = history;
    saveUsers();
  }
  res.json({ success: true });
});

const rooms = {};

function sanitizeRoomCode(code) {
  const cleaned = String(code || "GLOBAL")
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, "")
    .slice(0, 12);
  return cleaned || "GLOBAL";
}

io.on("connection", (socket) => {
  socket.on("joinRoom", ({ roomCode, username, preferredSide } = {}) => {
    const code = sanitizeRoomCode(roomCode);
    const prevCode = socket.data.roomCode;

    if (prevCode && rooms[prevCode]) {
      socket.leave(prevCode);
      rooms[prevCode].players = rooms[prevCode].players.filter((p) => p.id !== socket.id);
      io.to(prevCode).emit("roomUpdate", { players: rooms[prevCode].players });
    }

    socket.join(code);
    socket.data.roomCode = code;
    socket.data.username = String(username || "Guest").trim() || "Guest";

    if (!rooms[code]) {
      rooms[code] = {
        players: [],
        board: null,
        capturedPieces: [],
        turn: "w",
        rotation: 0,
        mirrored: false
      };
    }

    const room = rooms[code];
    room.players = room.players.filter((p) => p.id !== socket.id);

    let side = "spectator";
    const takenSides = room.players.map((p) => p.side);
    if (room.players.length < 2) {
      if ((preferredSide === "w" || preferredSide === "b") && !takenSides.includes(preferredSide)) {
        side = preferredSide;
      } else {
        side = !takenSides.includes("w") ? "w" : "b";
      }
      room.players.push({
        id: socket.id,
        username: socket.data.username,
        side,
        isOwner: socket.data.username === "Avid_NF"
      });
    }

    socket.emit("joined", {
      roomCode: code,
      side,
      board: room.board,
      capturedPieces: room.capturedPieces,
      turn: room.turn,
      rotation: room.rotation,
      mirrored: room.mirrored,
      players: room.players
    });

    io.to(code).emit("roomUpdate", { players: room.players });
    io.to(code).emit("chatMessage", {
      username: "SYSTEM",
      text: `${socket.data.username} joined room ${code} as ${side === "w" ? "White" : side === "b" ? "Black" : "Spectator"}.`,
      isOwner: false
    });
  });

  socket.on("move", ({ roomCode, board, turn, capturedPieces, move, san, fen } = {}) => {
    const code = sanitizeRoomCode(roomCode || socket.data.roomCode);
    if (rooms[code]) {
      if (board) rooms[code].board = board;
      if (turn) rooms[code].turn = turn;
      if (Array.isArray(capturedPieces)) rooms[code].capturedPieces = capturedPieces;
      if (fen) rooms[code].fen = fen;
    }
    socket.to(code).emit("opponentMove", { board, turn, capturedPieces, move, san, fen });
  });

  socket.on("twistRotate", ({ roomCode, rotation, by } = {}) => {
    const code = sanitizeRoomCode(roomCode || socket.data.roomCode);
    if (rooms[code]) rooms[code].rotation = rotation;
    io.to(code).emit("applyRotate", { rotation, by });
  });

  socket.on("twistMirror", ({ roomCode, mirrored, by } = {}) => {
    const code = sanitizeRoomCode(roomCode || socket.data.roomCode);
    if (rooms[code]) rooms[code].mirrored = mirrored;
    io.to(code).emit("applyMirror", { mirrored, by });
  });

  socket.on("twistSwitchColors", ({ roomCode, by } = {}) => {
    const code = sanitizeRoomCode(roomCode || socket.data.roomCode);
    const room = rooms[code];
    if (!room) return;
    room.players.forEach((p) => {
      p.side = p.side === "w" ? "b" : "w";
    });
    io.to(code).emit("applySwitchColors", { players: room.players, by });
  });

  socket.on("twistRevive", ({ roomCode, board, capturedPieces, fen, pieceName, by } = {}) => {
    const code = sanitizeRoomCode(roomCode || socket.data.roomCode);
    if (rooms[code]) {
      if (board) rooms[code].board = board;
      if (Array.isArray(capturedPieces)) rooms[code].capturedPieces = capturedPieces;
      if (fen) rooms[code].fen = fen;
    }
    io.to(code).emit("applyRevive", { board, capturedPieces, fen, pieceName, by });
  });

  socket.on("twistRickroll", ({ roomCode, by } = {}) => {
    const code = sanitizeRoomCode(roomCode || socket.data.roomCode);
    socket.to(code).emit("applyRickroll", { by });
  });

  socket.on("resetGame", ({ roomCode } = {}) => {
    const code = sanitizeRoomCode(roomCode || socket.data.roomCode);
    if (rooms[code]) {
      rooms[code].board = null;
      rooms[code].capturedPieces = [];
      rooms[code].fen = "start";
      rooms[code].turn = "w";
      rooms[code].rotation = 0;
      rooms[code].mirrored = false;
    }
    io.to(code).emit("gameReset");
  });

  socket.on("chat", ({ roomCode, username, text } = {}) => {
    const code = sanitizeRoomCode(roomCode || socket.data.roomCode);
    const cleanText = String(text || "").trim();
    if (!cleanText) return;
    const sender = String(username || socket.data.username || "Guest").trim() || "Guest";
    io.to(code).emit("chatMessage", {
      username: sender,
      text: cleanText,
      isOwner: sender === "Avid_NF"
    });
  });

  socket.on("disconnect", () => {
    const code = socket.data.roomCode;
    if (code && rooms[code]) {
      rooms[code].players = rooms[code].players.filter((p) => p.id !== socket.id);
      io.to(code).emit("roomUpdate", { players: rooms[code].players });
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Grandmaster's Gambit Server running on http://localhost:${PORT}`);
});
