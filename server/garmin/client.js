// Schlanker Client für die Garmin Connect Personal API (nur lesend).
// Endpunkte und Grenzen entsprechen dem offiziellen Python-Client (Apache-2.0).
import { unzipSync } from 'fflate';
import { createHash } from 'node:crypto';

export const BASE_URL = process.env.GARMIN_PERSONAL_API_BASE_URL || 'https://personal.connectapi.garmin.com';
const TOKEN_PATH = '/personalapitoken-service/personal-api/personal-api-key/token';
export const MAX_DAYS = { sleep: 31, summaries: 31, hrv: 365 };
export const MAX_PAGE = 45;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const jwtExp = (jwt) => {
  try { return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8')).exp * 1000; } catch { return Date.now() + 22 * 3600e3; } // Token gilt laut Garmin 24 h; ein kurzer Ersatzwert würde bei jedem Aufruf einen neuen Token abrufen
};

export class GarminClient {
  /**
   * @param {{apiKey:string, tokenCache?:{get():Promise<any>, set(v:any):Promise<void>}, fetchImpl?:typeof fetch}} o
   */
  constructor({ apiKey, tokenCache = null, fetchImpl = fetch }) {
    if (!apiKey) throw new Error('GARMIN_PERSONAL_API_KEY fehlt');
    this.apiKey = apiKey;
    this.keyId = createHash('sha256').update(String(apiKey)).digest('hex').slice(0, 8); // ein neuer Key verwirft Token und Sperre des alten
    this.tokenCache = tokenCache;
    this.fetch = fetchImpl;
    this.token = null;
  }

  async getToken(force = false) {
    const margin = 3600e3; // eine Stunde Sicherheitsabstand
    const now = Date.now();
    if (!force && this.token && this.token.exp - now > margin) return this.token.value;
    let c = this.tokenCache ? await this.tokenCache.get() : null;
    if (c?.keyId && c.keyId !== this.keyId) c = null; // Cache gehört zu einem anderen Key
    let cached = this.token && (!c || this.token.exp >= c.exp) ? this.token : c;
    if (!force && c && c.exp - now > margin) { this.token = c; return c.value; }
    const usable = () => (cached && cached.value && cached.exp - Date.now() > 60e3 ? cached.value : null);
    // Garmin begrenzt den Token-Endpunkt hart (ca. 100 Abrufe) und sperrt danach lange. Deshalb: höchstens ein Versuch pro Minute,
    // bei Sperre/Fehler eine Pause merken und in der Zeit nur den noch gültigen Token benutzen.
    const blockedUntil = Math.max(c?.blockedUntil || 0, this.blockedUntil || 0);
    if (blockedUntil > now) {
      const v = usable();
      if (v) { this.token = cached; return v; }
      throw new Error(`Garmin sperrt den Token-Abruf vorübergehend (bis ${new Date(blockedUntil).toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' })} Uhr): ${c?.lastError || this.lastError || 'zu viele Anfragen'}`);
    }
    const remember = async (until, lastError) => {
      this.blockedUntil = until; this.lastError = lastError;
      if (this.tokenCache) await this.tokenCache.set({ ...(cached || {}), keyId: this.keyId, blockedUntil: until, lastError });
    };
    let res;
    try { res = await this.fetch(BASE_URL + TOKEN_PATH, { method: 'POST', headers: { Accept: '*/*', Authorization: `ApiKey ${this.apiKey}` }, signal: AbortSignal.timeout(20000) }); } catch (e) { // hängt Garmin (Cloudflare 504 nach ~60 s), nicht die ganze Serverfunktion mitreißen
      await remember(Date.now() + 2 * 60e3, `Netzfehler: ${e.message}`);
      const v = usable(); if (v) return v;
      throw new Error(`Garmin nicht erreichbar: ${e.message}`);
    }
    if (res.ok) {
      const value = (await res.text()).trim();
      this.token = { value, exp: jwtExp(value), keyId: this.keyId };
      this.blockedUntil = 0; this.lastError = null;
      if (this.tokenCache) await this.tokenCache.set(this.token);
      return value;
    }
    const body = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160);
    if (res.status === 401 || res.status === 403) throw new Error(`Garmin lehnte den API-Key ab (HTTP ${res.status}). Key abgelaufen oder gelöscht?`);
    let retryS = Number(res.headers.get('retry-after'));
    try { const j = JSON.parse(body); if (Number.isFinite(j?.retryInSeconds)) retryS = j.retryInSeconds; } catch { /* kein JSON */ }
    // retryInSeconds -1 oder 429 = Sperre durch zu viele Abrufe: lange Pause. Sonstige 5xx: kurze Pause.
    const limited = res.status === 429 || /"limit"|retryInSeconds/.test(body);
    const pauseMs = limited ? Math.max(Number.isFinite(retryS) && retryS > 0 ? retryS * 1000 : 0, 60 * 60e3) : 5 * 60e3;
    const msg = `Garmin-Token-Abruf HTTP ${res.status}${body ? `: ${body}` : ''}${limited ? ' (Abruf-Limit erreicht; Garmin hebt die Sperre nach einiger Zeit selbst auf)' : ' (Störung bei Garmin, nicht dein Key)'}`;
    await remember(Date.now() + pauseMs, msg);
    const v = usable(); if (v) return v;
    throw new Error(msg);
  }

  async request(path, { params, accept = 'application/json', binary = false } = {}) {
    const url = new URL(BASE_URL + path);
    for (const [k, v] of Object.entries(params || {})) if (v != null) url.searchParams.set(k, String(v));
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      const token = await this.getToken(refreshed && attempt > 0);
      let res;
      try {
        res = await this.fetch(url, { headers: { Accept: accept, Authorization: `Bearer ${token}` } });
      } catch (e) {
        if (attempt < 2) { await sleep(500 * 2 ** attempt); continue; }
        throw e;
      }
      if (res.status === 401 && !refreshed) { refreshed = true; this.token = null; continue; }
      if ([408, 429, 500, 502, 503, 504].includes(res.status) && attempt < 2) {
        const ra = Number(res.headers.get('retry-after'));
        await sleep(Number.isFinite(ra) && ra > 0 && ra <= 20 ? ra * 1000 : 500 * 2 ** attempt);
        continue;
      }
      if (!res.ok) {
        const b = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 140);
        const wa = res.headers.get('www-authenticate');
        throw new Error(`Garmin ${res.status} bei ${path}${b ? `: ${b}` : ''}${wa ? ` [${wa.slice(0, 80)}]` : ''}`);
      }
      if (binary) return Buffer.from(await res.arrayBuffer());
      const text = await res.text();
      return text.trim() ? JSON.parse(text) : null;
    }
  }

  searchActivities({ start = 0, limit = MAX_PAGE, startDate, endDate } = {}) {
    return this.request('/activitylist-service/activities/search/activities', { params: { start, limit, startDate, endDate } });
  }

  async downloadFit(activityId) {
    const zip = await this.request(`/download-service/files/activity/${Number(activityId)}`, { accept: 'application/x-zip-compressed', binary: true });
    const files = unzipSync(new Uint8Array(zip));
    const name = Object.keys(files).find((n) => n.toLowerCase().endsWith('.fit')) || Object.keys(files)[0];
    if (!name) throw new Error('Leeres Archiv von Garmin');
    return Buffer.from(files[name]);
  }

  dailySummaries(start, end) { return this.request('/usersummary-service/v2/dailysummaries', { params: { startDate: start, endDate: end } }); }
  sleepSummaries(start, end) { return this.request('/sleep-service/sleep/dailySleepSummariesByDate', { params: { startDate: start, endDate: end } }); }
  hrvSummaries(start, end) { return this.request(`/hrv-service/hrv/daily/${start}/${end}`); }
  heartRateZones() { return this.request('/biometric-service/heartRateZones/v2'); }
  profileSettings() { return this.request('/userprofile-service/userprofile/settings'); }
}
