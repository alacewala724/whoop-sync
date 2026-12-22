// Upserts daily rows into the Notion "Daily Log" database, one page per date.
// Only WHOOP columns are written; weight, food, notes and anything logged from chat are left alone.

const API = 'https://api.notion.com/v1';
const VERSION = '2022-06-28';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, p, body, attempt = 0) {
  const r = await fetch(API + p, {
    method,
    headers: { Authorization: `Bearer ${process.env.NOTION_TOKEN}`, 'Notion-Version': VERSION, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if ((r.status === 429 || r.status >= 500) && attempt < 5) {
    await sleep(Number(r.headers.get('retry-after') || 2) * 1000 * (attempt + 1));
    return call(method, p, body, attempt + 1);
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Notion ${method} ${p} failed (${r.status}): ${j.message || ''}`);
  await sleep(350); // Notion allows about 3 requests a second
  return j;
}

const db = () => process.env.NOTION_DATABASE_ID;
const num = (v) => (v == null ? undefined : { number: v });
const txt = (v) => ({ rich_text: v ? [{ type: 'text', text: { content: String(v).slice(0, 1900) } }] : [] });

export async function existingByDate(from, to) {
  const map = new Map(); let cursor;
  do {
    const j = await call('POST', `/databases/${db()}/query`, {
      filter: { and: [{ property: 'Date', date: { on_or_after: from } }, { property: 'Date', date: { on_or_before: to } }] },
      page_size: 100, start_cursor: cursor,
    });
    for (const p of j.results) {
      const d = p.properties?.Date?.date?.start?.slice(0, 10);
      if (d) map.set(d, { id: p.id, sources: (p.properties?.Source?.multi_select || []).map((o) => o.name) });
    }
    cursor = j.has_more ? j.next_cursor : undefined;
  } while (cursor);
  return map;
}

function whoopProps(r) {
  const p = {
    'Recovery %': num(r.recovery), 'HRV (ms)': num(r.hrv), 'RHR (bpm)': num(r.rhr), Strain: num(r.strain),
    'Asleep (h)': num(r.asleep), 'Sleep perf %': num(r.sleepPerf), 'Sleep consistency %': num(r.sleepConsistency),
    'Burned (kcal)': num(r.burned), Lifts: num(r.lifts), 'Workout min': num(r.workoutMin), 'Zone 2 min': num(r.zone2Min), 'Zone 3+ min': num(r.zone3Min),
    'Sleep onset': txt(r.sleepOnset), Workouts: txt(r.workouts.join(', ')),
  };
  if (r.steps != null) p.Steps = num(r.steps);
  for (const k of Object.keys(p)) if (p[k] === undefined) delete p[k];
  return p;
}

export async function upsertDays(rows) {
  if (!rows.length) return { created: 0, updated: 0 };
  const existing = await existingByDate(rows[0].day, rows[rows.length - 1].day);
  let created = 0, updated = 0;
  for (const r of rows) {
    const props = whoopProps(r);
    const ex = existing.get(r.day);
    if (ex) {
      const sources = [...new Set([...ex.sources, 'whoop'])];
      await call('PATCH', `/pages/${ex.id}`, { properties: { ...props, Source: { multi_select: sources.map((name) => ({ name })) } } });
      updated++;
    } else {
      await call('POST', '/pages', {
        parent: { database_id: db() },
        properties: {
          ...props,
          Day: { title: [{ type: 'text', text: { content: r.day } }] },
          Date: { date: { start: r.day } },
          Source: { multi_select: [{ name: 'whoop' }] },
        },
      });
      created++;
    }
  }
  return { created, updated };
}
