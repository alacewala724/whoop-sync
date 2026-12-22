// WHOOP API v2 client with rotating refresh tokens kept in a file.
import fs from 'node:fs/promises';
import path from 'node:path';

const AUTH_URL = 'https://api.prod.whoop.com/oauth/oauth2/auth';
const TOKEN_URL = 'https://api.prod.whoop.com/oauth/oauth2/token';
const API = 'https://api.prod.whoop.com/developer';
export const SCOPES = 'offline read:recovery read:cycles read:workout read:sleep read:profile read:body_measurement';

const env = (k, d) => process.env[k] ?? d;
const tokenFile = () => env('TOKEN_FILE', './tokens.json');

export function authUrl(state) {
  const u = new URL(AUTH_URL);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', env('WHOOP_CLIENT_ID'));
  u.searchParams.set('redirect_uri', env('WHOOP_REDIRECT_URI'));
  u.searchParams.set('scope', SCOPES);
  u.searchParams.set('state', state);
  return u.toString();
}

async function readTokens() {
  try { return JSON.parse(await fs.readFile(tokenFile(), 'utf8')); } catch { return null; }
}
async function writeTokens(t) {
  await fs.mkdir(path.dirname(tokenFile()), { recursive: true });
  const tmp = tokenFile() + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(t), { mode: 0o600 });
  await fs.rename(tmp, tokenFile());
}
export async function isConnected() { return !!(await readTokens())?.refresh_token; }

async function tokenRequest(params) {
  const body = new URLSearchParams({
    client_id: env('WHOOP_CLIENT_ID'), client_secret: env('WHOOP_CLIENT_SECRET'), ...params,
  });
  const r = await fetch(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`WHOOP token request failed (${r.status}): ${j.error_description || j.error || 'no access token'}`);
  const t = { access_token: j.access_token, refresh_token: j.refresh_token, expires_at: Date.now() + (j.expires_in ?? 3600) * 1000 - 60_000 };
  await writeTokens(t);
  return t;
}

export async function exchangeCode(code) {
  return tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: env('WHOOP_REDIRECT_URI') });
}

// Refresh tokens rotate and a second simultaneous refresh fails, so refreshes are serialized.
let refreshing = null;
async function accessToken() {
  const t = await readTokens();
  if (!t?.refresh_token) throw new Error('WHOOP is not connected yet. Open /connect?key=ADMIN_KEY first.');
  if (t.access_token && t.expires_at > Date.now()) return t.access_token;
  if (!refreshing) {
    refreshing = tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token, scope: 'offline' })
      .finally(() => { refreshing = null; });
  }
  return (await refreshing).access_token;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(p, query = {}, attempt = 0) {
  const u = new URL(API + p);
  for (const [k, v] of Object.entries(query)) if (v != null) u.searchParams.set(k, v);
  const r = await fetch(u, { headers: { Authorization: `Bearer ${await accessToken()}` } });
  if (r.status === 429 && attempt < 5) { await sleep(15_000 * (attempt + 1)); return get(p, query, attempt + 1); }
  if (r.status === 401 && attempt < 1) {
    const t = await readTokens(); if (t) { t.expires_at = 0; await writeTokens(t); }
    return get(p, query, attempt + 1);
  }
  if (!r.ok) throw new Error(`WHOOP ${p} failed (${r.status})`);
  return r.json();
}

// Collect every record in [start, end) from a paginated collection endpoint.
export async function collect(p, start, end) {
  const out = []; let nextToken;
  do {
    const j = await get(p, { limit: 25, start: start.toISOString(), end: end?.toISOString(), nextToken });
    out.push(...(j.records || []));
    nextToken = j.next_token || undefined;
    await sleep(700); // stays well under WHOOP's 100 requests a minute
  } while (nextToken);
  return out;
}

export const profile = () => get('/v2/user/profile/basic');
export const bodyMeasurement = () => get('/v2/user/measurement/body');
