// db.js
const Database = require('better-sqlite3');
const db = new Database('data.sqlite');

// Users
db.prepare(`CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  display_name TEXT,
  created_at INTEGER NOT NULL
)`).run();

// Chats (a chat can be 1:1 or group)
db.prepare(`CREATE TABLE IF NOT EXISTS chats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT,
  is_group INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL
)`).run();

// chat_members
db.prepare(`CREATE TABLE IF NOT EXISTS chat_members (
  chat_id INTEGER,
  user_id INTEGER,
  role TEXT DEFAULT 'member',
  joined_at INTEGER,
  PRIMARY KEY(chat_id, user_id)
)`).run();

// messages
db.prepare(`CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  sender_id INTEGER NOT NULL,
  text TEXT,
  attachment TEXT,
  edited INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL
)`).run();

// read receipts (message_id, user_id, read_at)
db.prepare(`CREATE TABLE IF NOT EXISTS receipts (
  message_id INTEGER,
  user_id INTEGER,
  read_at INTEGER,
  PRIMARY KEY(message_id, user_id)
)`).run();

module.exports = db;
