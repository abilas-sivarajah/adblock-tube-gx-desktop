// Videotitel so, wie der Kanal sie geschrieben hat. YouTube schickt in Listen und zum Video eine Übersetzung in die
// Sprache der Anfrage, wenn es eine gibt – GX Tube fragt auf Deutsch, aus "Testing SCARY Mario Myths" wurde
// "GRUSELIGE Mario Mythen testen". Auf Englisch zu fragen hülfe nicht: dann kämen deutsche Titel auf Englisch.
// Das Original steht in YouTubes oEmbed-Auskunft (die für eingebettete Videos), ohne Konto und Cookies.

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const TIMEOUT_MS = 8000;
const PARALLEL = 6;
const MAX = 5000;
const PAUSE_MS = 10 * 60 * 1000;

const titles = new Map(); // Video-ID → Originaltitel (null: YouTube nennt keinen, z. B. bei privaten Videos)
const asking = new Map(); // Video-ID → Promise (gleichzeitige Anfragen bündeln)
let pausedUntil = 0; // YouTube war es zu viel (HTTP 429): bis dahin nicht mehr fragen

/** Schon bekannter Originaltitel oder null. */
export const knownTitle = (id) => titles.get(id) ?? null;

/** Nur für Tests: alles vergessen. */
export function resetTitles() {
  titles.clear();
  asking.clear();
  pausedUntil = 0;
}

async function load(id, fetchImpl) {
  const res = await fetchImpl(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`, {
    credentials: 'omit',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 429) pausedUntil = Date.now() + PAUSE_MS;
  // Gesperrt, privat, gelöscht: dafür gibt es keine Auskunft – nicht wieder fragen
  const none = [400, 401, 403, 404].includes(res.status);
  if (!res.ok && !none) throw new Error(`oEmbed ${res.status}`);
  const title = none ? null : (await res.json())?.title;
  titles.set(id, typeof title === 'string' && title.trim() ? title.trim().slice(0, 300) : null);
  if (titles.size > MAX) titles.delete(titles.keys().next().value);
}

/**
 * Originaltitel für mehrere Videos: { id: Titel oder null }. Videos, bei denen die Abfrage scheiterte, fehlen –
 * für sie bleibt der Titel aus der Liste, und beim nächsten Mal wird wieder gefragt.
 */
export async function originalTitles(ids, fetchImpl = globalThis.fetch) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).filter((id) => VIDEO_ID.test(id ?? '')))].slice(0, 100);
  const missing = list.filter((id) => !titles.has(id));
  const worker = async () => {
    for (let id = missing.shift(); id; id = missing.shift()) {
      if (Date.now() < pausedUntil) return;
      if (!asking.has(id)) asking.set(id, load(id, fetchImpl).finally(() => asking.delete(id)));
      await asking.get(id).catch(() => {});
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  return Object.fromEntries(list.filter((id) => titles.has(id)).map((id) => [id, titles.get(id)]));
}
