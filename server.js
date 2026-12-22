// whoop-sync: connects to WHOOP with its official OAuth, copies daily WHOOP data into the
// Notion Daily Log, and offers a small MCP endpoint so Claude can sync or read WHOOP on request.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { authUrl, exchangeCode, isConnected, collect, bodyMeasurement } from './whoop.js';
import { buildDays } from './daily.js';
import { upsertDays } from './notion.js';

const PORT = Number(process.env.PORT || 3000);
const EVERY_MIN = Number(process.env.SYNC_EVERY_MIN || 180);
const BACKFILL_VERSION = 2; // 2: adds Zone 3+ min
const SYNC_DAYS = Number(process.env.SYNC_DAYS || 4);
const TZ = process.env.TZ_FALLBACK || '-05:00';
const STATE_FILE = path.join(path.dirname(process.env.TOKEN_FILE || './tokens.json'), 'whoop-sync-state.json');

const required = ['WHOOP_CLIENT_ID', 'WHOOP_CLIENT_SECRET', 'WHOOP_REDIRECT_URI', 'NOTION_TOKEN', 'NOTION_DATABASE_ID', 'ADMIN_KEY'];
const missing = required.filter((k) => !process.env[k]);
if (missing.length) console.warn('Missing variables:', missing.join(', '));
// Keys are compared after trimming spaces, quotes and <> so a stray space or bracket doesn't lock you out.
const cleanKey = (k) => String(k || '').trim().replace(/^[<"'\s]+|[>"'\s]+$/g, '');
const ADMIN = cleanKey(process.env.ADMIN_KEY);
const MIN_KEY = 12;
if (ADMIN.length < MIN_KEY) console.warn(`ADMIN_KEY should be at least ${MIN_KEY} characters.`);

function keyOk(k) {
  const a = Buffer.from(cleanKey(k)), b = Buffer.from(ADMIN);
  return b.length >= MIN_KEY && a.length === b.length && crypto.timingSafeEqual(a, b);
}
function keyForm(msg) {
  return page(`<h2>Connect WHOOP</h2>${msg ? `<p style="color:#b00">${msg}</p>` : ''}
<form method="GET" action="/connect"><p>Paste your ADMIN_KEY from Railway:</p>
<input name="key" type="password" autocomplete="off" style="width:100%;font-size:16px;padding:8px" autofocus>
<p><button type="submit" style="font-size:16px;padding:8px 16px">Continue to WHOOP</button></p></form>`);
}
async function readState() { try { return JSON.parse(await fs.readFile(STATE_FILE, 'utf8')); } catch { return {}; } }
async function writeState(s) { await fs.mkdir(path.dirname(STATE_FILE), { recursive: true }); await fs.writeFile(STATE_FILE, JSON.stringify(s)); }

// ---- sync ----
let running = null;
export async function fetchDays(days) {
  const end = new Date();
  const start = new Date(end.getTime() - (days + 1) * 86_400_000); // one extra day so workouts find their cycle
  const [cycles, recoveries, sleeps, workouts] = [
    await collect('/v2/cycle', start, end),
    await collect('/v2/recovery', start, end),
    await collect('/v2/activity/sleep', start, end),
    await collect('/v2/activity/workout', start, end),
  ];
  const firstDay = new Date(end.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  return buildDays({ cycles, recoveries, sleeps, workouts }, TZ).filter((d) => d.day >= firstDay);
}
export function sync(days = SYNC_DAYS) {
  if (running) return running;
  running = (async () => {
    const t0 = Date.now();
    try {
      const rows = await fetchDays(days);
      const res = await upsertDays(rows);
      const out = { ok: true, days, rows: rows.length, ...res, first: rows[0]?.day, last: rows.at(-1)?.day, seconds: Math.round((Date.now() - t0) / 1000) };
      await writeState({ ...(await readState()), lastSync: new Date().toISOString(), lastResult: out });
      console.log('sync', JSON.stringify(out));
      return out;
    } catch (e) {
      const out = { ok: false, error: e.message };
      await writeState({ ...(await readState()), lastError: { at: new Date().toISOString(), message: e.message } });
      console.error('sync failed:', e.message);
      return out;
    } finally { running = null; }
  })();
  return running;
}
async function syncIfStale() {
  if (!(await isConnected())) return;
  const s = await readState();
  // One-time full backfill when a new column is added (bump BACKFILL_VERSION to rerun).
  if ((s.backfillVersion || 0) < BACKFILL_VERSION) {
    const r = await sync(730);
    if (r && r.ok !== false) await writeState({ ...(await readState()), backfillVersion: BACKFILL_VERSION });
    return;
  }
  if (!s.lastSync || Date.now() - new Date(s.lastSync).getTime() > Math.max(30, EVERY_MIN - 30) * 60_000) await sync(); // 30 min slack so a wake-up every EVERY_MIN always syncs
}

// ---- MCP (streamable HTTP, stateless, JSON responses) ----
const TOOLS = [
  { name: 'whoop_sync_now', description: 'Pull the latest WHOOP days (recovery, HRV, resting heart rate, sleep, strain, workouts) into the Notion Daily Log. Returns how many days were written.',
    inputSchema: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 730, description: 'How many days back to sync (default 4; use 730 once for a full backfill).' } } } },
  { name: 'whoop_recent_days', description: 'Read WHOOP daily data straight from WHOOP, one row per day: recovery %, HRV ms, resting HR, strain, hours asleep, sleep performance, sleep onset, lifts, workout minutes, Zone 2 minutes and workouts.',
    inputSchema: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 30, description: 'Days back, default 7.' } } } },
  { name: 'whoop_body_measurement', description: 'Read the height, weight and max heart rate stored in the WHOOP profile.', inputSchema: { type: 'object', properties: {} } },
  { name: 'whoop_status', description: 'Whether WHOOP is connected and when the last sync ran.', inputSchema: { type: 'object', properties: {} } },
];
const clamp = (v, lo, hi, d) => { const n = Number.isFinite(Number(v)) ? Math.round(Number(v)) : d; return Math.min(hi, Math.max(lo, n)); };
async function callTool(name, args = {}) {
  switch (name) {
    case 'whoop_sync_now': return sync(clamp(args.days, 1, 730, SYNC_DAYS));
    case 'whoop_recent_days': return fetchDays(clamp(args.days, 1, 30, 7));
    case 'whoop_body_measurement': return bodyMeasurement();
    case 'whoop_status': { const s = await readState(); return { connected: await isConnected(), lastSync: s.lastSync || null, lastResult: s.lastResult || null, lastError: s.lastError || null }; }
    default: throw Object.assign(new Error(`Unknown tool ${name}`), { code: -32602 });
  }
}
export async function handleRpc(msg) {
  const { id, method, params } = msg || {};
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const err = (code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  if (!method) return err(-32600, 'Invalid request');
  if (id === undefined || id === null) return null; // notification
  try {
    if (method === 'initialize') return reply({ protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'whoop-sync', version: '1.0.0' } });
    if (method === 'ping') return reply({});
    if (method === 'tools/list') return reply({ tools: TOOLS });
    if (method === 'tools/call') {
      const out = await callTool(params?.name, params?.arguments || {});
      const isError = out && out.ok === false;
      return reply({ content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: Array.isArray(out) ? { days: out } : out, isError });
    }
    return err(-32601, `Method not found: ${method}`);
  } catch (e) {
    if (e.code === -32602) return err(-32602, e.message);
    return reply({ content: [{ type: 'text', text: e.message }], isError: true });
  }
}

// ---- HTTP ----
const states = new Map(); // OAuth state -> expiry
function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}
const page = (t) => `<!doctype html><meta name=viewport content="width=device-width"><body style="font:16px system-ui;max-width:560px;margin:40px auto;padding:0 16px">${t}</body>`;
async function readBody(req) {
  let s = ''; for await (const c of req) { s += c; if (s.length > 1e6) throw new Error('Body too large'); }
  return s;
}

export const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x');
    const parts = u.pathname.split('/').filter(Boolean);
    if (u.pathname === '/health') return send(res, 200, { ok: true });
    if (u.pathname === '/') {
      const s = await readState();
      return send(res, 200, page(`<h2>whoop-sync</h2><p>WHOOP connected: <b>${(await isConnected()) ? 'yes' : 'no'}</b></p><p>Last sync: ${s.lastSync || 'never'}</p><p>Admin key: ${ADMIN.length >= MIN_KEY ? 'set' : (ADMIN ? 'too short (needs 12+ characters)' : 'missing')}</p><p><a href="/connect">Connect WHOOP</a></p>`), 'text/html');
    }
    if (u.pathname === '/connect') {
      const given = u.searchParams.get('key');
      if (!keyOk(given)) return send(res, given ? 401 : 200, keyForm(given ? "That key didn't match the ADMIN_KEY in Railway. Try copying it again." : ''), 'text/html');
      const state = crypto.randomBytes(12).toString('hex');
      states.set(state, Date.now() + 10 * 60_000);
      res.writeHead(302, { Location: authUrl(state) }); return res.end();
    }
    if (u.pathname === '/callback') {
      const state = u.searchParams.get('state'); const exp = states.get(state); states.delete(state);
      if (!exp || exp < Date.now()) return send(res, 400, page('This sign-in link expired. Open /connect?key=… again.'), 'text/html');
      if (u.searchParams.get('error')) return send(res, 400, page('WHOOP said: ' + String(u.searchParams.get('error')).replace(/[<>&]/g, '')), 'text/html');
      await exchangeCode(u.searchParams.get('code'));
      sync(730); // full backfill in the background, about 10 minutes
      return send(res, 200, page('<h2>WHOOP connected</h2><p>The first sync is copying up to two years of days into your Notion Daily Log. It takes about 10 minutes. You can close this tab.</p>'), 'text/html');
    }
    if (u.pathname === '/sync') {
      if (!keyOk(u.searchParams.get('key'))) return send(res, 401, { ok: false, error: 'unauthorized' });
      return send(res, 200, await sync(clamp(u.searchParams.get('days'), 1, 730, SYNC_DAYS)));
    }
    if (parts[0] === 'mcp') {
      let pk = parts[1]; try { pk = decodeURIComponent(pk || ''); } catch {}
      if (!keyOk(pk)) return send(res, 401, { error: 'unauthorized' });
      if (req.method === 'GET') { res.writeHead(405, { Allow: 'POST' }); return res.end(); }
      if (req.method === 'DELETE') { res.writeHead(200); return res.end(); }
      if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
      const raw = await readBody(req);
      let msg; try { msg = JSON.parse(raw); } catch { return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
      const out = Array.isArray(msg) ? (await Promise.all(msg.map(handleRpc))).filter(Boolean) : await handleRpc(msg);
      if (!out || (Array.isArray(out) && !out.length)) { res.writeHead(202); return res.end(); }
      return send(res, 200, out);
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: 'server error' });
  }
});

if (process.env.NODE_ENV !== 'test') {
  server.listen(PORT, () => console.log(`whoop-sync listening on ${PORT}`));
  setTimeout(() => syncIfStale().catch(() => {}), 5_000);
  setInterval(() => syncIfStale().catch(() => {}), 15 * 60_000);
}
