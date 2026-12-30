// GX Tube Desktop – Hauptprozess: Fenster, Tray, YouTube-Abfragen und der
// Empfänger für die Android-App. Der Player selbst läuft im Fenster (renderer/).

import { app, BrowserWindow, Menu, Notification, Tray, ipcMain, nativeImage, net, powerSaveBlocker, screen, session as electronSession, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as YT from './youtube.js';
import * as SponsorBlock from './sponsorblock.js';
import * as Community from './community.js';
import * as PoToken from './potoken.js';
import * as Account from './account.js';
import { knownTitle, originalTitles } from './titles.js';
import * as TW from './twitch.js';
import * as TwitchAccount from './twitch-account.js';
import * as TwChat from './twitch-extras.js';
import { RaidWatcher } from './twitch-raid.js';
import { isConfiguredHttpProxy, twitchProxyFetch } from './twitch-proxy.js';
import { CastServer } from './cast-server.js';
import { powerAction } from './power.js';
import { Session } from './session.js';
import { Store, asStored, lanAddresses } from './store.js';
import { isTwitchVideo, sanitizeChannel, sanitizeTwitchChannel, sanitizeVideo } from './protocol.js';
import { checkForUpdates, installUpdate, setupUpdates, updateStatus } from './updater.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const assets = path.join(here, '..', 'assets');
const startHidden = process.argv.includes('--hidden');

// Für Tests: eigener Datenordner und Ports per Umgebungsvariable
if (process.env.GXTUBE_USER_DATA) app.setPath('userData', process.env.GXTUBE_USER_DATA);
app.setName('GX Tube');
if (process.platform === 'win32') app.setAppUserModelId('de.abilas.gxtube.desktop');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.whenReady().then(start);
}

/** @type {BrowserWindow | null} */
let win = null;
let tray = null;
let updates = null;
let quitting = false;
let store;
let server;
let session;
let blockerId = null;
let chatVisible = false; // Twitch-Chat neben dem Video gerade zu sehen
let powerPending = false;

// Zuletzt vom Player gemeldeter Zustand
let playback = idleState();
let loadToken = 0;
// Raids des gerade laufenden Twitch-Kanals (wie twitch.tv: beim Raid geht es zum anderen Kanal mit)
const raids = new RaidWatcher({ onRaid: (m) => onTwitchRaid(m) });
let pendingRaid = null;
let raidStarted = null; // ID des Raids, der schon losging (Twitch schickt die Meldungen mehrfach)
let current = null; // { token, video, stream?, segments, sponsor, error?, startMs }
// Bricht die Stream-Suche des vorigen Videos ab, sobald ein anderes gewählt wird
let streamAbort = null;

function idleState() {
  return { status: 'idle', positionMs: 0, durationMs: 0, bufferedMs: 0, volume: 100, muted: false, speed: 1 };
}

// ------------------------------------------------------------------ Start

async function start() {
  store = new Store(app.getPath('userData'));
  playback.volume = store.settings.volume;
  playback.speed = store.settings.speed;
  Account.init(app.getPath('userData'));

  YT.configure({
    lang: 'de',
    location: 'DE',
    fetch: (input, init) => net.fetch(input instanceof URL ? input.toString() : input, init),
    cacheDir: path.join(app.getPath('userData'), 'yt-cache'),
    poTokens: { available: PoToken.available, mint: PoToken.mint },
    account: {
      loggedIn: Account.loggedIn,
      method: Account.method,
      cookieHeader: Account.cookieHeader,
      deviceTokens: Account.deviceTokens,
      onTokens: Account.updateDeviceTokens,
      fetch: Account.accountFetch,
      onExpired: () => {
        Account.markExpired();
        send('account', Account.status());
      },
    },
  });
  YT.client().catch(() => {}); // Player-Skript schon mal laden

  TwitchAccount.init(app.getPath('userData'));
  TW.configure({
    fetch: (input, init) => net.fetch(input instanceof URL ? input.toString() : input, init),
    auth: TwitchAccount.auth,
    unauthorized: (token) => twitchUnauthorized(token),
  });

  setupMediaHeaders();
  Menu.setApplicationMenu(null);

  session = new Session({
    autoplay: store.settings.autoplay,
    recentlyWatched: () => store.history.slice(0, 50).map((h) => h.video.id),
    broken: () => playback.status === 'error',
  });
  session.on('queue', (snap) => {
    send('session:queue', snap);
    server?.broadcast(queueMessage());
    broadcastState();
  });
  session.on('load', (req) => loadVideo(req));
  session.on('stop', () => stopPlayback());

  server = new CastServer({
    id: store.settings.deviceId,
    name: store.settings.deviceName,
    version: app.getVersion(),
    port: Number(process.env.GXTUBE_PORT) || undefined,
    discoveryPort: Number(process.env.GXTUBE_DISCOVERY_PORT) || undefined,
  });
  server.on('command', (cmd, peer) => onRemoteCommand(cmd, peer));
  server.on('hello', (ws) => {
    server.send(ws, queueMessage());
    server.send(ws, stateMessage());
  });
  server.on('connected', (peer) => toast(`${peer.name} ist verbunden`));
  server.on('disconnected', (peer) => toast(`${peer.name} wurde getrennt`));
  server.on('clients', (list) => {
    send('clients', list);
    updateTray();
  });
  server.on('error', (err) => console.warn('[cast]', err?.message ?? err));
  try {
    await server.start();
  } catch (err) {
    console.error('Streaming-Empfänger konnte nicht starten', err);
  }

  setupIpc();
  createWindow();
  for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(event, () => broadcastState());
  createTray();
  applyLoginItem();
  updates = setupUpdates({ enabled: () => store.settings.autoUpdate, toast, onStatus: (s) => send('update:status', s) });
  // BotGuard schon mal im Hintergrund starten, damit das erste Video nicht wartet
  setTimeout(() => PoToken.warmUp(), 3000);
  // Abos aus dem YouTube-Konto übernehmen
  setTimeout(() => syncAccountSubscriptions(), 15000);
  // Twitch-Anmeldung prüfen (verlangt Twitch stündlich) und Gefolgte übernehmen
  setTimeout(() => checkTwitchLogin().then(() => syncTwitchFollows()), 5000);
  setInterval(() => checkTwitchLogin(), 60 * 60 * 1000);
  // Laufender Twitch-Stream: Titel, Kategorie, Zuschauer aktuell halten; Favoriten, die live gehen, melden
  setInterval(() => refreshTwitchInfo(), 60 * 1000);
  setTimeout(() => checkFavoritesLive(), 20 * 1000);
  setInterval(() => checkFavoritesLive(), 2 * 60 * 1000);
}

app.on('before-quit', () => {
  quitting = true;
  PoToken.dispose();
  saveProgress();
  store?.saveLibraryNow();
  server?.stop();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' || quitting) app.quit();
});

app.on('activate', () => showWindow());

// ------------------------------------------------------------------ Fenster

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 780,
    minWidth: 720,
    minHeight: 480,
    show: false,
    backgroundColor: '#0f0f0f',
    title: 'GX Tube',
    icon: path.join(assets, 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(here, '..', 'preload', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  win.loadFile(path.join(here, '..', 'renderer', 'index.html'));
  win.once('ready-to-show', () => {
    if (!startHidden) win.show();
  });
  win.on('close', (e) => {
    if (!quitting && store.settings.closeToTray && tray) {
      e.preventDefault();
      win.hide();
      // Verstecktes Fenster: Video anhalten, Empfang fürs Handy bleibt an
      send('player:command', { type: 'pause' });
    }
  });
  // Unsichtbares BotGuard-Fenster darf das Beenden nicht verhindern
  win.on('closed', () => {
    PoToken.dispose();
    win = null;
  });
  win.on('enter-full-screen', () => {
    send('window:fullscreen', true);
    broadcastState();
  });
  win.on('leave-full-screen', () => {
    send('window:fullscreen', false);
    broadcastState();
  });
  // Auf welchem Bildschirm läuft GX Tube? (fürs Handy)
  win.on('moved', () => broadcastState());
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\/(www\.)?(youtube\.com|youtu\.be|github\.com|sponsor\.ajay\.app|twitch\.tv)\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  updates?.onWindowShown();
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function toast(text) {
  send('toast', text);
}

/** Auf Raids des Kanals hören – nur bei Live-Streams. */
function watchRaids(video, info) {
  const live = /^twitch:/.test(video.id) && info?.isLive;
  if (!live || pendingRaid?.from !== video.id) pendingRaid = null;
  raids.watch(live ? info.channelUserId : null);
}

/**
 * Raid des gerade laufenden Kanals: ankündigen (Toast und Chat) und beim Start zum Ziel mitgehen –
 * wie twitch.tv. Abschaltbar unter Einstellungen → Twitch ("Bei Raids mitgehen").
 */
function onTwitchRaid({ kind, raid }) {
  const c = current;
  if (!c || !/^twitch:/.test(c.video.id) || c.error) return;
  const follow = store.settings.twitchFollowRaids !== false;
  if (kind === 'cancel') {
    if (!pendingRaid) return;
    toast('Raid abgebrochen');
    pendingRaid = null;
    send('twitch:raid', { kind, raid: null, follow });
    return;
  }
  if (!raid.login || raid.login === TW.parseId(c.video.id)?.login || raid.id === raidStarted) return;
  if (kind === 'update') {
    // Twitch schickt die Ankündigung jede Sekunde neu (mit der wachsenden Zuschauerzahl) – einmal reicht
    const fresh = pendingRaid?.id !== raid.id;
    pendingRaid = { ...raid, from: c.video.id };
    if (!fresh) return;
    toast(follow ? `Raid zu ${raid.name} – gleich geht es dorthin weiter` : `${c.video.channelName || 'Der Kanal'} raidet ${raid.name}`);
    send('twitch:raid', { kind, raid, follow });
    return;
  }
  raidStarted = raid.id;
  pendingRaid = null;
  send('twitch:raid', { kind, raid, follow });
  if (!follow) return;
  toast(`Raid: weiter zu ${raid.name}`);
  session.play(sanitizeVideo({ id: TW.liveId(raid.login), title: `${raid.name} (Raid)`, channelName: raid.name, channelLogin: raid.login, thumbnail: raid.avatar, durationSec: -1, isLive: true }), {});
}

// ------------------------------------------------------------------ Tray

function createTray() {
  try {
    const image = nativeImage.createFromPath(path.join(assets, process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png'));
    tray = new Tray(image);
    tray.setToolTip('GX Tube');
    tray.on('click', () => showWindow());
    updateTray();
  } catch (err) {
    console.warn('Tray nicht verfügbar', err);
    tray = null;
  }
}

function updateTray() {
  if (!tray) return;
  const clients = server?.clients() ?? [];
  const title = current?.video?.title;
  tray.setToolTip(['GX Tube', title ? `▶ ${title}` : null, clients.length ? `Verbunden: ${clients.map((c) => c.name).join(', ')}` : 'Bereit für GX Tube auf dem Handy'].filter(Boolean).join('\n'));
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'GX Tube öffnen', click: () => showWindow() },
      { type: 'separator' },
      { label: title ? 'Abspielen/Pause' : 'Nichts wird abgespielt', enabled: Boolean(title), click: () => send('player:command', { type: 'toggle' }) },
      { label: 'Nächstes Video', enabled: Boolean(title), click: () => session.next() },
      { type: 'separator' },
      ...(clients.length ? clients.map((c) => ({ label: `📱 ${c.name}`, enabled: false })) : [{ label: 'Kein Handy verbunden', enabled: false }]),
      { type: 'separator' },
      { label: 'Beenden', click: () => { quitting = true; app.quit(); } },
    ]),
  );
}

function applyLoginItem() {
  if (!app.isPackaged) return;
  try {
    app.setLoginItemSettings({ openAtLogin: store.settings.openAtLogin, args: ['--hidden'] });
  } catch {
    // z. B. AppImage ohne Autostart-Unterstützung
  }
}

// ------------------------------------------------------------------ Streams

/**
 * YouTube liefert die Video-Daten von googlevideo.com ohne CORS-Freigabe, Twitch die VODs
 * (cloudfront.net) ebenso. Für den eingebauten Player geben wir sie hier frei (nur für diese Adressen),
 * ebenso die Playlist-Proxys – ohne Origin und Referer, die erfahren nichts über die App.
 * Pro Sitzung gibt es nur einen Empfänger je Ereignis – deshalb alles in einem Filter; ein neuer Aufruf
 * (andere Proxy-Adresse) ersetzt ihn.
 */
function setupMediaHeaders() {
  const filter = {
    urls: [
      'https://*.googlevideo.com/*',
      'https://*.youtube.com/api/manifest/*',
      'https://*.ttvnw.net/*',
      'https://*.cloudfront.net/*',
      ...(store.settings.twitchProxyMode === 'off' ? [] : TW.proxyPatterns(store.settings.twitchProxyUrl)),
    ],
  };
  const ses = electronSession.defaultSession;
  ses.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
    const headers = { ...details.requestHeaders };
    delete headers.Origin;
    delete headers.Referer;
    // Video-Stücke mit der Kennung des Clients, der sie angefordert hat (wie die Android-App)
    const ua = details.url.includes('.googlevideo.com/') ? YT.streamUserAgent(details.url) : null;
    if (ua) headers['User-Agent'] = ua;
    callback({ requestHeaders: headers });
  });
  ses.webRequest.onHeadersReceived(filter, (details, callback) => {
    const headers = { ...details.responseHeaders };
    for (const key of Object.keys(headers)) if (key.toLowerCase().startsWith('access-control-')) delete headers[key];
    headers['Access-Control-Allow-Origin'] = ['*'];
    headers['Access-Control-Expose-Headers'] = ['*'];
    callback({ responseHeaders: headers });
  });
}

/**
 * Video laden. [exclude]: YouTube-Clients, deren Stream bei diesem Video schon abgelehnt
 * wurde ([fallback] = gleiches Video, nur anderer Client – Details/SponsorBlock bleiben).
 */
async function loadVideo({ video, startMs, reason = null, exclude = [], fallback = false, notes = [], resetAttempts = false }) {
  const previous = fallback && current?.video.id === video.id ? current : null;
  if (!previous) saveProgress();
  if (knownTitle(video.id)) video = { ...video, title: knownTitle(video.id) };
  const token = ++loadToken;
  streamAbort?.abort();
  streamAbort = new AbortController();
  const signal = streamAbort.signal;
  const resume = startMs ?? store.resumePosition(video.id);
  current = {
    token,
    video,
    startMs: resume,
    segments: previous?.segments ?? [],
    sponsor: previous?.sponsor ?? null,
    details: previous?.details ?? null,
    error: null,
    stream: null,
    exclude,
    notes,
    // Neuversuche für dieses Video. [resetAttempts]: der letzte Stream lief lange – dann zählt das nicht
    // als weiterer Fehlversuch (sonst gäbe ein langer Live-Stream nach dem ersten Abbruch für immer auf)
    attempts: previous ? (resetAttempts ? 1 : previous.attempts + 1) : 0,
  };
  playback = { ...playback, status: 'loading', positionMs: resume, durationMs: previous ? playback.durationMs : Math.max(0, video.durationSec * 1000), bufferedMs: 0 };
  if (!previous) store.recordWatch(video);
  send('player:loading', { token, video, startMs: resume });
  broadcastState();
  updateTray();

  if (isTwitchVideo(video.id)) {
    if (previous?.details) send('player:details', { token, details: previous.details });
    return loadTwitch(token, video, resume, Boolean(previous));
  }
  raids.watch(null);

  if (previous) {
    // Gleiches Video mit anderem Client: Bekanntes gleich wieder anzeigen
    if (current.details) send('player:details', { token, details: current.details });
    if (current.segments.length || current.sponsor) send('player:segments', { token, segments: current.segments, ...(current.sponsor ?? {}) });
  } else {
    // Details (Titel, ähnliche Videos) und SponsorBlock parallel zum Stream
    originalTitles([video.id], (u, i) => net.fetch(u, i)).then(() => {
      const title = knownTitle(video.id);
      if (token === loadToken && title && title !== current.video.title) updateCurrentVideo(current.video);
    });
    YT.details(video.id)
      .then((d) => {
        if (token !== loadToken) return;
        session.setRelated(video.id, d.related);
        store.addRecommendations(d.related.map(YT.withPublishedAt));
        // Vom laufenden Stand aus ergänzen: der Stream hat inzwischen vielleicht schon etwas nachgetragen
        const v = current.video;
        updateCurrentVideo({ ...v, title: d.title || v.title, channelName: d.channelName || v.channelName, channelId: d.channelId || v.channelId || null, durationSec: d.durationSec > 0 ? d.durationSec : v.durationSec, isLive: d.isLive });
        current.details = { ...d, related: d.related.slice(0, 20) };
        send('player:details', { token, details: current.details });
      })
      .catch(() => {});
  }
  if (!previous && store.settings.sponsorBlock && !video.isLive) {
    SponsorBlock.segments(video.id, store.settings.sponsorCategories, (u, i) => net.fetch(u, i)).then((sb) => {
      if (token !== loadToken) return;
      current.segments = sb.segments;
      current.sponsor = { highlight: sb.highlight, full: sb.full, chapters: sb.chapters };
      send('player:segments', { token, segments: sb.segments, ...current.sponsor });
      broadcastState();
    });
  }

  try {
    const stream = await YT.stream(video.id, { maxHeight: store.settings.maxQuality, exclude, notes, signal });
    if (token !== loadToken) return;
    current.stream = stream;
    current.resolvedAt = Date.now();
    console.info(`[stream] ${video.id} über ${stream.client}${stream.poToken ? ' mit PO-Token' : ''}, bis ${stream.maxHeight}p${stream.note ? ` – ${stream.note}` : ''}${stream.degraded ? ` [${stream.attempts?.join(' | ')}]` : ''}`);
    if (stream.account && !Account.status().name) loadAccountProfile();
    const v = current.video;
    updateCurrentVideo({ ...v, title: stream.title || v.title, channelName: stream.channelName || v.channelName, channelId: stream.channelId || v.channelId || null, durationSec: stream.durationSec > 0 ? stream.durationSec : v.durationSec, isLive: stream.isLive });
    send('player:source', { token, video: current.video, stream, startMs: stream.isLive ? null : resume, maxQuality: store.settings.maxQuality });
  } catch (err) {
    if (token !== loadToken || err?.name === 'AbortError') return;
    console.warn('Stream-Fehler', err?.reasons ?? err);
    // In einer Playlist von selbst oder mit „Weiter“/„Zurück“ hierher gekommen: Gelöschtes und Privates überspringen
    if (err?.unavailable && ((reason === 'next' && session.hasNext) || (reason === 'previous' && session.index > 0))) {
      toast(`Übersprungen, nicht verfügbar: ${current.video.title || 'Video'}`);
      playback = { ...playback, status: 'error' };
      if (reason === 'next') session.next();
      else session.previous(0);
      return;
    }
    current.error = err?.message ?? 'Video konnte nicht geladen werden';
    playback = { ...playback, status: 'error' };
    setPowerBlock(false);
    send('player:error', { token, message: current.error, details: Array.isArray(err?.reasons) ? err.reasons : [], signIn: Boolean(err?.signIn), signInWindow: Boolean(err?.signInWindow) });
    broadcastState();
  }
}

// ------------------------------------------------------------------ Twitch

/**
 * Twitch-Stream oder -VOD laden: Infos (Titel, Kategorie, Zuschauer) und Wiedergabe-Adresse
 * gleichzeitig. Die Werbung entfernt der Werbeblocker im Fenster.
 */
async function loadTwitch(token, video, resume, again) {
  await ensureTwitchToken();
  // VODs: Vorschaubilder für die Zeitleiste gleich mitholen (höchstens 2,5 s warten – sie sind nur Beiwerk)
  const vod = TW.parseId(video.id)?.vod;
  const storyboard = vod ? Promise.race([TW.vodStoryboard(vod).catch(() => null), new Promise((r) => setTimeout(() => r(null), 2500))]) : null;
  const [info, play] = await Promise.allSettled([TW.watchInfo(video.id), TW.playback(video.id, { maxHeight: store.settings.maxQuality, enhanced: store.settings.twitchEnhanced })]);
  if (token !== loadToken) return;
  const failed = info.status === 'rejected' && info.reason?.code === 'offline' ? info.reason : play.status === 'rejected' ? play.reason : null;
  if (failed) {
    console.warn('[twitch]', failed?.message ?? failed);
    current.error = failed?.message ?? 'Stream konnte nicht geladen werden';
    playback = { ...playback, status: 'error' };
    setPowerBlock(false);
    send('player:error', { token, message: current.error, details: current.notes ?? [], twitchSignIn: Boolean(failed?.signIn) && !TwitchAccount.loggedIn(), offline: failed?.code === 'offline', channelLogin: video.channelLogin ?? TW.parseId(video.id)?.login ?? null });
    broadcastState();
    return;
  }
  if (info.status === 'fulfilled') {
    const i = info.value;
    updateCurrentVideo({ ...video, title: i.title || video.title, channelName: i.channelName || video.channelName, channelLogin: i.channelLogin || video.channelLogin || null, thumbnail: video.thumbnail || i.thumbnail, durationSec: i.isLive ? -1 : i.durationSec || video.durationSec, isLive: i.isLive });
    current.details = { twitch: i };
    send('player:details', { token, details: current.details });
  }
  watchRaids(video, info.status === 'fulfilled' ? info.value : null);
  const p = play.value;
  current.stream = twitchStream(p, storyboard ? await storyboard : null);
  if (token !== loadToken) return;
  current.resolvedAt = Date.now();
  console.info(`[twitch] ${video.id}${p.account ? ' mit Konto' : ''}${again ? ' (neu geladen)' : ''}`);
  send('player:source', { token, video: current.video, stream: current.stream, startMs: p.isLive ? null : resume, maxQuality: store.settings.maxQuality });
}

/** Antwort von TW.playback → Stream für den Player. */
function twitchStream(p, storyboard = null) {
  // Clips sind eine MP4-Datei mit Bild und Ton (ohne Werbung) – die spielt der Player direkt
  return p.clip
    ? { kind: 'progressive', url: p.url, isLive: false, clip: p.clip, maxHeight: p.height || null, client: 'Twitch-Clip' }
    : { kind: 'twitch', url: p.url, isLive: p.isLive, login: p.login, vod: p.vod, client: p.account ? 'Twitch (Konto)' : 'Twitch', account: p.account, viewer: p.viewer ?? null, storyboard };
}

/**
 * Der Player hängt in einem Twitch-Live-Stream fest (#watchLive in player.js): frische Adresse holen und neu ansetzen,
 * wie „neu laden“ von Hand. Klappt das nicht (Netz weg), bleibt alles, wie es ist – dann läuft es womöglich von selbst weiter.
 */
async function restartTwitch(token) {
  const c = current;
  if (!c || token !== c.token || c.stream?.kind !== 'twitch' || !c.stream.isLive) return;
  console.warn(`[twitch] ${c.video.id}: Bild steht – neu laden`);
  const [p, offline] = await Promise.all([
    TW.playback(c.video.id, { maxHeight: store.settings.maxQuality, enhanced: store.settings.twitchEnhanced }).catch(() => null),
    TW.watchInfo(c.video.id).then(() => false, (err) => err?.code === 'offline'),
  ]);
  if (current !== c || token !== loadToken) return;
  // Der Stream ist zu Ende: das sagen (mit den Vorschlägen wie beim Öffnen), statt weiter zu laden
  if (offline) return void loadVideo({ video: c.video, fallback: true, notes: c.notes ?? [] });
  if (!p?.url) return;
  c.stream = twitchStream(p);
  send('player:source', { token, video: c.video, stream: c.stream, startMs: null, maxQuality: store.settings.maxQuality, restart: true });
}

/**
 * Während ein Twitch-Live-Stream läuft: Titel, Kategorie und Zuschauer jede Minute auffrischen (wie
 * twitch.tv). Ist der Stream inzwischen offline, bleibt alles stehen – das merkt der Player selbst.
 */
async function refreshTwitchInfo() {
  const c = current;
  if (!c || c.error || !c.video?.isLive || !/^twitch:/.test(c.video.id) || !c.stream) return;
  if (playback.status !== 'playing' && playback.status !== 'buffering') return;
  const info = await TW.watchInfo(c.video.id).catch(() => null);
  if (!info || current !== c) return;
  c.details = { twitch: info };
  send('player:details', { token: c.token, details: c.details });
  const v = c.video;
  if (info.title !== v.title || info.channelName !== v.channelName) updateCurrentVideo({ ...v, title: info.title || v.title, channelName: info.channelName || v.channelName });
}

// Benachrichtigung, wenn ein Favorit (oder – eingeschaltet – ein gefolgter Kanal) live geht, wie twitch.tv.
// Nur solange GX Tube läuft (auch im Infobereich).
let liveSeen = new Map(); // Login → war beim letzten Blick live
// Gezeigte Benachrichtigungen festhalten – sonst räumt der Garbage Collector sie weg und ein Klick bewirkt nichts
const liveNotifications = new Set();

async function checkFavoritesLive() {
  const s = store.settings;
  const watched = [...(s.twitchNotify ? store.twitchFavorites : []), ...(s.twitchNotifyFollowed ? store.twitchFollows : [])];
  const logins = [...new Set(watched.map((f) => f.login))];
  if (!logins.length || !Notification.isSupported()) {
    liveSeen = new Map();
    return;
  }
  const list = await TW.users(logins).catch(() => null);
  if (!list) return;
  // Wer zum ersten Mal beobachtet wird, zählt nicht – sonst käme beim Start eine Flut von Meldungen
  const { seen, fresh } = TW.newlyLive(liveSeen, list);
  liveSeen = seen;
  const playing = current?.video?.id;
  for (const c of fresh.slice(0, 5)) {
    if (playing === c.live.id) continue;
    const n = new Notification({
      title: `${c.name} ist jetzt live`,
      body: [c.live.game?.displayName, c.live.title].filter(Boolean).join(' – ').slice(0, 200),
      icon: path.join(assets, 'icon.png'),
      silent: false,
    });
    n.on('click', () => {
      liveNotifications.delete(n);
      showWindow();
      session.play(sanitizeVideo({ ...c.live, channelLogin: c.login }), {});
    });
    n.on('close', () => liveNotifications.delete(n));
    liveNotifications.add(n);
    while (liveNotifications.size > 20) liveNotifications.delete(liveNotifications.values().next().value);
    n.show();
  }
}

/** Chat-Befehl: Kontext vom Fenster (Raum, Rolle) plus Konto-Nummer und Rechte von hier. */
function chatContext(ctx) {
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  return {
    roomId: /^\d{1,15}$/.test(String(c.roomId ?? '')) ? String(c.roomId) : null,
    me: { userId: TwitchAccount.status().userId, broadcaster: c.broadcaster === true, mod: c.mod === true },
    scopes: TwitchAccount.currentTokens()?.scopes ?? [],
  };
}

/** Ergebnis für das Fenster: { ok, message } bzw. { ok: false, error } (Fehlertexte bleiben lesbar). */
async function twitchChatAction(run) {
  try {
    await ensureTwitchToken();
    return { ok: true, message: (await run()) ?? null };
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err) };
  }
}

let twitchRefreshing = null;
let twitchRefreshedAt = 0;

/**
 * Zugangs-Token erneuern – immer nur einmal zugleich: Das Erneuerungs-Token gilt nur ein einziges Mal,
 * zwei Anfragen nebeneinander meldeten das Konto ab. Ergebnis: true, wenn es ein neues Token gibt.
 */
function refreshTwitchToken() {
  twitchRefreshing ??= (async () => {
    const before = TwitchAccount.currentTokens();
    try {
      const next = await TW.refreshTokens(before);
      // Inzwischen abgemeldet oder neu angemeldet: das neuere Konto nicht überschreiben
      if (TwitchAccount.currentTokens() !== before) return false;
      twitchRefreshedAt = Date.now();
      TwitchAccount.updateTokens(next);
      return true;
    } catch (err) {
      // Kein Netz o. Ä. ist kein Grund, die Anmeldung wegzuwerfen – nur eine Ablehnung von Twitch
      if (err?.signIn && TwitchAccount.currentTokens() === before) twitchExpired();
      return false;
    }
  })().finally(() => {
    twitchRefreshing = null;
  });
  return twitchRefreshing;
}

/** Zugangs-Token kurz vor Ablauf erneuern (läuft das schon, darauf warten). */
async function ensureTwitchToken() {
  if (twitchRefreshing || (TwitchAccount.loggedIn() && TwitchAccount.needsRefresh())) await refreshTwitchToken();
}

/**
 * Twitch hat eine Anfrage mit [token] abgelehnt (401): erst erneuern. Lehnt Twitch auch das frische Token ab,
 * ist die Anmeldung wirklich abgelaufen.
 */
function twitchUnauthorized(token) {
  if (!TwitchAccount.loggedIn() || twitchRefreshing) return;
  if (token && token !== TwitchAccount.currentTokens()?.access_token) return; // Anfrage noch mit dem alten Token
  if (Date.now() - twitchRefreshedAt < 60 * 1000) return twitchExpired();
  refreshTwitchToken();
}

/** Beim Start und stündlich: Ist die Twitch-Anmeldung noch gültig? */
async function checkTwitchLogin() {
  if (!TwitchAccount.loggedIn()) return;
  try {
    await twitchRefreshing;
    const token = TwitchAccount.currentTokens()?.access_token;
    if (!token) return;
    const v = await TW.validate(token);
    if (TwitchAccount.currentTokens()?.access_token !== token) return; // inzwischen erneuert oder abgemeldet
    if (!v) await refreshTwitchToken();
    else if (v.login && v.login !== TwitchAccount.status().login) TwitchAccount.setUser({ login: v.login, id: v.userId });
  } catch {
    // Netz weg: in einer Stunde wieder
  }
}

function twitchExpired() {
  if (!TwitchAccount.loggedIn()) return;
  TwitchAccount.markExpired();
  send('twitch:account', TwitchAccount.status());
}

// Anmeldung per Code (twitch.tv/activate): bestätigt auf dem Handy oder im Fenster am PC
let twitchLogin = null;
let twitchLoginStarting = null; // zwei schnelle Klicks teilen sich einen Code

async function startTwitchLogin({ inWindow = false } = {}) {
  let flow = twitchLogin;
  if (!flow) {
    twitchLoginStarting ??= beginTwitchLogin().finally(() => {
      twitchLoginStarting = null;
    });
    flow = await twitchLoginStarting;
  }
  if (inWindow) TwitchAccount.openWindow(flow.activateUrl, win);
  return { userCode: flow.userCode, verificationUrl: flow.verificationUrl, expiresAt: flow.expiresAt };
}

async function beginTwitchLogin() {
  const flow = await TW.startDeviceLogin();
  twitchLogin = flow;
  flow.done
    .then(async (tokens) => {
      const v = await TW.validate(tokens.access_token).catch(() => null);
      const [u] = v?.login ? await TW.users([v.login]).catch(() => []) : [];
      TwitchAccount.saveLogin(tokens, { id: v?.userId ?? u?.userId ?? null, login: v?.login ?? null, name: u?.name ?? v?.login ?? null, avatar: u?.avatar ?? null });
      TwitchAccount.closeWindow();
      send('twitch:login', { state: 'ok' });
      send('twitch:account', TwitchAccount.status());
      toast(`Bei Twitch angemeldet${u?.name ? ` als ${u.name}` : ''}`);
      syncTwitchFollows({ report: true });
      // Gerade gescheitert (z. B. nur für Abonnenten)? Gleich nochmal – diesmal mit Konto
      if (current?.error && isTwitchVideo(current.video.id)) loadVideo({ video: current.video, startMs: playback.positionMs || current.startMs });
    })
    .catch((err) => {
      console.warn('[twitch] Anmeldung:', err?.reason ?? err?.message ?? err);
      send('twitch:login', { state: err?.reason ?? 'error', message: err?.message ?? String(err) });
    })
    .finally(() => {
      if (twitchLogin === flow) twitchLogin = null;
    });
  return flow;
}

async function twitchLogout() {
  twitchLogin?.cancel();
  const old = await TwitchAccount.logout();
  TW.revoke(old).catch(() => {});
  send('twitch:account', TwitchAccount.status());
  return TwitchAccount.status();
}

/** Gefolgte Kanäle aus dem Twitch-Konto übernehmen. [report]: Fehler als Hinweis zeigen. */
async function syncTwitchFollows({ report = false } = {}) {
  if (!TwitchAccount.loggedIn()) return;
  try {
    await ensureTwitchToken();
    let userId = TwitchAccount.status().userId;
    if (!userId) {
      // Konto-Nummer fehlt: bei Twitch nachfragen
      userId = (await TW.validate(TwitchAccount.currentTokens().access_token).catch(() => null))?.userId ?? null;
      if (userId) TwitchAccount.setUser({ id: userId });
    }
    const list = await TW.followedChannels(userId);
    console.info(`[twitch] ${list.length} gefolgte Kanäle aus dem Konto${list.complete ? '' : ' (unvollständig)'}`);
    // Ist die Liste vollständig, fallen auch Kanäle weg, denen das Konto inzwischen nicht mehr folgt
    if (store.mergeFollows(list, { fromAccount: true, complete: list.complete === true })) send('twitch:follows', store.twitchFollows);
    if (report && list.length) toast(`${list.length} gefolgte Kanäle von Twitch übernommen`);
  } catch (err) {
    console.warn('[twitch] Gefolgte:', err?.message ?? err);
    if (report) toast(`Gefolgte Kanäle konnten nicht von Twitch geholt werden: ${err?.message ?? err}`);
  }
}

/** Folgen / Entfolgen: auf diesem PC und – angemeldet – auch bei Twitch. */
async function setTwitchFollow(channel, on) {
  const c = sanitizeTwitchChannel(channel);
  let synced = false;
  let error = null;
  if (TwitchAccount.loggedIn()) {
    try {
      await ensureTwitchToken();
      if (!c.userId) c.userId = (await TW.users([c.login]))[0]?.userId ?? null;
      await TW.follow(c.userId, on);
      synced = true;
    } catch (err) {
      error = err?.message ?? String(err);
      console.warn('[twitch] Folgen:', error);
    }
  }
  // Im Konto gefolgt: verschwindet hier wieder, wenn das Konto später entfolgt (siehe syncTwitchFollows)
  store.setFollowing({ ...c, account: synced }, on);
  send('twitch:follows', store.twitchFollows);
  return { following: on, synced, error };
}

/** Favoriten (Stern) setzen/entfernen – nur auf diesem PC. */
function setTwitchFavorite(channel, on) {
  const c = sanitizeTwitchChannel(channel);
  store.setFavorite(c, on);
  send('twitch:favorites', store.twitchFavorites);
  return { favorite: on };
}

/** Favoriten mit Live-Status (live zuerst, nach Zuschauern). */
async function twitchFavoritesLive() {
  const list = await TW.users(store.twitchFavorites.map((f) => f.login));
  const byLogin = new Map(list.map((c) => [c.login, c]));
  if (store.refreshFavorites(list)) send('twitch:favorites', store.twitchFavorites);
  return store.twitchFavorites
    .map((f) => byLogin.get(f.login) ?? { kind: 'channel', platform: 'twitch', login: f.login, userId: f.userId, name: f.name, avatar: f.avatar, live: null })
    .sort((a, b) => (b.live?.viewers ?? -1) - (a.live?.viewers ?? -1));
}

/** Gefolgte Kanäle mit Live-Status (live zuerst, nach Zuschauern). */
async function twitchFollowed() {
  const list = await TW.users(store.twitchFollows.map((f) => f.login));
  const byLogin = new Map(list.map((c) => [c.login, c]));
  // Namen und Bilder auffrischen
  if (store.mergeFollows(list)) send('twitch:follows', store.twitchFollows);
  return store.twitchFollows
    .map((f) => byLogin.get(f.login) ?? { kind: 'channel', platform: 'twitch', login: f.login, userId: f.userId, name: f.name, avatar: f.avatar, live: null })
    .sort((a, b) => (b.live?.viewers ?? -1) - (a.live?.viewers ?? -1));
}

// ------------------------------------------------------------------ Google-Konto

async function login() {
  const result = await Account.login(win);
  if (result === 'rejected') toast('Google hat die Anmeldung in diesem Fenster abgelehnt („Browser nicht sicher“). Melde dich stattdessen mit dem Handy an.');
  if (result !== 'ok') return Account.status();
  deviceLogin?.cancel();
  signedIn();
  return Account.status();
}

function signedIn() {
  YT.resetAccount();
  send('account', Account.status());
  toast('Mit Google angemeldet');
  loadAccountProfile();
  syncAccountSubscriptions();
  // Ist gerade ein Video gescheitert oder läuft nur in niedriger Qualität? Gleich nochmal – diesmal mit Konto
  if (current?.error || current?.stream?.degraded) loadVideo({ video: current.video, startMs: playback.positionMs || current.startMs });
}

// Anmeldung per Code (wie YouTube auf dem Fernseher): Code am PC, bestätigt wird auf dem Handy
let deviceLogin = null; // { userCode, verificationUrl, expiresAt, done, cancel }
let deviceLoginStarting = null; // zwei schnelle Klicks teilen sich einen Code

async function startDeviceLogin() {
  if (deviceLogin) return deviceInfo(deviceLogin);
  deviceLoginStarting ??= beginDeviceLogin().finally(() => {
    deviceLoginStarting = null;
  });
  return deviceInfo(await deviceLoginStarting);
}

async function beginDeviceLogin() {
  const flow = await YT.startDeviceLogin();
  deviceLogin = flow;
  flow.done
    .then(async (tokens) => {
      await Account.saveDevice(tokens);
      send('account:device', { state: 'ok' });
      signedIn();
    })
    .catch((err) => {
      console.warn('[konto] Code-Anmeldung:', err?.reason ?? err?.message ?? err);
      send('account:device', { state: err?.reason ?? 'error', message: err?.message ?? String(err) });
    })
    .finally(() => {
      if (deviceLogin === flow) deviceLogin = null;
    });
  return flow;
}

function deviceInfo(flow) {
  return { userCode: flow.userCode, verificationUrl: flow.verificationUrl, expiresAt: flow.expiresAt };
}

let profileLoading = false;
function loadAccountProfile() {
  if (profileLoading || !Account.loggedIn()) return;
  profileLoading = true;
  YT.accountProfile()
    .then((p) => {
      if (p) Account.setProfile(p.name, p.photo);
      send('account', Account.status());
    })
    .catch((e) => console.warn('[konto] Profil', e?.message ?? e))
    .finally(() => {
      profileLoading = false;
    });
}

// ------------------------------------------------------------------ Abos

/** Abos aus dem YouTube-Konto übernehmen (soweit YouTube die Liste herausgibt). */
function syncAccountSubscriptions() {
  if (!Account.loggedIn()) return;
  YT.accountSubscriptions()
    .then((list) => {
      if (list && store.mergeSubscriptions(list)) send('subs', store.subscriptions);
    })
    .catch((e) => console.warn('[abos]', e?.message ?? e));
}

/** Abonnieren / Abo beenden: auf diesem PC und – angemeldet – auch bei YouTube. */
async function setSubscribed(channel, on) {
  const c = sanitizeChannel(channel);
  let synced = false;
  let error = null;
  if (Account.loggedIn()) {
    try {
      await YT.accountSubscribe(c.id, on);
      synced = true;
    } catch (e) {
      error = e?.message ?? String(e);
      console.warn('[abos]', error);
    }
  }
  store.setSubscribed(c, on);
  send('subs', store.subscriptions);
  return { subscribed: on, synced, error };
}

async function logout() {
  await Account.logout();
  YT.resetAccount();
  send('account', Account.status());
  return Account.status();
}

/** Zurück: voriges Video – oder, wenn es keins gibt, das laufende an den Anfang. */
function goBack(positionMs) {
  // Lädt es noch oder ging es nicht, steht in der Position nur die gemerkte Stelle: gleich zum vorigen
  const playing = !['loading', 'error'].includes(playback.status);
  if (!session.previous(playing ? positionMs : 0)) send('player:command', { type: 'seek', positionMs: 0 });
}

/** Titel/Dauer nachtragen, wenn das Handy nur die ID geschickt hat. */
function updateCurrentVideo(update) {
  if (!current || current.video.id !== update.id) return;
  // YouTube nennt auch hier den übersetzten Titel
  const video = { ...update, title: knownTitle(update.id) ?? update.title };
  current.video = video;
  const idx = session.index;
  if (session.items[idx]?.id === video.id) session.items[idx] = { ...session.items[idx], ...video };
  store.recordWatch(video);
  send('player:video', { token: current.token, video });
  server?.broadcast(queueMessage());
  broadcastState();
  updateTray();
}

function stopPlayback() {
  raids.watch(null);
  pendingRaid = null;
  saveProgress();
  loadToken++;
  streamAbort?.abort();
  streamAbort = null;
  current = null;
  playback = { ...idleState(), volume: playback.volume, muted: playback.muted, speed: playback.speed };
  send('player:stop', {});
  broadcastState();
  updateTray();
  setPowerBlock(false);
}

function saveProgress() {
  if (!current || current.video.isLive || !playback.durationMs) return;
  if (playback.positionMs > 0) store.updateProgress(current.video.id, playback.positionMs, playback.durationMs);
}

// ------------------------------------------------------------------ Bildschirme (vom Handy wählbar)

function displayList() {
  const primary = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((d, i) => ({
    id: d.id,
    name: d.label || `Bildschirm ${i + 1}`,
    primary: d.id === primary,
    width: d.size.width,
    height: d.size.height,
  }));
}

function currentDisplayId() {
  return win && !win.isDestroyed() ? screen.getDisplayMatching(win.getBounds()).id : null;
}

/** Fenster auf einen anderen Bildschirm schieben – Vollbild und maximiert bleiben erhalten. */
function moveToDisplay(id) {
  const target = screen.getAllDisplays().find((d) => d.id === id);
  if (!win || !target || currentDisplayId() === id) return;
  const wasFull = win.isFullScreen();
  const wasMax = win.isMaximized();
  const place = () => {
    if (win.isMaximized()) win.unmaximize();
    const area = target.workArea;
    const [w, h] = win.getSize();
    const width = Math.min(w, area.width);
    const height = Math.min(h, area.height);
    win.setBounds({ x: area.x + Math.round((area.width - width) / 2), y: area.y + Math.round((area.height - height) / 2), width, height });
    if (wasMax) win.maximize();
    if (wasFull) win.setFullScreen(true);
    showWindow();
    broadcastState();
    // Nach dem Umschalten in den Vollbildmodus stehen die Maße erst etwas später fest
    setTimeout(() => broadcastState(), 800);
  };
  if (wasFull) {
    // Erst aus dem Vollbild, sonst lässt sich das Fenster nicht verschieben
    win.once('leave-full-screen', () => setTimeout(place, 100));
    win.setFullScreen(false);
  } else {
    place();
  }
}

/** Vollbild ein/aus (ohne Angabe: umschalten). Beim Einschalten kommt das Video groß nach vorne. */
function setFullscreen(on) {
  if (!win) return;
  const next = typeof on === 'boolean' ? on : !win.isFullScreen();
  if (next) {
    showWindow();
    if (current) send('ui:watch', {});
  }
  win.setFullScreen(next);
}

function showForCast() {
  if (!win) return;
  if (store.settings.focusOnCast || !win.isVisible()) showWindow();
  if (store.settings.fullscreenOnCast) win.setFullScreen(true);
  send('ui:watch', {});
}

function setPowerBlock(on) {
  if (on && blockerId === null) blockerId = powerSaveBlocker.start('prevent-display-sleep');
  if (!on && blockerId !== null) {
    powerSaveBlocker.stop(blockerId);
    blockerId = null;
  }
}

/** Einreihen. Ist die Warteschlange zu Ende gelaufen, startet das Video gleich. Ergebnis wie [Session.add]. */
function addToQueue(video, next) {
  return session.add(video, { next, idle: playback.status === 'ended' });
}

// ------------------------------------------------------------------ Handy-Befehle

function onRemoteCommand(cmd, peer) {
  switch (cmd.type) {
    case 'play':
      session.play(cmd.video, { queue: cmd.queue, startMs: cmd.startMs });
      showForCast();
      toast(`${peer.name}: ${cmd.video.title || 'Video'}`);
      break;
    case 'add': {
      const how = addToQueue(cmd.video, cmd.next);
      if (how === 'started') showForCast();
      else if (how === 'full') server?.sendTo(peer.id, { type: 'notice', message: 'Die Warteschlange am PC ist voll' });
      else toast(cmd.next ? `Als Nächstes: ${cmd.video.title}` : `Zur Warteschlange hinzugefügt: ${cmd.video.title}`);
      break;
    }
    case 'jump':
      session.jump(cmd.index);
      break;
    case 'remove':
      session.remove(cmd.index);
      break;
    case 'clearQueue':
      session.clearUpcoming();
      break;
    case 'next':
      if (!session.next()) toast('Kein weiteres Video');
      break;
    case 'previous':
      goBack(playback.positionMs);
      break;
    case 'autoplay':
      session.setAutoplay(cmd.enabled);
      store.updateSettings({ autoplay: cmd.enabled });
      send('settings', store.settings);
      break;
    case 'stop':
      session.clear();
      break;
    case 'fullscreen':
      setFullscreen(cmd.on);
      break;
    case 'display':
      moveToDisplay(cmd.id);
      break;
    case 'twitchChat':
      if (current?.video?.platform === 'twitch' && current.video.isLive) send('player:command', cmd);
      else server?.sendTo(peer.id, { type: 'notice', message: 'Am PC läuft gerade kein Twitch-Live-Stream' });
      break;
    case 'power':
      powerFromPhone(cmd.action, peer);
      break;
    default:
      // pause, resume, toggle, seek, seekBy, volume, volumeBy, mute, speed → Player im Fenster
      send('player:command', cmd);
  }
}

/** PC neu starten oder herunterfahren – erzwungen, offene Programme werden ohne Nachfrage geschlossen. */
async function powerFromPhone(action, peer) {
  const restart = action === 'restart';
  if (!store.settings.remotePower) {
    server?.sendTo(peer.id, { type: 'notice', message: 'Am PC ist das in GX Tube abgeschaltet (Einstellungen → Handy darf den PC ausschalten)' });
    toast(`${peer.name} wollte den PC ${restart ? 'neu starten' : 'herunterfahren'} – in den Einstellungen abgeschaltet`);
    return;
  }
  if (powerPending) return;
  powerPending = true;
  toast(`${peer.name}: Der PC wird ${restart ? 'neu gestartet' : 'heruntergefahren'} …`);
  // Handys vorwarnen, damit sie den Abbruch der Verbindung einordnen können
  server?.broadcast({ type: 'power', action });
  saveProgress();
  store.saveLibraryNow();
  await new Promise((resolve) => setTimeout(resolve, 1000));
  try {
    await powerAction(action);
    // Nicht in den Infobereich ausweichen, sonst hält das Fenster das Ausschalten auf
    quitting = true;
  } catch (err) {
    powerPending = false;
    const message = `Der PC lässt sich nicht ${restart ? 'neu starten' : 'herunterfahren'}: ${err.message}`.slice(0, 300);
    toast(message);
    server?.broadcast({ type: 'notice', message });
  }
}

function queueMessage() {
  return { type: 'queue', ...session.snapshot() };
}

function stateMessage() {
  return {
    type: 'state',
    video: current?.video ?? null,
    status: current ? playback.status : 'idle',
    positionMs: Math.round(playback.positionMs),
    durationMs: Math.round(playback.durationMs),
    bufferedMs: Math.round(playback.bufferedMs),
    volume: playback.volume,
    muted: playback.muted,
    speed: playback.speed,
    isLive: Boolean(current?.video?.isLive),
    error: current?.error ?? null,
    segments: current?.segments ?? [],
    queueIndex: session.index,
    queueLength: session.items.length,
    hasNext: session.hasNext || (session.autoplay && Boolean(session.nextRelated())),
    hasPrevious: session.hasPrevious,
    autoplay: session.autoplay,
    // Fenster am PC: Vollbild und Bildschirm (zum Umschalten vom Handy)
    fullscreen: Boolean(win && !win.isDestroyed() && win.isFullScreen()),
    displayId: currentDisplayId(),
    displays: displayList(),
    // Twitch-Chat neben dem Live-Stream (null: gerade kein Twitch-Live-Stream)
    twitchChat: current?.video?.platform === 'twitch' && current.video.isLive ? chatVisible : null,
    // Darf das Handy den PC ausschalten? Startet GX Tube mit dem PC (wichtig nach dem Neustart)?
    power: store.settings.remotePower,
    autostart: store.settings.openAtLogin,
  };
}

let lastStateJson = '';
function broadcastState() {
  if (!server) return;
  const msg = stateMessage();
  const json = JSON.stringify(msg);
  if (json === lastStateJson) return;
  lastStateJson = json;
  server.broadcast(msg);
}

// ------------------------------------------------------------------ IPC (Fenster ↔ Hauptprozess)

function safeVideo(v) {
  try {
    return sanitizeVideo(v);
  } catch {
    return null;
  }
}

function appInfo() {
  return {
    name: store.settings.deviceName,
    version: app.getVersion(),
    port: server?.port ?? null,
    addresses: lanAddresses(),
    clients: server?.clients() ?? [],
    platform: process.platform,
    packaged: app.isPackaged,
  };
}

/** Videotitel als Dateiname: ohne Zeichen, die Windows nicht erlaubt. */
const fileTitle = (t) => String(t ?? '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80).replace(/[. ]+$/, '') || 'Standbild';

/** Standbild aus dem Player als PNG in den Bilder-Ordner (GX Tube) legen. */
async function saveFrame(png, title) {
  const data = Buffer.from(png instanceof Uint8Array || png instanceof ArrayBuffer ? png : []);
  if (data.length < 8 || data.length > 80 * 1024 * 1024 || data.readUInt32BE(0) !== 0x89504e47) throw new Error('kein Bild');
  const dir = path.join(app.getPath('pictures'), 'GX Tube');
  await fs.promises.mkdir(dir, { recursive: true });
  const stamp = new Date().toLocaleString('sv-SE').replace(' ', '_').replaceAll(':', '-');
  const file = path.join(dir, `${fileTitle(title)} ${stamp}.png`);
  await fs.promises.writeFile(file, data);
  return file;
}

function setupIpc() {
  ipcMain.handle('yt:search', async (_e, q, filters) => {
    store.addSearch(q);
    return YT.search(String(q).slice(0, 200), YT.searchFilters(filters && typeof filters === 'object' ? filters : {}));
  });
  ipcMain.handle('yt:searchMore', (_e, token) => YT.searchMore(String(token)));
  ipcMain.handle('yt:suggestions', (_e, q) => YT.suggestions(String(q).slice(0, 200)).catch(() => []));

  ipcMain.handle('app:info', () => appInfo());
  ipcMain.handle('settings:get', () => store.settings);
  ipcMain.handle('settings:set', (_e, patch) => {
    const before = store.settings;
    const s = store.updateSettings(patch);

    if (s.deviceName !== before.deviceName) {
      server?.setName(s.deviceName);
      updateTray();
    }
    if (s.autoplay !== session.autoplay) session.setAutoplay(s.autoplay);
    if (s.openAtLogin !== before.openAtLogin) applyLoginItem();
    if (s.twitchProxyUrl !== before.twitchProxyUrl || s.twitchProxyMode !== before.twitchProxyMode) setupMediaHeaders();
    send('app:info', appInfo());
    broadcastState();
    return s;
  });
  ipcMain.handle('library:get', () => ({ history: store.history.slice(0, 60).map(asStored), recommendations: store.unseen(store.recommendations).slice(0, 60), shorts: store.unseen(store.shortRecommendations).slice(0, 30), searchHistory: store.searchHistory, twitchSearchHistory: store.twitchSearchHistory, savedPlaylists: store.savedPlaylists }));
  // Seite "Verlauf": mehr Einträge als die Startseite braucht
  ipcMain.handle('library:history', () => store.history.slice(0, 300).map(asStored));
  ipcMain.handle('library:savePlaylist', (_e, playlist, on) => store.setPlaylistSaved(playlist, on === true));
  // "Später ansehen" – mit dem Stand aus dem Verlauf (wie weit gesehen)
  ipcMain.handle('library:watchLater', () => {
    const seen = new Map(store.history.map((h) => [h.video.id, h]));
    return store.watchLater.map(asStored).map((w) => ({ ...w, positionMs: seen.get(w.video.id)?.positionMs ?? 0, durationMs: seen.get(w.video.id)?.durationMs ?? 0 }));
  });
  ipcMain.handle('library:setWatchLater', (_e, video, on) => {
    const v = safeVideo(video);
    if (v) store.setWatchLater(v, on === true);
    return store.watchLater.map((w) => w.video.id);
  });
  ipcMain.handle('frame:save', (_e, png, title) => saveFrame(png, title));
  // Bild im Bild nach einer Werbepause wieder öffnen: Chromium erlaubt das nur nach einem Klick – der war vor der Pause
  ipcMain.handle('pip:enter', (e) =>
    e.sender.executeJavaScript("document.getElementById('video').requestPictureInPicture().then(() => true, () => false)", true),
  );
  ipcMain.handle('library:removeHistory', (_e, id) => {
    store.removeHistory(typeof id === 'string' ? id : null);
    return true;
  });
  ipcMain.handle('session:get', () => ({ ...session.snapshot(), current: current ? { token: current.token, video: current.video, stream: current.stream, segments: current.segments, error: current.error, startMs: current.startMs } : null }));

  ipcMain.on('session:play', (_e, video, queue, startMs) => {
    const v = safeVideo(video);
    if (!v) return;
    const list = Array.isArray(queue) ? queue.map(safeVideo).filter(Boolean) : null;
    // Startstelle (z. B. "Ganzen Stream ansehen" bei einem Clip)
    const start = Number.isFinite(startMs) && startMs > 0 ? Math.floor(startMs) : undefined;
    session.play(v, start != null ? { queue: list, startMs: start } : { queue: list });
  });
  ipcMain.on('session:add', (_e, video, next) => {
    const v = safeVideo(video);
    if (!v) return;
    const how = addToQueue(v, next === true);
    if (how === 'full') toast('Die Warteschlange ist voll');
    else if (how === 'queued') toast(next ? 'Wird als Nächstes abgespielt' : 'Zur Warteschlange hinzugefügt');
  });
  ipcMain.on('session:jump', (_e, i) => Number.isInteger(i) && session.jump(i));
  ipcMain.on('session:remove', (_e, i) => Number.isInteger(i) && session.remove(i));
  ipcMain.on('session:next', () => {
    if (!session.next()) toast('Kein weiteres Video');
  });
  ipcMain.on('session:previous', (_e, positionMs) => goBack(Number(positionMs) || 0));
  ipcMain.handle('session:extend', (_e, last, videos, shuffle) => session.extend(String(last), (Array.isArray(videos) ? videos : []).map(safeVideo).filter(Boolean), shuffle === true));
  ipcMain.on('session:clearUpcoming', () => session.clearUpcoming());
  ipcMain.on('session:stop', () => session.clear());
  ipcMain.on('session:retry', () => {
    if (current) loadVideo({ video: current.video, startMs: playback.positionMs || current.startMs });
  });

  ipcMain.on('player:report', (_e, report) => {
    if (!current || report?.token !== current.token) return;
    const prevStatus = playback.status;
    playback = {
      status: String(report.status),
      positionMs: Number(report.positionMs) || 0,
      durationMs: Number(report.durationMs) || playback.durationMs,
      bufferedMs: Number(report.bufferedMs) || 0,
      volume: Number.isFinite(report.volume) ? Math.round(report.volume) : playback.volume,
      muted: Boolean(report.muted),
      speed: Number(report.speed) || 1,
    };
    if (playback.volume !== store.settings.volume || playback.speed !== store.settings.speed) {
      store.settings.volume = playback.volume;
      store.settings.speed = playback.speed;
      store.saveSettings();
    }
    if (prevStatus !== playback.status) {
      setPowerBlock(playback.status === 'playing' || playback.status === 'buffering');
      if (playback.status === 'paused') saveProgress();
    }
    if (report.save) saveProgress();
    broadcastState();
  });
  // stay: der Schlaf-Timer steht auf "Ende des Videos" – kein nächstes Video
  ipcMain.on('player:ended', (_e, token, stay) => {
    if (!current || token !== current.token) return;
    saveProgress();
    if (current.video.durationSec > 0) store.updateProgress(current.video.id, current.video.durationSec * 1000, current.video.durationSec * 1000);
    if (stay === true || !session.ended()) {
      playback = { ...playback, status: 'ended' };
      broadcastState();
      setPowerBlock(false);
    }
  });
  // YouTube hat den Stream mitten im Video abgelehnt (oder die Adresse ist abgelaufen):
  // an derselben Stelle mit dem nächsten YouTube-Client weitermachen.
  ipcMain.on('player:failed', (_e, { token, positionMs, message, http, detail }) => {
    if (!current || token !== current.token) return;
    if (isTwitchVideo(current.video.id)) {
      // Twitch: einmal mit frischer Adresse (neue Sitzung) weitermachen, dann aufgeben
      const notes = [...(current.notes ?? []), `Twitch: im Player gescheitert (${String(detail || message || 'Fehler').slice(0, 160)})`];
      // Lief der Stream schon eine Weile, ist das ein neuer Abbruch – nicht der zweite Fehlversuch
      const ranLong = current.resolvedAt && Date.now() - current.resolvedAt > 10 * 60 * 1000;
      if (current.attempts < 1 || ranLong) {
        console.warn(`[twitch] im Player gescheitert (${detail ?? message}) – neu laden`);
        loadVideo({ video: current.video, startMs: Number(positionMs) || 0, fallback: true, notes, resetAttempts: Boolean(ranLong) });
        return;
      }
      current.error = 'Twitch hat den Stream abgebrochen.';
      playback = { ...playback, status: 'error' };
      setPowerBlock(false);
      send('player:error', { token, message: current.error, details: notes });
      broadcastState();
      return;
    }
    const used = current.stream?.client;
    // Für die Details: welcher Weg im Player gescheitert ist und warum
    const notes = [...(current.notes ?? []), `${used ?? 'Stream'}: im Player gescheitert (${String(detail || message || 'Fehler').slice(0, 160)})`];
    // Nach langer Pause sind die Adressen einfach abgelaufen – dann ist der Client nicht schuld
    const expired = current.resolvedAt && Date.now() - current.resolvedAt > 45 * 60 * 1000;
    const exclude = used && !expired ? [...current.exclude, used] : current.exclude;
    if (http && used && !expired) YT.reportClientFailure(used);
    const left = YT.clientsLeft(exclude);
    // Höchstens dreimal wechseln – viele Anfragen hintereinander lösen bei YouTube die Bot-Sperre aus
    // Abgelaufene Adressen (lange Pause) zählen nicht als Fehlversuch – sonst ließ sich ein Video
    // nach drei langen Pausen gar nicht mehr fortsetzen
    if (left > 0 && (current.attempts < 3 || expired)) {
      console.warn(`[stream] ${used ?? '?'} abgelehnt bei ${Math.round((Number(positionMs) || 0) / 1000)} s – nächster Client (${detail ?? message})`);
      loadVideo({ video: current.video, startMs: Number(positionMs) || 0, exclude, fallback: true, notes, resetAttempts: Boolean(expired) });
      return;
    }
    current.error = message || 'Wiedergabefehler';
    playback = { ...playback, status: 'error' };
    setPowerBlock(false);
    send('player:error', { token, message: current.error, details: notes });
    broadcastState();
  });

  ipcMain.on('player:stuck', (_e, { token }) => restartTwitch(token));

  ipcMain.on('window:fullscreen', (_e, on) => win?.setFullScreen(Boolean(on)));
  ipcMain.on('chat:visible', (_e, on) => {
    chatVisible = Boolean(on);
    broadcastState();
  });
  ipcMain.handle('window:isFullscreen', () => Boolean(win?.isFullScreen()));
  ipcMain.on('clients:kick', (_e, id) => server?.kick(Number(id)));
  ipcMain.handle('yt:channel', (_e, id, tab, sort) => YT.channel(String(id), tab == null ? null : String(tab), String(sort ?? 'newest')));
  ipcMain.handle('yt:playlist', (_e, id) => YT.playlist(String(id)));
  ipcMain.handle('yt:playlistMore', (_e, token) => YT.playlistMore(String(token)));
  ipcMain.handle('yt:comments', (_e, id, sort) => YT.comments(String(id), sort === 'NEWEST_FIRST' ? 'NEWEST_FIRST' : 'TOP_COMMENTS'));
  ipcMain.handle('yt:commentsMore', (_e, token) => YT.commentsMore(String(token)));
  ipcMain.handle('yt:commentReplies', (_e, token) => YT.commentReplies(String(token)));
  ipcMain.handle('yt:explore', (_e, kind) => YT.explore(String(kind)));
  ipcMain.handle('yt:captionText', (_e, id, track) =>
    YT.captionText(String(id), { url: String(track?.url ?? ''), lang: String(track?.lang ?? ''), auto: track?.auto === true }),
  );
  // Community-Dienste nur, wenn eingeschaltet (sonst geht keine Anfrage raus)
  ipcMain.handle('community:branding', (_e, ids) => (store.settings.dearrow ? Community.brandingFor(Array.isArray(ids) ? ids.map(String) : [], (u, i) => net.fetch(u, i)) : {}));
  // Titel im Original statt in YouTubes Übersetzung
  ipcMain.handle('yt:titles', (_e, ids) => originalTitles(Array.isArray(ids) ? ids.map(String) : [], (u, i) => net.fetch(u, i)));
  ipcMain.handle('community:votes', (_e, id) => (store.settings.returnDislike ? Community.votes(String(id), (u, i) => net.fetch(u, i)) : null));
  ipcMain.handle('yt:channelMore', (_e, token) => YT.channelMore(String(token)));
  ipcMain.handle('subs:list', () => store.subscriptions);
  ipcMain.handle('subs:set', (_e, channel, on) => setSubscribed(channel, on === true));
  ipcMain.handle('subs:feed', () => YT.subscriptionFeed(store.subscriptions));
  ipcMain.handle('subs:shorts', () => YT.subscriptionFeed(store.subscriptions, 30, { shorts: true }));
  ipcMain.handle('potoken:mint', (_e, binding) => YT.mintPoToken(String(binding)));
  ipcMain.handle('yt:sabrReload', (_e, id, client, reloadContext) =>
    YT.sabrReload(String(id), String(client), reloadContext && typeof reloadContext === 'object' ? reloadContext : null),
  );
  ipcMain.handle('tw:home', (_e, language) => TW.home({ language: String(language ?? '') }));
  ipcMain.handle('tw:streams', (_e, language) => TW.streams({ language: String(language ?? '') }));
  ipcMain.handle('tw:games', () => TW.games());
  ipcMain.handle('tw:moreStreams', (_e, language, cursor) => TW.moreStreams({ language: String(language ?? ''), cursor: String(cursor) }));
  ipcMain.handle('tw:category', (_e, name, language, cursor) => TW.category(String(name), { language: String(language ?? ''), cursor: typeof cursor === 'string' ? cursor : null }));
  ipcMain.handle('tw:search', (_e, q) => {
    store.addSearch(q, true);
    return TW.search(String(q).slice(0, 200));
  });
  ipcMain.handle('tw:searchChannels', (_e, q, cursor) => TW.searchChannels(String(q), String(cursor)));
  ipcMain.handle('tw:suggestions', (_e, q) => TW.suggestions(String(q).slice(0, 100)).catch(() => []));
  ipcMain.handle('tw:categoryClips', (_e, name, period, language) => TW.categoryClips(String(name), { period: String(period ?? ''), language: String(language ?? '') }));
  ipcMain.handle('tw:categoryVideos', (_e, name, language) => TW.categoryVideos(String(name), { language: String(language ?? '') }));
  ipcMain.handle('tw:channel', (_e, login) => TW.channel(String(login)));
  ipcMain.handle('tw:about', (_e, login) => TW.channelAbout(String(login)));
  ipcMain.handle('tw:preview', (_e, login) => (store.settings.twitchPreview === false ? null : TW.previewUrl(String(login))));
  ipcMain.handle('tw:channelMore', (_e, login, cursor, type) => TW.channelMore(String(login), String(cursor), String(type ?? 'all')));
  ipcMain.handle('tw:channelVideos', (_e, login, type) => TW.channelVideos(String(login), { type: String(type ?? 'all') }));
  ipcMain.handle('tw:channelClips', (_e, login, period) => TW.channelClips(String(login), { period: String(period ?? '') }));
  ipcMain.handle('tw:follows', () => store.twitchFollows);
  ipcMain.handle('tw:followed', () => twitchFollowed());
  ipcMain.handle('tw:favorites', () => store.twitchFavorites);
  ipcMain.handle('tw:favoritesLive', () => twitchFavoritesLive());
  ipcMain.handle('tw:setFavorite', (_e, channel, on) => setTwitchFavorite(channel, on === true));
  ipcMain.handle('tw:setFollow', (_e, channel, on) => setTwitchFollow(channel, on === true));
  ipcMain.handle('tw:syncFollows', () => syncTwitchFollows({ report: true }));
  ipcMain.handle('twitch:status', () => TwitchAccount.status());
  ipcMain.handle('twitch:loginStart', (_e, inWindow) => startTwitchLogin({ inWindow: inWindow === true }));
  ipcMain.on('twitch:loginCancel', () => {
    twitchLogin?.cancel();
    TwitchAccount.closeWindow();
  });
  ipcMain.handle('twitch:logout', () => twitchLogout());
  ipcMain.handle('twitch:chatAuth', async () => {
    await ensureTwitchToken();
    return TwitchAccount.chatAuth();
  });
  // Clips, Chat-Extras (Abzeichen, Profilkarte, Chat-Wiedergabe) und /-Befehle
  ipcMain.handle('tw:badges', (_e, login) => TwChat.badges(String(login)).catch(() => ({})));
  ipcMain.handle('tw:chatUser', (_e, login, channel) => TwChat.chatUser(String(login), String(channel ?? '')));
  ipcMain.handle('tw:replay', (_e, vod, offset, cursor) => TwChat.replay(String(vod), { offset: Number(offset) || 0, cursor: typeof cursor === 'string' ? cursor : null }));
  ipcMain.handle('tw:emotes', async (_e, room) => {
    if (!TwitchAccount.loggedIn() || !/^\d{1,15}$/.test(String(room))) return {};
    await ensureTwitchToken();
    return TwChat.usableEmotes(String(room), { userId: TwitchAccount.status().userId, scopes: TwitchAccount.currentTokens()?.scopes ?? [] }).catch(() => ({}));
  });
  ipcMain.handle('tw:chatCommand', (_e, name, args, ctx) => twitchChatAction(() => TwChat.runCommand(String(name), String(args ?? ''), chatContext(ctx))));
  ipcMain.handle('tw:chatDelete', (_e, id, ctx) => twitchChatAction(() => TwChat.deleteMessage(String(id), chatContext(ctx)).then(() => null)));
  ipcMain.handle('tw:proxyFetch', (_e, req) => {
    if (store.settings.twitchProxyMode === 'off') return { ok: false, status: 0, body: '', error: 'Proxy ist ausgeschaltet' };
    const r = req && typeof req === 'object' ? req : {};
    // nur Proxys aus den Einstellungen: sonst baute der Hauptprozess Verbindungen zu beliebigen host:port auf
    if (!isConfiguredHttpProxy(r.proxy, store.settings.twitchProxyUrl)) return { ok: false, status: 0, body: '', error: 'Proxy steht nicht in den Einstellungen' };
    return twitchProxyFetch(r);
  });
  ipcMain.handle('account:status', () => Account.status());
  ipcMain.handle('account:login', () => login());
  ipcMain.handle('account:logout', () => logout());
  ipcMain.handle('account:deviceStart', () => startDeviceLogin());
  ipcMain.on('account:deviceCancel', () => deviceLogin?.cancel());
  ipcMain.handle('update:status', () => updateStatus());
  ipcMain.handle('update:check', () => checkForUpdates(true));
  ipcMain.handle('update:install', () => installUpdate());
  ipcMain.on('open:external', (_e, url) => {
    // Auch Links aus Beschreibungen und Kommentaren – aber nur Webseiten (http/https), im Standard-Browser
    if (typeof url !== 'string' || url.length > 2000) return;
    try {
      const u = new URL(url);
      if (u.protocol === 'https:' || u.protocol === 'http:') shell.openExternal(u.toString());
    } catch {
      // keine gültige Adresse
    }
  });
}
