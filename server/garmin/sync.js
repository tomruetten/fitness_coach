// Holt neue Aktivitäten und Tageswerte von Garmin und schreibt sie in den Speicher.
import { MAX_DAYS, MAX_PAGE } from './client.js';
import { activityFromFit } from './fit.js';
import { addDays, diffDays } from '../engine/dates.js';
import { DEFAULT_SETTINGS } from '../engine/config.js';
import { kcalFrom } from '../engine/energy.js';

const todayIn = (tz) => new Intl.DateTimeFormat('sv-SE', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

/** Garmin verpackt Listen je Endpunkt unterschiedlich: Array, {data}, {hrvSummaries} usw. */
export function listOf(x, ...keys) {
  if (Array.isArray(x)) return x;
  if (!x || typeof x !== 'object') return [];
  for (const k of [...keys, 'data']) if (Array.isArray(x[k])) return x[k];
  const arr = Object.values(x).find((v) => Array.isArray(v));
  return arr || [];
}

/** Tageswerte aus den drei Garmin-Antworten in eine Zeile je Datum umrechnen. */
export function mapHealth({ summaries, sleeps, hrvs }) {
  const by = {};
  const put = (date, o) => { if (date) by[date] = { ...(by[date] || { date }), ...o }; };
  for (const s of listOf(summaries, 'dailySummaries', 'dailyStats')) {
    const hr = s.heartRate || {};
    const bb = s.bodyBattery || {};
    put(s.calendarDate, {
      resting_hr: hr.restingValue ?? null,
      body_battery_max: bb.maxValue ?? null,
      body_battery_min: bb.minValue ?? null,
      stress_avg: s.stress?.avgLevel ?? null,
      steps: s.movement?.steps?.value ?? null,
    });
  }
  for (const s of listOf(sleeps, 'dailySleepDTOs', 'dailySleepSummaries')) {
    if (s.sleepTimeSeconds) put(s.calendarDate, { sleep_s: s.sleepTimeSeconds, sleep_deep_s: s.deepSleepSeconds ?? null, sleep_avg_hr: s.avgHeartRate ?? null });
  }
  const hrvList = listOf(hrvs, 'hrvSummaries');
  for (const h of hrvList) if (h.lastNightAvg != null) put(h.calendarDate, { hrv_avg: h.lastNightAvg, hrv_status: h.status ?? null });
  return Object.values(by).filter((r) => Object.keys(r).length > 1);
}

function windows(start, end, maxDays) {
  const out = [];
  for (let s = start; diffDays(end, s) >= 0; s = addDays(s, maxDays)) out.push([s, diffDays(end, addDays(s, maxDays - 1)) < 0 ? end : addDays(s, maxDays - 1)]);
  return out;
}

export async function syncHealth(client, store, { from, to }) {
  let rows = [];
  const errs = [];
  const part = async (fn, max) => {
    const out = [];
    for (const [a, b] of windows(from, to, max)) {
      try { out.push(await fn(a, b)); } catch (e) { out.push(null); errs.push(e.message); console.warn('Garmin-Teilabruf fehlgeschlagen:', e.message); }
    }
    return out;
  };
  const summaries = await part((a, b) => client.dailySummaries(a, b), MAX_DAYS.summaries);
  const sleeps = await part((a, b) => client.sleepSummaries(a, b), MAX_DAYS.sleep);
  const hrvs = await part((a, b) => client.hrvSummaries(a, b), MAX_DAYS.hrv);
  rows = mapHealth({
    summaries: summaries.flatMap((x) => listOf(x, 'dailySummaries', 'dailyStats')),
    sleeps: sleeps.flatMap((x) => listOf(x, 'dailySleepDTOs', 'dailySleepSummaries')),
    hrvs: hrvs.flatMap((x) => listOf(x, 'hrvSummaries')),
  });
  if (rows.length) await store.upsertDays(rows);
  try { // Garmin-Kalorien (falls die Antwort sie enthält) zum Abgleich mit der eigenen Schätzung merken
    const gk = kcalFrom(summaries.flatMap((x) => listOf(x, 'dailySummaries', 'dailyStats')));
    if (Object.keys(gk).length) {
      const old = (await store.getSetting('garmin_kcal')) || {};
      const merged = { ...old, ...gk };
      const keep = Object.keys(merged).sort().slice(-90);
      await store.setSetting('garmin_kcal', Object.fromEntries(keep.map((k) => [k, merged[k]])));
    }
  } catch (e) { console.warn('Garmin-Kalorien nicht gelesen:', e.message); }
  const cnt = (k) => rows.filter((r) => r[k] != null).length;
  return { rows: rows.length, hrv: cnt('hrv_avg'), rhr: cnt('resting_hr'), sleep: cnt('sleep_s'), errors: [...new Set(errs)].slice(0, 3), failed: [summaries, sleeps, hrvs].reduce((n, a) => n + a.filter((x) => x == null).length, 0) };
}

/**
 * Ein Synchronisationsschritt. Verarbeitet höchstens `maxNew` neue Aktivitäten, damit die Serverfunktion
 * unter dem Zeitlimit bleibt. `remaining > 0` heißt: erneut aufrufen.
 */
export async function runSync(client, store, { settings = {}, maxNew = 6, historyFrom = null, deadlineMs = 45000 } = {}) {
  const started = Date.now();
  const s = { ...DEFAULT_SETTINGS, ...settings };
  const tz = s.timezone;
  const today = todayIn(tz);
  const lastSync = await store.getSetting('last_sync');
  const from = historyFrom || (lastSync?.date ? addDays(lastSync.date, -3) : addDays(today, -60));

  // 1. Aktivitätenliste seitenweise
  const wanted = [];
  for (let start = 0; ; start += MAX_PAGE) {
    const page = await client.searchActivities({ start, limit: MAX_PAGE, startDate: from, endDate: addDays(today, 1) });
    if (!page?.length) break;
    for (const a of page) wanted.push(a.activityId);
    if (page.length < MAX_PAGE) break;
  }
  const missing = [];
  for (const id of wanted) if (!(await store.hasActivity(id))) missing.push(id);

  // 2. Neue Aktivitäten: FIT laden und auswerten
  let added = 0;
  const errors = [];
  for (const id of missing) {
    if (added >= maxNew || Date.now() - started > deadlineMs) break;
    try {
      const fit = await client.downloadFit(id);
      const row = await activityFromFit(fit, { activityId: id, lthr: s.lthr, tz });
      await store.upsertActivities([row]);
      added++;
    } catch (e) {
      errors.push({ id, error: e.message });
      if (/Garmin lehnte|Garmin sperrt|Token-Abruf|nicht erreichbar|401|403/.test(e.message)) throw e;
    }
  }
  // 2b. Ältere Läufe einmalig mit der erweiterten Auswertung (best.v = 4: Splits in reiner Laufzeit) nachrechnen: Bestleistungen über
  //     5–60 min, harte Abschnitte und Entkopplung. Die FIT-Dateien werden dafür erneut geladen.
  let reprocessed = 0;
  const failed = new Set((await store.getSetting('reprocess_failed')) || []);
  let stale = [];
  if (!historyFrom) {
    stale = (await store.activitiesSince(addDays(today, -130))).filter((a) => a.sport === 'running' && a.distance_m > 1500 && (a.best?.v ?? 0) < 4 && !failed.has(a.id));
    for (const a of stale) {
      if (added + reprocessed >= maxNew || Date.now() - started > deadlineMs) break;
      try {
        const fit = await client.downloadFit(a.id);
        const row = await activityFromFit(fit, { activityId: a.id, lthr: s.lthr, tz });
        if (a.rpe != null && row.rpe == null) row.rpe = a.rpe;
        await store.upsertActivities([row]);
        reprocessed++;
      } catch (e) {
        failed.add(a.id);
        errors.push({ id: a.id, error: e.message });
        if (/Garmin lehnte|Garmin sperrt|Token-Abruf|nicht erreichbar|401|403/.test(e.message)) throw e;
      }
    }
    if (errors.length) await store.setSetting('reprocess_failed', [...failed].slice(-100));
  }
  const staleLeft = stale.length - reprocessed - stale.filter((a) => failed.has(a.id)).length;
  const remaining = missing.length - added - errors.filter((e) => missing.includes(e.id)).length + Math.max(0, staleLeft);

  // 3. Tageswerte erst, wenn alle Aktivitäten durch sind (spart Zeit pro Aufruf)
  let healthRows = 0, health = null;
  if (remaining <= 0 && Date.now() - started < deadlineMs) {
    health = await syncHealth(client, store, { from: historyFrom || addDays(lastSync?.date || addDays(today, -35), -2), to: today });
    healthRows = health.rows;
    await store.setSetting('last_sync', { date: today, at: new Date().toISOString() });
  }
  return { added, reprocessed, remaining: Math.max(0, remaining), healthRows, health, errors, done: remaining <= 0 };
}
