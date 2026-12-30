const $ = (id) => document.getElementById(id);
const canvas = $('map');
const ctx = canvas.getContext('2d');

/** Positions arrive 10 times per second. Drawing slightly in the past lets us move smoothly between two of them. */
const RENDER_DELAY_MS = 130;
/** Close code of the gateway when there is no room for another player. */
const WORLD_FULL = 4003;
/** Height of the world shown while following your own player. */
const FOLLOW_HEIGHT = 640;

let world = null;
let status = null;
let states = [];
let orbs = [];
let ws = null;
let myId = null;
let myName = null;
let wholeMap = false;

/* ---- connection ---- */

function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/play`);
  ws.onopen = () => {
    $('offline').hidden = true;
    states = [];
    // A gateway that was restarted counts from zero again.
    confirmed = 0;
    send({ t: 'watch' });
    if (myName) send({ t: 'join', name: myName });
  };
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.t === 'welcome') world = msg.world;
    else if (msg.t === 'joined') onJoined(msg.id);
    else if (msg.t === 'state') onState(msg);
    else if (msg.t === 'status') onStatus(msg);
  };
  ws.onclose = (event) => {
    if (event.code === WORLD_FULL) {
      // Go back to watching instead of asking again and again.
      myName = null;
      $('full').hidden = false;
    } else $('offline').hidden = false;
    myId = null;
    $('join').hidden = myName !== null;
    $('hint').hidden = true;
    setTimeout(connect, 1000);
  };
}

function send(msg) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function onJoined(id) {
  myId = id;
  lastInput = '';
  $('join').hidden = true;
  $('hint').hidden = false;
  canvas.focus();
  sendInput();
}

function onState(msg) {
  const players = new Map(msg.players.map(([id, name, x, y, score]) => [id, { name, x, y, score }]));
  states.push({ at: performance.now(), players });
  if (states.length > 5) states.shift();
  orbs = msg.orbs;
}

/* ---- side panel ---- */

/** Neighbouring numbers get very different hues, and a shard keeps its colour for life. */
const hue = (shard) => (Number(shard?.slice(1) ?? 0) * 137.5 + 170) % 360;

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function onStatus(msg) {
  status = msg;
  const live = msg.regions.filter((r) => r.live);
  $('summary').textContent = `${plural(msg.players, 'player')} on ${plural(live.length, 'server')}`;
  const full = msg.regions.length >= msg.limits.maxShards;
  $('activity').textContent = msg.activity ?? (full ? `All ${msg.limits.maxShards} servers are in use, no more splits` : '');
  $('rule').textContent =
    `A server splits above ${msg.limits.splitAt} players. Two neighbours merge at ${msg.limits.mergeAt} or fewer.`;

  const slider = $('bots');
  slider.max = msg.bots.max;
  // Round numbers are easier to pick, but every limit must be reachable.
  slider.step = msg.bots.max % 10 ? 1 : 10;
  // A status sent just before our order arrived must not undo it.
  if (!wanted && msg.bots.revision >= confirmed) {
    slider.value = msg.bots.count;
    $('botCount').textContent = msg.bots.count;
    $('gather').checked = msg.bots.gather !== null;
  }

  const rows = [...msg.regions]
    .sort((a, b) => Number(a.shard?.slice(1) ?? 1e9) - Number(b.shard?.slice(1) ?? 1e9))
    .map((region) => {
      const row = document.createElement('li');
      const swatch = document.createElement('i');
      swatch.style.background = region.live ? `hsl(${hue(region.shard)} 65% 55%)` : 'var(--line)';
      const name = document.createElement('span');
      name.textContent = region.container ?? 'starting…';
      const count = document.createElement('span');
      count.className = 'count';
      count.textContent = plural(region.players, 'player');
      const bar = document.createElement('div');
      bar.className = 'bar';
      const fill = document.createElement('b');
      fill.style.width = `${Math.min(100, (region.players / msg.limits.splitAt) * 100)}%`;
      fill.style.background = swatch.style.background;
      bar.append(fill);
      row.append(swatch, name, count, bar);
      if (region.stuck) {
        const note = document.createElement('span');
        note.className = 'stuck';
        note.textContent = 'Too small or too packed to split again';
        row.append(note);
      }
      return row;
    });
  $('shards').replaceChildren(...rows);

  $('events').replaceChildren(
    ...msg.events.slice(0, 20).map((event) => {
      const row = document.createElement('li');
      const time = document.createElement('time');
      time.textContent = new Date(event.at).toLocaleTimeString([], { hour12: false });
      row.append(time, event.text);
      return row;
    }),
  );
}

/** What the user chose and the gateway has not confirmed yet. Until then the controls ignore what the gateway says. */
let wanted = null;
/** Number the gateway gave to our last order. */
let confirmed = 0;
let ordering = false;
let orderTimer = 0;
function chooseBots() {
  $('botCount').textContent = $('bots').value;
  wanted = { count: Number($('bots').value), gather: $('gather').checked };
  clearTimeout(orderTimer);
  orderTimer = setTimeout(orderBots, 150);
}
async function orderBots() {
  // One request at a time, so the last choice is also the last to arrive.
  if (ordering) return;
  ordering = true;
  while (wanted) {
    const order = wanted;
    try {
      const res = await fetch('/api/bots', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(order),
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) confirmed = (await res.json()).revision;
      else console.warn('the gateway refused', order, await res.text());
    } catch {
      // Not reachable. The next status puts the controls back to what is really happening.
    }
    if (wanted === order) wanted = null;
  }
  ordering = false;
}
$('bots').addEventListener('input', chooseBots);
$('gather').addEventListener('change', chooseBots);

/* ---- playing ---- */

const KEYS = {
  KeyW: [0, -1], ArrowUp: [0, -1],
  KeyS: [0, 1], ArrowDown: [0, 1],
  KeyA: [-1, 0], ArrowLeft: [-1, 0],
  KeyD: [1, 0], ArrowRight: [1, 0],
};
const pressed = new Set();
let pointer = null;
let lastInput = '';

function sendInput() {
  if (!myId) return;
  let dx = 0;
  let dy = 0;
  for (const code of pressed) {
    dx += KEYS[code][0];
    dy += KEYS[code][1];
  }
  const me = pointer && states.at(-1)?.players.get(myId);
  if (me) {
    const view = mainView();
    dx = (pointer.x - view.x) / view.scale - me.x;
    dy = (pointer.y - view.y) / view.scale - me.y;
    if (Math.hypot(dx, dy) < 12) dx = dy = 0;
  }
  const length = Math.hypot(dx, dy) || 1;
  const msg = { t: 'input', dx: +(dx / length).toFixed(2), dy: +(dy / length).toFixed(2) };
  const text = JSON.stringify(msg);
  if (text === lastInput) return;
  lastInput = text;
  send(msg);
}

function toggleMap() {
  wholeMap = !wholeMap;
  $('zoom').setAttribute('aria-pressed', String(wholeMap));
  $('zoom').textContent = wholeMap ? 'Follow me (M)' : 'Whole map (M)';
}

addEventListener('keydown', (event) => {
  if (!myId || event.target instanceof HTMLInputElement || event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.code === 'KeyM' && !event.repeat) toggleMap();
  if (!KEYS[event.code]) return;
  event.preventDefault();
  pressed.add(event.code);
  sendInput();
});
addEventListener('keyup', (event) => {
  if (pressed.delete(event.code)) sendInput();
});
addEventListener('blur', () => {
  pressed.clear();
  pointer = null;
  sendInput();
});
const movePointer = (event) => {
  const box = canvas.getBoundingClientRect();
  pointer = { x: event.clientX - box.left, y: event.clientY - box.top };
};
canvas.addEventListener('pointerdown', (event) => {
  if (!myId) return;
  canvas.setPointerCapture(event.pointerId);
  movePointer(event);
});
canvas.addEventListener('pointermove', (event) => pointer && movePointer(event));
for (const type of ['pointerup', 'pointercancel']) {
  canvas.addEventListener(type, () => {
    pointer = null;
    sendInput();
  });
}
setInterval(() => pointer && sendInput(), 60);
$('zoom').addEventListener('click', () => {
  toggleMap();
  canvas.focus();
});
$('join').addEventListener('submit', (event) => {
  event.preventDefault();
  myName = $('name').value.trim() || 'Anonymous';
  $('full').hidden = true;
  send({ t: 'join', name: myName });
});

/* ---- drawing ---- */

function playersNow() {
  const at = performance.now() - RENDER_DELAY_MS;
  const next = states.find((s) => s.at >= at) ?? states.at(-1);
  if (!next) return new Map();
  const previous = states[states.indexOf(next) - 1];
  if (!previous) return next.players;
  const f = Math.min(1, Math.max(0, (at - previous.at) / (next.at - previous.at || 1)));
  const out = new Map();
  for (const [id, p] of next.players) {
    const q = previous.players.get(id) ?? p;
    out.set(id, { ...p, x: q.x + (p.x - q.x) * f, y: q.y + (p.y - q.y) * f });
  }
  return out;
}

/** Where the world's origin lands on the canvas, and how big one world unit is. */
function fit(box, area) {
  const scale = Math.min(box.w / area.w, box.h / area.h);
  return {
    scale,
    x: box.x + (box.w - area.w * scale) / 2 - area.x * scale,
    y: box.y + (box.h - area.h * scale) / 2 - area.y * scale,
  };
}

let shown = new Map();
function mainView() {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const me = shown.get(myId);
  if (!me || wholeMap) return fit({ x: 16, y: 16, w: w - 32, h: h - 32 }, world);
  const scale = h / FOLLOW_HEIGHT;
  return { scale, x: w / 2 - me.x * scale, y: h / 2 - me.y * scale };
}

function drawRegions(view) {
  for (const region of status?.regions ?? []) {
    const x = view.x + region.rect.x * view.scale;
    const y = view.y + region.rect.y * view.scale;
    const w = region.rect.w * view.scale;
    const h = region.rect.h * view.scale;
    ctx.fillStyle = region.live ? `hsl(${hue(region.shard)} 45% 18%)` : '#1a1d24';
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = region.live ? `hsl(${hue(region.shard)} 60% 50%)` : '#8f9aab';
    ctx.lineWidth = 1.5;
    ctx.setLineDash(region.live ? [] : [6, 6]);
    ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);
    ctx.setLineDash([]);
  }
}

function drawLabels(view) {
  ctx.font = '600 13px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (const region of status?.regions ?? []) {
    const x = view.x + region.rect.x * view.scale;
    const y = view.y + region.rect.y * view.scale;
    const text = region.live ? `${region.shard} · ${region.players}` : 'no server';
    const width = ctx.measureText(text).width + 12;
    // Keep the label on screen while the camera is inside a large region.
    const lx = Math.max(x, 0) + 6;
    const ly = Math.max(y, 0) + 6;
    if (lx + width > x + region.rect.w * view.scale || ly + 20 > y + region.rect.h * view.scale) continue;
    ctx.fillStyle = 'rgb(13 16 23 / 80%)';
    ctx.fillRect(lx, ly, width, 20);
    ctx.fillStyle = region.live ? `hsl(${hue(region.shard)} 75% 75%)` : '#c3cad6';
    ctx.fillText(text, lx + 6, ly + 11);
  }
}

function dot(x, y, r, color) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
}

function drawMain(view, following) {
  drawRegions(view);
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const visible = (x, y) => x > -20 && x < w + 20 && y > -20 && y < h + 20;
  for (const [ox, oy] of orbs) {
    const x = view.x + ox * view.scale;
    const y = view.y + oy * view.scale;
    if (visible(x, y)) dot(x, y, Math.max(1.5, 5 * view.scale), '#ffd166');
  }
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  ctx.font = '12px system-ui, sans-serif';
  for (const [id, p] of shown) {
    const x = view.x + p.x * view.scale;
    const y = view.y + p.y * view.scale;
    if (!visible(x, y)) continue;
    const mine = id === myId;
    const r = Math.max(mine ? 6 : 3, 12 * view.scale);
    dot(x, y, r, mine ? '#ffffff' : '#a9b4c6');
    if (!mine && !following) continue;
    ctx.fillStyle = '#e4e8ef';
    ctx.fillText(`${p.name} ${p.score}`, x, y - r - 3);
  }
  drawLabels(view);
}

function drawMinimap() {
  const scale = Math.min(Math.min(220, canvas.clientWidth * 0.35) / world.w, (canvas.clientHeight * 0.4) / world.h);
  const w = world.w * scale;
  const h = world.h * scale;
  const box = { x: canvas.clientWidth - w - 16, y: 16, w, h };
  const view = fit(box, world);
  drawRegions(view);
  for (const [id, p] of shown) {
    if (id !== myId) dot(view.x + p.x * view.scale, view.y + p.y * view.scale, 1, '#a9b4c6');
  }
  const me = shown.get(myId);
  dot(view.x + me.x * view.scale, view.y + me.y * view.scale, 3.5, '#ffffff');
}

function draw() {
  requestAnimationFrame(draw);
  const ratio = devicePixelRatio || 1;
  const width = Math.round(canvas.clientWidth * ratio);
  const height = Math.round(canvas.clientHeight * ratio);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  if (!world) return;
  shown = playersNow();
  const following = shown.has(myId) && !wholeMap;
  drawMain(mainView(), following);
  if (following) drawMinimap();
}

connect();
draw();
