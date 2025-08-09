// server.js
const express = require('express');
const http = require('http');
const ws = require('ws');
const path = require('path');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const fs = require('fs');
const rateLimit = require('express-rate-limit');
const cookieParser = require('cookie-parser');
const db = require('./db');

const JWT_SECRET = process.env.JWT_SECRET || 'change_this_secret_in_prod';
const PORT = process.env.PORT || 3000;

const app = express();
const server = http.createServer(app);
const wss = new ws.Server({ server });

// storage for multer (uploads)
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir);
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const unique = Date.now() + '-' + Math.random().toString(36).slice(2,8);
    cb(null, unique + '-' + file.originalname.replace(/\s+/g,'_'));
  }
});
const upload = multer({ storage, limits: { fileSize: 20 * 1024 * 1024 } });

app.use(express.json());
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));

// basic rate limiting
app.use(rateLimit({ windowMs: 15*60*1000, max: 200 }));

// --- Helpers ---
function signToken(user) {
  return jwt.sign({ id: user.id, email: user.email }, JWT_SECRET, { expiresIn: '7d' });
}
function verifyToken(token) {
  try { return jwt.verify(token, JWT_SECRET); } catch (e) { return null; }
}
function authMiddleware(req, res, next) {
  const auth = req.headers.authorization || req.cookies.token;
  if (!auth) return res.status(401).json({ error: 'No token' });
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : auth;
  const payload = verifyToken(token);
  if (!payload) return res.status(401).json({ error: 'Invalid token' });
  // fetch user row
  const stmt = db.prepare('SELECT id, email, display_name FROM users WHERE id = ?');
  const user = stmt.get(payload.id);
  if (!user) return res.status(401).json({ error: 'No user' });
  req.user = user;
  next();
}

// --- Auth routes ---
app.post('/api/register', async (req, res) => {
  const { email, password, display_name } = req.body || {};
  if (!email || !password || password.length < 6) {
    return res.status(400).json({ error: 'Invalid email/password (min 6 chars)' });
  }
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) return res.status(400).json({ error: 'Email already registered' });
  const hash = await bcrypt.hash(password, 10);
  const info = db.prepare('INSERT INTO users (email, password_hash, display_name, created_at) VALUES (?,?,?,?)')
                 .run(email, hash, display_name || email.split('@')[0], Date.now());
  const user = { id: info.lastInsertRowid, email, display_name: display_name || email.split('@')[0] };
  const token = signToken(user);
  res.json({ user, token });
});

app.post('/api/login', async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'Missing' });
  const row = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!row) return res.status(400).json({ error: 'Invalid credentials' });
  const ok = await bcrypt.compare(password, row.password_hash);
  if (!ok) return res.status(400).json({ error: 'Invalid credentials' });
  const user = { id: row.id, email: row.email, display_name: row.display_name };
  const token = signToken(user);
  res.json({ user, token });
});

// --- User list (public-ish) ---
app.get('/api/users', authMiddleware, (req, res) => {
  const rows = db.prepare('SELECT id, email, display_name FROM users WHERE id != ?').all(req.user.id);
  res.json({ users: rows });
});

// --- Create chat (1:1 or group) ---
app.post('/api/chats', authMiddleware, (req, res) => {
  const { memberIds = [], title, is_group } = req.body || {};
  const created_at = Date.now();
  const info = db.prepare('INSERT INTO chats (title, is_group, created_at) VALUES (?,?,?)')
                 .run(title || null, is_group ? 1 : 0, created_at);
  const chatId = info.lastInsertRowid;
  // add creator plus members
  const insertMember = db.prepare('INSERT INTO chat_members (chat_id, user_id, joined_at) VALUES (?,?,?)');
  insertMember.run(chatId, req.user.id, created_at);
  (memberIds || []).forEach(id => {
    if (id === req.user.id) return;
    insertMember.run(chatId, id, created_at);
  });
  res.json({ chatId });
});

// --- List my chats ---
app.get('/api/my-chats', authMiddleware, (req, res) => {
  const rows = db.prepare(`
    SELECT c.id, c.title, c.is_group, c.created_at,
      (SELECT group_concat(u.display_name, ', ') FROM chat_members m JOIN users u ON u.id = m.user_id WHERE m.chat_id = c.id AND u.id != ? LIMIT 10) AS members
    FROM chats c
    JOIN chat_members cm ON cm.chat_id = c.id
    WHERE cm.user_id = ?
    ORDER BY c.created_at DESC
  `).all(req.user.id, req.user.id);
  res.json({ chats: rows });
});

// --- Get messages for chat ---
app.get('/api/chats/:chatId/messages', authMiddleware, (req, res) => {
  const chatId = Number(req.params.chatId);
  const msgs = db.prepare('SELECT m.*, u.display_name AS sender_name FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.chat_id = ? ORDER BY m.created_at ASC').all(chatId);
  res.json({ messages: msgs });
});

// --- Send a message via REST (WebSocket preferred) ---
app.post('/api/chats/:chatId/message', authMiddleware, (req, res) => {
  const chatId = Number(req.params.chatId);
  const text = (req.body.text || '').toString().slice(0, 4000);
  const created_at = Date.now();
  const info = db.prepare('INSERT INTO messages (chat_id, sender_id, text, created_at) VALUES (?,?,?,?)')
                 .run(chatId, req.user.id, text, created_at);
  const msg = db.prepare('SELECT m.*, u.display_name AS sender_name FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?').get(info.lastInsertRowid);

  // broadcast via WS to members (see later)
  broadcastToChat(chatId, { type: 'message', message: msg });

  res.json({ message: msg });
});

// --- file upload (attaching to a message) ---
app.post('/api/upload', authMiddleware, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file' });
  res.json({ url: '/uploads/' + path.basename(req.file.path), filename: req.file.originalname });
});

// serve uploads
app.use('/uploads', express.static(uploadDir));

// --- WebSocket realtime ---
// We'll maintain a map userId -> ws set
const userSockets = new Map(); // userId -> Set of ws

function addSocketForUser(userId, wsconn) {
  let s = userSockets.get(userId);
  if (!s) { s = new Set(); userSockets.set(userId, s); }
  s.add(wsconn);
}
function removeSocketForUser(userId, wsconn) {
  const s = userSockets.get(userId);
  if (!s) return;
  s.delete(wsconn);
  if (s.size === 0) userSockets.delete(userId);
}
function sendToUser(userId, payload) {
  const s = userSockets.get(userId);
  if (!s) return;
  const raw = JSON.stringify(payload);
  for (const c of s) {
    if (c.readyState === ws.OPEN) c.send(raw);
  }
}
function broadcastToChat(chatId, payload) {
  // find members
  const members = db.prepare('SELECT user_id FROM chat_members WHERE chat_id = ?').all(chatId);
  members.forEach(m => sendToUser(m.user_id, payload));
}

wss.on('connection', (socket, req) => {
  // perform simple auth on ws connection: token query param or cookie
  // ws client should send: {type:'auth', token:'...'}
  socket.isAlive = true;
  socket.on('pong', () => socket.isAlive = true);

  socket.on('message', (raw) => {
    let data;
    try { data = JSON.parse(raw.toString()); } catch (e) { return; }
    if (data.type === 'auth') {
      const payload = verifyToken(data.token);
      if (!payload) { socket.send(JSON.stringify({ type: 'error', error: 'auth_failed' })); socket.close(); return; }
      socket.userId = payload.id;
      addSocketForUser(socket.userId, socket);

      // notify presence to others (simple)
      sendToUser(socket.userId, { type: 'presence', online: true, userId: socket.userId });
    } else {
      // other message types: ws messages for realtime
      if (!socket.userId) { socket.send(JSON.stringify({ type: 'error', error: 'not_authed' })); return; }

      if (data.type === 'message') {
        // save and broadcast
        const info = db.prepare('INSERT INTO messages (chat_id, sender_id, text, created_at) VALUES (?,?,?,?)')
                       .run(data.chatId, socket.userId, (data.text||'').toString().slice(0,4000), Date.now());
        const msg = db.prepare('SELECT m.*, u.display_name AS sender_name FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?').get(info.lastInsertRowid);
        broadcastToChat(data.chatId, { type: 'message', message: msg });
      } else if (data.type === 'typing') {
        // broadcast typing event to other members
        broadcastToChat(data.chatId, { type: 'typing', chatId: data.chatId, userId: socket.userId, typing: !!data.typing });
      } else if (data.type === 'read') {
        // mark receipts
        const now = Date.now();
        const insert = db.prepare('INSERT OR REPLACE INTO receipts (message_id, user_id, read_at) VALUES (?,?,?)');
        (data.messageIds || []).forEach(mid => insert.run(mid, socket.userId, now));
        // optionally broadcast
      } else if (data.type === 'join_chat') {
        // add membership
        db.prepare('INSERT OR IGNORE INTO chat_members (chat_id, user_id, joined_at) VALUES (?,?,?)').run(data.chatId, socket.userId, Date.now());
        broadcastToChat(data.chatId, { type: 'system', text: `User ${socket.userId} joined`, chatId: data.chatId });
      }
    }
  });

  socket.on('close', () => {
    if (socket.userId) removeSocketForUser(socket.userId, socket);
    if (socket.userId) sendToUser(socket.userId, { type: 'presence', online: false, userId: socket.userId });
  });
});

// ping/pong to clean dead sockets
setInterval(() => {
  wss.clients.forEach((s) => {
    if (s.isAlive === false) return s.terminate();
    s.isAlive = false;
    s.ping(() => {});
  });
}, 30000);

// start server
server.listen(PORT, () => {
  console.log(`Server started on http://localhost:${PORT}`);
});
