'use strict';

const http = require('http');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 8080;
const MAX_PLAYERS = Number(process.env.MAX_PLAYERS) || 10;
const EXPIRE_MS = Number(process.env.EXPIRE_MS) || 10000;
const GAME_KEY = process.env.GAME_KEY || '';
const MAX_BODY_BYTES = 2048;
const MAX_ROOMS = 5000;
const POSE_LENGTH = 17;
const EVENT_TYPES = new Set(['grab', 'release', 'kill']);
const MAX_OUTBOX = 64;
const EPOCH = crypto.randomBytes(6).toString('hex');
const POSE_LIMIT = 100000;

const CODE_MIN = 4;
const CODE_MAX = 10;
const NAME_MIN = 2;
const NAME_MAX = 16;

const players = new Map(); // id -> { lastSeen, room, pub, pose, outbox, nextSeq }  (room = key or '', pub = public alias)
const rooms = new Map();   // key -> { key, isPrivate, members: Set<id> }

// ---------- pure validation (mirrors RoomNaming in RoomModel.cs) ----------
function validateCode(code) {
  if (!code) return 'ENTER A ROOM CODE';
  if (code.length < CODE_MIN) return 'CODE TOO SHORT (MIN ' + CODE_MIN + ')';
  if (code.length > CODE_MAX) return 'CODE TOO LONG (MAX ' + CODE_MAX + ')';
  if (!/^[A-Z0-9]+$/.test(code)) return 'CODE: LETTERS AND NUMBERS ONLY';
  return null;
}

function validateName(name) {
  if (!name) return 'ENTER A ROOM NAME';
  if (name.length < NAME_MIN) return 'NAME TOO SHORT (MIN ' + NAME_MIN + ')';
  if (name.length > NAME_MAX) return 'NAME TOO LONG (MAX ' + NAME_MAX + ')';
  if (name[0] === ' ' || name[name.length - 1] === ' ') return 'NAME CANNOT START OR END WITH A SPACE';
  if (!/^[A-Z0-9 _-]+$/.test(name)) return 'NAME: LETTERS, NUMBERS, SPACE, - AND _ ONLY';
  return null;
}

function roomKey(isPrivate, rawName) {
  const name = String(rawName == null ? '' : rawName).toUpperCase();
  const problem = isPrivate ? validateCode(name) : validateName(name);
  if (problem) return { error: problem };
  return { key: isPrivate ? '#' + name : name };
}

function validId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(id);
}

// ---------- state ----------
function touch(id) {
  let p = players.get(id);
  if (!p) {
    p = { lastSeen: 0, room: '', pub: crypto.randomBytes(6).toString('hex'), pose: null, outbox: [], nextSeq: 1 };
    players.set(id, p);
  }
  p.lastSeen = Date.now();
  return p;
}

function leave(id) {
  const p = players.get(id);
  if (!p || !p.room) return;
  const r = rooms.get(p.room);
  p.room = '';
  p.pose = null;
  p.outbox = [];
  if (!r) return;
  r.members.delete(id);
  if (r.members.size === 0) rooms.delete(r.key);
}

function validPose(pose) {
  if (!Array.isArray(pose) || pose.length !== POSE_LENGTH) return false;
  for (const v of pose) {
    if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > POSE_LIMIT) return false;
  }
  return true;
}

function enter(id, room) {
  leave(id);
  room.members.add(id);
  players.get(id).room = room.key;
}

function sweep() {
  const cutoff = Date.now() - EXPIRE_MS;
  for (const [id, p] of players) {
    if (p.lastSeen < cutoff) {
      leave(id);
      players.delete(id);
    }
  }
}

function snapshot(id, error) {
  const p = players.get(id);
  const room = p && p.room ? rooms.get(p.room) : null;
  const list = [];
  for (const r of rooms.values()) {
    if (!r.isPrivate) list.push({ name: r.key, players: r.members.size, max: MAX_PLAYERS });
  }
  list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const others = [];
  if (room) {
    for (const memberId of room.members) {
      if (memberId === id) continue;
      const m = players.get(memberId);
      if (m && m.pose) others.push({ id: m.pub, pose: m.pose });
    }
  }
  return {
    ok: !error,
    error: error || '',
    online: players.size,
    room: room ? room.key : '',
    roomPrivate: room ? room.isPrivate : false,
    roomPlayers: room ? room.members.size : 0,
    roomMax: MAX_PLAYERS,
    rooms: list,
    others,
    you: p ? p.pub : '',
    epoch: EPOCH,
    events: p ? p.outbox : []
  };
}

// ---------- operations: each returns an error string or null ----------
function opEvent(id, body) {
  const me = players.get(id);
  const room = me.room ? rooms.get(me.room) : null;
  if (!room) return 'NOT IN A ROOM';
  if (!EVENT_TYPES.has(body.evType)) return 'BAD EVENT';
  const data = Array.isArray(body.evData) ? body.evData : [];
  if (data.length > 12) return 'BAD EVENT';
  for (const v of data) {
    if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > POSE_LIMIT) return 'BAD EVENT';
  }

  let target = null;
  for (const memberId of room.members) {
    const m = players.get(memberId);
    if (m && m !== me && m.pub === body.evTarget) target = m;
  }
  if (!target) return 'BAD TARGET';

  const recipients = [];
  if (body.evType === 'kill') {
    for (const memberId of room.members) {
      const m = players.get(memberId);
      if (m && m !== me) recipients.push(m);
    }
  } else {
    recipients.push(target);
  }
  for (const r of recipients) {
    r.outbox.push({ seq: r.nextSeq++, from: me.pub, type: body.evType, target: target.pub, data });
    while (r.outbox.length > MAX_OUTBOX) r.outbox.shift();
  }
  return null;
}

function opCreate(id, body) {
  const isPrivate = body.isPrivate === true;
  const k = roomKey(isPrivate, body.name);
  if (k.error) return k.error;
  if (rooms.has(k.key)) return 'ROOM ALREADY EXISTS';
  if (rooms.size >= MAX_ROOMS) return 'SERVER BUSY - TRY LATER';
  const room = { key: k.key, isPrivate, members: new Set() };
  rooms.set(k.key, room);
  enter(id, room);
  return null;
}

function opJoin(id, body) {
  const isPrivate = body.isPrivate === true;
  const k = roomKey(isPrivate, body.name);
  if (k.error) return k.error;
  const room = rooms.get(k.key);
  if (!room) return isPrivate ? 'NO ROOM WITH THAT CODE' : 'THAT ROOM NO LONGER EXISTS';
  if (players.get(id).room === room.key) return null;
  if (room.members.size >= MAX_PLAYERS) return 'ROOM IS FULL';
  enter(id, room);
  return null;
}

function opQuick(id) {
  const current = players.get(id).room;
  const open = [];
  for (const r of rooms.values()) {
    if (!r.isPrivate && r.key !== current && r.members.size < MAX_PLAYERS) open.push(r);
  }
  if (open.length === 0) return 'NO PUBLIC ROOM AVAILABLE';
  enter(id, open[Math.floor(Math.random() * open.length)]);
  return null;
}

function handle(body) {
  if (!body || !validId(body.id)) return { status: 400, json: { ok: false, error: 'BAD REQUEST' } };
  const me = touch(body.id);
  const ack = Number.isInteger(body.ack) ? body.ack : 0;
  if (ack > 0) me.outbox = me.outbox.filter((e) => e.seq > ack);
  let error = null;
  switch (body.op) {
    case 'state': break;
    case 'event': error = opEvent(body.id, body); break;
    case 'pose':
      if (me.room && validPose(body.pose)) me.pose = body.pose;
      break;
    case 'create': error = opCreate(body.id, body); break;
    case 'join': error = opJoin(body.id, body); break;
    case 'quick': error = opQuick(body.id); break;
    case 'leave': leave(body.id); break;
    default: return { status: 400, json: { ok: false, error: 'BAD REQUEST' } };
  }
  return { status: 200, json: snapshot(body.id, error) };
}

// ---------- http ----------
function send(res, status, obj) {
  const text = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

function createServer() {
  return http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (req.method === 'GET' && req.url === '/stats') {
      sweep();
      const publicRooms = [];
      let privateRooms = 0;
      for (const r of rooms.values()) {
        if (r.isPrivate) privateRooms++;
        else publicRooms.push({ name: r.key, players: r.members.size });
      }
      return send(res, 200, { online: players.size, publicRooms, privateRooms });
    }
    if (req.method !== 'POST' || req.url !== '/rpc') return send(res, 404, { ok: false, error: 'NOT FOUND' });
    if (GAME_KEY && req.headers['x-game-key'] !== GAME_KEY) return send(res, 401, { ok: false, error: 'UNAUTHORIZED' });

    let size = 0;
    const chunks = [];
    let aborted = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        aborted = true;
        send(res, 413, { ok: false, error: 'TOO LARGE' });
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (aborted) return;
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch (e) {
        return send(res, 400, { ok: false, error: 'BAD REQUEST' });
      }
      const out = handle(body);
      send(res, out.status, out.json);
    });
  });
}

if (require.main === module) {
  setInterval(sweep, 1000);
  createServer().listen(PORT, () => {
    console.log('Gilla room server on port ' + PORT + ' (max ' + MAX_PLAYERS + ' per room, expire ' + EXPIRE_MS + ' ms)');
  });
}

module.exports = { createServer, handle, sweep, validateCode, validateName, validPose };
