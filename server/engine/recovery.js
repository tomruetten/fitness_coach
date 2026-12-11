// Erholungssignale aus den Tageswerten. Startwerte sind Vorschläge und lassen sich
// in server/engine/config.js anpassen.
import { RULES } from './config.js';

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const sd = (xs) => {
  if (xs.length < 5) return null;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
};
const DAY = 86400000;
const dayNum = (d) => Math.floor(new Date(d + 'T00:00:00Z').getTime() / DAY);

/**
 * @param {Array<{date:string, hrv_avg?:number, resting_hr?:number, sleep_s?:number}>} days
 * @param {string} asOf  YYYY-MM-DD (Stichtag, Daten bis einschließlich)
 */
export function recoveryState(days, asOf) {
  const end = dayNum(asOf);
  const inRange = (d, from, to) => {
    const n = dayNum(d.date);
    return n >= from && n <= to;
  };
  const last7 = days.filter((d) => inRange(d, end - 6, end));
  const base = days.filter((d) => inRange(d, end - 59, end - 7));

  // HRV auf logarithmischer Skala (lnRMSSD, Plews et al. 2013): 7-Tage-Mittel gegen 60-Tage-Basis
  const ln = (xs) => xs.filter((x) => Number.isFinite(x) && x > 0).map(Math.log);
  const hrvNowLn = mean(ln(last7.map((d) => d.hrv_avg)));
  const hrvBaseLn = ln(base.map((d) => d.hrv_avg));
  const hrvMeanLn = mean(hrvBaseLn);
  const hrvSdLn = sd(hrvBaseLn);
  const hrvNow = hrvNowLn != null ? Math.exp(hrvNowLn) : null;
  const hrvMean = hrvMeanLn != null ? Math.exp(hrvMeanLn) : null;
  const hrvSd = hrvSdLn != null && hrvMean != null ? hrvMean * hrvSdLn : null; // grobe SD in ms für die Anzeige

  // Ruhepuls nur aus Tagen mit Nachtmessung: ohne getragene Uhr berechnet Garmin ihn aus Tageswerten (z. B. 91 statt 52 bpm)
  const rhrOf = (d) => (Number.isFinite(d.resting_hr) && !(Number.isFinite(d.sleep_s) && d.sleep_s < 3 * 3600) ? d.resting_hr : null);
  const rhrBase = mean(base.map(rhrOf).filter(Number.isFinite));
  const rhrNow3 = last7.slice(-3).map(rhrOf).filter(Number.isFinite);
  // Ein Wert, der mehr als 20 bpm über der Basislinie liegt, ist ein Messfehler und kein Zeichen von Überlastung
  const rhrNow = mean(rhrBase != null ? rhrNow3.filter((v) => v <= rhrBase + 20) : rhrNow3);

  const sleeps = days
    .filter((d) => inRange(d, end - 1, end))
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => d.sleep_s)
    .filter(Number.isFinite);
  const shortSleepTwoNights = sleeps.length === 2 && sleeps.every((s) => s < RULES.sleepShortHours * 3600);

  const signals = [];
  if (hrvNowLn != null && hrvMeanLn != null && hrvSdLn != null && hrvNowLn < hrvMeanLn - RULES.hrvSdBelow * hrvSdLn) {
    signals.push({ id: 'R-HRV', text: `HRV-Wochenmittel ${hrvNow.toFixed(0)} ms liegt unter der Basislinie (${hrvMean.toFixed(0)} ± ${hrvSd.toFixed(0)} ms)` });
  }
  if (rhrNow != null && rhrBase != null && rhrNow > rhrBase + RULES.restingHrAbove) {
    signals.push({ id: 'R-RHR', text: `Ruhepuls ${rhrNow.toFixed(0)} bpm liegt ${(rhrNow - rhrBase).toFixed(0)} bpm über der Basislinie` });
  }
  if (shortSleepTwoNights) {
    signals.push({ id: 'R-SLEEP', text: `Schlaf unter ${RULES.sleepShortHours} h in zwei Nächten in Folge` });
  }
  return {
    hrvNow, hrvMean, hrvSd, rhrNow, rhrBase,
    signals,
    level: signals.length >= 2 ? 'low' : signals.length === 1 ? 'medium' : 'good',
  };
}
