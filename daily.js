// Turns WHOOP v2 records into one row per day, the same way the WHOOP CSV export was mapped.
// Day = local date the main sleep ended (you woke up); a cycle with no sleep uses its start + 6 h.

const LIFTS = new Set(['weightlifting', 'strength_trainer', 'powerlifting', 'functional_fitness', 'weightlifting_msk']);
const MS_H = 3_600_000;

function offsetMs(tz, fallback) {
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(tz || fallback || '+00:00');
  if (!m) return 0;
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) * 60_000;
}
const local = (iso, tz, fb) => new Date(new Date(iso).getTime() + offsetMs(tz, fb));
const ymd = (d) => d.toISOString().slice(0, 10);
const hhmm = (d) => d.toISOString().slice(11, 16);
const r2 = (x) => Math.round(x * 100) / 100;

export function buildDays({ cycles, recoveries, sleeps, workouts }, fallbackTz = '-05:00') {
  const sleepById = new Map(sleeps.filter((s) => !s.nap).map((s) => [String(s.id), s]));
  const recByCycle = new Map(recoveries.map((r) => [String(r.cycle_id), r]));
  const days = new Map();
  const cycleDay = [];

  for (const c of cycles) {
    const rec = recByCycle.get(String(c.id));
    const sl = rec?.sleep_id != null ? sleepById.get(String(rec.sleep_id))
      : sleeps.find((s) => !s.nap && new Date(s.start) >= new Date(c.start) && (!c.end || new Date(s.start) < new Date(c.end)));
    const tz = c.timezone_offset || sl?.timezone_offset;
    const day = sl?.end ? ymd(local(sl.end, sl.timezone_offset || tz, fallbackTz))
      : ymd(new Date(local(c.start, tz, fallbackTz).getTime() + 6 * MS_H));
    cycleDay.push({ start: new Date(c.start), end: c.end ? new Date(c.end) : null, day });

    const row = days.get(day) || { day, lifts: 0, workoutMin: 0, zone2Min: 0, zone3Min: 0, workouts: [] };
    const cs = c.score || {};
    if (cs.strain != null) row.strain = r2(cs.strain);
    if (cs.kilojoule != null) row.burned = Math.round(cs.kilojoule / 4.184);
    if (c.step_count != null) row.steps = c.step_count;
    const rs = rec?.score;
    if (rs) {
      if (rs.recovery_score != null) row.recovery = Math.round(rs.recovery_score);
      if (rs.hrv_rmssd_milli != null) row.hrv = Math.round(rs.hrv_rmssd_milli);
      if (rs.resting_heart_rate != null) row.rhr = Math.round(rs.resting_heart_rate);
    }
    const ss = sl?.score;
    if (ss) {
      const st = ss.stage_summary || {};
      const asleep = (st.total_light_sleep_time_milli || 0) + (st.total_slow_wave_sleep_time_milli || 0) + (st.total_rem_sleep_time_milli || 0);
      if (asleep) row.asleep = r2(asleep / MS_H);
      if (ss.sleep_performance_percentage != null) row.sleepPerf = Math.round(ss.sleep_performance_percentage);
      if (ss.sleep_consistency_percentage != null) row.sleepConsistency = Math.round(ss.sleep_consistency_percentage);
    }
    if (sl?.start) row.sleepOnset = hhmm(local(sl.start, sl.timezone_offset || tz, fallbackTz));
    days.set(day, row);
  }

  for (const w of workouts) {
    const ws = new Date(w.start);
    const cd = cycleDay.find((c) => ws >= c.start && (!c.end || ws < c.end));
    if (!cd) continue;
    const row = days.get(cd.day);
    const min = Math.round((new Date(w.end) - ws) / 60_000);
    row.workoutMin += min;
    row.zone2Min += Math.round((w.score?.zone_durations?.zone_two_milli || 0) / 60_000);
    const zd = w.score?.zone_durations || {};
    row.zone3Min += Math.round(((zd.zone_three_milli || 0) + (zd.zone_four_milli || 0) + (zd.zone_five_milli || 0)) / 60_000);
    const sport = String(w.sport_name || 'activity').toLowerCase();
    if (LIFTS.has(sport)) row.lifts += 1;
    const name = sport.replace(/_/g, ' ').replace(/^./, (x) => x.toUpperCase());
    row.workouts.push(`${name} ${min}m`);
  }
  return [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
}
