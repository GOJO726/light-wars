'use strict';
/* LIGHT WARS WEB - server: static files + authoritative-ish room server over WebSocket */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const PUB = __dirname;

/* ---------- arena constants (must match public/app.js ARENA) ---------- */
const ARENA_R = 4.0;        // real-room scale: 8 m across
const EYE_Y = 1.5;
const BODY_R = 0.30;      // matches the drawn torso (capsule r=0.26-0.28)
const BODY_TOP = 1.85;
const BODY_TOP_CROUCH = 1.15;
const EYE_Y_CROUCH = 0.95;
const MAX_HP = 500;
const MOVE_SPEED = 7.2;        // m/s, server-enforced ceiling (sprint 6.8 + tolerance)
const ARENA_BOUND = ARENA_R - 0.4;
const PLAYER_GAP = 0.85;      // body radius ~0.42 m each: players cannot overlap
const BODY_PAD = 0.35;
const MATCH_MS = 4 * 60 * 1000;
const KILLS_TO_WIN = 5;
const RESPAWN_MS = 2400;
const TICK_MS = 33;         // 30 Hz snapshots

const GUNS = {
  // dmg per hit, mag, rof ms, reload ms, spread rad, head multiplier, falloff {from m, to mult at 40 m}
  viper:    { dmg: 100, mag: 12, rof: 160,  reload: 1300, spread: 0.006,  head: 1.5, fall: { from: 30, to: 0.8 } },
  onyx:     { dmg: 250, mag: 5,  rof: 750,  reload: 2200, spread: 0.004,  head: 1.6 },
  volt:     { dmg: 42,  mag: 30, rof: 75,   reload: 1700, spread: 0.030,  head: 1.3, fall: { from: 12, to: 0.4 } },
  breaker:  { dmg: 65,  mag: 6,  rof: 850,  reload: 2600, spread: 0.090,  head: 1.2, pellets: 8, fall: { from: 8, to: 0.25 } },
  marksman: { dmg: 160, mag: 10, rof: 350,  reload: 1900, spread: 0.004,  head: 1.7, fall: { from: 35, to: 0.7 } },
  longbow:  { dmg: 400, mag: 4,  rof: 1400, reload: 3200, spread: 0.0015, head: 2.0, scope: true },
};

function falloff(gun, dist) {
  if (!gun.fall) return 1;
  const { from, to } = gun.fall;
  if (dist <= from) return 1;
  const k = Math.min(1, (dist - from) / Math.max(1, 40 - from));
  return 1 + (to - 1) * k;
}

function spreadDir(d, spread) {
  if (!spread) return d;
  const u = Math.random(), v = Math.random();
  const r = spread * Math.sqrt(u);
  const th = v * Math.PI * 2;
  // build a basis around d
  const up = Math.abs(d.y) > 0.9 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 1, z: 0 };
  let rx = up.y * d.z - up.z * d.y, ry = up.z * d.x - up.x * d.z, rz = up.x * d.y - up.y * d.x;
  const rl = Math.hypot(rx, ry, rz) || 1; rx /= rl; ry /= rl; rz /= rl;
  const ux = d.y * rz - d.z * ry, uy = d.z * rx - d.x * rz, uz = d.x * ry - d.y * rx;
  const ox = Math.cos(th) * r, oy = Math.sin(th) * r;
  const out = { x: d.x + rx * ox + ux * oy, y: d.y + ry * ox + uy * oy, z: d.z + rz * ox + uz * oy };
  const l = Math.hypot(out.x, out.y, out.z) || 1;
  return { x: out.x / l, y: out.y / l, z: out.z / l };
}

/* no virtual cover: the real room is the map */
const COVER = [];

/* ---------- walls you can actually hide behind ---------- */
const WALL_T = 0.16;         // thickness (m)
const WALL_H = 2.0;          // height (m): taller than a standing player's eye line
function wallSeg(cx, cz, angle, len) {
  const hx = Math.cos(angle) * len / 2, hz = Math.sin(angle) * len / 2;
  return { ax: +(cx - hx).toFixed(3), az: +(cz - hz).toFixed(3), bx: +(cx + hx).toFixed(3), bz: +(cz + hz).toFixed(3), h: WALL_H, th: WALL_T };
}
const WALLS = [
  wallSeg(0, 1.9, 0, 2.4),
  wallSeg(-2.0, -1.1, Math.PI / 3, 1.9),
  wallSeg(2.0, -1.1, -Math.PI / 3, 1.9),
];
/* ray vs wall segment: distance along the ray, or Infinity */
function rayWall(ox, oz, dx, dz, w) {
  const ex = w.bx - w.ax, ez = w.bz - w.az;
  const den = dx * ez - dz * ex;
  if (Math.abs(den) < 1e-9) return Infinity;
  const qx = w.ax - ox, qz = w.az - oz;
  const t = (qx * ez - qz * ex) / den;
  const u = (qx * dz - qz * dx) / den;
  if (t <= 0 || u < 0 || u > 1) return Infinity;
  return t;
}
/* nearest point on a wall to a point (for walking collision) */
function wallClosest(px, pz, w) {
  const ex = w.bx - w.ax, ez = w.bz - w.az;
  const L2 = ex * ex + ez * ez || 1;
  let u = ((px - w.ax) * ex + (pz - w.az) * ez) / L2;
  u = Math.max(0, Math.min(1, u));
  return { x: w.ax + ex * u, z: w.az + ez * u };
}

/* ---------- a drawn room: polygon outline, walls with a door, furniture ---------- */
const ROOM_MAX_SIDE = 30;      // sanity bound in metres
function seg(ax, az, bx, bz) {
  return { ax: +ax.toFixed(3), az: +az.toFixed(3), bx: +bx.toFixed(3), bz: +bz.toFixed(3), h: WALL_H, th: WALL_T };
}
function sanitizeLayout(l) {
  if (!l || !Array.isArray(l.pts)) return null;
  var pts = [];
  for (var i = 0; i < l.pts.length && i < 24; i++) {
    var q = l.pts[i];
    if (!q) continue;
    var x = +q.x, z = +q.z;
    if (!isFinite(x) || !isFinite(z) || Math.abs(x) > ROOM_MAX_SIDE || Math.abs(z) > ROOM_MAX_SIDE) return null;
    var prev = pts[pts.length - 1];
    if (prev && Math.hypot(x - prev.x, z - prev.z) < 0.25) continue;
    pts.push({ x: x, z: z });
  }
  if (pts.length > 2 && Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].z - pts[pts.length - 1].z) < 0.25) pts.pop();
  if (pts.length < 3) return null;
  var cx = 0, cz = 0;
  for (var j = 0; j < pts.length; j++) { cx += pts[j].x; cz += pts[j].z; }
  cx /= pts.length; cz /= pts.length;
  for (var k = 0; k < pts.length; k++) { pts[k].x = +(pts[k].x - cx).toFixed(3); pts[k].z = +(pts[k].z - cz).toFixed(3); }
  var door = (typeof l.door === 'number' && l.door >= 0 && l.door < pts.length) ? Math.floor(l.door) : -1;
  var furn = [];
  if (Array.isArray(l.furn)) {
    for (var f = 0; f < l.furn.length && f < 12; f++) {
      var o = l.furn[f];
      if (!o) continue;
      var ox = +o.x, oz = +o.z, orr = +o.r;
      if (!isFinite(ox) || !isFinite(oz) || !isFinite(orr)) continue;
      if (Math.abs(ox) > ROOM_MAX_SIDE || Math.abs(oz) > ROOM_MAX_SIDE) continue;
      furn.push({ x: +(ox - cx).toFixed(3), z: +(oz - cz).toFixed(3), r: Math.max(0.15, Math.min(2.5, orr)), h: Math.max(0.4, Math.min(1.9, +o.h || 0.9)) });
    }
  }
  return { pts: pts, door: door, furn: furn };
}
function layoutWalls(layout) {
  var pts = layout.pts, walls = [];
  for (var i = 0; i < pts.length; i++) {
    var a = pts[i], b = pts[(i + 1) % pts.length];
    var L = Math.hypot(b.x - a.x, b.z - a.z);
    if (L < 0.25) continue;
    if (i === layout.door) {
      var g = Math.min(0.9, L * 0.5);
      var t0 = 0.5 - g / (2 * L), t1 = 0.5 + g / (2 * L);
      walls.push(seg(a.x, a.z, a.x + (b.x - a.x) * t0, a.z + (b.z - a.z) * t0));
      walls.push(seg(a.x + (b.x - a.x) * t1, a.z + (b.z - a.z) * t1, b.x, b.z));
    } else {
      walls.push(seg(a.x, a.z, b.x, b.z));
    }
  }
  return walls;
}
function insidePoly(x, z, pts) {
  var inside = false;
  for (var i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    var xi = pts[i].x, zi = pts[i].z, xj = pts[j].x, zj = pts[j].z;
    if (((zi > z) !== (zj > z)) && (x < (xj - xi) * (z - zi) / (zj - zi) + xi)) inside = !inside;
  }
  return inside;
}
function closestOnSeg(px, pz, a, b) {
  var ex = b.x - a.x, ez = b.z - a.z;
  var L2 = ex * ex + ez * ez || 1;
  var u = ((px - a.x) * ex + (pz - a.z) * ez) / L2;
  u = Math.max(0, Math.min(1, u));
  return { x: a.x + ex * u, z: a.z + ez * u, ex: ex, ez: ez, u: u };
}
/* keep a body inside the drawn room, pad away from the walls */
function clampPoly(x, z, pts, pad) {
  var best = null, bd = Infinity;
  for (var i = 0; i < pts.length; i++) {
    var c = closestOnSeg(x, z, pts[i], pts[(i + 1) % pts.length]);
    var d = Math.hypot(x - c.x, z - c.z);
    if (d < bd) { bd = d; best = c; }
  }
  if (!best) return { x: x, z: z };
  var inside = insidePoly(x, z, pts);
  if (inside && bd >= pad) return { x: x, z: z };
  var L = Math.hypot(best.ex, best.ez) || 1;
  var nx = -best.ez / L, nz = best.ex / L;
  if (!insidePoly(best.x + nx * 0.05, best.z + nz * 0.05, pts)) { nx = -nx; nz = -nz; }
  return { x: best.x + nx * pad, z: best.z + nz * pad };
}
/* distance along a ray to the room outline, skipping the door edge */
function polyRay(ox, oz, dx, dz, pts, skip) {
  var best = Infinity;
  for (var i = 0; i < pts.length; i++) {
    if (i === skip) continue;
    var a = pts[i], b = pts[(i + 1) % pts.length];
    var ex = b.x - a.x, ez = b.z - a.z;
    var den = dx * ez - dz * ex;
    if (Math.abs(den) < 1e-9) continue;
    var qx = a.x - ox, qz = a.z - oz;
    var t = (qx * ez - qz * ex) / den;
    var u = (qx * dz - qz * dx) / den;
    if (t > 0 && u >= 0 && u <= 1 && t < best) best = t;
  }
  return best;
}
function roomArena(room) {
  return {
    walls: room.walls || WALLS,
    cover: room.cover || COVER,
    poly: room.poly || null,
    door: room.layout ? room.layout.door : -1,
  };
}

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
  room.mode = 'classic';
  room.layout = null;
  room.walls = null;
  room.poly = null;
  room.cover = null;
  rooms.set(code, room);
  return room;
}

function slotAngles(count) {
  // evenly spread starting angles; every player gets one, 60 deg apart
  const out = [];
  for (let i = 0; i < count; i++) out.push((i * (Math.PI * 2 / Math.max(count, 1))));
  return out;
}

function spawnPositions(room) {
  const ids = [...room.players.keys()];
  const base = slotAngles(ids.length);
  ids.forEach((id, i) => {
    const p = room.players.get(id);
    let sx = Math.cos(base[i]) * 2.6, sz = Math.sin(base[i]) * 2.6;
    if (room.poly) { const c = clampPoly(sx, sz, room.poly, BODY_PAD + WALL_T / 2); sx = c.x; sz = c.z; }
    p.x = sx;
    p.z = sz;
    p.lastMove = Date.now();
  });
}

function resolveCollision(room, x, z) {
  const arena = roomArena(room);
  for (const c of arena.cover) {
    const dx = x - c.x, dz = z - c.z;
    const d = Math.hypot(dx, dz);
    const min = c.r + BODY_PAD;
    if (d < min) {
      if (d < 1e-4) { x = c.x + min; z = c.z; }
      else { x = c.x + (dx / d) * min; z = c.z + (dz / d) * min; }
    }
  }
  for (const w of arena.walls) {
    const c = wallClosest(x, z, w);
    const dx = x - c.x, dz = z - c.z;
    const d = Math.hypot(dx, dz);
    const min = w.th / 2 + BODY_PAD;
    if (d < min) {
      if (d < 1e-4) { x = c.x + min; z = c.z; }
      else { x = c.x + (dx / d) * min; z = c.z + (dz / d) * min; }
    }
  }
  if (arena.poly) {
    const c = clampPoly(x, z, arena.poly, BODY_PAD + WALL_T / 2);
    return { x: c.x, z: c.z };
  }
  const r = Math.hypot(x, z);
  if (r > ARENA_BOUND) { x = (x / r) * ARENA_BOUND; z = (z / r) * ARENA_BOUND; }
  return { x, z };
}

function pickRespawnPos(room, p) {
  const taken = [...room.players.values()].filter(q => q !== p && q.alive);
  let best = { x: 0, z: 2.6 }, bestScore = -1;
  for (let i = 0; i < 16; i++) {
    const a = Math.random() * Math.PI * 2;
    const cand = resolveCollision(room, Math.cos(a) * 6.2, Math.sin(a) * 6.2);
    let minD = 99;
    for (const t of taken) minD = Math.min(minD, Math.hypot(t.x - cand.x, t.z - cand.z));
    if (minD > bestScore) { bestScore = minD; best = cand; }
  }
  return best;
}

function publicPlayers(room) {
  return [...room.players.values()].map(p => ({
    id: p.id, name: p.name, x: p.x, z: p.z, crouch: !!p.crouch, hp: p.hp, alive: p.alive,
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
    cover: room.cover || COVER,
    walls: room.walls || WALLS,
    poly: room.poly || null,
    door: room.layout ? room.layout.door : -1,
    mode: room.mode || 'classic',
    arenaR: room.poly ? 0 : ARENA_R,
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
  spawnPositions(room);
  for (const p of room.players.values()) {
    p.hp = MAX_HP; p.alive = true; p.kills = 0; p.deaths = 0; p.respawnAt = 0;
    p.lastShot = 0; p.ammo = GUNS[p.gun] ? GUNS[p.gun].mag : 12;
    p.lastMove = Date.now();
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
/* distance along the ray where it leaves the arena cylinder (the boundary wall) */
function rayExitCylinder(ox, oz, dx, dz, R) {
  const a = dx * dx + dz * dz;
  if (a < 1e-9) return Infinity;
  const b = 2 * (ox * dx + oz * dz);
  const c = ox * ox + oz * oz - R * R;
  const disc = b * b - 4 * a * c;
  if (disc <= 0) return Infinity;
  const sq = Math.sqrt(disc);
  const t1 = (-b + sq) / (2 * a), t2 = (-b - sq) / (2 * a);
  const t = Math.max(t1, t2);
  return t > 0 ? t : Infinity;
}
const BOUND_WALL_H = 3.0;    // the arena boundary is solid up to this height

function resolveShot(room, shooter, lx, ly, lz, now) {
  const gun = GUNS[shooter.gun] || GUNS.viper;
  if (!shooter.alive || room.phase !== 'live') return;
  if (now - shooter.lastShot < gun.rof) return;
  shooter.lastShot = now;

  const o = { x: shooter.x, z: shooter.z };
  const eyeY = shooter.crouch ? EYE_Y_CROUCH : EYE_Y;
  const len = Math.hypot(lx, ly, lz) || 1;
  const aim = { x: lx / len, y: ly / len, z: lz / len };

  const arena = roomArena(room);
  const dmgBy = new Map();     // player -> { dmg, beam, head }
  let missBeam = null;
  const pellets = gun.pellets || 1;

  for (let i = 0; i < pellets; i++) {
    const dir = spreadDir(aim, gun.spread);
    let best = Infinity, hitPlayer = null;

    /* the arena boundary is a wall: nothing beyond it can be hit */
    if (arena.poly) {
      const pt = polyRay(o.x, o.z, dir.x, dir.z, arena.poly, arena.door);
      if (pt < best) { best = pt; hitPlayer = null; }
    } else {
      const wallT = rayExitCylinder(o.x, o.z, dir.x, dir.z, ARENA_R);
      if (wallT < best && eyeY + dir.y * wallT <= BOUND_WALL_H) { best = wallT; hitPlayer = null; }
    }

    for (const w of arena.walls) {
      const t = rayWall(o.x, o.z, dir.x, dir.z, w);
      if (t < best && t > 0.2) {
        const y = eyeY + dir.y * t;
        if (y >= 0 && y <= w.h) { best = t; hitPlayer = null; }
      }
    }
    for (const c of arena.cover) {
      const t = rayCircle(o.x, o.z, dir.x, dir.z, c.x, c.z, c.r);
      if (t < best && t > 0.2) {
        const y = eyeY + dir.y * t;
        if (y >= 0 && y <= c.h) { best = t; hitPlayer = null; }
      }
    }
    for (const p of room.players.values()) {
      if (p === shooter || !p.alive) continue;
      const top = p.crouch ? BODY_TOP_CROUCH : BODY_TOP;
      const t = rayCircle(o.x, o.z, dir.x, dir.z, p.x, p.z, BODY_R);
      if (t < best && t > 0.2) {
        const y = eyeY + dir.y * t;
        if (y >= 0 && y <= top) { best = t; hitPlayer = p; }
      }
    }

    const beamEnd = { x: o.x + dir.x * Math.min(best, 60), y: EYE_Y + dir.y * Math.min(best, 60), z: o.z + dir.z * Math.min(best, 60) };
    const beam = [{ x: o.x, y: EYE_Y, z: o.z }, beamEnd];

    if (hitPlayer) {
      // head sphere test against the ray
      const headC = { x: hitPlayer.x, y: 1.74, z: hitPlayer.z };
      const vx = headC.x - o.x, vy = headC.y - eyeY, vz = headC.z - o.z;
      const proj = vx * dir.x + vy * dir.y + vz * dir.z;
      let head = false;
      if (proj > 0) {
        const cx = o.x + dir.x * proj, cy = eyeY + dir.y * proj, cz = o.z + dir.z * proj;
        head = Math.hypot(cx - headC.x, cy - headC.y, cz - headC.z) < 0.17;
      }
      const dist = Math.hypot(hitPlayer.x - o.x, hitPlayer.z - o.z);
      const dmg = Math.round(gun.dmg * (head ? gun.head : 1) * falloff(gun, dist));
      const cur = dmgBy.get(hitPlayer.id) || { dmg: 0, beam, head: false, target: hitPlayer };
      cur.dmg += dmg; cur.head = cur.head || head; cur.beam = beam;
      dmgBy.set(hitPlayer.id, cur);
    } else if (!missBeam) {
      missBeam = beam;
    }
  }

  if (dmgBy.size === 0) {
    if (missBeam) broadcast(room, { t: 'event', kind: 'shot', by: shooter.id, beam: missBeam });
    return;
  }

  for (const [id, info] of dmgBy) {
    const target = room.players.get(id);
    if (!target || !target.alive) continue;
    target.hp = Math.max(0, target.hp - info.dmg);
    broadcast(room, {
      t: 'event', kind: 'hit', by: shooter.id, byName: shooter.name,
      target: target.id, targetName: target.name, dmg: info.dmg, head: info.head,
      hp: target.hp, beam: info.beam, targetX: target.x, targetZ: target.z,
    });
    if (target.hp <= 0) {
      target.alive = false;
      target.deaths++;
      target.respawnAt = now + RESPAWN_MS;
      shooter.kills++;
      broadcast(room, { t: 'event', kind: 'kill', by: shooter.id, byName: shooter.name, victim: target.id, victimName: target.name, kills: shooter.kills });
      broadcast(room, roomState(room));
      if (shooter.kills >= KILLS_TO_WIN) endMatch(room, shooter.id);
    }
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
      if (m.mode === 'anchored' && room.phase === 'lobby') room.mode = 'anchored';
      const p = {
        id: ws.id, ws, name, x: 0, z: 0, anchor: null,
        hp: MAX_HP, alive: true, kills: 0, deaths: 0, ready: false,
        gun: (GUNS[m.gun] ? m.gun : 'viper'), lastShot: 0, respawnAt: 0,
        ammo: 12, lastMove: now, crouch: false,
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
      case 'move': {
        if (typeof m.crouch === 'boolean') me.crouch = m.crouch;
        if (typeof m.x !== 'number' || typeof m.z !== 'number' || !isFinite(m.x) || !isFinite(m.z)) break;
        const dt = Math.min(0.3, Math.max(0.02, (now - (me.lastMove || now)) / 1000));
        me.lastMove = now;
        const dx = m.x - me.x, dz = m.z - me.z;
        const d = Math.hypot(dx, dz);
        const maxStep = MOVE_SPEED * dt * 1.25 + 0.15;   // speed ceiling + tolerance
        let nx = m.x, nz = m.z;
        if (d > maxStep) { nx = me.x + (dx / d) * maxStep; nz = me.z + (dz / d) * maxStep; }
        const r = resolveCollision(room, nx, nz);
        me.x = r.x; me.z = r.z;
        // players cannot occupy the same spot: push both apart, then re-clamp
        for (const q of room.players.values()) {
          if (q === me || !q.alive) continue;
          const ddx = me.x - q.x, ddz = me.z - q.z;
          const dd = Math.hypot(ddx, ddz);
          if (dd < PLAYER_GAP && dd > 1e-4) {
            const push = (PLAYER_GAP - dd) / 2;
            me.x += (ddx / dd) * push; me.z += (ddz / dd) * push;
            const qq = resolveCollision(room, q.x - (ddx / dd) * push, q.z - (ddz / dd) * push);
            q.x = qq.x; q.z = qq.z;
          }
        }
        const rc = resolveCollision(room, me.x, me.z);
        me.x = rc.x; me.z = rc.z;
        break;
      }
      case 'fire':
        if (typeof m.dx === 'number' && typeof m.dy === 'number' && typeof m.dz === 'number') {
          resolveShot(room, me, m.dx, m.dy, m.dz, now);
        }
        break;
      case 'layout': {
        /* the host draws the room once; both phones play the same walls */
        if (me.id !== room.hostId || room.phase !== 'lobby') break;
        const lay = sanitizeLayout(m.layout);
        if (!lay) { room.layout = null; room.walls = null; room.poly = null; room.cover = null; }
        else {
          room.layout = lay;
          room.walls = layoutWalls(lay);
          room.poly = lay.pts;
          room.cover = lay.furn;
        }
        broadcast(room, roomState(room));
        break;
      }
      case 'anchor': {
        /* where this phone sits in the marker frame, so both sides agree on the room */
        if (typeof m.x === 'number' && typeof m.z === 'number' && isFinite(m.x) && isFinite(m.z)) {
          me.anchor = { x: +m.x.toFixed(2), z: +m.z.toFixed(2), yaw: +(+m.yaw || 0).toFixed(2), at: now };
        }
        break;
      }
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
          const sp = pickRespawnPos(room, p);
          p.alive = true; p.hp = MAX_HP; p.x = sp.x; p.z = sp.z; p.respawnAt = 0;
          p.lastMove = now;
          dirty = true;
          broadcast(room, { t: 'event', kind: 'respawn', id: p.id, x: p.x, z: p.z });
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
        players: publicPlayers(room).map(p => ({ id: p.id, x: p.x, z: p.z, crouch: !!p.crouch, hp: p.hp, alive: p.alive, kills: p.kills, deaths: p.deaths })),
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
