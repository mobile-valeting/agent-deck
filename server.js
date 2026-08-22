#!/usr/bin/env node
// Agent Deck backend — serves the dashboard + a small authenticated API that mirrors
// and controls the real Atom loop. Zero external deps (npm is gated on this box):
// Node built-ins only. Auth = Telegram Mini App initData (HMAC-SHA256 with the bot
// token), so only requests coming through the real bot are honoured. Bind to
// localhost and put a tunnel / reverse proxy in front for HTTPS (Telegram requires it).
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const sys = require('./system');

const PORT        = Number(process.env.PORT || 8787);
const HOST        = process.env.HOST || '127.0.0.1';
const ATOM        = process.env.ATOM_DIR || '/opt/empire/automation-lab/automations/atom';
const WPOOL       = process.env.WORKER_POOL_DIR || '/opt/empire/automation-lab/scripts/worker-pool';
const STATIC_DIR  = __dirname;
const ENV_FILE    = process.env.TELEGRAM_ENV || '/home/tris/n8n-client/telegram.env';
const ALLOWED_USER= process.env.ALLOWED_TG_USER || '';          // optional: lock to your TG user id
const AUTH_MAX_AGE= Number(process.env.AUTH_MAX_AGE_SEC || 86400);
const DEV_NO_AUTH = process.env.DEV_NO_AUTH === '1';            // localhost testing ONLY

function botToken() {
  try { const m = fs.readFileSync(ENV_FILE, 'utf8').match(/^TELEGRAM_BOT_TOKEN=(.*)$/m); return m ? m[1].trim() : ''; }
  catch { return ''; }
}

// ---- Telegram initData verification (docs: core.telegram.org/bots/webapps#validating) ----
function verifyInitData(initData) {
  if (!initData) return { ok: false, reason: 'no initData' };
  const token = botToken(); if (!token) return { ok: false, reason: 'server missing bot token' };
  const params = new URLSearchParams(initData);
  const hash = params.get('hash'); if (!hash) return { ok: false, reason: 'no hash' };
  params.delete('hash');
  const dcs = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  const calc = crypto.createHmac('sha256', secret).update(dcs).digest('hex');
  if (!crypto.timingSafeEqual(Buffer.from(calc, 'hex'), Buffer.from(hash, 'hex'))) return { ok: false, reason: 'bad signature' };
  const authDate = Number(params.get('auth_date') || 0);
  if (AUTH_MAX_AGE && authDate && (Date.now() / 1000 - authDate) > AUTH_MAX_AGE) return { ok: false, reason: 'stale auth' };
  let user = null; try { user = JSON.parse(params.get('user') || 'null'); } catch {}
  if (ALLOWED_USER && String(user && user.id) !== String(ALLOWED_USER)) return { ok: false, reason: 'user not allowed' };
  return { ok: true, user };
}
const mirrorInflight = { phone: null, desktop: null };
// What the desk mirror was last SET to here, and when. The probe only refreshes
// telemetry every two minutes, so without this a switch flipped 5 seconds ago
// gets contradicted by a reading taken before it happened.
let mirrorSet = { value: null, link: null, at: 0 };
// On-demand phone mirror: the deck polls while you watch, and this stops scrcpy
// once it has not been asked for a frame in a while. 12s is comfortably longer
// than the 1.2s poll (so a slow frame never reaps a live view) and short enough
// that closing the app puts the phone back to sleep almost immediately.
let phoneWantedAt = 0;
setInterval(() => {
  if (!phoneWantedAt || Date.now() - phoneWantedAt < 12000) return;
  phoneWantedAt = 0;
  try {
    const mlib = require('/opt/empire/automation-lab/automations/machine/lib.js');
    mlib.sshAsync('sudo -n systemctl stop phone-mirror', { timeout: 20000 }).catch(() => {});
  } catch { /* laptop unreachable: it is not running scrcpy either */ }
}, 4000).unref?.();
let lastLoggedUser = null;
const leadHits = new Map(); // ip -> [timestamps] for /api/lead rate limiting
function auth(req) {
  if (DEV_NO_AUTH) return { ok: true, user: { id: 'dev' } };
  const r = verifyInitData(String(req.headers['x-telegram-init-data'] || ''));
  if (r.ok && r.user && r.user.id && r.user.id !== lastLoggedUser) {
    lastLoggedUser = r.user.id;
    console.log('authenticated Telegram user id:', r.user.id, r.user.username || r.user.first_name || '');
  }
  return r;
}

// fire a worker tick right now (detached) so a command runs within seconds, not on
// the next 15-min cron. run-worker.sh self-gates on control status + the flock lock.
function kickWorker() {
  try { const cp = require('child_process').spawn('bash', [path.join(ATOM, 'loop', 'run-worker.sh')], { detached: true, stdio: 'ignore' }); cp.unref(); }
  catch (e) {}
}

const sendJSON = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
const readBody = (req) => new Promise((resolve) => { let d = ''; req.on('data', c => { d += c; if (d.length > 1e5) req.destroy(); }); req.on('end', () => resolve(d)); });
const CT = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

// ---- Outsourced (worker-pool free-tier LLM router) telemetry -----------------
// Mirrors pool.py's provider catalogue + FREE_TIER_HINT so the deck shows the same
// picture as `pool.py --status`, plus an hourly series for the live graph.
const WP_PROVIDERS = [
  { name: 'nvidia',     key: 'NVIDIA_API_KEY',     modelEnv: 'NVIDIA_MODEL',     dflt: 'meta/llama-3.3-70b-instruct',          hint: 'free credits, then rate-limited' },
  { name: 'groq',       key: 'GROQ_API_KEY',       modelEnv: 'GROQ_MODEL',       dflt: 'openai/gpt-oss-120b',                  hint: '~1k req/day (gpt-oss-120b)' },
  { name: 'gemini',     key: 'GEMINI_API_KEY',     modelEnv: 'GEMINI_MODEL',     dflt: 'gemini-flash-latest',                  hint: '~200 req/day · 15 req/min' },
  { name: 'openrouter', key: 'OPENROUTER_API_KEY', modelEnv: 'OPENROUTER_MODEL', dflt: 'meta-llama/llama-3.3-70b-instruct:free', hint: '~50 req/day on :free models' },
  { name: 'cerebras',   key: 'CEREBRAS_API_KEY',   modelEnv: 'CEREBRAS_MODEL',   dflt: 'llama-3.3-70b',                        hint: '~14.4k req/day (free tier)' },
  { name: 'mistral',    key: 'MISTRAL_API_KEY',    modelEnv: 'MISTRAL_MODEL',    dflt: 'mistral-small-latest',                 hint: 'free tier · ~1 req/sec' },
  { name: 'sambanova',  key: 'SAMBANOVA_API_KEY',  modelEnv: 'SAMBANOVA_MODEL',  dflt: 'Meta-Llama-3.3-70B-Instruct',          hint: 'free tier · fast inference' },
  { name: 'cloudflare', key: 'CLOUDFLARE_API_TOKEN', modelEnv: 'CLOUDFLARE_MODEL', dflt: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', hint: '~10k neurons/day (Workers AI)' },
  // No account and no key at all — OVH_FREE is an on/off flag, never transmitted.
  // The only lane here that cannot be rate-limited *away* by losing an account.
  { name: 'ovh',        key: 'OVH_FREE',           modelEnv: 'OVH_MODEL',        dflt: 'Meta-Llama-3_3-70B-Instruct',              hint: 'no key, no account · per-IP limit · EU' },
];

function parseEnvFile(file) {
  const out = {};
  try {
    for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#') || !line.includes('=')) continue;
      const i = line.indexOf('=');
      out[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^["']|["']$/g, '');
    }
  } catch {}
  return out;
}

// quick, timeboxed liveness check of the python proxy
function proxyHealth() {
  return new Promise((resolve) => {
    const done = (v) => { try { r.destroy(); } catch {} resolve(v); };
    const r = http.get({ host: '127.0.0.1', port: 8899, path: '/health', timeout: 500 }, (resp) => {
      let d = ''; resp.on('data', c => d += c);
      resp.on('end', () => { try { resolve(!!JSON.parse(d).ok); } catch { resolve(false); } });
    });
    r.on('error', () => resolve(false));
    r.on('timeout', () => done(false));
  });
}

// ---- Hardware (the Mint laptop, "machine") ----------------------------------
// Read straight off the file the machine probe cron writes every 2 minutes. The
// deck refreshes this view every 7s and the laptop is reached over an SSH hop,
// so probing on request would mean a login storm on a 2-core box that is meant
// to be doing real work. `ageSec` lets the card show its own staleness instead.
const MACHINE_TELEMETRY = process.env.MACHINE_TELEMETRY
  || '/opt/empire/automation-lab/data/machine/telemetry.json';

// ---- Heavy lane (big-context OpenRouter models, run through the Mint) --------
// Deliberately NOT one of WP_PROVIDERS: the pool spreads small jobs across eight
// providers, this is the inverse shape — a handful of enormous requests against a
// hard ~50/day account-wide request cap. It is reserved, not in the rotation, so
// it gets its own card rather than a ninth row in the failover list.
const HEAVY_TELEMETRY = process.env.HEAVY_TELEMETRY
  || '/opt/empire/automation-lab/data/heavy/telemetry.json';
const HEAVY_LADDER = [
  { model: 'nvidia/nemotron-3-ultra-550b-a55b:free',  ctx: 1000000, note: '550B total · 55B active' },
  { model: 'nvidia/nemotron-3-super-120b-a12b:free',  ctx:  262144, note: '120B total · 12B active' },
  { model: 'dots-studio/dots-3-note-preview:free',    ctx:  512000, note: 'verbose reasoner' },
  { model: 'z-ai/glm-5.2:free',                       ctx:  256000, note: 'flaky upstream · last' },
];

function buildHeavy() {
  let t = {};
  try { t = JSON.parse(fs.readFileSync(HEAVY_TELEMETRY, 'utf8')); } catch {}
  const used  = Number(t.budgetUsed)  || 0;
  const total = Number(t.budgetTotal) || 30;
  return {
    reachable: t.reachable !== false,
    updatedAt: t.updatedAt || null,
    ageSec: t.updatedAt ? Math.max(0, Math.round((Date.now() - new Date(t.updatedAt)) / 1000)) : null,
    via: 'mint laptop (100.81.50.98)',
    budgetUsed: used, budgetTotal: total, budgetLeft: Math.max(0, total - used),
    todayOk: Number(t.todayOk) || 0, todayFail: Number(t.todayFail) || 0,
    tokensIn: Number(t.tokensIn) || 0, tokensOut: Number(t.tokensOut) || 0,
    ladder: HEAVY_LADDER, recent: Array.isArray(t.recent) ? t.recent : [],
    reserved: true,   // not wired into the random-task rotation, by instruction
  };
}
// The VPS probe is the same idea one box closer to home: it runs locally rather
// than over SSH, but the deck still reads its FILE, so a card that is refreshing
// every 7s never costs a `ps`, a `df` and a health lookup per refresh.
const VPS_TELEMETRY = process.env.VPS_TELEMETRY
  || '/opt/empire/automation-lab/data/vps/telemetry.json';

function readTelemetry(file) {
  let t;
  try { t = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  const ageSec = Math.max(0, Math.round((Date.now() - new Date(t.probedAt)) / 1000));
  // Two missed probes: report it as unknown rather than showing a confident old
  // reading, which is the one failure mode that misleads instead of merely omitting.
  return { ...t, ageSec, stale: ageSec > 360 };
}

function buildHardware() {
  // VPS first. It is the box everything actually runs on, so it is the one whose
  // state answers "is the empire up" — the laptop being asleep is a normal Tuesday.
  const machines = [readTelemetry(VPS_TELEMETRY), readTelemetry(MACHINE_TELEMETRY)].filter(Boolean);
  if (!machines.length) return { machines: [], error: 'no telemetry yet — neither probe has run' };
  return { machines };
}

// ---- Machine history (the graph behind the Hardware stat tiles) -------------
// The probe appends one line per run to history.jsonl; this turns the raw
// 2-minute samples into a fixed number of buckets so a 30-day window is the same
// size on the wire as an hour, and integrates the wattage into energy + cost.
const MACHINE_HISTORY = process.env.MACHINE_HISTORY
  || '/opt/empire/automation-lab/data/machine/history.jsonl';
const VPS_HISTORY = process.env.VPS_HISTORY
  || '/opt/empire/automation-lab/data/vps/history.jsonl';
// Which series each box records. They diverge because the questions do: a KVM guest
// has no temperature to read and no electricity bill of its own, and the laptop has
// no transfer allowance to blow through.
const HISTORY_SOURCES = {
  machine: { file: MACHINE_HISTORY, series: [['cpu', 'c'], ['mem', 'm'], ['disk', 'd'], ['temp', 'k'], ['watts', 'w'], ['batt', 'b']] },
  vps: { file: VPS_HISTORY, series: [['cpu', 'c'], ['mem', 'm'], ['disk', 'd'], ['net', 'n']] },
};
const RANGES = { '1h': 3600, '6h': 21600, '24h': 86400, '7d': 604800, '30d': 2592000 };
// Ofgem-cap-ish unit rate. Only a default: the deck lets Tris type his real one,
// and standing charge is deliberately excluded — it is owed whether the laptop
// runs or not, so charging it to the laptop would overstate what it costs to run.
const PENCE_PER_KWH = Number(process.env.MACHINE_PENCE_PER_KWH || 26);
const BUCKETS = 120;
// A sample stands for the time since the previous one. Cap that at 10 minutes so
// a weekend with the laptop off is counted as a gap in coverage rather than as
// hours of energy billed at whatever it was drawing before it went dark.
const MAX_GAP_SEC = 600;

function readMachineHistory(sinceSec, file = MACHINE_HISTORY) {
  let raw; try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }   // truncated tail
    if (r && r.t >= sinceSec) out.push(r);
  }
  return out;
}

/**
 * Integrate a per-second rate over a run of samples, plus how much of the window
 * they actually cover. `w` is watts → watt-hours; on the VPS the same arithmetic
 * turns bytes-per-second into bytes transferred.
 */
function integrate(rows, key = 'w', perHour = true) {
  let sum = 0, coveredSec = 0, prevT = null;
  for (const r of rows) {
    const dt = prevT == null ? 0 : Math.min(r.t - prevT, MAX_GAP_SEC);
    prevT = r.t;
    if (!dt || r[key] == null) continue;
    sum += perHour ? (r[key] * dt) / 3600 : r[key] * dt;
    coveredSec += dt;
  }
  return { wh: sum, sum, coveredSec };
}

function buildMachineHistory(range, machine = 'machine') {
  const src = HISTORY_SOURCES[machine] || HISTORY_SOURCES.machine;
  const span = RANGES[range] || RANGES['24h'];
  const to = Math.floor(Date.now() / 1000);
  const from = to - span;
  const rows = readMachineHistory(from, src.file);

  // Every bucket carries a mean AND a peak. A 30-day window puts six hours in one
  // bucket, where a mean alone hides the spike that matters and a peak alone makes
  // an idle laptop look permanently hot — the deck draws the peak as a band behind
  // the mean line so both are on screen and neither is a lie.
  const SERIES = src.series;
  const bucketSec = Math.max(120, Math.ceil(span / BUCKETS));
  const buckets = new Map();
  const stat = {};
  for (const [name] of SERIES) stat[name] = { min: null, max: null, sum: 0, n: 0 };
  for (const r of rows) {
    const key = Math.floor(r.t / bucketSec) * bucketSec;
    let b = buckets.get(key);
    if (!b) {
      buckets.set(key, b = { t: key, n: 0, up: 0 });
      for (const [name] of SERIES) b[name] = { sum: 0, n: 0, max: null };
    }
    b.n++;
    if (r.up) b.up++;
    for (const [name, src] of SERIES) {
      const v = r[src];
      if (v == null) continue;
      b[name].sum += v; b[name].n++;
      if (b[name].max == null || v > b[name].max) b[name].max = v;
      const s = stat[name];
      s.sum += v; s.n++;
      if (s.min == null || v < s.min) s.min = v;
      if (s.max == null || v > s.max) s.max = v;
    }
  }
  const round = (v, dp) => (v == null ? null : Math.round(v * 10 ** dp) / 10 ** dp);
  const points = [...buckets.values()].sort((a, b) => a.t - b.t).map(b => {
    const p = { t: b.t, up: Math.round((b.up / b.n) * 100) };
    for (const [name] of SERIES) {
      p[name] = b[name].n ? round(b[name].sum / b[name].n, 2) : null;
      p[name + 'Max'] = round(b[name].max, 2);
    }
    return p;
  });
  const stats = {};
  for (const [name] of SERIES) {
    const s = stat[name];
    stats[name] = s.n ? { min: round(s.min, 2), avg: round(s.sum / s.n, 2), max: round(s.max, 2), n: s.n } : null;
  }

  const allRows = readMachineHistory(0, src.file);
  const first = allRows[0];

  // The VPS has no wattage to integrate; its equivalent question is how much of the
  // month's transfer allowance this window ate, so integrate the two rate series
  // into bytes instead and leave the energy/cost block off entirely.
  if (machine === 'vps') {
    const all = integrate(rows, 'n', false);
    return {
      machine, range, from, to, bucketSec, samples: rows.length, points, stats,
      net: {
        bytes: all.sum,
        rxBytes: integrate(rows, 'r', false).sum,
        txBytes: integrate(rows, 'x', false).sum,
        coveredSec: all.coveredSec, coverage: Math.min(1, all.coveredSec / span),
        since: first ? first.t : null,
      },
    };
  }

  const win = integrate(rows);
  const all = integrate(allRows);
  const coverage = Math.min(1, win.coveredSec / span);
  // Project from what was actually measured, not from elapsed time — with the
  // laptop off half the window, its measured average is the honest basis for
  // "what it costs to run", and coverage is shipped so the card can say so.
  const avgW = win.coveredSec ? (win.wh * 3600) / win.coveredSec : null;

  return {
    machine, range, from, to, bucketSec, samples: rows.length, points, stats,
    energy: {
      kwh: Math.round(win.wh) / 1000, coveredSec: win.coveredSec, coverage,
      avgW: avgW == null ? null : Math.round(avgW * 100) / 100,
      allTimeKwh: Math.round(all.wh) / 1000,
      allTimeCoveredSec: all.coveredSec,
      since: first ? first.t : null,
    },
    tariff: { pencePerKwh: PENCE_PER_KWH, note: 'unit rate only — standing charge excluded' },
  };
}

function buildOutsourced() {
  const env = parseEnvFile(path.join(WPOOL, '.env'));
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const perProvider = {};
  const hours = [];                       // last 24 hourly buckets (oldest → newest)
  for (let h = 23; h >= 0; h--) {
    const d = new Date(now.getTime() - h * 3600e3);
    hours.push({ label: String(d.getHours()).padStart(2, '0') + ':00', tokens: 0, calls: 0 });
  }
  const recent = [];
  let totOk = 0, totFail = 0, totTok = 0;

  try {
    const lines = fs.readFileSync(path.join(WPOOL, 'usage.jsonl'), 'utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      let r; try { r = JSON.parse(line); } catch { continue; }
      // per-provider tally is "today" only, to match pool.py --status
      if (r.day === today) {
        const s = perProvider[r.provider] || (perProvider[r.provider] = { ok: 0, fail: 0, tokens: 0, lastError: null });
        if (r.ok) { s.ok++; s.tokens += r.total_tokens || 0; totOk++; totTok += r.total_tokens || 0; }
        else { s.fail++; s.lastError = r.error || null; totFail++; }
      }
      // hourly series spans the rolling last 24h (across the midnight boundary)
      const t = new Date((r.ts || '').replace(' ', 'T'));
      if (!isNaN(t)) {
        const hoursAgo = Math.floor((now - t) / 3600e3);
        if (hoursAgo >= 0 && hoursAgo <= 23) {
          const b = hours[23 - hoursAgo];
          b.calls++; if (r.ok) b.tokens += r.total_tokens || 0;
        }
        recent.push(r);
      }
    }
  } catch {}

  const providers = WP_PROVIDERS.map((p) => {
    const s = perProvider[p.name] || { ok: 0, fail: 0, tokens: 0, lastError: null };
    const hasKey = !!(env[p.key] && env[p.key].length);
    let status = 'nokey';
    if (hasKey) status = s.fail > 0 && s.ok === 0 ? 'error' : s.ok > 0 ? 'live' : 'ready';
    return {
      name: p.name, hasKey, status,
      model: env[p.modelEnv] || p.dflt, hint: p.hint,
      ok: s.ok, fail: s.fail, tokens: s.tokens, lastError: s.lastError,
    };
  });

  const online = providers.filter((p) => p.hasKey).length;
  const recentTail = recent.slice(-14).reverse().map((r) => ({
    ts: r.ts, provider: r.provider, ok: !!r.ok,
    tokens: r.total_tokens || 0, error: r.error || null,
  }));

  return {
    updatedAt: now.toISOString(),
    today: { calls: totOk + totFail, ok: totOk, fail: totFail, tokens: totTok },
    providersOnline: online, providersTotal: WP_PROVIDERS.length,
    providers, series: hours, recent: recentTail,
  };
}

const server = http.createServer(async (req, res) => {
  const p = new URL(req.url, `http://${req.headers.host}`).pathname;

  if (p === '/health') return sendJSON(res, 200, { ok: true });

  if (p === '/whoami') {
    const a = auth(req); if (!a.ok) return sendJSON(res, 401, { error: a.reason });
    return sendJSON(res, 200, { ok: true, user: a.user });
  }

  if (p === '/data.json') {
    const a = auth(req); if (!a.ok) return sendJSON(res, 401, { error: a.reason });
    try {
      const d = JSON.parse(fs.readFileSync(path.join(ATOM, 'state', 'dashboard.json'), 'utf8'));
      // Desk power drives the home screen's main button, so it has to ride THIS
      // poll — the full hardware payload only rides /outsourced.json, which is not
      // fetched until that view is opened. This is a file read of telemetry the
      // probe already wrote, not a trip to the laptop.
      try {
        const t = readTelemetry(MACHINE_TELEMETRY);
        d.desk = (t && t.online && !t.stale && t.desk) ? t.desk : null;
        // A mirror switched after the probe last looked wins over the probe.
        if (d.desk && mirrorSet.at && Date.parse(t.probedAt || 0) < mirrorSet.at) {
          d.desk.mirror = mirrorSet.value;
          d.desk.mirrorLink = mirrorSet.link;
        }
      } catch { d.desk = null; }
      return sendJSON(res, 200, d);
    }
    catch { return sendJSON(res, 404, { error: 'no dashboard.json yet — waiting for first tick' }); }
  }

  if (p === '/businesses.json') {
    const a = auth(req); if (!a.ok) return sendJSON(res, 401, { error: a.reason });
    try { const d = fs.readFileSync(path.join(ATOM, 'state', 'businesses.json'), 'utf8');
      // Normalise progress to a number — the worker sometimes writes it quoted
      // ("54"), which turns the dashboard's sum into string concatenation.
      const obj = JSON.parse(d);
      if (Array.isArray(obj.businesses)) obj.businesses.forEach(b => { b.progress = Number(b.progress) || 0; });
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); return res.end(JSON.stringify(obj)); }
    catch { return sendJSON(res, 404, { error: 'no businesses.json' }); }
  }

  if (p === '/capabilities.json') {
    const a = auth(req); if (!a.ok) return sendJSON(res, 401, { error: a.reason });
    try { const d = fs.readFileSync(path.join(ATOM, 'state', 'capabilities.json'), 'utf8');
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); return res.end(d); }
    catch { return sendJSON(res, 404, { error: 'no capabilities.json yet — waiting for first self-upgrade run' }); }
  }

  if (p === '/outsourced.json') {
    const a = auth(req); if (!a.ok) return sendJSON(res, 401, { error: a.reason });
    try {
      const data = buildOutsourced();
      data.proxy = { up: await proxyHealth(), host: '127.0.0.1', port: 8899, url: 'http://127.0.0.1:8899/v1' };
      data.heavy = buildHeavy();
      // Hardware rides along on the view's existing 7s poll rather than adding a
      // second request from a phone on mobile data.
      data.hardware = buildHardware();
      return sendJSON(res, 200, data);
    } catch (e) { return sendJSON(res, 500, { error: 'outsourced build failed', detail: String(e) }); }
  }

  // Same payload the Outsourced view already gets inline — exposed separately so
  // the watchdog and any future surface can read it without the router telemetry.
  if (p === '/hardware.json') {
    const a = auth(req); if (!a.ok) return sendJSON(res, 401, { error: a.reason });
    return sendJSON(res, 200, buildHardware());
  }

  // Fetched only when the Hardware graph is open, not on the view's 7s poll: a
  // 30-day window is a lot of file to read for a card nobody has expanded.
  if (p === '/machine-history.json') {
    const a = auth(req); if (!a.ok) return sendJSON(res, 401, { error: a.reason });
    const q = new URL(req.url, `http://${req.headers.host}`).searchParams;
    const range = q.get('range') || '24h';
    const machine = q.get('machine') === 'vps' ? 'vps' : 'machine';
    try { return sendJSON(res, 200, buildMachineHistory(range, machine)); }
    catch (e) { return sendJSON(res, 500, { error: 'history build failed', detail: String(e) }); }
  }

  if (p === '/api/command' && req.method === 'POST') {
    const a = auth(req); if (!a.ok) return sendJSON(res, 401, { error: a.reason });
    let j = {}; try { j = JSON.parse(await readBody(req) || '{}'); } catch {}
    const text = String(j.text || '').slice(0, 2000);
    const cmd = { comment: 'Set by Agent Deck prompt line.', text, status: 'pending', source: 'dashboard', setAt: new Date().toISOString(), pickedUpAt: null };
    try { fs.writeFileSync(path.join(ATOM, 'state', 'command.json'), JSON.stringify(cmd, null, 2) + '\n'); }
    catch { return sendJSON(res, 500, { error: 'write failed' }); }
    kickWorker();
    return sendJSON(res, 200, { ok: true, queued: text || '(blank → audit → optimise → expand)' });
  }

  if (p === '/api/agent' && req.method === 'POST') {
    const a = auth(req); if (!a.ok) return sendJSON(res, 401, { error: a.reason });
    let j = {}; try { j = JSON.parse(await readBody(req) || '{}'); } catch {}
    const file = path.join(ATOM, 'state', 'agents.json');
    let store; try { store = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { store = { agents: [] }; }
    store.agents = store.agents || [];
    let changed = false, enabledNow = false;
    if (j.delete && j.id) { store.agents = store.agents.filter(x => x.id !== j.id); changed = true; }
    else if (j.id) {
      const ag = store.agents.find(x => x.id === j.id);
      if (ag) {
        if (typeof j.enabled === 'boolean') { ag.enabled = j.enabled; enabledNow = j.enabled; }
        if (typeof j.brief === 'string') ag.brief = j.brief.slice(0, 600);
        if (typeof j.name === 'string' && j.name.trim()) ag.name = j.name.slice(0, 40);
        changed = true;
      }
    } else if (j.name) {
      let model = 'opus';
      try { model = String(JSON.parse(fs.readFileSync(path.join(ATOM, 'config.json'), 'utf8')).workerModel || 'opus').replace(/^claude-/, ''); } catch {}
      store.agents.push({ id: 'a' + Date.now(), name: j.name.slice(0, 40), brief: String(j.brief || '').slice(0, 600), enabled: j.enabled !== false, model });
      changed = true; enabledNow = true;
    }
    if (!changed) return sendJSON(res, 400, { error: 'need id, name, or delete' });
    try { fs.writeFileSync(file, JSON.stringify(store, null, 2) + '\n'); } catch { return sendJSON(res, 500, { error: 'write failed' }); }
    if (enabledNow) kickWorker();
    return sendJSON(res, 200, { ok: true });
  }

  if (p === '/needed.json') {
    const a = auth(req); if (!a.ok) return sendJSON(res, 401, { error: a.reason });
    try { const d = fs.readFileSync(path.join(ATOM, 'state', 'needed-from-tris.json'), 'utf8');
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); return res.end(d); }
    catch { return sendJSON(res, 404, { error: 'no needed-from-tris.json yet' }); }
  }

  if (p === '/api/needed-done' && req.method === 'POST') {
    const a = auth(req); if (!a.ok) return sendJSON(res, 401, { error: a.reason });
    let j = {}; try { j = JSON.parse(await readBody(req) || '{}'); } catch {}
    const id = String(j.id || '').slice(0, 60);
    if (!id) return sendJSON(res, 400, { error: 'need id' });
    let action = '';
    try { const nf = JSON.parse(fs.readFileSync(path.join(ATOM, 'state', 'needed-from-tris.json'), 'utf8'));
      const it = (nf.items || []).find(x => x.id === id); if (it) action = String(it.action || '').slice(0, 120); } catch {}
    const text = `[Agent Deck] Needed-from-Tris item "${id}"${action ? ` (${action})` : ''}: Tris marks this DONE. Verify it for real (key present / account works / reply received), then set doneAt in state/needed-from-tris.json and refresh the vault mirror + JARVIS block. If it doesn't verify, reopen it and tell Tris exactly what's missing.`;
    // same block-reply path as approvals (worker Step 1 reads inbox.jsonl)
    const line = JSON.stringify({ update_id: 0, date: Math.floor(Date.now() / 1000), text, source: 'agent-deck' }) + '\n';
    try { fs.appendFileSync(path.join(ATOM, 'state', 'inbox.jsonl'), line); }
    catch { return sendJSON(res, 500, { error: 'write failed' }); }
    kickWorker();
    return sendJSON(res, 200, { ok: true, id });
  }

  // ---- System control: crons, services, maintenance, spend, backlog ---------
  // All of this was SSH-only until now. Reads are cheap and safe; every write is
  // narrow (a specific id + an enum), never free-form, because this surface is driven
  // from a phone and the files behind it corrupt badly.
  if (p === '/system.json') {
    const a = auth(req); if (!a.ok) return sendJSON(res, 401, { error: a.reason });
    const [crons, services] = await Promise.all([sys.listCrons(), sys.listServices()]);
    return sendJSON(res, 200, {
      crons, services, maintenance: sys.listMaintenance(), backlog: sys.listBacklog(),
    });
  }

  if (p === '/spend.json') {
    const a = auth(req); if (!a.ok) return sendJSON(res, 401, { error: a.reason });
    return sendJSON(res, 200, await sys.spend());
  }

  if (p === '/api/cron' && req.method === 'POST') {
    const a = auth(req); if (!a.ok) return sendJSON(res, 401, { error: a.reason });
    let j = {}; try { j = JSON.parse(await readBody(req) || '{}'); } catch {}
    if (!j.id) return sendJSON(res, 400, { error: 'need id' });
    const r = await sys.toggleCron(String(j.id), j.enable === true);
    return sendJSON(res, r.ok ? 200 : 400, r);
  }

  if (p === '/api/service' && req.method === 'POST') {
    const a = auth(req); if (!a.ok) return sendJSON(res, 401, { error: a.reason });
    let j = {}; try { j = JSON.parse(await readBody(req) || '{}'); } catch {}
    const r = await sys.serviceAction(String(j.id || ''), String(j.action || ''));
    return sendJSON(res, r.ok ? 200 : 400, r);
  }

  if (p === '/api/maintenance' && req.method === 'POST') {
    const a = auth(req); if (!a.ok) return sendJSON(res, 401, { error: a.reason });
    let j = {}; try { j = JSON.parse(await readBody(req) || '{}'); } catch {}
    const r = await sys.runMaintenance(String(j.id || ''));
    return sendJSON(res, r.ok ? 200 : 400, r);
  }

  if (p === '/api/worker-model' && req.method === 'POST') {
    const a = auth(req); if (!a.ok) return sendJSON(res, 401, { error: a.reason });
    let j = {}; try { j = JSON.parse(await readBody(req) || '{}'); } catch {}
    const r = sys.setWorkerModel(String(j.model || ''));
    return sendJSON(res, r.ok ? 200 : 400, r);
  }

  if (p === '/api/backlog' && req.method === 'POST') {
    const a = auth(req); if (!a.ok) return sendJSON(res, 401, { error: a.reason });
    let j = {}; try { j = JSON.parse(await readBody(req) || '{}'); } catch {}
    const r = sys.updateBacklog({ id: j.id, status: j.status, priority: j.priority });
    return sendJSON(res, r.ok ? 200 : 400, r);
  }

  if (p === '/api/approve' && req.method === 'POST') {
    const a = auth(req); if (!a.ok) return sendJSON(res, 401, { error: a.reason });
    let j = {}; try { j = JSON.parse(await readBody(req) || '{}'); } catch {}
    const id = String(j.id || '').slice(0, 40);
    const decision = j.decision === 'approve' ? 'approve' : j.decision === 'reject' ? 'reject' : null;
    const note = String(j.note || '').slice(0, 500);
    if (!id || !decision) return sendJSON(res, 400, { error: 'need id + decision (approve|reject)' });
    let task = '';
    try { const bl = JSON.parse(fs.readFileSync(path.join(ATOM, 'state', 'blocked.json'), 'utf8'));
      const b = (bl.blocks || []).find(x => x.id === id); if (b) task = b.task; } catch {}
    const verb = decision === 'approve' ? 'APPROVED — go ahead' : 'REJECTED — do not proceed; drop or defer it';
    const text = `[Agent Deck] Block ${id}${task !== '' ? ` (task #${task})` : ''}: ${verb}.${note ? ' ' + note : ''}`;
    // feed Atom's existing block-reply path (worker Step 1 reads inbox.jsonl)
    const line = JSON.stringify({ update_id: 0, date: Math.floor(Date.now() / 1000), text, source: 'agent-deck' }) + '\n';
    try { fs.appendFileSync(path.join(ATOM, 'state', 'inbox.jsonl'), line); }
    catch { return sendJSON(res, 500, { error: 'write failed' }); }
    kickWorker();
    return sendJSON(res, 200, { ok: true, id, decision });
  }

  if (p === '/api/control' && req.method === 'POST') {
    const a = auth(req); if (!a.ok) return sendJSON(res, 401, { error: a.reason });
    let j = {}; try { j = JSON.parse(await readBody(req) || '{}'); } catch {}
    const action = j.action === 'resume' ? 'resume' : j.action === 'pause' ? 'pause' : null;
    if (!action) return sendJSON(res, 400, { error: 'action must be pause|resume' });
    return execFile('bash', [path.join(ATOM, 'loop', 'control.sh'), action, 'via Agent Deck'], (err, so, se) => {
      if (err) return sendJSON(res, 500, { error: 'control failed', detail: String(se || err) });
      if (action === 'resume') kickWorker();
      return sendJSON(res, 200, { ok: true, action, out: String(so).trim() });
    });
  }

  // ---- Desk power: the laptop's screen + USB peripherals, as one switch -------
  // Driven from the phone, so it has to feel like a switch and not a request. The
  // work is one command over an SSH connection machine/lib.js keeps multiplexed
  // and warm, which is ~0.1-0.3s rather than the 0.3-2.6s a fresh handshake costs.
  //
  // Deliberately async: `ssh` in that module is spawnSync, and this server is
  // single-threaded — a sync call here would freeze every other request for the
  // length of the round trip, which on a bad Tailscale day was 20 seconds.
  //
  // Safe to drive blind: the laptop's built-in keyboard and touchpad are on the
  // internal bus, not the hub being switched, so there is no way to lock the box
  // out of reach of its own keyboard.
  // ---- Live view (a frame of the laptop's screen, or of the phone it drives) --
  //
  // Deliberately NOT VNC. The noVNC route works but costs a password prompt and a
  // trip out to another page, which is three taps and a keyboard for the question
  // "is it still going". This hands back one JPEG, so the deck can show the screen
  // inline under the machine card and stay a single surface.
  //
  // Two consequences worth stating: it goes over the SAME ssh hop the rest of the
  // Hardware card uses, so it works from ANY device that can open the deck rather
  // than only from one on the tailnet; and it is view-only, which the fallback
  // mirrors still exist to cover.
  //
  // base64 because sshAsync speaks text — raw JPEG bytes through it come back
  // mangled. ~33% overhead on a 5-13KB frame is not worth a second transport.
  const MIRROR_SRC = {
    // :1 is the headless display the phone mirror draws on; we own it, no cookie.
    // The phone mirror is ON DEMAND. It stays disabled at boot and is started by
    // the first frame request, because scrcpy holds the phone's screen on and the
    // hub only trickles ~100mA — left running it flattens the phone (it did, on
    // 2026-08-18, from 44% to 3%). The reaper below stops it again once nobody is
    // looking, so the phone is only ever awake while you are watching it.
    //
    // And it refuses below 20%: the whole failure was a mirror that kept drawing
    // while the battery keeper was already trying to charge. Starting it in that
    // state would just re-run the incident.
    // scrcpy 1.25 allows ONE connection to a device, and the desk mirror holds it
    // when it is up. Fighting for it would tear the phone off the desk screen mid-
    // use; saying so lets the deck point at the switch that is already showing it.
    phone: `[ -e /tmp/phone-desk.on ] && { echo ONDESK; exit 0; }; `
      + `systemctl is-active --quiet phone-mirror || { `
      + `L=$(adb -s 192.168.1.119:5555 shell dumpsys battery 2>/dev/null | tr -d '\r' | awk '/level:/{print $2}'); `
      // Fails CLOSED. An unreadable battery is not permission to start: on the day
      // this was written the read came back empty for a few seconds while the phone
      // re-enumerated on USB, and an empty-means-go guard cheerfully started scrcpy
      // on a 7% phone. No reading, no mirror.
      + `if [ -z "$L" ] || [ "$L" -lt 20 ]; then echo "LOWBATT:` + "${L:-?}" + `"; exit 0; fi; `
      + `sudo -n systemctl start phone-mirror; `
      // Wait for the display to actually exist rather than sleeping a guessed 3s —
      // ffmpeg hitting :1 a moment early fails the whole request with a confusing
      // "Cannot open display" that looks nothing like "still starting up".
      + `for _ in $(seq 40); do [ -e /tmp/.X11-unix/X1 ] && break; sleep 0.25; done; sleep 2; }; `
      + `ffmpeg -loglevel error -f x11grab -i :1 -frames:v 1 -vf scale=360:-1 -q:v 6 -f mjpeg - | base64 -w0`,
    // :0 belongs to lightdm, so reading it needs that session's auth cookie.
    desktop: "sudo -n env XAUTHORITY=/var/run/lightdm/root/:0 ffmpeg -loglevel error -f x11grab -i :0 -frames:v 1 -vf scale=640:-1 -q:v 6 -f mjpeg - | base64 -w0",
  };
  // One capture per source at a time. The deck polls on a timer, and a slow frame
  // on a 2-core box would otherwise let requests stack until ffmpeg is competing
  // with itself for the CPU it is trying to photograph.
  if (p === '/api/mirror' && req.method === 'GET') {
    const a = auth(req); if (!a.ok) return sendJSON(res, 401, { error: a.reason });
    const q = new URL(req.url, `http://${req.headers.host}`).searchParams;
    const src = MIRROR_SRC[q.get('src')] ? q.get('src') : null;
    if (!src) return sendJSON(res, 400, { error: 'src must be phone|desktop' });
    let mlib; try { mlib = require('/opt/empire/automation-lab/automations/machine/lib.js'); }
    catch (e) { return sendJSON(res, 500, { error: 'machine lib unavailable' }); }
    if (!mirrorInflight[src]) {
      mirrorInflight[src] = mlib.sshAsync(MIRROR_SRC[src], { timeout: 20000 })
        .finally(() => { mirrorInflight[src] = null; });
    }
    if (src === 'phone') phoneWantedAt = Date.now();
    const r = await mirrorInflight[src];
    if (!r.ok || !r.out) return sendJSON(res, 502, { error: 'no frame', detail: String(r.err || '').slice(0, 200) });
    if (/^ONDESK/m.test(r.out.trim())) {
      phoneWantedAt = 0;
      return sendJSON(res, 409, { error: 'phone is on the desk screen — flip that switch off to watch it here' });
    }
    // Told, not guessed: the laptop reports the level it refused at, so the deck
    // can say "phone at 8%" instead of a generic failure the user cannot act on.
    const low = /^LOWBATT:(\d+|\?)/m.exec(r.out.trim());
    if (low) {
      phoneWantedAt = 0;
      return sendJSON(res, 409, { error: low[1] === '?'
        ? "can't read the phone's battery — not starting"
        : `phone at ${low[1]}% — charging first` });
    }
    const buf = Buffer.from(r.out.trim(), 'base64');
    // A truncated or empty grab decodes to a few stray bytes rather than failing,
    // and an <img> given those shows a broken icon with no way to tell why.
    if (buf.length < 512) return sendJSON(res, 502, { error: 'frame too small — display may be gone' });
    res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' });
    return res.end(buf);
  }

  if (p === '/api/desk' && req.method === 'POST') {
    const a = auth(req); if (!a.ok) return sendJSON(res, 401, { error: a.reason });
    let j = {}; try { j = JSON.parse(await readBody(req) || '{}'); } catch {}
    const action = ['on', 'off', 'toggle', 'status'].includes(j.action) ? j.action : null;
    if (!action) return sendJSON(res, 400, { error: 'action must be on|off|toggle|status' });
    let mlib; try { mlib = require('/opt/empire/automation-lab/automations/machine/lib.js'); }
    catch (e) { return sendJSON(res, 500, { error: 'machine lib unavailable', detail: String(e.message || e) }); }
    const r = await mlib.sshAsync(`/usr/local/bin/desk ${action}`, { timeout: 25000 });
    if (!r.ok) return sendJSON(res, 502, { error: 'laptop unreachable', detail: r.err.slice(0, 200) });
    // `status` answers JSON, the verbs answer a bare word; normalise so the button
    // gets the same shape whichever it called.
    let state = r.out;
    try { const parsed = JSON.parse(r.out); state = parsed.state; return sendJSON(res, 200, { ok: true, action, state, detail: parsed }); }
    catch {}
    return sendJSON(res, 200, { ok: true, action, state });
  }

  // ---- Phone on the desk monitor --------------------------------------------
  // The same P20 the deck can already watch inline, thrown up on the laptop's own
  // screen instead — for when you are sitting at the desk and want the phone big,
  // not a 360px frame on the phone you are holding.
  //
  // It rides the desk switch on purpose. The laptop refuses to start it while the
  // monitor is dark, and `desk off` kills it, so the mirror can never outlive the
  // screen it is drawn on. The deck hides the switch in that state too — this is
  // the half that cannot be skipped by a stale page.
  if (p === '/api/phone-desk' && req.method === 'POST') {
    const a = auth(req); if (!a.ok) return sendJSON(res, 401, { error: a.reason });
    let j = {}; try { j = JSON.parse(await readBody(req) || '{}'); } catch {}
    const action = ['on', 'off', 'status'].includes(j.action) ? j.action : null;
    if (!action) return sendJSON(res, 400, { error: 'action must be on|off|status' });
    let mlib; try { mlib = require('/opt/empire/automation-lab/automations/machine/lib.js'); }
    catch (e) { return sendJSON(res, 500, { error: 'machine lib unavailable' }); }
    // Longer than the desk switch's 25s: starting the mirror pushes the scrcpy
    // server to the phone and waits for a window, which is ~4-8s on a good day and
    // twice that when the first attempt loses the socket race and retries.
    const r = await mlib.sshAsync(`/usr/local/bin/phone-desk ${action}`, { timeout: 45000 });
    if (!r.ok && !r.out) return sendJSON(res, 502, { error: 'laptop unreachable', detail: String(r.err || '').slice(0, 200) });
    const out = String(r.out || '').trim();
    // Told, not guessed — the laptop says WHY it refused, so the deck can put the
    // actual reason under the switch instead of a generic failure.
    const low = /^LOWBATT:(\d+|\?)/m.exec(out);
    if (low) return sendJSON(res, 409, { error: low[1] === '?'
      ? "can't read the phone's battery — not starting"
      : `phone at ${low[1]}% — charging first` });
    if (/^DESKASLEEP/m.test(out)) return sendJSON(res, 409, { error: 'desk is asleep' });
    if (/^NOPHONE/m.test(out)) return sendJSON(res, 409, { error: "can't reach the phone" });
    if (!/^(on (usb|wifi)|off)$/m.test(out)) return sendJSON(res, 502, { error: 'mirror did not start', detail: out.slice(0, 200) });
    const mirror = /^on /m.test(out) ? 1 : 0;
    // Which transport it got is the difference between smooth and a slideshow, so
    // the deck says so rather than leaving Tris to guess why it looks bad today.
    const link = /^on usb/m.test(out) ? 'usb' : /^on wifi/m.test(out) ? 'wifi' : null;
    if (action !== 'status') mirrorSet = { value: mirror, link, at: Date.now() };
    return sendJSON(res, 200, { ok: true, action, mirror, link });
  }

  // ---- Public lead capture (unauthenticated on purpose — fed by public venture
  // sites, e.g. the valeting location-page network on GitHub Pages) ----------
  if (p === '/api/lead' && req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'content-type',
    });
    return res.end();
  }
  if (p === '/api/lead' && req.method === 'POST') {
    res.setHeader('access-control-allow-origin', '*');
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
    const now = Date.now();
    leadHits.set(ip, (leadHits.get(ip) || []).filter(t => now - t < 3600e3));
    if (leadHits.get(ip).length >= 5) return sendJSON(res, 429, { error: 'too many requests, try again later' });
    let j = {}; try { j = JSON.parse(await readBody(req) || '{}'); } catch {}
    if (j.hp) return sendJSON(res, 200, { ok: true }); // honeypot tripped — pretend success, drop silently
    const name = String(j.name || '').trim().slice(0, 100);
    const contact = String(j.phone || j.email || '').trim().slice(0, 100);
    const venture = String(j.venture || 'unknown').trim().slice(0, 60);
    const town = String(j.town || '').trim().slice(0, 60);
    const message = String(j.message || '').trim().slice(0, 1000);
    if (!name || !contact) return sendJSON(res, 400, { error: 'name and phone/email required' });
    leadHits.get(ip).push(now);
    const lead = { ts: new Date().toISOString(), venture, town, name, contact, message, ip };
    try { fs.appendFileSync(path.join(ATOM, 'state', 'leads.jsonl'), JSON.stringify(lead) + '\n'); }
    catch (e) { return sendJSON(res, 500, { error: 'write failed' }); }
    try {
      const { sendMessage } = require(path.join(ATOM, 'notify.js'));
      sendMessage(`🧽 New lead [${venture}${town ? '/' + town : ''}]: ${name} — ${contact}${message ? '\n"' + message + '"' : ''}`)
        .catch(() => {}); // best-effort — lead is already saved to disk either way
    } catch {}
    return sendJSON(res, 200, { ok: true });
  }

  // static files (dashboard)
  let file = p === '/' ? '/index.html' : p;
  const full = path.join(STATIC_DIR, path.normalize(file));
  if (!full.startsWith(STATIC_DIR)) return sendJSON(res, 403, { error: 'forbidden' });
  fs.readFile(full, (err, data) => {
    if (err) return sendJSON(res, 404, { error: 'not found' });
    // Telegram's webview keeps a Mini App page across opens, and with no cache
    // header at all a browser is free to heuristically cache it for as long as it
    // likes. That turns "I shipped a fix" into "Tris still sees the old deck and
    // has no way to know" — the failure mode where the deck lies about itself.
    // no-cache is revalidate-every-time, NOT no-store: the 304 still saves the
    // 235KB transfer when nothing has changed.
    const ext = path.extname(full);
    res.writeHead(200, {
      'content-type': CT[ext] || 'application/octet-stream',
      'cache-control': ext === '.html' ? 'no-cache' : 'max-age=300',
    });
    res.end(data);
  });
});
server.listen(PORT, HOST, () => console.log(`agent-deck server on http://${HOST}:${PORT}  (atom=${ATOM}, auth=${DEV_NO_AUTH ? 'DEV-OFF' : 'telegram'})`));
