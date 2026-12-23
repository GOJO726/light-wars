'use strict';
/* LIGHT WARS WEB - server: static files + authoritative-ish room server over WebSocket */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const PUB = __dirname;

/* ---------- arena constants (must match public/app.js ARENA) ---------- */
const ARENA_R = 8;          // players stand on this ring
const EYE_Y = 1.5;
const BODY_R = 0.55;
const BODY_TOP = 1.85;
const MAX_HP = 500;
const MATCH_MS = 4 * 60 * 1000;
const KILLS_TO_WIN = 5;
const RESPAWN_MS = 2400;
const TICK_MS = 66;         // ~15 Hz snapshots

const GUNS = {
  viper: { dmg: 100, mag: 12, rof: 160, reload: 1300 },
  onyx:  { dmg: 250, mag: 5,  rof: 750, reload: 2200 },
  volt:  { dmg: 55,  mag: 24, rof: 85,  reload: 1600 },
};

/* cover: cylinders in world space, symmetric under 60 deg rotation */
const COVER = [];
for (let k = 0; k < 6; k++) {
  const a = (k * 60) * Math.PI / 180;
  COVER.push({ x: Math.cos(a) * 5.0, z: Math.sin(a) * 5.0, r: 0.62, h: 2.9 });
}
for (let k = 0; k < 6; k++) {
  const a = (k * 60 + 30) * Math.PI / 180;
  COVER.push({ x: Math.cos(a) * 2.7, z: Math.sin(a) * 2.7, r: 0.48, h: 2.9 });
}
COVER.push({ x: 0, z: 0, r: 1.05, h: 2.9 });

/* ---------- helpers ---------- */
function pos(angle) { return { x: Math.cos(angle) * ARENA_R, z: Math.sin(angle) * ARENA_R }; }

function rayCircle(ox, oz, dx, dz, cx, cz, r) {
  const fx = ox - cx, fz = oz - cz;
  const a = dx * dx + dz * dz;
  if (a < 1e-9) return Infinity;
  const b = 2 * (fx * dx + fz * dz);
  const c = fx * fx + fz * fz - r * r;
  const disc = b * b - 4 * a * c;
  if (disc < 0) return Infinity;
  const sq = Math.sqrt(disc);
  let t = (-b - sq) / (2 * a);
  if (t < 0) t = (-b + sq) / (2 * a);
  return t >= 0 ? t : Infinity;
}

/* convert a local aim direction (client frame, -Z = forward) into world */
function localToWorldDir(angle, lx, ly, lz) {
  const fx = -Math.cos(angle), fz = -Math.sin(angle); // forward = toward centre
  const rx = -fz, rz = fx;                             // right = (-fz, 0, fx)
  let wx = lx * rx + (-lz) * fx;
  let wz = lx * rz + (-lz) * fz;
  let wy = ly;
  const len = Math.hypot(wx, wy, wz) || 1;
  return { x: wx / len, y: wy / len, z: wz / len };
}

/* ---------- rooms ---------- */
let rooms = new Map(); // code -> room
let nextId = 1;

function makeCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let c;
  do { c = Array.from({ length: 4 }, () => A[(Math.random() * A.length) | 0]).join(''); }
  while (rooms.has(c));
  return c;
}

function newRoom(code) {
  const room = {
    code,
    players: new Map(),
    phase: 'lobby',       // lobby | live | over
    startedAt: 0,
    endsAt: 0,
    hostId: null,
    lastTick: 0,
    winner: null,
  };
  rooms.set(code, room);
  return room;
}

function slotAngles(count) {
  // evenly spread starting angles; every player gets one, 60 deg apart
  const out = [];
  for (let i = 0; i < count; i++) out.push((i * (Math.PI * 2 / Math.max(count, 1))));
  return out;
}

function spawnAngles(room) {
  const ids = [...room.players.keys()];
  const base = slotAngles(ids.length);
  ids.forEach((id, i) => { room.players.get(id).angle = base[i]; });
}

function pickRespawnAngle(room, p) {
  const taken = [...room.players.values()].filter(q => q !== p && q.alive).map(q => q.angle);
  let best = Math.random() * Math.PI * 2, bestScore = -1;
  for (let i = 0; i < 12; i++) {
    const a = Math.random() * Math.PI * 2;
    let minD = Math.PI;
    for (const t of taken) {
      let d = Math.abs(((a - t + Math.PI * 3) % (Math.PI * 2)) - Math.PI);
      d = Math.PI - d; // angular distance
      minD = Math.min(minD, Math.abs(((a - t + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI));
    }
    if (minD > bestScore) { bestScore = minD; best = a; }
  }
  return best;
}

function publicPlayers(room) {
  return [...room.players.values()].map(p => ({
    id: p.id, name: p.name, angle: p.angle, hp: p.hp, alive: p.alive,
    kills: p.kills, deaths: p.deaths, gun: p.gun, ready: p.ready, host: p.id === room.hostId,
  }));
}

function send(ws, obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }

function broadcast(room, obj, exceptId) {
  for (const p of room.players.values()) {
    if (p.id === exceptId) continue;
    send(p.ws, obj);
  }
}

function roomState(room) {
  return {
    t: 'state',
    phase: room.phase,
    code: room.code,
    endsAt: room.endsAt,
    winner: room.winner,
    players: publicPlayers(room),
    cover: COVER,
    arenaR: ARENA_R,
    maxHp: MAX_HP,
    killsToWin: KILLS_TO_WIN,
    matchMs: MATCH_MS,
  };
}

function startMatch(room) {
  room.phase = 'live';
  room.startedAt = Date.now();
  room.endsAt = room.startedAt + MATCH_MS;
  room.winner = null;
  spawnAngles(room);
  for (const p of room.players.values()) {
    p.hp = MAX_HP; p.alive = true; p.kills = 0; p.deaths = 0; p.respawnAt = 0;
    p.lastShot = 0; p.ammo = GUNS[p.gun] ? GUNS[p.gun].mag : 12;
  }
  broadcast(room, roomState(room));
  broadcast(room, { t: 'event', kind: 'start', at: Date.now() });
}

function endMatch(room, winnerId) {
  room.phase = 'over';
  room.winner = winnerId || null;
  broadcast(room, roomState(room));
  broadcast(room, { t: 'event', kind: 'over', winner: room.winner });
}

/* ---------- shot resolution ---------- */
function resolveShot(room, shooter, lx, ly, lz, now) {
  const gun = GUNS[shooter.gun] || GUNS.viper;
  if (!shooter.alive || room.phase !== 'live') return;
  if (now - shooter.lastShot < gun.rof) return;
  shooter.lastShot = now;

  const o = pos(shooter.angle);
  const dir = localToWorldDir(shooter.angle, lx, ly, lz);

  let best = Infinity, hitPlayer = null, hitPoint = null;

  for (const c of COVER) {
    const t = rayCircle(o.x, o.z, dir.x, dir.z, c.x, c.z, c.r);
    if (t < best && t > 0.2) {
      const y = EYE_Y + dir.y * t;
      if (y >= -0.2 && y <= c.h) { best = t; hitPlayer = null; }
    }
  }
  for (const p of room.players.values()) {
    if (p === shooter || !p.alive) continue;
    const pp = pos(p.angle);
    const t = rayCircle(o.x, o.z, dir.x, dir.z, pp.x, pp.z, BODY_R);
    if (t < best && t > 0.2) {
      const y = EYE_Y + dir.y * t;
      if (y >= -0.2 && y <= BODY_TOP) { best = t; hitPlayer = p; }
    }
  }

  const end = { x: o.x + dir.x * Math.min(best, 60), y: EYE_Y + dir.y * Math.min(best, 60), z: o.z + dir.z * Math.min(best, 60) };
  const start = { x: o.x, y: EYE_Y, z: o.z };

  if (hitPlayer) {
    const dmg = gun.dmg;
    hitPlayer.hp = Math.max(0, hitPlayer.hp - dmg);
    broadcast(room, {
      t: 'event', kind: 'hit', by: shooter.id, byName: shooter.name,
      target: hitPlayer.id, targetName: hitPlayer.name, dmg,
      hp: hitPlayer.hp, beam: [start, end], shooterAngle: shooter.angle, targetAngle: hitPlayer.angle,
    });
    if (hitPlayer.hp <= 0) {
      hitPlayer.alive = false;
      hitPlayer.deaths++;
      hitPlayer.respawnAt = now + RESPAWN_MS;
      shooter.kills++;
      broadcast(room, { t: 'event', kind: 'kill', by: shooter.id, byName: shooter.name, victim: hitPlayer.id, victimName: hitPlayer.name, kills: shooter.kills });
      broadcast(room, roomState(room));
      if (shooter.kills >= KILLS_TO_WIN) endMatch(room, shooter.id);
    }
  } else {
    broadcast(room, { t: 'event', kind: 'shot', by: shooter.id, beam: [start, end] });
  }
}

/* ---------- websocket ---------- */
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  let file = url.pathname === '/' ? '/index.html' : url.pathname;
  if (file === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); return; }
  const full = path.join(PUB, path.normalize(file).replace(/^(\.\.[\/\\])+/, ''));
  if (!full.startsWith(PUB)) { res.writeHead(403); res.end('no'); return; }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); return; }
    const ext = path.extname(full);
    const type = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' }[ext] || 'application/octet-stream';
    res.writeHead(200, { 'content-type': type, 'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=3600' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, maxPayload: 4096 });

wss.on('connection', (ws) => {
  ws.id = nextId++;
  ws.room = null;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch { return; }
    const now = Date.now();

    if (m.t === 'join') {
      const name = String(m.name || 'Player').slice(0, 16).replace(/[^\w \-.]/g, '') || 'Player';
      let code = String(m.room || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
      let room;
      if (!code || !rooms.has(code)) {
        if (m.create) { code = makeCode(); room = newRoom(code); }
        else { send(ws, { t: 'error', msg: 'Room not found' }); return; }
      } else {
        room = rooms.get(code);
        if (room.players.size >= 4) { send(ws, { t: 'error', msg: 'Room is full' }); return; }
        if (room.phase === 'live') { send(ws, { t: 'error', msg: 'Match already running' }); return; }
      }
      const p = {
        id: ws.id, ws, name, angle: Math.random() * Math.PI * 2,
        hp: MAX_HP, alive: true, kills: 0, deaths: 0, ready: false,
        gun: (GUNS[m.gun] ? m.gun : 'viper'), lastShot: 0, respawnAt: 0,
        ammo: 12, lastPose: 0,
      };
      ws.room = room;
      room.players.set(p.id, p);
      if (!room.hostId) room.hostId = p.id;
      send(ws, { t: 'joined', id: p.id, code: room.code, host: p.id === room.hostId });
      broadcast(room, roomState(room));
      return;
    }

    const room = ws.room;
    if (!room) return;
    const me = room.players.get(ws.id);
    if (!me) return;

    switch (m.t) {
      case 'gun':
        if (GUNS[m.gun] && room.phase === 'lobby') { me.gun = m.gun; broadcast(room, roomState(room)); }
        break;
      case 'pose':
        if (typeof m.angle === 'number' && isFinite(m.angle)) {
          me.angle = ((m.angle % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
        }
        break;
      case 'fire':
        if (typeof m.dx === 'number' && typeof m.dy === 'number' && typeof m.dz === 'number') {
          resolveShot(room, me, m.dx, m.dy, m.dz, now);
        }
        break;
      case 'start':
        if (me.id === room.hostId && room.phase === 'lobby' && room.players.size >= 1) startMatch(room);
        break;
      case 'rematch':
        if (me.id === room.hostId) { room.phase = 'lobby'; room.winner = null; broadcast(room, roomState(room)); }
        break;
      case 'ping':
        send(ws, { t: 'pong', ts: m.ts, now });
        break;
    }
  });

  ws.on('close', () => {
    const room = ws.room;
    if (!room) return;
    room.players.delete(ws.id);
    if (room.hostId === ws.id) {
      const next = room.players.values().next().value;
      room.hostId = next ? next.id : null;
    }
    if (room.players.size === 0) rooms.delete(room.code);
    else { broadcast(room, roomState(room)); }
  });
});

/* respawn + match timer + snapshots */
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (room.phase === 'live') {
      let dirty = false;
      for (const p of room.players.values()) {
        if (!p.alive && p.respawnAt && now >= p.respawnAt) {
          p.alive = true; p.hp = MAX_HP; p.angle = pickRespawnAngle(room, p); p.respawnAt = 0;
          dirty = true;
          broadcast(room, { t: 'event', kind: 'respawn', id: p.id, angle: p.angle });
        }
      }
      if (now >= room.endsAt) {
        const best = [...room.players.values()].sort((a, b) => b.kills - a.kills)[0];
        endMatch(room, best ? best.id : null);
        dirty = true;
      }
      if (dirty) broadcast(room, roomState(room));
    }
    if (now - room.lastTick >= TICK_MS) {
      room.lastTick = now;
      broadcast(room, {
        t: 'snap', now,
        phase: room.phase, endsAt: room.endsAt,
        players: publicPlayers(room).map(p => ({ id: p.id, angle: p.angle, hp: p.hp, alive: p.alive, kills: p.kills, deaths: p.deaths })),
      });
    }
  }
}, 60);

/* keepalive */
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 30000);

server.listen(PORT, () => console.log('light wars on ' + PORT));
