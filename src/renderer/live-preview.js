// Stumme Live-Vorschau im Titelbild der Twitch-Startseite (wie auf twitch.tv): ein eigener kleiner Player
// (höchstens 480p, kurzer Puffer) in einem eigenen <video>. Er läuft nur, solange sonst nichts spielt, die
// Startseite zu sehen ist und das Fenster nicht verdeckt ist – sonst bleibt das Standbild.
//
// Die Adresse kommt anonym als Player "autoplay" (wie die 360p-Brücke des Werbeblockers, in der Regel ohne
// Werbung). Der Werbeblocker sieht die Abrufe trotzdem und kümmert sich um eine Werbepause. Kann er sie nur verdecken,
// endet die Vorschau (app.js) – sie hat keine Einblendung, und das Standbild ist besser als Werbung oder Schwarz.
import { stripAudioOnly } from './player.js';
import { videoTrackId, videoTrafFirst } from './mp4-fix.js';

const START_DELAY_MS = 1200; // erst, wenn man kurz hinsieht (beim Durchblättern nicht jedes Mal laden)
const MAX_HEIGHT = 480;

let shakaPlayer = null;
let videoEl = null;
let seq = 0;
let startTimer = null;
let watchTimer = null;
let mp4Track = null;
let playing = false;

async function ensurePlayer() {
  if (shakaPlayer) return shakaPlayer;
  videoEl = document.createElement('video');
  videoEl.className = 'tw-preview';
  videoEl.muted = true;
  videoEl.playsInline = true;
  videoEl.setAttribute('aria-hidden', 'true');
  videoEl.addEventListener('playing', () => {
    playing = true;
    videoEl.classList.add('ready');
  });
  const p = new shaka.Player();
  await p.attach(videoEl);
  p.configure({
    streaming: { bufferingGoal: 8, rebufferingGoal: 1, bufferBehind: 4, retryParameters: { maxAttempts: 2, baseDelay: 500, backoffFactor: 2, timeout: 10000 } },
    manifest: { retryParameters: { maxAttempts: 1, baseDelay: 500, timeout: 10000 } },
    abr: { defaultBandwidthEstimate: 2e6, restrictions: { maxHeight: MAX_HEIGHT } },
  });
  const net = p.getNetworkingEngine();
  const T = shaka.net.NetworkingEngine.RequestType;
  // Wie im großen Player: ohne "nur Ton", und fMP4-Kanäle mit der Bildspur vorn (sonst friert das Bild ein)
  net.registerResponseFilter((type, response) => {
    if (type !== T.MANIFEST || !/usher\.ttvnw\.net\//.test(response.uri ?? '')) return;
    const text = new TextDecoder().decode(response.data);
    const out = stripAudioOnly(text);
    if (out !== text) response.data = new TextEncoder().encode(out).buffer;
  });
  net.registerResponseFilter((type, response) => {
    if (type !== T.SEGMENT) return;
    const data = response?.data;
    if (!data || data.byteLength < 16) return;
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const track = videoTrackId(bytes);
    if (track !== null) mp4Track = track;
    else if (mp4Track != null) videoTrafFirst(bytes, mp4Track);
  });
  p.addEventListener('error', () => stopPreview());
  shakaPlayer = p;
  return p;
}

/**
 * Vorschau von [login] in [stage] (über dem Standbild, unter LIVE-Schild und Abspiel-Knopf) – nach kurzer
 * Wartezeit und nur, solange [allowed]() stimmt. Eine laufende Vorschau endet dabei.
 */
export function showPreview(stage, login, allowed) {
  stopPreview();
  if (!login || typeof shaka === 'undefined') return;
  const my = seq;
  const ok = () => my === seq && stage.isConnected && allowed();
  startTimer = setTimeout(async () => {
    if (!ok()) return;
    let url;
    try {
      url = await window.gx.twitchPreview(login);
      if (!ok()) return;
      const p = await ensurePlayer();
      if (!ok()) return;
      mp4Track = null;
      videoEl.classList.remove('ready');
      stage.insertBefore(videoEl, stage.firstElementChild?.nextSibling ?? null);
      await p.load(url);
      if (my !== seq) return; // inzwischen läuft schon die nächste Vorschau
      if (!ok()) return stopPreview();
      videoEl.play().catch(() => {});
    } catch {
      // Kein Token, offline, abgebrochen: das Standbild bleibt
      if (my === seq) stopPreview();
      return;
    }
    // Endet von selbst, sobald etwas anderes wichtiger ist (anderes Video, andere Seite, Fenster weg)
    watchTimer = setInterval(() => {
      if (!ok()) stopPreview();
    }, 1000);
  }, START_DELAY_MS);
}

export function stopPreview() {
  seq++;
  clearTimeout(startTimer);
  clearInterval(watchTimer);
  startTimer = watchTimer = null;
  playing = false;
  if (videoEl) {
    videoEl.classList.remove('ready');
    videoEl.remove();
  }
  shakaPlayer?.unload().catch(() => {});
}

/** Läuft gerade eine Vorschau? (Dann blättert das Karussell nicht von selbst weiter – wie auf twitch.tv.) */
export const previewPlaying = () => playing;

document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopPreview();
});
