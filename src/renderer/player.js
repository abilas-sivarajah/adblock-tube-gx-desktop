// Videoplayer: Shaka Player für DASH (getrennte Video-/Tonspur) und HLS (Live),
// plus SponsorBlock, Untertitel und Zustandsmeldungen an den Hauptprozess (→ Handy).

/* global shaka */

import { attachSabr } from './sabr.js';
import { videoTrackId, videoTrafFirst } from './mp4-fix.js';
import { parseEmsgSegmentMetadata } from './vendor/googlevideo.js';
import { audioRenditions, firstSegment, isPackedAdts, markPackedAudio, unmarkSegmentUrl } from './packed-audio.js';
import { ANY_GAP, MAX_GAP, bufferedRanges, smallGapTarget } from './gap-jump.js';
import { edgeShift, isBlack, isStuck, liveStep } from './live-catchup.js';
import { originalTrack, sameChoice, variantFor } from './audio-track.js';

// Ist die Tonspur (Playlist-Adresse) "packed audio"? Einmal je Tonspur anhand des ersten Stücks geprüft
const packedAudio = new Map();

const TWITCH_WINDOW = 45; // s Twitch live, die Shaka im Blick behält (die Playlist hat 30 s) – unter der Minute, ab der es eine Zeitleiste gibt
const REPORT_EVERY_MS = 1000;

/** Kurzer Grund für die Details ("HTTP 403", "Server streaming error, Schutzstatus 3" …). */
function errorDetail(err) {
  const code = err?.code;
  // Fehler in einem Anfrage-/Antwort-Filter (z. B. SABR): der eigentliche Grund steckt darin
  if (code === 1006 || code === 1007) {
    // Shaka verschachtelt Filter-Fehler manchmal doppelt
    let inner = err.data?.[0];
    while ((inner?.code === 1006 || inner?.code === 1007) && inner.data?.[0]) inner = inner.data[0];
    const why = inner?.code !== undefined && inner?.severity !== undefined
      ? errorDetail(inner)
      : String(inner?.message ?? inner ?? '').replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
    return `${code === 1006 ? 'Anfrage' : 'Antwort'} nicht verarbeitet: ${why || 'unbekannt'}`.slice(0, 200);
  }
  if (code === 1001) return `HTTP ${err.data?.[1] ?? '?'}`;
  if (code === 1002) {
    const first = typeof err.data?.[0] === 'string' && !/^(https?|sabr):/.test(err.data[0]) ? err.data[0] : '';
    const meta = err.data?.[1]?.info;
    const protection = meta?.streamInfo?.streamProtectionStatus?.status;
    const sabrError = meta?.error?.sabrError;
    return [first || 'Verbindungsfehler', protection ? `Schutzstatus ${protection}` : '', sabrError ? `SABR-Fehler ${[sabrError.type, sabrError.code].filter((x) => x != null).join(' ')}` : '']
      .filter(Boolean)
      .join(', ');
  }
  if (code === 1003) return 'Zeitüberschreitung';
  return `Fehler ${code ?? '?'}`;
}
const SAVE_EVERY_MS = 10000;

/** Twitch-Master-Playlist ohne die Variante "nur Ton" (samt ihrer Adresse). */
export function stripAudioOnly(text) {
  if (!text.includes('audio_only')) return text;
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^#EXT-X-STREAM-INF:/.test(lines[i]) && /audio_only/.test(lines[i])) {
      i++; // dazugehörige Adresse auch
      continue;
    }
    if (/^#EXT-X-MEDIA:/.test(lines[i]) && /audio_only/.test(lines[i])) continue;
    out.push(lines[i]);
  }
  return out.join('\n');
}

export class Player {
  constructor(video, { onStatus, onSkip, onTracks, onStalled, onAhead, isCovered, stayAtEnd } = {}) {
    this.video = video;
    this.onStatus = onStatus ?? (() => {});
    this.onSkip = onSkip ?? (() => {});
    this.onTracks = onTracks ?? (() => {});
    this.onStalled = onStalled ?? (() => {}); // Twitch live hängt: { stand, … } – weiter: { weiter }, neu geladen: { neu }
    this.onAhead = onAhead ?? (() => {}); // Twitch live, jede Sekunde: Vorrat im Puffer (ms)
    this.isCovered = isCovered ?? (() => false); // Adresse eines Stücks, das verdeckt werden muss (Twitch-Werbung)
    this.stayAtEnd = stayAtEnd ?? (() => false); // Schlaf-Timer: nach diesem Video kein nächstes
    this.token = null;
    this.status = 'idle';
    this.segments = [];
    this.skipped = new Set();
    this.maxQuality = 1080;
    this.fixedHeight = 0; // 0 = automatisch
    this.isLive = false;
    this.speed = 1; // Geschwindigkeit, die der Nutzer will – live läuft trotzdem 1×
    this.live = { held: false, archive: false, archiveEnd: 0 }; // Twitch live: selbst zurückgespult · Aufzeichnung läuft · seit wann vorbei
    this.lastReport = 0;
    this.lastSave = 0;
    this.loadSeq = 0;
    this.shaka = null;
    this.sabr = null; // SABR-Adapter des aktuellen Videos (nur bei kind 'sabr')
    this.stallTimer = null;
    this.gapAt = { t: -1, since: 0 }; // wo und seit wann das Bild vor einer Lücke steht (#jumpGap)
    this.edgeOffset = 0; // Korrektur von Shakas Live-Rand (ms, #holdEdge)
    this.edgeEnd = null; // { end, last }: Ende der Playlist und Länge ihres letzten Stücks, zuletzt gesehen
    this.watch = null; // Wächter über Twitch live (#watchLive), erst wenn der Stream geladen ist
    this.reloads = { at: 0, count: 0 }; // neu geladen, weil er hing
    this.waiting = null; // Netz weg: { token, load } wartet darauf, dass es wiederkommt (siehe online)
    this.onlineAt = 0; // seit wann es wieder da ist
    this.netTimer = 0;
    this.videoId = null;
    this.audio = null; // Tonspur, die laufen soll (Original oder die gewählte)
    this.audioChoice = null; // selbst gewählt – gilt auch nach erneutem Laden desselben Videos
    this.mutedBySponsor = false; // ein SponsorBlock-Abschnitt ist gerade stumm geschaltet
    this.forcedMute = new Set(); // Gründe, aus denen das Video stumm bleibt ('ad', 'sponsor')
    this.wantMuted = false; // stumm, wie der Nutzer es will – gilt wieder, sobald kein Grund mehr besteht
    this.lastSkip = null; // zuletzt übersprungener Abschnitt (für "Rückgängig")
    this.frameAt = null; // Stelle (s) des Bildes, das wirklich zu sehen ist ([watchFrames])
    this.frameWatch = 0;
    this.adRanges = []; // serverseitig eingefügte Werbung (ms im Video), aus den emsg-Daten erkannt
    this.captions = new Map(); // geladene Untertitel: Schlüssel → <track>-Element
    this.caption = null; // Schlüssel der gezeigten Untertitel
    this.mp4VideoTrack = null; // Twitch-fMP4: Spur-ID des Bildes (aus dem letzten Init-Stück)
  }

  #dropSabr() {
    if (!this.sabr) return;
    try {
      this.sabr.dispose();
    } catch {
      // egal
    }
    this.sabr = null;
  }

  async init({ volume = 100, speed = 1 } = {}) {
    shaka.polyfill.installAll();
    this.shaka = new shaka.Player();
    await this.shaka.attach(this.video);
    this.shaka.getNetworkingEngine().registerRequestFilter((type, request) => this.#filterRequest(request));
    this.shaka.getNetworkingEngine().registerResponseFilter((type, response) => this.#filterResponse(type, response));
    this.shaka.getNetworkingEngine().registerResponseFilter((type, response) => this.#fixMuxedMp4(type, response));
    this.shaka.getNetworkingEngine().registerResponseFilter((type, response) => this.#fixLiveAudio(type, response));
    this.shaka.getNetworkingEngine().registerResponseFilter((type, response, context) => this.#detectStitchedAd(type, response, context));
    this.shaka.addEventListener('error', (e) => {
      // OPERATION_ABORTED: beim Wechsel der Quelle abgebrochener Abruf des alten Streams – kein Fehler des neuen
      if (e.detail?.code !== shaka.util.Error.Code.OPERATION_ABORTED) this.#onShakaError(e.detail);
    });
    this.shaka.addEventListener('adaptation', () => this.onTracks());
    this.shaka.addEventListener('variantchanged', () => this.onTracks());
    this.shaka.addEventListener('trackschanged', () => this.onTracks());
    this.shaka.addEventListener('buffering', (e) => {
      if (!this.token) return;
      clearTimeout(this.stallTimer);
      if (e.buffering) {
        this.#setStatus('buffering');
        if (this.kind === 'twitch' && this.isLive) {
          this.stallTimer = setTimeout(() => {
            if (this.status === 'buffering' && this.kind === 'twitch' && this.isLive) this.onStalled(this.#stallInfo());
          }, 4500);
        }
      } else if (this.status !== 'loading') {
        this.#setStatus(this.video.paused ? 'paused' : 'playing');
      }
    });
    this.#configure();

    const v = this.video;
    v.volume = volume / 100;
    this.speed = speed;
    v.playbackRate = speed;
    v.addEventListener('playing', () => this.#setStatus('playing'));
    v.addEventListener('pause', () => {
      // Beim Laden/Umschalten feuert das Video ein "pause" – das ist keine Pause des Nutzers
      // … und nach einem Fehler bleibt es beim Fehler
      if (!v.ended && this.token && this.status !== 'loading' && this.status !== 'error') this.#setStatus('paused');
    });
    v.addEventListener('waiting', () => this.token && this.#setStatus('buffering'));
    v.addEventListener('ended', () => {
      if (!this.token) return;
      this.#setStatus('ended');
      window.gx.ended(this.token, this.stayAtEnd());
    });
    v.addEventListener('timeupdate', () => {
      this.#skipSponsors();
      const now = Date.now();
      if (now - this.lastReport >= REPORT_EVERY_MS) this.report();
    });
    v.addEventListener('volumechange', () => this.report(true));
    setInterval(() => {
      this.#holdEdge();
      this.#jumpGap();
      this.#keepUp();
      this.#watchLive();
    }, 250);
    v.addEventListener('ratechange', () => this.report(true));
    v.addEventListener('seeked', () => this.report(true));
    v.addEventListener('durationchange', () => this.report(true));
  }

  #configure() {
    const twitchLive = this.kind === 'twitch' && this.isLive;
    this.shaka.configure({
      streaming: {
        bufferingGoal: 60,
        rebufferingGoal: 1.5,
        bufferBehind: 30,
        retryParameters: { maxAttempts: 3, baseDelay: 400, backoffFactor: 2, timeout: 20000 },
        // so lange (s) lässt Shaka eine Qualität aus, die nicht lädt; bei Twitch live kurz: Nach einem Aussetzer des
        // Netzes sind sonst alle gesperrt, siehe #revive
        maxDisabledTime: twitchLive ? 5 : 30,
      },
      // updatePeriod: -1 = wie die Playlist es sagt (Dauer ihres letzten Stücks), siehe setUpdatePeriod
      manifest: {
        retryParameters: { maxAttempts: 2, baseDelay: 500, timeout: 20000 },
        updatePeriod: this.updatePeriod ?? -1,
        // Twitch live: festes Fenster. Shaka nähme sonst die Länge der gerade geladenen Playlist – mitten im Wechsel der
        // Qualität ist das 0, und es verwarf alle Stücke der neuen gleich wieder (Dauer-Ladekreis)
        availabilityWindowOverride: twitchLive ? TWITCH_WINDOW : NaN,
      },
      abr: {
        enabled: this.fixedHeight === 0,
        // Gleich in guter Qualität starten (Standard: 1 Mbit/s ≈ 480p); ist die Leitung langsamer, schaltet Shaka herunter
        defaultBandwidthEstimate: 8e6,
        restrictions: { maxHeight: this.maxQuality || Infinity },
      },
    });
  }

  /** YouTube möchte den Bereich als URL-Parameter (&range=) statt als Header – so gibt es auch keine CORS-Vorabfrage. */
  #filterRequest(request) {
    let uri = request.uris[0] ?? '';
    if (!uri.includes('.googlevideo.com/')) return;
    // Ton von Livestreams: Endung wieder zurück (siehe #fixLiveAudio)
    if (uri.includes('.ts.aac')) {
      request.uris = request.uris.map(unmarkSegmentUrl);
      uri = request.uris[0];
    }
    const range = request.headers.Range ?? request.headers.range;
    if (!range) return;
    // Nur geschlossene Bereiche umschreiben; offene ("ab Byte N") bleiben als Header
    const m = /bytes=(\d+)-(\d+)/.exec(range);
    if (!m) return;
    const url = new URL(uri);
    url.searchParams.set('range', `${m[1]}-${m[2]}`);
    request.uris[0] = url.toString();
    delete request.headers.Range;
    delete request.headers.range;
  }

  /**
   * YouTube-Livestreams: Die Tonspur ist "packed audio" (ID3 + AAC) unter …/seg.ts – Shaka hielte sie für MPEG-TS, legt
   * den Ton dann Stunden neben das Bild (das Video steht) und verwirft zufällige Stücke als MP3. In ihrer Playlist
   * heißen die Stücke deshalb …/seg.ts.aac (rohes AAC), siehe packed-audio.js.
   */
  async #fixLiveAudio(type, response) {
    if (this.kind !== 'hls' || type !== shaka.net.NetworkingEngine.RequestType.MANIFEST) return;
    const uri = response.originalUri || response.uri || '';
    if (!/googlevideo\.com\//.test(uri)) return;
    const text = new TextDecoder().decode(response.data);
    if (text.includes('#EXT-X-STREAM-INF')) {
      this.liveAudio = audioRenditions(text, uri);
      return;
    }
    if (!this.liveAudio?.has(uri) && !this.liveAudio?.has(response.uri)) return;
    let packed = packedAudio.get(uri);
    if (packed === undefined) {
      const first = firstSegment(text, uri);
      packed = first
        ? fetch(first, { cache: 'no-store' })
            .then((r) => (r.ok ? r.arrayBuffer() : null))
            .then((b) => (b ? isPackedAdts(new Uint8Array(b)) : null))
            .catch(() => null)
        : Promise.resolve(null);
      packedAudio.set(uri, packed);
      // Nicht prüfbar (Netz): beim nächsten Abruf der Playlist nochmal versuchen
      packed.then((ok) => ok === null && packedAudio.delete(uri));
    }
    if ((await packed) === true) response.data = new TextEncoder().encode(markPackedAudio(text)).buffer;
  }

  /** Twitch: die Variante "nur Ton" weglassen – sonst schaltet die Automatik bei schlechter Leitung aufs schwarze Bild. */
  #filterResponse(type, response) {
    if (type !== shaka.net.NetworkingEngine.RequestType.MANIFEST || !/usher\.ttvnw\.net\//.test(response.uri ?? '')) return;
    const text = new TextDecoder().decode(response.data);
    const out = stripAudioOnly(text);
    if (out !== text) response.data = new TextEncoder().encode(out).buffer;
  }

  /**
   * Twitch als fMP4 mit Bild und Ton in einer Datei (etwa jeder dritte große Kanal, samt Werbung): Shaka
   * setzt die Stücke sonst an falsche Stellen und das Bild friert ein – siehe mp4-fix.js.
   */
  #fixMuxedMp4(type, response) {
    if (this.kind !== 'twitch' || type !== shaka.net.NetworkingEngine.RequestType.SEGMENT) return;
    const data = response?.data;
    if (!data || data.byteLength < 16) return;
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const track = videoTrackId(bytes);
    if (track !== null) this.mp4VideoTrack = track; // Init-Stück: merken, welche Spur das Bild ist
    else if (this.mp4VideoTrack != null) videoTrafFirst(bytes, this.mp4VideoTrack);
  }

  #setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.onStatus(status);
    this.report(true);
  }

  get positionMs() {
    return Math.round((this.video.currentTime || 0) * 1000);
  }

  get durationMs() {
    const d = this.video.duration;
    if (this.isLive || !Number.isFinite(d)) return 0;
    return Math.round(d * 1000);
  }

  /** Live: Bereich (ms), in dem gespult werden kann (YouTube: die letzte Stunde) – sonst null. */
  get liveWindow() {
    if (!this.isLive) return null;
    const r = this.shaka.seekRange();
    if (!r || !Number.isFinite(r.start) || !Number.isFinite(r.end) || r.end <= r.start) return null;
    return { start: Math.round(r.start * 1000), end: Math.round(r.end * 1000) };
  }

  /** Live: wie weit hinter dem Live-Rand (ms), 0 am Rand. */
  get behindLiveMs() {
    const w = this.liveWindow;
    return w ? Math.max(0, w.end - this.positionMs) : 0;
  }

  /** Zum Live-Rand springen und weiterspielen. */
  goLive() {
    const w = this.liveWindow;
    if (!w) return;
    this.live.held = false;
    this.video.currentTime = w.end / 1000;
    this.video.play().catch(() => {});
  }

  get bufferedMs() {
    const b = this.video.buffered;
    const t = this.video.currentTime;
    for (let i = 0; i < b.length; i++) if (b.start(i) <= t + 0.5 && b.end(i) >= t) return Math.round(b.end(i) * 1000);
    return 0;
  }

  report(force = false) {
    if (!this.token) return;
    const now = Date.now();
    if (!force && now - this.lastReport < REPORT_EVERY_MS / 2) return;
    this.lastReport = now;
    const save = now - this.lastSave > SAVE_EVERY_MS && this.status === 'playing';
    if (save) this.lastSave = now;
    window.gx.report({
      token: this.token,
      status: this.status,
      positionMs: this.positionMs,
      durationMs: this.durationMs,
      bufferedMs: this.bufferedMs,
      volume: Math.round(this.video.volume * 100),
      muted: this.userMuted,
      speed: this.speed,
      save,
    });
  }

  /** Wird angezeigt, sobald der Hauptprozess ein Video lädt (Stream kommt gleich). */
  async prepare(token) {
    clearTimeout(this.stallTimer);
    this.watch = null;
    this.token = token;
    this.segments = [];
    this.skipped.clear();
    this.#resetVideoState();
    this.status = 'loading';
    this.onStatus('loading');
    const seq = ++this.loadSeq;
    await this.shaka.unload().catch(() => {});
    // Lädt inzwischen schon das nächste Video, gehört die SABR-Verbindung diesem
    if (seq !== this.loadSeq) return false;
    this.#dropSabr();
    return true;
  }

  async load({ token, stream, startMs, maxQuality }) {
    const seq = ++this.loadSeq;
    clearTimeout(this.stallTimer);
    clearTimeout(this.netTimer);
    this.waiting = null;
    this.httpErrors = [];
    this.watch = null;
    this.edgeOffset = 0;
    this.edgeEnd = null;
    this.liveAudio = null;
    this.token = token;
    this.kind = stream.kind;
    this.#resetVideoState();
    if (!stream.id || stream.id !== this.videoId) this.audioChoice = null;
    this.audio = null;
    this.videoId = stream.id ?? null;
    this.isLive = stream.kind === 'hls' || (stream.kind === 'twitch' && stream.isLive);
    this.fixedHeight = 0;
    this.maxQuality = maxQuality || 1080;
    this.updatePeriod = -1;
    this.live = { held: false, archive: false, archiveEnd: 0 };
    this.#configure();
    this.#dropSabr();
    try {
      if (stream.kind === 'sabr') {
        // Wie der YouTube-Webplayer: Stücke per SABR holen (siehe sabr.js)
        this.sabr = attachSabr(this.shaka, stream.sabr, {
          mintPoToken: () => window.gx.mintPoToken(stream.id),
          reload: (reloadContext) => window.gx.sabrReload(stream.id, stream.client, reloadContext ?? null),
        });
        const uri = 'data:application/dash+xml;base64,' + btoa(unescape(encodeURIComponent(stream.manifest)));
        await this.shaka.load(uri, startMs ? startMs / 1000 : null, 'application/dash+xml');
      } else if (stream.kind === 'dash') {
        const uri = 'data:application/dash+xml;base64,' + btoa(unescape(encodeURIComponent(stream.manifest)));
        await this.shaka.load(uri, startMs ? startMs / 1000 : null, 'application/dash+xml');
      } else if (stream.kind === 'twitch') {
        // HLS von Twitch; die Werbung schneidet der Werbeblocker (vendor/twitch-adblock.js) heraus
        // VODs von vorne (bzw. ab der gemerkten Stelle) – auch das noch wachsende VOD eines laufenden Streams,
        // das Shaka sonst wie live am Ende beginnen würde
        await this.shaka.load(stream.url, stream.isLive ? null : (startMs || 0) / 1000, 'application/x-mpegurl');
      } else if (stream.kind === 'progressive') {
        // Eine Datei mit Video und Ton – spielt der Browser selbst ab
        await this.shaka.load(stream.url, startMs ? startMs / 1000 : null, 'video/mp4');
      } else {
        await this.shaka.load(stream.url, null, 'application/x-mpegurl');
      }
      if (seq !== this.loadSeq) return;
      if (stream.kind === 'twitch' && this.isLive) this.watch = { t: -1, since: Date.now(), end: -1, fed: Date.now(), told: 0, hung: false, failed: false, revived: 0 };
      // Beendeter Stream (Aufzeichnung direkt danach): wie ein Video, mit Dauer
      if (stream.kind === 'hls' && !this.shaka.isLive()) this.isLive = false;
      if (stream.kind !== 'twitch' && stream.kind !== 'progressive') this.#selectWantedAudio(stream);
      this.video.playbackRate = this.isLive ? 1 : this.speed;
      await this.video.play().catch(() => {});
      this.#skipSponsors();
      this.onTracks();
    } catch (err) {
      if (seq !== this.loadSeq) return;
      // LOAD_INTERRUPTED (7000): ein neueres Video wird schon geladen
      if (err?.code === 7000) return;
      this.#onShakaError(err, { token, stream, startMs, maxQuality });
    }
  }

  async stop() {
    const seq = ++this.loadSeq;
    clearTimeout(this.stallTimer);
    clearTimeout(this.netTimer);
    this.waiting = null;
    this.watch = null;
    this.#resetVideoState();
    this.token = null;
    this.status = 'idle';
    this.onStatus('idle');
    await this.shaka.unload().catch(() => {});
    if (seq === this.loadSeq) this.#dropSabr();
  }

  /** Das Netz ist wieder da: dort weiterladen, wo es hängen blieb. */
  online() {
    this.onlineAt = Date.now();
    if (this.waiting) this.#resumeSoon(1000);
  }

  #resumeSoon(ms) {
    clearTimeout(this.netTimer);
    this.netTimer = setTimeout(() => {
      const w = this.waiting;
      this.waiting = null;
      if (!w || w.token !== this.token) return;
      if (w.load) void this.load(w.load);
      else this.shaka.retryStreaming();
    }, ms);
  }

  /** [load]: Angaben zum Laden, wenn schon das gescheitert ist (nicht erst das Nachladen). */
  #onShakaError(err, load = null) {
    if (!this.token) return;
    const code = err?.code;
    const http = code === 1001 || code === 1002 || code === 1003;
    if (http && !err.handled && this.watch) this.watch.failed = true;
    const status = code === 1001 ? err?.data?.[1] : null;
    // Kein Netz: Daran ist weder YouTube noch Twitch schuld. Nicht den nächsten Zugang versuchen (nach vier Fehlversuchen
    // stand da „YouTube hat den Stream abgelehnt“, und die Stelle war weg), sondern warten – der Vorrat läuft so lange weiter.
    // Gleich nach der Rückkehr klappt oft noch nicht alles, deshalb gilt das noch ein paar Sekunden
    if (http && status === null && (!navigator.onLine || Date.now() - this.onlineAt < 15_000)) {
      console.warn('Player: kein Netz, wartet', errorDetail(err));
      this.waiting = { token: this.token, load: load ?? this.waiting?.load ?? null };
      if (navigator.onLine) this.#resumeSoon(2500);
      return;
    }
    // Shaka meldet Ladefehler als "behebbar" und versucht es endlos weiter. Ein einzelner Aussetzer
    // ist egal – lehnt YouTube aber ab (403) oder scheitert es wiederholt, hilft nur ein anderer Client.
    if (err?.severity !== undefined && err.severity !== shaka.util.Error.Severity.CRITICAL) {
      if (!http) return;
      const now = Date.now();
      this.httpErrors = (this.httpErrors ?? []).filter((t) => now - t < 30_000);
      this.httpErrors.push(now);
      // Twitch: erst wiederholte Ladefehler zählen als Hänger (ein einzelner Aussetzer würde sonst die Quelle wechseln)
      if (this.kind === 'twitch' && this.isLive && this.httpErrors.length >= 2) this.onStalled({ ...this.#stallInfo(), fehler: errorDetail(err) });
      if (status !== 403 && status !== 410 && this.httpErrors.length < 3) {
        console.warn('Player-Hinweis', code, status ?? '');
        return;
      }
    }
    this.httpErrors = [];
    // Twitch live, Netz kurz weg: kein Ende, #watchLive bringt ihn wieder in Gang (erst nach fünfmal Neuladen aufgeben)
    if (this.watch && http && status !== 403 && status !== 410 && this.reloads.count < 5) {
      console.warn('Player-Hinweis', code, status ?? '');
      return;
    }
    console.warn('Player-Fehler', code, status ?? '');
    const message = http
      ? `${this.kind === 'twitch' ? 'Twitch' : 'YouTube'} hat den Stream abgelehnt.`
      : code === 3016 || code === 3014 || code === 3015
        ? 'Dieses Videoformat kann nicht abgespielt werden.'
        : `Wiedergabefehler (${code ?? 'unbekannt'})`;
    this.status = 'error';
    window.gx.failed({ token: this.token, positionMs: this.positionMs, message, http, detail: errorDetail(err) });
  }

  // ---------------------------------------------------------------- SponsorBlock

  /** Neues Video: Stummschaltung zurück, Untertitel und erkannte Werbung vergessen. */
  #resetVideoState() {
    this.forceMute('sponsor', false);
    this.mutedBySponsor = false;
    this.lastSkip = null;
    this.adRanges = [];
    this.mp4VideoTrack = null;
    for (const el of this.captions.values()) {
      URL.revokeObjectURL(el.src);
      el.remove();
    }
    this.captions = new Map();
    this.caption = null;
  }

  setSegments(segments) {
    this.segments = Array.isArray(segments) ? segments : [];
    this.#skipSponsors();
  }

  /**
   * Stelle im Video zu einer SponsorBlock-Zeit: Hat YouTube vorher Werbung in den Stream geschnitten,
   * verschiebt sich alles um deren Länge.
   */
  #media(ms) {
    let out = ms;
    for (const r of this.adRanges) {
      if (r.startMs <= out) out += r.endMs - r.startMs;
      else break;
    }
    return out;
  }

  #skipSponsors() {
    if (this.video.paused) return;
    const pos = this.positionMs;
    // Serverseitig eingefügte Werbung: einfach dahinter springen
    const ad = this.adRanges.find((r) => pos >= r.startMs && pos < r.endMs - 250);
    if (ad) {
      this.video.currentTime = ad.endMs / 1000;
      if (!ad.reported) {
        ad.reported = true;
        this.onSkip({ label: 'Eingefügte Werbung', category: 'ad', ad: true });
      }
      return;
    }
    if (!this.segments.length) return;
    // Abschnitte zum Stummschalten (z. B. eingesprochene Werbung in Musikvideos)
    const mute = this.segments.find((s) => s.action === 'mute' && pos >= this.#media(s.startMs) && pos < this.#media(s.endMs));
    if (mute && !this.mutedBySponsor) {
      this.mutedBySponsor = true;
      this.forceMute('sponsor', true);
      this.onSkip({ ...mute, muted: true });
    } else if (!mute && this.mutedBySponsor) {
      this.mutedBySponsor = false;
      this.forceMute('sponsor', false);
    }
    const seg = this.segments.find((s) => s.action !== 'mute' && pos >= this.#media(s.startMs) && pos < this.#media(s.endMs) - 500 && !this.skipped.has(s.uuid));
    if (!seg) return;
    this.skipped.add(seg.uuid);
    let endMs = this.#media(seg.endMs);
    // Direkt anschließende oder überlappende Segmente in einem einzigen Sprung mitnehmen
    while (true) {
      const next = this.segments.find((s) => s.action !== 'mute' && !this.skipped.has(s.uuid) && this.#media(s.startMs) <= endMs + 500 && this.#media(s.endMs) > endMs);
      if (!next) break;
      this.skipped.add(next.uuid);
      endMs = this.#media(next.endMs);
    }
    const dur = this.durationMs;
    this.video.currentTime = (dur > 0 ? Math.min(endMs, dur) : endMs) / 1000;
    this.lastSkip = { seg, at: Date.now() };
    this.onSkip(seg);
  }

  /** Den zuletzt übersprungenen Abschnitt doch ansehen (bleibt als übersprungen markiert). */
  undoSkip() {
    const last = this.lastSkip;
    if (!last || Date.now() - last.at > 15_000) return false;
    this.lastSkip = null;
    this.video.currentTime = this.#media(last.seg.startMs) / 1000;
    return true;
  }

  /** Zum Höhepunkt (SponsorBlock-Highlight) springen. */
  seekToHighlight(ms) {
    this.seek(this.#media(ms));
  }

  /** emsg-Daten der SABR-Stücke: Stücke eines anderen Videos sind eingefügte Werbung. */
  #detectStitchedAd(type, response, context) {
    if (this.kind !== 'sabr' || type !== shaka.net.NetworkingEngine.RequestType.SEGMENT) return;
    const data = response?.data;
    if (!data || !data.byteLength) return;
    let meta;
    try {
      meta = parseEmsgSegmentMetadata(data instanceof Uint8Array ? data : new Uint8Array(data));
    } catch {
      return;
    }
    if (!meta?.hasStitchedAdBreakMetadata?.()) return;
    const stitched = meta.data?.['Stitched-Video-Id'];
    if (!stitched || stitched === this.videoId) return;
    const ref = context?.segment;
    const start = ref?.getStartTime?.();
    const end = ref?.getEndTime?.();
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;
    this.#addAdRange(Math.round(start * 1000), Math.round(end * 1000));
  }

  #addAdRange(startMs, endMs) {
    const list = [...this.adRanges, { startMs, endMs }].sort((a, b) => a.startMs - b.startMs);
    const merged = [];
    for (const r of list) {
      const last = merged.at(-1);
      if (last && r.startMs <= last.endMs + 250) last.endMs = Math.max(last.endMs, r.endMs);
      else merged.push({ ...r });
    }
    this.adRanges = merged;
    console.info('[werbung] eingefügte Werbung erkannt', merged.map((r) => `${Math.round(r.startMs / 1000)}–${Math.round(r.endMs / 1000)} s`).join(', '));
  }

  // ---------------------------------------------------------------- Untertitel

  /**
   * Untertitel zeigen ([track] aus stream.captions: { key, lang, label, auto, url }) oder ausblenden (null).
   * Die Datei holt der Hauptprozess (notfalls über einen anderen Client) und gibt sie als WebVTT zurück.
   * Angezeigt wird sie als eigene <track>-Spur am Video: Shakas Text-System (5.x) leert die Liste einer
   * nachträglich hinzugefügten Spur, sobald deren Platzhalter geladen ist – dann bliebe sie leer.
   */
  async setCaption(track) {
    const seq = this.loadSeq;
    const mine = (this.captionSeq = (this.captionSeq ?? 0) + 1);
    if (!track) {
      this.caption = null;
      this.#showCaption(null);
      return true;
    }
    let el = this.captions.get(track.key);
    if (!el) {
      const vtt = await window.gx.captionText(this.videoId, { url: track.url, lang: track.lang, auto: Boolean(track.auto) });
      // Anderes Video – oder inzwischen eine andere Sprache gewählt bzw. ausgeschaltet: die gilt
      if (seq !== this.loadSeq || mine !== this.captionSeq) return false;
      el = document.createElement('track');
      el.kind = 'subtitles';
      el.label = track.label;
      el.srclang = track.lang;
      el.src = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
      this.video.appendChild(el);
      this.captions.set(track.key, el);
    }
    this.#showCaption(el);
    this.caption = track.key;
    return true;
  }

  #showCaption(active) {
    for (const el of this.captions.values()) el.track.mode = el === active ? 'showing' : 'disabled';
  }

  // ---------------------------------------------------------------- Bedienung

  togglePlay() {
    if (this.video.ended) {
      this.video.currentTime = 0;
      this.video.play().catch(() => {});
    } else if (this.video.paused) this.video.play().catch(() => {});
    else this.video.pause();
  }

  play() {
    this.video.play().catch(() => {});
  }

  pause() {
    this.video.pause();
  }

  seek(ms) {
    if (this.isLive) {
      const range = this.shaka.seekRange();
      const to = Math.min(Math.max(ms / 1000, range.start), range.end);
      this.live.held = range.end - to > 1; // zurückgespult: dort bleiben, nicht aufholen (#keepUp)
      this.video.currentTime = to;
      return;
    }
    const d = this.video.duration;
    const t = Math.max(0, ms / 1000);
    this.video.currentTime = Number.isFinite(d) ? Math.min(t, Math.max(0, d - 0.25)) : t;
  }

  seekBy(deltaMs) {
    this.seek(this.positionMs + deltaMs);
  }

  setVolume(value) {
    this.video.volume = Math.min(100, Math.max(0, value)) / 100;
    if (value > 0) this.setMuted(false);
  }

  volumeBy(delta) {
    this.setVolume(Math.round(this.video.volume * 100) + delta);
  }

  /** Stumm, wie der Nutzer es will. Während Werbung oder eines SponsorBlock-Abschnitts gilt das erst danach. */
  setMuted(muted) {
    if (this.forcedMute.size) this.wantMuted = Boolean(muted);
    else this.video.muted = Boolean(muted);
  }

  get userMuted() {
    return this.forcedMute.size ? this.wantMuted : this.video.muted;
  }

  /**
   * Stumm aus einem Grund (verdeckte Werbung, SponsorBlock): Das Video bleibt stumm, bis kein Grund mehr
   * besteht – auch wenn der Nutzer währenddessen die Lautstärke ändert (früher war dann der Werbeton zu hören).
   */
  forceMute(reason, on) {
    if (on === this.forcedMute.has(reason)) return;
    if (on) {
      if (!this.forcedMute.size) this.wantMuted = this.video.muted;
      this.forcedMute.add(reason);
      this.video.muted = true;
    } else {
      this.forcedMute.delete(reason);
      if (!this.forcedMute.size) this.video.muted = this.wantMuted;
    }
  }

  /**
   * Adressen der Videostücke, die der Player gerade zeigt – mit etwas Spielraum davor und danach, am Übergang also zwei –
   * (null: unbekannt), der nächsten im Puffer und des Stücks, dessen Bild wirklich zu sehen ist (null: unbekannt, siehe
   * [watchFrames]): für die Werbepause ([AdCover]). Shakas Uhrzeit
   * (getPlayheadTimeAsDate) taugt dafür nicht: Sie springt beim Wechsel der Quelle.
   */
  segmentsAhead() {
    const at = this.video.currentTime;
    const [before, now, ...next] = this.#liveSegments();
    if (!now) return [null, [], null];
    const shown = [now];
    if (before && at < before.end + 0.15) shown.push(before);
    if (next[0] && at >= next[0].start - 0.3) shown.push(next[0]);
    const frame = this.frameAt === null ? null : [before, now, ...next].find((s) => s && this.frameAt >= s.start && this.frameAt < s.end);
    return [shown.map((s) => s.uri), next.map((s) => s.uri), frame?.uri ?? null];
  }

  /** Mitschreiben, welches Bild wirklich zu sehen ist – es kann der Abspielstelle hinterherhängen. Nur um Werbepausen herum. */
  watchFrames(on) {
    if (on === Boolean(this.frameWatch)) return;
    if (!on) {
      this.video.cancelVideoFrameCallback(this.frameWatch);
      this.frameWatch = 0;
      this.frameAt = null;
      return;
    }
    const next = () => {
      this.frameWatch = this.video.requestVideoFrameCallback((_now, meta) => {
        this.frameAt = meta.mediaTime;
        next();
      });
    };
    next();
  }

  /** Twitch live: [Stück davor oder null, gezeigtes Stück, alle folgenden] als { uri, start, end } – leer: unbekannt. */
  #liveSegments() {
    const manifest = this.kind === 'twitch' && this.isLive ? this.shaka?.getManifest() : null;
    const at = this.video.currentTime;
    const info = (s) => (s ? { uri: s.getUris()[0], start: s.getStartTime(), end: s.getEndTime() } : null);
    for (const variant of manifest?.variants ?? []) {
      // nur die gerade geladene Qualität hat einen Index
      const index = variant.video?.segmentIndex;
      const pos = index?.find(at) ?? null;
      const now = pos === null ? null : info(index.get(pos));
      if (!now || at < now.start || at >= now.end) continue;
      const list = [info(index.get(pos - 1)), now];
      for (let i = pos + 1, s = index.get(i); s && list.length < 60; s = index.get(++i)) list.push(info(s));
      return list;
    }
    return [];
  }

  /** Twitch live: Shakas Live-Rand am Ende der Playlist halten (Regel und Grund: [edgeShift]). */
  #holdEdge() {
    if (this.kind !== 'twitch' || !this.isLive || !this.watch) return;
    const manifest = this.shaka?.getManifest();
    const timeline = manifest?.presentationTimeline;
    if (!timeline) return;
    let end = -Infinity;
    let last = 0;
    // gerade keine Playlist da (Wechsel der Qualität, Netz weg): das Bisherige gilt weiter
    if (this.edgeEnd) ({ end, last } = this.edgeEnd);
    for (const variant of manifest.variants) {
      const index = variant.video?.segmentIndex; // nur die gerade geladene Qualität hat einen
      const n = index ? index.getNumReferences() : 0;
      const seg = n ? index.get(index.getNumEvicted() + n - 1) : null;
      if (!seg || seg.getEndTime() <= end) continue;
      end = seg.getEndTime();
      last = end - seg.getStartTime();
      this.edgeEnd = { end, last };
    }
    const shift = edgeShift({ edge: timeline.getSegmentAvailabilityEnd(), end, last });
    if (!shift) return;
    this.edgeOffset += shift * 1000;
    timeline.setClockOffset(this.edgeOffset);
  }

  /** Vorrat (s) hinter der Abspielstelle, auch hinter Lücken. */
  #bufferedAhead() {
    const t = this.video.currentTime;
    return bufferedRanges(this.video.buffered).reduce((sum, r) => sum + Math.max(0, r.end - Math.max(r.start, t)), 0);
  }

  /** Woran es hängt – fürs Protokoll des Werbeblockers. */
  #stallInfo() {
    const v = this.video;
    const s = (x) => Math.round(x * 10) / 10;
    const range = this.shaka?.seekRange?.() ?? { start: 0, end: 0 };
    return {
      stelle: s(v.currentTime),
      puffer: bufferedRanges(v.buffered).map((r) => `${s(r.start)}–${s(r.end)}`).join(' ') || 'leer',
      fenster: `${s(range.start)}–${s(range.end)}`,
      qualitaet: this.currentHeight() || undefined,
      springt: v.seeking || undefined,
      aufzeichnung: this.live.archive || undefined,
    };
  }

  /**
   * Twitch live: Steht das Bild, obwohl es weitergehen könnte, hilft nur neu laden – das tat bisher der Nutzer von Hand.
   * Der Stream wird dafür frisch geholt (Hauptprozess); klappt das nicht (Netz weg), bleibt alles, wie es ist.
   */
  #watchLive() {
    const v = this.video;
    const w = this.watch;
    if (!w || !this.token) return;
    const now = Date.now();
    const ranges = v.buffered;
    const end = ranges.length ? ranges.end(ranges.length - 1) : -1;
    if (end !== w.end) {
      w.end = end;
      w.fed = now;
      w.failed = false;
    }
    if (w.failed && now - w.fed >= 1000 && now - w.revived >= 2000 && this.#bufferedAhead() < 5) {
      w.revived = now;
      this.#revive();
    }
    if (now - w.told >= 1000) {
      w.told = now;
      this.onAhead(Math.max(0, this.bufferedMs - this.positionMs));
    }
    // Ein Sprung ist noch kein Bild: erst wenn es wirklich weiterläuft, beginnt die Zeit von vorn
    const runs = v.currentTime !== w.t && !v.seeking && v.readyState > 2;
    w.t = v.currentTime;
    if (runs || v.paused || v.ended || this.status === 'error') {
      if (runs && w.hung) this.onStalled({ weiter: `nach ${((now - w.since) / 1000).toFixed(1)} s` });
      w.hung = false;
      w.since = now;
      if (now - this.reloads.at > 60_000) this.reloads.count = 0;
      return;
    }
    const still = (now - w.since) / 1000;
    if (still >= 4.5) w.hung = true;
    if (!isStuck({ still, ahead: this.#bufferedAhead(), idle: (now - w.fed) / 1000 })) return;
    // nicht öfter als nötig: nach 20, 40, dann alle 60 s
    if (now - this.reloads.at < Math.min(60, 20 * this.reloads.count) * 1000) return;
    this.reloads = { at: now, count: this.reloads.count + 1 };
    this.onStalled({ neu: `Bild steht seit ${still.toFixed(1)} s`, ...this.#stallInfo() });
    window.gx.stuck?.({ token: this.token });
  }

  /**
   * Ist die Playlist einer neuen Qualität nicht zu haben und keine andere übrig, lädt Shaka nie wieder etwas (5.2:
   * retry() übergeht genau diesen Fehler) – der Ladekreis drehte sich, bis man den Stream von Hand neu lud. Ein Wechsel
   * der Qualität stößt es wieder an; der Vorrat bleibt dabei erhalten.
   */
  #revive() {
    const tracks = this.shaka.getVariantTracks();
    const active = tracks.find((t) => t.active);
    const others = tracks.filter((t) => !t.active && t.height).sort((a, b) => b.height - a.height);
    const other = others.find((t) => t.height < (active?.height ?? Infinity)) ?? others.at(-1);
    if (!other) return; // alle gerade gesperrt (maxDisabledTime): beim nächsten Mal
    this.shaka.selectVariantTrack(other);
    // selbst gewählte Qualität: sofort zurück, das holt ihre Playlist neu
    if (this.fixedHeight && active) this.shaka.selectVariantTrack(active);
  }

  /** Twitch live: nicht weiter hinter live als nötig, kein Schwarz zu viel (Regel: [liveStep]). */
  #keepUp() {
    const v = this.video;
    if (this.kind !== 'twitch' || !this.isLive || !this.token || v.paused || v.seeking || v.readyState < 3) return;
    const segments = this.#liveSegments().slice(1).map((s) => ({ ...s, black: isBlack(s.uri), covered: this.isCovered(s.uri) }));
    const { archive, archiveEnd, held } = this.live;
    const since = archiveEnd ? Date.now() - archiveEnd : -1;
    const { rate, to } = liveStep({
      t: v.currentTime,
      segments,
      buffered: this.bufferedMs / 1000,
      rate: v.playbackRate,
      archive,
      // erst die Playlist der nächsten Quelle abwarten, sonst spränge er zweimal
      afterArchive: since > 3000 && since < 30_000,
      held,
    });
    if (v.playbackRate !== rate) v.playbackRate = rate;
    if (to === undefined) return;
    if (!segments[0].black) this.live.archiveEnd = 0;
    v.currentTime = to;
  }

  setSpeed(value) {
    this.speed = value;
    if (!this.isLive) this.video.playbackRate = value;
  }

  /** Auflösungen mit Bildrate und HDR (1080p60, 2160p HDR …), absteigend – je Höhe die beste. */
  variants() {
    const seen = new Map();
    for (const t of this.shaka?.getVariantTracks?.() ?? []) {
      if (!t.height) continue;
      const hdr = Boolean(t.hdr && t.hdr !== 'SDR');
      const old = seen.get(t.height);
      seen.set(t.height, { height: t.height, frameRate: Math.max(t.frameRate ?? 0, old?.frameRate ?? 0), hdr: hdr || Boolean(old?.hdr) });
    }
    return [...seen.values()].sort((a, b) => b.height - a.height);
  }

  /** Tonspuren (YouTube: Original und Synchronfassungen); leer, wenn es nur eine gibt. */
  audioTracks() {
    const list = this.shaka?.getAudioTracks?.() ?? [];
    return list.length > 1 ? list : [];
  }

  selectAudio(track) {
    this.audioChoice = track;
    this.#switchAudio(track);
    this.onTracks();
  }

  /** Bei fester Qualität sucht Shaka zur neuen Tonspur sonst eine Bildstufe nach Leitung aus. */
  #switchAudio(track) {
    this.audio = track;
    const variant = this.fixedHeight ? variantFor(this.shaka.getVariantTracks(), this.fixedHeight, track) : null;
    if (variant) this.shaka.selectVariantTrack(variant, true);
    else this.shaka.selectAudioTrack(track);
  }

  /**
   * Nach dem Laden: der Originalton (Shaka nähme sonst womöglich eine Synchronfassung, etwa in der Sprache des PCs) –
   * oder die Tonspur, die für dieses Video schon gewählt war.
   */
  #selectWantedAudio(stream) {
    const list = this.shaka.getAudioTracks?.() ?? [];
    if (list.length < 2) return;
    const pick = (this.audioChoice && sameChoice(list, this.audioChoice)) ?? originalTrack(list, stream.audioTracks?.find((t) => t.original));
    if (!pick) return;
    if (pick.active) this.audio = pick;
    else this.#switchAudio(pick);
  }

  /** "Statistiken für Interessierte": Auflösung, Bildrate, Codecs, Bitrate, Schätzung der Leitung, Puffer, verworfene Bilder. */
  stats() {
    const s = this.shaka?.getStats?.() ?? {};
    const tracks = this.shaka?.getVariantTracks?.() ?? [];
    const active = tracks.find((t) => t.active) ?? null;
    const q = this.video.getVideoPlaybackQuality?.() ?? null;
    const best = tracks.reduce((a, t) => (t.height > (a?.height ?? 0) ? t : a), null);
    const num = (v) => (Number.isFinite(v) && v > 0 ? v : null);
    return {
      width: this.video.videoWidth,
      height: this.video.videoHeight,
      frameRate: num(active?.frameRate),
      hdr: active?.hdr ?? null,
      videoCodec: active?.videoCodec ?? null,
      audioCodec: active?.audioCodec ?? null,
      bitrate: num(active?.bandwidth) ?? num(s.streamBandwidth),
      estimate: num(s.estimatedBandwidth),
      dropped: q?.droppedVideoFrames ?? null,
      frames: q?.totalVideoFrames ?? null,
      bufferMs: Math.max(0, this.bufferedMs - this.positionMs),
      bestHeight: best?.height ?? null,
    };
  }

  currentHeight() {
    return (this.shaka?.getVariantTracks?.() ?? []).find((t) => t.active)?.height ?? 0;
  }

  /** 0 = automatisch (bis zur Höchstqualität aus den Einstellungen). */
  setQuality(height) {
    this.fixedHeight = height;
    this.#configure();
    if (!height) return this.onTracks();
    // Die Tonspur bleibt: Shaka führt jede Bildstufe mit jeder Sprache
    const tracks = this.shaka.getVariantTracks();
    const variant = variantFor(tracks, height, this.audio ?? tracks.find((t) => t.active));
    if (variant) this.shaka.selectVariantTrack(variant, true);
    this.onTracks();
  }

  setMaxQuality(height) {
    this.maxQuality = height;
    this.#configure();
  }

  /**
   * Twitch live: steht das Bild länger als einen Moment vor einer kleinen Lücke im Puffer, über sie springen –
   * Shaka tut das nahe am Live-Ende nicht (siehe gap-jump.js), etwa während der Aufzeichnung in einer Werbepause.
   * Größere Lücken erst, wenn es auch nach 2,5 s noch davor steht.
   */
  #jumpGap() {
    const v = this.video;
    // Shaka hält das Bild auch an (Geschwindigkeit 0), wenn der Vorrat bis zur Lücke nicht für die nächste Sekunde reicht
    const waits = (v.readyState > 0 && v.readyState <= 2) || v.playbackRate === 0;
    const stuck = this.kind === 'twitch' && this.isLive && Boolean(this.token) && !v.paused && !v.seeking && waits;
    if (!stuck || v.currentTime !== this.gapAt.t) {
      this.gapAt = { t: stuck ? v.currentTime : -1, since: Date.now() };
      return;
    }
    const still = Date.now() - this.gapAt.since;
    if (still < 750) return; // Shaka zuerst
    const to = smallGapTarget(bufferedRanges(v.buffered), v.currentTime, still < 2500 ? MAX_GAP : ANY_GAP, still < 2500 ? undefined : 2);
    if (to === null) return;
    this.gapAt = { t: -1, since: 0 };
    v.currentTime = to;
  }

  /**
   * Twitch live: Der Werbeblocker liefert gerade aus der Aufzeichnung (bzw. nicht mehr).
   * Deren Stücke sind 10 s lang – Shaka würde die Playlist sonst nur alle 10 s neu laden und der Puffer liefe leer.
   */
  setArchive(on) {
    if (on === this.live.archive) return;
    this.live.archive = on;
    this.live.archiveEnd = on ? 0 : Date.now();
    this.setUpdatePeriod(on ? 2 : -1);
  }

  /**
   * Live-Playlist alle [seconds] s neu laden (-1: so oft, wie es ihr letztes Stück sagt). Gilt bis zum nächsten Video.
   */
  setUpdatePeriod(seconds) {
    const next = seconds > 0 ? seconds : -1;
    if (next === (this.updatePeriod ?? -1)) return;
    this.updatePeriod = next;
    this.#configure();
  }
}
