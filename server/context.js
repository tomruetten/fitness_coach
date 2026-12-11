// Lädt alles, was die Planengine für einen Stichtag braucht.
import { DEFAULT_SETTINGS } from './engine/config.js';
import { withDefaults } from './engine/planner.js';
import { addDays, mondayOf } from './engine/dates.js';
import { legacyLog } from './engine/strength.js';

export const todayIn = (tz = DEFAULT_SETTINGS.timezone) =>
  new Intl.DateTimeFormat('sv-SE', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

export async function loadSettings(store) {
  const saved = (await store.getSetting('settings')) || {};
  // Einmalig: durch eine fehlerhafte Eingabe verfälschte Zielzeit auf 1:50:00 zurücksetzen.
  if (saved.goal && !saved.goal_fix1) {
    saved.goal = { ...saved.goal, time_s: 6600 };
    saved.goal_fix1 = true;
    await store.setSetting('settings', saved);
  }
  const s = withDefaults(saved);
  if (!saved.block_start) {
    // Der Blockzähler startet mit dem Montag der ersten Nutzung.
    s.block_start = mondayOf(todayIn(s.timezone));
    await store.setSetting('settings', { ...saved, block_start: s.block_start });
  }
  return s;
}

export async function loadContext(store, { date } = {}) {
  const settings = await loadSettings(store);
  const today = todayIn(settings.timezone);
  const d = date || today;
  const [activities, days, oldLog, sets, pain, overrides, status, unfit, illness, rhrIgnore] = await Promise.all([
    store.activitiesSince(addDays(d, -130)),
    store.daysSince(addDays(d, -75)),
    store.strengthSince(addDays(d, -90)),
    store.setsSince(addDays(d, -120)),
    store.painSince(addDays(d, -30)),
    store.getSetting('day_overrides'),
    store.getSetting('day_status'),
    store.getSetting('unfit'),
    store.getSetting('illness'),
    store.getSetting('rhr_ignore'),
  ]);
  settings._ov = overrides || {};
  settings._unfit = unfit || {};
  settings._illness = illness || { episodes: [], log: {} };
  settings._today = today;
  settings._status = status || {};
  const strengthLog = [...oldLog, ...legacyLog(sets.filter((x) => x.date >= addDays(d, -90)))];
  // Vom Nutzer als Messfehler markierte Ruhepuls-Werte (Uhr nachts nicht getragen) zählen nicht
  const ign = rhrIgnore || {};
  const daysClean = days.map((x) => (ign[x.date] && Number.isFinite(x.resting_hr) ? { ...x, resting_hr: null, resting_hr_ignored: x.resting_hr } : x));
  return { date: d, today, settings, activities, days: daysClean, strengthLog, sets, pain };
}
