import * as THREE from 'three';

/* ============================== constants ============================== */
const ARENA_R = 4.0;
const EYE_Y = 1.5;
const GUNS = {
  viper:    { name: 'VIPER',    cls: 'PISTOL',  dmg: 100, mag: 12, rof: 160,  reload: 1300, hits: 5 },
  onyx:     { name: 'ONYX',     cls: 'HEAVY',   dmg: 250, mag: 5,  rof: 750,  reload: 2200, hits: 2 },
  volt:     { name: 'VOLT',     cls: 'SMG',     dmg: 42,  mag: 30, rof: 75,   reload: 1700, hits: 12 },
  breaker:  { name: 'BREAKER',  cls: 'SHOTGUN', dmg: 65,  mag: 6,  rof: 850,  reload: 2600, hits: 8, pellets: 8 },
  marksman: { name: 'MARKSMAN', cls: 'DMR',     dmg: 160, mag: 10, rof: 350,  reload: 1900, hits: 4 },
  longbow:  { name: 'LONGBOW',  cls: 'SNIPER',  dmg: 400, mag: 4,  rof: 1400, reload: 3200, hits: 2, scope: true },
};
const MOVE_SPEED = 4.2;
const ARENA_BOUND = ARENA_R - 0.4;
const BODY_PAD = 0.35;
const COVER = [];   // no virtual cover: the real room is the map

/* walls: same list the server owns, so what you see is what blocks a shot */
const WALL_H = 2.0, WALL_T = 0.16;
function wallSeg(cx, cz, angle, len) {
  const hx = Math.cos(angle) * len / 2, hz = Math.sin(angle) * len / 2;
  return { ax: cx - hx, az: cz - hz, bx: cx + hx, bz: cz + hz };
}
const WALLS = [
  wallSeg(0, 1.9, 0, 2.4),
  wallSeg(-2.0, -1.1, Math.PI / 3, 1.9),
  wallSeg(2.0, -1.1, -Math.PI / 3, 1.9),
];
/* does a wall stand between two points on the floor? */
function losBlocked(ax, az, bx, bz) {
  const dx = bx - ax, dz = bz - az;
  for (const w of WALLS) {
    const ex = w.bx - w.ax, ez = w.bz - w.az;
    const den = dx * ez - dz * ex;
    if (Math.abs(den) < 1e-9) continue;
    const qx = w.ax - ax, qz = w.az - az;
    const t = (qx * ez - qz * ex) / den;
    const u = (qx * dz - qz * dx) / den;
    if (t > 0.02 && t < 0.98 && u >= 0 && u <= 1) return true;
  }
  return false;
}

/* ============================== state ============================== */
const S = {
  name: localStorage.getItem('lw.name') || '',
  gun: localStorage.getItem('lw.gun') || 'viper',
  ws: null, myId: null, room: '', isHost: false,
  phase: 'menu',            // menu | lobby | count | live | over | solo
  players: [],              // server list
  hp: 500, ammo: 12, kills: 0, deaths: 0,
  pos: { x: 0, z: 6.5 },    // world position, server-authoritative
  move: { x: 0, y: 0 },     // thumbstick vector (-1..1), y forward
  keys: {},                 // keyboard fallback
  crouch: false, eyeY: 1.5,
  btnMove: 0, btnSprint: false, btnMag: 0,
  yaw: 0, pitch: 0, yawOff: 0, pitchOff: 0,
  gyroOK: false, gyroSeen: 0, qCal: new THREE.Quaternion(), deviceQ: new THREE.Quaternion(),
  aiming: false, lastShot: 0, reloading: false, reloadEnd: 0,
  endsAt: 0, serverNow: 0, clockSkew: 0,
  lastPose: 0, lastFire: 0,
  solo: false, soloScore: 0, soloHp: 500, soloWave: 1,
  dead: false, respawnAt: 0,
};

const SETTINGS = Object.assign(
  { gyro: true, invert: false, gyroSens: 100, lookSens: 100, sound: true },
  JSON.parse(localStorage.getItem('lw.settings') || '{}'));
function saveSettings() { try { localStorage.setItem('lw.settings', JSON.stringify(SETTINGS)); } catch (e) {} }

const $ = (id) => document.getElementById(id);
const el = {
  video: $('video'), menu: $('menu'), lobby: $('lobby'), hud: $('hud'), countdown: $('countdown'),
  podium: $('podium'), podTitle: $('podTitle'), podList: $('podList'), againBtn: $('againBtn'), podExit: $('podExit'),
  nameInput: $('nameInput'), codeInput: $('codeInput'), gunPicker: $('gunPicker'),
  createBtn: $('createBtn'), joinBtn: $('joinBtn'), soloBtn: $('soloBtn'),
  menuMsg: $('menuMsg'), lobbyCode: $('lobbyCode'), lobbyPlayers: $('lobbyPlayers'),
  startBtn: $('startBtn'), copyBtn: $('copyBtn'), lobbyMsg: $('lobbyMsg'),
  timer: $('timer'), score: $('score'), phaseChip: $('phase-chip'),
  hpbar: $('hpbar'), hptext: $('hptext'), ammo: $('ammo'), killfeed: $('killfeed'),
  fireBtn: $('fireBtn'), aimBtn: $('aimBtn'), leftBtn: $('leftBtn'), rightBtn: $('rightBtn'),
  recenterBtn: $('recenterBtn'), leaveBtn: $('leaveBtn'), hitmark: $('hitmark'),
  dmgflash: $('dmgflash'), deadOverlay: $('deadOverlay'), crosshair: $('crosshair'),
  rotateHint: $('rotateHint'),
};

function resolveCollision(x, z) {
  for (const c of COVER) {
    const dx = x - c.x, dz = z - c.z;
    const d = Math.hypot(dx, dz);
    const min = c.r + BODY_PAD;
    if (d < min) {
      if (d < 1e-4) { x = c.x + min; z = c.z; }
      else { x = c.x + (dx / d) * min; z = c.z + (dz / d) * min; }
    }
  }
  const r = Math.hypot(x, z);
  if (r > ARENA_BOUND) { x = (x / r) * ARENA_BOUND; z = (z / r) * ARENA_BOUND; }
  return { x, z };
}

/* ============================== audio ============================== */
let actx = null;
function ensureAudio() {
  try {
    if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === 'suspended') actx.resume();
  } catch (e) {}
}
function blip(freq0, freq1, dur, type, vol) {
  if (!actx || !SETTINGS.sound) return;
  const o = actx.createOscillator(), g = actx.createGain();
  o.type = type || 'sawtooth';
  o.frequency.setValueAtTime(freq0, actx.currentTime);
  o.frequency.exponentialRampToValueAtTime(Math.max(40, freq1), actx.currentTime + dur);
  g.gain.setValueAtTime(vol || 0.08, actx.currentTime);
  g.gain.exponentialRampToValueAtTime(0.0001, actx.currentTime + dur);
  o.connect(g); g.connect(actx.destination);
  o.start(); o.stop(actx.currentTime + dur + 0.02);
}
const sfx = {
  fire: () => blip(1400, 180, 0.11, 'sawtooth', 0.07),
  hit: () => { blip(1800, 500, 0.06, 'square', 0.09); setTimeout(() => blip(900, 300, 0.07, 'square', 0.06), 40); },
  hurt: () => blip(220, 60, 0.25, 'sawtooth', 0.1),
  reload: () => blip(300, 700, 0.12, 'triangle', 0.05),
  kill: () => { blip(700, 1400, 0.1, 'square', 0.08); setTimeout(() => blip(1400, 2100, 0.12, 'square', 0.06), 90); },
  start: () => { blip(500, 1000, 0.12, 'sine', 0.07); setTimeout(() => blip(900, 1600, 0.16, 'sine', 0.06), 130); },
};

/* ============================== three ============================== */
const canvas = $('gl');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(window.innerWidth, window.innerHeight, false);
renderer.setClearColor(0x000000, 0);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.15;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(76, window.innerWidth / window.innerHeight, 0.05, 400);
camera.position.set(0, EYE_Y, 0);
scene.add(camera);

const worldGroup = new THREE.Group();
worldGroup.position.set(0, 0, -ARENA_R);
scene.add(worldGroup);

scene.add(new THREE.AmbientLight(0x88bbff, 0.9));
const key = new THREE.PointLight(0x66eaff, 60, 40, 2); key.position.set(0, 7, 0); scene.add(key);
const rim = new THREE.PointLight(0xff3ba7, 35, 40, 2); rim.position.set(4, 3, 6); scene.add(rim);

/* ---- arena ---- */
function buildArena() {
  // floor
  const floorGeo = new THREE.CircleGeometry(ARENA_R + 0.8, 96);
  const floorMat = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
    uniforms: { uTime: { value: 0 } },
    vertexShader: `
      varying vec2 vP;
      void main(){ vP = position.xy; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }
    `,
    fragmentShader: `
      varying vec2 vP; uniform float uTime;
      void main(){
        float r = length(vP);
        float fade = smoothstep(6.0, 2.2, r) * 0.85 + 0.30;
        vec2 g = abs(fract(vP * 0.5) - 0.5);
        float line = max(smoothstep(0.46, 0.5, g.x), smoothstep(0.46, 0.5, g.y));
        float ring = smoothstep(0.06, 0.0, abs(r - 4.0)) + smoothstep(0.05, 0.0, abs(r - 2.0)) * 0.5;
        float pulse = 0.5 + 0.5 * sin(r * 2.2 - uTime * 2.0);
        vec3 col = mix(vec3(0.03,0.09,0.15), vec3(0.20,0.85,1.0), line * 0.65);
        col += vec3(0.35,0.95,1.0) * ring * 0.55;
        col += vec3(0.0,0.25,0.4) * pulse * 0.10 * smoothstep(4.6, 1.0, r);
        gl_FragColor = vec4(col, fade * 0.92);
      }
    `,
  });
  const floor = new THREE.Mesh(floorGeo, floorMat);
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = 0;
  worldGroup.add(floor);
  S.floorMat = floorMat;

  // arena edge: a soft glowing boundary ring on the floor
  const ringGeo = new THREE.RingGeometry(ARENA_R - 0.12, ARENA_R + 0.02, 96);
  const edge = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({
    color: 0x5ff0ff, transparent: true, opacity: 0.75, side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending, depthWrite: false,
  }));
  edge.rotation.x = -Math.PI / 2;
  edge.position.y = 0.02;
  worldGroup.add(edge);

  const haloGeo = new THREE.RingGeometry(ARENA_R + 0.02, ARENA_R + 0.55, 96);
  const halo = new THREE.Mesh(haloGeo, new THREE.MeshBasicMaterial({
    color: 0x1b8fa8, transparent: true, opacity: 0.22, side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending, depthWrite: false,
  }));
  halo.rotation.x = -Math.PI / 2;
  halo.position.y = 0.015;
  worldGroup.add(halo);

  // walls you can hide behind (solid, 2 m tall)
  for (const w of WALLS) {
    const len = Math.hypot(w.bx - w.ax, w.bz - w.az);
    const geo = new THREE.BoxGeometry(len, WALL_H, WALL_T);
    const mat = new THREE.MeshStandardMaterial({
      color: 0x0e2b3c, emissive: 0x0a4b5e, emissiveIntensity: 0.55,
      metalness: 0.2, roughness: 0.65, transparent: true, opacity: 0.94,
    });
    const m = new THREE.Mesh(geo, mat);
    m.position.set((w.ax + w.bx) / 2, WALL_H / 2, (w.az + w.bz) / 2);
    m.rotation.y = -Math.atan2(w.bz - w.az, w.bx - w.ax);
    worldGroup.add(m);
    const edge = new THREE.Mesh(
      new THREE.BoxGeometry(len, 0.05, WALL_T + 0.05),
      new THREE.MeshBasicMaterial({ color: 0x38f6ff, transparent: true, opacity: 0.75 })
    );
    edge.position.set((w.ax + w.bx) / 2, WALL_H, (w.az + w.bz) / 2);
    edge.rotation.y = m.rotation.y;
    worldGroup.add(edge);
  }

  // containment dome
  const dome = new THREE.Mesh(
    new THREE.SphereGeometry(ARENA_R + 1.6, 32, 18, 0, Math.PI * 2, 0, Math.PI * 0.62),
    new THREE.ShaderMaterial({
      transparent: true, side: THREE.BackSide, depthWrite: false, blending: THREE.AdditiveBlending,
      vertexShader: `varying vec3 vN; varying vec3 vP;
        void main(){ vN = normalize(normalMatrix * normal); vec4 mv = modelViewMatrix * vec4(position,1.0);
        vP = mv.xyz; gl_Position = projectionMatrix * mv; }`,
      fragmentShader: `varying vec3 vN; varying vec3 vP;
        void main(){ float f = pow(1.0 - abs(dot(normalize(vN), normalize(-vP))), 2.2);
        vec3 col = mix(vec3(0.05,0.35,0.55), vec3(0.35,0.95,1.0), f);
        gl_FragColor = vec4(col, f * 0.30 + 0.03); }`,
    })
  );
  dome.position.y = 0;
  worldGroup.add(dome);

  // floating dust
  const N = 220, pos = new Float32Array(N * 3);
  for (let i = 0; i < N; i++) {
    const a = Math.random() * Math.PI * 2, rr = Math.random() * (ARENA_R + 0.6);
    pos[i * 3] = Math.cos(a) * rr;
    pos[i * 3 + 1] = Math.random() * 4;
    pos[i * 3 + 2] = Math.sin(a) * rr;
  }
  const pg = new THREE.BufferGeometry();
  pg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const dust = new THREE.Points(pg, new THREE.PointsMaterial({
    color: 0x8fe8ff, size: 0.022, transparent: true, opacity: 0.45,
    blending: THREE.AdditiveBlending, depthWrite: false,
  }));
  worldGroup.add(dust);
  S.dust = dust;
}
buildArena();

/* ---- enemy avatar ---- */
function makeAvatar(colorHex) {
  const g = new THREE.Group();
  const glow = new THREE.MeshStandardMaterial({
    color: 0x1b0d14, emissive: colorHex, emissiveIntensity: 0.55, metalness: 0.45, roughness: 0.35,
  });
  const wire = new THREE.MeshBasicMaterial({ color: colorHex, wireframe: true, transparent: true, opacity: 0.85 });

  const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.26, 0.62, 4, 12), glow);
  torso.position.y = 1.05; g.add(torso);
  const torsoW = new THREE.Mesh(new THREE.CapsuleGeometry(0.28, 0.62, 2, 8), wire);
  torsoW.position.y = 1.05; g.add(torsoW);

  const head = new THREE.Mesh(new THREE.SphereGeometry(0.17, 14, 10), glow);
  head.position.y = 1.62; g.add(head);
  const visor = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.05, 0.05),
    new THREE.MeshBasicMaterial({ color: 0xffffff }));
  visor.position.set(0, 1.63, -0.15); g.add(visor);

  for (const sx of [-1, 1]) {
    const leg = new THREE.Mesh(new THREE.CapsuleGeometry(0.1, 0.6, 3, 8), glow);
    leg.position.set(sx * 0.13, 0.42, 0); g.add(leg);
    const arm = new THREE.Mesh(new THREE.CapsuleGeometry(0.08, 0.45, 3, 8), glow);
    arm.position.set(sx * 0.34, 1.1, 0); arm.rotation.z = sx * 0.25; g.add(arm);
  }

  const ring = new THREE.Mesh(new THREE.RingGeometry(0.34, 0.46, 24),
    new THREE.MeshBasicMaterial({ color: colorHex, transparent: true, opacity: 0.65, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, depthWrite: false }));
  ring.rotation.x = -Math.PI / 2; ring.position.y = 0.02; g.add(ring);

  const halo = new THREE.Mesh(new THREE.SphereGeometry(0.75, 16, 12),
    new THREE.MeshBasicMaterial({ color: colorHex, transparent: true, opacity: 0.03, blending: THREE.AdditiveBlending, depthWrite: false }));
  halo.position.y = 1.0; g.add(halo);

  ring.material.userData.keep = 0.6;   // floor ring stays readable even at point-blank
  const mats = [glow, wire, visor.material, ring.material, halo.material];
  for (const m of mats) { m.transparent = true; m.userData.baseOpacity = m.opacity === undefined ? 1 : m.opacity; }
  g.userData.mats = mats;
  return g;
}

function makeHpSprite() {
  const cv = document.createElement('canvas');
  cv.width = 256; cv.height = 64;
  const tex = new THREE.CanvasTexture(cv);
  const spr = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }));
  spr.scale.set(1.5, 0.375, 1);
  spr.userData = { cv, tex };
  return spr;
}

function drawHpSprite(spr, name, hp, maxHp) {
  const { cv, tex } = spr.userData;
  const c = cv.getContext('2d');
  c.clearRect(0, 0, 256, 64);
  c.font = 'bold 22px -apple-system,Segoe UI,Roboto,sans-serif';
  c.fillStyle = 'rgba(255,255,255,0.92)';
  c.textAlign = 'center';
  c.fillText(name.toUpperCase().slice(0, 12), 128, 22);
  c.fillStyle = 'rgba(0,0,0,0.55)';
  c.fillRect(28, 32, 200, 14);
  const w = Math.max(0, Math.min(1, hp / maxHp)) * 196;
  const grad = c.createLinearGradient(28, 0, 228, 0);
  grad.addColorStop(0, '#ff3ba7'); grad.addColorStop(1, '#ff8f5a');
  c.fillStyle = grad;
  c.fillRect(30, 34, w, 10);
  tex.needsUpdate = true;
}

const enemyViews = new Map(); // id -> {group, sprite, angle, shownHp, alive}
function ensureEnemy(id, name, colorHex) {
  let v = enemyViews.get(id);
  if (!v) {
    const group = makeAvatar(colorHex);
    const sprite = makeHpSprite();
    sprite.position.y = 2.15;
    group.add(sprite);
    worldGroup.add(group);
    v = { group, sprite, x: 0, z: 0, crouch: false, shownHp: -1, alive: true, name };
    enemyViews.set(id, v);
  }
  return v;
}
function clearEnemies() {
  for (const v of enemyViews.values()) worldGroup.remove(v.group);
  enemyViews.clear();
}

/* ---- weapon in view ---- */
const gunGroup = new THREE.Group();
camera.add(gunGroup);
const gunModel = new THREE.Group();
gunGroup.add(gunModel);
window.__gun = gunGroup; window.__gunModel = gunModel;
function buildGun() {
  const body  = new THREE.MeshStandardMaterial({ color: 0x2b3d47, metalness: 0.55, roughness: 0.45, emissive: 0x0b1c24, emissiveIntensity: 0.7 });
  const dark  = new THREE.MeshStandardMaterial({ color: 0x141f26, metalness: 0.5, roughness: 0.6, emissive: 0x060f14, emissiveIntensity: 0.6 });
  const accent= new THREE.MeshStandardMaterial({ color: 0x0a2a34, emissive: 0x2bb6d6, emissiveIntensity: 0.45, metalness: 0.5, roughness: 0.35 });
  const X = 0.115;
  const add = (geo, mat, x, y, z, rx) => { const m = new THREE.Mesh(geo, mat); m.position.set(x, y, z); if (rx) m.rotation.x = rx; gunModel.add(m); return m; };

  add(new THREE.BoxGeometry(0.070, 0.098, 0.26), body, X, -0.10, 0.00);        // receiver
  add(new THREE.BoxGeometry(0.054, 0.058, 0.20), dark, X, -0.098, -0.17);      // handguard
  add(new THREE.BoxGeometry(0.026, 0.014, 0.24), accent, X, -0.042, -0.04);    // top rail
  add(new THREE.BoxGeometry(0.010, 0.008, 0.20), accent, X, -0.062, -0.16);    // side glow
  add(new THREE.CylinderGeometry(0.015, 0.017, 0.30, 10), dark, X, -0.085, -0.30, Math.PI / 2);
  add(new THREE.BoxGeometry(0.042, 0.040, 0.05), dark, X, -0.085, -0.46);      // muzzle brake
  add(new THREE.BoxGeometry(0.044, 0.125, 0.058), body, X, -0.205, 0.055, 0.32); // grip
  add(new THREE.BoxGeometry(0.036, 0.095, 0.052), dark, X, -0.185, -0.035, 0.16); // magazine
  add(new THREE.BoxGeometry(0.050, 0.072, 0.13), body, X, -0.098, 0.19);       // stock
  add(new THREE.TorusGeometry(0.024, 0.005, 6, 14), accent, X, -0.038, -0.13); // front sight
  add(new THREE.TorusGeometry(0.012, 0.004, 6, 10), accent, X, -0.038, -0.02); // rear sight

  const muzzle = new THREE.Mesh(new THREE.SphereGeometry(0.045, 8, 6),
    new THREE.MeshBasicMaterial({ color: 0x9ffcff, transparent: true, opacity: 0 }));
  muzzle.position.set(X, -0.085, -0.52); gunModel.add(muzzle);
  S.muzzle = muzzle;

  gunGroup.rotation.y = 0.55;
  gunModel.position.set(0.08, -0.12, -0.30);
  gunModel.scale.setScalar(1.0);
  S.gunBasePos = gunGroup.position.clone();
}
buildGun();
if (location.hash === '#nogun') gunGroup.visible = false;

/* ---- effects ---- */
const beams = [];
function spawnBeam(a, b, colorHex, life) {
  const geo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(a.x, a.y, a.z), new THREE.Vector3(b.x, b.y, b.z)]);
  const mat = new THREE.LineBasicMaterial({ color: colorHex, transparent: true, opacity: 1, blending: THREE.AdditiveBlending, depthWrite: false });
  const line = new THREE.Line(geo, mat);
  worldGroup.add(line);
  beams.push({ line, mat, t: 0, life: life || 0.18 });
}
function updateBeams(dt) {
  for (let i = beams.length - 1; i >= 0; i--) {
    const b = beams[i];
    b.t += dt;
    b.mat.opacity = Math.max(0, 1 - b.t / b.life);
    if (b.t >= b.life) { worldGroup.remove(b.line); b.line.geometry.dispose(); b.mat.dispose(); beams.splice(i, 1); }
  }
}

const sparks = [];
function sparkAt(pt, colorHex) {
  const n = 10;
  const g = new THREE.BufferGeometry();
  const pos = new Float32Array(n * 3);
  const vel = [];
  for (let i = 0; i < n; i++) {
    pos[i * 3] = pt.x; pos[i * 3 + 1] = pt.y; pos[i * 3 + 2] = pt.z;
    vel.push(new THREE.Vector3((Math.random() - 0.5) * 3, Math.random() * 2.6, (Math.random() - 0.5) * 3));
  }
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const m = new THREE.Points(g, new THREE.PointsMaterial({ color: colorHex || 0x9ffcff, size: 0.09, transparent: true, opacity: 1, blending: THREE.AdditiveBlending, depthWrite: false }));
  worldGroup.add(m);
  sparks.push({ m, vel, t: 0, life: 0.45 });
}
function updateSparks(dt) {
  for (let i = sparks.length - 1; i >= 0; i--) {
    const s2 = sparks[i];
    s2.t += dt;
    const arr = s2.m.geometry.attributes.position.array;
    for (let j = 0; j < s2.vel.length; j++) {
      s2.vel[j].y -= 9 * dt;
      arr[j * 3] += s2.vel[j].x * dt;
      arr[j * 3 + 1] += s2.vel[j].y * dt;
      arr[j * 3 + 2] += s2.vel[j].z * dt;
    }
    s2.m.geometry.attributes.position.needsUpdate = true;
    s2.m.material.opacity = Math.max(0, 1 - s2.t / s2.life);
    if (s2.t >= s2.life) { worldGroup.remove(s2.m); s2.m.geometry.dispose(); s2.m.material.dispose(); sparks.splice(i, 1); }
  }
}

/* ============================== gyro ============================== */
const zee = new THREE.Vector3(0, 0, 1);
const eulerTmp = new THREE.Euler();
const q0tmp = new THREE.Quaternion();
const q1 = new THREE.Quaternion(-Math.sqrt(0.5), 0, 0, Math.sqrt(0.5));

function deviceQuat(out, alpha, beta, gamma, orient) {
  eulerTmp.set(beta, alpha, -gamma, 'YXZ');
  out.setFromEuler(eulerTmp);
  out.multiply(q1);
  out.multiply(q0tmp.setFromAxisAngle(zee, -orient));
}

function onOrientation(e) {
  if (e.alpha === null && e.beta === null && e.gamma === null) return;
  const orient = (screen.orientation && screen.orientation.angle) || window.orientation || 0;
  deviceQuat(S.deviceQ,
    THREE.MathUtils.degToRad(e.alpha || 0),
    THREE.MathUtils.degToRad(e.beta || 0),
    THREE.MathUtils.degToRad(e.gamma || 0),
    THREE.MathUtils.degToRad(orient));
  S.gyroOK = true;
  S.gyroSeen = performance.now();
}

function recenterAim() {
  S.qCal.copy(S.deviceQ);
  S.yawOff = 0; S.pitchOff = 0;
}

const qDelta = new THREE.Quaternion();
const eulDelta = new THREE.Euler();
function updateAim() {
  if (S.gyroOK && SETTINGS.gyro) {
    qDelta.copy(S.qCal).invert().multiply(S.deviceQ);
    eulDelta.setFromQuaternion(qDelta, 'YXZ');
    const gs = SETTINGS.gyroSens / 100;
    S.yaw = eulDelta.y * gs;
    S.pitch = eulDelta.x * gs * (SETTINGS.invert ? -1 : 1);
  } else if (!SETTINGS.gyro) {
    S.yaw = 0; S.pitch = 0;
  }
  let yaw = S.yaw + S.yawOff;
  let pitch = S.pitch + S.pitchOff;

  // recoil kick that settles back
  if (S.kick) {
    pitch += S.kick;
    S.kick *= 0.86;
    if (Math.abs(S.kick) < 0.0004) S.kick = 0;
  }

  const gunNow = GUNS[S.gun] || GUNS.viper;
  if (S.aiming && gunNow.scope) {
    const held = (performance.now() - (S.aimStart || performance.now())) / 1000;
    const moving = (S.move.x || S.move.y) ? 2.4 : 1;
    const amp = 0.0115 * Math.max(0.2, 1 - held / 1.5) * moving;
    const t = performance.now() / 1000;
    yaw += Math.sin(t * 1.9) * amp + Math.sin(t * 4.3) * amp * 0.35;
    pitch += Math.cos(t * 2.4) * amp * 0.8;
  }

  pitch = THREE.MathUtils.clamp(pitch, -1.35, 1.35);
  camera.rotation.set(pitch, yaw, 0, 'YXZ');
}

/* touch / mouse aim (always available as fine aim + fallback) */
let dragId = null, lastX = 0, lastY = 0;
function onPointerDown(e) {
  if (e.target.closest && (e.target.closest('button') || e.target.closest('#stick'))) return;
  dragId = e.pointerId; lastX = e.clientX; lastY = e.clientY;
}
function onPointerMove(e) {
  if (dragId !== e.pointerId) return;
  const dx = e.clientX - lastX, dy = e.clientY - lastY;
  lastX = e.clientX; lastY = e.clientY;
  const k = 0.0032 * (SETTINGS.lookSens / 100);
  S.yawOff -= dx * k;
  S.pitchOff -= dy * k * (SETTINGS.invert ? -1 : 1);
  S.pitchOff = THREE.MathUtils.clamp(S.pitchOff, -1.2, 1.2);
}
function onPointerUp(e) { if (dragId === e.pointerId) dragId = null; }
window.addEventListener('pointerdown', onPointerDown, { passive: true });
window.addEventListener('pointermove', onPointerMove, { passive: true });
window.addEventListener('pointerup', onPointerUp, { passive: true });
window.addEventListener('pointercancel', onPointerUp, { passive: true });

/* ============================== networking ============================== */
function wsURL() {
  return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host;
}

function connectAndJoin(opts) {
  if (S.ws) { try { S.ws.close(); } catch (e) {} }
  el.menuMsg.textContent = 'Connecting…';
  const ws = new WebSocket(wsURL());
  S.ws = ws;
  ws.onopen = () => {
    ws.send(JSON.stringify({ t: 'join', name: S.name, room: opts.room || '', create: !!opts.create, gun: S.gun }));
  };
  ws.onmessage = (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
    handleServer(m);
  };
  ws.onerror = () => { el.menuMsg.textContent = 'Cannot reach the game server.'; };
  ws.onclose = () => {
    if (S.phase === 'live' || S.phase === 'lobby' || S.phase === 'count') {
      addFeed('Connection lost');
      backToMenu('Connection lost. Rejoin with the same code.');
    }
  };
}

function handleServer(m) {
  switch (m.t) {
    case 'joined':
      S.myId = m.id; S.room = m.code; S.isHost = m.host;
      el.menu.classList.add('hidden');
      el.lobby.classList.remove('hidden');
      el.lobbyCode.textContent = m.code;
      el.lobbyMsg.textContent = '';
      S.phase = 'lobby';
      history.replaceState(null, '', '?r=' + m.code);
      break;
    case 'error':
      el.menuMsg.textContent = m.msg;
      el.lobbyMsg.textContent = m.msg;
      break;
    case 'state':
      applyState(m);
      break;
    case 'snap':
      applySnap(m);
      break;
    case 'event':
      handleEvent(m);
      break;
    case 'pong':
      S.clockSkew = m.now - m.ts;
      S.lastRtt = performance.now() - m.ts;
      break;
  }
}

function applyState(m) {
  S.players = m.players;
  S.endsAt = m.endsAt;
  S.killsToWin = m.killsToWin;
  const me = m.players.find(p => p.id === S.myId);
  if (me) {
    S.isHost = !!me.host;
    S.pos.x = me.x; S.pos.z = me.z;
    S.hp = me.hp;
    S.kills = me.kills;
    S.deaths = me.deaths;
    S.gun = me.gun;
  }

  // lobby list
  if (m.phase === 'lobby') {
    if (S.phase === 'over' || S.phase === 'count') {
      el.podium.classList.add('hidden');
      el.hud.classList.add('hidden');
      el.lobby.classList.remove('hidden');
      clearEnemies();
      S.phase = 'lobby';
    }
    el.lobbyPlayers.innerHTML = '';
    for (const p of m.players) {
      const d = document.createElement('div');
      d.className = 'pl';
      d.innerHTML = '<b>' + escapeHtml(p.name) + '</b><em>' + (p.host ? 'HOST' : 'READY') + '</em>';
      el.lobbyPlayers.appendChild(d);
    }
    el.startBtn.style.display = S.isHost ? '' : 'none';
    el.lobbyMsg.textContent = m.players.length < 2 ? 'Waiting for your friend to join with code ' + m.code + '…' : 'Both in. Start when ready.';
  }

  if (m.phase === 'live' && S.phase !== 'live' && S.phase !== 'count') beginLive();
  if (m.phase === 'over') showPodium(m);
  if (m.phase === 'lobby' && S.phase === 'over') { /* handled by rematch */ }
}

function applySnap(m) {
  const byId = new Map(S.players.map(p => [p.id, p]));
  S.players = m.players.map(np => Object.assign({}, byId.get(np.id) || {}, np));
  S.endsAt = m.endsAt;
  if (S.phase !== 'count') S.phase = m.phase === 'live' ? 'live' : S.phase;
  const me = m.players.find(p => p.id === S.myId);
  if (me) {
    // server correction: only snap when prediction drifted far (teleport / collision fix)
    if (typeof me.x === 'number') {
      const err = Math.hypot(me.x - S.pos.x, me.z - S.pos.z);
      if (err > 0.8) { S.pos.x = me.x; S.pos.z = me.z; }
    }
    S.hp = me.hp;
    S.kills = me.kills;
    S.deaths = me.deaths;
    if (!me.alive && !S.dead && S.phase === 'live') {
      S.dead = true;
      el.deadOverlay.classList.remove('hidden');
    }
    if (me.alive && S.dead) {
      S.dead = false;
      el.deadOverlay.classList.add('hidden');
      S.hp = me.hp;
    }
  }
  syncEnemies();
}

function syncEnemies() {
  const others = S.players.filter(p => p.id !== S.myId);
  const seen = new Set();
  others.forEach((p, i) => {
    seen.add(p.id);
    const v = ensureEnemy(p.id, p.name || 'TARGET', 0xff3ba7);
    if (p.name) v.name = p.name;
    v.x = p.x; v.z = p.z; v.crouch = !!p.crouch;
    v.alive = p.alive;
    v.hp = p.hp;
    v.group.visible = p.alive;
    if (v.shownHp !== p.hp) { drawHpSprite(v.sprite, p.name || v.name || 'TARGET', p.hp, 500); v.shownHp = p.hp; }
  });
  for (const id of [...enemyViews.keys()]) {
    if (!seen.has(id)) { worldGroup.remove(enemyViews.get(id).group); enemyViews.delete(id); }
  }
}

function handleEvent(m) {
  if (m.kind === 'start') {
    beginLive();
  } else if (m.kind === 'hit') {
    spawnBeam(m.beam[0], m.beam[1], 0x9ffcff, 0.2);
    sparkAt(m.beam[1], 0xff8fd0);
    if (m.by === S.myId) {
      sfx.hit(); flashHitmark(); addFeed((m.head ? 'HEADSHOT · ' : 'You tagged ') + m.targetName + '  -' + m.dmg);
    } else if (m.target === S.myId) {
      S.hp = m.hp;
      if (S.hp <= 0) S.dead = true;
      sfx.hurt(); flashDamage();
      if (navigator.vibrate) navigator.vibrate(80);
    }
  } else if (m.kind === 'shot') {
    spawnBeam(m.beam[0], m.beam[1], 0x66d9ff, 0.14);
    sparkAt(m.beam[1], 0x8fe8ff);
  } else if (m.kind === 'kill') {
    if (m.by === S.myId) {
      sfx.kill(); addFeed('TAGGED OUT: ' + m.victimName);
      const kc = document.getElementById('killconfirm');
      if (kc) { kc.classList.remove('hidden'); kc.style.animation = 'none'; void kc.offsetWidth; kc.style.animation = ''; setTimeout(() => kc.classList.add('hidden'), 900); }
    }
    else if (m.victim === S.myId) { addFeed('You were tagged by ' + m.byName); showTagCard(m.byName); }
  } else if (m.kind === 'respawn') {
    if (m.id === S.myId) {
      el.deadOverlay.classList.add('hidden'); S.dead = false;
      if (typeof m.x === 'number') { S.pos.x = m.x; S.pos.z = m.z; }
      recenterAim();
    }
  } else if (m.kind === 'over') {
    showPodium({ winner: m.winner, players: S.players });
  }
}

/* ============================== match flow ============================== */
function beginLive() {
  if (S.phase === 'live') return;
  S.phase = 'count';
  el.lobby.classList.add('hidden');
  el.podium.classList.add('hidden');
  el.hud.classList.remove('hidden');
  S.hp = 500; S.ammo = GUNS[S.gun].mag; S.dead = false;
  S.solo = false;
  el.phaseChip.textContent = 'LIVE';
  el.deadOverlay.classList.add('hidden');
  clearEnemies();
  syncEnemies();

  let n = 3;
  el.countdown.classList.remove('hidden');
  el.countdown.innerHTML = '<span>3</span>';
  sfx.start();
  const iv = setInterval(() => {
    n--;
    if (n > 0) { el.countdown.innerHTML = '<span>' + n + '</span>'; }
    else {
      clearInterval(iv);
      el.countdown.classList.add('hidden');
      recenterAim();
      S.yawOff = Math.atan2(S.pos.x, S.pos.z) - S.yaw;   // look at the middle of the arena
      S.pitchOff = 0;
      S.phase = 'live';
      addFeed('GO — turn to find your target');
    }
  }, 900);
}

function showPodium(m) {
  S.phase = 'over';
  el.podium.classList.remove('hidden');
  el.hud.classList.add('hidden');
  const players = m.players && m.players.length ? m.players : S.players;
  const sorted = [...players].sort((a, b) => b.kills - a.kills);
  const iWon = sorted.length && sorted[0].id === S.myId;
  el.podTitle.textContent = iWon ? 'VICTORY' : (sorted.length ? 'TAGGED OUT' : 'MATCH OVER');
  el.podList.innerHTML = '';
  for (const p of sorted) {
    const d = document.createElement('div');
    d.className = 'podrow' + (p.id === (m.winner || (sorted[0] && sorted[0].id)) ? ' win' : '');
    d.innerHTML = '<b>' + escapeHtml(p.name) + (p.id === S.myId ? ' (you)' : '') + '</b><span>' + p.kills + ' tags</span>';
    el.podList.appendChild(d);
  }
  if (S.isHost) el.againBtn.classList.remove('hidden'); else el.againBtn.classList.add('hidden');
}

function backToMenu(msg) {
  S.phase = 'menu';
  S.solo = false; S.aiming = false; camera.fov = 76; camera.updateProjectionMatrix();
  el.phaseChip.textContent = 'LIVE';
  el.crosshair.classList.remove('zoomed');
  el.crosshair.style.opacity = '1';
  el.aimBtn.classList.remove('on');
  const sc = document.getElementById('scope'); if (sc) sc.classList.add('hidden');
  el.hud.classList.add('hidden');
  el.lobby.classList.add('hidden');
  el.podium.classList.add('hidden');
  el.countdown.classList.add('hidden');
  el.menu.classList.remove('hidden');
  clearEnemies();
  if (msg) el.menuMsg.textContent = msg;
  history.replaceState(null, '', location.pathname);
  if (S.ws) { try { S.ws.close(); } catch (e) {} S.ws = null; }
}

/* ============================== firing ============================== */
const aimDir = new THREE.Vector3();

function fire() {
  if (S.phase !== 'live' || S.portrait || editMode) return;
  if (S.solo) return soloFire();
  const gun = GUNS[S.gun] || GUNS.viper;
  const now = performance.now();
  if (now - S.lastFire < gun.rof) return;
  if (S.ammo <= 0) return;
  S.lastFire = now;
  S.ammo--;
  sfx.fire();
  if (navigator.vibrate) navigator.vibrate(10);
  recoil();
  S.kick = (S.kick || 0) + (gun.scope ? 0.05 : gun.pellets ? 0.045 : 0.016);
  if (gun.scope && S.aiming) S.aimStart = performance.now();

  camera.getWorldDirection(aimDir);
  if (S.ws && S.ws.readyState === 1) {
    S.ws.send(JSON.stringify({ t: 'fire', dx: aimDir.x, dy: aimDir.y, dz: aimDir.z }));
    if (predictHit(aimDir)) { flashHitmark(); sfx.hit(); }
  }
  if (S.ammo <= 0) startReload();
}

/* local guess only: does the ray pass through an enemy body right now? */
function predictHit(dir) {
  const ox = S.pos.x, oz = S.pos.z;
  for (const v of enemyViews.values()) {
    if (!v.alive) continue;
    const ex = v.x - ox, ez = v.z - oz;
    const along = ex * dir.x + ez * dir.z;
    if (along <= 0.3) continue;
    if (losBlocked(ox, oz, v.x, v.z)) continue;
    const px = ox + dir.x * along, pz = oz + dir.z * along;
    const miss = Math.hypot(px - v.x, pz - v.z);
    if (miss > 0.30) continue;                 // match the server: the drawn torso is ~0.28 wide
    const y = S.eyeY + dir.y * along;
    if (y < 0 || y > (v.crouch ? 1.15 : 1.85)) continue;
    // the arena boundary is a wall: nothing past it counts
    const exA = dir.x * dir.x + dir.z * dir.z;
    if (exA > 1e-6) {
      const bx = 2 * (ox * dir.x + oz * dir.z), cx = ox * ox + oz * oz - ARENA_R * ARENA_R;
      const disc = bx * bx - 4 * exA * cx;
      if (disc > 0) {
        const tExit = (-bx + Math.sqrt(disc)) / (2 * exA);
        if (tExit > 0 && tExit < along) continue;
      }
    }
    for (const c of COVER) {
      const t = Math.max(0, Math.min(1, ((c.x - ox) * (v.x - ox) + (c.z - oz) * (v.z - oz)) / Math.max(1, ex * ex + ez * ez)));
      const cx = ox + (v.x - ox) * t, cz = oz + (v.z - oz) * t;
      if (Math.hypot(cx - c.x, cz - c.z) < c.r) return false;
    }
    return true;
  }
  return false;
}

function startReload() {
  if (S.reloading) return;
  const gun = GUNS[S.gun] || GUNS.viper;
  S.reloading = true;
  sfx.reload();
  S.reloadEnd = performance.now() + gun.reload;
}

function recoil() {
  S.recoil = 1;
  if (S.muzzle) { S.muzzle.material.opacity = 1; S.muzzle.scale.setScalar(1.6); }
}

/* ============================== solo mode ============================== */
const drones = [];
const DRONE_TYPES = {
  rusher: { hp: 60,  speed: 2.7, color: 0xff3ba7, size: 0.24, keep: 1.0,  rof: 1.7, dmg: 14 },
  sniper: { hp: 100, speed: 0.9, color: 0x38f6ff, size: 0.30, keep: 10.0, rof: 2.6, dmg: 9 },
  tank:   { hp: 220, speed: 0.55, color: 0xffa53b, size: 0.44, keep: 5.0, rof: 3.2, dmg: 22 },
};
function startSolo() {
  S.solo = true;
  S.phase = 'live';
  S.soloScore = 0; S.soloHp = 500; S.soloWave = 1;
  el.menu.classList.add('hidden');
  el.hud.classList.remove('hidden');
  el.score.textContent = '0';
  el.phaseChip.textContent = 'SOLO';
  clearEnemies();
  recenterAim();
  spawnWave();
  addFeed('Solo: drones incoming');
  sfx.start();
}
function spawnWave() {
  const n = 2 + S.soloWave;
  for (let i = 0; i < n; i++) {
    const w = S.soloWave;
    let type = 'rusher';
    if (w >= 2 && i % 3 === 1) type = 'sniper';
    if (w >= 3 && i % 4 === 3) type = 'tank';
    const T = DRONE_TYPES[type];
    const geo = new THREE.OctahedronGeometry(T.size, 0);
    const mat = new THREE.MeshStandardMaterial({ color: 0x14060a, emissive: T.color, emissiveIntensity: 2.0, metalness: 0.5, roughness: 0.3 });
    const m = new THREE.Mesh(geo, mat);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(T.size * 1.6, 0.02, 6, 20),
      new THREE.MeshBasicMaterial({ color: T.color, transparent: true, opacity: 0.8, blending: THREE.AdditiveBlending }));
    m.add(ring);
    const armMat = new THREE.MeshStandardMaterial({ color: 0x1a0a12, emissive: T.color, emissiveIntensity: 0.7, metalness: 0.5, roughness: 0.5 });
    for (let k = 0; k < 2; k++) {
      const arm = new THREE.Mesh(new THREE.BoxGeometry(T.size * 2.4, 0.02, 0.02), armMat);
      arm.rotation.z = k ? 0.7 : -0.7; arm.rotation.y = 0.4;
      m.add(arm);
      const pod = new THREE.Mesh(new THREE.SphereGeometry(T.size * 0.26, 8, 6), armMat);
      pod.position.set(k ? T.size * 0.9 : -T.size * 0.9, T.size * 0.5, 0);
      m.add(pod);
    }
    const a = Math.random() * Math.PI * 2;
    const rr = 2.2 + Math.random() * 1.6;
    m.position.set(Math.cos(a) * rr, 1.0 + Math.random() * 1.6, Math.sin(a) * rr);
    m.userData = { hp: T.hp, maxHp: T.hp, type, T, phase: Math.random() * 6, speed: T.speed };
    worldGroup.add(m);
    drones.push(m);
  }
}
function soloFire() {
  const now = performance.now();
  const gun = GUNS[S.gun] || GUNS.viper;
  if (now - S.lastFire < gun.rof) return;
  if (S.ammo <= 0) return;
  S.lastFire = now;
  S.ammo--;
  sfx.fire(); recoil();
  camera.getWorldDirection(aimDir);
  // raycast drones in local space (drones are inside worldGroup, so use world matrices)
  const ray = new THREE.Ray(camera.getWorldPosition(new THREE.Vector3()), aimDir.clone());
  let best = null, bestD = 60;
  const tmp = new THREE.Vector3();
  for (const d of drones) {
    d.getWorldPosition(tmp);
    const dist = ray.distanceToPoint(tmp);
    const along = tmp.clone().sub(ray.origin).dot(ray.direction);
    if (dist < 0.75 && along > 0 && along < bestD) { best = d; bestD = along; }
  }
  const origin = new THREE.Vector3(0, EYE_Y, 0);
  const end = best ? best.getWorldPosition(new THREE.Vector3()) : camera.getWorldPosition(new THREE.Vector3()).add(aimDir.clone().multiplyScalar(40));
  // convert to world coords for the beam group (worldGroup inverse)
  const inv = new THREE.Matrix4().copy(worldGroup.matrixWorld).invert();
  const a = origin.clone().applyMatrix4(inv);
  const b = end.clone().applyMatrix4(inv);
  spawnBeam(a, b, 0x9ffcff, 0.16);
  if (best) {
    best.userData.hp -= 100;
    best.userData.flash = 0.12;
    sfx.hit(); flashHitmark();
    if (best.userData.hp <= 0) {
      worldGroup.remove(best);
      drones.splice(drones.indexOf(best), 1);
      S.soloScore++;
      el.score.textContent = S.soloScore;
      sfx.kill();
      if (drones.length === 0) { S.soloWave++; spawnWave(); addFeed('Wave ' + S.soloWave); }
    }
  }
  if (S.ammo <= 0) startReload();
}

function showTagCard(byName) {
  const card = document.getElementById('tagcard');
  if (!card) return;
  const gun = GUNS[S.gun] || GUNS.viper;
  card.querySelector('.tc-who').textContent = (byName || 'PLAYER').toUpperCase();
  card.querySelector('.tc-gun').textContent = 'WITH ' + gun.name;
  card.querySelector('.tc-stats').innerHTML =
    '<div><b>' + S.kills + '</b>TAGS</div>' +
    '<div><b>' + (S.deaths + 1) + '</b>DOWN</div>' +
    '<div><b>' + Math.round(S.hp <= 0 ? 0 : S.hp) + '</b>HP</div>';
  card.classList.remove('hidden');
  card.style.animation = 'none'; void card.offsetWidth; card.style.animation = '';
  setTimeout(() => card.classList.add('hidden'), 2000);
}

/* ============================== HUD ============================== */
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function addFeed(text) {
  const d = document.createElement('div');
  d.textContent = text;
  el.killfeed.appendChild(d);
  setTimeout(() => { d.style.opacity = '0'; d.style.transition = 'opacity .4s'; }, 2600);
  setTimeout(() => d.remove(), 3200);
  while (el.killfeed.children.length > 4) el.killfeed.firstChild.remove();
}
function flashHitmark() {
  el.hitmark.classList.remove('on');
  void el.hitmark.offsetWidth;
  el.hitmark.classList.add('on');
}
function flashDamage() {
  el.dmgflash.classList.add('on');
  setTimeout(() => el.dmgflash.classList.remove('on'), 90);
}

function updateHud(now) {
  if (S.phase !== 'live' && S.phase !== 'over') return;
  const hp = S.solo ? S.soloHp : S.hp;
  const pct = Math.max(0, Math.min(100, (hp / 500) * 100));
  el.hpbar.querySelector('i').style.width = pct + '%';
  el.hpbar.classList.toggle('low', pct < 35);
  el.hptext.textContent = Math.round(hp);

  if (S.reloading) {
    if (now >= S.reloadEnd) { S.reloading = false; S.ammo = GUNS[S.gun].mag; el.ammo.classList.remove('reloading'); }
    else { el.ammo.textContent = 'RELOAD'; el.ammo.classList.add('reloading'); }
  } else {
    el.ammo.classList.remove('reloading');
    el.ammo.textContent = S.ammo;
  }

  if (S.solo) {
    el.timer.textContent = 'W' + S.soloWave;
    return;
  }
  const left = Math.max(0, S.endsAt - (Date.now() + S.clockSkew));
  const mm = Math.floor(left / 60000), ss = Math.floor((left % 60000) / 1000);
  el.timer.textContent = mm + ':' + String(ss).padStart(2, '0');
  const others = S.players.filter(p => p.id !== S.myId);
  const best = others.reduce((a, b) => Math.max(a, b.kills), 0);
  el.score.textContent = S.kills + ' : ' + best;
}

/* ============================== main loop ============================== */
let lastT = performance.now();
let poseTimer = 0;

function frame() {
  requestAnimationFrame(frame);
  const now = performance.now();
  let dt = (now - lastT) / 1000;
  lastT = now;
  dt = Math.min(dt, 0.1);

  updateAim();

  // walk: thumbstick + keyboard, camera-relative, with collision and bounds
  if ((S.phase === 'live' || S.phase === 'solo') && !S.portrait) {
    let mx = S.move.x, my = S.move.y;
    S.btnMag = 0;
    if (!mx && !my && S.btnMove) {
      my = S.btnMove;
      S.btnSprint = performance.now() - walkStart > 650;
      S.btnMag = S.btnSprint ? 1 : 0.7;
    }
    const k = S.keys;
    if (k['w'] || k['arrowup']) my = 1;
    if (k['s'] || k['arrowdown']) my = -1;
    if (k['a'] || k['arrowleft']) mx = -1;
    if (k['d'] || k['arrowright']) mx = 1;
    if (mx || my) {
      const yaw = camera.rotation.y;
      const fwdX = -Math.sin(yaw), fwdZ = -Math.cos(yaw);
      const rightX = Math.cos(yaw), rightZ = -Math.sin(yaw);
      let dx = fwdX * my + rightX * mx;
      let dz = fwdZ * my + rightZ * mx;
      const mag = S.btnMag || Math.min(1, Math.hypot(mx, my));
      const l = Math.hypot(dx, dz);
      if (l > 1) { dx /= l; dz /= l; }
      const sprint = S.crouch ? 0.45 : (mag > 0.85 ? 1.6 : 1);
      const adsSlow = S.aiming ? 0.55 : 1;
      const sp = 4.2 * sprint * adsSlow * dt;
      const np = resolveCollision(S.pos.x + dx * sp, S.pos.z + dz * sp);
      S.pos.x = np.x; S.pos.z = np.z;
    }
  }

  // eye height eases down when crouching
  const targetEye = S.crouch ? 0.95 : 1.5;
  S.eyeY += (targetEye - S.eyeY) * Math.min(1, dt * 10);
  camera.position.y = S.eyeY;

  // the arena is drawn around the player
  worldGroup.rotation.y = 0;
  worldGroup.position.set(-S.pos.x, 0, -S.pos.z);

  // enemies face the player
  for (const v of enemyViews.values()) {
    const camDist = Math.hypot(v.x - S.pos.x, v.z - S.pos.z);
    // close range: fade the body out instead of filling the view with a wall of pink
    let alpha = 1;
    if (camDist < 2.4) alpha = Math.max(0, (camDist - 0.95) / 1.45);
    for (const m of v.group.userData.mats) {
      const a = m.userData.keep ? Math.max(alpha, m.userData.keep) : alpha;
      m.opacity = m.userData.baseOpacity * a;
    }
    v.sprite.material.opacity = alpha;
    v.group.visible = v.alive && alpha > 0.02 && !losBlocked(S.pos.x, S.pos.z, v.x, v.z);
    v.group.position.set(v.x, 0, v.z);
    v.group.rotation.y = Math.atan2(S.pos.x - v.x, S.pos.z - v.z);
    const sy = v.crouch ? 0.62 : 1;
    v.group.scale.y += (sy - v.group.scale.y) * Math.min(1, dt * 8);
  }

  // drones: drift in on the player (player sits at group origin) and sting
  for (let i = drones.length - 1; i >= 0; i--) {
    const d = drones[i];
    d.userData.phase += dt * 1.6;
    d.position.y += Math.sin(d.userData.phase) * dt * 0.5;
    d.rotation.y += dt * 1.2;
    d.rotation.x += dt * 0.6;
    const dist = Math.hypot(d.position.x, d.position.z, d.position.y - 1.3);
    const T = d.userData.T || DRONE_TYPES.rusher;
    const keep = T.keep;
    if (dist > keep + 0.6) {
      const sp = d.userData.speed * dt;
      d.position.x -= (d.position.x / dist) * sp;
      d.position.z -= (d.position.z / dist) * sp;
      d.position.y -= ((d.position.y - 1.3) / dist) * sp * 0.5;
    } else if (dist < keep - 0.6) {
      const sp = d.userData.speed * dt;
      d.position.x += (d.position.x / dist) * sp;
      d.position.z += (d.position.z / dist) * sp;
    } else {
      const ang = Math.atan2(d.position.z, d.position.x) + dt * d.userData.speed * 0.5;
      d.position.x = Math.cos(ang) * dist;
      d.position.z = Math.sin(ang) * dist;
    }
    if (d.userData.flash > 0) {
      d.userData.flash -= dt;
      d.material.emissiveIntensity = 2.0 + d.userData.flash * 12;
    } else if (S.phase === 'live') {
      d.userData.cd = (d.userData.cd || 0) - dt;
      if (d.userData.cd <= 0 && dist < 16) {
        d.userData.cd = T.rof - Math.min(1.0, S.soloWave * 0.1);
        const a = d.getWorldPosition(new THREE.Vector3());
        const b = new THREE.Vector3(0, EYE_Y, 0);
        const inv2 = new THREE.Matrix4().copy(worldGroup.matrixWorld).invert();
        spawnBeam(a.clone().applyMatrix4(inv2), b.clone().applyMatrix4(inv2), 0xff5a9a, 0.16);
        S.soloHp = Math.max(0, S.soloHp - T.dmg);
        sfx.hurt(); flashDamage();
      }
    }
    if (false) {
      S.soloHp = Math.max(0, S.soloHp - 55);
      worldGroup.remove(d); drones.splice(i, 1);
      sfx.hurt(); flashDamage();
      if (navigator.vibrate) navigator.vibrate(45);
      if (S.soloHp <= 0) {
        S.phase = 'over';
        addFeed('Solo over — ' + S.soloScore + ' drones down');
        setTimeout(() => { drones.forEach(x => worldGroup.remove(x)); drones.length = 0; backToMenu('Solo score: ' + S.soloScore + ' drones down'); }, 900);
      }
    }
  }

  // recoil + muzzle
  if (S.recoil > 0) {
    S.recoil = Math.max(0, S.recoil - dt * 7);
    gunGroup.position.z = S.recoil * 0.06;
    gunGroup.rotation.x = S.recoil * 0.12;
  } else {
    gunGroup.position.z *= 0.85;
    gunGroup.rotation.x *= 0.85;
  }
  if (S.muzzle && S.muzzle.material.opacity > 0) {
    S.muzzle.material.opacity = Math.max(0, S.muzzle.material.opacity - dt * 12);
    S.muzzle.scale.multiplyScalar(1 - dt * 4);
  }

  // gun sway
  gunGroup.position.x = Math.sin(now / 900) * 0.006;
  gunGroup.position.y = Math.sin(now / 1300) * 0.005;

  if (S.floorMat) S.floorMat.uniforms.uTime.value = now / 1000;
  if (S.dust) S.dust.rotation.y += dt * 0.03;

  updateBeams(dt);
  updateSparks(dt);
  updateHud(now);

  // pose sync
  if (S.ws && S.ws.readyState === 1 && (S.phase === 'live' || S.phase === 'lobby')) {
    poseTimer += dt;
    if (poseTimer > 0.1) {
      poseTimer = 0;
      S.ws.send(JSON.stringify({ t: 'move', x: Math.round(S.pos.x * 100) / 100, z: Math.round(S.pos.z * 100) / 100, crouch: S.crouch }));
    }
  }

  renderer.render(scene, camera);
}

/* ============================== input ============================== */
function holdButton(btn, onDown, onUp) {
  const down = (e) => { e.preventDefault(); onDown(); };
  const up = (e) => { e.preventDefault(); onUp(); };
  btn.addEventListener('pointerdown', down);
  btn.addEventListener('pointerup', up);
  btn.addEventListener('pointercancel', up);
  btn.addEventListener('pointerleave', up);
}

el.fireBtn.addEventListener('pointerdown', (e) => { if (editMode) return; e.preventDefault(); ensureAudio(); fire(); });
function setAim(on) {
  const gun = GUNS[S.gun] || GUNS.viper;
  S.aiming = on;
  S.aimStart = performance.now();
  el.aimBtn.classList.toggle('on', on);
  el.crosshair.classList.toggle('zoomed', on);
  const scoped = on && !!gun.scope;
  const scopeEl = document.getElementById('scope');
  if (scopeEl) scopeEl.classList.toggle('hidden', !scoped);
  el.crosshair.style.opacity = scoped ? '0' : '1';
  camera.fov = scoped ? 20 : (on ? 38 : 76);
  camera.updateProjectionMatrix();
}
el.aimBtn.addEventListener('pointerdown', (e) => { if (editMode) return; e.preventDefault(); setAim(!S.aiming); });
const crouchBtn = document.getElementById('crouchBtn');
if (crouchBtn) crouchBtn.addEventListener('pointerdown', (e) => {
  if (editMode) return;
  e.preventDefault();
  S.crouch = !S.crouch;
  crouchBtn.classList.toggle('on', S.crouch);
});
/* thumbstick */
const stickEl = document.getElementById('stick');
const knobEl = document.getElementById('stickKnob');
let stickId = null;
function stickApply(e) {
  const r = stickEl.getBoundingClientRect();
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  let dx = e.clientX - cx, dy = e.clientY - cy;
  const max = r.width / 2 - 14;
  const d = Math.hypot(dx, dy);
  if (d > max) { dx = (dx / d) * max; dy = (dy / d) * max; }
  knobEl.style.transform = 'translate(' + dx.toFixed(1) + 'px,' + dy.toFixed(1) + 'px)';
  S.move.x = dx / max;
  S.move.y = -dy / max;
}
stickEl.addEventListener('pointerdown', (e) => {
  if (editMode) return;
  e.preventDefault(); e.stopPropagation();
  stickId = e.pointerId;
  try { stickEl.setPointerCapture(e.pointerId); } catch (_) {}
  stickApply(e);
});
stickEl.addEventListener('pointermove', (e) => {
  if (e.pointerId !== stickId) return;
  e.preventDefault(); e.stopPropagation();
  stickApply(e);
});
function stickEnd(e) {
  if (e.pointerId !== stickId) return;
  stickId = null;
  S.move.x = 0; S.move.y = 0;
  knobEl.style.transform = 'translate(0,0)';
}
stickEl.addEventListener('pointerup', stickEnd);
stickEl.addEventListener('pointercancel', stickEnd);
stickEl.addEventListener('lostpointercapture', stickEnd);

/* hold-to-walk button (third finger) */
const fwdBtn = document.getElementById('fwdBtn');
const backBtn = document.getElementById('backBtn');
let walkStart = 0;
function walkDown(dir, btn) {
  return (e) => {
    if (editMode) return;
    e.preventDefault(); e.stopPropagation();
    S.btnMove = dir;
    walkStart = performance.now();
    S.btnSprint = false;
    if (btn) btn.classList.add('on');
    try { btn && btn.setPointerCapture(e.pointerId); } catch (_) {}
  };
}
function walkUp(btn) {
  return (e) => {
    if (e) e.preventDefault();
    S.btnMove = 0; S.btnSprint = false; S.btnMag = 0;
    if (btn) btn.classList.remove('on');
  };
}
if (fwdBtn) {
  fwdBtn.addEventListener('pointerdown', walkDown(1, fwdBtn));
  fwdBtn.addEventListener('pointerup', walkUp(fwdBtn));
  fwdBtn.addEventListener('pointercancel', walkUp(fwdBtn));
  fwdBtn.addEventListener('lostpointercapture', walkUp(fwdBtn));
}
if (backBtn) {
  backBtn.addEventListener('pointerdown', walkDown(-1, backBtn));
  backBtn.addEventListener('pointerup', walkUp(backBtn));
  backBtn.addEventListener('pointercancel', walkUp(backBtn));
  backBtn.addEventListener('lostpointercapture', walkUp(backBtn));
}

/* keyboard fallback (desktop) */
window.addEventListener('keydown', (e) => {
  const k = e.key.toLowerCase();
  S.keys[k] = true;
  if (k === 'c') { S.crouch = !S.crouch; const b = document.getElementById('crouchBtn'); if (b) b.classList.toggle('on', S.crouch); }
});
window.addEventListener('keyup', (e) => { S.keys[e.key.toLowerCase()] = false; });
el.recenterBtn.addEventListener('click', () => { recenterAim(); addFeed('Aim centred'); });
el.leaveBtn.addEventListener('click', () => backToMenu());

/* menu */
function refreshGunPicker() {
  [...el.gunPicker.children].forEach(b => {
    const g = GUNS[b.dataset.gun];
    b.classList.toggle('sel', b.dataset.gun === S.gun);
    if (g) {
      b.innerHTML = '<b>' + g.name + '</b>' +
        '<em>' + g.cls + '</em>' +
        '<small>DMG ' + g.dmg + (g.pellets ? 'x' + g.pellets : '') + ' · ' + g.hits + ' hits</small>' +
        '<small>' + Math.round(60000 / g.rof) + '/min · ' + g.mag + ' rnd</small>';
    }
  });
}
[...el.gunPicker.children].forEach(b => b.addEventListener('click', () => {
  S.gun = b.dataset.gun;
  localStorage.setItem('lw.gun', S.gun);
  refreshGunPicker();
}));
refreshGunPicker();
el.nameInput.value = S.name;

function readName() {
  const v = (el.nameInput.value || '').trim().slice(0, 14) || 'PLAYER';
  S.name = v;
  localStorage.setItem('lw.name', v);
  return v;
}

async function askMotionPermission() {
  try {
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
      const r = await DeviceOrientationEvent.requestPermission();
      return r === 'granted';
    }
  } catch (e) {}
  return true;
}

el.createBtn.addEventListener('click', async () => {
  ensureAudio(); await askMotionPermission(); readName(); await lockLandscape(); await startCamera();
  connectAndJoin({ create: true });
});
el.joinBtn.addEventListener('click', async () => {
  ensureAudio(); await askMotionPermission(); readName(); await lockLandscape(); await startCamera();
  const code = (el.codeInput.value || '').trim().toUpperCase();
  if (code.length < 4) { el.menuMsg.textContent = 'Enter the 4-letter room code.'; return; }
  connectAndJoin({ room: code });
});
el.soloBtn.addEventListener('click', async () => {
  ensureAudio(); await askMotionPermission(); readName(); await lockLandscape(); await startCamera();
  startSolo();
});
el.startBtn.addEventListener('click', () => {
  if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify({ t: 'start' }));
});
el.copyBtn.addEventListener('click', async () => {
  const link = location.origin + '/?r=' + S.room;
  try {
    await navigator.clipboard.writeText(link);
    el.lobbyMsg.textContent = 'Link copied. Send it to your friend.';
  } catch (e) {
    el.lobbyMsg.textContent = link;
  }
});
el.againBtn.addEventListener('click', () => {
  el.podium.classList.add('hidden');
  el.lobby.classList.remove('hidden');
  if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify({ t: 'rematch' }));
});
el.podExit.addEventListener('click', () => backToMenu());

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight, false);
});

/* camera feed: requested from a user gesture, rear camera, graceful refusal */
let camStarted = false;
async function startCamera() {
  if (camStarted) return;
  camStarted = true;
  const bg = document.getElementById('fallback-bg');
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    if (bg) bg.style.display = 'block';
    cameraNotice('This browser cannot open the camera. The arena is drawn over a plain backdrop - you can still play.');
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    el.video.srcObject = stream;
    await el.video.play().catch(() => {});
    el.video.style.opacity = '1';
    if (bg) bg.style.display = 'none';
  } catch (err) {
    el.video.style.display = 'none';
    if (bg) bg.style.display = 'block';
    const denied = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
    cameraNotice(denied
      ? 'Camera is blocked. Playing on a plain backdrop - allow the camera in your browser settings (tap the padlock in the address bar) and reload to use your room as the view.'
      : 'Camera did not open. Playing on a plain backdrop - you can still play.');
  }
}
function cameraNotice(text) {
  const el2 = document.getElementById('camnotice');
  if (el2) { el2.textContent = text; el2.classList.remove('hidden'); setTimeout(() => el2.classList.add('hidden'), 9000); }
  addFeed(text.slice(0, 60));
}

window.addEventListener('deviceorientation', onOrientation, true);

/* test/debug hook */
window.__lw = {
  ping() { if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify({ t: 'ping', ts: performance.now() })); return true; },
  get rtt() { return S.lastRtt || null; },
  get hp() { return S.hp; },
  S, __enemyViews: enemyViews, get enemies() { return [...enemyViews.values()].map(v => ({ id: v.name, hp: v.hp, angle: v.angle, alive: v.alive })); },
  fire, camera, worldGroup, startSolo, beginLive,
  get aim() { const d = new THREE.Vector3(); camera.getWorldDirection(d); return { x: d.x, y: d.y, z: d.z }; },
  setAim(y, p) { S.yawOff = y; S.pitchOff = p; },
};

/* ---------------- HUD layout editor ---------------- */
const HUD_CTLS = ['fireBtn', 'aimBtn', 'crouchBtn', 'fwdBtn', 'backBtn', 'stick'];
const HUD_LABEL = { fireBtn: 'FIRE', aimBtn: 'AIM', crouchBtn: 'CROUCH', fwdBtn: 'WALK', backBtn: 'BACK', stick: 'STICK' };
let LAYOUT = {}, HUD_VIS = { ammo: true, hp: true, feed: true, hitmark: true, timer: true, crosshair: true };
let editMode = false, selCtl = null, drag = null;
try { LAYOUT = JSON.parse(localStorage.getItem('lw.hud') || '{}') || {}; } catch (e) { LAYOUT = {}; }
try { Object.assign(HUD_VIS, JSON.parse(localStorage.getItem('lw.hudvis') || '{}') || {}); } catch (e) {}

function saveHud() {
  try {
    localStorage.setItem('lw.hud', JSON.stringify(LAYOUT));
    localStorage.setItem('lw.hudvis', JSON.stringify(HUD_VIS));
  } catch (e) {}
}
function applyVisibility() {
  for (const k in HUD_VIS) el.hud.classList.toggle('hide-' + k, !HUD_VIS[k]);
}
const HUD_PARENT = new Map();
function snapshotParents() {
  if (HUD_PARENT.size) return;
  for (const id of HUD_CTLS) {
    const n = document.getElementById(id);
    if (n) HUD_PARENT.set(id, { parent: n.parentElement, next: n.nextElementSibling });
  }
}
function clampPct(id, L) {
  const n = document.getElementById(id);
  const w = (L && L.size) || (n && n.offsetWidth) || 60;
  const h = (L && L.size) || (n && n.offsetHeight) || 60;
  return {
    x: Math.max(0, Math.min(100 - w / innerWidth * 100, L.x)),
    y: Math.max(0, Math.min(100 - h / innerHeight * 100, L.y)),
  };
}
function applyOne(id, L) {
  const n = document.getElementById(id);
  if (!n || !L) return;
  snapshotParents();
  const rec = HUD_PARENT.get(id);
  if (rec && n.parentElement !== el.hud) el.hud.appendChild(n);
  const p = clampPct(id, L);
  n.style.position = 'absolute';
  n.style.left = p.x + '%'; n.style.top = p.y + '%';
  n.style.right = 'auto'; n.style.bottom = 'auto'; n.style.transform = 'none';
  n.style.pointerEvents = 'auto';
  if (L.size) { n.style.width = L.size + 'px'; n.style.height = L.size + 'px'; }
}
function restoreOne(id) {
  const n = document.getElementById(id);
  const rec = HUD_PARENT.get(id);
  if (!n || !rec) return;
  if (n.parentElement !== rec.parent) rec.parent.insertBefore(n, rec.next);
  n.style.left = ''; n.style.top = ''; n.style.right = ''; n.style.bottom = '';
  n.style.width = ''; n.style.height = ''; n.style.transform = ''; n.style.position = ''; n.style.pointerEvents = '';
}
function applyLayout() {
  snapshotParents();
  for (const id of HUD_CTLS) { if (LAYOUT[id]) applyOne(id, LAYOUT[id]); else restoreOne(id); }
  applyVisibility();
}
function markSel() {
  el.hud.classList.remove('sel-fire', 'sel-aim', 'sel-crouch', 'sel-fwd', 'sel-back', 'sel-stick');
  if (selCtl) el.hud.classList.add('sel-' + selCtl.replace('Btn', ''));
  const lbl = document.getElementById('heSel');
  if (lbl) lbl.textContent = selCtl ? HUD_LABEL[selCtl] + ' selected' : 'no control selected';
  const sl = document.getElementById('heSize');
  if (sl && selCtl && LAYOUT[selCtl] && LAYOUT[selCtl].size) sl.value = LAYOUT[selCtl].size;
}
function overlaps(id) {
  const a = document.getElementById(id).getBoundingClientRect();
  for (const other of HUD_CTLS) {
    if (other === id) continue;
    const n = document.getElementById(other);
    if (!n || !LAYOUT[other]) continue;
    const b = n.getBoundingClientRect();
    const pad = 6;
    if (a.left < b.right + pad && a.right + pad > b.left && a.top < b.bottom + pad && a.bottom + pad > b.top) return true;
  }
  return false;
}
function enterEdit() {
  editMode = true; selCtl = null;
  snapshotParents();
  el.hud.classList.remove('hidden');
  // measure in the normal layout, before edit positioning moves anything
  const seen = {};
  for (const id of HUD_CTLS) {
    const n = document.getElementById(id);
    if (!n) continue;
    const r = n.getBoundingClientRect();
    seen[id] = { x: r.left, y: r.top, w: r.width };
  }
  el.hud.classList.add('editing');
  document.getElementById('settings').classList.add('hidden');
  document.getElementById('hudEditor').classList.remove('hidden');
  for (const id of HUD_CTLS) {
    const n = document.getElementById(id);
    if (!n) continue;
    if (!LAYOUT[id]) {
      const m = seen[id];
      LAYOUT[id] = { x: +(m.x / innerWidth * 100).toFixed(1), y: +(m.y / innerHeight * 100).toFixed(1), size: Math.round(m.w) };
    }
    applyOne(id, LAYOUT[id]);
  }
  markSel(); updateChips();
}
function exitEdit() {
  editMode = false; selCtl = null; drag = null;
  saveHud();
  el.hud.classList.remove('editing', 'sel-fire', 'sel-aim', 'sel-crouch', 'sel-fwd', 'sel-back', 'sel-stick');
  document.getElementById('hudEditor').classList.add('hidden');
  if (S.phase === 'menu' || S.phase === 'lobby') el.hud.classList.add('hidden');
}
function updateChips() {
  document.querySelectorAll('#heVis .chip').forEach(c => c.classList.toggle('off', !HUD_VIS[c.dataset.vis]));
}
function bindHudEditor() {
  const openBtn = document.getElementById('hudEditBtn');
  if (openBtn) openBtn.addEventListener('click', enterEdit);
  const done = document.getElementById('heDone');
  if (done) done.addEventListener('click', exitEdit);
  const reset = document.getElementById('heReset');
  if (reset) reset.addEventListener('click', () => {
    LAYOUT = {}; HUD_VIS = { ammo: true, hp: true, feed: true, hitmark: true, timer: true, crosshair: true };
    for (const id of HUD_CTLS) restoreOne(id);
    saveHud(); applyVisibility(); updateChips(); markSel();
  });
  document.querySelectorAll('#heVis .chip').forEach(c => c.addEventListener('click', () => {
    HUD_VIS[c.dataset.vis] = !HUD_VIS[c.dataset.vis];
    applyVisibility(); updateChips(); saveHud();
  }));
  const size = document.getElementById('heSize');
  if (size) size.addEventListener('input', () => {
    if (!selCtl) return;
    LAYOUT[selCtl] = LAYOUT[selCtl] || {};
    LAYOUT[selCtl].size = +size.value;
    applyOne(selCtl, LAYOUT[selCtl]);
    saveHud();
  });

  for (const id of HUD_CTLS) {
    const n = document.getElementById(id);
    if (!n) continue;
    n.addEventListener('pointerdown', (e) => {
      if (!editMode) return;
      e.preventDefault(); e.stopPropagation();
      selCtl = id; markSel();
      const r = n.getBoundingClientRect();
      drag = { id, dx: e.clientX - r.left, dy: e.clientY - r.top, prev: Object.assign({}, LAYOUT[id]) };
      try { n.setPointerCapture(e.pointerId); } catch (_) {}
    }, true);
    n.addEventListener('pointermove', (e) => {
      if (!editMode || !drag || drag.id !== id) return;
      e.preventDefault(); e.stopPropagation();
      const w = n.offsetWidth, h = n.offsetHeight;
      const x = Math.max(0, Math.min(100 - w / innerWidth * 100, (e.clientX - drag.dx) / innerWidth * 100));
      const y = Math.max(0, Math.min(100 - h / innerHeight * 100, (e.clientY - drag.dy) / innerHeight * 100));
      LAYOUT[id] = Object.assign({}, LAYOUT[id], { x: +x.toFixed(1), y: +y.toFixed(1) });
      applyOne(id, LAYOUT[id]);
    }, true);
    n.addEventListener('pointerup', (e) => {
      if (!editMode || !drag || drag.id !== id) return;
      e.preventDefault(); e.stopPropagation();
      if (overlaps(id)) { LAYOUT[id] = drag.prev; applyOne(id, LAYOUT[id]); }
      else saveHud();
      drag = null;
    }, true);
  }
  applyLayout();
}

/* ---------------- settings ---------------- */
function syncSettingsUI() {
  const set = (id, on, textOn, textOff) => {
    const b = document.getElementById(id);
    if (!b) return;
    b.textContent = on ? textOn : textOff;
    b.classList.toggle('off', !on);
  };
  set('setGyro', SETTINGS.gyro, 'ON', 'OFF');
  set('setInvert', SETTINGS.invert, 'ON', 'OFF');
  set('setSound', SETTINGS.sound, 'ON', 'OFF');
  const g = document.getElementById('setGyroSens'); if (g) g.value = SETTINGS.gyroSens;
  const l = document.getElementById('setLookSens'); if (l) l.value = SETTINGS.lookSens;
}
function bindSettings() {
  const panel = document.getElementById('settings');
  const openBtn = document.getElementById('settingsBtn');
  const closeBtn = document.getElementById('settingsClose');
  if (openBtn) openBtn.addEventListener('click', () => { syncSettingsUI(); panel.classList.remove('hidden'); });
  if (closeBtn) closeBtn.addEventListener('click', () => { saveSettings(); panel.classList.add('hidden'); });
  const tg = (id, key) => {
    const b = document.getElementById(id);
    if (b) b.addEventListener('click', () => { SETTINGS[key] = !SETTINGS[key]; saveSettings(); syncSettingsUI(); });
  };
  tg('setGyro', 'gyro'); tg('setInvert', 'invert'); tg('setSound', 'sound');
  const gs = document.getElementById('setGyroSens');
  if (gs) gs.addEventListener('input', () => { SETTINGS.gyroSens = +gs.value; saveSettings(); });
  const ls = document.getElementById('setLookSens');
  if (ls) ls.addEventListener('input', () => { SETTINGS.lookSens = +ls.value; saveSettings(); });
  syncSettingsUI();
}
bindSettings();
bindHudEditor();
applyLayout();

async function lockLandscape() {
  try {
    if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
      await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
    }
  } catch (e) {}
  try {
    if (screen.orientation && screen.orientation.lock) await screen.orientation.lock('landscape');
  } catch (e) {}
  await new Promise(r => setTimeout(r, 350));
  updateOrientationHint();
}
window.addEventListener('pointerdown', lockLandscape, { once: true });

function updateOrientationHint() {
  const hint = document.getElementById('rotateHint');
  const portrait = window.innerHeight > window.innerWidth;
  S.portrait = portrait;
  const playing = S.phase === 'live' || S.phase === 'solo' || S.phase === 'count';
  if (hint) hint.classList.toggle('hidden', !(portrait && playing));
}
window.addEventListener('resize', updateOrientationHint);

/* boot */
(function boot() {
  document.getElementById('fallback-bg').style.display = 'block';
  frame();
  setInterval(updateOrientationHint, 700);
  const params = new URLSearchParams(location.search);
  const r = (params.get('r') || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
  if (r.length === 4) {
    el.codeInput.value = r;
    el.menuMsg.textContent = 'Room ' + r + ' — tap JOIN to enter.';
  }
  if (params.get('solo') === '1') { startSolo(); }
})();
