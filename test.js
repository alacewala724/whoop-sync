// Offline test: fakes WHOOP and Notion, then runs connect, sync and the MCP endpoint.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-'));
Object.assign(process.env, {
  NODE_ENV: 'test', WHOOP_CLIENT_ID: 'id', WHOOP_CLIENT_SECRET: 'secret', WHOOP_REDIRECT_URI: 'https://x.test/callback',
  NOTION_TOKEN: 'n', NOTION_DATABASE_ID: 'db', ADMIN_KEY: 'k'.repeat(30), TOKEN_FILE: path.join(dir, 'tokens.json'),
});

const notionPages = new Map([['2026-12-21', { id: 'p1', sources: ['chat'] }]]);
const writes = [];
let refreshCount = 0;
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
  if (u.pathname === '/oauth/oauth2/token') {
    const p = new URLSearchParams(opts.body);
    if (p.get('grant_type') === 'refresh_token') refreshCount++;
    return json({ access_token: 'at' + refreshCount, refresh_token: 'rt' + refreshCount, expires_in: 3600 });
  }
  if (u.host === 'api.prod.whoop.com') {
    const p = u.pathname.replace('/developer', '');
    if (p === '/v2/cycle') return json({ records: [
      { id: 1, start: '2026-12-21T06:26:00.000Z', end: '2026-12-22T06:10:00.000Z', timezone_offset: '-05:00', score: { strain: 9.1, kilojoule: 8368, average_heart_rate: 60 } },
      { id: 2, start: '2026-12-22T06:10:00.000Z', end: null, timezone_offset: '-05:00', score: { strain: 2.2, kilojoule: 2000 } },
    ] });
    if (p === '/v2/recovery') return json({ records: [
      { cycle_id: 1, sleep_id: 's1', score: { recovery_score: 38, resting_heart_rate: 46, hrv_rmssd_milli: 92.4 } },
      { cycle_id: 2, sleep_id: 's2', score: { recovery_score: 71, resting_heart_rate: 50, hrv_rmssd_milli: 80 } },
    ] });
    if (p === '/v2/activity/sleep') return json({ records: [
      { id: 's1', start: '2026-12-21T06:26:00.000Z', end: '2026-12-21T10:33:00.000Z', nap: false, timezone_offset: '-05:00', score: { stage_summary: { total_light_sleep_time_milli: 5340000, total_slow_wave_sleep_time_milli: 6180000, total_rem_sleep_time_milli: 2820000 }, sleep_performance_percentage: 39, sleep_consistency_percentage: 57 } },
      { id: 's2', start: '2026-12-22T06:10:00.000Z', end: '2026-12-22T13:40:00.000Z', nap: false, timezone_offset: '-05:00', score: { stage_summary: { total_light_sleep_time_milli: 12600000, total_slow_wave_sleep_time_milli: 7200000, total_rem_sleep_time_milli: 5400000 }, sleep_performance_percentage: 80 } },
    ], next_token: null });
    if (p === '/v2/activity/workout') return json({ records: [
      { start: '2026-12-21T20:00:00.000Z', end: '2026-12-21T20:50:00.000Z', sport_name: 'weightlifting', score: { strain: 9, zone_durations: { zone_two_milli: 300000 } } },
      { start: '2026-12-21T23:00:00.000Z', end: '2026-12-21T23:45:00.000Z', sport_name: 'running', score: { zone_durations: { zone_two_milli: 1800000 } } },
    ] });
    return json({ error: 'nope' }, 404);
  }
  if (u.host === 'api.notion.com') {
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (u.pathname.endsWith('/query')) return json({ results: [...notionPages].map(([d, p]) => ({ id: p.id, properties: { Date: { date: { start: d } }, Source: { multi_select: p.sources.map((name) => ({ name })) } } })), has_more: false });
    writes.push({ method: opts.method, path: u.pathname, body });
    return json({ id: 'new' });
  }
  throw new Error('unexpected fetch ' + url);
};

const { exchangeCode, isConnected } = await import('./whoop.js');
const { sync, handleRpc } = await import('./server.js');

assert.equal(await isConnected(), false);
await exchangeCode('code');
assert.equal(await isConnected(), true);

const out = await sync(3);
assert.equal(out.ok, true, JSON.stringify(out));
assert.equal(out.rows, 2);
assert.equal(out.updated, 1); assert.equal(out.created, 1);
const upd = writes.find((w) => w.method === 'PATCH');
assert.equal(upd.body.properties['Recovery %'].number, 38);
assert.equal(upd.body.properties['HRV (ms)'].number, 92);
assert.equal(upd.body.properties.Lifts.number, 1);
assert.equal(upd.body.properties['Zone 2 min'].number, 35);
assert.equal(upd.body.properties['Workout min'].number, 95);
assert.equal(upd.body.properties['Asleep (h)'].number, 3.98);
assert.equal(upd.body.properties['Sleep onset'].rich_text[0].text.content, '01:26');
assert.deepEqual(upd.body.properties.Source.multi_select.map((x) => x.name).sort(), ['chat', 'whoop']);
assert.equal(upd.body.properties['Weight (lb)'], undefined, 'never touches weight');
const created = writes.find((w) => w.method === 'POST' && w.path === '/v1/pages');
assert.equal(created.body.properties.Date.date.start, '2026-12-22');
assert.equal(created.body.properties['Recovery %'].number, 71);

const init = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
assert.equal(init.result.serverInfo.name, 'whoop-sync');
assert.equal(await handleRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
const list = await handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
assert.equal(list.result.tools.length, 4);
const recent = await handleRpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'whoop_recent_days', arguments: { days: 3 } } });
assert.equal(recent.result.isError, false);
assert.equal(JSON.parse(recent.result.content[0].text).length, 2);
const status = await handleRpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'whoop_status' } });
assert.equal(JSON.parse(status.result.content[0].text).connected, true);
console.log('all tests passed');
