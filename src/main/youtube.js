// Alle YouTube-Abfragen über YouTube.js (InnerTube) – ohne Werbedaten.
// Läuft im Hauptprozess; der Player im Fenster bekommt nur fertige Manifeste.

import vm from 'node:vm';
import { Innertube, Platform, UniversalCache, Log, YT, YTNodes, Constants } from 'youtubei.js';
import { buildSabrFormat } from 'googlevideo/utils';

Log.setLevel(Log.Level.NONE);

// YouTube verschlüsselt die Stream-Adressen mit Funktionen aus seinem Player-Skript. YouTube.js schneidet
// sie heraus und hängt selbst "return process(n, sp, sig)" an – ausführen müssen wir den Code.
// Das passiert abgeschottet: eigener Kontext ohne Node (kein process, kein require), ohne eval/new Function
// darin und mit Zeitlimit – ein kaputtes oder bösartiges Skript kann den Hauptprozess (und damit auch den
// Empfänger fürs Handy) weder übernehmen noch einfrieren.
const PLAYER_SCRIPT_TIMEOUT_MS = 3000;

export function evalPlayerScript(code) {
  const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  const result = vm.runInContext(`(function () {\n${code}\n})()`, context, { timeout: PLAYER_SCRIPT_TIMEOUT_MS, filename: 'youtube-player.js' });
  if (!result || typeof result !== 'object') return result;
  // Nur einfache Werte zurück in die Hauptwelt (keine Objekte aus dem fremden Kontext)
  const out = {};
  for (const key of Object.keys(result)) {
    const value = result[key];
    if (value === undefined || value === null || ['string', 'number', 'boolean'].includes(typeof value)) out[key] = value;
  }
  return out;
}

Platform.shim.eval = async (data) => evalPlayerScript(data.output);

/**
 * Reihenfolge der YouTube-Clients für die Streams. Nicht jeder liefert jedes Video,
 * und YouTube sperrt mal den einen, mal den anderen – also der Reihe nach probieren.
 */
// (Stand Oktober 2026: Web/Mobile Web liefern oft nur noch die 360p-Datei. "TV" meldet sich wie ein
// Samsung-Fernseher – siehe TV_SAMSUNG – und liefert direkte Adressen bis 4K ohne PO-Token.)
export const STREAM_CLIENTS = ['TV', 'VISIONOS', 'TV_SIMPLY', 'IOS', 'MWEB', 'ANDROID_VR'];

// Mit Google-Konto: Diese Clients akzeptieren Konto-Cookies (TV braucht kein PO-Token) …
// (TV_SIMPLY nimmt keine Cookies an – HTTP 400)
export const ACCOUNT_CLIENTS = ['TV', 'MWEB'];
// … und diese die Anmeldung per Code (Token von YouTube auf dem Fernseher)
// (TV_SIMPLY lehnt das Fernseher-Token mit HTTP 400 ab; TV liefert mit Konto oft nur SABR – siehe unten)
export const DEVICE_CLIENTS = ['TV', 'TV_EMBEDDED'];
const ACCOUNT_PREFIX = 'Konto ';
const EXPIRED_MESSAGE = 'Google-Anmeldung abgelaufen – bitte in den Einstellungen neu anmelden';
// Erneuern des Tokens abgelehnt: in Google widerrufen oder abgelaufen
const REFRESH_REJECTED = /refresh access token: 4\d\d|invalid_grant|Invalid tokens/i;

// Diese Clients bekommen ein PO-Token (wie YouTube im Browser), wenn eins erzeugt werden kann
const PO_CLIENTS = new Set(['MWEB', 'WEB']);
const BOT_REASON = /\bbot\b|sign in|anmelden|confirm you/i;
/** Bot-Sperre? "Sign in to confirm your age" ist keine, sondern die Altersprüfung. */
const isBotReason = (reason) => BOT_REASON.test(reason) && !AGE_REASON.test(reason);

/**
 * Der Fernseher-Client wie ein Samsung-Fernseher (Tizen) mit der älteren App-Version 5 – so macht es auch
 * yt-dlp ("tv_samsung"): direkte Adressen bis 4K, kein PO-Token, mit Cookies und mit dem Token der
 * Anmeldung per Code. Die aktuelle Fernseher-App (Version 7) bekommt "Die Seite muss neu geladen werden".
 * YouTube.js setzt für "TV" nur Name, Version und userAgent – Gerät, System und den User-Agent der Anfrage
 * ergänzt tvFetch().
 */
export const TV_SAMSUNG = {
  version: '5.20260707',
  userAgent: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 2.4.0) AppleWebKit/538.1 (KHTML, like Gecko) Version/2.4.0 TV Safari/538.1',
  deviceMake: 'Samsung',
  deviceModel: 'UKS9800',
  osName: 'Tizen',
  osVersion: '2.4.0',
};
Constants.CLIENTS.TV.VERSION = TV_SAMSUNG.version;
Constants.CLIENTS.TV.USER_AGENT = TV_SAMSUNG.userAgent;

// Vision Pro wie in der Android-App (NewPipe Extractor): neuere App-Version, und die Video-Stücke mit der
// Kennung der YouTube-App laden
Constants.CLIENTS.VISIONOS.VERSION = '1.04';
Constants.CLIENTS.VISIONOS.OS_VERSION = '26.6.0.23O770';
const VISIONOS_APP_UA = 'com.google.visionos.youtube/1.04(RealityDevice17,1; U; CPU visionOS 26_6_0 like Mac OS X; de_DE)';

/** Kennung, mit der die Video-Stücke eines Clients geladen werden (null: egal). */
export function streamUserAgent(url) {
  let c = null;
  try {
    c = new URL(url).searchParams.get('c');
  } catch {
    return null;
  }
  switch (c) {
    case 'VISIONOS':
      return VISIONOS_APP_UA;
    case 'IOS':
      return Constants.CLIENTS.IOS.USER_AGENT;
    case 'ANDROID_VR':
      return Constants.CLIENTS.ANDROID_VR.USER_AGENT;
    case 'TVHTML5':
      return TV_SAMSUNG.userAgent;
    default:
      return null;
  }
}

/**
 * Player-Anfragen als „Vorschau ohne Werbung“ stellen (isInlinePlaybackNoAd – so spielt youtube.com Videos in der
 * Übersicht an). Der Server lässt Player, die die Werbung nicht zeigen, vor dem Start etwa so lange warten, wie sie gedauert
 * hätte (SABR: backoffTimeMs) – als „lange Ladezeit“ zu sehen; laut https://iter.ca/post/yt-adblock/ hilft das Feld dagegen.
 * Geprüft am 27.12.2026 ohne Konto (WEB): Die Antwort selbst ändert sich dadurch nicht, sie nennt weiter Werbeplätze. Ob
 * die Wartezeit wegfällt, zeigt erst der Stream.
 */
export function noAdFetch(base) {
  const fetchImpl = base ?? ((...args) => globalThis.fetch(...args));
  return (input, init = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input?.url ?? '';
    if (typeof init.body !== 'string' || !/\/youtubei\/v1\/player(?:\?|$)/.test(url)) return fetchImpl(input, init);
    let body;
    try {
      body = JSON.parse(init.body);
    } catch {
      return fetchImpl(input, init);
    }
    if (!body?.videoId) return fetchImpl(input, init);
    body.playbackContext = { ...body.playbackContext, contentPlaybackContext: { ...body.playbackContext?.contentPlaybackContext, isInlinePlaybackNoAd: true } };
    return fetchImpl(input, { ...init, body: JSON.stringify(body) });
  };
}

/** Alle Anpassungen der Innertube-Anfragen. */
const innertubeFetch = (base) => newTextsFetch(tvFetch(noAdFetch(base)));

/** Texte, die YouTube.js seit YouTubes Umbau Ende 2026 nicht mehr findet, an die alten Stellen bringen. */
function newTextsFetch(base) {
  const fetchImpl = base ?? ((...args) => globalThis.fetch(...args));
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input?.url ?? '';
    const res = await fetchImpl(input, init);
    if (!res.ok || !/\/youtubei\/v1\/(?:browse|search|next)(?:\?|$)/.test(url)) return res;
    const body = await res.text();
    const headers = new Headers(res.headers);
    // Der Text ist schon entpackt – die alten Angaben dazu stimmen nicht mehr
    headers.delete('content-encoding');
    headers.delete('content-length');
    return new Response(withOldTexts(body), { status: res.status, statusText: res.statusText, headers });
  };
}

const ICON = /YTICON_[A-Z0-9_]*(PERSON|VIDEO)/;
const iconOf = (node) => ICON.exec(JSON.stringify(node ?? null))?.[1] ?? null;

/** Kanalkopf: Abonnenten und Videos in einem Text, "2,31 Mio.38.618" – getrennt nur durch Symbole. */
function splitCounts(part) {
  const content = part?.text?.content;
  if (!content) return [part];
  const cuts = (part.text.attachmentRuns ?? []).map((r) => [Number(r.startIndex) || 0, iconOf(r)]).filter(([, icon]) => icon).sort((a, b) => a[0] - b[0]);
  const lead = iconOf(part.leadingIcon);
  if (!lead && !cuts.length) return [part];
  const words = { PERSON: ['Abonnent', 'Abonnenten'], VIDEO: ['Video', 'Videos'] };
  const marks = [[0, lead], ...cuts];
  return marks
    .map(([from, icon], i) => {
      const number = content.slice(from, marks[i + 1]?.[0]).trim();
      return { text: { content: icon && COUNT_TEXT.test(number) ? `${number} ${words[icon][number === '1' ? 0 : 1]}` : number } };
    })
    .filter((p) => p.text.content);
}

/**
 * - Shorts-Kacheln: Aufrufe unter "secondRow" statt "secondaryText" (die Shorts standen ohne Aufrufe da)
 * - Kanalkopf: siehe [splitCounts] (Abonnenten und Zahl der Videos fehlten)
 */
export function withOldTexts(body) {
  const shorts = body.includes('"shortsLockupViewModel"') && body.includes('"secondRow"');
  if (!shorts && !body.includes('"pageHeaderViewModel"')) return body;
  let json;
  try {
    json = JSON.parse(body);
  } catch {
    return body;
  }
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    const overlay = node.shortsLockupViewModel?.overlayMetadata;
    if (overlay && !overlay.secondaryText) {
      const content = (overlay.secondRow?.metadataParts ?? []).map((p) => p?.text?.content).filter(Boolean).join(' · ');
      if (content) overlay.secondaryText = { content };
    }
    for (const row of node.pageHeaderViewModel?.metadata?.contentMetadataViewModel?.metadataRows ?? []) {
      if (Array.isArray(row?.metadataParts)) row.metadataParts = row.metadataParts.flatMap(splitCounts);
    }
    for (const value of Object.values(node)) walk(value);
  };
  walk(json);
  return JSON.stringify(json);
}

/** Innertube-Anfragen des Fernseher-Clients (TVHTML5) zu Samsung-Anfragen machen. */
export function tvFetch(base) {
  const fetchImpl = base ?? ((...args) => globalThis.fetch(...args));
  return (input, init = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input?.url ?? '';
    if (typeof init.body !== 'string' || !url.includes('/youtubei/v1/') || !init.body.includes('"TVHTML5"')) return fetchImpl(input, init);
    let body;
    try {
      body = JSON.parse(init.body);
    } catch {
      return fetchImpl(input, init);
    }
    const c = body?.context?.client;
    if (c?.clientName !== 'TVHTML5') return fetchImpl(input, init);
    Object.assign(c, { clientVersion: TV_SAMSUNG.version, userAgent: TV_SAMSUNG.userAgent, deviceMake: TV_SAMSUNG.deviceMake, deviceModel: TV_SAMSUNG.deviceModel, osName: TV_SAMSUNG.osName, osVersion: TV_SAMSUNG.osVersion });
    delete c.browserName;
    delete c.browserVersion;
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set('User-Agent', TV_SAMSUNG.userAgent);
    headers.set('X-Youtube-Client-Version', TV_SAMSUNG.version);
    return fetchImpl(input, { ...init, headers, body: JSON.stringify(body) });
  };
}

export const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
export const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
// Playlists (PL…, OLAK…, UU… usw.) und Mixe (RD…: über „Als Nächstes“ statt als Playlist abgerufen)
export const PLAYLIST_ID = /^[A-Za-z0-9_-]{12,64}$/;
export const isMix = (id) => /^RD/.test(id ?? '');
const channelIdOf = (value) => (CHANNEL_ID.test(value ?? '') ? value : null);
// Zeilen wie "109.546 Aufrufe" oder "vor 3 Monaten" sind kein Kanalname
// (nur mit Zahl – Kanäle heißen auch mal "Santiago", "Street Views" oder "Vor Ort")
const VIEWS_TEXT = /^(?:keine|no)\s+(?:aufrufe|views)\b|\d.*\b(?:aufrufe?\b|views?\b|zuschauer|watching\b)/i;
const PUBLISHED_TEXT = /^vor (?:\d|ein)|\d.*\bago$|\b(?:gestreamt|streamed|premieres?)\b.*\d|\d.*\b(?:gestreamt|streamed)\b/i;
// Seit Ende 2026 kürzt YouTube die Kacheln: "1,3 Mio." statt "1,3 Mio. Aufrufe", "vor 7 Std." statt "vor 7 Stunden"
const COUNT_TEXT = /^\d[\d.,]*\s*(?:Tsd\.?|Mio\.?|Mrd\.?|bn|[KMB])?$/i;
// Geplanter Livestream oder Premiere: "8 warten", "Geplant für: 30.12.26, 20:00"
const WAITING_TEXT = /^\d[\d.,]*\s*(?:warten|wartet|waiting)\b/i;
const DATE_TIME = /(\d{1,2})\.(\d{1,2})\.(\d{2,4}),?\s+(\d{1,2}):(\d{2})/;

/** "1,3 Mio." → "1,3 Mio. Aufrufe" (bzw. Zuschauer); Texte mit Wort bleiben. */
function countText(value, live = false) {
  const t = value.trim();
  if (!COUNT_TEXT.test(t)) return t;
  return `${t} ${live ? 'Zuschauer' : t === '1' ? 'Aufruf' : 'Aufrufe'}`;
}

const plannedFormat = new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' });

/** Angaben eines noch nicht gestarteten Videos: wann es losgeht (null: unbekannt), als Zeitpunkt und als Text. */
function plannedMeta(at) {
  const known = at instanceof Date && Number.isFinite(at.getTime());
  return { isUpcoming: true, ...(known ? { publishedAt: at.getTime() } : {}), publishedText: known ? `Geplant für ${plannedFormat.format(at)}` : 'Geplant' };
}

/** Zeitpunkt aus "Geplant für: 30.12.26, 20:00" (Ortszeit) oder null. */
function plannedTime(value) {
  const m = DATE_TIME.exec(value ?? '');
  return m ? new Date(m[3].length > 2 ? Number(m[3]) : 2000 + Number(m[3]), Number(m[2]) - 1, Number(m[1]), Number(m[4]), Number(m[5])) : null;
}

// poTokens: { available(): boolean, mint(binding): Promise<string> } – siehe potoken.js
// account: { loggedIn(), method(), cookieHeader(), deviceTokens(), onTokens(tokens), fetch, onExpired() } – siehe account.js
let options = { lang: 'de', location: 'DE', fetch: undefined, cacheDir: undefined, poTokens: null, account: null };
let clientPromise = null;
let clientAt = 0;
let accountPromise = null;
let accountAt = 0;
let accountEpoch = 0; // zählt mit jeder An- und Abmeldung hoch
// GX Tube läuft oft tagelang im Infobereich: Besucher-ID und Player-Skript veralten irgendwann
const CLIENT_TTL_MS = 12 * 60 * 60 * 1000;
const searches = new Map();
let searchCounter = 0;

export function configure(opts) {
  options = { ...options, ...opts };
  clientPromise = null;
  accountPromise = null;
}

function cache() {
  return options.cacheDir ? new UniversalCache(true, options.cacheDir) : undefined;
}

export function client() {
  const old = clientPromise && Date.now() - clientAt > CLIENT_TTL_MS ? clientPromise : null;
  if (!clientPromise || old) {
    clientAt = Date.now();
    const created = Innertube.create({
      lang: options.lang,
      location: options.location,
      retrieve_player: true,
      // Echte Besucher-ID von YouTube holen (wie die Android-App): Mit einer selbst erzeugten verlangt
      // YouTube bei vielen Videos "Melde dich an, damit wir sehen, dass du kein Bot bist"
      generate_session_locally: false,
      // Bei jedem Start neu holen: Gespeicherte Sitzungen älterer Versionen haben noch die selbst erzeugte
      enable_session_cache: false,
      fetch: innertubeFetch(options.fetch),
      cache: cache(),
    }).catch((e) => {
      if (old) {
        // Erneuern ging gerade nicht: mit dem alten weiter, in ein paar Minuten nochmal
        clientAt = Date.now() - CLIENT_TTL_MS + 10 * 60 * 1000;
        return old;
      }
      if (clientPromise === created) clientPromise = null;
      throw e;
    });
    clientPromise = created;
  }
  return clientPromise;
}

// ------------------------------------------------------------------ Google-Konto

class AccountError extends Error {}

/** Werte aus der ytcfg einer YouTube-Seite (angemeldet?, Besucher-ID, DataSync-ID). */
export function parseYtcfg(html) {
  const str = (key) => {
    const m = String(html).match(new RegExp(`"${key}":"((?:[^"\\\\]|\\\\.)*)"`));
    return m ? JSON.parse(`"${m[1]}"`) : null;
  };
  const loggedIn = String(html).match(/"LOGGED_IN":(true|false)/);
  return {
    loggedIn: loggedIn ? loggedIn[1] === 'true' : null,
    visitorData: str('VISITOR_DATA'),
    dataSyncId: str('DATASYNC_ID'),
  };
}

function accountMethod() {
  return options.account?.loggedIn() ? (options.account.method?.() ?? 'cookies') : null;
}

/** Konto-Client mit der Anmeldung per Code: Innertube mit den Tokens (Bearer), wie YouTube auf dem Fernseher. */
async function createDeviceClient() {
  const acc = options.account;
  const tokens = acc.deviceTokens?.();
  if (!tokens) throw new AccountError('nicht angemeldet');
  const yt = await Innertube.create({
    lang: options.lang,
    location: options.location,
    retrieve_player: true,
    generate_session_locally: false,
    enable_session_cache: false,
    fetch: innertubeFetch(options.fetch),
    cache: cache(),
  });
  yt.session.on('update-credentials', ({ credentials }) => acc.onTokens?.({ ...credentials }));
  try {
    await yt.session.signIn({ ...tokens });
  } catch (e) {
    if (REFRESH_REJECTED.test(String(e?.message))) {
      acc.onExpired?.();
      throw new AccountError(EXPIRED_MESSAGE);
    }
    throw e;
  }
  return { yt, dataSyncId: null, clients: DEVICE_CLIENTS };
}

async function createAccountClient() {
  if (accountMethod() === 'device') return createDeviceClient();
  const acc = options.account;
  const cookie = acc?.loggedIn() ? await acc.cookieHeader() : null;
  if (!cookie) throw new AccountError('nicht angemeldet');
  // Startseite mit Konto: Ist die Anmeldung noch gültig? Dazu Besucher- und DataSync-ID wie im Browser
  let cfg = { loggedIn: null, visitorData: null, dataSyncId: null };
  try {
    const res = await acc.fetch(`https://www.youtube.com/?hl=${options.lang}&gl=${options.location}`, { headers: { Accept: 'text/html' } });
    if (res.ok) cfg = parseYtcfg(await res.text());
  } catch (e) {
    console.warn('[konto]', e?.message ?? e);
  }
  if (cfg.loggedIn === false) {
    acc.onExpired?.();
    throw new AccountError(EXPIRED_MESSAGE);
  }
  const yt = await Innertube.create({
    lang: options.lang,
    location: options.location,
    retrieve_player: true,
    // Besucher-ID von der YouTube-Startseite mit Konto – fehlt sie, von YouTube holen statt erfinden
    generate_session_locally: Boolean(cfg.visitorData),
    enable_session_cache: false,
    visitor_data: cfg.visitorData ?? undefined,
    cookie,
    fetch: innertubeFetch(acc.fetch),
    cache: cache(),
  });
  return { yt, dataSyncId: cfg.dataSyncId, clients: ACCOUNT_CLIENTS };
}

function accountClient() {
  if (accountPromise && Date.now() - accountAt > CLIENT_TTL_MS) accountPromise = null;
  if (!accountPromise) {
    accountAt = Date.now();
    const created = createAccountClient().catch((e) => {
      // Inzwischen neu angemeldet: den Client des neuen Kontos stehen lassen
      if (accountPromise === created) accountPromise = null;
      throw e;
    });
    accountPromise = created;
  }
  return accountPromise;
}

/** Nach An- oder Abmelden: Konto-Client neu aufbauen. */
export function resetAccount() {
  accountPromise = null;
  accountEpoch++;
  accountFirstUntil = 0;
  accountFeedCache = { at: 0, videos: null }; // Abo-Feed des vorigen Kontos
}

/** Name und Bild des angemeldeten Kontos (nur zur Anzeige). */
export async function accountProfile() {
  const { yt, clients } = await accountClient();
  let items;
  if (clients === DEVICE_CLIENTS) {
    // Mit dem Fernseher-Token antwortet nur der TV-Client
    const info = await yt.account.getInfo(false);
    items = info.page?.contents_memo?.getType(YTNodes.AccountItem) ?? [];
  } else {
    items = await yt.account.getInfo(true);
  }
  const me = items.find((i) => i.is_selected) ?? items[0];
  if (!me) return null;
  return { name: text(me.account_name) || null, photo: bestThumb(me.account_photo) };
}

// ------------------------------------------------------------------ Umwandeln

const text = (t) => (t == null ? '' : typeof t === 'string' ? t : t.text ?? t.toString?.() ?? '');

function parseDuration(str) {
  if (!str) return -1;
  const parts = String(str).trim().split(':').map((p) => parseInt(p, 10));
  if (parts.some((p) => Number.isNaN(p))) return -1;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

function bestThumb(list, id) {
  const arr = Array.isArray(list) ? list : [];
  const pick = arr.filter((t) => t?.url).sort((a, b) => (b.width || 0) - (a.width || 0))[0];
  if (pick?.url) return pick.url.startsWith('//') ? 'https:' + pick.url : pick.url;
  return id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : null;
}

/** Ein Video aus den verschiedenen YouTube-Kacheln (Video, CompactVideo, LockupView …). */
export function toVideo(node) {
  if (!node) return null;
  if (node.type === 'LockupView') {
    if (node.content_type !== 'VIDEO' && node.content_type !== 'SHORT') return null;
    const id = node.content_id;
    if (!VIDEO_ID.test(id || '')) return null;
    const rows = (node.metadata?.metadata?.metadata_rows ?? []).map((r) => (r.metadata_parts ?? []).map((p) => text(p.text)).filter(Boolean)).filter((r) => r.length);
    // Bei mehreren Zeilen steht in der ersten der Kanal; auf Kanalseiten fehlt sie
    const channelRow = rows.length > 1 ? rows[0].join(', ') : null;
    const parts = rows.slice(channelRow ? 1 : 0).flat();
    const badges = (node.content_image?.overlays ?? []).flatMap((o) => o.badges ?? []);
    const planned = parts.find((p) => DATE_TIME.test(p));
    const upcoming = Boolean(planned) || parts.some((p) => WAITING_TEXT.test(p)) || badges.some((b) => /^(?:anstehend|demnächst|upcoming)$/i.test(b.text || ''));
    const durationText = badges.map((b) => b.text).find((t) => /^\d+(:\d+)+$/.test(t || ''));
    const live = badges.some((b) => /LIVE/i.test(b.badge_style || '') || /^live$/i.test(b.text || ''));
    return {
      id,
      title: text(node.metadata?.title),
      channelName: channelRow ?? (parts.find((p) => ![VIEWS_TEXT, COUNT_TEXT, WAITING_TEXT, PUBLISHED_TEXT, DATE_TIME].some((r) => r.test(p))) || ''),
      // Kanal steckt im Klick aufs Kanalbild
      channelId: channelIdOf(node.metadata?.image?.renderer_context?.command_context?.on_tap?.payload?.browseId),
      thumbnail: bestThumb(node.content_image?.image ?? node.content_image?.primary_thumbnail?.image, id),
      durationSec: parseDuration(durationText),
      viewsText: upcoming ? '' : countText(parts.find((p) => VIEWS_TEXT.test(p) || COUNT_TEXT.test(p)) || '', live),
      publishedText: parts.find((p) => PUBLISHED_TEXT.test(p)) || '',
      isLive: live,
      isShort: node.content_type === 'SHORT',
      // Rundes Kanalbild neben dem Titel (wie auf youtube.com)
      channelAvatar: node.metadata?.image?.type === 'DecoratedAvatarView' ? bestThumb(node.metadata.image.avatar?.image) : null,
      ...(upcoming && !live ? plannedMeta(plannedTime(planned)) : {}),
    };
  }
  if (node.type === 'ShortsLockupView') {
    const id = node.on_tap_endpoint?.payload?.videoId ?? node.entity_id?.replace(/^shorts-shelf-item-/, '');
    if (!VIDEO_ID.test(id || '')) return null;
    // "9332 Aufrufe" oder (in der Suche) "9332 Aufrufe · vor 5 Std."
    const parts = text(node.overlay_metadata?.secondary_text).split(/\s+[·•]\s+/).filter(Boolean);
    return {
      id,
      title: text(node.overlay_metadata?.primary_text),
      channelName: '',
      channelId: null,
      thumbnail: bestThumb(node.thumbnail, id),
      durationSec: -1,
      viewsText: countText(parts[0] ?? ''),
      publishedText: parts.find((p) => PUBLISHED_TEXT.test(p)) || '',
      isLive: false,
      isShort: true,
    };
  }
  const id = node.video_id ?? node.id;
  if (!VIDEO_ID.test(id || '')) return null;
  if (!['Video', 'CompactVideo', 'GridVideo', 'PlaylistVideo', 'PlaylistPanelVideo', 'ReelItem'].includes(node.type)) return null;
  const durationSec = node.duration?.seconds > 0 ? node.duration.seconds : parseDuration(text(node.duration?.text ?? node.length_text ?? node.duration));
  return {
    id,
    title: text(node.title),
    channelName: node.author?.name && node.author.name !== 'N/A' ? node.author.name : text(node.short_byline_text ?? node.author),
    channelId: channelIdOf(node.author?.id),
    thumbnail: bestThumb(node.thumbnails ?? node.thumbnail, id),
    durationSec,
    viewsText: node.is_upcoming ? '' : countText(text(node.short_view_count ?? node.view_count ?? node.views), node.is_live),
    publishedText: text(node.published),
    isLive: Boolean(node.is_live),
    isShort: node.type === 'ReelItem',
    channelAvatar: bestThumb(node.author?.thumbnails),
    verified: Boolean(node.author?.is_verified || node.author?.is_verified_artist),
    ...(node.is_upcoming ? plannedMeta(node.upcoming) : {}),
  };
}

/** Eine Playlist aus Suchergebnissen (LockupView mit PLAYLIST oder die ältere Playlist-Kachel), auch Mixe. */
export function toPlaylist(node) {
  if (!node) return null;
  if (node.type === 'LockupView') {
    if (node.content_type !== 'PLAYLIST' || !PLAYLIST_ID.test(node.content_id || '')) return null;
    const rows = node.metadata?.metadata?.metadata_rows ?? [];
    const firstRow = (rows[0]?.metadata_parts ?? []).map((p) => text(p.text)).filter(Boolean);
    const image = node.content_image?.primary_thumbnail ?? node.content_image;
    const badges = (image?.overlays ?? []).flatMap((o) => o.badges ?? []).map((b) => text(b.text)).filter(Boolean);
    return {
      kind: 'playlist',
      id: node.content_id,
      title: text(node.metadata?.title),
      channelName: firstRow.find((p) => !/^(playlist|mix|podcast)$/i.test(p)) || '',
      channelId: channelIdOf(node.metadata?.image?.renderer_context?.command_context?.on_tap?.payload?.browseId),
      thumbnail: bestThumb(image?.image),
      countText: badges.find((b) => /\d/.test(b)) || (isMix(node.content_id) ? 'Mix' : ''),
      ...(isMix(node.content_id) ? { mix: true } : {}),
    };
  }
  if (node.type === 'Playlist' || node.type === 'GridPlaylist') {
    if (!PLAYLIST_ID.test(node.id || '')) return null;
    return {
      kind: 'playlist',
      id: node.id,
      title: text(node.title),
      channelName: node.author?.name && node.author.name !== 'N/A' ? node.author.name : '',
      channelId: channelIdOf(node.author?.id),
      thumbnail: bestThumb(Array.isArray(node.thumbnails?.[0]) ? node.thumbnails[0] : node.thumbnails),
      countText: text(node.video_count ?? node.video_count_short),
    };
  }
  return null;
}

function toChannel(node) {
  if (node?.type !== 'Channel') return null;
  return {
    kind: 'channel',
    id: node.id,
    name: node.author?.name ?? '',
    thumbnail: bestThumb(node.author?.thumbnails),
    // Hat der Kanal einen @Namen, steht der bei den Abonnenten und deren Zahl bei den Videos
    subscribersText: [node.subscriber_count, node.video_count].map(text).find((t) => t && !t.startsWith('@')) ?? '',
  };
}

function unique(videos) {
  const seen = new Set();
  return videos.filter((v) => v && !seen.has(v.id) && seen.add(v.id));
}

function flattenResults(nodes) {
  const out = [];
  for (const n of nodes ?? []) {
    if (!n) continue;
    if (n.type === 'Channel') {
      const c = toChannel(n);
      if (c) out.push(c);
      continue;
    }
    const pl = toPlaylist(n);
    if (pl) {
      out.push(pl);
      continue;
    }
    const v = toVideo(n);
    if (v) {
      out.push({ kind: 'video', ...v });
      continue;
    }
    // Regale (z. B. "Shorts", "Ähnliche Suchanfragen") enthalten selbst wieder Videos
    const inner = n.contents ?? n.items ?? n.content?.items;
    if (Array.isArray(inner) || inner?.length) out.push(...flattenResults([...inner]));
  }
  return out;
}

/** Verständliche Fehlermeldung statt "Request to … failed with status code 403". */
export function friendlyError(err) {
  const msg = String(err?.message ?? err ?? '');
  const info = String(err?.info ?? '');
  if (/status code (403|429)/.test(msg) || /automated queries|unusual traffic/i.test(info)) {
    return new Error('YouTube blockiert gerade Anfragen aus deinem Netz (zu viele Anfragen). Bitte etwas später erneut versuchen.');
  }
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED/i.test(msg)) {
    return new Error('Keine Verbindung zu YouTube. Ist der PC mit dem Internet verbunden?');
  }
  return err instanceof Error ? err : new Error(msg);
}

async function guarded(fn) {
  try {
    return await fn();
  } catch (err) {
    throw friendlyError(err);
  }
}

// ------------------------------------------------------------------ Suche

// Erlaubte Suchfilter (der erste Wert ist jeweils "egal")
const SEARCH_FILTERS = {
  type: ['all', 'video', 'shorts', 'channel', 'playlist'],
  upload_date: ['all', 'today', 'week', 'month', 'year'],
  duration: ['all', 'under_three_mins', 'three_to_twenty_mins', 'over_twenty_mins'],
  prioritize: ['relevance', 'popularity'],
};
// Merkmale (mehrere gleichzeitig): Live, 4K, HD, HDR, Untertitel, Creative Commons, 360°
const SEARCH_FEATURES = ['live', '4k', 'hd', 'hdr', 'subtitles', 'creative_commons', '360'];

/** Suchfilter prüfen: Unbekanntes wird zu "egal", Merkmale ohne Doppelte in fester Reihenfolge. */
export function searchFilters(raw = {}) {
  const out = {};
  for (const [key, allowed] of Object.entries(SEARCH_FILTERS)) out[key] = allowed.includes(raw?.[key]) ? raw[key] : allowed[0];
  const wanted = Array.isArray(raw?.features) ? raw.features : [];
  out.features = SEARCH_FEATURES.filter((f) => wanted.includes(f));
  return out;
}

/** Optionen für youtubei.js: nur gesetzte Filter; Merkmale gelten (wie auf youtube.com) nicht für Kanäle und Playlists. */
export function searchOptions(filters) {
  const f = searchFilters(filters);
  const opts = { type: f.type };
  for (const key of ['upload_date', 'duration', 'prioritize']) if (f[key] !== SEARCH_FILTERS[key][0]) opts[key] = f[key];
  if (f.features.length && (f.type === 'all' || f.type === 'video')) opts.features = f.features;
  return opts;
}

export async function search(query, filters = {}) {
  return guarded(async () => {
    const yt = await client();
    const res = await yt.search(query, searchOptions(filters));
    return storeSearch(res);
  });
}

export async function searchMore(token) {
  const prev = searches.get(token);
  if (!prev) return { items: [], next: null };
  // Erst nach dem Laden vergessen – nach einem Netzfehler klappt es dann beim nächsten Versuch
  return guarded(async () => {
    const page = storeSearch(await prev.getContinuation());
    searches.delete(token);
    return page;
  });
}

function storeSearch(res) {
  let next = null;
  if (res.has_continuation) {
    next = String(++searchCounter);
    searches.set(next, res);
    // Nur die letzten Suchen merken
    for (const key of searches.keys()) if (searches.size > 20) searches.delete(key);
  }
  const items = flattenResults(res.results);
  const seen = new Set();
  return {
    items: items.filter((i) => {
      const key = i.kind + ':' + i.id;
      return !seen.has(key) && seen.add(key);
    }),
    next,
  };
}

export async function suggestions(query) {
  if (!query?.trim()) return [];
  const yt = await client();
  return (await yt.getSearchSuggestions(query)).slice(0, 10);
}

// ------------------------------------------------------------------ Video

/**
 * Nur die Seite "Als Nächstes" (/next): Titel, Kanal, Beschreibung, Kapitel, ähnliche Videos.
 * getInfo() schickte zusätzlich eine Player-Anfrage mit dem Web-Client ohne PO-Token – eine
 * Anfrage mehr pro Video, und genau die Sorte, die YouTube für Bot-Sperren zählt.
 */
async function watchNext(yt, id) {
  const endpoint = new YTNodes.NavigationEndpoint({ watchNextEndpoint: { videoId: id, racyCheckOk: true, contentCheckOk: true } });
  const next = await endpoint.call(yt.actions);
  return new YT.VideoInfo([{ data: {} }, next], yt.actions, '');
}

// Kapitel: vom Kanal in der Beschreibung gesetzt, sonst die automatisch erzeugten
const CHAPTER_KEYS = ['DESCRIPTION_CHAPTERS', 'AUTO_CHAPTERS'];

/** Kapitel aus der Zeitleiste der /next-Antwort. */
export function chaptersOf(info) {
  const markers = info?.player_overlays?.decorated_player_bar?.player_bar?.markers_map ?? [];
  for (const key of CHAPTER_KEYS) {
    const chapters = markers.find((m) => m.marker_key === key)?.value?.chapters ?? [];
    const list = chapters
      .map((c) => ({ title: text(c.title).trim(), startMs: Math.max(0, Number(c.time_range_start_millis) || 0), thumbnail: bestThumb(c.thumbnail) }))
      .filter((c) => c.title)
      .sort((a, b) => a.startMs - b.startMs);
    if (list.length >= 2) return list;
  }
  return [];
}

const STAMP = '\\(?((?:\\d{1,2}:)?\\d{1,2}:\\d{2})\\)?';
const STAMP_FIRST = new RegExp(`^\\s*(?:[-–•▶►·*]\\s*)?${STAMP}\\s*(?:[-–—:|·]\\s*)?(.+?)\\s*$`);
const STAMP_LAST = new RegExp(`^\\s*(?:[-–•▶►·*]\\s*)?(.+?)\\s*(?:[-–—:|·]\\s*)?${STAMP}\\s*$`);

/** Kapitel aus Zeitstempeln in der Beschreibung – nach YouTubes Regeln: ab 0:00, mindestens drei, je 10 s Abstand. */
export function chaptersFromDescription(description) {
  const list = [];
  for (const line of String(description ?? '').split('\n')) {
    let m = line.match(STAMP_FIRST);
    let time = m?.[1];
    let title = m?.[2];
    if (!m) {
      m = line.match(STAMP_LAST);
      time = m?.[2];
      title = m?.[1];
    }
    if (!m) continue;
    const secs = parseDuration(time);
    title = String(title ?? '').trim();
    if (secs < 0 || !title || /^https?:\/\//i.test(title)) continue;
    list.push({ title, startMs: secs * 1000, thumbnail: null });
  }
  if (list.length < 3 || list[0].startMs !== 0) return [];
  for (let i = 1; i < list.length; i++) if (list[i].startMs - list[i - 1].startMs < 10_000) return [];
  return list;
}

/** Details aus der /next-Antwort zusammenstellen. */
export function detailsFrom(id, info) {
  const p = info?.primary_info;
  const s = info?.secondary_info;
  const owner = s?.owner?.author;
  const description = text(s?.description);
  const viewsText = text(p?.view_count?.view_count) || text(p?.view_count?.short_view_count);
  const chapters = chaptersOf(info);
  return {
    id,
    title: text(p?.title),
    channelName: owner?.name && owner.name !== 'N/A' ? owner.name : '',
    channelId: channelIdOf(owner?.id),
    channelAvatar: bestThumb(owner?.thumbnails),
    subscribersText: text(s?.owner?.subscriber_count),
    channelVerified: Boolean(owner?.is_verified || owner?.is_verified_artist),
    thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    durationSec: -1,
    viewsText,
    dateText: text(p?.published),
    relativeDate: text(p?.relative_date).replace(/^N\/A$/, ''),
    likeCount: Number.isFinite(info?.basic_info?.like_count) ? info.basic_info.like_count : null,
    description,
    chapters: chapters.length ? chapters : chaptersFromDescription(description),
    // Geplante Streams meldet YouTube hier auch als live ("7 warten")
    isLive: Boolean(p?.view_count?.is_live) && !WAITING_TEXT.test(viewsText),
    // Regale (z. B. Shorts) aufklappen: Autoplay und die Seitenleiste lassen Shorts aus, die Startseite zeigt sie
    related: unique((info?.watch_next_feed ?? []).flatMap((n) => (/Shelf/.test(n?.type ?? '') ? [...(n.items ?? n.contents ?? [])] : [n])).map(toVideo)),
  };
}

/** Titel, Kanal, Beschreibung, Kapitel und ähnliche Videos (für die Info-Leiste, Autoplay und die Seitenleiste). */
export async function details(id) {
  if (!VIDEO_ID.test(id)) throw new Error('Ungültige Video-ID');
  // Während anonym gesperrt ist, auch die Details mit Konto holen
  const viaAccount = options.account?.loggedIn() && Date.now() < accountFirstUntil ? await accountClient().then((a) => a.yt, () => null) : null;
  let info = viaAccount ? await watchNext(viaAccount, id).catch(() => null) : null;
  if (!info?.primary_info) {
    const yt = await client().catch((e) => Promise.reject(friendlyError(e)));
    info = await guarded(() => watchNext(yt, id));
  }
  return detailsFrom(id, info);
}

// ------------------------------------------------------------------ Kommentare

const commentPages = new Map(); // Token → Comments (für "Mehr laden")
const replyThreads = new Map(); // Token → CommentThread (für die Antworten)
let commentCounter = 0;

function remember(map, value, prefix) {
  const key = prefix + ++commentCounter;
  map.set(key, value);
  for (const k of map.keys()) if (map.size > 200) map.delete(k);
  return key;
}

function toComment(view, thread = null) {
  if (!view) return null;
  const author = view.author;
  return {
    id: view.comment_id ?? '',
    author: author?.name ?? '',
    authorId: channelIdOf(author?.id),
    avatar: bestThumb(author?.thumbnails),
    text: text(view.content),
    published: view.published_time ?? '',
    likes: view.like_count ?? '',
    replyCount: view.reply_count ?? '',
    pinned: Boolean(view.is_pinned),
    hearted: Boolean(view.is_hearted),
    byOwner: Boolean(view.author_is_channel_owner),
    replies: thread?.has_replies && thread.comment_replies_data ? remember(replyThreads, thread, 'r') : null,
  };
}

function commentPage(c) {
  return {
    count: text(c.header?.comments_count),
    items: (c.contents ?? []).map((t) => toComment(t.comment, t)).filter(Boolean),
    next: c.has_continuation ? remember(commentPages, c, 'c') : null,
  };
}

/** Kommentare eines Videos (beste oder neueste zuerst). */
export async function comments(id, sort = 'TOP_COMMENTS') {
  if (!VIDEO_ID.test(id)) throw new Error('Ungültige Video-ID');
  return guarded(async () => {
    const yt = await client();
    const c = await yt.getComments(id, sort === 'NEWEST_FIRST' ? 'NEWEST_FIRST' : 'TOP_COMMENTS');
    return commentPage(c);
  });
}

export async function commentsMore(token) {
  const prev = commentPages.get(token);
  if (!prev) return { count: '', items: [], next: null };
  return guarded(async () => {
    const page = commentPage(await prev.getContinuation());
    commentPages.delete(token);
    return page;
  });
}

/** Antworten auf einen Kommentar (erste Seite bzw. weitere über [token] aus der letzten Antwort). */
export async function commentReplies(token) {
  const entry = replyThreads.get(token);
  if (!entry) return { items: [], next: null };
  return guarded(async () => {
    if (entry.more) {
      const cont = await entry.thread.getContinuation();
      replyThreads.delete(token);
      const list = cont?.contents ?? cont?.replies ?? [];
      return { items: list.map((t) => toComment(t.comment ?? t)).filter(Boolean), next: null };
    }
    const thread = await entry.getReplies();
    replyThreads.delete(token);
    const items = (thread.replies ?? []).map((t) => toComment(t.comment ?? t)).filter(Boolean);
    return { items, next: thread.has_continuation ? remember(replyThreads, { more: true, thread }, 'r') : null };
  });
}

// ------------------------------------------------------------------ Playlists

const playlistPages = new Map();
let playlistCounter = 0;

function storePlaylistVideos(pl, info) {
  let next = null;
  if (pl.has_continuation) {
    next = 'p' + ++playlistCounter;
    playlistPages.set(next, { pl, info });
    for (const key of playlistPages.keys()) if (playlistPages.size > 20) playlistPages.delete(key);
  }
  const items = unique((pl.items ?? pl.videos ?? []).map(toVideo)).map((v) => ({ ...v, kind: 'video' }));
  return { items, next };
}

/**
 * Ein Mix (RD…) ist keine gespeicherte Playlist: YouTube stellt ihn beim Abspielen zusammen. Seine Videos stehen in der
 * „Als Nächstes“-Antwort (mit dem Start-Video, wenn die ID eins enthält: RD + Video-ID).
 */
export function mixFromNext(id, res) {
  const memo = res?.contents_memo;
  const panel = memo?.get('PlaylistPanel')?.[0];
  const items = unique((memo?.get('PlaylistPanelVideo') ?? []).map(toVideo)).map((v) => ({ ...v, kind: 'video' }));
  return {
    id,
    mix: true,
    title: text(panel?.title) || 'Mix',
    channelName: text(panel?.owner_name) || 'YouTube',
    channelId: null,
    countText: items.length ? `${items.length} Videos` : 'Mix',
    viewsText: '',
    updatedText: '',
    description: 'Mix – von YouTube passend zusammengestellt, wird beim Abspielen fortgesetzt.',
    thumbnail: items[0]?.thumbnail ?? null,
    items,
    next: null,
  };
}

async function mix(id) {
  const seed = /^RD([A-Za-z0-9_-]{11})$/.exec(id)?.[1];
  return guarded(async () => {
    const yt = await client();
    const res = await yt.actions.execute('/next', { playlistId: id, ...(seed ? { videoId: seed } : {}), parse: true });
    const out = mixFromNext(id, res);
    if (!out.items.length) throw new Error('Mix nicht gefunden');
    return out;
  });
}

/** Kopf und Videos einer Playlist (Mixe siehe [mix]). */
export async function playlist(id) {
  if (!PLAYLIST_ID.test(id)) throw new Error('Ungültige Playlist');
  if (isMix(id)) return mix(id);
  return guarded(async () => {
    const yt = await client();
    const pl = await yt.getPlaylist(id);
    const i = pl.info ?? {};
    const info = {
      id,
      title: text(i.title) || 'Playlist',
      channelName: i.author?.name && i.author.name !== 'N/A' ? i.author.name : '',
      channelId: channelIdOf(i.author?.id),
      countText: text(i.total_items),
      viewsText: text(i.views),
      updatedText: text(i.last_updated),
      description: text(i.description).slice(0, 600),
      thumbnail: bestThumb(i.thumbnails),
    };
    return { ...info, ...storePlaylistVideos(pl, info) };
  });
}

export async function playlistMore(token) {
  const prev = playlistPages.get(token);
  if (!prev) return { items: [], next: null };
  return guarded(async () => {
    const page = storePlaylistVideos(await prev.pl.getContinuation(), prev.info);
    playlistPages.delete(token);
    return page;
  });
}

// ------------------------------------------------------------------ Entdecken (Startseite)

// Wie die "Trends" der Android-App (NewPipe): Gaming-Trends und Live-Streams über die YouTube-Themenkanäle
const EXPLORE = {
  gaming: { browseId: 'UCOpNcN46UbXVtpKMrmU4Abg', params: 'Egh0cmVuZGluZw==' },
  live: { browseId: 'UC4R8DWoMoI7CAwX8_LjQHig', params: 'EgdsaXZldGFikgEDCKEK' },
};
const exploreCache = new Map(); // Art → { at, videos }
const EXPLORE_TTL_MS = 30 * 60 * 1000;

export async function explore(kind) {
  const target = EXPLORE[kind];
  if (!target) throw new Error('Unbekannte Rubrik');
  const cached = exploreCache.get(kind);
  if (cached && Date.now() - cached.at < EXPLORE_TTL_MS) return cached.videos;
  return guarded(async () => {
    const yt = await client();
    const res = await yt.actions.execute('/browse', { ...target, parse: true });
    const memo = res.contents_memo;
    const nodes = memo ? ['LockupView', 'Video', 'GridVideo', 'CompactVideo'].flatMap((t) => memo.get(t) ?? []) : [];
    const videos = unique(nodes.map(toVideo)).filter((v) => !v.isShort).slice(0, 40);
    // Leer (YouTube hat mal nichts geschickt) nicht eine halbe Stunde lang merken
    if (videos.length) exploreCache.set(kind, { at: Date.now(), videos });
    return videos;
  });
}

class StreamError extends Error {
  constructor(message, reasons, { signIn = false, signInWindow = false, unavailable = false } = {}) {
    super(message);
    this.reasons = reasons;
    // Liegt es am Video (gelöscht, privat, noch nicht gestartet)? Dann hilft kein neuer Versuch
    this.unavailable = unavailable;
    // Würde eine Anmeldung mit Google helfen? (signInWindow: die im Fenster statt per Code)
    this.signIn = signIn;
    this.signInWindow = signInWindow;
  }
}

// Eine Prüfanfrage (1 KB der Datei) darf nicht ewig hängen: Ohne Antwort in dieser Zeit gilt die Adresse als gesperrt
const PROBE_TIMEOUT_MS = 4000;

/**
 * Prüft ein kleines Stück der Datei ab [offset] – YouTube sperrt manchmal erst weiter hinten oder höhere Qualitäten.
 * [signal]: bricht ab (Videowechsel).
 */
async function urlWorks(url, fetchImpl, offset = 0, signal = null) {
  try {
    const start = Math.max(0, Math.floor(offset));
    const ua = streamUserAgent(url);
    const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);
    const r = await fetchImpl(url + (url.includes('?') ? '&' : '?') + `range=${start}-${start + 1023}`, {
      method: 'GET',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      ...(ua ? { headers: { 'User-Agent': ua } } : {}),
    });
    await r.arrayBuffer().catch(() => {});
    return r.ok;
  } catch {
    return false;
  }
}

/**
 * PO-Tokens für Web-Clients: [session] gebunden an die Visitor-ID (mit Konto: DataSync-ID),
 * [content] an die Video-ID.
 */
async function poTokensFor(yt, clientName, id, binding) {
  const provider = options.poTokens;
  if (!PO_CLIENTS.has(clientName) || !binding || !provider?.available()) return null;
  try {
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('PO-Token dauert zu lange')), 8000));
    const [session, content] = await Promise.race([Promise.all([provider.mint(binding), provider.mint(id)]), timeout]);
    return { session, content };
  } catch (e) {
    console.warn('[potoken]', e?.message ?? e);
    return null;
  }
}

// Clients, deren Streams kürzlich mitten im Video abgelehnt wurden, kommen eine Weile ans Ende.
const clientFailures = new Map(); // Client → Zeitpunkt
const FAILURE_PENALTY_MS = 60 * 60 * 1000;
// Nach einer Bot-Sperre eine Weile gleich mit Konto laden, statt erst wieder anonym zu fragen
const ACCOUNT_FIRST_MS = 30 * 60 * 1000;
let accountFirstUntil = 0;
const AGE_REASON = /\bage\b|\balter\b|altersbeschr|inappropriate|ungeeignet/i;
// Client, der zuletzt volle Qualität geliefert hat: kommt eine Weile zuerst dran (spart Anfragen)
const lastGood = new Map(); // Gruppe ('' oder 'Konto ') → { client, at }
const LAST_GOOD_MS = 60 * 60 * 1000;

/** [names] mit dem zuletzt erfolgreichen Client vorne. */
export function withLastGoodFirst(names, prefix = '') {
  const good = lastGood.get(prefix);
  if (!good || Date.now() - good.at > LAST_GOOD_MS || !names.includes(good.client)) return names;
  return [good.client, ...names.filter((c) => c !== good.client)];
}

function rememberGood(prefix, client) {
  lastGood.set(prefix, { client, at: Date.now() });
}

/**
 * Original-Tonspur eines Videos mit mehreren Tonspuren (Synchronfassungen, KI-Übersetzungen).
 * Gibt die Spur-ID zurück, oder null, wenn es nur eine gibt.
 * YouTube markiert die Spuren (acont=original/dubbed/dubbed-auto); fehlt die Markierung, hilft
 * der Name ("… original") und zuletzt die Standard-Spur.
 */
export function originalAudioTrack(formats) {
  const audios = (formats ?? []).filter((f) => f.has_audio && !f.has_video && f.audio_track?.id);
  const ids = new Set(audios.map((f) => f.audio_track.id));
  if (ids.size <= 1) return null;
  const marked = new Set(audios.filter((f) => f.is_original && !f.is_drc).map((f) => f.audio_track.id));
  const dubsMarked = audios.some((f) => f.is_dubbed || f.is_auto_dubbed || f.is_secondary || f.is_descriptive);
  if (dubsMarked && marked.size === 1) return [...marked][0];
  const named = audios.find((f) => /original/i.test(f.audio_track.display_name ?? ''));
  if (named) return named.audio_track.id;
  if (marked.size === 1) return [...marked][0];
  return audios.find((f) => f.audio_track.audio_is_default)?.audio_track.id ?? null;
}

/**
 * Tonspuren fürs Menü (Original zuerst, dann die Synchronfassungen): { id, label, lang, original }.
 * Leer, wenn es nur eine gibt. Spuren mit „stabiler Lautstärke“ (DRC) zählen nicht extra.
 */
export function audioTracksOf(formats) {
  const original = originalAudioTrack(formats);
  if (!original) return [];
  const seen = new Map();
  for (const f of formats ?? []) {
    if (!f.has_audio || f.has_video || !f.audio_track?.id || f.is_drc || seen.has(f.audio_track.id)) continue;
    const id = f.audio_track.id;
    seen.set(id, { id, label: f.audio_track.display_name || f.language || id, lang: f.language ?? null, original: id === original });
  }
  return [...seen.values()].sort((a, b) => Number(b.original) - Number(a.original));
}

/** true für Tonspuren, die nicht das Original sind (die Prüfung beim Laden nimmt das Original). */
function notOriginalAudio(formats) {
  const original = originalAudioTrack(formats);
  if (!original) return () => false;
  return (f) => f.has_audio && !f.has_video && Boolean(f.audio_track?.id) && f.audio_track.id !== original;
}

/** Fehlertext kurz und verständlich (YouTube.js schreibt "Request to … failed with status code 400"). */
function shortError(e) {
  const msg = String(e?.message ?? e).split('\n')[0];
  const http = msg.match(/^Request to .*failed with status code (\d+)/);
  if (http) return `YouTube lehnt die Anfrage ab (HTTP ${http[1]})`;
  if (/No valid URL to decipher/i.test(msg)) return 'nur über SABR';
  return msg;
}

/** Ein Client hat nichts Brauchbares geliefert: Grund merken (auch für die Details). */
function failed(ctx, reason) {
  ctx.reasons.push(reason);
  ctx.trail.push(reason);
}

/** YouTube gibt das Video nicht her (anders als bei einer Bot-Sperre oder ohne Netz). */
function refused(ctx, label, status) {
  const reason = status?.reason || status?.status || 'nicht abspielbar';
  failed(ctx, `${label}: ${reason}`);
  if (!isBotReason(reason)) ctx.verdict.refused++;
  return reason;
}

/** Geplanter Livestream oder Premiere, noch nicht gestartet: Grund samt Startzeit, damit niemand weitersucht. */
function notStarted(ctx, info) {
  const status = info.playability_status;
  if (status?.status !== 'LIVE_STREAM_OFFLINE') return false;
  const at = info.basic_info?.start_timestamp;
  ctx.verdict.notStarted = [status.reason || 'Der Livestream hat noch nicht begonnen.', at instanceof Date && at > new Date() ? `${plannedMeta(at).publishedText} Uhr` : ''].filter(Boolean).join('\n');
  return true;
}

/** Die Suche nach einem Stream wurde abgebrochen (inzwischen läuft ein anderes Video). */
export class StreamAborted extends Error {
  constructor() {
    super('abgebrochen');
    this.name = 'AbortError';
  }
}

function checkAborted(ctx) {
  if (ctx.signal?.aborted) throw new StreamAborted();
}

// Das PO-Token für die Video-Server hängt am gemeinsamen Player-Objekt von YouTube.js (player.po_token).
// Zwei Suchen gleichzeitig (schnell weitergeklickt) würden es sich gegenseitig überschreiben – dann hätten
// Adressen das Token des falschen Videos oder gar keins (später HTTP 403). Deshalb nacheinander.
// Hing früher eine Anfrage unter der Sperre (Server antwortet nicht), warteten alle weiteren Videos ewig.
// Jetzt: Wer wartet, hört beim Videowechsel auf ([ctx.signal]), und wer die Sperre hat, gibt sie spätestens
// nach LOCK_MAX_MS frei – sein Versuch wird dann abgebrochen (eigenes signal in seinem ctx).
const LOCK_MAX_MS = 30_000;
let playerLock = Promise.resolve();

/** [promise], aber abgebrochen, sobald [signal] abbricht: StreamAborted beim Videowechsel, sonst Zeitlimit. */
function untilAborted(promise, signal, ctx) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(ctx?.signal?.aborted ? new StreamAborted() : new Error('keine Antwort (Zeitlimit)'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(ctx?.signal?.aborted ? new StreamAborted() : new Error('keine Antwort (Zeitlimit)'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => (signal.removeEventListener('abort', onAbort), resolve(v)),
      (e) => (signal.removeEventListener('abort', onAbort), reject(e)),
    );
  });
}

/**
 * [fn] unter der Sperre, nacheinander. [fn] bekommt ein ctx, dessen signal auch beim Zeitlimit abbricht
 * (alles andere liest es aus [ctx]). [maxMs]: nur für Tests.
 */
export function withPlayerLock(fn, ctx = null, maxMs = LOCK_MAX_MS) {
  const prev = playerLock;
  let release;
  const mine = new Promise((r) => (release = r));
  // der Nächste wartet auf den Vorgänger und auf diesen hier – auch wenn dieser aufhört zu warten
  playerLock = prev.then(() => mine);
  return (async () => {
    // Eigener Zeitgeber statt AbortSignal.timeout(): dessen Timer hält Node nicht am Laufen (unref) –
    // ohne andere Arbeit endet der Prozess, bevor das Zeitlimit greift (so scheiterte der Test in der CI).
    const timeout = new AbortController();
    let timer = null;
    try {
      await untilAborted(prev, ctx?.signal, ctx);
      timer = setTimeout(() => timeout.abort(), maxMs);
      const signal = ctx?.signal ? AbortSignal.any([ctx.signal, timeout.signal]) : timeout.signal;
      const inner = ctx ? Object.create(ctx, { signal: { value: signal } }) : { signal };
      return await untilAborted(Promise.resolve().then(() => fn(inner)), signal, ctx);
    } finally {
      clearTimeout(timer);
      release();
    }
  })();
}

/** Untertitel eines Videos: Sprache, Name, automatisch erzeugt?, Adresse (immer absolut). */
export function captionTracks(info) {
  return (info?.captions?.caption_tracks ?? [])
    .filter((t) => t?.base_url && t.language_code)
    .map((t) => ({
      lang: t.language_code,
      label: text(t.name) || t.language_code,
      auto: t.kind === 'asr',
      translatable: Boolean(t.is_translatable),
      url: t.base_url.startsWith('/') ? 'https://www.youtube.com' + t.base_url : t.base_url,
    }))
    .slice(0, 60);
}

/** Vorschaubilder für die Zeitleiste: das größte Raster bis 320 px Breite. */
export function storyboardOf(info) {
  const sb = info?.storyboards;
  const boards = (sb?.boards ?? []).filter((b) => b?.template_url && b.thumbnail_width > 0 && b.columns > 0 && b.rows > 0 && b.thumbnail_count > 0);
  if (!boards.length) return null;
  const best = boards.filter((b) => b.thumbnail_width <= 320).sort((a, b) => b.thumbnail_width - a.thumbnail_width)[0] ?? boards[0];
  return {
    template: best.template_url,
    width: best.thumbnail_width,
    height: best.thumbnail_height,
    count: best.thumbnail_count,
    intervalMs: Number(best.interval) || 0,
    columns: best.columns,
    rows: best.rows,
  };
}

/** Bestes Ergebnis unter den Notlösungen: höchste Auflösung, bei Gleichstand DASH vor der Datei mit Ton. */
export function bestCandidate(candidates) {
  return [...candidates].sort((a, b) => (b.maxHeight || 0) - (a.maxHeight || 0) || (a.kind === 'dash' ? -1 : 0) - (b.kind === 'dash' ? -1 : 0))[0] ?? null;
}

export function reportClientFailure(clientName) {
  if (clientName) clientFailures.set(clientName, Date.now());
  if (String(clientName).startsWith(SABR_PREFIX)) sabrFirstUntil = 0;
}

export function preferredClients(exclude = []) {
  const now = Date.now();
  const recentlyFailed = (c) => now - (clientFailures.get(c) ?? 0) < FAILURE_PENALTY_MS;
  const usable = STREAM_CLIENTS.filter((c) => !exclude.includes(c));
  return [...usable.filter((c) => !recentlyFailed(c)), ...usable.filter(recentlyFailed)];
}

/** Wie viele Clients bleiben für dieses Video noch übrig (angemeldet auch die mit Konto)? */
export function clientsLeft(exclude = []) {
  const anonymous = STREAM_CLIENTS.filter((c) => !exclude.includes(c)).length + sabrNames(exclude).length;
  const method = accountMethod();
  const names = method === 'device' ? DEVICE_CLIENTS : method ? ACCOUNT_CLIENTS : [];
  const account = method ? names.filter((c) => !exclude.includes(ACCOUNT_PREFIX + c)).length + sabrNames(exclude, ACCOUNT_PREFIX).length : 0;
  return anonymous + account;
}

/**
 * Probiert die Clients einer Gruppe (anonym oder mit Konto) der Reihe nach.
 * Gibt den ersten Stream in voller Qualität zurück, sonst null. Gründe landen in [ctx.reasons],
 * Streams in niedrigerer Qualität (YouTube sperrt die höheren) in [ctx.candidates].
 */
async function tryClients(id, group, ctx) {
  let botBlocks = 0;
  let gone = 0;
  ctx.verdict.gone = false;
  for (const clientName of withLastGoodFirst(group.clients, group.prefix)) {
    checkAborted(ctx);
    const label = group.prefix + clientName;
    let outcome;
    try {
      outcome = await withPlayerLock((inner) => attemptClient(id, group, inner, clientName, label), ctx);
    } catch (e) {
      if (e instanceof StreamAborted) throw e;
      // Token in Google widerrufen: nicht weiter mit Konto probieren, Anmeldung als abgelaufen zeigen
      if (group.account && REFRESH_REJECTED.test(String(e?.message))) {
        options.account?.onExpired?.();
        accountPromise = null;
        ctx.accountExpired = true;
        failed(ctx, `Konto: ${EXPIRED_MESSAGE}`);
        return null;
      }
      // Gelöscht: YouTube.js wirft das als Fehler (Text auf Englisch, der von YouTube steht dabei). Sagen das zwei
      // Clients, ändern die anderen daran nichts
      if (e?.info?.status === 'ERROR') {
        refused(ctx, label, e.info);
        if (++gone < 2) continue;
        ctx.verdict.gone = true;
        return null;
      }
      failed(ctx, `${label}: ${shortError(e)}`);
      continue;
    }
    if (outcome.result) return outcome.result;
    if (outcome.stop) return null;
    // Bot-Sperre gilt fürs ganze Netz – nicht alle Clients durchprobieren (das macht es nur schlimmer)
    if (outcome.bot && ++botBlocks >= 2) {
      ctx.botStop = true;
      return null;
    }
  }
  return null;
}

/**
 * Ein Client: Player-Antwort holen und prüfen, ob die Adressen wirklich laufen.
 * Ergebnis: { result } (volle Qualität), { stop }, { bot } oder {} (weiter mit dem nächsten Client).
 */
async function attemptClient(id, group, ctx, clientName, label) {
  const { yt } = group;
  checkAborted(ctx);
  let mine;
  try {
    const po = await poTokensFor(yt, clientName, id, group.binding);
    checkAborted(ctx);
    // Token für die Video-Server: hängt der Player an jede Stream-Adresse an (&pot=)
    mine = po?.session;
    yt.session.player.po_token = mine;
    const info = await yt.getBasicInfo(id, { client: clientName, po_token: po?.content });
    checkAborted(ctx);
    const status = info.playability_status;
    if (status?.status !== 'OK') {
      const reason = refused(ctx, label, status);
      if (notStarted(ctx, info)) return { stop: true };
      return { bot: isBotReason(reason) };
    }
    const sd = info.streaming_data;
    const b = info.basic_info;
    const meta = {
      id,
      title: b.title ?? '',
      channelName: b.author ?? '',
      channelId: channelIdOf(b.channel_id),
      thumbnail: bestThumb(b.thumbnail, id),
      durationSec: b.duration ?? -1,
      isLive: Boolean(b.is_live),
      client: label,
      account: Boolean(group.account),
      captions: captionTracks(info),
      storyboard: b.is_live ? null : storyboardOf(info),
    };
    if (b.is_live || b.is_post_live_dvr) {
      if (sd?.hls_manifest_url) return { result: { ...meta, kind: 'hls', url: sd.hls_manifest_url } };
      failed(ctx, `${label}: kein Live-Stream`);
      return {};
    }
    const formats = sd?.adaptive_formats ?? [];
    const videos = formats.filter((f) => f.has_video && !f.has_audio);
    // Geprüft wird der Originalton; die Synchronfassungen bleiben im Manifest (Tonspur-Menü), Original ist Standard
    const dubbed = notOriginalAudio(formats);
    const audio = formats.filter((f) => f.has_audio && !f.has_video && !dubbed(f)).sort((a, c) => (c.bitrate || 0) - (a.bitrate || 0))[0];
    // Video mit Ton in einer Datei (meist 360p) – liefert YouTube fast immer
    const muxed = (sd?.formats ?? []).filter((f) => f.has_video && f.has_audio).sort((a, c) => (c.height || 0) - (a.height || 0))[0];
    const middle = (f) => (Number(f.content_length) || 0) * 0.5;
    const works = async (f) => !ctx.check || urlWorks(await f.decipher(yt.session.player), ctx.fetchImpl, middle(f), ctx.signal);
    const bestAt = (h) => videos.filter((f) => f.height === h).sort((a, c) => (c.bitrate || 0) - (a.bitrate || 0))[0];

    // Beste Auflösung bis maxHeight, die YouTube wirklich ausliefert – manche Clients sperren
    // höhere Qualitäten (ohne passendes Token), niedrigere gehen dann meist noch.
    const heights = [...new Set(videos.map((f) => f.height || 0))].filter((h) => h > 0 && h <= ctx.maxHeight).sort((a, c) => c - a);
    if (!heights.length && videos.length) heights.push(Math.min(...videos.map((f) => f.height || 0)));
    // Ton und beste Videospur gleichzeitig prüfen (spart eine Wartezeit vor dem Start)
    const [audioOk, firstOk] = await Promise.all([audio ? works(audio) : false, heights.length ? works(bestAt(heights[0])) : false]);
    checkAborted(ctx);
    const tried = [];
    let video = null;
    if (audioOk && heights.length) {
      tried.push(`${heights[0]}p`);
      if (firstOk) video = bestAt(heights[0]);
      else {
        for (const h of heights.slice(1, 5)) {
          const candidate = bestAt(h);
          tried.push(`${h}p`);
          if (await works(candidate)) {
            video = candidate;
            break;
          }
          checkAborted(ctx);
        }
      }
    }
    if (video) {
      const cap = video.height;
      const manifest = await info.toDash({
        // Nur Videospuren bis zur geprüften Auflösung – darüber sperrt YouTube
        format_filter: (f) => f.has_video && (f.height || 0) > cap,
      });
      const result = { ...meta, kind: 'dash', manifest, audioTracks: audioTracksOf(formats), maxHeight: cap, poToken: Boolean(po), degraded: tried.length > 1, note: tried.length > 1 ? `höhere Qualität gesperrt (${tried.slice(0, -1).join(', ')})` : null };
      ctx.trail.push(`${label}: ${cap}p${result.degraded ? ` (${tried.slice(0, -1).join(', ')} gesperrt)` : ''}`);
      if (!result.degraded) {
        rememberGood(group.prefix, clientName);
        return { result };
      }
      // Nur niedrigere Qualität: merken und die anderen Clients fragen
      ctx.candidates.push(result);
      return {};
    }
    if (muxed && (await works(muxed))) {
      const result = { ...meta, kind: 'progressive', url: await muxed.decipher(yt.session.player), maxHeight: muxed.height, poToken: Boolean(po), degraded: (muxed.height || 0) < (heights[0] ?? 0), note: 'nur Datei mit Ton (niedrige Qualität)' };
      ctx.trail.push(`${label}: nur ${muxed.height}p-Datei (${!audioOk ? 'Ton' : 'Video'} gesperrt)`);
      if (!result.degraded) return { result };
      ctx.candidates.push(result);
      return {};
    }
    const what = !audio ? 'keine Tonspur' : !audioOk ? 'Ton' : `Video ${tried.join(', ') || 'keine Spur'}`;
    failed(ctx, `${label}: Stream gesperrt (${what}${muxed ? ', auch die 360p-Datei' : ''})`);
    return {};
  } finally {
    // Nach einem Zeitlimit hat schon der Nächste die Sperre: dessen Token nicht wegnehmen
    if (yt.session.player.po_token === mine) yt.session.player.po_token = undefined;
  }
}

// ------------------------------------------------------------------ SABR

// SABR: So lädt der YouTube-Webplayer – der Player fragt Stück für Stück per POST (siehe renderer/sabr.js).
// Bei den Web-Clients liefert YouTube darüber auch dann HD, wenn es direkte Adressen nur noch für 360p gibt.
export const SABR_CLIENTS = process.env.GXTUBE_SABR_CLIENTS ? process.env.GXTUBE_SABR_CLIENTS.split(',') : ['WEB', 'MWEB'];
// Mit Konto (falls der Fernseher-Client keine direkten Adressen bekommt):
// Angemeldet im Fenster (Cookies): WEB wie YouTube im Browser.
// Angemeldet per Code: nur die Fernseher-Clients – WEB lehnt das Fernseher-Token ab (HTTP 400).
export const ACCOUNT_SABR_CLIENTS = ['WEB'];
export const DEVICE_SABR_CLIENTS = ['TV', 'TV_EMBEDDED'];
const accountSabrClients = () => (accountMethod() === 'device' ? DEVICE_SABR_CLIENTS : ACCOUNT_SABR_CLIENTS);
const SABR_PREFIX = 'SABR ';
// Lief zuletzt nur SABR in voller Qualität: eine Weile gleich SABR nehmen (spart die vielen Versuche)
const SABR_FIRST_MS = 60 * 60 * 1000;
let sabrFirstUntil = 0;
let sabrFirstAccount = false;

/** SABR für diese Gruppe ('' = anonym, 'Konto ') schon gescheitert oder abgeschaltet? */
function sabrExcluded(exclude, prefix = '') {
  return sabrNames(exclude, prefix).length === 0;
}

/** SABR-Clients, die für dieses Video noch nicht gescheitert sind. */
function sabrNames(exclude, prefix = '') {
  if (process.env.GXTUBE_NO_SABR === '1') return [];
  return (prefix ? accountSabrClients() : SABR_CLIENTS).filter((n) => !exclude.includes(prefix + SABR_PREFIX + n));
}

function clientInfoFor(clientName, yt) {
  const c = Constants.CLIENTS[clientName];
  return {
    clientName: Number(Constants.CLIENT_NAME_IDS[c.NAME]),
    clientVersion: c.VERSION,
    osName: yt.session.context.client.osName,
    osVersion: yt.session.context.client.osVersion,
  };
}

async function sabrData(yt, id, clientName, po) {
  const info = await yt.getBasicInfo(id, { client: clientName, po_token: po?.content });
  const sd = info.streaming_data;
  const ustreamerConfig = info.player_config?.media_common_config?.media_ustreamer_request_config?.video_playback_ustreamer_config;
  const url = sd?.server_abr_streaming_url ? await yt.session.player.decipher(sd.server_abr_streaming_url) : null;
  return { info, sd, ustreamerConfig, url };
}

/**
 * Stream über SABR – Web-Clients mit PO-Token, mit Konto der TV-Client. Ohne Vorab-Prüfung:
 * Scheitert es im Player, geht es mit der nächsten Möglichkeit weiter.
 */
async function trySabr(id, group, ctx, names = SABR_CLIENTS) {
  const { yt } = group;
  for (const clientName of names) {
    checkAborted(ctx);
    const label = group.prefix + SABR_PREFIX + clientName;
    try {
      const po = await poTokensFor(yt, clientName, id, group.binding);
      // Unter der Sperre: Entschlüsseln darf kein fremdes PO-Token vom gemeinsamen Player erwischen
      const { info, sd, ustreamerConfig, url } = await withPlayerLock(() => sabrData(yt, id, clientName, po), ctx);
      checkAborted(ctx);
      const status = info.playability_status;
      if (status?.status !== 'OK') {
        const reason = refused(ctx, label, status);
        // Noch nicht gestartet oder Bot-Sperre: der andere Web-Client ändert daran nichts
        if (notStarted(ctx, info) || isBotReason(reason)) return null;
        continue;
      }
      const b = info.basic_info;
      if (b.is_live || b.is_post_live_dvr) return null;
      if (!url || !ustreamerConfig || !sd?.adaptive_formats?.length) {
        failed(ctx, `${label}: kein SABR`);
        continue;
      }
      // Nur MP4-Spuren (H.264/AV1, AAC): Bei WebM steckt der Index (Cues) nicht im Anfangsstück, das SABR liefert
      const mp4 = (f) => /^(video|audio)\/mp4/.test(String(f.mime_type));
      const heights = sd.adaptive_formats.filter((f) => f.has_video && mp4(f)).map((f) => f.height || 0);
      if (!heights.length || !sd.adaptive_formats.some((f) => f.has_audio && mp4(f))) {
        failed(ctx, `${label}: keine MP4-Spuren`);
        continue;
      }
      const maxHeight = Math.max(0, ...heights.filter((h) => h <= ctx.maxHeight)) || Math.min(...heights);
      const manifest = await withPlayerLock(() => info.toDash({ manifest_options: { is_sabr: true }, format_filter: (f) => !mp4(f) }), ctx);
      ctx.trail.push(`${label}: bis ${maxHeight}p${po ? ' (mit PO-Token)' : ''}`);
      return {
        id,
        title: b.title ?? '',
        channelName: b.author ?? '',
        channelId: channelIdOf(b.channel_id),
        thumbnail: bestThumb(b.thumbnail, id),
        durationSec: b.duration ?? -1,
        isLive: false,
        client: label,
        account: Boolean(group.account),
        captions: captionTracks(info),
        storyboard: storyboardOf(info),
        kind: 'sabr',
        manifest,
        audioTracks: audioTracksOf(sd.adaptive_formats.filter(mp4)),
        maxHeight,
        poToken: Boolean(po),
        degraded: false,
        note: 'SABR wie im Browser',
        sabr: {
          url,
          ustreamerConfig,
          formats: sd.adaptive_formats.map((f) => buildSabrFormat(f)),
          clientInfo: clientInfoFor(clientName, yt),
          poToken: po?.content ?? null,
          // PO-Tokens aus BotGuard gelten nur für Web-Clients
          noPoToken: !PO_CLIENTS.has(clientName),
        },
      };
    } catch (e) {
      if (e instanceof StreamAborted) throw e;
      if (e?.info?.status === 'ERROR') refused(ctx, label, e.info);
      else failed(ctx, `${label}: ${shortError(e)}`);
    }
  }
  return null;
}

/** YouTube verlangt neue SABR-Adressen (z. B. nach langer Pause). */
export async function sabrReload(id, label, reloadPlaybackContext = null) {
  if (!VIDEO_ID.test(id)) throw new Error('Ungültige Video-ID');
  const withAccount = String(label).startsWith(ACCOUNT_PREFIX);
  const clientName = String(label).replace(ACCOUNT_PREFIX, '').replace(SABR_PREFIX, '');
  if (!(withAccount ? accountSabrClients() : SABR_CLIENTS).includes(clientName)) throw new Error('Kein SABR-Client');
  const acc = withAccount ? await accountClient() : null;
  const yt = acc?.yt ?? (await client());
  const po = await poTokensFor(yt, clientName, id, withAccount ? acc.dataSyncId : yt.session.context.client.visitorData);
  // Wie der Webplayer: den Kontext, den YouTube mit der Reload-Aufforderung schickt, wieder mitgeben
  const res = await yt.actions.execute('/player', {
    videoId: id,
    client: clientName,
    contentCheckOk: true,
    racyCheckOk: true,
    playbackContext: {
      contentPlaybackContext: { vis: 0, splay: false, signatureTimestamp: yt.session.player?.signature_timestamp },
      ...(reloadPlaybackContext ? { reloadPlaybackContext } : {}),
    },
    ...(po?.content ? { serviceIntegrityDimensions: { poToken: po.content } } : {}),
  });
  const raw = res.data?.streamingData?.serverAbrStreamingUrl;
  const ustreamerConfig = res.data?.playerConfig?.mediaCommonConfig?.mediaUstreamerRequestConfig?.videoPlaybackUstreamerConfig;
  if (!raw || !ustreamerConfig) {
    const ps = res.data?.playabilityStatus;
    throw new Error(`YouTube hat keine neuen SABR-Daten geschickt${ps?.status && ps.status !== 'OK' ? ` (${ps.reason || ps.status})` : ''}`);
  }
  return { url: await yt.session.player.decipher(raw), ustreamerConfig };
}

/** PO-Token für SABR-Anfragen (an die Video-ID gebunden). */
export async function mintPoToken(binding) {
  const provider = options.poTokens;
  if (!provider?.available()) return '';
  return provider.mint(String(binding)).catch(() => '');
}

/**
 * Sucht einen YouTube-Client, dessen Stream-Adressen wirklich abspielbar sind,
 * und baut daraus ein DASH-Manifest (getrennte Video- und Tonspur) bzw. nimmt
 * bei Live-Streams die HLS-Adresse.
 *
 * Geprüft wird die beste Videospur bis [maxHeight] mitten in der Datei: Manche Clients
 * liefern ohne "PO-Token" nur den Anfang oder nur niedrige Qualitäten.
 * [exclude]: Clients, die bei diesem Video schon versagt haben.
 *
 * Mit Google-Konto: Scheitert es anonym (Bot-Sperre, Altersgrenze …), geht es mit Konto
 * weiter – und nach einer Sperre für eine Weile gleich mit Konto.
 */
export async function stream(id, { maxHeight = 1080, exclude = [], clients = preferredClients(exclude), check = true, notes = [], signal = null } = {}) {
  if (!VIDEO_ID.test(id)) throw new Error('Ungültige Video-ID');
  // [notes]: was bei diesem Video schon im Player gescheitert ist (steht mit in den Details)
  // [signal]: bricht die Suche ab, sobald ein anderes Video gewählt wird (keine Anfragen für Weggeklicktes)
  // [verdict]: was YouTube über das Video selbst sagt – ein eigenes Objekt, weil die Versuche mit einer Ableitung von
  // ctx arbeiten (siehe withPlayerLock)
  const ctx = { reasons: [...notes], candidates: [], trail: [...notes], verdict: { refused: 0, gone: false, notStarted: null }, maxHeight, check, fetchImpl: options.fetch ?? globalThis.fetch, signal };
  const withAccount = Boolean(options.account?.loggedIn());

  const anonymous = async () => {
    const yt = await client();
    return { yt, prefix: '', clients, binding: yt.session.context.client.visitorData };
  };
  const account = async () => {
    const { yt, dataSyncId, clients: accountClients } = await accountClient();
    const names = accountClients.filter((c) => !exclude.includes(ACCOUNT_PREFIX + c));
    return { yt, prefix: ACCOUNT_PREFIX, clients: names, binding: dataSyncId, account: true };
  };
  const accountFirst = withAccount && Date.now() < accountFirstUntil;
  const order = !withAccount ? [anonymous] : accountFirst ? [account, anonymous] : [anonymous, account];
  const chosen = (result) => {
    // Anonym ging es nicht (oder nur schlechter), mit Konto schon: die nächste halbe Stunde gleich mit Konto
    if (result.account && !accountFirst) accountFirstUntil = Date.now() + ACCOUNT_FIRST_MS;
    // Was jeder Client geliefert hat (für "Details" im Qualitäts-Menü)
    return { ...result, attempts: ctx.trail, signIn: Boolean(result.degraded && !withAccount) };
  };

  // SABR anonym bzw. mit Konto (TV)
  const sabrAnonymous = async () => trySabr(id, await anonymous(), ctx, sabrNames(exclude));
  const sabrAccount = async () => trySabr(id, await account(), ctx, sabrNames(exclude, ACCOUNT_PREFIX));
  const sabrAllowed = (useAccount) => (useAccount ? withAccount && !sabrExcluded(exclude, ACCOUNT_PREFIX) : !sabrExcluded(exclude));

  // Zuletzt ging nur SABR (oder Test): gleich über SABR
  if (process.env.GXTUBE_FORCE_SABR === '1' || Date.now() < sabrFirstUntil) {
    const useAccount = sabrFirstAccount && process.env.GXTUBE_FORCE_SABR !== '1';
    if (sabrAllowed(useAccount)) {
      const sabr = await (useAccount ? sabrAccount() : sabrAnonymous()).catch((e) => {
        if (e instanceof StreamAborted) throw e;
        return null;
      });
      if (sabr) return chosen(sabr);
    }
  }

  let setupError = null;
  let accountExpired = false;
  for (const group of order) {
    checkAborted(ctx);
    if (ctx.verdict.notStarted) break;
    let g;
    try {
      g = await group();
    } catch (e) {
      if (group === account) {
        accountExpired = /abgelaufen/.test(e?.message ?? '');
        failed(ctx, `Konto: ${e?.message ?? e}`);
      } else {
        setupError ??= friendlyError(e);
      }
      continue;
    }
    const result = await tryClients(id, g, ctx);
    if (result) return chosen(result);
  }
  // Keiner in voller Qualität mit direkten Adressen: wie der YouTube-Webplayer über SABR
  // Anonym nicht bei einer Bot-Sperre (das wären nur weitere Anfragen, die die Sperre verlängern) –
  // mit Konto schon, dann sogar zuerst: Der TV-Client kommt mit Konto durch die Sperre.
  const sabrTries = [];
  const final = ctx.verdict.gone || ctx.verdict.notStarted;
  if (!final && sabrAllowed(false) && !(ctx.botStop && !ctx.candidates.length)) sabrTries.push([false, sabrAnonymous]);
  if (!final && sabrAllowed(true) && !accountExpired && !ctx.accountExpired) sabrTries.push([true, sabrAccount]);
  if (ctx.botStop) sabrTries.reverse();
  for (const [useAccount, attempt] of sabrTries) {
    try {
      const sabr = await attempt();
      if (sabr) {
        sabrFirstUntil = Date.now() + SABR_FIRST_MS;
        sabrFirstAccount = useAccount;
        return chosen(sabr);
      }
    } catch (e) {
      if (e instanceof StreamAborted) throw e;
      failed(ctx, `${useAccount ? ACCOUNT_PREFIX : ''}SABR: ${shortError(e)}`);
    }
  }
  checkAborted(ctx);
  // Keiner in voller Qualität: die beste Notlösung nehmen
  const fallback = bestCandidate(ctx.candidates);
  if (fallback) return chosen(fallback);
  if (setupError && !ctx.reasons.length) throw setupError;

  const reasons = ctx.reasons;
  const tried = reasons.filter((r) => !r.startsWith('Konto: ') && !notes.includes(r));
  // "Bot" nur melden, wenn wirklich alle Versuche daran scheiterten
  const bot = tried.length > 0 && tried.every((r) => isBotReason(r));
  const age = tried.some((r) => AGE_REASON.test(r));
  const blocked = tried.length > 0 && tried.every((r) => /gesperrt|status code 403/i.test(r));
  const strip = (r) => r?.replace(/^(Konto )?[A-Z_]+: /, '');
  let message;
  let signIn = false;
  if (ctx.verdict.notStarted) {
    message = ctx.verdict.notStarted;
  } else if (accountExpired || ctx.accountExpired) {
    message = 'Deine Google-Anmeldung ist abgelaufen. Bitte melde dich neu an.';
    signIn = true;
  } else if (age) {
    message = withAccount ? 'Dieses Video ist altersbeschränkt und lässt sich mit deinem Konto nicht abspielen.' : 'Dieses Video ist altersbeschränkt. Melde dich mit Google an, um es anzusehen.';
    signIn = !withAccount;
  } else if (bot) {
    message = withAccount
      ? 'YouTube verlangt gerade eine Bot-Bestätigung – auch mit deinem Google-Konto. Bitte ein paar Minuten warten.'
      : 'YouTube verlangt gerade eine Bot-Bestätigung für Anfragen aus deinem Netz. Mit Google anmelden hilft meistens – oder ein paar Minuten warten.';
    signIn = !withAccount;
  } else if (blocked) {
    message = 'YouTube hat die Streams für dieses Video abgelehnt.';
    signIn = !withAccount;
  } else if (notes.length) {
    // Ein Weg lief schon an und ist im Player gescheitert – das ist der eigentliche Grund
    message = 'Video konnte nicht abgespielt werden: ' + strip(notes.at(-1)).replace(/^SABR [A-Z_]+: /, '');
  } else {
    message = 'Video konnte nicht geladen werden: ' + (strip(tried.find((r) => !isBotReason(r))) || strip(reasons[0]) || 'unbekannter Fehler');
  }
  // Per Code angemeldet und auch mit Konto gescheitert: Die Anmeldung im Fenster lädt wie YouTube im Browser
  const signInWindow = !ctx.verdict.notStarted && !ctx.verdict.gone && accountMethod() === 'device' && reasons.some((r) => r.startsWith(ACCOUNT_PREFIX));
  if (signInWindow) message += ' Tipp: Im Fenster anmelden – dann lädt GX Tube wie YouTube im Browser.';
  const unavailable = Boolean(final) || (tried.length > 0 && !bot && ctx.verdict.refused >= tried.length);
  throw new StreamError(message, reasons, { signIn, signInWindow, unavailable });
}

// ------------------------------------------------------------------ Untertitel

const TIMEDTEXT = /^https:\/\/www\.youtube\.com\/api\/timedtext\?/;

function vttStamp(ms) {
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}.${pad(ms % 1000, 3)}`;
}

/** YouTubes XML-Untertitel (Format 3 bzw. das alte Format 1) als WebVTT. */
export function timedTextToVtt(xml) {
  const attr = (attrs, name) => attrs.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1];
  // Im WebVTT-Text beginnt "<" ein Format-Tag – "a < b" verschwände sonst mitsamt dem Rest der Zeile
  const clean = (s) =>
    xmlText(String(s).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ''))
      .trim()
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/-->/g, '--&gt;');
  const cues = [];
  for (const m of String(xml).matchAll(/<p\b([^>]*)>([\s\S]*?)<\/p>/g)) {
    const t = Number(attr(m[1], 't'));
    const d = Number(attr(m[1], 'd'));
    if (Number.isFinite(t) && Number.isFinite(d)) cues.push([t, t + d, clean(m[2])]);
  }
  if (!cues.length) {
    for (const m of String(xml).matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)) {
      const start = Number(attr(m[1], 'start'));
      const dur = Number(attr(m[1], 'dur'));
      if (Number.isFinite(start) && Number.isFinite(dur)) cues.push([Math.round(start * 1000), Math.round((start + dur) * 1000), clean(m[2])]);
    }
  }
  const body = cues.filter((c) => c[2]).map(([a, b, t]) => `${vttStamp(a)} --> ${vttStamp(Math.max(b, a + 1))}\n${t}`);
  return body.length ? `WEBVTT\n\n${body.join('\n\n')}\n` : '';
}

/**
 * Untertitel als WebVTT laden. [url]: Adresse von YouTube, [lang]/[auto]: welche Spur. Lehnt YouTube die
 * Adresse ab (manche Web-Clients verlangen inzwischen ein PO-Token), kommt dieselbe Spur über den iOS-Client.
 * (Automatisch übersetzte Untertitel – tlang= – lehnt YouTube seit 2026 ohne Web-Player ab, daher nicht angeboten.)
 */
export async function captionText(videoId, { url, lang, auto = false } = {}) {
  if (!VIDEO_ID.test(videoId)) throw new Error('Ungültige Video-ID');
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const load = async (u) => {
    if (!TIMEDTEXT.test(u ?? '')) return null;
    const target = new URL(u);
    target.searchParams.set('fmt', 'vtt');
    target.searchParams.delete('tlang');
    const ua = streamUserAgent(u);
    const res = await fetchImpl(target.toString(), ua ? { headers: { 'User-Agent': ua } } : {});
    if (!res.ok) return null;
    const body = await res.text();
    if (/^﻿?WEBVTT/.test(body)) return body.includes('-->') ? body : null;
    return body.includes('<') ? timedTextToVtt(body) || null : null;
  };
  const first = await load(url).catch(() => null);
  if (first) return first;
  return guarded(async () => {
    const yt = await client();
    const info = await yt.getBasicInfo(videoId, { client: 'IOS' });
    const tracks = captionTracks(info);
    const track = tracks.find((t) => t.lang === lang && t.auto === Boolean(auto)) ?? tracks.find((t) => t.lang === lang);
    const second = track ? await load(track.url).catch(() => null) : null;
    if (!second) throw new Error('Untertitel gerade nicht verfügbar');
    return second;
  });
}

// ------------------------------------------------------------------ Anmeldung per Code

const TOKEN_URL = 'https://www.youtube.com/o/oauth2/token';

export class DeviceLoginError extends Error {
  constructor(reason, detail) {
    super(detail || reason);
    this.reason = reason; // cancelled | expired | denied | error
  }
}

/**
 * Anmeldung wie YouTube auf dem Fernseher: Google gibt einen Code aus, den man auf dem Handy
 * unter google.com/device eingibt. [done] löst mit den Tokens auf, sobald dort bestätigt wurde.
 */
export async function startDeviceLogin() {
  const yt = await client().catch((e) => Promise.reject(friendlyError(e)));
  const oauth = yt.session.oauth;
  // Kennung von YouTube auf dem Fernseher (steht in dessen Skript)
  oauth.client_id ??= await oauth.getClientID();
  const identity = { ...oauth.client_id };
  const code = await oauth.getDeviceAndUserCode();
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const expiresAt = Date.now() + (Number(code.expires_in) || 1800) * 1000;
  let timer = null;
  let finished = false;
  let fail = () => {};
  const done = new Promise((resolve, reject) => {
    let interval = Math.max(Number(code.interval) || 5, 2) * 1000;
    const finish = (fn) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      fn();
    };
    fail = (err) => finish(() => reject(err));
    const poll = async () => {
      if (finished) return;
      if (Date.now() > expiresAt) return fail(new DeviceLoginError('expired'));
      try {
        const res = await fetchImpl(TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ client_id: identity.client_id, client_secret: identity.client_secret, code: code.device_code, grant_type: 'http://oauth.net/grant_type/device/1.0' }),
        });
        const data = await res.json();
        if (finished) return;
        if (data.access_token && data.refresh_token) {
          const { expires_in: expiresIn, ...rest } = data;
          const tokens = { ...rest, expiry_date: new Date(Date.now() + (Number(expiresIn) || 3600) * 1000).toISOString(), client: identity };
          return finish(() => resolve(tokens));
        }
        switch (data.error) {
          case 'authorization_pending':
            break;
          case 'slow_down':
            interval += 5000;
            break;
          case 'access_denied':
            return fail(new DeviceLoginError('denied'));
          case 'expired_token':
            return fail(new DeviceLoginError('expired'));
          default:
            return fail(new DeviceLoginError('error', data.error_description || data.error || `HTTP ${res.status}`));
        }
      } catch {
        // kurzer Netzaussetzer: weiter warten
      }
      if (!finished) timer = setTimeout(poll, interval);
    };
    timer = setTimeout(poll, interval);
  });
  return {
    userCode: code.user_code,
    verificationUrl: code.verification_url || 'https://www.google.com/device',
    expiresAt,
    done,
    cancel: () => fail(new DeviceLoginError('cancelled')),
  };
}

// ------------------------------------------------------------------ Kanäle und Abos

// Reiter der Kanalseite und ihre Sortierung (Neueste ist jeweils der Standard)
export const CHANNEL_TABS = ['videos', 'shorts', 'live', 'playlists'];
export const CHANNEL_SORTS = ['newest', 'popular', 'oldest'];
const SORT_NAMES = { newest: /neueste|latest|newest/i, popular: /beliebt|popular/i, oldest: /älteste|oldest/i };

/** Sortier-Chip eines Reiters: nach dem Namen (de/en), sonst nach der Position (Neueste, Beliebt, Älteste). */
export function sortChip(filters, sort) {
  if (!Array.isArray(filters) || !filters.length || !SORT_NAMES[sort]) return null;
  return filters.find((f) => SORT_NAMES[sort].test(f)) ?? filters[CHANNEL_SORTS.indexOf(sort)] ?? null;
}

/** Reiter, die der Kanal hat (in der Reihenfolge von youtube.com). */
export function channelTabs(ch) {
  return [ch?.has_videos && 'videos', ch?.has_shorts && 'shorts', ch?.has_live_streams && 'live', ch?.has_playlists && 'playlists'].filter(Boolean);
}

// Kanalseite merken: Reiter und Sortierung wechseln ohne den Kopf neu zu laden
const channelPages = new Map(); // id → { at, ch }
const CHANNEL_TTL_MS = 10 * 60 * 1000;

async function channelPage(yt, id) {
  const hit = channelPages.get(id);
  if (hit && Date.now() - hit.at < CHANNEL_TTL_MS) return hit.ch;
  const ch = await yt.getChannel(id);
  channelPages.set(id, { at: Date.now(), ch });
  for (const key of channelPages.keys()) if (channelPages.size > 10) channelPages.delete(key);
  return ch;
}

async function channelTab(ch, tab, sort) {
  const open = { videos: () => ch.getVideos(), shorts: () => ch.getShorts(), live: () => ch.getLiveStreams(), playlists: () => ch.getPlaylists() };
  let list = await open[tab]();
  // Playlists haben nur "Zuletzt hinzugefügt" – Sortieren gibt es für Videos, Shorts und Live
  if (tab !== 'playlists' && sort !== 'newest') {
    const chip = sortChip(list.filters, sort);
    if (chip) list = await list.applyFilter(chip);
  }
  return list;
}

/**
 * Kopf und ein Reiter eines Kanals (anonym – klappt auch, wenn die Player-Anfragen gesperrt sind).
 * [tab]: videos | shorts | live | playlists (ohne: der erste, den der Kanal hat); [sort]: newest | popular | oldest.
 */
export async function channel(id, tab = null, sort = 'newest') {
  if (!CHANNEL_ID.test(id)) throw new Error('Ungültige Kanal-ID');
  return guarded(async () => {
    const yt = await client();
    const ch = await channelPage(yt, id);
    const head = ch.header?.content ?? ch.header; // PageHeaderView (neu) oder ältere Kopf-Varianten
    const name = ch.metadata?.title || text(head?.title) || text(ch.header?.author?.name) || '';
    const parts = (head?.metadata?.metadata_rows ?? []).flatMap((r) => (r.metadata_parts ?? []).map((p) => text(p.text))).filter(Boolean);
    const handle = parts.find((p) => p.startsWith('@')) || null;
    const subscribersText = parts.find((p) => /abonnent|subscriber/i.test(p)) || text(ch.header?.subscribers) || '';
    const videosText = parts.find((p) => /video/i.test(p)) || '';
    const avatar = bestThumb(head?.image?.avatar?.image ?? head?.image?.image ?? ch.metadata?.avatar ?? ch.metadata?.thumbnail ?? ch.header?.author?.thumbnails);
    const banner = fittingThumb(head?.banner?.image ?? ch.header?.banner, 1060);
    const tabs = channelTabs(ch);
    const current = tabs.includes(tab) ? tab : (tabs[0] ?? null);
    const s = CHANNEL_SORTS.includes(sort) && current !== 'playlists' ? sort : 'newest';
    let list = { items: [], next: null };
    if (current) list = storeChannelList(await channelTab(ch, current, s), { id, name }, current);
    return { id, name, handle, subscribersText, videosText, avatar, banner, description: String(ch.metadata?.description ?? '').slice(0, 400), tabs, tab: current, sort: s, ...list };
  });
}

/** Kleinstes Bild, das mindestens [width] breit ist (Banner gibt es bis 2560 px – unnötig groß). */
function fittingThumb(list, width) {
  const arr = (Array.isArray(list) ? list : []).filter((t) => t?.url).sort((a, b) => (a.width || 0) - (b.width || 0));
  const pick = arr.find((t) => (t.width || 0) >= width) ?? arr.at(-1);
  return pick ? (pick.url.startsWith('//') ? 'https:' + pick.url : pick.url) : null;
}

/** Weitere Einträge des Kanal-Reiters. */
export async function channelMore(token) {
  const prev = continuations.get(token);
  if (!prev) return { items: [], next: null };
  return guarded(async () => {
    const page = storeChannelList(await prev.list.getContinuation(), prev.channel, prev.tab);
    continuations.delete(token);
    return page;
  });
}

const continuations = new Map();
let continuationCounter = 0;

export function storeChannelList(list, channelInfo, tab = 'videos') {
  let next = null;
  if (list.has_continuation) {
    next = 'c' + ++continuationCounter;
    continuations.set(next, { list, channel: channelInfo, tab });
    for (const key of continuations.keys()) if (continuations.size > 20) continuations.delete(key);
  }
  // Auf der Kanalseite fehlt der Kanalname an den Einträgen – er ist ja klar
  const own = (x) => ({ ...x, channelId: x.channelId ?? channelInfo.id, channelName: channelInfo.name || x.channelName });
  if (tab === 'playlists') {
    const seen = new Set();
    const items = (list.playlists ?? []).map(toPlaylist).filter((p) => p && !seen.has(p.id) && seen.add(p.id)).map(own);
    return { items, next };
  }
  let videos = unique((list.videos ?? []).map(toVideo));
  // Im Shorts-Reiter ist alles ein Short, in "Videos" und "Live" keins (Kacheln sagen es nicht immer selbst)
  if (tab === 'shorts') videos = videos.map((v) => ({ ...v, isShort: true }));
  else videos = videos.filter((v) => !v.isShort);
  return { items: videos.map((v) => own({ ...v, kind: 'video' })), next };
}

/** Mit Google-Konto bei YouTube abonnieren bzw. das Abo beenden (Web-Client, sonst wie der Fernseher). */
export async function accountSubscribe(id, on) {
  if (!CHANNEL_ID.test(id)) throw new Error('Ungültige Kanal-ID');
  const { yt } = await accountClient();
  const endpoint = on ? '/subscription/subscribe' : '/subscription/unsubscribe';
  const body = { channelIds: [id], params: on ? 'EgIIAhgA' : 'CgIIAhgA' };
  try {
    await yt.actions.execute(endpoint, body);
  } catch (first) {
    try {
      await yt.actions.execute(endpoint, { ...body, client: 'TV' });
    } catch {
      throw new Error(shortError(first));
    }
  }
}

/** Abos aus dem YouTube-Konto (Liste "Kanäle"); null, wenn YouTube sie nicht herausgibt. */
export async function accountSubscriptions() {
  const { yt } = await accountClient();
  const res = await yt.actions.execute('/browse', { browseId: 'FEchannels' });
  const found = new Map();
  const walk = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 40) return;
    if (Array.isArray(node)) {
      for (const n of node) walk(n, depth + 1);
      return;
    }
    const r = node.channelRenderer ?? node.gridChannelRenderer;
    if (r && CHANNEL_ID.test(r.channelId ?? '') && !found.has(r.channelId)) {
      const title = r.title?.simpleText ?? r.title?.runs?.map((x) => x.text).join('') ?? '';
      found.set(r.channelId, { id: r.channelId, name: title, thumbnail: bestThumb(r.thumbnail?.thumbnails) });
    }
    for (const v of Object.values(node)) if (v && typeof v === 'object') walk(v, depth + 1);
  };
  walk(res.data);
  return found.size ? [...found.values()] : null;
}

// Neue Videos der Abos über die öffentlichen RSS-Feeds der Kanäle: ohne Konto, ohne Bot-Sperre
const feedCache = new Map(); // Kanal → { at, videos }
const FEED_TTL_MS = 15 * 60 * 1000;

// Kaputte Zeichennummern (&#99999999;) bleiben stehen, statt alles mit einem RangeError abzubrechen
const codePoint = (n, raw) => (Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : raw);

const xmlText = (s) =>
  String(s ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (m, n) => codePoint(Number(n), m))
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => codePoint(parseInt(n, 16), m))
    .replace(/&amp;/g, '&');

/** Einträge eines Kanal-Feeds (YouTube-RSS). */
export function parseFeed(xml, channelInfo = {}) {
  const out = [];
  for (const m of String(xml).matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const e = m[1];
    const pick = (re) => e.match(re)?.[1];
    const id = pick(/<yt:videoId>([^<]+)<\/yt:videoId>/);
    if (!VIDEO_ID.test(id ?? '')) continue;
    const published = Date.parse(pick(/<published>([^<]+)<\/published>/) ?? '');
    const views = Number(pick(/<media:statistics views="(\d+)"/));
    out.push({
      id,
      title: xmlText(pick(/<title>([\s\S]*?)<\/title>/)),
      channelName: xmlText(pick(/<author>\s*<name>([\s\S]*?)<\/name>/)) || channelInfo.name || '',
      channelId: channelIdOf(pick(/<yt:channelId>([^<]+)<\/yt:channelId>/)) ?? channelInfo.id ?? null,
      thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      durationSec: -1,
      viewsText: Number.isFinite(views) && views > 0 ? `${views.toLocaleString('de-DE')} Aufrufe` : '',
      publishedAt: Number.isFinite(published) ? published : 0,
      isLive: false,
      isShort: /href="https:\/\/www\.youtube\.com\/shorts\//.test(e),
    });
  }
  return out;
}

/** Ungefährer Zeitpunkt aus "vor 3 Tagen", kurz "vor 7 Std." oder "3 days ago" (für die Sortierung). */
export function approxPublished(textValue, now = Date.now()) {
  const units = { sek: 1e3, sec: 1e3, min: 6e4, st: 36e5, h: 36e5, tag: 864e5, day: 864e5, wo: 6048e5, wch: 6048e5, week: 6048e5, wk: 6048e5, mon: 2592e6, mo: 2592e6, jahr: 31536e6, year: 31536e6, yr: 31536e6 };
  // Der Anfang des Worts reicht: "Std.", "Stunden", "Min.", "Minuten", "hr", "hours"
  const m = String(textValue ?? '').toLowerCase().match(/(\d+)\s*(sek|sec|min|std?|h|tag|day|wchn?|woche|wo|week|wk|mon|mo|jahr|year|yr)/);
  if (!m) return 0;
  const unit = Object.keys(units).filter((u) => m[2].startsWith(u)).sort((a, b) => b.length - a.length)[0];
  return now - Number(m[1]) * units[unit];
}

/** Für gemerkte Listen: Zeitpunkt statt "vor 1 Tag" – der Text stünde sonst auch nach Wochen noch da. */
export const withPublishedAt = (v) => (v.isUpcoming || v.publishedAt ? v : { ...v, publishedText: '', publishedAt: approxPublished(v.publishedText) || null });

// YouTube schaltet die RSS-Feeds zeitweise ab (404) – dann eine Weile gleich die Kanalseite nehmen
let rssFailures = 0;
let rssOffUntil = 0;

async function rssFeed(c) {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const res = await fetchImpl(`https://www.youtube.com/feeds/videos.xml?channel_id=${c.id}`);
  if (!res.ok) throw new Error(`Feed ${res.status}`);
  return parseFeed(await res.text(), c);
}

// Ohne RSS je Aktualisierung höchstens so viele Kanalseiten als Ersatz – bei 500 Abos wären das sonst
// 1000 Anfragen auf einen Schlag (Kanalseite + Videos), und genau das löst Bot-Sperren aus
export const FALLBACK_PAGES_PER_REFRESH = 25;

async function channelFeed(c, budget) {
  const cached = feedCache.get(c.id);
  if (cached && Date.now() - cached.at < FEED_TTL_MS) return cached.videos;
  let videos = null;
  if (Date.now() > rssOffUntil) {
    try {
      videos = await rssFeed(c);
      rssFailures = 0;
    } catch {
      if (++rssFailures >= 3) rssOffUntil = Date.now() + 60 * 60 * 1000;
    }
  }
  if (!videos) {
    // Ersatz: erste Seite der Kanalvideos – nur solange das Kontingent reicht, sonst das Alte behalten
    if (budget.pages <= 0) return cached?.videos ?? [];
    budget.pages--;
    const page = await channel(c.id);
    videos = page.items.map((v) => ({ ...v, publishedAt: v.publishedAt ?? approxPublished(v.publishedText) }));
  }
  feedCache.set(c.id, { at: Date.now(), videos });
  return videos;
}

let accountFeedCache = { at: 0, videos: null };

/** Abo-Feed des angemeldeten Google-Kontos: eine einzige Anfrage statt einer pro Kanal. */
async function accountSubscriptionFeed() {
  if (accountFeedCache.videos && Date.now() - accountFeedCache.at < FEED_TTL_MS) return accountFeedCache.videos;
  const epoch = accountEpoch;
  const { yt } = await accountClient();
  const feed = await yt.getSubscriptionsFeed();
  const videos = unique((feed.videos ?? []).map(toVideo)).map((v) => ({ ...v, publishedAt: v.publishedAt ?? approxPublished(v.publishedText) }));
  if (epoch === accountEpoch) accountFeedCache = { at: Date.now(), videos };
  return videos;
}

/** Nur für Tests: RSS als ausgefallen markieren bzw. zurücksetzen und Zwischenspeicher leeren. */
export function _setRssOff(until) {
  rssOffUntil = until;
  rssFailures = 0;
  feedCache.clear();
  accountFeedCache = { at: 0, videos: null };
}

/** Platz im Abo-Feed: Neuestes zuerst. Was gerade live ist, gehört nach oben; was erst in Tagen beginnt, nicht. */
export function feedOrder(v, now = Date.now()) {
  if (v.isLive) return now;
  if (v.isUpcoming) return v.publishedAt && v.publishedAt < now + 864e5 ? Math.min(v.publishedAt, now) : 0;
  return v.publishedAt || 0;
}

/** Neueste Videos aller Abos (ohne Shorts – mit [shorts] nur die Shorts), neueste zuerst. */
export async function subscriptionFeed(channels, limit = 48, { shorts = false } = {}) {
  // Früher nur die ersten 100 Abos – von allen weiteren Kanälen kam nie ein neues Video
  const list = (channels ?? []).filter((c) => CHANNEL_ID.test(c?.id ?? '')).slice(0, 500);
  const finish = (videos) =>
    unique(videos)
      .filter((v) => Boolean(v.isShort) === shorts)
      .sort((a, b) => feedOrder(b) - feedOrder(a))
      .slice(0, limit);
  // RSS gerade abgeschaltet und im Fenster bei Google angemeldet: der Abo-Feed von YouTube selbst
  const useAccountFeed = () => Date.now() < rssOffUntil && accountMethod() === 'cookies';
  if (useAccountFeed()) {
    const videos = await accountSubscriptionFeed().catch(() => null);
    if (videos?.length) return finish(videos);
  }
  const budget = { pages: FALLBACK_PAGES_PER_REFRESH };
  const all = [];
  let failed = 0;
  for (let i = 0; i < list.length; i += 12) {
    // RSS ist unterwegs ausgefallen: statt weiter Kanal für Kanal einmal den Feed des Kontos
    if (i > 0 && useAccountFeed()) {
      const videos = await accountSubscriptionFeed().catch(() => null);
      if (videos?.length) return finish([...all, ...videos]);
    }
    const batch = await Promise.all(list.slice(i, i + 12).map((c) => channelFeed(c, budget).catch(() => (failed++, []))));
    for (const videos of batch) all.push(...videos);
  }
  // Kein einziger Kanal erreichbar (z. B. offline): nicht als "keine neuen Videos" ausgeben
  if (failed && !all.length) throw new Error('YouTube ist gerade nicht erreichbar');
  return finish(all);
}
