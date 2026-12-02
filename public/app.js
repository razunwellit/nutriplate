const $ = (s) => document.querySelector(s);
const selected = new Set();

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// One place that turns network/HTTP failures into something readable. A thrown
// fetch() (server down, connection dropped) becomes an actionable message
// instead of the browser's bare "Failed to fetch".
async function api(path, options) {
  let res;
  try {
    res = await fetch(path, options);
  } catch {
    const err = new Error("Can't reach the server. Make sure it's running, then reload the page.");
    err.offline = true;
    throw err;
  }
  let data = {};
  try { data = await res.json(); } catch {}
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function showMessage(text) {
  const out = $('#out');
  out.removeAttribute('aria-busy');
  out.textContent = '';
  const c = el('div', 'card');
  c.append(el('p', 'err', text));
  out.append(c);
}

// Spinner + skeleton shown while the model is working, mirroring the real layout.
function showLoading() {
  const out = $('#out');
  out.setAttribute('aria-busy', 'true');
  out.textContent = '';

  const status = el('div', 'loading');
  const spin = el('div', 'spinner');
  spin.setAttribute('aria-hidden', 'true');
  const text = el('p', 'loading-text', 'Analyzing your plate…');
  const s = liveSettings();
  const p = providerFor(s.provider);
  text.append(el('span', 'loading-sub', p ? [p.label, s.model || p.model].filter(Boolean).join(' · ') : 'Contacting the model'));
  status.append(spin, text);

  const summary = el('div', 'card sk-card');
  summary.append(el('div', 'sk sk-ring'));
  const lines = el('div', 'sk-lines');
  for (const w of ['w70', 'w95', 'w45']) lines.append(el('div', 'sk sk-line ' + w));
  summary.append(lines);

  const totals = el('div', 'card');
  const grid = el('div', 'sk-grid');
  for (let i = 0; i < 8; i++) grid.append(el('div', 'sk sk-box'));
  totals.append(grid);

  out.append(status, summary, totals);
}

async function loadConditions() {
  const list = await api('/api/conditions');
  for (const c of list) {
    const b = el('button', 'chip', c.label);
    b.type = 'button';
    b.setAttribute('aria-pressed', 'false');
    b.addEventListener('click', () => {
      selected.has(c.id) ? selected.delete(c.id) : selected.add(c.id);
      b.setAttribute('aria-pressed', String(selected.has(c.id)));
      renderToday();
    });
    $('#chips').append(b);
  }
}

// --- API settings (bring your own key) -------------------------------------
// Stored in this browser only; sent to the server just to run one analysis.
const SETTINGS_KEY = 'nutriplate:settings';
let providers = [];
let serverDefault = { provider: '', model: '' };

const readSettings = () => {
  try { return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {}; } catch { return {}; }
};
const writeSettings = (s) => {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch {}
};
const liveSettings = () => ({
  provider: $('#provider').value,
  model: $('#model').value.trim(),
  apiKey: $('#apikey').value.trim(),
});
const providerFor = (id) => providers.find((p) => p.id === id);
const defaultModelFor = (id) => (id === serverDefault.provider ? serverDefault.model : providerFor(id)?.model) || '';

function renderStatus() {
  const s = liveSettings();
  const p = providerFor(s.provider);
  const node = $('#status');
  if (!p) { node.textContent = ''; return; }
  const model = s.model || p.model || '';
  if (s.apiKey) node.textContent = `Using your ${p.label} key · ${model}`;
  else if (p.serverKey) node.textContent = `Using this site's ${p.label} key · ${model}`;
  else if (!p.needsKey) node.textContent = `${p.label} needs no key · ${model}`;
  else node.textContent = `Add your ${p.label} API key to analyze meals.`;
}

const persist = () => {
  writeSettings(liveSettings());
  renderStatus();
};

async function initSettings() {
  const cfg = await api('/api/config');
  providers = cfg.providers || [];
  const sel = $('#provider');
  sel.textContent = '';
  for (const p of providers) sel.append(new Option(p.label, p.id));

  serverDefault = { provider: cfg.defaultProvider, model: cfg.defaultModel };
  const saved = readSettings();
  const active = providerFor(saved.provider) || providerFor(cfg.defaultProvider) || providers[0];
  if (active) sel.value = active.id;
  $('#model').value = saved.provider === sel.value && saved.model ? saved.model : defaultModelFor(sel.value);
  $('#apikey').value = saved.apiKey || '';
  renderStatus();

  sel.addEventListener('change', () => {
    const s = readSettings();
    $('#model').value = s.provider === sel.value && s.model ? s.model : defaultModelFor(sel.value);
    persist();
  });
  $('#model').addEventListener('input', persist);
  $('#apikey').addEventListener('input', persist);
  $('#clearSettings').addEventListener('click', () => {
    writeSettings({});
    $('#apikey').value = '';
    $('#model').value = defaultModelFor(sel.value);
    renderStatus();
  });
}

// --- Today's plate (daily log, this browser only) --------------------------
// Meals added during the day live in localStorage and never reach the server.
const DAY_KEY = 'nutriplate:day';
let targetsGuide = { items: [], adjustments: {} };
let addedMealId = null;
let currentFoods = '';

const dayStamp = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

// A new day starts an empty log automatically.
function readDay() {
  try {
    const raw = JSON.parse(localStorage.getItem(DAY_KEY));
    if (raw?.date === dayStamp() && Array.isArray(raw.meals)) return raw;
  } catch {}
  return { date: dayStamp(), meals: [] };
}
const writeDay = (day) => { try { localStorage.setItem(DAY_KEY, JSON.stringify(day)); } catch {} };

// Non-fatal: if the targets endpoint is unavailable the log still works,
// it just has no bars to draw.
async function loadTargets() {
  try {
    const d = await api('/api/targets');
    if (Array.isArray(d.items)) targetsGuide = { items: d.items, adjustments: d.adjustments || {} };
  } catch {}
}

// Ceilings take the strictest value across selected conditions; minimums take
// the highest goal. With nothing selected the generic targets apply.
function activeTargets() {
  const out = targetsGuide.items.map((t) => ({ ...t }));
  for (const id of selected) {
    const adj = targetsGuide.adjustments[id] || {};
    for (const t of out) {
      const v = Number(adj[t.key]);
      if (!Number.isFinite(v)) continue;
      t.target = t.kind === 'min' ? Math.max(t.target, v) : Math.min(t.target, v);
    }
  }
  return out;
}

function renderToday() {
  const host = $('#today');
  if (!host) return;
  const day = readDay();
  host.textContent = '';

  const head = el('div', 'today-head');
  head.append(el('h2', null, "Today's plate"), el('span', 'today-count', day.meals.length === 1 ? '1 meal' : `${day.meals.length} meals`));
  if (day.meals.length) {
    const clear = el('button', 'ghost', 'Clear');
    clear.type = 'button';
    clear.addEventListener('click', () => {
      writeDay({ date: dayStamp(), meals: [] });
      addedMealId = null;
      renderToday();
      updateAddButton();
    });
    head.append(clear);
  }
  host.append(head);

  if (!day.meals.length) {
    host.append(el('p', 'hint', 'Analyze a meal, then press “Add to today” to track it against your daily targets. Kept in this browser only.'));
    return;
  }

  const sums = {};
  for (const m of day.meals) for (const [k, v] of Object.entries(m.totals || {})) sums[k] = (sums[k] || 0) + (Number(v) || 0);

  const bars = el('div', 'bars');
  for (const t of activeTargets()) {
    const used = Math.round(sums[t.key] || 0);
    const pct = t.target ? (used / t.target) * 100 : 0;
    const over = t.kind === 'max' && used > t.target;
    const under = t.kind === 'min' && used < t.target;
    const row = el('div', 'bar-row' + (over ? ' over' : under ? ' under' : ''));
    const label = el('div', 'bar-label');
    label.append(el('b', null, t.label), el('span', null, `${used} / ${t.target} ${t.unit}`));
    const track = el('div', 'bar-track');
    const fill = el('i');
    fill.style.width = Math.min(100, Math.max(2, pct)) + '%';
    track.append(fill);
    row.append(label, track);
    bars.append(row);
  }
  host.append(bars);

  const meals = el('div', 'today-meals');
  for (const m of day.meals) {
    const line = el('div', 'today-meal');
    line.append(el('span', 'today-meal-text', m.foods), el('span', 'today-meal-kcal', `${round(m.totals?.calories)} kcal`));
    meals.append(line);
  }
  host.append(meals);
}

// Record the current analysis in today's log (id is remembered so the button
// never adds the same plate twice).
function addMeal(result) {
  if (addedMealId) return;
  const day = readDay();
  addedMealId = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  day.meals.push({
    id: addedMealId,
    at: new Date().toISOString(),
    foods: (currentFoods || 'Meal').slice(0, 120),
    score: result.score,
    totals: result.totals || {},
  });
  if (day.meals.length > 30) day.meals.splice(0, day.meals.length - 30);
  writeDay(day);
  renderToday();
}

function updateAddButton() {
  const btn = document.querySelector('.add-day');
  if (!btn) return;
  const done = Boolean(addedMealId);
  btn.textContent = done ? '✓ Added to today' : 'Add to today';
  btn.classList.toggle('done', done);
  btn.setAttribute('aria-pressed', String(done));
}

// --- Results ---------------------------------------------------------------
const COLORS = { carbs: '#e0a030', protein: '#1f7a6d', fat: '#d5644a' };

function macroRing(t) {
  const parts = [
    ['Carbs', t.carbs_g * 4, COLORS.carbs],
    ['Protein', t.protein_g * 4, COLORS.protein],
    ['Fat', t.fat_g * 9, COLORS.fat],
  ];
  const sum = parts.reduce((a, p) => a + p[1], 0) || 1;
  const NS = 'http://www.w3.org/2000/svg';
  const r = 60, C = 2 * Math.PI * r;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 150 150');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Calories from carbs, protein and fat');
  let offset = 0;
  const base = document.createElementNS(NS, 'circle');
  for (const [k, v] of Object.entries({ cx: 75, cy: 75, r, fill: 'none', stroke: '#e6ece9', 'stroke-width': 20 })) base.setAttribute(k, v);
  svg.append(base);
  for (const [, v, color] of parts) {
    const len = (v / sum) * C;
    const c = document.createElementNS(NS, 'circle');
    const attrs = { cx: 75, cy: 75, r, fill: 'none', stroke: color, 'stroke-width': 20, 'stroke-dasharray': `${len} ${C - len}`, 'stroke-dashoffset': -offset };
    for (const [k, val] of Object.entries(attrs)) c.setAttribute(k, val);
    svg.append(c);
    offset += len;
  }
  const wrap = el('div', 'ring');
  const mid = el('div', 'mid');
  mid.append(el('b', null, Math.round(t.calories)), el('span', null, 'kcal'));
  wrap.append(svg, mid);
  return wrap;
}

const LABELS = [
  ['carbs_g', 'Carbs', 'g'], ['sugar_g', 'Sugar', 'g'], ['fiber_g', 'Fiber', 'g'],
  ['protein_g', 'Protein', 'g'], ['fat_g', 'Fat', 'g'], ['sat_fat_g', 'Saturated fat', 'g'],
  ['cholesterol_mg', 'Cholesterol', 'mg'], ['sodium_mg', 'Sodium', 'mg'],
];
const round = (n) => Math.round(Number(n) || 0);

function render(d) {
  const out = $('#out');
  out.removeAttribute('aria-busy');
  out.textContent = '';

  if (!d.foods.length) {
    const c = el('div', 'card');
    c.append(el('p', null, d.verdict || 'No foods recognized. Try listing dishes such as "rice and lentil soup".'));
    out.append(c);
    return;
  }

  const t = d.totals;
  const s1 = el('div', 'card summary');
  const right = el('div');
  const band = d.score >= 70 ? 'good' : d.score >= 40 ? 'mid' : 'low';
  const sc = el('div', 'score ' + band);
  sc.append(el('b', null, String(d.score)), el('span', null, '/ 100 plate score'));
  const lg = el('div', 'legend');
  for (const [name, color] of [['Carbs', COLORS.carbs], ['Protein', COLORS.protein], ['Fat', COLORS.fat]]) {
    const i = el('i'); i.style.background = color;
    const s = el('span'); s.append(i, name); lg.append(s);
  }
  right.append(sc, el('p', null, d.verdict), lg);
  const addBtn = el('button', 'add-day', 'Add to today');
  addBtn.type = 'button';
  addBtn.addEventListener('click', () => { addMeal(d); updateAddButton(); });
  right.append(addBtn);
  s1.append(macroRing(t), right);

  const s2 = el('div', 'card');
  s2.append(el('h2', null, 'Meal totals'));
  const grid = el('div', 'nut');
  for (const [k, label, u] of LABELS) {
    const c = el('div'); c.append(el('b', null, round(t[k]) + ' ' + u), el('span', null, label)); grid.append(c);
  }
  s2.append(grid);

  const s3 = el('div', 'card');
  s3.append(el('h2', null, 'Food by food'));
  for (const f of d.foods) {
    const item = el('article', 'food');
    const head = el('header');
    const nm = el('div'); nm.append(el('b', null, f.name), document.createTextNode(' '), el('span', 'amt', f.amount));
    const adv = ['ok', 'reduce', 'avoid'].includes(f.advice) ? f.advice : 'ok';
    head.append(nm, el('span', 'tag ' + adv, adv === 'ok' ? 'Good choice' : adv === 'reduce' ? 'Reduce' : 'Avoid'));
    item.append(head,
      el('p', 'macros', `${round(f.calories)} kcal · ${round(f.carbs_g)} g carbs · ${round(f.protein_g)} g protein · ${round(f.fat_g)} g fat`),
      el('p', 'port', 'Suggested: ' + f.suggested_portion),
      el('p', null, f.note));
    s3.append(item);
  }

  out.append(s1, s2, s3);
  for (const [title, arr] of [['Tips for this plate', d.tips], ['Better swaps', d.swaps]]) {
    if (!arr?.length) continue;
    const c = el('div', 'card'); c.append(el('h2', null, title));
    const ul = el('ul'); arr.forEach((x) => ul.append(el('li', null, x))); c.append(ul); out.append(c);
  }
}

$('#form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const foods = $('#foods').value.trim();
  if (!foods) { showMessage('Enter at least one food to analyze.'); return; }
  const btn = $('#go');
  btn.disabled = true; btn.textContent = 'Analyzing…'; btn.classList.add('is-loading');
  addedMealId = null;
  currentFoods = foods;
  showLoading();
  persist();
  const s = liveSettings();
  const payload = { foods, conditions: [...selected] };
  if (s.provider) payload.provider = s.provider;
  if (s.model) payload.model = s.model;
  if (s.apiKey) payload.apiKey = s.apiKey;
  try {
    const data = await api('/api/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    render(data);
  } catch (err) {
    if (/API settings/i.test(err.message)) $('#settings').open = true;
    showMessage(err.message);
  } finally {
    btn.disabled = false; btn.textContent = 'Analyze meal'; btn.classList.remove('is-loading');
  }
});

Promise.all([loadConditions(), initSettings(), loadTargets()])
  .then(renderToday)
  .catch((err) => showMessage(err.message));
