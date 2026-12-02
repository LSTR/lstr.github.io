import * as THREE from '../lib/three.module.min.js';
import { OrbitControls } from '../lib/OrbitControls.js';

/* ───────────── machine model (mm) ───────────── */
const LIM = { x: 600, y: 1800, z: 400 };
const TIP_TOP = 430;                       // tip height above the table when Z = 0
const SP = { travel: 200, slide: 100, home: 160 };
const PARK = { x: 0, y: 1500 };
// person lying face down, head at small Y: [x, y, centre height, rx, ry, rz] in mm
const BODY = [
  [300, 215, 78, 78, 100, 86],          // head
  [300, 345, 72, 52, 55, 54],           // neck
  [300, 560, 84, 178, 215, 100],        // upper back
  [300, 790, 74, 140, 150, 82],         // waist
  [300, 975, 76, 158, 150, 92],         // pelvis
  [212, 1235, 60, 78, 235, 68], [388, 1235, 60, 78, 235, 68],   // thighs
  [220, 1565, 48, 56, 205, 56], [380, 1565, 48, 56, 205, 56],   // calves
  [226, 1765, 34, 42, 72, 40], [374, 1765, 34, 42, 72, 40],     // feet
  [100, 545, 46, 44, 175, 46], [500, 545, 46, 44, 175, 46],     // upper arms
  [96, 800, 40, 40, 150, 40], [504, 800, 40, 40, 150, 40],      // forearms
];
function H(x, y) {
  let h = 0;
  for (const [cx, cy, cz, rx, ry, rz] of BODY) {
    const u = (x - cx) / rx, v = (y - cy) / ry, q = 1 - u * u - v * v;
    if (q > 0) h = Math.max(h, cz + rz * Math.sqrt(q));
  }
  return h;
}
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

const ZONES = [
  { name: 'R upper back', pts: [[215,455],[232,565],[222,680]] },
  { name: 'Lower back', pts: [[230,800],[300,815],[370,800]] },
  { name: 'L hamstring', pts: [[388,1120],[385,1240],[380,1360]] },
  { name: 'R calf', pts: [[220,1470],[222,1620]] },
].map((z, i) => ({ ...z, n: String(i + 1), on: true }));

const S = { x: 0, y: 0, z: 0, gun: false, homed: false, depth: 4, sim: 2, clock: 0, status: 'Idle', kind: '' };
const surfZ = (x, y) => clamp(TIP_TOP - H(x, y) + S.depth, 0, LIM.z);

/* ───────────── motion engine ───────────── */
class Cancel {}
let seg = null, token = 0;
const lastV = [0, 0, 0];
const hist = [];            // [simTime, vx, vy, vz]
function move(to, speed, ramp = 0.1) {
  return new Promise((res, rej) => {
    const f = { x: S.x, y: S.y, z: S.z };
    const t = { x: clamp(to.x ?? S.x, 0, LIM.x), y: clamp(to.y ?? S.y, 0, LIM.y), z: clamp(to.z ?? S.z, 0, LIM.z) };
    const dist = Math.hypot(t.x - f.x, t.y - f.y, t.z - f.z);
    if (dist < 0.5) { res(); return; }
    const cruise = dist / speed;
    let T, r;
    if (ramp <= 0) { T = cruise; r = 0; }
    else if (cruise < ramp) { T = 2 * Math.sqrt(cruise * ramp); r = 0.5; }
    else { T = cruise + ramp; r = ramp / T; }
    seg = { f, t, T, k: 0, r, res, rej };
  });
}
function trap(k, r) {                      // position fraction for a trapezoid velocity profile
  if (r <= 0) return k;
  const top = 1 / (1 - r);
  if (k < r) return 0.5 * top * k * k / r;
  if (k > 1 - r) return 1 - 0.5 * top * (1 - k) * (1 - k) / r;
  return top * (k - r / 2);
}
function tick(dt) {
  const sdt = dt * S.sim;
  S.clock += sdt;
  let vx = 0, vy = 0, vz = 0;
  if (seg) {
    const s = seg, ox = S.x, oy = S.y, oz = S.z;
    s.k = Math.min(1, s.k + sdt / s.T);
    const p = trap(s.k, s.r);
    S.x = s.f.x + (s.t.x - s.f.x) * p; S.y = s.f.y + (s.t.y - s.f.y) * p; S.z = s.f.z + (s.t.z - s.f.z) * p;
    vx = Math.abs(S.x - ox) / sdt; vy = Math.abs(S.y - oy) / sdt; vz = Math.abs(S.z - oz) / sdt;
    if (s.k >= 1) { if (s.r <= 0) { vx = lastV[0]; vy = lastV[1]; vz = lastV[2]; } seg = null; s.res(); }
  }
  lastV[0] = vx; lastV[1] = vy; lastV[2] = vz;
  hist.push([S.clock, vx, vy, vz]);
  while (hist.length && S.clock - hist[0][0] > 8) hist.shift();
}
function cancel() { if (seg) { const s = seg; seg = null; s.rej(new Cancel()); } }

/* ───────────── commands (what the "domain" layer decides) ───────────── */
const sleep = ms => new Promise(r => setTimeout(r, ms / S.sim));
function run(fn, label) {
  cancel();
  const my = ++token;
  return fn(my).catch(e => { if (!(e instanceof Cancel)) console.error(e); }).then(() => my);
}
async function homeAll() {
  setStatus('Homing', 'run'); phase(0);
  call('GantryReturnHome.run()', ['ui','vm','dom','port','drv']);
  S.gun = false;
  await move({ z: 0 }, SP.travel);
  await move({ x: 0, y: 0 }, SP.home);
  S.homed = true;
}
async function safeMove(X, Y) {
  phase(1); call('safeMove(target)', ['ui','vm','dom','port','drv']);
  setStatus('Moving', 'run');
  S.gun = false;
  await sleep(260);
  phase(2);
  await move({ z: 0 }, SP.travel);
  await move({ x: X, y: Y, z: 0 }, SP.travel);
  await move({ z: surfZ(X, Y) }, SP.slide);
  S.gun = true;
}
async function slideTo(X, Y) {
  X = clamp(X, 0, LIM.x); Y = clamp(Y, 0, LIM.y);
  const d = Math.hypot(X - S.x, Y - S.y), n = Math.max(1, Math.ceil(d / 20));
  const x0 = S.x, y0 = S.y;
  for (let i = 1; i <= n; i++) {
    const x = x0 + (X - x0) * i / n, y = y0 + (Y - y0) * i / n;
    await move({ x, y, z: surfZ(x, y) }, SP.slide, 0);
  }
}
async function slideArrow(dx, dy) {
  phase(1); call('slideAlong(direction)', ['ui','vm','dom','port','drv']);
  if (!S.gun) await safeMove(S.x, S.y);
  setStatus('Sliding', 'run'); phase(2);
  S.gun = true;
  await slideTo(S.x + dx * 60, S.y + dy * 60);
}
async function verify() {
  phase(3);
  call('knownPosition → X ' + S.x.toFixed(1) + ' Y ' + S.y.toFixed(1) + ' Z ' + S.z.toFixed(1), ['drv','port','dom','vm','ui'], true);
  await sleep(900);
}
function end(my, ok = 'Ready') {
  if (my !== token) return;
  setStatus(ok, 'ok'); phase(-1);
}

/* automated session */
let autoRunning = false;
async function automated(my) {
  autoRunning = true;
  const list = ZONES.filter(z => z.on);
  setProg(0); zoneStates();
  try {
    if (!S.homed) { await homeAll(); }
    for (let i = 0; i < list.length; i++) {
      const z = list[i];
      zoneStates(z.n);
      $('autoMsg').textContent = `${z.name} · ${i + 1} of ${list.length}`;
      setStatus(z.name, 'run');
      await safeMove(z.pts[0][0], z.pts[0][1]);
      phase(2); call('AutomatedRunner.nextZone()', ['dom','port','drv']);
      const t0 = S.clock, budget = zoneSec; let idx = 0, dir = 1;
      while (S.clock - t0 < budget) {
        idx += dir; if (idx >= z.pts.length) { dir = -1; idx = z.pts.length - 2; } if (idx < 0) { dir = 1; idx = 1; }
        const pt = z.pts[clamp(idx, 0, z.pts.length - 1)];
        await slideTo(pt[0], pt[1]);
        setProg((i + clamp((S.clock - t0) / budget, 0, 1)) / list.length);
      }
      zoneStates(null, z.n);
      await verify();
    }
    zoneStates(); setProg(1);
    $('autoMsg').textContent = 'Session complete.';
    S.gun = false;
    show('done'); $('doneMsg').textContent = 'Gun off, the arm is returning home.';
    await move({ z: 0 }, SP.travel);
    await homeAll(); await move({ x: PARK.x, y: PARK.y }, SP.travel);
    await sleep(500);
    show('menu');
  } finally { autoRunning = false; }
}

/* ───────────── UI ───────────── */
const $ = id => document.getElementById(id);
const layerEls = Object.fromEntries([...document.querySelectorAll('#layers .layer')].map(e => [e.dataset.l, e]));
let zoneSec = 6, screenName = 'welcome', msgTimer;
function phase() {}
function setStatus(t, kind) {
  S.status = t; S.kind = kind;
  { const e = $('appState'); e.textContent = t; e.className = 'state ' + kind; }
}
function say(t, ms = 0) { $('msg').textContent = t; clearTimeout(msgTimer); if (ms) msgTimer = setTimeout(() => { $('msg').textContent = ''; }, ms); }
const NS = 'http://www.w3.org/2000/svg';
const dgSvg = $('dg'), dgRoutes = [0, 1, 2].map(k => $('rt' + k));
let packets = 0;
function packet(up) {
  if (packets > 9) return;
  dgRoutes.forEach(p => {
    const c = document.createElementNS(NS, 'circle'); c.setAttribute('r', 5); c.setAttribute('class', 'pk ' + (up ? 'up' : 'dn')); dgSvg.appendChild(c);
    const L = p.getTotalLength(), t0 = performance.now(), D = 1100; packets++;
    (function step(now) {
      const k = Math.min(1, (now - t0) / D), pt = p.getPointAtLength((up ? 1 - k : k) * L);
      c.setAttribute('cx', pt.x); c.setAttribute('cy', pt.y);
      if (k < 1) requestAnimationFrame(step); else { c.remove(); packets--; }
    })(t0);
  });
}
let callSeq = 0;
async function call(text, order, up = false) {
  const my = ++callSeq;
  $('dgCall').textContent = (up ? '↑ ' : '↓ ') + text; packet(up);
  $('call').textContent = (up ? '↑ ' : '↓ ') + text;
  for (const k of order) {
    if (my !== callSeq) return;
    Object.values(layerEls).forEach(e => e.classList.remove('on', 'up'));
    layerEls[k].classList.add('on'); if (up) layerEls[k].classList.add('up');
    await new Promise(r => setTimeout(r, 140));
  }
  if (my === callSeq) setTimeout(() => { if (my === callSeq) Object.values(layerEls).forEach(e => e.classList.remove('on', 'up')); }, 350);
}
function show(name) {
  screenName = name;
  document.querySelectorAll('.pane').forEach(p => p.classList.toggle('on', p.dataset.pane === name));
  const needsHome = !S.homed && name !== 'welcome';
  $('banner').classList.toggle('on', needsHome);
  $('btnHome').style.display = needsHome ? '' : 'none';
  if (name === 'manual') say('Tap the surface to set a target.');
  if (name === 'menu') say('Choose a mode.');
  if (name === 'auto') say('Pick zones, then start.');
}

/* home flow */
$('btnStart').onclick = () => $('modal').classList.add('on');
$('mNo').onclick = () => $('modal').classList.remove('on');
$('mYes').onclick = async () => {
  $('modal').classList.remove('on');
  say('Homing…'); $('btnStart').disabled = true;
  const my = await run(homeAll);
  $('btnStart').disabled = false;
  if (my === token && S.homed) { await verify(); end(my); show('menu'); }
};
$('btnHome').onclick = async () => {
  say('Homing…');
  const my = await run(homeAll);
  if (my === token && S.homed) { await verify(); end(my); show(screenName); say('Homed. Ready.', 2500); }
};
document.querySelectorAll('[data-go]').forEach(b => b.onclick = () => { show(b.dataset.go); });
document.querySelectorAll('[data-back]').forEach(b => b.onclick = async () => {
  if (autoRunning) { say('Stop the session first.', 2500); return; }
  S.gun = false; show('menu');
  if (S.homed) { const my = await run(async () => { await move({ z: 0 }, SP.travel); }); end(my); }
});
$('btnPark').onclick = async () => {
  if (!S.homed) { say('Home the arm first.', 2500); return; }
  say('Parking…');
  const my = await run(async () => { setStatus('Parking', 'run'); S.gun = false; await move({ z: 0 }, SP.travel); await move({ x: PARK.x, y: PARK.y }, SP.travel); });
  end(my, 'Parked'); say('Parked. Session finished.', 4000);
};

/* stop */
$('btnStop').onclick = () => {
  const moving = !!seg || autoRunning;
  stopAutoplay();
  cancel(); token++; callSeq++;
  S.gun = false; autoRunning = false;
  zoneStates();
  if (!moving && S.homed === false) return;
  S.homed = false;
  setStatus('Stopped', 'bad'); phase(-1);
  call('stopImmediately() → position forgotten', ['ui','vm','dom','port','drv']);
  $('banner').classList.toggle('on', screenName !== 'welcome');
  $('btnHome').style.display = screenName !== 'welcome' ? '' : 'none';
  if (screenName === 'done') show('menu');
  say('Stopped. Home again before the next move.');
};

/* manual: map + arrows + depth */
function setupMap(wrapId, canvasId) {
  const cv = $(canvasId), c = cv.getContext('2d'), img = c.createImageData(60, 180);
  for (let j = 0; j < 180; j++) for (let i = 0; i < 60; i++) {
    const h = H((i + .5) * 10, (j + .5) * 10) / 230, o = (j * 60 + i) * 4;
    img.data[o] = 16 + h * 130; img.data[o+1] = 20 + h * 200; img.data[o+2] = 54 + h * 190; img.data[o+3] = 255;
  }
  c.putImageData(img, 0, 0);
}
setupMap('map', 'mapCanvas'); setupMap('map2', 'mapCanvas2');
const mapEl = $('map');
async function goSafe(X, Y) {
  if (!S.homed) { say('Home the arm first.', 2500); return; }
  const t = $('tgt'); t.style.display = 'block'; t.style.left = X / LIM.x * 100 + '%'; t.style.top = Y / LIM.y * 100 + '%';
  const my = await run(async () => { await safeMove(X, Y); await verify(); });
  if (my === token) { t.style.display = 'none'; end(my); }
}
mapEl.addEventListener('pointerdown', e => {
  const r = mapEl.getBoundingClientRect();
  goSafe(clamp((e.clientX - r.left) / r.width, 0, 1) * LIM.x, clamp((e.clientY - r.top) / r.height, 0, 1) * LIM.y);
});
async function arrow(dx, dy) {
  if (!S.homed) { say('Home the arm first.', 2500); return; }
  const my = await run(async () => { await slideArrow(dx, dy); await verify(); });
  end(my);
}
document.querySelectorAll('[data-arrow]').forEach(b => b.onclick = () => { const [dx, dy] = b.dataset.arrow.split(',').map(Number); arrow(dx, dy); });
addEventListener('keydown', e => {
  if (screenName !== 'manual') return;
  const m = { ArrowUp: [0,-1], ArrowDown: [0,1], ArrowLeft: [-1,0], ArrowRight: [1,0] }[e.key];
  if (m) { e.preventDefault(); arrow(...m); }
  if (e.key === 'Escape') $('btnStop').click();
});
function setDepth(d) {
  S.depth = clamp(d, 1, 12); $('depthVal').textContent = 'DEPTH ' + S.depth + ' MM';
  if (S.gun && !seg && S.homed) run(async () => { await move({ z: surfZ(S.x, S.y) }, SP.slide); });
  call('setPressure(' + S.depth + ' mm)', ['ui','vm','dom','port','drv']);
}
$('lighter').onclick = () => setDepth(S.depth - 1);
$('deeper').onclick = () => setDepth(S.depth + 1);

/* automated UI */
const chips = $('chips');
ZONES.forEach(z => {
  const b = document.createElement('button'); b.className = 'chip on'; b.textContent = z.name; b.setAttribute('aria-pressed', 'true');
  b.onclick = () => { if (autoRunning) return; z.on = !z.on; b.classList.toggle('on', z.on); b.setAttribute('aria-pressed', z.on); zoneStates(); };
  chips.appendChild(b);
});
const zoneEls = ZONES.map(z => {
  const d = document.createElement('div'); d.className = 'zone'; d.textContent = z.n;
  d.style.left = z.pts[0][0] / LIM.x * 100 + '%'; d.style.top = z.pts[0][1] / LIM.y * 100 + '%';
  $('map2').appendChild(d); return d;
});
const doneZones = new Set();
function zoneStates(active, done) {
  if (active === undefined && done === undefined) doneZones.clear();
  if (done) doneZones.add(done);
  ZONES.forEach((z, i) => {
    const e = zoneEls[i];
    e.classList.toggle('skip', !z.on);
    e.classList.toggle('act', z.n === active);
    e.classList.toggle('done', doneZones.has(z.n) && z.n !== active);
  });
}
function setProg(p) { $('prog').style.width = (p * 100).toFixed(1) + '%'; }
$('tMinus').onclick = () => { zoneSec = clamp(zoneSec - 2, 4, 30); $('tVal').textContent = zoneSec + ' S PER ZONE'; };
$('tPlus').onclick = () => { zoneSec = clamp(zoneSec + 2, 4, 30); $('tVal').textContent = zoneSec + ' S PER ZONE'; };
$('btnAuto').onclick = async () => {
  if (autoRunning) return;
  if (!ZONES.some(z => z.on)) { say('Select at least one zone.', 2500); return; }
  if (!S.homed) { say('Home the arm first.', 2500); return; }
  const my = await run(automated);
  if (my === token) end(my, 'Finished');
};
zoneStates();

/* simulation speed */
document.querySelectorAll('[data-sim]').forEach(b => b.onclick = () => {
  S.sim = +b.dataset.sim;
  document.querySelectorAll('[data-sim]').forEach(x => x.classList.toggle('sel', x === b));
});

/* ───────────── autoplay: the tablet drives itself ───────────── */
const auto = { on: false, id: 0 };
const wait = ms => new Promise(r => setTimeout(r, ms / Math.max(1, S.sim / 2)));
function tap(el) { el.classList.add('press'); setTimeout(() => el.classList.remove('press'), 280); }
function setAutoUI() {
  document.querySelector('.tablet').classList.toggle('auto', auto.on);
  $('autoLabel').textContent = auto.on ? 'Autoplay · recovery session' : 'Manual control';
  $('autoLabel').classList.toggle('off', !auto.on);
  $('autoBtn').textContent = auto.on ? 'Take control' : '▶ Replay automated demo';
}
function stopAutoplay() {
  if (!auto.on) return;
  auto.on = false; auto.id++; setAutoUI();
  cancel(); token++; callSeq++; autoRunning = false; S.gun = false; zoneStates();
}
async function autoplay() {
  const id = ++auto.id; auto.on = true; setAutoUI();
  const alive = () => auto.on && auto.id === id;
  while (alive()) {
    clearTrail(); zoneStates(); setProg(0);
    ZONES.forEach(z => { z.on = true; }); document.querySelectorAll('.chip').forEach(c => c.classList.add('on'));
    zoneSec = 6; $('tVal').textContent = '6 S PER ZONE';
    show('welcome'); say('Press Start.'); await wait(1400); if (!alive()) return;
    tap($('btnStart')); await wait(350); $('modal').classList.add('on'); await wait(1500); if (!alive()) return;
    tap($('mYes')); await wait(300); $('modal').classList.remove('on'); say('Homing…');
    const my = await run(homeAll); if (!alive()) return;
    await verify(); end(my); if (!alive()) return;
    show('menu'); await wait(1300); if (!alive()) return;
    tap(document.querySelector('[data-go="auto"]')); await wait(350); show('auto'); await wait(1400); if (!alive()) return;
    tap($('btnAuto')); await wait(300); if (!alive()) return;
    await $('btnAuto').onclick(); if (!alive()) return;
    await wait(2500);
  }
}
$('autoBtn').onclick = () => {
  if (auto.on) {
    stopAutoplay(); show('menu');
    if (S.homed) run(async () => { await move({ z: 0 }, SP.travel); }).then(my => end(my));
  } else { clearTrail(); autoplay(); }
};

/* ───────────── 3D scene ───────────── */
const view = $('view'), canvas = $('gl');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 120);
camera.position.set(8.6, 5.0, 4.4);
const controls = new OrbitControls(camera, canvas);
controls.target.set(0, 0.2, 0); controls.enableDamping = true; controls.maxPolarAngle = Math.PI * 0.49; controls.minDistance = 4; controls.maxDistance = 32;
controls.update();

scene.add(new THREE.HemisphereLight(0xcfd6ff, 0x20143a, 1.15));
const sun = new THREE.DirectionalLight(0xffffff, 1.7); sun.position.set(6, 14, 6); scene.add(sun);
const rim = new THREE.DirectionalLight(0x22d3ee, .8); rim.position.set(-9, 5, -9); scene.add(rim);

const W = new THREE.Group(); W.scale.setScalar(.5); scene.add(W);   // 1 unit = 100 mm inside W
const sx = X => X / 100 - 3, sz = Y => Y / 100 - 9;
const M = (c, o = {}) => new THREE.MeshStandardMaterial({ color: c, roughness: .55, metalness: .35, ...o });

/* massage table */
const padMat = M(0x23284f, { roughness: .75, metalness: .05 }), frameMat = M(0x3a3f6b);
const pad = new THREE.Mesh(new THREE.BoxGeometry(6.6, .5, 22), padMat); pad.position.set(0, -.27, -1); W.add(pad);
const padTop = new THREE.Mesh(new THREE.BoxGeometry(6.2, .06, 21.6), M(0x2f3566, { roughness: .8, metalness: 0 })); padTop.position.set(0, -.02, -1); W.add(padTop);
const under = new THREE.Mesh(new THREE.BoxGeometry(6.0, .25, 21), frameMat); under.position.set(0, -.68, -1); W.add(under);
for (const lx of [-2.8, 2.8]) for (const lz of [-10.2, 8.2]) { const leg = new THREE.Mesh(new THREE.BoxGeometry(.32, 3.1, .32), frameMat); leg.position.set(lx, -2.25, lz); W.add(leg); }
const cradle = new THREE.Mesh(new THREE.TorusGeometry(1.0, .17, 14, 40), M(0x4b5190)); cradle.rotation.x = Math.PI / 2; cradle.position.set(0, .1, sz(215)); W.add(cradle);

/* person lying face down: ellipsoids shared by the mesh and the height function */
const skin = M(0xd9ad94, { roughness: .6, metalness: 0 }), hairM = M(0x2a1d1a, { roughness: .8, metalness: 0 }), shorts = M(0x3b2f8f, { roughness: .7, metalness: .05 });
const ell = (e, mat, grow = 0) => {
  const m = new THREE.Mesh(new THREE.SphereGeometry(1, 44, 30), mat);
  m.position.set(sx(e[0]), e[2] / 100, sz(e[1]));
  m.scale.set((e[3] + grow) / 100, (e[5] + grow) / 100, (e[4] + grow) / 100);
  W.add(m); return m;
};
BODY.forEach(e => ell(e, skin));
{ const e = BODY[4]; ell([e[0], 1000, e[2], e[3], 112, e[5]], shorts, 5); }   // shorts over the pelvis and top of the thighs
ell([300, 215, 96, 79, 98, 88], hairM);                         // hair cap on the back of the head
for (const sgn of [-1, 1]) {                                    // ears
  const ear = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), skin);
  ear.position.set(sx(300 + sgn * 84), .9, sz(215)); ear.scale.set(.1, .26, .2); W.add(ear);
}
const grid = new THREE.GridHelper(80, 80, 0x2a2f5a, 0x161a36); grid.position.y = -3.7; W.add(grid);

/* gantry */
const steel = M(0x3a3f6b), steel2 = M(0x4b5190), accent = M(0x8b5cf6, { emissive: 0x3b1d8a, emissiveIntensity: .6 });
const RAILY = 5.6;
for (const sgn of [-1, 1]) {
  const rail = new THREE.Mesh(new THREE.BoxGeometry(.3, .3, 22.8), steel); rail.position.set(sgn * 3.75, RAILY, -1); W.add(rail);
  for (const zz of [-11.9, 9.9]) { const h = RAILY + 3.7, post = new THREE.Mesh(new THREE.BoxGeometry(.3, h, .3), steel); post.position.set(sgn * 3.75, -3.7 + h / 2, zz); W.add(post); }
}
const bridge = new THREE.Group(); W.add(bridge);
const beam = new THREE.Mesh(new THREE.BoxGeometry(7.6, .32, .45), steel2); beam.position.y = RAILY; bridge.add(beam);
for (const sgn of [-1, 1]) { const sh = new THREE.Mesh(new THREE.BoxGeometry(.5, .46, .6), accent); sh.position.set(sgn * 3.75, RAILY, 0); bridge.add(sh); }
const carriage = new THREE.Group(); bridge.add(carriage);
const cb = new THREE.Mesh(new THREE.BoxGeometry(.8, .5, .7), accent); cb.position.y = RAILY; carriage.add(cb);
const rod = new THREE.Mesh(new THREE.CylinderGeometry(.075, .075, 1, 16), M(0xcfd3ff, { metalness: .8, roughness: .25 })); carriage.add(rod);
const headMat = M(0x222640, { emissive: 0x22d3ee, emissiveIntensity: 0 });
const head = new THREE.Mesh(new THREE.SphereGeometry(.2, 24, 16), headMat); carriage.add(head);
const glow = new THREE.PointLight(0x22d3ee, 0, 4); carriage.add(glow);

/* markers */
function marker(c) { return new THREE.Mesh(new THREE.RingGeometry(.2, .28, 28).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: c, side: THREE.DoubleSide, transparent: true, opacity: .9 })); }
const homeMk = marker(0x34d399); homeMk.position.set(sx(0), .05, sz(0)); W.add(homeMk);
const parkMk = marker(0xfbbf24); parkMk.position.set(sx(PARK.x), .05, sz(PARK.y)); W.add(parkMk);

/* trail on the skin */
const TR = 2500, trailPos = new Float32Array(TR * 3);
const trailGeo = new THREE.BufferGeometry(); trailGeo.setAttribute('position', new THREE.BufferAttribute(trailPos, 3)); trailGeo.setDrawRange(0, 0);
W.add(new THREE.Line(trailGeo, new THREE.LineBasicMaterial({ color: 0x67e8f9 })));
let trailN = 0, lastTX = -1e9, lastTY = -1e9;
function trail() {
  if (!S.gun) return;
  if (Math.hypot(S.x - lastTX, S.y - lastTY) < 6) return;
  lastTX = S.x; lastTY = S.y;
  if (trailN >= TR) { trailPos.copyWithin(0, 3); trailN = TR - 1; }
  trailPos.set([sx(S.x), H(S.x, S.y) / 100 + .04, sz(S.y)], trailN * 3); trailN++;
  trailGeo.setDrawRange(0, trailN); trailGeo.attributes.position.needsUpdate = true;
}
function clearTrail() { trailN = 0; trailGeo.setDrawRange(0, 0); }

function applyGantry() {
  bridge.position.z = sz(S.y);
  carriage.position.x = sx(S.x);
  const tipY = (TIP_TOP - S.z) / 100;
  const top = RAILY - .25, len = Math.max(.01, top - tipY);
  rod.scale.y = len; rod.position.y = tipY + len / 2;
  head.position.y = tipY;
  headMat.emissiveIntensity = S.gun ? 1.6 : 0; glow.intensity = S.gun ? 1.4 : 0; glow.position.y = tipY + .3;
}

/* camera presets */
const PRE = { iso: [[8.6, 5.0, 4.4], [0, .2, 0]], top: [[0, 17, .01], [0, 0, 0]], side: [[17, 2.6, 0], [0, .5, 0]] };
let camAnim = null;
document.querySelectorAll('[data-cam]').forEach(b => b.onclick = () => {
  document.querySelectorAll('[data-cam]').forEach(x => x.classList.toggle('sel', x === b));
  const [p, t] = PRE[b.dataset.cam];
  camAnim = { t0: performance.now(), p0: camera.position.clone(), t0v: controls.target.clone(), p: new THREE.Vector3(...p), t: new THREE.Vector3(...t) };
});

/* resize */
function resize() {
  const w = view.clientWidth, h = view.clientHeight;
  renderer.setSize(w, h, false); camera.aspect = w / h;
  camera.fov = 40 * Math.max(1, 1.5 / camera.aspect);        // keep the whole table in view on tall panels
  camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(view); resize();

/* chart */
const ch = $('chart'), cx = ch.getContext('2d');
function drawChart() {
  const dpr = Math.min(devicePixelRatio, 2), w = ch.clientWidth, h = ch.clientHeight;
  if (ch.width !== w * dpr) { ch.width = w * dpr; ch.height = h * dpr; }
  cx.setTransform(dpr, 0, 0, dpr, 0, 0); cx.clearRect(0, 0, w, h);
  cx.strokeStyle = 'rgba(255,255,255,.08)'; cx.lineWidth = 1;
  for (const f of [0, .5, 1]) { const y = h - 4 - f * (h - 10); cx.beginPath(); cx.moveTo(0, y); cx.lineTo(w, y); cx.stroke(); }
  const cols = ['#a78bfa', '#22d3ee', '#fbbf24'], now = S.clock;
  for (let a = 0; a < 3; a++) {
    cx.beginPath(); cx.strokeStyle = cols[a]; cx.lineWidth = 1.6;
    hist.forEach((p, i) => { const x = w - (now - p[0]) / 8 * w, y = h - 4 - clamp(p[a + 1] / 240, 0, 1) * (h - 10); i ? cx.lineTo(x, y) : cx.moveTo(x, y); });
    cx.stroke();
  }
}

/* pressure sensor chart on the tablet (simulated reading: follows the depth setting, with the body's texture) */
const sens = [], sc = $('sensorChart'), scx = sc.getContext('2d'); let sval = 0;
function sensorStep() {
  const target = S.gun ? S.depth * 6.5 : 0;
  const wob = S.gun ? (Math.sin(S.clock * 5.3) * 1.6 + Math.sin(S.clock * 13.1) * .9 + (Math.random() - .5) * 1.4) : 0;
  sval += (target + wob - sval) * .35; if (sval < 0.05) sval = 0;
  sens.push([S.clock, sval]); while (sens.length && S.clock - sens[0][0] > 10) sens.shift();
  $('sensorVal').textContent = sval.toFixed(1) + ' N';
  const dpr = Math.min(devicePixelRatio, 2), w = sc.clientWidth, h = sc.clientHeight;
  if (!w) return;
  if (sc.width !== Math.round(w * dpr)) { sc.width = Math.round(w * dpr); sc.height = Math.round(h * dpr); }
  scx.setTransform(dpr, 0, 0, dpr, 0, 0); scx.clearRect(0, 0, w, h);
  scx.strokeStyle = 'rgba(255,255,255,.08)'; scx.lineWidth = 1;
  for (const f of [0, .5, 1]) { const y = h - 3 - f * (h - 8); scx.beginPath(); scx.moveTo(0, y); scx.lineTo(w, y); scx.stroke(); }
  const pts = sens.map(p => [w - (S.clock - p[0]) / 10 * w, h - 3 - clamp(p[1] / 90, 0, 1) * (h - 8)]);
  if (pts.length < 2) return;
  const g = scx.createLinearGradient(0, 0, 0, h); g.addColorStop(0, 'rgba(34,211,238,.35)'); g.addColorStop(1, 'rgba(34,211,238,0)');
  scx.beginPath(); pts.forEach((q, i) => i ? scx.lineTo(q[0], q[1]) : scx.moveTo(q[0], q[1]));
  scx.lineTo(pts[pts.length - 1][0], h); scx.lineTo(pts[0][0], h); scx.closePath(); scx.fillStyle = g; scx.fill();
  scx.beginPath(); pts.forEach((q, i) => i ? scx.lineTo(q[0], q[1]) : scx.moveTo(q[0], q[1]));
  scx.strokeStyle = '#22d3ee'; scx.lineWidth = 1.6; scx.stroke();
}
const paneAuto = document.querySelector('[data-pane="auto"]');

/* DOM readouts (throttled) */
let lastUI = 0;
function readouts(now) {
  if (now - lastUI < 70) return; lastUI = now;
  const x = S.x.toFixed(0), y = S.y.toFixed(0), z = S.z.toFixed(0);
  $('hudPos').textContent = `X ${x} · Y ${y} · Z ${z} mm`;
  $('appPos').innerHTML = `X <b>${x}</b> Y <b>${y}</b> Z <b>${z}</b>`;
  for (const id of ['dot', 'dot2']) { const d = $(id); d.style.left = S.x / LIM.x * 100 + '%'; d.style.top = S.y / LIM.y * 100 + '%'; d.classList.toggle('on', S.gun); }
  for (let a = 0; a < 3; a++) { const on = lastV[a] > 2; $('dgD' + a).classList.toggle('act', on); $('dgM' + a).classList.toggle('act', on); }
  paneAuto.classList.toggle('running', autoRunning);
  if (autoRunning) sensorStep();
  drawChart();
}

/* loop: only while visible */
let visible = true, last = performance.now();
new IntersectionObserver(e => { visible = e[0].isIntersecting; }, { threshold: 0 }).observe(view);
document.addEventListener('visibilitychange', () => { last = performance.now(); });
function frame(now) {
  requestAnimationFrame(frame);
  const dt = Math.min(.05, (now - last) / 1000); last = now;
  tick(dt);                                   // the machine keeps its time even off-screen
  if (document.hidden) return;
  readouts(now);
  if (!visible) return;
  if (camAnim) {
    const k = Math.min(1, (now - camAnim.t0) / 700), e = 1 - Math.pow(1 - k, 3);
    camera.position.lerpVectors(camAnim.p0, camAnim.p, e); controls.target.lerpVectors(camAnim.t0v, camAnim.t, e);
    if (k >= 1) camAnim = null;
  }
  trail(); applyGantry(); controls.update();
  renderer.render(scene, camera);
}
applyGantry(); requestAnimationFrame(frame);
phase(-1);
setTimeout(autoplay, 700);
