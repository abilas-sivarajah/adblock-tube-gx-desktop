// Oberfläche von GX Tube Desktop: Startseite, Suche, Player, Warteschlange, Einstellungen.

import { Player } from './player.js';
import { hydrateIcons, icon, setIcon } from './icons.js';
import { count, duration, durationMs, el, qualityLabel, relativeTime, speedLabel, variantLabel } from './format.js';
import * as Twitch from './twitch-ui.js';
import { TwitchChat, fragments as fragmentsOf, replayStep, thirdPartyEmotes } from './twitch-chat.js';
import { COMMANDS, allowed, commandSuggestions, findCommand, parseCommand } from './chat-commands.js';
import { AdCover } from './ad-cover.js';
import { stopPreview } from './live-preview.js';
import { showLoading, skeletons } from './skeleton.js';
import { SLEEP_MINUTES, SleepTimer } from './sleep-timer.js';
import { chapterAt, createBrandingLoader, startFromUrl, storyboardFrame, textParts, videoIdFromUrl } from './yt-extras.js';

const gx = window.gx;
const $ = (id) => document.getElementById(id);

const state = {
  platform: 'youtube', // youtube | twitch (Umschalter oben links)
  view: 'home',
  watch: 'hidden', // hidden | full | mini
  token: null,
  video: null,
  details: null,
  segments: [],
  queue: { items: [], index: -1, autoplay: true },
  clients: [],
  info: null,
  settings: null,
  fullscreen: false,
  error: null,
  errorSignIn: false,
  account: { loggedIn: false },
  subs: [], // abonnierte Kanäle { id, name, thumbnail }
  later: new Set(), // Video-IDs unter "Später ansehen"
  channel: null, // offene Kanalseite { id, data, next, loading }
  prevView: 'home',
  search: { query: '', next: null, loading: false },
  searchFilters: { type: 'all', upload_date: 'all', duration: 'all', prioritize: 'relevance', features: [] },
  playlist: null, // offene Playlist { id, data, items, next, loading }
  sponsor: null, // SponsorBlock-Extras des Videos { highlight, full, chapters }
  comments: null, // { videoId, sort, items, next, count, loading, error }
  votes: null, // Return YouTube Dislike { videoId, likes, dislikes }
  captionTracks: [], // Untertitel des Videos (aus dem Stream)
};

const video = $('video');
const isTwitch = (v) => typeof v?.id === 'string' && v.id.startsWith('twitch');
const twitchLive = (v) => isTwitch(v) && v.id.startsWith('twitch:');
const twitchVod = (v) => isTwitch(v) && v.id.startsWith('twitch-vod:');
const player = new Player(video, {
  onStatus: (s) => renderStatus(s),
  onSkip: (seg) => {
    if (seg.ad) toast('Eingefügte Werbung übersprungen');
    else if (seg.muted) toast(`${seg.label}: stumm geschaltet`);
    else toast(`${seg.label} übersprungen`, { action: 'Rückgängig', run: () => player.undoSkip() });
  },
  onTracks: () => renderQualityButton(),
  onStalled: (info) => {
    logAdEvent({ event: 'haengt', ...info }); // ins Protokoll: ohne das war ein Dauer-Ladekreis dort nicht zu sehen
    if (!info?.weiter) notifyAdBlock({ event: 'stalled' });
  },
  onAhead: (ms) => notifyAdBlock({ event: 'ahead', ms }),
  isCovered: (uri) => ad.cover.segments.has(uri),
  stayAtEnd: () => {
    const stop = sleep.takeEnd();
    if (stop) toast('Schlaf-Timer: kein weiteres Video');
    return stop;
  },
});

const sleep = new SleepTimer({
  onWarn: () => toast('Schlaf-Timer: noch 1 Minute', { action: '+15 Min.', run: () => sleep.start(15) }),
  onFire: () => {
    player.pause();
    toast('Schlaf-Timer: Wiedergabe angehalten');
  },
});

// DeArrow: Titel/Vorschaubilder ohne Clickbait – Karten melden ihre Video-IDs, abgefragt wird gebündelt
const branding = createBrandingLoader((ids) => gx.branding(ids));

// Titel im Original: YouTube schickt sie in Listen auf Deutsch übersetzt
const originals = createBrandingLoader((ids) => gx.titles(ids), { partial: true });

// Erst fragen, wenn die Kachel in die Nähe des Bildschirms kommt – eine Warteschlange hat bis zu 500 Einträge
const whenNear = new WeakMap();
const nearObserver = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      nearObserver.unobserve(e.target);
      whenNear.get(e.target)?.();
      whenNear.delete(e.target);
    }
  },
  { rootMargin: '600px' },
);

/** Titel der Kachel im Original, mit DeArrow (falls eingeschaltet) dessen Titel und Vorschaubild. */
function applyBranding(v, titleEl, img = null) {
  const show = () => {
    const original = originalTitle(v);
    const shown = displayTitle(v);
    titleEl.textContent = shown || 'Video';
    titleEl.title = shown === original ? shown : `Original: ${original}`;
  };
  show();
  if (!v?.id || isTwitch(v)) return;
  whenNear.set(titleEl, () => originals.get(v.id, show));
  nearObserver.observe(titleEl);
  if (!state.settings?.dearrow) return;
  branding.get(v.id, (b) => {
    if (b.title) show();
    if (b.thumbnail && img) {
      const original = img.src;
      img.addEventListener('error', () => {
        if (img.src !== original) img.src = original;
      }, { once: true });
      img.src = b.thumbnail;
    }
  });
}

/** Titel, wie ihn der Kanal geschrieben hat – solange der nicht da ist, der aus der Liste. */
const originalTitle = (v) => (v?.id && !isTwitch(v) ? originals.peek(v.id) : null) || v?.title || '';
/** Titel eines Videos – mit DeArrow, falls schon bekannt. */
const displayTitle = (v) => (state.settings?.dearrow && v?.id ? branding.peek(v.id)?.title : null) || originalTitle(v);

/** Marke unten rechts auf dem Bild: LIVE, Demnächst oder die Länge. */
function lengthBadge(v) {
  if (v.isLive) return el('span', 'duration live', 'LIVE');
  if (v.isUpcoming) return el('span', 'duration', 'Demnächst');
  return v.durationSec > 0 ? el('span', 'duration', duration(v.durationSec)) : null;
}

// ------------------------------------------------------------------ Start

async function boot() {
  hydrateIcons();
  // Abos gleich mitladen: Seitenleiste und Startseite brauchen sie schon beim ersten Zeichnen
  const [settings, info, session, subs, later] = await Promise.all([gx.settings(), gx.info(), gx.session(), gx.subscriptions(), gx.watchLater()]);
  state.subs = subs;
  state.later = new Set(later.map((w) => w.video.id));
  state.settings = settings;
  state.platform = settings.platform === 'twitch' ? 'twitch' : 'youtube';
  state.info = info;
  state.clients = info.clients;
  state.queue = session;
  await Twitch.init({ state, toast, showView, setWatch, openMenu, closeMenu, cleanError, mayLoadMore, retryMore, fillMore, onTwitchAccount: () => onTwitchAccount() });
  await player.init({ volume: settings.volume, speed: settings.speed });
  $('volumeSlider').value = String(settings.volume);
  state.fullscreen = await gx.isFullscreen();

  document.body.classList.toggle('fullscreen', state.fullscreen);
  bindTopbar();
  bindWatch();
  bindKeys();
  bindNav();
  bindGuide();
  bindPages();
  for (const row of document.querySelectorAll('.row-scroll')) rowArrows(row);
  bindEvents();
  bindChat();
  bindAdBlock();
  syncAdBlock(settings);
  applyTheater();
  applyChatWidth();

  renderCastButton();
  renderPlatform();
  if (state.platform === 'twitch') showView('home', { record: false });
  else renderHome();
  // Verlauf der Ansichten beginnt mit der Startseite (Maustasten Zurück/Vorwärts)
  nav.stack = [{ view: state.view }];
  nav.index = 0;
  renderVolume();
  state.update = await gx.updateStatus();
  renderUpdate();
  state.account = await gx.accountStatus();
  $('btnSignIn').addEventListener('click', () => signIn());
  $('btnSignInWindow').addEventListener('click', () => windowSignIn());
  $('signInDialog').addEventListener('click', (e) => {
    if (e.target === $('signInDialog')) closeSignInDialog();
  });
  $('btnUpdate').addEventListener('click', () => gx.installUpdate());
  renderFullscreenButton();
  // Läuft schon etwas (Fenster neu geladen, oder das Handy hat beim Starten ein Video geschickt)? Frisch nachfragen:
  // Was seit dem ersten Abruf oben kam, hat bis bindEvents() niemand gehört
  const now = await gx.session();
  state.queue = now;
  $('autoplayToggle').checked = now.autoplay;
  if (now.current && now.current.token !== state.token) {
    onLoading({ token: now.current.token, video: now.current.video });
    if (now.current.stream) onSource({ token: now.current.token, video: now.current.video, stream: now.current.stream, startMs: now.current.startMs, maxQuality: settings.maxQuality });
    if (now.current.segments) onSegments({ token: now.current.token, segments: now.current.segments });
  }
}

let onlineAt = 0; // seit wann das Netz wieder da ist
let errorWithoutNet = null; // { token, at }: dieses Video ließ sich nur mangels Netz nicht laden

function retryAfterNet(ms) {
  const failed = errorWithoutNet;
  if (!failed) return;
  setTimeout(() => {
    if (errorWithoutNet !== failed || failed.token !== state.token || $('errorBox').hidden) return;
    errorWithoutNet = null;
    // Lange her und das Fenster ist zu: nicht plötzlich losspielen
    if (document.hidden && Date.now() - failed.at > 10 * 60_000) return;
    gx.retry();
  }, ms);
}

function bindEvents() {
  gx.onLoading(onLoading);
  gx.onSource(onSource);
  gx.onError(({ token, message, details, signIn, signInWindow, twitchSignIn, offline, channelLogin }) => {
    if (token !== state.token) return;
    state.error = message;
    state.errorDetails = Array.isArray(details) ? details : [];
    state.errorSignIn = Boolean(signIn);
    state.errorSignInWindow = Boolean(signInWindow);
    state.errorTwitch = { signIn: Boolean(twitchSignIn), channel: offline && channelLogin ? channelLogin : null };
    renderStatus('error');
    // Ohne Netz geöffnet: sobald es (wieder) da ist, von selbst nochmal – nicht bei einer echten Absage
    errorWithoutNet = !offline && !signIn && !twitchSignIn && (!navigator.onLine || Date.now() - onlineAt < 15_000) ? { token, at: Date.now() } : null;
    if (navigator.onLine) retryAfterNet(3000);
  });
  window.addEventListener('offline', () => {
    if (state.token) toast('Keine Internetverbindung – es geht von selbst weiter, sobald sie wieder da ist');
  });
  window.addEventListener('online', () => {
    onlineAt = Date.now();
    player.online();
    retryAfterNet(1500);
  });
  gx.onVideo(({ token, video: v }) => {
    if (token !== state.token) return;
    state.video = v;
    renderTitle();
  });
  gx.onDetails(({ token, details }) => {
    if (token !== state.token) return;
    state.details = details;
    renderRelated();
    renderTitle();
    renderChapters();
    loadVotes();
    renderInfo();
  });
  gx.onSegments(onSegments);
  gx.onStop(() => {
    state.token = null;
    state.video = null;
    state.details = null;
    player.stop();
    stopChat();
    resetAdOverlay();
    toggleStats(false);
    document.body.classList.remove('tw-watching');
    setWatch('hidden');
    if (state.view === 'home') renderHome();
  });
  gx.onCommand(onCommand);
  gx.onQueue((q) => {
    state.queue = q;
    $('autoplayToggle').checked = q.autoplay;
    renderQueue();
  });
  gx.onClients((list) => {
    state.clients = list;
    renderCastButton();
    renderHero();
    renderCastChip();
    if (!$('castPopover').hidden) renderCastPopover();
  });
  gx.onInfo((info) => {
    state.info = info;
    renderHero();
  });
  gx.onSettings((s) => {
    state.settings = s;
    syncAdBlock(s);
    renderGuide();
    if (state.view === 'settings') renderSettings();
  });
  gx.onToast(toast);
  gx.onTwitchRaid(onTwitchRaid);
  gx.onFullscreen((on) => {
    state.fullscreen = on;
    document.body.classList.toggle('fullscreen', on);
    renderFullscreenButton();
    updateAmbient();
  });
  gx.onShowWatch(() => setWatch('full'));
  gx.onUpdateStatus((u) => {
    state.update = u;
    renderUpdate();
  });
  gx.onAccount((a) => {
    state.account = a;
    renderAccount();
  });
  gx.onDeviceLogin(onDeviceLogin);
  gx.onSubs((list) => {
    state.subs = list;
    renderSubButtons();
    renderGuide();
    if (state.view === 'home') renderSubsShelf();
    if (state.view === 'subs') renderSubsPage();
  });
}

function onLoading({ token, video: v }) {
  const changed = state.video?.id !== v.id;
  state.token = token;
  state.video = v;
  state.details = null;
  state.error = null;
  state.errorDetails = [];
  state.errorSignIn = false;
  state.errorSignInWindow = false;
  state.stream = null;
  state.segments = [];
  state.errorTwitch = null;
  state.ads = 0;
  state.adsSpoofed = 0;
  state.sponsor = null;
  state.comments = null;
  state.votes = null;
  state.captionTracks = [];
  // Die Endlosschleife gilt nur für das Video, bei dem sie eingeschaltet wurde (sonst endet auch der nächste Film nie)
  if (changed) video.loop = false;
  player.prepare(token);
  // Twitch: Seite wie twitch.tv (Chat rechts, Seitenleiste bleibt) – YouTube: zwei Spalten
  document.body.classList.toggle('tw-watching', isTwitch(v));
  $('view-watch').classList.toggle('tw', isTwitch(v));
  relatedFilter = 'all';
  twAbout = null;
  resetAmbient();
  if (changed) {
    $('watchScroll').scrollTop = 0;
    descOpen = false;
  }
  if (state.watch === 'hidden') setWatch('full');
  else renderMiniInfo();
  $('coverImg').src = v.thumbnail || (isTwitch(v) ? '' : `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`);
  resetAdOverlay();
  renderTwitchControls();
  if (twitchLive(v)) startChat(v.channelLogin || v.id.slice(7));
  else if (twitchVod(v)) startReplay(v.id.slice(11), v.channelLogin ?? null);
  else stopChat();
  renderTitle();
  renderSegments();
  renderChapters();
  renderCaptionsButton();
  renderQueue();
  renderRelated();
  renderInfo();
  renderStatus('loading');
  updateMediaSession();
}

let lastDegradedHint = 0;

function onSource({ token, stream, startMs, maxQuality, restart = false }) {
  if (token !== state.token) return;
  if (restart) resetAdOverlay(); // neue Sitzung: was der Werbeblocker zur alten gemeldet hat, gilt nicht mehr
  state.stream = stream;
  if (stream?.kind === 'twitch') {
    notifyAdBlock({ event: 'viewer', headers: stream.viewer ?? {}, vod: !stream.isLive });
    syncAdBlock(state.settings);
  }
  state.captionTracks = stream?.kind === 'twitch' || stream?.isLive ? [] : (stream?.captions ?? []).map((t, i) => ({ ...t, key: `${t.lang}:${t.auto ? 'auto' : 'manuell'}:${i}` }));
  player.load({ token, stream, startMs, maxQuality }).then(() => {
    autoCaptions(token);
    // Kommentare erst, wenn das Video läuft (es geht vor)
    if (token === state.token) maybeLoadComments();
  });
  renderQualityButton();
  renderCaptionsButton();
  renderChapters();
  // YouTube sperrt gerade die höheren Qualitäten – Bescheid sagen (nicht bei jedem Video)
  if (stream?.degraded && Date.now() - lastDegradedHint > 10 * 60 * 1000) {
    lastDegradedHint = Date.now();
    toast(`YouTube gibt gerade nur ${qualityLabel(stream.maxHeight)} frei` + (stream.signIn && !state.account?.loggedIn ? ' – mit Google anmelden hilft meist (Qualität-Menü)' : ''));
  }
}

function onSegments({ token, segments, highlight = null, full = null, chapters = [] }) {
  if (token !== state.token) return;
  state.segments = segments ?? [];
  state.sponsor = { highlight, full, chapters: Array.isArray(chapters) ? chapters : [] };
  player.setSegments(state.segments);
  renderSegments();
  renderChapters();
  renderInfo();
}

/** Befehle vom Handy (oder Tray) an den Player. */
function onCommand(cmd) {
  switch (cmd.type) {
    case 'pause': player.pause(); break;
    case 'resume': player.play(); break;
    case 'toggle': player.togglePlay(); flash(video.paused ? 'pause' : 'play'); break;
    case 'seek': player.seek(cmd.positionMs); break;
    case 'seekBy': player.seekBy(cmd.deltaMs); break;
    case 'volume': player.setVolume(cmd.value); showVolumeHint(); break;
    case 'volumeBy': player.volumeBy(cmd.delta); showVolumeHint(); break;
    case 'mute': player.setMuted(cmd.muted); break;
    case 'speed': player.setSpeed(cmd.value); break;
    case 'twitchChat': toggleChat(cmd.on ?? undefined); break;
    default: break;
  }
  showControls();
}

// ------------------------------------------------------------------ Kopfzeile, Suche

function bindTopbar() {
  $('btnHome').addEventListener('click', () => showView('home'));
  for (const b of $('platformSwitch').querySelectorAll('button')) b.addEventListener('click', () => setPlatform(b.dataset.platform));
  $('btnSettings').addEventListener('click', () => showView('settings'));
  $('btnCast').addEventListener('click', (e) => {
    e.stopPropagation();
    const pop = $('castPopover');
    pop.hidden = !pop.hidden;
    if (!pop.hidden) renderCastPopover();
  });
  document.addEventListener('click', (e) => {
    if (!$('castPopover').contains(e.target)) $('castPopover').hidden = true;
    if (!$('searchForm').contains(e.target)) $('suggestions').hidden = true;
    if (!$('menu').contains(e.target)) closeMenu();
  });

  const input = $('searchInput');
  let suggestTimer = null;
  let suggestSeq = 0;
  let active = -1;
  let recent = []; // Suchverlauf, beim Fokussieren aufgefrischt
  input.addEventListener('input', () => {
    clearTimeout(suggestTimer);
    active = -1;
    const q = input.value;
    const seq = ++suggestSeq;
    suggestTimer = setTimeout(async () => {
      let entries = [];
      if (q.trim() && state.platform === 'twitch') {
        // Wie auf twitch.tv: passende frühere Suchen, dann Kanäle, Kategorien und Suchbegriffe
        const needle = q.trim().toLowerCase();
        const mine = recent.filter((h) => h.toLowerCase().includes(needle)).slice(0, 3);
        const remote = await Twitch.suggestions(q).catch(() => []);
        entries = [...textEntries(mine, true), ...remote.filter((s) => s.run || !mine.some((h) => h.toLowerCase() === s.q.toLowerCase()))];
      } else if (q.trim()) {
        entries = textEntries(await gx.suggestions(q));
      }
      // Inzwischen gesucht oder weitergetippt? Dann nicht mehr anzeigen.
      if (seq !== suggestSeq || input.value !== q || document.activeElement !== input) return;
      active = -1;
      showSuggestions(entries);
    }, 150);
  });
  input.addEventListener('focus', async () => {
    const lib = await gx.library();
    // YouTube und Twitch haben getrennte Suchverläufe
    recent = (state.platform === 'twitch' ? lib.twitchSearchHistory : lib.searchHistory) ?? [];
    if (!input.value.trim() && document.activeElement === input) {
      active = -1;
      showSuggestions(textEntries(recent.slice(0, 10), true));
    }
  });
  input.addEventListener('keydown', (e) => {
    const items = [...$('suggestions').querySelectorAll('li')];
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!items.length || $('suggestions').hidden) return;
      e.preventDefault();
      // Noch nichts gewählt: „hoch“ beginnt beim letzten Eintrag
      if (active < 0 && e.key === 'ArrowUp') active = 0;
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items.forEach((li, i) => li.classList.toggle('active', i === active));
      input.value = items[active].dataset.q;
    } else if (e.key === 'Escape') {
      $('suggestions').hidden = true;
      input.blur();
    }
  });
  $('searchForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = input.value.trim();
    if (!q) return;
    clearTimeout(suggestTimer);
    suggestSeq++;
    // Mit den Pfeiltasten einen Kanal oder eine Kategorie gewählt? Dann direkt dorthin.
    const picked = $('suggestions').hidden || active < 0 ? null : $('suggestions').querySelectorAll('li')[active];
    const run = picked && suggestionActions.get(picked);
    $('suggestions').hidden = true;
    input.blur();
    if (run) run();
    else runSearch(q);
  });
  $('view-search').addEventListener('scroll', (e) => nearEnd(e.currentTarget) && loadMoreSearch());
  $('view-channel').addEventListener('scroll', (e) => nearEnd(e.currentTarget) && loadMoreChannel());
  $('view-playlist').addEventListener('scroll', (e) => nearEnd(e.currentTarget) && loadMorePlaylist());
}

// ------------------------------------------------------------------ Weiterblättern (Suche, Kanal, Playlist, Twitch)
// Eine Liste: { next: Marke der nächsten Seite, loading, fails, retryAt, filled }

const nearEnd = (v) => v.scrollTop + v.clientHeight > v.scrollHeight - 800;

/** Gibt es eine nächste Seite, und darf sie jetzt geladen werden? */
const mayLoadMore = (list) => Boolean(list?.next) && !list.loading && !(list.retryAt > Date.now());

/**
 * Nachladen ist gescheitert (Netz weg): Die nächste Seite bleibt gemerkt. Weiter geht es erst nach einer kurzen,
 * wachsenden Pause – sonst käme beim Scrollen ohne Netz eine Anfrage nach der anderen.
 */
function retryMore(list, viewId, load) {
  list.fails = (list.fails ?? 0) + 1;
  const wait = Math.min(30_000, 3000 * 2 ** (list.fails - 1));
  list.retryAt = Date.now() + wait;
  setTimeout(() => {
    if ($(viewId).classList.contains('active') && nearEnd($(viewId))) load();
  }, wait + 50);
}

/**
 * Passt alles ins Fenster (großer Bildschirm, wenige Treffer), gibt es nichts zu scrollen und die nächste Seite käme nie:
 * dann gleich nachladen – höchstens dreimal je Liste.
 */
function fillMore(list, viewId, load) {
  list.fails = 0;
  const v = $(viewId);
  if (!v.classList.contains('active') || !mayLoadMore(list) || v.scrollHeight > v.clientHeight + 40) return;
  list.filled = (list.filled ?? 0) + 1;
  if (list.filled <= 3) load();
}

/** Einfache Vorschläge (Text, Suchverlauf) für showSuggestions(). */
function textEntries(list, history = false) {
  return list.map((q) => ({ q, content: [icon(history ? 'history' : 'search'), el('span', 'sug-text', q)] }));
}

// Vorschlag → eigene Aktion (Twitch: Kanal oder Kategorie öffnen); ohne Eintrag wird gesucht
const suggestionActions = new WeakMap();

/** Liste unter dem Suchfeld. entries: { q, content: Node[], run? } – [q] landet beim Durchblättern im Feld. */
function showSuggestions(entries) {
  const ul = $('suggestions');
  ul.replaceChildren();
  for (const s of entries) {
    const li = el('li');
    li.dataset.q = s.q;
    li.append(...s.content);
    if (s.run) suggestionActions.set(li, s.run);
    li.addEventListener('mousedown', (e) => {
      e.preventDefault();
      ul.hidden = true;
      if (s.run) {
        $('searchInput').blur();
        s.run();
        return;
      }
      $('searchInput').value = s.q;
      runSearch(s.q);
    });
    ul.append(li);
  }
  ul.hidden = entries.length === 0;
}

// Suchfilter wie auf youtube.com (der erste Wert ist jeweils "egal")
const SEARCH_FILTER_OPTIONS = {
  type: [['all', 'Alles'], ['video', 'Videos'], ['shorts', 'Shorts'], ['channel', 'Kanäle'], ['playlist', 'Playlists']],
  upload_date: [['all', 'Jederzeit'], ['today', 'Heute'], ['week', 'Diese Woche'], ['month', 'Diesen Monat'], ['year', 'Dieses Jahr']],
  duration: [['all', 'Jede Länge'], ['under_three_mins', 'Unter 3 Minuten'], ['three_to_twenty_mins', '3–20 Minuten'], ['over_twenty_mins', 'Über 20 Minuten']],
  prioritize: [['relevance', 'Nach Relevanz'], ['popularity', 'Nach Beliebtheit']],
};
// Merkmale: mehrere gleichzeitig, nur für Videos (wie auf youtube.com)
const SEARCH_FEATURES = [['live', 'Live'], ['4k', '4K'], ['hd', 'HD'], ['hdr', 'HDR'], ['subtitles', 'Untertitel'], ['creative_commons', 'Creative Commons']];

function renderSearchFilters() {
  const box = $('searchFilters');
  const f = state.searchFilters;
  const chips = el('div', 'tw-chips search-type');
  for (const [value, label] of SEARCH_FILTER_OPTIONS.type) {
    if (value === 'shorts' && !showShorts() && f.type !== 'shorts') continue;
    const b = el('button', 'tw-chip' + (f.type === value ? ' active' : ''), label);
    b.addEventListener('click', () => setSearchFilter('type', value));
    chips.append(b);
  }
  const selects = ['upload_date', 'duration', 'prioritize'].map((key) => {
    const sel = el('select', 'search-select' + (f[key] !== SEARCH_FILTER_OPTIONS[key][0][0] ? ' active' : ''));
    sel.title = { upload_date: 'Upload-Datum', duration: 'Länge', prioritize: 'Sortierung' }[key];
    for (const [value, label] of SEARCH_FILTER_OPTIONS[key]) {
      const o = el('option', null, label);
      o.value = value;
      o.selected = f[key] === value;
      sel.append(o);
    }
    sel.addEventListener('change', () => setSearchFilter(key, sel.value));
    return sel;
  });
  const parts = [chips, ...selects];
  if (f.type === 'all' || f.type === 'video') {
    const features = el('div', 'tw-chips search-features');
    features.setAttribute('role', 'group');
    features.setAttribute('aria-label', 'Merkmale');
    for (const [value, label] of SEARCH_FEATURES) {
      const on = f.features.includes(value);
      const b = el('button', 'tw-chip feature' + (on ? ' active' : ''), label);
      b.setAttribute('aria-pressed', String(on));
      b.addEventListener('click', () => setSearchFilter('features', on ? f.features.filter((x) => x !== value) : [...f.features, value]));
      features.append(b);
    }
    parts.push(features);
  }
  box.replaceChildren(...parts);
}

function setSearchFilter(key, value) {
  state.searchFilters = { ...state.searchFilters, [key]: value };
  if (state.search.query) runSearch(state.search.query);
  else renderSearchFilters();
}

async function runSearch(q) {
  if (state.platform === 'twitch') return Twitch.search(q);
  showView('search');
  // Jede Suche hat ihr eigenes Objekt: Antworten einer älteren (auch mit demselben Text) erkennt man daran
  const s = (state.search = { query: q, next: null, loading: true });
  renderSearchFilters();
  const grid = $('searchGrid');
  grid.replaceChildren();
  const filters = state.searchFilters;
  showLoading($('searchStatus'), filters.type === 'shorts' ? 'short' : 'card', 12);
  $('view-search').scrollTop = 0;
  try {
    const res = await gx.search(q, filters);
    if (state.search !== s) return;
    appendResults(res.items);
    s.next = res.next;
    $('searchStatus').textContent = res.items.length ? '' : 'Keine Ergebnisse';
  } catch (err) {
    if (state.search === s) $('searchStatus').textContent = 'Suche fehlgeschlagen: ' + cleanError(err);
  } finally {
    s.loading = false;
  }
  if (state.search === s) fillMore(s, 'view-search', loadMoreSearch);
}

async function loadMoreSearch() {
  const s = state.search;
  if (!mayLoadMore(s)) return;
  s.loading = true;
  let failed = false;
  try {
    const res = await gx.searchMore(s.next);
    if (state.search !== s) return;
    appendResults(res.items);
    s.next = res.next;
  } catch {
    failed = true;
  } finally {
    s.loading = false;
  }
  if (state.search !== s) return;
  if (failed) retryMore(s, 'view-search', loadMoreSearch);
  else fillMore(s, 'view-search', loadMoreSearch);
}

function appendResults(items) {
  const grid = $('searchGrid');
  // Typ "Shorts": alles als hohe Kacheln im Raster
  if (state.searchFilters.type === 'shorts') {
    grid.classList.add('shorts-grid');
    grid.append(...items.filter((i) => i.kind === 'video').map((v) => videoCard({ ...v, isShort: true })));
    return;
  }
  grid.classList.remove('shorts-grid');
  // Shorts einer Seite als eine Reihe dort, wo der erste stand (wie auf youtube.com) – oder gar nicht
  const shorts = showShorts() ? items.filter((i) => i.kind === 'video' && i.isShort) : [];
  let shelfDone = false;
  for (const item of items) {
    if (item.kind === 'channel') grid.append(channelCard(item));
    else if (item.kind === 'playlist') grid.append(playlistCard(item));
    else if (item.kind === 'video' && !item.isShort) grid.append(videoCard(item));
    else if (item.kind === 'video' && shorts.length && !shelfDone) {
      shelfDone = true;
      grid.append(shortsShelf(shorts));
    }
  }
}

const showShorts = () => state.settings?.showShorts !== false;

/** Eine Reihe Shorts (Suche): über die ganze Breite, seitlich scrollbar. */
function shortsShelf(list) {
  const shelf = el('div', 'shorts-shelf');
  const head = el('div', 'shelf-head');
  head.append(el('h2', null, 'Shorts'));
  const row = el('div', 'row-scroll shorts-row');
  row.append(...list.map((v) => videoCard(v)));
  shelf.append(head, row);
  rowArrows(row);
  return shelf;
}

/** Seitliche Reihe: Pfeile links/rechts statt Bildlaufleiste (nur, wenn es dort weitergeht). */
function rowArrows(row) {
  const wrap = el('div', 'row-wrap');
  row.replaceWith(wrap);
  const step = (dir) => row.scrollBy({ left: dir * row.clientWidth * 0.85, behavior: 'smooth' });
  const arrow = (cls, name, title, dir) => {
    const b = el('button', `row-arrow ${cls}`);
    b.title = title;
    b.append(icon(name));
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      step(dir);
    });
    return b;
  };
  const left = arrow('left', 'chevronLeft', 'Zurück', -1);
  const right = arrow('right', 'chevronRight', 'Weiter', 1);
  wrap.append(row, left, right);
  const update = () => {
    left.hidden = row.scrollLeft < 8;
    right.hidden = row.scrollLeft + row.clientWidth > row.scrollWidth - 8;
  };
  row.addEventListener('scroll', update, { passive: true });
  new ResizeObserver(update).observe(row);
  new MutationObserver(update).observe(row, { childList: true });
  update();
}

function cleanError(err) {
  return String(err?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

// ------------------------------------------------------------------ Seiten

function showView(name, { record = true } = {}) {
  // "Startseite" ist die von YouTube oder Twitch – je nach Umschalter
  if (name === 'home' && state.platform === 'twitch') name = 'twhome';
  if (name === 'watch' && !state.video) name = state.platform === 'twitch' ? 'twhome' : 'home';
  if (record) navRecord(name);
  state.view = name;
  for (const v of document.querySelectorAll('.view')) v.classList.toggle('active', v.id === 'view-' + name);
  document.body.classList.toggle('on-watch', name === 'watch');
  if (name === 'home') renderHome();
  // Twitch-Seiten füllt twitch-ui.js (und markiert oben "Startseite | Folge ich | Durchsuchen")
  if (name.startsWith('tw')) Twitch.onShow(name);
  if (name === 'settings') renderSettings();
  if (name === 'shorts') renderShortsPage();
  if (name === 'subs') renderSubsPage();
  if (name === 'history') renderHistoryPage();
  if (name === 'playlists') renderPlaylistsPage();
  if (name === 'later') renderLaterPage();
  // Andere Seite: das Video läuft unten rechts im Miniplayer weiter (wie auf youtube.com) –
  // zurück auf der Videoseite (z. B. mit „Zurück“ vom Kanal) kommt es wieder groß
  if (name !== 'watch' && state.watch === 'full') applyWatch('mini');
  else if (name === 'watch' && state.watch !== 'full') applyWatch('full');
  closeGuideOverlay();
  renderGuide();
}

/** YouTube ↔ Twitch: Startseite und Suche wechseln mit. */
async function setPlatform(platform) {
  if (platform !== 'youtube' && platform !== 'twitch') return;
  if (state.platform !== platform) {
    state.platform = platform;
    state.settings = await gx.setSettings({ platform });
    renderPlatform();
  }
  closeMenu();
  showView('home');
}

function renderPlatform() {
  const tw = state.platform === 'twitch';
  document.body.classList.toggle('platform-twitch', tw);
  renderGuide();
  for (const b of $('platformSwitch').querySelectorAll('button')) {
    const on = b.dataset.platform === state.platform;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
  }
  $('searchInput').placeholder = tw ? 'Auf Twitch suchen (Kanäle, Kategorien)' : 'Suchen';
  // Seitenleiste und Reiter wie auf twitch.tv
  Twitch.onPlatform(tw);
  $('btnHome').title = tw ? 'Twitch-Startseite' : 'Startseite';
}

async function renderHome() {
  renderHero();
  const lib = await gx.library();
  // Erst die Abos (lädt die Feeds), dann ihre Shorts – die kommen dann aus dem Zwischenspeicher
  renderSubsShelf().then(() => renderShortsShelf(lib.shorts ?? []));
  lib.history = lib.history.filter((h) => !isTwitch(h.video));
  const cont = lib.history.filter((h) => h.durationMs > 0 && h.positionMs > 5000 && h.positionMs < h.durationMs - 15000).slice(0, 20);
  $('shelfContinue').hidden = cont.length === 0;
  $('continueRow').replaceChildren(...cont.map((h) => videoCard(h.video, { progress: h.positionMs / h.durationMs, historyId: h.video.id })));
  const recent = lib.history.slice(0, 40);
  const reco = lib.recommendations.slice(0, 40);
  $('shelfReco').hidden = reco.length === 0 && recent.length === 0;
  $('shelfReco').querySelector('h2').textContent = reco.length ? 'Empfohlen' : 'Verlauf';
  $('recoGrid').replaceChildren(...(reco.length ? reco : recent.map((h) => h.video)).map((v) => videoCard(v)));
  renderExplore();
}

// "Entdecken": Trends wie in der Android-App (Gaming) und Live-Streams
const EXPLORE_KINDS = [['gaming', 'Gaming-Trends'], ['live', 'Live']];
let exploreKind = 'gaming';
let exploreSeq = 0;

async function renderExplore() {
  const seq = ++exploreSeq;
  $('exploreChips').replaceChildren(
    ...EXPLORE_KINDS.map(([kind, label]) => {
      const b = el('button', 'tw-chip' + (kind === exploreKind ? ' active' : ''), label);
      b.addEventListener('click', () => {
        exploreKind = kind;
        renderExplore();
      });
      return b;
    }),
  );
  try {
    const videos = await gx.explore(exploreKind);
    if (seq !== exploreSeq) return;
    $('exploreGrid').replaceChildren(...videos.slice(0, 16).map((v) => videoCard(v)));
    $('shelfExplore').hidden = videos.length === 0;
  } catch {
    if (seq === exploreSeq && !$('exploreGrid').childElementCount) $('shelfExplore').hidden = true;
  }
}

// ------------------------------------------------------------------ Kanäle und Abos

const isSubscribed = (id) => state.subs.some((s) => s.id === id);
let channelSeq = 0;

const CHANNEL_TAB_LABELS = { videos: 'Videos', shorts: 'Shorts', live: 'Live', playlists: 'Playlists' };
const CHANNEL_SORT_LABELS = [['newest', 'Neueste'], ['popular', 'Beliebt'], ['oldest', 'Älteste']];
const CHANNEL_EMPTY = { videos: 'Keine Videos', shorts: 'Keine Shorts', live: 'Keine Livestreams', playlists: 'Keine Playlists' };

/** Kanalseite öffnen (Kopf mit Abonnieren, Reiter Videos/Shorts/Live/Playlists, darunter die Einträge). */
async function openChannel(id, name = '') {
  if (!id) return;
  closeMenu();
  if (state.view !== 'channel') state.prevView = state.view;
  showView('channel');
  state.channel = { id, data: { id, name }, tab: null, sort: 'newest', next: null, loading: true };
  renderChannelHead();
  await loadChannel(null, 'newest', true);
}

/** Reiter bzw. Sortierung laden ([withHead]: auch den Kopf neu zeichnen – beim Öffnen). */
async function loadChannel(tab, sort, withHead = false) {
  const c = state.channel;
  if (!c) return;
  const seq = ++channelSeq;
  c.tab = tab;
  c.sort = sort;
  Object.assign(c, { next: null, loading: true, fails: 0, retryAt: 0, filled: 0 });
  renderChannelTabs();
  $('channelGrid').replaceChildren();
  showLoading($('channelStatus'), tab === 'shorts' ? 'short' : 'card', 12);
  if (withHead) $('view-channel').scrollTop = 0;
  try {
    const data = await gx.channel(c.id, tab, sort);
    if (seq !== channelSeq) return;
    c.data = data;
    c.tab = data.tab;
    c.sort = data.sort;
    c.next = data.next;
    if (withHead) renderChannelHead();
    renderChannelTabs();
    appendChannelItems(data.items);
    $('channelStatus').textContent = data.items.length ? '' : CHANNEL_EMPTY[data.tab] || 'Keine Videos';
  } catch (err) {
    if (seq === channelSeq) $('channelStatus').textContent = 'Kanal konnte nicht geladen werden: ' + cleanError(err);
  } finally {
    if (seq === channelSeq) c.loading = false;
  }
  if (seq === channelSeq) fillMore(c, 'view-channel', loadMoreChannel);
}

function appendChannelItems(items) {
  const tab = state.channel?.tab;
  const grid = $('channelGrid');
  grid.classList.toggle('shorts-grid', tab === 'shorts');
  if (tab === 'playlists') grid.append(...items.map((p) => playlistCard(p)));
  else grid.append(...items.map((v) => videoCard(v)));
}

/** Reiter (nur die, die der Kanal hat – Shorts nicht, wenn abgeschaltet) und Sortierung. */
function renderChannelTabs() {
  const c = state.channel;
  const box = $('channelTabs');
  const tabs = (c?.data?.tabs ?? []).filter((t) => t !== 'shorts' || showShorts() || c.tab === 'shorts');
  box.hidden = tabs.length < 2 && !(c?.tab && c.tab !== 'playlists');
  if (box.hidden) return box.replaceChildren();
  const bar = el('div', 'channel-tab-bar');
  bar.setAttribute('role', 'tablist');
  for (const t of tabs) {
    const b = el('button', 'channel-tab' + (c.tab === t ? ' active' : ''), CHANNEL_TAB_LABELS[t] || t);
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(c.tab === t));
    b.addEventListener('click', () => c.tab !== t && loadChannel(t, 'newest'));
    bar.append(b);
  }
  const parts = [bar];
  if (c.tab && c.tab !== 'playlists') {
    const sorts = el('div', 'tw-chips channel-sort');
    for (const [value, label] of CHANNEL_SORT_LABELS) {
      const b = el('button', 'tw-chip' + (c.sort === value ? ' active' : ''), label);
      b.addEventListener('click', () => c.sort !== value && loadChannel(c.tab, value));
      sorts.append(b);
    }
    parts.push(sorts);
  }
  box.replaceChildren(...parts);
}

async function loadMoreChannel() {
  const c = state.channel;
  if (!mayLoadMore(c)) return;
  c.loading = true;
  const seq = channelSeq;
  let failed = false;
  try {
    const res = await gx.channelMore(c.next);
    if (seq !== channelSeq) return;
    appendChannelItems(res.items);
    c.next = res.next;
  } catch {
    failed = true;
  }
  // Inzwischen anderer Reiter oder Kanal: dessen Ladezustand nicht anfassen
  if (seq !== channelSeq) return;
  c.loading = false;
  if (failed) retryMore(c, 'view-channel', loadMoreChannel);
  else fillMore(c, 'view-channel', loadMoreChannel);
}

function renderChannelHead() {
  const d = state.channel?.data;
  const head = $('channelHead');
  if (!d) return head.replaceChildren();
  const parts = [];
  if (d.banner) {
    const banner = el('img', 'channel-banner');
    banner.src = d.banner;
    banner.alt = '';
    parts.push(banner);
  }
  head.classList.toggle('no-banner', !d.banner);
  const back = el('button', 'icon-btn channel-back');
  back.title = 'Zurück';
  back.append(icon('back'));
  back.addEventListener('click', () => showView(state.prevView === 'channel' ? 'home' : state.prevView || 'home'));
  const info = el('div', 'channel-info');
  const avatar = el('img', 'channel-avatar');
  if (d.avatar) avatar.src = d.avatar;
  avatar.alt = '';
  const text = el('div', 'channel-text');
  text.append(el('h1', null, d.name || 'Kanal'));
  const meta = [d.handle, d.subscribersText, d.videosText].filter(Boolean).join(' • ');
  if (meta) text.append(el('div', 'channel-meta', meta));
  if (d.description) text.append(el('p', 'channel-desc', d.description));
  info.append(avatar, text, subscribeButton({ id: d.id, name: d.name, thumbnail: d.avatar }));
  head.replaceChildren(...parts, back, info);
}

/** Abonnieren-Knopf; bleibt über data-sub aktuell, wenn sich die Abos ändern. */
function subscribeButton(c) {
  const btn = el('button');
  btn.dataset.sub = c.id;
  fillSubscribeButton(btn);
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    const on = !isSubscribed(c.id);
    btn.disabled = true;
    try {
      const r = await gx.setSubscribed({ id: c.id, name: c.name || '', thumbnail: c.thumbnail || null }, on);
      const loggedIn = state.account?.loggedIn;
      if (on) toast(r.synced ? `${c.name || 'Kanal'} abonniert` : loggedIn ? `Abonniert – nur auf diesem PC (YouTube: ${r.error})` : `${c.name || 'Kanal'} abonniert (auf diesem PC). Mit Google angemeldet landet es auch bei YouTube.`);
      else toast(r.synced || !loggedIn ? 'Abo beendet' : `Abo auf diesem PC beendet (YouTube: ${r.error})`);
    } catch (err) {
      toast('Abonnieren fehlgeschlagen: ' + cleanError(err));
    } finally {
      btn.disabled = false;
      fillSubscribeButton(btn);
    }
  });
  return btn;
}

function fillSubscribeButton(btn) {
  const on = isSubscribed(btn.dataset.sub);
  btn.className = on ? 'pill ghost sub-btn' : 'pill sub-btn';
  btn.textContent = on ? 'Abonniert' : 'Abonnieren';
  btn.title = on ? 'Abo beenden' : 'Kanal abonnieren';
}

function renderSubButtons() {
  for (const btn of document.querySelectorAll('[data-sub]')) fillSubscribeButton(btn);
}

function subChip(s) {
  const chip = el('div', 'sub-chip');
  chip.title = s.name;
  const img = el('img');
  img.loading = 'lazy';
  if (s.thumbnail) img.src = s.thumbnail;
  img.alt = '';
  chip.append(img, el('span', null, s.name || 'Kanal'));
  chip.addEventListener('click', () => openChannel(s.id, s.name));
  return chip;
}

let subsFeedAt = 0;
let subsFeedFor = ''; // für welche Abos der Feed geladen wurde

/** Startseite: "Neu von deinen Abos" mit den Kanälen und ihren neuesten Videos. */
async function renderSubsShelf() {
  const shelf = $('shelfSubs');
  shelf.hidden = state.subs.length === 0;
  if (!state.subs.length) return;
  $('subChips').replaceChildren(...state.subs.slice(0, 30).map((s) => subChip(s)));
  const grid = $('subsGrid');
  // Nicht bei jedem Wechsel auf die Startseite neu laden – außer die Abos haben sich geändert
  const subsKey = state.subs.map((s) => s.id).sort().join(',');
  if (grid.childElementCount && !grid.querySelector('.skel') && Date.now() - subsFeedAt < 5 * 60 * 1000 && subsKey === subsFeedFor) return;
  if (!grid.childElementCount) grid.replaceChildren(...skeletons('card', 6));
  try {
    const videos = await gx.subscriptionFeed();
    subsFeedAt = Date.now();
    subsFeedFor = subsKey;
    grid.replaceChildren(...videos.slice(0, 12).map((v) => videoCard(v)));
    $('subsHint').textContent = videos.length ? '' : 'Noch keine neuen Videos';
  } catch {
    if (grid.querySelector('.skel')) grid.replaceChildren();
    $('subsHint').textContent = 'Konnte nicht geladen werden';
  }
}

let shortsFeedAt = 0;
let shortsFeedFor = '';
let subsShorts = [];

/** Startseite: Shorts – neue von den Abos, dazu welche, die bei ähnlichen Videos auftauchten. */
async function renderShortsShelf(recommended) {
  const shelf = $('shelfShorts');
  if (!showShorts()) {
    shelf.hidden = true;
    return;
  }
  const subsKey = state.subs.map((s) => s.id).sort().join(',');
  if (state.subs.length && (Date.now() - shortsFeedAt > 5 * 60 * 1000 || subsKey !== shortsFeedFor)) {
    subsShorts = await gx.subscriptionShorts().catch(() => subsShorts);
    shortsFeedAt = Date.now();
    shortsFeedFor = subsKey;
  }
  if (state.view !== 'home' || !showShorts()) return;
  const seen = new Set();
  const list = [...(state.subs.length ? subsShorts : []), ...recommended].filter((v) => v?.id && !seen.has(v.id) && seen.add(v.id)).slice(0, 24);
  shelf.hidden = list.length === 0;
  $('shortsHint').textContent = subsShorts.length && state.subs.length ? 'Neu von deinen Abos und ähnlich zu dem, was du geschaut hast' : 'Ähnlich zu dem, was du geschaut hast';
  $('shortsRow').replaceChildren(...list.map((v) => videoCard({ ...v, isShort: true })));
}

let heroOpen = false;

/** Streamen vom Handy: schmale Leiste oben auf der Startseite – "So geht's" klappt die Anleitung auf, × blendet sie aus. */
function renderHero() {
  const hero = $('castHero');
  const info = state.info;
  if (!info) return;
  hero.hidden = state.settings?.castBanner === false;
  hero.classList.toggle('open', heroOpen && !state.clients.length);
  hero.replaceChildren();
  const art = el('div', 'cast-art');
  art.append(icon(state.clients.length ? 'castConnected' : 'cast'));
  const text = el('div', 'hero-text');
  const actions = el('div', 'hero-actions');
  if (state.clients.length) {
    text.append(el('h1', null, 'Verbunden mit GX Tube'), el('p', null, 'Wähle auf dem Handy ein Video aus – es läuft hier. Steuern geht am Handy oder hier am PC.'));
    const devices = el('div', 'devices');
    for (const c of state.clients) {
      const chip = el('span', 'chip');
      chip.append(icon('phone'), el('span', null, c.name));
      devices.append(chip);
    }
    actions.append(devices);
  } else {
    text.append(el('h1', null, `„${info.name}“ ist bereit`), el('p', null, 'Streame Videos von deinem Handy auf diesen PC – wie „Auf dem Fernseher abspielen“.'));
    const how = el('button', 'pill small ghost', heroOpen ? 'Weniger' : 'So geht’s');
    how.addEventListener('click', () => {
      heroOpen = !heroOpen;
      renderHero();
    });
    actions.append(how);
  }
  const close = el('button', 'icon-btn hero-close');
  close.title = 'Ausblenden (Einstellungen → Hinweis auf der Startseite)';
  close.append(icon('close'));
  close.addEventListener('click', async () => {
    state.settings = await gx.setSettings({ castBanner: false });
    renderHero();
    toast('Hinweis ausgeblendet – wieder einschalten: Einstellungen → Streamen vom Handy');
  });
  actions.append(close);
  if (!state.clients.length && heroOpen) {
    const ol = el('ol');
    ol.append(
      el('li', null, 'Handy ins selbe WLAN wie diesen PC bringen.'),
      el('li', null, 'GX Tube auf dem Handy öffnen und oben auf das Streamen-Symbol tippen.'),
      el('li', null, `„${info.name}“ auswählen.`),
    );
    text.append(ol);
    if (info.addresses.length && info.port) {
      const p = el('p', null, 'Wird der PC nicht gefunden? In der App „Per Adresse verbinden“ und eingeben: ');
      p.append(el('span', 'addr', `${info.addresses[0]}${info.port === 8765 ? '' : ':' + info.port}`));
      text.append(p);
    }
  }
  if (!info.port) text.append(el('p', 'hero-warn', '⚠️ Der Empfänger konnte nicht starten (Port belegt?). Starte GX Tube neu.'));
  hero.append(art, text, actions);
}

function renderCastButton() {
  const btn = $('btnCast');
  setIcon(btn, state.clients.length ? 'castConnected' : 'cast');
  btn.classList.toggle('connected', state.clients.length > 0);
  $('castBadge').hidden = state.clients.length < 2;
  $('castBadge').textContent = String(state.clients.length);
}

function renderCastPopover() {
  const pop = $('castPopover');
  const info = state.info;
  pop.replaceChildren(el('h3', null, info?.name ?? 'GX Tube'));
  if (info?.addresses?.length) {
    const p = el('p', null, 'Adresse: ');
    p.append(el('span', 'addr', info.addresses[0] + (info.port && info.port !== 8765 ? ':' + info.port : '')));
    pop.append(p);
  }
  if (!state.clients.length) {
    pop.append(el('p', null, 'Noch kein Handy verbunden. Öffne GX Tube auf dem Handy und tippe auf das Streamen-Symbol.'));
    pop.append(el('p', null, 'Falls Windows nachfragt: Zugriff für private Netzwerke erlauben.'));
    return;
  }
  for (const c of state.clients) {
    const row = el('div', 'device');
    row.append(icon('phone'), el('span', 'name', c.name));
    const kick = el('button', 'pill small ghost', 'Trennen');
    kick.addEventListener('click', () => gx.kick(c.id));
    row.append(kick);
    pop.append(row);
  }
}

// ------------------------------------------------------------------ Karten

function videoCard(v, { progress = null, historyId = null, queue = null, play = null } = {}) {
  const card = el('div', v.isShort ? 'card short' : 'card');
  const thumb = el('div', 'thumb');
  const img = el('img');
  img.loading = 'lazy';
  img.src = v.thumbnail || `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`;
  img.alt = '';
  thumb.append(img, lengthBadge(v) ?? '');
  if (progress != null) {
    const bar = el('div', 'progress');
    const fill = el('div');
    fill.style.width = Math.min(100, Math.max(0, progress * 100)) + '%';
    bar.append(fill);
    thumb.append(bar);
  }
  if (!v.isLive && !v.isUpcoming && !v.isShort && !isTwitch(v)) bindHoverPreview(thumb, img, v);
  if (!isTwitch(v)) thumb.append(laterButton(v));
  const body = el('div', 'card-body');
  // Rundes Kanalbild neben dem Titel (wie auf youtube.com) – führt zum Kanal
  if (v.channelAvatar && !v.isShort) {
    const av = el('img', 'card-avatar');
    av.src = v.channelAvatar;
    av.alt = '';
    av.loading = 'lazy';
    if (v.channelId) {
      av.title = v.channelName || 'Zum Kanal';
      av.addEventListener('click', (e) => {
        e.stopPropagation();
        openChannel(v.channelId, v.channelName);
      });
    }
    body.append(av);
  }
  const text = el('div', 'card-text');
  const title = el('div', 'card-title');
  text.append(title);
  applyBranding(v, title, img);
  // Kanalname (mit Haken) führt zur Kanalseite, darunter Aufrufe und Alter
  if (v.channelName) {
    const meta = el('div', 'card-meta');
    const ch = el('span', v.channelId ? 'card-channel' : null, v.channelName);
    if (v.channelId) {
      ch.title = 'Zum Kanal';
      ch.addEventListener('click', (e) => {
        e.stopPropagation();
        openChannel(v.channelId, v.channelName);
      });
    }
    meta.append(ch);
    if (v.verified) meta.append(verifiedMark());
    text.append(meta);
  }
  const rest = [v.viewsText, v.publishedText || (v.publishedAt ? relativeTime(v.publishedAt) : '')].filter(Boolean).join(' • ');
  if (rest) text.append(el('div', 'card-meta', rest));
  const more = el('button', 'icon-btn card-menu');
  more.title = 'Mehr';
  more.append(icon('more'));
  more.addEventListener('click', (e) => {
    e.stopPropagation();
    const items = [
      { icon: 'playNext', label: 'Als Nächstes abspielen', run: () => gx.add(toRef(v), true) },
      { icon: 'addQueue', label: 'Zur Warteschlange hinzufügen', run: () => gx.add(toRef(v), false) },
      { icon: 'open', label: 'Auf youtube.com öffnen', run: () => gx.openExternal(v.isShort ? `https://www.youtube.com/shorts/${v.id}` : `https://www.youtube.com/watch?v=${v.id}`) },
    ];
    if (!isTwitch(v)) items.splice(2, 0, laterItem(v));
    if (v.channelId) items.splice(isTwitch(v) ? 2 : 3, 0, { icon: 'account', label: `Zum Kanal${v.channelName ? ` „${v.channelName}“` : ''}`, run: () => openChannel(v.channelId, v.channelName) });
    if (historyId) items.push({ icon: 'delete', label: 'Aus dem Verlauf entfernen', run: async () => { await gx.removeHistory(historyId); if (state.view === 'history') renderHistoryPage(); else renderHome(); } });
    openMenu(more, items);
  });
  body.append(text, more);
  card.append(thumb, body);
  card.addEventListener('click', () => {
    if (play) return play();
    // In einer Liste ("Später ansehen"): die Liste ab hier als Warteschlange
    const list = queue ? queue() : null;
    gx.play(toRef(v), list ? list.map(toRef) : null);
    setWatch('full');
  });
  return card;
}

/**
 * Vorschau beim Überfahren: nach einem Moment wechselt das Bild durch drei Standbilder aus dem Video
 * (YouTube erzeugt sie bei 25, 50 und 75 %) – ohne den Stream zu laden.
 */
function bindHoverPreview(thumb, img, v) {
  let wait = null;
  let cycle = null;
  let original = null;
  const stop = () => {
    clearTimeout(wait);
    clearInterval(cycle);
    if (original != null) img.src = original;
    original = null;
    thumb.classList.remove('previewing');
  };
  thumb.addEventListener('mouseenter', () => {
    wait = setTimeout(() => {
      if (!thumb.isConnected) return;
      original = img.src;
      let frame = 0;
      const next = () => {
        // Karte inzwischen weg (Liste neu gezeichnet): dann kommt kein „mouseleave“ mehr
        if (!thumb.isConnected) return stop();
        frame = (frame % 3) + 1;
        const pre = new Image();
        pre.onload = () => {
          if (original != null) img.src = pre.src;
        };
        pre.src = `https://i.ytimg.com/vi/${v.id}/mq${frame}.jpg`;
      };
      thumb.classList.add('previewing');
      next();
      cycle = setInterval(next, 1000);
    }, 600);
  });
  thumb.addEventListener('mouseleave', stop);
}

/** Kachel einer Playlist (Suche): öffnet die Playlist-Seite. */
function playlistCard(p) {
  const card = el('div', 'card playlist');
  const thumb = el('div', 'thumb');
  const img = el('img');
  img.loading = 'lazy';
  if (p.thumbnail) img.src = p.thumbnail;
  img.alt = '';
  thumb.append(img);
  const badge = el('span', 'duration playlist-badge');
  badge.append(icon('playlistPlay'), el('span', null, p.countText || 'Playlist'));
  thumb.append(badge);
  const body = el('div', 'card-body');
  const text = el('div', 'card-text');
  text.append(el('div', 'card-title', p.title || 'Playlist'));
  const meta = el('div', 'card-meta');
  if (p.channelName) {
    const ch = el('span', p.channelId ? 'card-channel' : null, p.channelName);
    if (p.channelId) {
      ch.title = 'Zum Kanal';
      ch.addEventListener('click', (e) => {
        e.stopPropagation();
        openChannel(p.channelId, p.channelName);
      });
    }
    meta.append(ch, document.createTextNode(' • '));
  }
  meta.append(document.createTextNode(p.mix ? 'Mix' : 'Playlist'));
  text.append(meta);
  const more = el('button', 'icon-btn card-menu');
  more.title = 'Mehr';
  more.append(icon('more'));
  more.addEventListener('click', (e) => {
    e.stopPropagation();
    openMenu(more, [
      { icon: 'playlistPlay', label: 'Playlist öffnen', run: () => openPlaylist(p.id, p.title) },
      // Ein Mix hat keine Playlist-Seite: mit seinem Start-Video öffnen (RD + Video-ID)
      { icon: 'open', label: 'Auf youtube.com öffnen', run: () => gx.openExternal(p.mix ? `https://www.youtube.com/watch?${/^RD[\w-]{11}$/.test(p.id) ? `v=${p.id.slice(2)}&` : ''}list=${p.id}` : `https://www.youtube.com/playlist?list=${p.id}`) },
    ]);
  });
  body.append(text, more);
  card.append(thumb, body);
  card.addEventListener('click', () => openPlaylist(p.id, p.title));
  return card;
}

// ------------------------------------------------------------------ Playlists

let playlistSeq = 0;

async function openPlaylist(id, title = '') {
  if (!id) return;
  closeMenu();
  if (state.view !== 'playlist') state.prevView = state.view;
  showView('playlist');
  const seq = ++playlistSeq;
  state.playlist = { id, data: { id, title }, items: [], next: null, loading: true };
  gx.library().then((lib) => {
    savedPlaylistIds = new Set((lib.savedPlaylists ?? []).map((p) => p.id));
    if (state.playlist?.id === id) renderPlaylistHead();
  });
  renderPlaylistHead();
  $('playlistGrid').replaceChildren();
  showLoading($('playlistStatus'), 'card', 12);
  $('view-playlist').scrollTop = 0;
  try {
    const data = await gx.playlist(id);
    if (seq !== playlistSeq) return;
    state.playlist.data = data;
    state.playlist.items = data.items;
    state.playlist.next = data.next;
    renderPlaylistHead();
    $('playlistGrid').append(...data.items.map((v) => videoCard(v, { play: () => playInPlaylist(v, [...state.playlist.items]) })));
    $('playlistStatus').textContent = data.items.length ? '' : 'Diese Playlist ist leer';
  } catch (err) {
    if (seq === playlistSeq) $('playlistStatus').textContent = 'Playlist konnte nicht geladen werden: ' + cleanError(err);
  } finally {
    if (seq === playlistSeq) state.playlist.loading = false;
  }
  if (seq === playlistSeq && state.playlist.play && state.view === 'playlist') return playPlaylist(state.playlist.play.shuffle);
  if (seq === playlistSeq) fillMore(state.playlist, 'view-playlist', loadMorePlaylist);
}

/** Nächste Seite der Playlist. [now]: auch gleich nach einem Fehlschlag. Gibt true zurück, wenn sie kam. */
async function loadMorePlaylist({ now = false } = {}) {
  const pl = state.playlist;
  if (now ? !pl?.next || pl.loading : !mayLoadMore(pl)) return false;
  pl.loading = true;
  const seq = playlistSeq;
  let failed = false;
  try {
    const res = await gx.playlistMore(pl.next);
    if (seq !== playlistSeq) return false;
    const known = new Set(pl.items.map((v) => v.id));
    const fresh = res.items.filter((v) => !known.has(v.id));
    pl.items = [...pl.items, ...fresh];
    pl.next = res.next;
    $('playlistGrid').append(...fresh.map((v) => videoCard(v, { play: () => playInPlaylist(v, [...state.playlist.items]) })));
  } catch {
    failed = true;
  } finally {
    pl.loading = false;
  }
  if (seq !== playlistSeq) return false;
  if (failed) retryMore(pl, 'view-playlist', loadMorePlaylist);
  else fillMore(pl, 'view-playlist', loadMorePlaylist);
  return !failed;
}

/** Ganze Playlist abspielen (der Reihe nach oder gemischt). */
function playPlaylist(shuffle = false) {
  const items = [...(state.playlist?.items ?? [])];
  if (!items.length) {
    // Lädt noch: gleich danach loslegen
    if (state.playlist?.loading) state.playlist.play = { shuffle };
    return;
  }
  if (shuffle) {
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
    }
  }
  playInPlaylist(items[0], items, shuffle);
}

/** [v] mit der Playlist als Warteschlange abspielen. Geladen ist oft erst die erste Seite – der Rest kommt nach. */
async function playInPlaylist(v, items, shuffle = false) {
  const pl = state.playlist;
  gx.play(toRef(v), items.map(toRef));
  setWatch('full');
  let last = items.at(-1).id;
  let from = pl.items.length;
  // Dieselben Seiten wie beim Blättern: So stehen sie auch gleich auf der Playlist-Seite. Ein Mix endet nie
  while ((pl.next || pl.loading || pl.items.length > from) && state.playlist === pl && !(pl.data?.mix && from >= 100)) {
    if (pl.loading) await new Promise((r) => setTimeout(r, 200));
    else if (pl.items.length === from && !(await loadMorePlaylist({ now: true }))) return;
    const fresh = pl.items.slice(from);
    if (!fresh.length) continue;
    from = pl.items.length;
    if (!(await gx.extendQueue(last, fresh.map(toRef), shuffle))) return;
    if (!shuffle) last = fresh.at(-1).id;
  }
}

function renderPlaylistHead() {
  const d = state.playlist?.data;
  const head = $('playlistHead');
  if (!d) return head.replaceChildren();
  const back = el('button', 'icon-btn channel-back');
  back.title = 'Zurück';
  back.append(icon('back'));
  back.addEventListener('click', () => showView(state.prevView === 'playlist' ? 'home' : state.prevView || 'home'));
  const art = el('div', 'playlist-art');
  if (d.thumbnail) {
    const img = el('img');
    img.src = d.thumbnail;
    img.alt = '';
    art.append(img);
  }
  const text = el('div', 'channel-text');
  text.append(el('h1', null, d.title || 'Playlist'));
  const meta = el('div', 'channel-meta');
  if (d.channelName) {
    const ch = el('span', d.channelId ? 'card-channel' : null, d.channelName);
    if (d.channelId) ch.addEventListener('click', () => openChannel(d.channelId, d.channelName));
    meta.append(ch);
  }
  const rest = [d.countText, d.viewsText, d.updatedText].filter(Boolean).join(' • ');
  if (rest) meta.append(document.createTextNode((d.channelName ? ' • ' : '') + rest));
  text.append(meta);
  if (d.description) text.append(el('p', 'channel-desc', d.description));
  const actions = el('div', 'playlist-actions');
  const all = el('button', 'pill');
  all.append(icon('play'), el('span', null, 'Alle abspielen'));
  all.addEventListener('click', () => playPlaylist(false));
  const mix = el('button', 'pill ghost');
  mix.append(icon('shuffle'), el('span', null, 'Zufällig'));
  mix.addEventListener('click', () => playPlaylist(true));
  const saved = savedPlaylistIds.has(d.id);
  const save = el('button', 'pill ghost');
  save.title = saved ? 'Aus „Playlists“ in der Seitenleiste entfernen' : 'Unter „Playlists“ in der Seitenleiste merken';
  save.append(icon(saved ? 'bookmark' : 'bookmarkOutline'), el('span', null, saved ? 'Gespeichert' : 'Speichern'));
  save.addEventListener('click', () => togglePlaylistSaved(d));
  actions.append(all, mix, save);
  text.append(actions);
  const info = el('div', 'channel-info');
  info.append(art, text);
  head.replaceChildren(back, info);
}

function channelCard(c) {
  const card = el('div', 'card channel');
  const img = el('img');
  img.src = c.thumbnail || '';
  img.alt = '';
  const text = el('div', 'card-text');
  text.append(el('div', 'card-title', c.name), el('div', 'card-meta', c.subscribersText || 'Kanal'));
  card.append(img, text, subscribeButton({ id: c.id, name: c.name, thumbnail: c.thumbnail }));
  card.addEventListener('click', () => openChannel(c.id, c.name));
  return card;
}

function toRef(v) {
  return { id: v.id, title: originalTitle(v), channelName: v.channelName ?? '', channelId: v.channelId ?? null, thumbnail: v.thumbnail ?? null, durationSec: v.durationSec ?? -1, isLive: Boolean(v.isLive) };
}

/**
 * Aufklappmenü am Knopf [anchor]. Einträge: { label, run, icon?, checked? } oder { note, small? }; dazu für das
 * Zahnrad-Menü: { value, page } (Zeile mit Wert und Pfeil zur Unterseite), { toggle, on } (Schalter) und
 * keepOpen (Menü bleibt offen). [back]: Unterseite mit Zurück-Pfeil in der Titelzeile.
 */
function openMenu(anchor, items, { title = null, above = false, back = null, cls = '' } = {}) {
  const menu = $('menu');
  menu.className = cls ? `menu ${cls}` : 'menu';
  menu.replaceChildren();
  if (back) {
    const b = el('button', 'menu-back');
    b.append(icon('chevronLeft'), el('span', null, title ?? 'Zurück'));
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      back();
    });
    menu.append(b);
  } else if (title) menu.append(el('div', 'menu-title', title));
  for (const item of items) {
    if (item.note) {
      menu.append(el('div', item.small ? 'menu-note small' : 'menu-note', item.note));
      continue;
    }
    const b = el('button', item.page ? 'menu-row' : item.toggle ? 'menu-row switch' : null);
    if (item.icon) b.append(icon(item.icon));
    else b.append(el('span', 'check', item.checked ? '✓' : ''));
    b.append(el('span', 'menu-label', item.label));
    if (item.value != null) b.append(el('span', 'menu-value', item.value));
    if (item.page) b.append(el('span', 'menu-arrow', '›'));
    if (item.toggle) {
      b.setAttribute('role', 'switch');
      b.setAttribute('aria-checked', String(Boolean(item.on)));
      b.append(el('span', 'menu-switch' + (item.on ? ' on' : '')));
    }
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!item.keepOpen) closeMenu();
      item.run();
    });
    menu.append(b);
  }
  // Menü sitzt im Player-Container, wenn der Knopf dort ist – sonst im Dokument
  const host = anchor.closest('.stage') ?? document.body;
  if (menu.parentElement !== host) host.append(menu);
  menu.hidden = false;
  const r = anchor.getBoundingClientRect();
  const m = menu.getBoundingClientRect();
  let left = Math.min(r.right - m.width, window.innerWidth - m.width - 8);
  left = Math.max(8, left);
  let top = above ? r.top - m.height - 8 : r.bottom + 4;
  if (top + m.height > window.innerHeight - 8) top = r.top - m.height - 4;
  menu.style.left = left + 'px';
  menu.style.top = Math.max(8, top) + 'px';
}

function closeMenu() {
  $('menu').hidden = true;
}

// ------------------------------------------------------------------ Player-Ansicht

/**
 * Player groß (auf der Wiedergabeseite), klein (Miniplayer unten rechts) oder aus. Groß öffnet die Seite "watch";
 * klein/aus auf der Wiedergabeseite geht dorthin zurück, wo man vorher war.
 */
function setWatch(mode) {
  if (mode !== 'hidden' && !state.video) mode = 'hidden';
  applyWatch(mode);
  if (mode === 'full') {
    if (state.view !== 'watch') showView('watch');
  } else if (state.view === 'watch') {
    const prev = nav.stack[nav.index - 1];
    if (prev && prev.view !== 'watch') navGo(-1);
    else showView('home');
  }
}

/** Nur den Player umhängen: in die Seite (#playerSlot) oder als Miniplayer frei ins Fenster. */
function applyWatch(mode) {
  state.watch = mode;
  document.body.classList.toggle('watching', mode === 'full');
  const w = $('watch');
  w.classList.toggle('hidden', mode === 'hidden');
  w.classList.toggle('full', mode === 'full');
  w.classList.toggle('mini', mode === 'mini');
  // Umhängen in einem Zug: das Video läuft dabei einfach weiter
  if (mode === 'full') {
    if (w.parentElement !== $('playerSlot')) $('playerSlot').append(w);
    w.style.right = w.style.bottom = '';
  } else if (w.parentElement !== document.body) {
    document.body.insertBefore(w, $('toasts'));
  }
  if (mode === 'mini') placeMini();
  if (mode !== 'full' && state.fullscreen) gx.setFullscreen(false);
  if (mode === 'full') {
    w.focus({ preventScroll: true });
    showControls();
  }
  closeMenu();
  renderMiniInfo();
  updateAmbient();
}

let hideTimer = null;
function showControls() {
  const c = $('controls');
  c.classList.add('show');
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    if (!video.paused && !$('seek').classList.contains('dragging') && $('menu').hidden) c.classList.remove('show');
  }, 3000);
}

function bindWatch() {
  const stage = document.querySelector('.stage');
  stage.addEventListener('mousemove', () => state.watch === 'full' && showControls());
  stage.addEventListener('click', (e) => {
    if (state.watch === 'mini') {
      if (!e.target.closest('button') && !miniDragged) setWatch('full');
      return;
    }
    if (e.target === video || e.target.classList.contains('controls') || e.target.classList.contains('ctl-top') || e.target.classList.contains('ctl-bottom')) {
      player.togglePlay();
      flash(video.paused ? 'pause' : 'play');
    }
  });
  stage.addEventListener('dblclick', (e) => {
    if (state.watch === 'full' && !e.target.closest('button, .seek')) gx.setFullscreen(!state.fullscreen);
  });

  $('btnPlay').addEventListener('click', () => player.togglePlay());
  $('miniPlay').addEventListener('click', () => player.togglePlay());
  $('btnNext').addEventListener('click', () => gx.next());
  $('miniNext').addEventListener('click', () => gx.next());
  $('btnPrev').addEventListener('click', () => gx.previous(player.positionMs));
  $('miniPrev').addEventListener('click', () => gx.previous(player.positionMs));
  $('btnBack').addEventListener('click', () => setWatch('mini'));
  // Kanalname oben im Vollbild: Video läuft im Mini-Player weiter, die Kanalseite geht auf
  $('fsChannel').addEventListener('click', (e) => {
    if (!currentChannelId() || state.watch !== 'full') return;
    e.stopPropagation();
    openCurrentChannel();
  });
  $('miniExpand').addEventListener('click', () => setWatch('full'));
  $('btnMini').addEventListener('click', () => setWatch('mini'));
  $('btnTheater').addEventListener('click', () => setTheater(!state.settings?.theater));
  $('btnPip').hidden = !document.pictureInPictureEnabled;
  $('btnPip').addEventListener('click', () => togglePip());
  $('btnGear').addEventListener('click', (e) => {
    e.stopPropagation();
    if (!$('menu').hidden && $('menu').classList.contains('gear')) closeMenu();
    else openGear();
  });
  bindMiniDrag();
  $('miniClose').addEventListener('click', () => gx.stop());
  $('btnFull').addEventListener('click', () => gx.setFullscreen(!state.fullscreen));
  $('btnRetry').addEventListener('click', () => gx.retry());
  $('btnTwitchSignIn').addEventListener('click', () => Twitch.openLoginDialog());
  $('btnTwitchChannel').addEventListener('click', () => {
    const login = state.errorTwitch?.channel;
    if (!login) return;
    if (state.fullscreen) gx.setFullscreen(false);
    Twitch.openChannel(login, state.video?.channelName);
  });
  $('btnChat').addEventListener('click', () => toggleChat());
  $('btnChatClose').addEventListener('click', () => toggleChat(false));
  $('btnQueueFold').addEventListener('click', () => {
    queueFolded = !queueFolded;
    renderQueue();
  });
  $('btnCaptions').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleCaptions();
  });
  $('chapterLabel').addEventListener('click', () => showChapters());
  // Kommentare nachladen, sobald man auf der Wiedergabeseite nach unten scrollt
  $('watchScroll').addEventListener('scroll', (e) => {
    const b = e.currentTarget;
    // Erste Kommentare, sobald man in ihre Nähe scrollt – weitere kurz vor dem Ende
    maybeLoadComments();
    if (b.scrollTop + b.clientHeight > b.scrollHeight - 800) loadMoreComments();
  });
  bindChatResize();
  $('seekHighlight').addEventListener('click', (e) => {
    e.stopPropagation();
    const h = state.sponsor?.highlight;
    if (h) player.seekToHighlight(h.startMs);
  });
  $('btnQueueClear').addEventListener('click', () => gx.clearUpcoming());
  $('autoplayToggle').addEventListener('change', (e) => gx.setSettings({ autoplay: e.target.checked }));

  $('btnMute').addEventListener('click', () => player.setMuted(!player.userMuted));
  $('volumeSlider').addEventListener('input', (e) => player.setVolume(Number(e.target.value)));
  video.addEventListener('volumechange', renderVolume);
  video.addEventListener('resize', renderQualityButton);
  for (const ev of ['loadeddata', 'seeked']) video.addEventListener(ev, () => (ambientFresh = true));
  video.addEventListener('enterpictureinpicture', () => $('btnPip').classList.add('active'));
  video.addEventListener('leavepictureinpicture', () => $('btnPip').classList.remove('active'));

  // Mausrad über dem Lautstärkeregler, im Vollbild überall auf dem Video
  document.querySelector('.stage').addEventListener('wheel', (e) => {
    if (!e.deltaY || state.watch !== 'full' || e.target.closest('.menu, .stats') || !(state.fullscreen || e.target.closest('.volume'))) return;
    e.preventDefault();
    player.volumeBy(e.deltaY < 0 ? 5 : -5);
    showVolumeHint();
    showControls();
  }, { passive: false });
  bindBoost();
  bindSeek();
  bindLiveButton();
  setInterval(renderTime, 250);
}

/** Qualität (YouTube): Automatisch bis zur Höchstqualität, jede Stufe mit Bildrate/HDR, Hinweise zur Herkunft. */
function qualityItems() {
  const items = [{ label: `Automatisch (bis ${qualityLabel(state.settings.maxQuality)})`, checked: player.fixedHeight === 0, run: () => player.setQuality(0) }];
  for (const v of player.variants()) items.push({ label: variantLabel(v), checked: player.fixedHeight === v.height, run: () => player.setQuality(v.height) });
  const s = state.stream;
  if (s?.degraded) {
    // Höhere Qualität hat YouTube gerade gesperrt – nicht so tun, als gäbe es sie
    items.push({ note: `Höhere Qualität sperrt YouTube gerade${s.kind === 'progressive' ? ` – läuft als ${qualityLabel(s.maxHeight)}-Datei` : ''}.` });
    if (!state.account?.loggedIn) items.push({ label: 'Mit Google anmelden für bessere Qualität', icon: 'account', run: () => signIn() });
  }
  if (s?.client) {
    // Über welchen Weg das Video kam und was die anderen geliefert haben – hilft bei der Fehlersuche
    const way = `Geladen über ${s.client}${s.kind === 'sabr' ? '' : s.kind === 'progressive' ? ' (Datei)' : ''}${state.video?.id ? ` · ${state.video.id}` : ''}`;
    items.push({ note: [way, ...(s.attempts ?? []).filter((a) => !a.startsWith(s.client + ':'))].join('\n'), small: true });
  }
  return items;
}

/** Tonspuren: Original ist Standard, Synchronfassungen (auch automatisch übersetzte) wählbar. */
function audioItems() {
  const original = state.stream?.audioTracks?.find((t) => t.original);
  return player.audioTracks().map((t) => ({ label: audioName(t, original), checked: t.active, run: () => player.selectAudio(t) }));
}

function audioName(t, original = state.stream?.audioTracks?.find((x) => x.original)) {
  const isOriginal = original ? t.label === original.label : t.roles?.includes('main');
  const name = t.label || t.language || 'Tonspur';
  return isOriginal && !/original/i.test(name) ? `${name} (Original)` : name;
}

function bindLiveButton() {
  $('btnLive').addEventListener('click', () => {
    if (player.behindLiveMs > BEHIND_LIVE_MS) player.goLive();
  });
}

function bindSeek() {
  const seek = $('seek');
  const tip = $('seekTooltip');
  const fraction = (e) => {
    const r = seek.getBoundingClientRect();
    return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
  };
  let dragging = false;
  seek.addEventListener('mousemove', (e) => {
    if (!timeline()) return;
    showSeekTip(fraction(e));
  });
  seek.addEventListener('mouseleave', () => {
    if (!dragging) tip.hidden = true;
  });
  seek.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || dragging || !timeline()) return;
    e.preventDefault();
    dragging = true;
    seek.classList.add('dragging');
    const move = (ev) => {
      const f = fraction(ev);
      $('seekPlayed').style.width = f * 100 + '%';
      $('seekThumb').style.left = f * 100 + '%';
      showSeekTip(f);
    };
    const up = (ev) => {
      dragging = false;
      seek.classList.remove('dragging');
      tip.hidden = true;
      const t = timeline();
      if (t) player.seek(t.start + fraction(ev) * t.length);
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    move(e);
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
}

/**
 * Zeitleiste: bei Videos 0 … Dauer, bei Live-Streams das Fenster, in dem man zurückspulen kann (ab einer Minute –
 * Twitch hat nur Sekunden); sonst null.
 */
function timeline() {
  if (player.isLive) {
    const w = player.liveWindow;
    return w && w.end - w.start >= 60_000 ? { start: w.start, length: w.end - w.start, live: true } : null;
  }
  const d = player.durationMs;
  return d ? { start: 0, length: d, live: false } : null;
}

// Ab so viel Rückstand gilt ein Live-Stream als "zurückgespult" (Knopf LIVE wird grau und holt auf)
const BEHIND_LIVE_MS = 15_000;

/** Tooltip über der Zeitleiste: Vorschaubild (Storyboard von YouTube bzw. Twitch-VOD), Kapitel und Zeit. */
function showSeekTip(f) {
  const tip = $('seekTooltip');
  const t = timeline();
  if (!t) return;
  tip.hidden = false;
  if (t.live) {
    // Live: Abstand zum Live-Rand
    const behind = (1 - f) * t.length;
    $('seekTime').textContent = behind < 1000 ? 'Live' : '-' + durationMs(behind);
    $('seekChapter').hidden = true;
    $('seekPreview').hidden = true;
    placeSeekTip(f);
    return;
  }
  const total = t.length;
  const ms = f * total;
  $('seekTime').textContent = durationMs(ms);
  const chapters = currentChapters();
  const ci = chapterAt(chapters, ms);
  $('seekChapter').hidden = ci < 0;
  if (ci >= 0) $('seekChapter').textContent = chapters[ci].title;
  const frame = storyboardFrame(state.stream?.storyboard, ms, total);
  const preview = $('seekPreview');
  preview.hidden = !frame;
  if (frame) {
    preview.style.width = frame.width + 'px';
    preview.style.height = frame.height + 'px';
    preview.style.backgroundImage = `url(${JSON.stringify(frame.url)})`;
    preview.style.backgroundPosition = `-${frame.x}px -${frame.y}px`;
  }
  placeSeekTip(f);
}

function placeSeekTip(f) {
  const tip = $('seekTooltip');
  // Am Rand nicht abschneiden
  const width = $('seek').getBoundingClientRect().width;
  const half = (tip.offsetWidth || 0) / 2;
  tip.style.left = Math.min(Math.max(f * width, half), Math.max(half, width - half)) + 'px';
}

let lastChapterIndex = -2;

function renderTime() {
  const label = $('timeLabel');
  if (!state.video) return;
  // Aktuelles Kapitel neben der Zeit (wie auf youtube.com)
  const chapters = player.isLive ? [] : currentChapters();
  const ci = chapterAt(chapters, player.positionMs);
  if (ci !== lastChapterIndex) {
    lastChapterIndex = ci;
    $('chapterLabel').hidden = ci < 0;
    if (ci >= 0) $('chapterLabel').textContent = `· ${chapters[ci].title} ›`;
    for (const li of document.querySelectorAll('#infoBody .chapter')) li.classList.toggle('current', Number(li.dataset.index) === ci);
  }
  const live = $('btnLive');
  live.hidden = !player.isLive;
  if (player.isLive) {
    // Knopf "● LIVE": rot am Live-Rand, grau und klickbar, wenn zurückgespult (holt auf)
    const behind = player.behindLiveMs;
    const back = behind > BEHIND_LIVE_MS;
    live.classList.toggle('behind', back);
    live.title = back ? 'Zum Live-Rand springen' : 'Live';
    const since = isTwitch(state.video) ? state.details?.twitch?.startedAt : null;
    label.textContent = [back ? '-' + durationMs(behind) : '', since ? duration((Date.now() - since) / 1000) : ''].filter(Boolean).join(' · ');
  } else {
    const d = player.durationMs || Math.max(0, (state.video.durationSec ?? 0) * 1000);
    label.textContent = d ? `${durationMs(player.positionMs)} / ${durationMs(d)}` : durationMs(player.positionMs);
  }
  const t = timeline();
  const pct = (ms) => (t ? Math.min(100, Math.max(0, ((ms - t.start) / t.length) * 100)) : 0);
  const played = pct(player.positionMs);
  const buffered = pct(player.bufferedMs);
  $('seek').hidden = !t;
  $('seek').classList.toggle('live', Boolean(t?.live));
  if (!$('seek').classList.contains('dragging')) {
    $('seekPlayed').style.width = played + '%';
    $('seekThumb').style.left = played + '%';
  }
  $('seekBuffered').style.width = buffered + '%';
  $('miniProgress').style.width = played + '%';
  for (const u of document.querySelectorAll('.tw-uptime[data-since]')) u.textContent = duration((Date.now() - Number(u.dataset.since)) / 1000);
}

function renderStatus(status) {
  const playing = status === 'playing' || status === 'buffering';
  const ended = status === 'ended';
  for (const id of ['btnPlay', 'miniPlay']) setIcon($(id), ended ? 'replay' : playing && !video.paused ? 'pause' : 'play');
  $('btnPlay').title = playing ? 'Pause (k)' : 'Abspielen (k)';
  const cover = $('cover');
  cover.classList.toggle('show', status === 'loading');
  cover.classList.toggle('loading', status === 'loading');
  document.querySelector('.stage').classList.toggle('buffering', status === 'buffering');
  $('errorBox').hidden = status !== 'error';
  $('errorText').textContent = state.error ?? 'Wiedergabefehler';
  const reasons = status === 'error' ? state.errorDetails ?? [] : [];
  $('errorReasons').hidden = reasons.length === 0;
  $('errorReasons').replaceChildren(...reasons.map((r) => el('li', null, r)));
  renderSignInButton(status);
  $('btnTwitchSignIn').hidden = !(status === 'error' && state.errorTwitch?.signIn && !Twitch.account().loggedIn);
  $('btnTwitchChannel').hidden = !(status === 'error' && state.errorTwitch?.channel);
  $('btnRetry').textContent = state.errorTwitch?.channel ? 'Nochmal prüfen' : 'Erneut versuchen';
  if (status === 'paused' || status === 'ended' || status === 'error') $('controls').classList.add('show');
  else showControls();
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = playing ? 'playing' : status === 'paused' ? 'paused' : 'none';
}

const currentChannelId = () =>
  isTwitch(state.video)
    ? state.video.channelLogin || state.details?.twitch?.channelLogin || null
    : state.video?.channelId || (state.details?.id === state.video?.id ? state.details?.channelId : null) || null;

function renderTitle() {
  const v = state.video;
  $('vTitle').textContent = displayTitle(v);
  $('vTitle').title = displayTitle(v) !== (v?.title || '') ? `Original: ${v?.title || ''}` : '';
  if (v && state.settings?.dearrow && !isTwitch(v) && !branding.peek(v.id)) {
    // DeArrow-Titel nachladen; kommt einer, den Titel neu zeichnen
    branding.get(v.id, () => {
      if (state.video?.id === v.id) {
        renderTitle();
        renderInfo();
      }
    });
  }
  const t = isTwitch(v) ? state.details?.twitch : null;
  $('fsChannel').textContent = t ? [v.channelName || t.channelName, t.game?.displayName, t.isLive && t.viewers ? `${count(t.viewers)} Zuschauer` : null].filter(Boolean).join(' · ') : v?.channelName || '';
  $('fsChannel').classList.toggle('link', Boolean(currentChannelId()));
  $('fsChannel').title = currentChannelId() ? 'Zum Kanal' : '';
  document.title = v?.title ? `${v.title} – GX Tube` : 'GX Tube';
  renderCastChip();
  renderMiniInfo();
  updateMediaSession();
}

function renderCastChip() {
  const chip = $('castChip');
  chip.hidden = state.clients.length === 0;
  chip.replaceChildren(icon('castConnected'), el('span', null, state.clients.map((c) => c.name).join(', ')));
}

function renderSegments() {
  const box = $('seekSegments');
  box.replaceChildren();
  const d = player.durationMs || (state.video?.durationSec ?? 0) * 1000;
  const highlight = state.sponsor?.highlight;
  $('seekHighlight').hidden = !(d && highlight);
  if (d && highlight) {
    $('seekHighlight').style.left = (highlight.startMs / d) * 100 + '%';
  }
  if (!d) return;
  for (const s of state.segments) {
    const div = el('div', s.action === 'mute' ? 'mute' : null);
    div.style.left = (s.startMs / d) * 100 + '%';
    div.style.width = Math.max(0.2, ((s.endMs - s.startMs) / d) * 100) + '%';
    div.title = s.action === 'mute' ? `${s.label} (stumm)` : s.label;
    box.append(div);
  }
}
video.addEventListener('durationchange', () => {
  renderSegments();
  renderChapters();
});

/** Kapitel des Videos: von YouTube (Kanal oder automatisch), sonst aus SponsorBlock. */
function currentChapters() {
  if (!state.video || isTwitch(state.video)) return [];
  const d = state.details?.id === state.video.id ? state.details : null;
  if (d?.chapters?.length) return d.chapters;
  return state.sponsor?.chapters ?? [];
}

/** Trennstriche zwischen den Kapiteln auf der Zeitleiste. */
function renderChapters() {
  const box = $('seekChapters');
  box.replaceChildren();
  lastChapterIndex = -2;
  const d = player.durationMs || (state.video?.durationSec ?? 0) * 1000;
  if (!d) return;
  for (const c of currentChapters()) {
    if (c.startMs <= 0 || c.startMs >= d) continue;
    const gap = el('div');
    gap.style.left = (c.startMs / d) * 100 + '%';
    box.append(gap);
  }
}

function renderVolume() {
  const v = player.userMuted ? 0 : Math.round(video.volume * 100);
  setIcon($('btnMute'), v === 0 ? 'volumeOff' : v < 50 ? 'volumeLow' : 'volume');
  if (document.activeElement !== $('volumeSlider')) $('volumeSlider').value = String(v);
}

/** Abzeichen am Zahnrad wie auf youtube.com: HD ab 720p, 4K ab 2160p (was wirklich zu sehen ist). */
function renderQualityButton() {
  const h = Math.min(video.videoHeight, video.videoWidth) || player.currentHeight() || 0;
  const badge = h >= 2160 ? '4K' : h >= 1440 ? 'QHD' : h >= 720 ? 'HD' : '';
  $('gearBadge').hidden = !badge;
  $('gearBadge').textContent = badge;
  $('btnGear').title = h ? `Einstellungen · ${qualityLabel(h)}` : 'Einstellungen';
}

function renderFullscreenButton() {
  setIcon($('btnFull'), state.fullscreen ? 'fullscreenExit' : 'fullscreen');
}

let flashTimer = null;
function flash(name) {
  const f = $('centerFlash');
  f.classList.remove('text');
  f.replaceChildren(icon(name));
  f.classList.remove('show');
  void f.offsetWidth;
  f.classList.add('show');
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => f.classList.remove('show'), 700);
}

/** Kurz in der Mitte: Text statt Symbol (Geschwindigkeit). */
function flashText(text) {
  const f = $('centerFlash');
  f.classList.add('text');
  f.replaceChildren(el('span', null, text));
  f.classList.remove('show');
  void f.offsetWidth;
  f.classList.add('show');
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => f.classList.remove('show'), 700);
}

let volumeToast = null;
function showVolumeHint() {
  clearTimeout(volumeToast);
  volumeToast = setTimeout(() => toast(`Lautstärke: ${player.userMuted ? 'stumm' : Math.round(video.volume * 100) + ' %'}${player.forcedMute.has('ad') ? ' (nach der Werbung)' : ''}`), 150);
}

let queueFolded = false;

/** Warteschlange rechts über den Empfehlungen – nur, wenn mehr als ein Video drin ist (wie eine Playlist). */
function renderQueue() {
  const { items, index } = state.queue;
  const panel = $('queuePanel');
  panel.hidden = items.length <= 1 || isTwitch(state.video);
  $('queueSub').textContent = items.length ? `${index + 1} / ${items.length}` : 'Leer';
  $('btnQueueClear').hidden = items.length - index <= 1;
  panel.classList.toggle('folded', queueFolded);
  setIcon($('btnQueueFold'), queueFolded ? 'chevronDown' : 'chevronUp');
  $('btnQueueFold').title = queueFolded ? 'Ausklappen' : 'Einklappen';
  if (panel.hidden) return;
  const ol = $('queueList');
  ol.replaceChildren();
  items.forEach((v, i) => {
    const li = el('li', 'q-item' + (i === index ? ' current' : ''));
    const img = el('img');
    img.src = v.thumbnail || (isTwitch(v) ? '' : `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg`);
    img.alt = '';
    img.loading = 'lazy';
    const text = el('div', 'q-text');
    const title = el('div', 'q-title');
    applyBranding(v, title);
    text.append(title, el('div', 'q-meta', [v.channelName, v.durationSec > 0 ? duration(v.durationSec) : '', v.autoplay ? 'Autoplay' : ''].filter(Boolean).join(' • ')));
    const rm = el('button', 'icon-btn q-remove');
    rm.title = 'Entfernen';
    rm.append(icon('close'));
    rm.addEventListener('click', (e) => {
      e.stopPropagation();
      gx.remove(i);
    });
    li.append(el('span', 'q-num', i === index ? '▶' : String(i + 1)), img, text, rm);
    li.addEventListener('click', () => gx.jump(i));
    ol.append(li);
  });
  ol.querySelector('.current')?.scrollIntoView({ block: 'nearest' });
}

// Empfehlungen rechts: Filter-Chips wie auf youtube.com ("Alle", "Von <Kanal>", "Ähnlich", "Angesehen")
let relatedFilter = 'all';
let watchedIds = new Set();
let watchedAt = 0;

async function refreshWatched() {
  if (Date.now() - watchedAt < 60_000) return;
  watchedAt = Date.now();
  const seen = await gx.history().catch(() => null);
  if (seen) watchedIds = new Set(seen.map((h) => h.video.id));
}

function renderRelated() {
  const box = $('relatedBox');
  const v = state.video;
  const all = (state.details?.id === v?.id ? state.details?.related ?? [] : []).filter((x) => !x.isShort);
  box.hidden = !v || isTwitch(v);
  if (box.hidden) return;
  const channelId = currentChannelId();
  const channelName = state.details?.channelName || v.channelName;
  const fromChannel = all.filter((x) => channelId && x.channelId === channelId);
  const watched = all.filter((x) => watchedIds.has(x.id));
  const filters = [['all', 'Alle', all]];
  if (fromChannel.length) filters.push(['channel', `Von ${channelName}`, fromChannel]);
  if (fromChannel.length && fromChannel.length < all.length) filters.push(['similar', 'Ähnlich', all.filter((x) => !fromChannel.includes(x))]);
  if (watched.length) filters.push(['watched', 'Angesehen', watched]);
  if (!filters.some(([k]) => k === relatedFilter)) relatedFilter = 'all';
  $('relatedChips').hidden = filters.length < 2;
  $('relatedChips').replaceChildren(
    ...filters.map(([key, label]) => {
      const b = el('button', 'tw-chip' + (key === relatedFilter ? ' active' : ''), label);
      b.addEventListener('click', () => {
        relatedFilter = key;
        renderRelated();
      });
      return b;
    }),
  );
  const list = filters.find(([k]) => k === relatedFilter)[2];
  const wrap = $('relatedList');
  if (!list.length) {
    if (state.details?.id === v.id) wrap.replaceChildren(el('p', 'info-note related-empty', 'Keine Empfehlungen'));
    else wrap.replaceChildren(...skeletons('rel', 8));
    return;
  }
  wrap.replaceChildren(...list.map((x) => relatedItem(x)));
  refreshWatched().then(() => {
    if (state.video === v && watchedIds.size && !$('relatedChips').querySelector('button:last-child')?.textContent.includes('Angesehen') && all.some((x) => watchedIds.has(x.id))) renderRelated();
  });
}

/** Empfehlung rechts: Bild mit Dauer, Titel, Kanal (mit Haken), Aufrufe und Alter. */
function relatedItem(v) {
  const row = el('div', 'rel-item');
  const thumb = el('div', 'rel-thumb');
  const img = el('img');
  img.src = v.thumbnail || `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg`;
  img.alt = '';
  img.loading = 'lazy';
  thumb.append(img, lengthBadge(v) ?? '');
  const text = el('div', 'rel-text');
  const title = el('div', 'rel-title');
  const channel = el('div', 'rel-meta');
  const name = el('span', v.channelId ? 'card-channel' : null, v.channelName || '');
  if (v.channelId) {
    name.addEventListener('click', (e) => {
      e.stopPropagation();
      openChannel(v.channelId, v.channelName);
    });
  }
  channel.append(name);
  if (v.verified) channel.append(verifiedMark());
  text.append(title, channel);
  const rest = [v.viewsText, v.publishedText || (v.publishedAt ? relativeTime(v.publishedAt) : '')].filter(Boolean).join(' • ');
  if (rest) text.append(el('div', 'rel-meta', rest));
  applyBranding(v, title, img);
  const more = el('button', 'icon-btn card-menu');
  more.title = 'Mehr';
  more.append(icon('more'));
  more.addEventListener('click', (e) => {
    e.stopPropagation();
    openMenu(more, [
      { icon: 'playNext', label: 'Als Nächstes abspielen', run: () => gx.add(toRef(v), true) },
      { icon: 'addQueue', label: 'Zur Warteschlange hinzufügen', run: () => gx.add(toRef(v), false) },
      laterItem(v),
      { icon: 'open', label: 'Auf youtube.com öffnen', run: () => gx.openExternal(`https://www.youtube.com/watch?v=${v.id}`) },
    ]);
  });
  thumb.append(laterButton(v));
  row.append(thumb, text, more);
  row.addEventListener('click', () => gx.play(toRef(v), null));
  return row;
}

function verifiedMark() {
  const m = el('span', 'verified');
  m.title = 'Bestätigt';
  m.append(icon('verified'));
  return m;
}

function updateMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const v = state.video;
  if (!v) {
    navigator.mediaSession.metadata = null;
    return;
  }
  navigator.mediaSession.metadata = new MediaMetadata({
    title: v.title || 'GX Tube',
    artist: v.channelName || '',
    artwork: v.thumbnail || !isTwitch(v) ? [{ src: v.thumbnail || `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`, sizes: '480x360' }] : [],
  });
}

function bindMediaKeys() {
  if (!('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession;
  ms.setActionHandler('play', () => player.play());
  ms.setActionHandler('pause', () => player.pause());
  ms.setActionHandler('nexttrack', () => gx.next());
  ms.setActionHandler('previoustrack', () => gx.previous(player.positionMs));
  ms.setActionHandler('seekto', (d) => player.seek(d.seekTime * 1000));
}

// ------------------------------------------------------------------ Untertitel

/** Untertitel in der bevorzugten Sprache (Einstellungen); von Hand erstellte vor automatisch erzeugten. */
function preferredCaption(tracks) {
  if (!tracks.length) return null;
  const lang = state.settings?.captionLang ?? 'de';
  if (!lang) return tracks.find((t) => !t.auto) ?? tracks[0];
  const match = (t) => t.lang === lang || t.lang.startsWith(lang + '-');
  return tracks.find((t) => match(t) && !t.auto) ?? tracks.find(match) ?? null;
}

function renderCaptionsButton() {
  const btn = $('btnCaptions');
  btn.hidden = state.captionTracks.length === 0;
  btn.classList.toggle('active', Boolean(player.caption));
  btn.title = player.caption ? 'Untertitel ausschalten (u)' : 'Untertitel (u)';
}

async function selectCaption(track, { quiet = false } = {}) {
  const token = state.token;
  try {
    if (!(await player.setCaption(track))) return; // inzwischen etwas anderes gewählt
    if (token === state.token && !quiet) toast(track ? `Untertitel: ${track.label}` : 'Untertitel aus');
  } catch (err) {
    if (token === state.token && !quiet) toast('Untertitel konnten nicht geladen werden: ' + cleanError(err));
  }
  renderCaptionsButton();
}

function captionItems() {
  const items = [{ label: 'Aus', checked: !player.caption, run: () => selectCaption(null) }];
  for (const t of state.captionTracks) items.push({ label: t.label, checked: player.caption === t.key, run: () => selectCaption(t) });
  return items;
}

function toggleCaptions() {
  if (player.caption) return selectCaption(null);
  const track = preferredCaption(state.captionTracks) ?? state.captionTracks.find((t) => !t.auto) ?? state.captionTracks[0];
  if (track) selectCaption(track);
}

/** Nach dem Laden: Untertitel gleich einschalten, wenn so eingestellt und die Sprache da ist. */
function autoCaptions(token) {
  if (token !== state.token || !state.settings?.captions) return;
  const track = preferredCaption(state.captionTracks);
  if (track) selectCaption(track, { quiet: true });
}

// ------------------------------------------------------------------ Infos, Kapitel, Kommentare

/** Kapitel-Label neben der Zeit: zu den Kapiteln unter dem Video. */
function showChapters() {
  if (state.fullscreen) gx.setFullscreen(false);
  if (state.watch !== 'full') setWatch('full');
  $('infoBody').querySelector('.info-chapters')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function openCurrentChannel() {
  const id = currentChannelId();
  if (!id) return;
  if (state.fullscreen) gx.setFullscreen(false);
  if (isTwitch(state.video)) Twitch.openChannel(id, state.video?.channelName || state.details?.twitch?.channelName);
  else openChannel(id, state.details?.channelName || state.video?.channelName);
}

function infoContainers() {
  let main = $('infoMain');
  let comments = $('infoComments');
  if (!main || !comments) {
    main = el('div', 'info-main');
    main.id = 'infoMain';
    comments = el('div', 'info-comments');
    comments.id = 'infoComments';
    $('infoBody').replaceChildren(main, comments);
  }
  return { main, comments };
}

function iconChip(name, text, cls = 'chip') {
  const c = el('span', cls);
  c.append(icon(name), el('span', null, text));
  return c;
}

let descOpen = false;

/**
 * Unter dem Video (wie youtube.com/watch): Titel, Kanalzeile mit Bild, Abonnenten, „Abonnieren“, Daumen-Pill,
 * Teilen und Mehr – darunter die aufklappbare Beschreibung mit Aufrufen, Datum, Hinweisen und Kapiteln, dann die Kommentare.
 */
function renderInfo() {
  const { main, comments } = infoContainers();
  const v = state.video;
  main.replaceChildren();
  if (!v) {
    comments.replaceChildren();
    return;
  }
  if (isTwitch(v)) {
    renderTwitchInfo(v, main);
    comments.replaceChildren();
    return;
  }
  const d = state.details?.id === v.id ? state.details : null;

  const original = v.title || d?.title || '';
  const shown = displayTitle(v) || original;
  const title = el('h1', 'info-title', shown);
  if (original && shown !== original) title.title = `Original: ${original}`;
  main.append(title);

  const row = el('div', 'owner-row');
  const channelId = currentChannelId();
  const channelName = d?.channelName || v.channelName || '';
  const owner = el('div', 'info-channel');
  const avatar = el('img', 'info-avatar');
  if (d?.channelAvatar) avatar.src = d.channelAvatar;
  avatar.alt = '';
  const text = el('div', 'info-channel-text');
  const name = el('b', channelId ? 'link' : null);
  name.id = 'vChannel';
  name.append(el('span', null, channelName));
  if (d?.channelVerified) name.append(verifiedMark());
  if (channelId) {
    name.title = 'Zum Kanal';
    name.addEventListener('click', () => openCurrentChannel());
    avatar.classList.add('link');
    avatar.addEventListener('click', () => openCurrentChannel());
  }
  text.append(name);
  if (d?.subscribersText) text.append(el('span', null, d.subscribersText));
  owner.append(avatar, text);
  if (channelId) owner.append(subscribeButton({ id: channelId, name: channelName, thumbnail: d?.channelAvatar ?? null }));
  row.append(owner);

  const actions = el('div', 'info-actions');
  const votes = state.votes?.videoId === v.id ? state.votes : null;
  if (d?.likeCount != null || votes?.dislikes != null) {
    const pill = el('div', 'like-pill');
    const like = iconChip('thumbUp', d?.likeCount != null ? count(d.likeCount) : '', 'like');
    like.title = 'Mag ich';
    pill.append(like);
    if (votes?.dislikes != null) {
      const dislike = iconChip('thumbDown', count(votes.dislikes), 'dislike');
      dislike.title = 'Mag ich nicht – Schätzung von Return YouTube Dislike';
      pill.append(dislike);
    }
    actions.append(pill);
  }
  const share = el('button', 'pill ghost action-pill');
  share.append(icon('share'), el('span', null, 'Teilen'));
  share.addEventListener('click', (e) => {
    e.stopPropagation();
    openShareMenu(share);
  });
  const save = el('button', 'pill ghost action-pill');
  const drawSave = () => {
    const on = state.later.has(v.id);
    save.replaceChildren(icon(on ? 'bookmark' : 'bookmarkOutline'), el('span', null, on ? 'Gemerkt' : 'Merken'));
    save.title = on ? 'Aus „Später ansehen“ entfernen' : 'Später ansehen';
  };
  drawSave();
  save.addEventListener('click', () => setLater(v, !state.later.has(v.id)).then(drawSave));
  const more = el('button', 'pill ghost action-pill round');
  more.title = 'Mehr';
  more.append(icon('more'));
  more.addEventListener('click', (e) => {
    e.stopPropagation();
    openMenu(more, [
      { icon: 'miniplayer', label: 'Miniplayer', run: () => setWatch('mini') },
      { icon: 'theater', label: state.settings?.theater ? 'Standardansicht' : 'Kinomodus', run: () => setTheater(!state.settings?.theater) },
      { icon: 'stats', label: 'Statistiken für Interessierte', run: () => toggleStats(true) },
      { icon: 'open', label: 'Auf youtube.com öffnen', run: () => gx.openExternal(`https://www.youtube.com/watch?v=${v.id}`) },
    ]);
  });
  actions.append(share, save, more);
  row.append(actions);
  main.append(row);

  // Beschreibung: Aufrufe und Datum fett, Hinweise (SponsorBlock), Text auf drei Zeilen – Klick klappt auf
  const box = el('div', 'desc-box' + (descOpen ? ' open' : ''));
  const meta = el('div', 'desc-meta', [d?.viewsText, d?.dateText || d?.relativeDate].filter(Boolean).join('  ') || (d ? '' : 'Lädt …'));
  box.append(meta);
  const chips = el('div', 'info-chips');
  if (state.sponsor?.full) chips.append(el('span', 'chip warn', state.sponsor.full.label));
  const highlight = state.sponsor?.highlight;
  if (highlight) {
    const b = el('button', 'chip action');
    b.append(icon('flag'), el('span', null, `Zum Highlight (${durationMs(highlight.startMs)})`));
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      player.seekToHighlight(highlight.startMs);
    });
    chips.append(b);
  }
  if (chips.childElementCount) box.append(chips);
  if (d?.description) {
    const desc = el('div', 'info-desc' + (descOpen ? '' : ' collapsed'));
    appendRichText(desc, d.description);
    box.append(desc);
    const toggle = el('button', 'link-btn desc-toggle', descOpen ? 'Weniger anzeigen' : '…mehr');
    toggle.addEventListener('click', (e) => {
      e.stopPropagation();
      descOpen = !descOpen;
      renderInfo();
    });
    box.append(toggle);
    box.addEventListener('click', (e) => {
      if (descOpen || e.target.closest('a, button, .chapter') || getSelection()?.toString()) return;
      descOpen = true;
      renderInfo();
    });
  }
  const chapters = currentChapters();
  if (chapters.length) {
    const sec = el('div', 'info-chapters');
    sec.append(el('h4', null, d?.chapters?.length ? 'Kapitel' : 'Kapitel (SponsorBlock)'));
    const ol = el('ol', 'chapter-list');
    const current = chapterAt(chapters, player.positionMs);
    chapters.forEach((c, i) => {
      const li = el('li', 'chapter' + (i === current ? ' current' : ''));
      li.dataset.index = String(i);
      if (c.thumbnail) {
        const img = el('img');
        img.src = c.thumbnail;
        img.alt = '';
        img.loading = 'lazy';
        li.append(img);
      }
      const t = el('div', 'chapter-text');
      t.append(el('span', 'chapter-title', c.title), el('span', 'chapter-time', durationMs(c.startMs)));
      li.append(t);
      li.addEventListener('click', () => player.seek(c.startMs));
      ol.append(li);
    });
    sec.append(ol);
    box.append(sec);
  }
  main.append(box);

  // Kommentare: erst, wenn das Video läuft und man in ihre Nähe scrollt (spart Daten, das Video startet schneller)
  if (state.comments?.videoId !== v.id) comments.replaceChildren();
  maybeLoadComments();
}

function maybeLoadComments() {
  const v = state.video;
  const box = $('infoComments');
  if (!v || isTwitch(v) || !box || !state.stream || state.comments?.videoId === v.id || state.view !== 'watch') return;
  if (box.getBoundingClientRect().top < window.innerHeight + 600) loadComments();
}

/** Teilen: Link (auch ab der aktuellen Stelle) kopieren oder auf youtube.com öffnen. */
function openShareMenu(anchor) {
  const v = state.video;
  if (!v) return;
  const t = Math.floor(player.positionMs / 1000);
  const url = `https://youtu.be/${v.id}`;
  const items = [{ icon: 'link', label: 'Link kopieren', run: () => copyText(url) }];
  if (!player.isLive && t > 0) items.push({ icon: 'link', label: `Link ab ${durationMs(t * 1000)} kopieren`, run: () => copyText(`${url}?t=${t}`) });
  items.push({ icon: 'open', label: 'Auf youtube.com öffnen', run: () => gx.openExternal(`https://www.youtube.com/watch?v=${v.id}${!player.isLive && t > 0 ? `&t=${t}s` : ''}`) });
  openMenu(anchor, items);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Link kopiert');
  } catch {
    toast('Kopieren ging nicht');
  }
}

/** Text mit klickbaren Links (YouTube-Videos laufen in GX Tube) und Zeitstempeln (springen im Video). */
function appendRichText(target, text) {
  for (const part of textParts(text)) {
    if (part.type === 'link') {
      const a = el('a', 'rich-link', part.text);
      a.href = '#';
      a.title = part.url;
      a.addEventListener('click', (e) => {
        e.preventDefault();
        openLink(part.url);
      });
      target.append(a);
    } else if (part.type === 'time') {
      const a = el('a', 'rich-time', part.text);
      a.href = '#';
      a.addEventListener('click', (e) => {
        e.preventDefault();
        player.seek(part.ms);
      });
      target.append(a);
    } else {
      target.append(document.createTextNode(part.text));
    }
  }
}

function openLink(url) {
  const id = videoIdFromUrl(url);
  if (id && id === state.video?.id) {
    const t = startFromUrl(url);
    if (t != null) player.seek(t);
    return;
  }
  if (id) {
    gx.play({ id, title: '', channelName: '', channelId: null, thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, durationSec: -1, isLive: false }, null);
    return;
  }
  gx.openExternal(url);
}

async function loadComments(sort = 'TOP_COMMENTS') {
  const v = state.video;
  if (!v || isTwitch(v)) return;
  const c = { videoId: v.id, sort, items: [], next: null, count: '', loading: true, error: null };
  state.comments = c;
  renderComments();
  try {
    const res = await gx.comments(v.id, sort);
    if (state.comments !== c) return;
    c.items = res.items;
    c.next = res.next;
    c.count = res.count;
  } catch (err) {
    if (state.comments !== c) return;
    const msg = cleanError(err);
    // Livestreams haben statt Kommentaren den Chat – YouTube liefert dann eine leere Kommentarseite
    const off = /disabled|deaktiviert|turned off|ausgeschaltet|did not have any content/i.test(msg);
    c.error = off ? (state.video?.isLive || player.isLive ? 'Bei Livestreams gibt es keine Kommentare.' : 'Die Kommentare sind deaktiviert.') : 'Kommentare konnten nicht geladen werden: ' + msg;
  } finally {
    if (state.comments === c) {
      c.loading = false;
      renderComments();
    }
  }
}

/** Weitere Kommentare: beim Scrollen von selbst – oder über den Knopf ([asked]). */
async function loadMoreComments({ asked = false } = {}) {
  const c = state.comments;
  if (!c || c.loading || !c.next || state.view !== 'watch') return;
  if (!asked && c.retryAt > Date.now()) return;
  c.loading = true;
  renderComments();
  try {
    const res = await gx.commentsMore(c.next);
    if (state.comments !== c) return;
    c.items = [...c.items, ...res.items];
    c.next = res.next;
  } catch (err) {
    // Netz kurz weg: Knopf stehen lassen, beim Scrollen erst nach einer Pause wieder
    c.retryAt = Date.now() + 5000;
    if (asked && state.comments === c) toast('Kommentare konnten nicht geladen werden: ' + cleanError(err));
  } finally {
    if (state.comments === c) {
      c.loading = false;
      renderComments();
    }
  }
}

function renderComments() {
  const box = $('infoComments');
  if (!box) return;
  const c = state.comments;
  const v = state.video;
  box.replaceChildren();
  if (!v || isTwitch(v) || !c || c.videoId !== v.id) return;
  const head = el('div', 'comments-head');
  head.append(el('h4', null, c.count ? `${c.count} Kommentare` : 'Kommentare'));
  const sort = el('button', 'pill small ghost');
  sort.title = 'Sortierung wechseln';
  sort.append(icon('sort'), el('span', null, c.sort === 'NEWEST_FIRST' ? 'Neueste zuerst' : 'Top-Kommentare'));
  sort.addEventListener('click', () => loadComments(c.sort === 'NEWEST_FIRST' ? 'TOP_COMMENTS' : 'NEWEST_FIRST'));
  head.append(sort);
  box.append(head);
  if (c.error) {
    box.append(el('p', 'info-note', c.error));
    return;
  }
  const list = el('div', 'comment-list');
  for (const item of c.items) list.append(commentItem(item));
  box.append(list);
  if (c.loading) box.append(...skeletons('comment', c.items.length ? 2 : 5));
  else if (c.next) {
    const more = el('button', 'pill small ghost comments-more', 'Weitere Kommentare');
    more.addEventListener('click', () => loadMoreComments({ asked: true }));
    box.append(more);
  } else if (!c.items.length) box.append(el('p', 'info-note', 'Noch keine Kommentare.'));
}

function commentItem(cm, reply = false) {
  const row = el('div', 'comment' + (reply ? ' reply' : ''));
  const avatar = el('img', 'comment-avatar');
  if (cm.avatar) avatar.src = cm.avatar;
  avatar.alt = '';
  avatar.loading = 'lazy';
  const body = el('div', 'comment-body');
  const head = el('div', 'comment-head');
  const author = el('b', cm.byOwner ? 'owner' : null, cm.author || 'Unbekannt');
  if (cm.authorId) {
    author.classList.add('card-channel');
    author.addEventListener('click', () => {
      if (state.fullscreen) gx.setFullscreen(false);
      openChannel(cm.authorId, cm.author);
    });
  }
  head.append(author);
  if (cm.published) head.append(el('span', null, cm.published));
  if (cm.pinned) head.append(iconChip('pin', 'Angepinnt', 'comment-flag'));
  const text = el('div', 'comment-text');
  appendRichText(text, cm.text);
  const meta = el('div', 'comment-meta');
  if (cm.likes) meta.append(iconChip('thumbUp', cm.likes, 'lite'));
  if (cm.hearted) meta.append(el('span', 'comment-heart', '♥ vom Kanal'));
  body.append(head, text, meta);
  if (cm.replies) {
    // Geladene Antworten am Kommentar merken (überlebt das Neuzeichnen der Liste)
    const r = (cm.replyState ??= { items: [], next: cm.replies, loading: false });
    const box = el('div', 'comment-replies');
    for (const item of r.items) box.append(commentItem(item, true));
    const btn = el('button', 'link-btn', r.items.length ? 'Weitere Antworten' : cm.replyCount ? `${cm.replyCount} Antworten` : 'Antworten anzeigen');
    btn.hidden = !r.next;
    btn.addEventListener('click', async () => {
      if (!r.next || r.loading) return;
      r.loading = true;
      btn.textContent = 'Lädt …';
      try {
        const res = await gx.commentReplies(r.next);
        r.items.push(...res.items);
        r.next = res.next;
        for (const item of res.items) box.append(commentItem(item, true));
        btn.textContent = 'Weitere Antworten';
        btn.hidden = !r.next;
      } catch {
        btn.textContent = 'Antworten konnten nicht geladen werden';
      } finally {
        r.loading = false;
      }
      // Liste inzwischen neu gezeichnet (weitere Kommentare geladen): dort fehlen die Antworten noch
      if (!box.isConnected) renderComments();
    });
    body.append(box, btn);
  }
  row.append(avatar, body);
  return row;
}

/** Return YouTube Dislike: Dislike-Zahl des aktuellen Videos (nur wenn eingeschaltet). */
async function loadVotes() {
  const v = state.video;
  if (!v || isTwitch(v) || !state.settings?.returnDislike || state.votes?.videoId === v.id) return;
  const marker = { videoId: v.id, likes: null, dislikes: null };
  state.votes = marker;
  const res = await gx.votes(v.id).catch(() => null);
  if (state.votes !== marker) return;
  state.votes = { videoId: v.id, likes: res?.likes ?? null, dislikes: res?.dislikes ?? null };
  renderInfo();
}

// ------------------------------------------------------------------ Tastatur

function bindKeys() {
  bindMediaKeys();
  document.addEventListener('keydown', (e) => {
    if (!$('signInDialog').hidden) {
      if (e.key === 'Escape') closeSignInDialog();
      return;
    }
    if (Twitch.dialogOpen()) {
      if (e.key === 'Escape') Twitch.closeLoginDialog();
      return;
    }
    if (e.target.matches('input[type=text], input[type=search], select, textarea, [contenteditable]')) return;
    // Zurück/Vorwärts wie im Browser
    if ((e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) || e.key === 'BrowserBack' || e.key === 'BrowserForward') {
      e.preventDefault();
      navGo(e.key === 'ArrowLeft' || e.key === 'BrowserBack' ? -1 : 1);
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (state.view !== 'watch' || state.watch !== 'full' || !state.video) {
      if (e.key === '/') {
        e.preventDefault();
        $('searchInput').focus();
      }
      return;
    }
    const k = e.key;
    let handled = true;
    // Gehaltene Taste: Umschalter (Pause, Stumm, Vollbild …) nur einmal – Pfeile und Einzelbilder dürfen wiederholen
    if (e.repeat && k !== ' ' && !/^(Arrow|[jlJL,.<>]$)/.test(k)) {
      e.preventDefault();
      return;
    }
    if (k === ' ') {
      // Kurz: Pause/Weiter beim Loslassen · gehalten: so lange 2× (wie auf youtube.com)
      if (!e.repeat) spaceDown = true;
      else if (spaceDown) startBoost();
    } else if (k === 'k' || k === 'K') {
      player.togglePlay();
      flash(video.paused ? 'pause' : 'play');
    } else if (k === 's' || k === 'S') saveFrame();
    else if (k === 'ArrowRight') player.seekBy(5000);
    else if (k === 'ArrowLeft') player.seekBy(-5000);
    else if (k === 'l' || k === 'L') player.seekBy(10000);
    else if (k === 'j' || k === 'J') player.seekBy(-10000);
    else if (k === 'ArrowUp') { player.volumeBy(5); showVolumeHint(); }
    else if (k === 'ArrowDown') { player.volumeBy(-5); showVolumeHint(); }
    else if (k === 'm' || k === 'M') player.setMuted(!player.userMuted);
    else if (k === 'f' || k === 'F') gx.setFullscreen(!state.fullscreen);
    else if (k === 't' || k === 'T') setTheater(!state.settings?.theater);
    else if (k === 'i' || k === 'I') setWatch('mini');
    else if ((k === 'c' || k === 'C') && chatAvailable(state.video)) toggleChat();
    else if ((k === 'c' || k === 'C' || k === 'u' || k === 'U') && state.captionTracks.length) toggleCaptions();
    else if (k === 'N' && e.shiftKey) gx.next();
    else if (k === 'P' && e.shiftKey) gx.previous(player.positionMs);
    else if (k === ',' || k === '.') stepFrame(k === '.' ? 1 : -1);
    else if (k === '<' || k === '>') stepSpeed(k === '>' ? 1 : -1);
    else if (k === 'Home') player.seek(timeline()?.start ?? 0);
    else if (k === 'End') {
      if (player.isLive) player.goLive();
      else if (player.durationMs) player.seek(player.durationMs);
    } else if (k === '/') $('searchInput').focus();
    else if (k === 'Escape') {
      if (!$('menu').hidden) closeMenu();
      else if (state.fullscreen) gx.setFullscreen(false);
      else if (!$('stats').hidden) toggleStats(false);
      else if (state.settings?.theater && isTwitch(state.video)) setTheater(false);
      else setWatch('mini');
    } else if (/^[0-9]$/.test(k) && player.durationMs) player.seek((Number(k) / 10) * player.durationMs);
    else handled = false;
    if (handled) {
      e.preventDefault();
      showControls();
    }
  });
}

let spaceDown = false;
let boost = null; // Geschwindigkeit von vorher, solange 2× gehalten wird

/** Leertaste oder Maustaste gehalten: 2×, bis man loslässt. */
function startBoost() {
  if (boost != null || player.isLive || video.paused || !state.video) return;
  boost = video.playbackRate;
  video.playbackRate = Math.max(2, boost);
  $('boost').textContent = `${speedLabel(video.playbackRate)} ▸▸`;
  $('boost').hidden = false;
}

function endBoost() {
  if (boost == null) return false;
  if (video.playbackRate !== boost) video.playbackRate = boost;
  boost = null;
  $('boost').hidden = true;
  return true;
}

function bindBoost() {
  document.addEventListener('keyup', (e) => {
    if (e.key !== ' ' || !spaceDown) return;
    spaceDown = false;
    if (endBoost()) return;
    player.togglePlay();
    flash(video.paused ? 'pause' : 'play');
  });
  let hold = null;
  let held = false;
  const stage = document.querySelector('.stage');
  const drop = () => {
    clearTimeout(hold);
    hold = null;
    if (endBoost()) held = true;
  };
  stage.addEventListener('mousedown', (e) => {
    held = false;
    if (e.button !== 0 || state.watch !== 'full' || e.target.closest('button, input, .seek, .menu, .stats, .error-box')) return;
    clearTimeout(hold);
    hold = setTimeout(startBoost, 500);
  });
  window.addEventListener('mouseup', drop);
  window.addEventListener('blur', () => {
    spaceDown = false;
    drop();
  });
  // Der Klick nach dem Halten soll nicht auch noch anhalten
  stage.addEventListener('click', (e) => {
    if (!held) return;
    held = false;
    e.stopPropagation();
  }, true);
}

/** Einzelbild vor/zurück (Tasten . und ,) – hält an, wie auf youtube.com. */
function stepFrame(dir) {
  if (player.isLive || !state.video) return;
  player.pause();
  const fps = player.stats().frameRate || 30;
  player.seek(player.positionMs + (dir * 1000) / fps);
}

const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 3];

/** Geschwindigkeit eine Stufe hoch/runter (Tasten > und <). */
function stepSpeed(dir) {
  if (player.isLive) return;
  const cur = video.playbackRate;
  const next = dir > 0 ? SPEEDS.find((x) => x > cur + 0.001) : [...SPEEDS].reverse().find((x) => x < cur - 0.001);
  if (!next) return;
  player.setSpeed(next);
  flashText(next === 1 ? '1×' : speedLabel(next));
}

// ------------------------------------------------------------------ Einstellungen

function toggleRow(label, hint, key) {
  const row = el('div', 'set-row');
  const l = el('div', 'label');
  l.append(el('b', null, label));
  if (hint) l.append(el('span', null, hint));
  const t = el('label', 'toggle');
  const input = el('input');
  input.type = 'checkbox';
  input.checked = Boolean(state.settings[key]);
  input.addEventListener('change', async () => {
    state.settings = await gx.setSettings({ [key]: input.checked });
    if (key === 'sponsorBlock' || key === 'captions') renderSettings();
    if (key === 'dearrow') {
      branding.clear();
      renderTitle();
    }
    if (key === 'returnDislike') loadVotes();
    if (key === 'ambientMode') updateAmbient();
    if (key === 'castBanner') renderHero();
    if (key === 'showShorts') renderGuide();
    if (key === 'twitchAdSpoofing' || key === 'twitchArchive') syncAdBlock(state.settings);
  });
  t.append(input, el('span', 'track'));
  row.append(l, t);
  return row;
}

/** Playlist-Proxy des Werbeblockers: Modus und eigene Adressen. */
function proxyRows(s) {
  const frag = document.createDocumentFragment();
  const row = el('div', 'set-row');
  const label = el('div', 'label');
  label.append(
    el('b', null, 'Werbefreier Proxy'),
    el('span', null, 'Holt die Stream-Playlist über einen Server in einem Land ohne Twitch-Werbung. Über den Proxy laufen nur die Playlists – das Video, dein Konto und deine Geräte-ID nie. Der Proxy sieht aber, welchen Kanal du schaust. „Als Notlösung“ fragt ihn nur, wenn keine eigene Sitzung werbefrei ist'),
  );
  const sel = el('select');
  for (const [value, text] of [['fallback', 'Als Notlösung'], ['always', 'Immer'], ['off', 'Aus']]) {
    const o = el('option', null, text);
    o.value = value;
    o.selected = (s.twitchProxyMode ?? 'fallback') === value;
    sel.append(o);
  }
  sel.addEventListener('change', async () => {
    state.settings = await gx.setSettings({ twitchProxyMode: sel.value });
    syncAdBlock(state.settings);
    renderSettings();
  });
  row.append(label, sel);
  frag.append(row);
  if ((s.twitchProxyMode ?? 'fallback') === 'off') return frag;
  const urlRow = el('div', 'set-row');
  const urlLabel = el('div', 'label');
  urlLabel.append(
    el('b', null, 'Proxy-Adressen'),
    el('span', null, 'Leer: luminous.dev. Eigene mit Leerzeichen trennen: https://… (Playlist-Proxy, „{channel}“ für Kanal) oder httpproxy://[user:pass@]host:port (HTTP-Proxy für alle Playlists, z. B. TTV LOL PRO v2 / eigener Proxy – Video bleibt immer direkt)'),
  );
  const input = el('input');
  input.type = 'text';
  input.maxLength = 500;
  input.placeholder = 'httpproxy://host:port oder https://eu.luminous.dev';
  input.spellcheck = false;
  input.value = s.twitchProxyUrl ?? '';
  input.addEventListener('change', async () => {
    const bad = input.value.split(/[\s,;]+/).filter((x) => x && !/^(https|httpproxy):\/\/[^/\s]+/i.test(x));
    if (bad.length) toast(`Ungültige Proxy-Adresse: ${bad[0]} – erwartet https://… oder httpproxy://…`);
    state.settings = await gx.setSettings({ twitchProxyUrl: input.value });
    input.value = state.settings.twitchProxyUrl;
    syncAdBlock(state.settings);
  });
  urlRow.append(urlLabel, input);
  frag.append(urlRow);
  return frag;
}

async function renderSettings() {
  const s = (state.settings = await gx.settings());
  const info = (state.info = await gx.info());
  const f = $('settingsForm');
  f.replaceChildren(el('h2', null, 'Einstellungen'));

  f.append(el('h3', null, 'Streamen vom Handy'));
  const nameRow = el('div', 'set-row');
  const nameLabel = el('div', 'label');
  nameLabel.append(el('b', null, 'Name dieses PCs'), el('span', null, 'So erscheint der PC in der GX Tube App.'));
  const nameInput = el('input');
  nameInput.type = 'text';
  nameInput.maxLength = 40;
  nameInput.value = s.deviceName;
  nameInput.addEventListener('change', async () => {
    state.settings = await gx.setSettings({ deviceName: nameInput.value });
    nameInput.value = state.settings.deviceName;
    renderHero();
  });
  nameRow.append(nameLabel, nameInput);
  f.append(nameRow);
  const addrRow = el('div', 'set-row');
  const addrLabel = el('div', 'label');
  addrLabel.append(el('b', null, 'Adresse im WLAN'), el('span', null, info.port ? `Port ${info.port} (TCP) und 8766 (UDP, Suche)` : 'Empfänger läuft nicht'));
  const addr = el('span', 'addr', info.addresses.join(', ') || '–');
  addrRow.append(addrLabel, addr);
  f.append(addrRow);
  f.append(toggleRow('Fenster nach vorne holen', 'Wenn das Handy ein Video schickt', 'focusOnCast'));
  f.append(toggleRow('Vollbild beim Streamen', 'Videos vom Handy direkt im Vollbild zeigen (wie auf dem Fernseher)', 'fullscreenOnCast'));
  f.append(toggleRow('Hinweis auf der Startseite', 'Der Kasten „… ist bereit“ oben auf der YouTube-Startseite', 'castBanner'));
  f.append(toggleRow('Handy darf den PC ausschalten', 'Neu starten und herunterfahren vom Handy – sofort, offene Programme werden ohne Nachfrage geschlossen', 'remotePower'));

  f.append(el('h3', null, 'Wiedergabe'));
  const qRow = el('div', 'set-row');
  const qLabel = el('div', 'label');
  qLabel.append(el('b', null, 'Höchste Qualität'), el('span', null, 'Automatisch wird höchstens diese Auflösung gewählt'));
  const sel = el('select');
  for (const h of [2160, 1440, 1080, 720, 480, 360]) {
    const o = el('option', null, qualityLabel(h));
    o.value = String(h);
    o.selected = s.maxQuality === h;
    sel.append(o);
  }
  sel.addEventListener('change', async () => {
    state.settings = await gx.setSettings({ maxQuality: Number(sel.value) });
    player.setMaxQuality(state.settings.maxQuality);
  });
  qRow.append(qLabel, sel);
  f.append(qRow);
  f.append(toggleRow('Autoplay', 'Nach dem letzten Video automatisch ein ähnliches abspielen', 'autoplay'));
  f.append(toggleRow('SponsorBlock', 'Gesponserte Abschnitte im Video überspringen', 'sponsorBlock'));
  if (s.sponsorBlock) {
    const cats = el('div', 'cats');
    const names = { sponsor: 'Sponsor', selfpromo: 'Eigenwerbung', interaction: 'Abo-Erinnerung', intro: 'Intro', outro: 'Abspann', preview: 'Vorschau', music_offtopic: 'Nicht-Musik', filler: 'Abschweifung' };
    for (const [key, label] of Object.entries(names)) {
      const lab = el('label');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = s.sponsorCategories.includes(key);
      cb.addEventListener('change', async () => {
        const set = new Set(state.settings.sponsorCategories);
        if (cb.checked) set.add(key);
        else set.delete(key);
        state.settings = await gx.setSettings({ sponsorCategories: [...set] });
      });
      lab.append(cb, el('span', null, label));
      cats.append(lab);
    }
    f.append(cats);
    f.append(el('p', 'set-note', 'Dazu zeigt GX Tube das Highlight eines Videos (★ auf der Zeitleiste), schaltet als „stumm“ markierte Abschnitte stumm und nimmt Kapitel aus SponsorBlock, wenn YouTube keine hat.'));
  }
  f.append(toggleRow('Shorts anzeigen', 'Eine Shorts-Reihe auf der Startseite, in der Suche, als Reiter im Kanal und in der Seitenleiste', 'showShorts'));
  f.append(toggleRow('Ambient Mode', 'Farbschein aus dem Video hinter dem Player (wie auf youtube.com) – auch im Zahnrad-Menü des Players', 'ambientMode'));
  f.append(toggleRow('Untertitel automatisch', 'Untertitel gleich einschalten, wenn es welche gibt – sonst über „CC“ im Player oder die Taste „u“', 'captions'));
  if (s.captions) {
    const capRow = el('div', 'set-row');
    const capLabel = el('div', 'label');
    capLabel.append(el('b', null, 'Bevorzugte Sprache'), el('span', null, 'Gibt es sie nicht, bleiben die Untertitel aus'));
    const capSel = el('select');
    for (const [value, label] of [['de', 'Deutsch'], ['en', 'Englisch'], ['', 'Erste verfügbare']]) {
      const o = el('option', null, label);
      o.value = value;
      o.selected = (s.captionLang ?? 'de') === value;
      capSel.append(o);
    }
    capSel.addEventListener('change', async () => {
      state.settings = await gx.setSettings({ captionLang: capSel.value });
    });
    capRow.append(capLabel, capSel);
    f.append(capRow);
  }

  f.append(el('h3', null, 'Community'));
  f.append(toggleRow('DeArrow', 'Titel und Vorschaubilder ohne Clickbait (von der DeArrow-Community). Titel kommen anonym über einen Teil des Hashs der Video-ID; eigene Vorschaubilder lädt der DeArrow-Server', 'dearrow'));
  f.append(toggleRow('Dislikes anzeigen', 'Daumen nach unten im Info-Bereich (Schätzung von Return YouTube Dislike – die Video-ID geht dafür an returnyoutubedislikeapi.com)', 'returnDislike'));

  f.append(el('h3', null, 'Google-Konto'));
  f.append(accountRow());

  f.append(el('h3', null, 'Twitch'));
  f.append(Twitch.accountRow());
  f.append(toggleRow('Chat gleich zeigen', 'Den Stream-Chat sofort neben Live-Streams öffnen. Sonst startet er ausgeblendet – einblenden mit „c“, dem Chat-Knopf oder vom Handy', 'twitchChatOpen'));
  f.append(toggleRow('Melden, wenn Favoriten live gehen', 'Benachrichtigung, sobald ein Kanal mit Stern einen Stream startet – solange GX Tube läuft (auch im Infobereich). Ein Klick darauf spielt den Stream ab', 'twitchNotify'));
  f.append(toggleRow('Auch für alle gefolgten Kanäle melden', 'Wie twitch.tv: bei jedem Kanal, dem du folgst (höchstens 5 Meldungen auf einmal)', 'twitchNotifyFollowed'));
  f.append(toggleRow('Bei Raids mitgehen', 'Wie twitch.tv: Startet der Streamer einen Raid, geht es automatisch beim anderen Kanal weiter', 'twitchFollowRaids'));
  f.append(toggleRow('Letzte Chat-Nachrichten laden', 'Beim Öffnen die Nachrichten der letzten Minuten zeigen (über recent-messages.robotty.de)', 'twitchChatHistory'));
  f.append(toggleRow('Uhrzeit im Chat', 'Vor jeder Chat-Nachricht die Uhrzeit zeigen (bei vergangenen Streams die Stelle im Video)', 'twitchChatTimestamps'));
  const adRow = el('div', 'set-row');
  const adLabel = el('div', 'label');
  adLabel.append(el('b', null, 'Twitch-Werbeblocker'), el('span', null, 'Aus Adblock GX: überspringt Werbepausen – der Stream läuft über eine werbefreie zweite Sitzung weiter. Zeigt Twitch überall Werbung, läuft er zeitversetzt aus der Aufzeichnung weiter (siehe unten), sonst kommt so lange ein schwarzes Bild. Immer an.'));
  adRow.append(adLabel, el('span', 'chip', 'Aktiv'));
  f.append(adRow);
  f.append(toggleRow('Werbung als gesehen melden', 'Ad-Spoofing: meldet Twitch-Werbung sofort als angesehen, damit der Stream ohne Wechsel weiterläuft. Nutzt dein Konto, wenn du angemeldet bist – aus, wenn du das nicht willst; dann übernehmen allein die Ersatz-Sitzungen', 'twitchAdSpoofing'));
  f.append(toggleRow('Zeitversetzt weiter statt schwarzem Bild', 'Zeigt Twitch überall Werbung, läuft der Stream aus seiner laufenden Aufzeichnung weiter – ohne Werbung, nur ein paar Sekunden hinter live; nach der Werbepause geht es wieder live weiter. Nur bei Kanälen, die ihre Streams aufzeichnen', 'twitchArchive'));
  f.append(proxyRows(s));
  const logRow = el('div', 'set-row');
  const logLabel = el('div', 'label');
  logLabel.append(
    el('b', null, 'Protokoll des Werbeblockers'),
    el('span', null, 'Was der Werbeblocker in den letzten Werbepausen gemacht hat (Ersatz-Sitzungen, Proxy, schwarzes Bild) – zum Mitschicken, wenn trotzdem Werbung oder ein schwarzes Bild kommt. Ohne Konto, Playlists und Proxy-Zugangsdaten'),
  );
  const logBtn = el('button', 'pill small ghost', 'Kopieren');
  logBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(adLogText());
      toast(adLog.length ? `Protokoll kopiert (${adLog.length} Einträge)` : 'Protokoll kopiert – noch keine Werbepause seit dem Start');
    } catch {
      toast('Kopieren hat nicht geklappt');
    }
  });
  logRow.append(logLabel, logBtn);
  f.append(logRow);
  f.append(toggleRow('Live-Vorschau auf der Startseite', 'Das große Titelbild der Twitch-Startseite spielt den Stream stumm in niedriger Qualität ab – nur, solange sonst nichts läuft', 'twitchPreview'));
  f.append(toggleRow('Höhere Qualität (bis 1440p, HEVC/AV1)', 'Enhanced Broadcasting: Streams, die es anbieten, in besserer Qualität – braucht einen PC, der HEVC oder AV1 abspielen kann (sonst bleibt es bei H.264). Werbung wird dann verdeckt statt durch ein schwarzes Bild ersetzt. Gilt ab dem nächsten Stream', 'twitchEnhanced'));

  f.append(el('h3', null, 'Programm'));
  f.append(toggleRow('Im Hintergrund weiterlaufen', 'Schließen legt GX Tube in den Infobereich – das Handy findet den PC dann weiterhin', 'closeToTray'));
  f.append(toggleRow('Mit dem Computer starten', 'Startet unsichtbar im Infobereich, bereit zum Streamen', 'openAtLogin'));
  f.append(toggleRow('Automatische Updates', 'Stündlich auf GitHub nach neuen Versionen suchen und im Hintergrund laden', 'autoUpdate'));
  f.append(updateRow());
  f.append(toggleRow('Verlauf speichern', 'Für „Weiter ansehen“ und Empfehlungen (nur auf diesem PC)', 'historyEnabled'));
  const clearRow = el('div', 'set-row');
  const clearLabel = el('div', 'label');
  clearLabel.append(el('b', null, 'Verlauf löschen'));
  const clearBtn = el('button', 'pill small ghost', 'Löschen');
  clearBtn.addEventListener('click', async () => {
    await gx.removeHistory(null);
    toast('Verlauf gelöscht');
  });
  clearRow.append(clearLabel, clearBtn);
  f.append(clearRow);

  const about = el('p', 'hint', `GX Tube Desktop ${info.version} – werbefrei über YouTube.js und den Twitch-Werbeblocker von Adblock GX, nicht mit YouTube, Google oder Twitch verbunden.`);
  about.style.marginTop = '24px';
  f.append(about);
}

// ------------------------------------------------------------------ Updates

const RELEASES = 'https://github.com/abilas-sivarajah/adblock-tube-gx-desktop/releases/latest';

function updateText(u) {
  if (!u) return '';
  switch (u.state) {
    case 'unsupported': return u.reason;
    case 'checking': return 'Suche nach neuer Version …';
    case 'none': return 'Du hast die neueste Version.';
    case 'downloading': return `Version ${u.version} wird geladen … ${u.percent ?? 0} %`;
    case 'ready': return `Version ${u.version} ist bereit zum Installieren.`;
    case 'error': return `Update-Suche fehlgeschlagen: ${u.error}`;
    default: return 'Noch nicht gesucht.';
  }
}

/** Zeile in den Einstellungen: Version, Status, "Jetzt suchen" bzw. "Neu starten & aktualisieren". */
function updateRow() {
  const row = el('div', 'set-row');
  row.id = 'updateRow';
  const label = el('div', 'label');
  label.append(el('b', null, `Version ${state.update?.current ?? state.info?.version ?? ''}`), el('span', 'update-text', updateText(state.update)));
  const btn = el('button', 'pill small');
  btn.addEventListener('click', async () => {
    const u = state.update;
    if (u?.state === 'ready') gx.installUpdate();
    else if (u?.state === 'unsupported') gx.openExternal(RELEASES);
    else {
      state.update = await gx.checkForUpdates();
      renderUpdate();
    }
  });
  row.append(label, btn);
  fillUpdateButton(btn);
  return row;
}

function fillUpdateButton(btn) {
  const u = state.update;
  btn.className = 'pill small' + (u?.state === 'ready' ? '' : ' ghost');
  btn.disabled = u?.state === 'checking' || u?.state === 'downloading';
  btn.textContent =
    u?.state === 'ready' ? 'Neu starten & aktualisieren'
      : u?.state === 'unsupported' ? 'Auf GitHub öffnen'
        : u?.state === 'checking' ? 'Suche …'
          : u?.state === 'downloading' ? 'Lädt …'
            : 'Jetzt nach Updates suchen';
}

function renderUpdate() {
  const u = state.update;
  $('btnUpdate').hidden = u?.state !== 'ready';
  if (u?.state === 'ready') $('btnUpdate').title = `Version ${u.version} installieren und GX Tube neu starten`;
  const row = $('updateRow');
  if (!row) return;
  row.querySelector('.update-text').textContent = updateText(u);
  fillUpdateButton(row.querySelector('button'));
}

// ------------------------------------------------------------------ Google-Konto

let signingIn = false;

/** Anmelden: Standard ist der Code fürs Handy (wie beim Fernseher), das Fenster gibt es als Alternative. */
function signIn() {
  openSignInDialog();
}

/** Anmeldung im Fenster am PC. */
async function windowSignIn() {
  if (signingIn) return;
  signingIn = true;
  renderAccount();
  try {
    state.account = await gx.login();
  } catch (err) {
    toast('Anmeldung fehlgeschlagen: ' + cleanError(err));
  } finally {
    signingIn = false;
    renderAccount();
  }
}

function accountText(a) {
  if (a?.loggedIn) return (a.method === 'device' ? 'Per Code vom Handy angemeldet. ' : '') + 'Wird nur benutzt, wenn YouTube anonyme Anfragen sperrt („Bestätige, dass du kein Bot bist“), HD sperrt oder ein Video eine Anmeldung verlangt. Videos bleiben werbefrei.';
  if (a?.expired) return 'Die Anmeldung ist abgelaufen oder wurde in deinem Google-Konto beendet. Melde dich neu an.';
  return 'Optional. Hilft, wenn YouTube „Bestätige, dass du kein Bot bist“ meldet. Die Anmeldung bleibt nur auf diesem PC, Videos bleiben werbefrei.';
}

/** Zeile in den Einstellungen: Anmelden bzw. "Angemeldet als …" und Abmelden. */
function accountRow() {
  const row = el('div', 'set-row');
  row.id = 'accountRow';
  fillAccountRow(row);
  return row;
}

function fillAccountRow(row) {
  const a = state.account;
  const label = el('div', 'label');
  const title = a?.loggedIn ? (a.name ? `Angemeldet als ${a.name}` : 'Mit Google angemeldet') : a?.expired ? 'Anmeldung abgelaufen' : 'Nicht angemeldet';
  label.append(el('b', null, title), el('span', null, accountText(a)));
  const buttons = el('div', 'buttons');
  if (a?.loggedIn) {
    if (a.method === 'device') {
      // Per Code angemeldet: Die Anmeldung im Fenster lädt wie YouTube im Browser (hilft, wenn Videos scheitern)
      const here = el('button', 'pill small ghost', signingIn ? 'Anmeldefenster ist offen …' : 'Im Fenster anmelden');
      here.title = 'Stattdessen über Googles Anmeldeseite hier am PC anmelden – dann lädt GX Tube wie YouTube im Browser';
      here.disabled = signingIn;
      here.addEventListener('click', () => windowSignIn());
      buttons.append(here);
    }
    const out = el('button', 'pill small ghost', 'Abmelden');
    out.addEventListener('click', async () => {
      state.account = await gx.logout();
      toast('Abgemeldet');
      renderAccount();
    });
    buttons.append(out);
  } else {
    const phone = el('button', 'pill small', a?.expired ? 'Neu anmelden (Handy)' : 'Mit dem Handy anmelden');
    phone.title = 'Der PC zeigt einen Code, den du auf dem Handy unter google.com/device eingibst – wie bei YouTube auf dem Fernseher';
    phone.addEventListener('click', () => openSignInDialog());
    const here = el('button', 'pill small ghost', signingIn ? 'Anmeldefenster ist offen …' : 'Hier im Fenster');
    here.title = 'Google-Anmeldeseite hier am PC öffnen';
    here.disabled = signingIn;
    here.addEventListener('click', () => windowSignIn());
    buttons.append(phone, here);
  }
  const parts = [];
  if (a?.loggedIn && a.photo) {
    const img = el('img', 'account-photo');
    img.src = a.photo;
    img.alt = '';
    img.referrerPolicy = 'no-referrer';
    parts.push(img);
  }
  row.replaceChildren(...parts, label, buttons);
}

// Anmeldung per Code: Der PC zeigt den Code, bestätigt wird auf dem Handy unter google.com/device
const signInDialog = { open: false, phase: null, info: null, message: null, seq: 0 };
let signInTimer = null;

async function openSignInDialog() {
  if (signInDialog.open) return;
  signInDialog.open = true;
  closeMenu();
  await requestSignInCode();
}

async function requestSignInCode() {
  const d = signInDialog;
  const my = ++d.seq;
  d.phase = 'loading';
  d.message = null;
  renderSignInDialog();
  try {
    const info = await gx.deviceLoginStart();
    if (my !== d.seq) return;
    // Beim Holen des Codes schon wieder geschlossen: sonst wartete der Hauptprozess weiter auf die Bestätigung
    if (!d.open) return gx.deviceLoginCancel();
    d.info = info;
    d.phase = 'code';
  } catch (err) {
    if (my !== d.seq || !d.open) return;
    d.phase = 'error';
    d.message = cleanError(err);
  }
  renderSignInDialog();
}

function closeSignInDialog({ cancel = true } = {}) {
  if (!signInDialog.open) return;
  if (cancel && signInDialog.phase === 'code') gx.deviceLoginCancel();
  signInDialog.open = false;
  signInDialog.phase = null;
  renderSignInDialog();
}

function onDeviceLogin({ state: result, message }) {
  if (!signInDialog.open || result === 'cancelled') return;
  if (result === 'ok') {
    closeSignInDialog({ cancel: false });
    return;
  }
  signInDialog.phase = result;
  signInDialog.message = message;
  renderSignInDialog();
}

function renderSignInDialog() {
  const d = signInDialog;
  $('signInDialog').hidden = !d.open;
  clearInterval(signInTimer);
  if (!d.open) return;
  const parts = [];
  if (d.phase === 'loading') {
    parts.push(el('p', 'dialog-wait', 'Code wird geholt …'));
  } else if (d.phase === 'code') {
    const url = d.info.verificationUrl.replace(/^https?:\/\/(www\.)?/, '');
    const steps = el('ol');
    const open = el('li', null, 'Öffne auf dem Handy ');
    open.append(el('b', null, url));
    steps.append(open, el('li', null, 'Gib diesen Code ein:'));
    const code = el('div', 'device-code', d.info.userCode);
    const steps2 = el('ol');
    steps2.start = 3;
    steps2.append(el('li', null, 'Wähle dein Google-Konto und tippe auf „Zulassen“.'));
    const wait = el('p', 'dialog-wait');
    const tick = () => {
      const min = Math.max(0, Math.ceil((d.info.expiresAt - Date.now()) / 60000));
      wait.textContent = `Warte auf dein Handy … (Code gilt noch ${min} Min.)`;
    };
    tick();
    signInTimer = setInterval(tick, 5000);
    parts.push(steps, code, steps2, wait, el('p', 'hint', 'Google fragt dabei nach „YouTube auf dem Fernseher“ – das ist richtig so: GX Tube meldet sich wie ein Fernseher an. Dein Passwort bekommt GX Tube nie.'));
  } else {
    const text = {
      expired: 'Der Code ist abgelaufen.',
      denied: 'Die Anmeldung wurde auf dem Handy abgelehnt.',
    }[d.phase] ?? `Das hat nicht geklappt: ${d.message || 'unbekannter Fehler'}`;
    const again = el('button', 'pill small', 'Neuen Code holen');
    again.addEventListener('click', () => requestSignInCode());
    const row = el('div', 'dialog-actions');
    row.style.justifyContent = 'flex-start';
    row.append(again);
    parts.push(el('p', 'dialog-problem', text), row);
  }
  const actions = el('div', 'dialog-actions');
  const here = el('button', 'pill small ghost', 'Lieber hier am PC anmelden');
  here.addEventListener('click', () => {
    closeSignInDialog();
    windowSignIn();
  });
  const cancel = el('button', 'pill small ghost', 'Abbrechen');
  cancel.addEventListener('click', () => closeSignInDialog());
  actions.append(here, cancel);
  parts.push(actions);
  $('signInBody').replaceChildren(...parts);
}

function renderSignInButton(status = player.status) {
  const win = $('btnSignInWindow');
  win.hidden = !(status === 'error' && state.errorSignInWindow);
  win.disabled = signingIn;
  win.textContent = signingIn ? 'Anmeldefenster ist offen …' : 'Im Fenster anmelden';
  const btn = $('btnSignIn');
  btn.hidden = !(status === 'error' && state.errorSignIn && !state.account?.loggedIn);
  btn.disabled = signingIn;
  btn.textContent = signingIn ? 'Anmeldefenster ist offen …' : state.account?.expired ? 'Neu anmelden' : 'Mit Google anmelden';
}

function renderAccount() {
  const row = $('accountRow');
  if (row) fillAccountRow(row);
  if (!$('errorBox').hidden) renderSignInButton('error');
}

// ------------------------------------------------------------------ Twitch im Player

function renderTwitchControls() {
  const v = state.video;
  const tw = isTwitch(v);
  $('btnChat').hidden = !chatAvailable(v);
  document.querySelector('.autoplay-switch').hidden = tw;
}

let twAbout = null; // "Über …" des Kanals: { login, data }

/**
 * Unter dem Stream wie auf twitch.tv: Kanalbild (rot umrandet, wenn live), Name, Titel, Kategorie und Tags –
 * rechts Folgen/Stern, Zuschauer und Laufzeit. Darunter "Über …" mit Followern, Beschreibung und Kanal-Panels.
 */
function renderTwitchInfo(v, main) {
  const t = state.details?.twitch ?? null;
  const clip = v.id.startsWith('twitch-clip:');
  const login = currentChannelId();
  const name = v.channelName || t?.channelName || login || '';
  const head = el('div', 'tw-info');
  const avatar = el('div', 'tw-info-avatar' + (t?.isLive ? ' live' : ''));
  const img = el('img');
  if (t?.avatar) img.src = t.avatar;
  img.alt = '';
  avatar.append(img);
  if (t?.isLive) avatar.append(el('span', 'tw-live', 'LIVE'));
  const text = el('div', 'tw-info-text');
  const h = el('h1', 'tw-info-name' + (login ? ' link' : ''), name);
  h.id = 'vChannel';
  if (login) {
    h.title = 'Zum Kanal';
    h.addEventListener('click', () => openCurrentChannel());
    avatar.classList.add('link');
    avatar.addEventListener('click', () => openCurrentChannel());
  }
  text.append(h, el('p', 'info-title tw-info-title', t?.title || v.title || ''));
  const meta = el('div', 'tw-info-meta');
  if (t?.game?.displayName) {
    const g = el('button', 'tw-game', t.game.displayName);
    g.title = 'Kategorie öffnen';
    g.addEventListener('click', () => {
      if (state.fullscreen) gx.setFullscreen(false);
      Twitch.openCategory(t.game.name);
    });
    meta.append(g);
  }
  for (const tag of t?.tags ?? []) meta.append(el('span', 'tw-tag', tag));
  if (meta.childElementCount) text.append(meta);
  const side = el('div', 'tw-info-side');
  const actions = el('div', 'tw-info-actions');
  if (login && name) {
    const ch = { login, userId: t?.channelUserId ?? null, name, avatar: t?.avatar ?? null };
    actions.append(Twitch.followButton(ch), Twitch.favoriteButton(ch));
  }
  side.append(actions);
  const stats = el('div', 'tw-info-stats');
  if (t?.isLive && t.viewers != null) {
    const viewers = el('span', 'tw-viewers');
    viewers.title = 'Zuschauer';
    viewers.append(icon('person'), el('span', null, count(t.viewers)));
    stats.append(viewers);
  }
  if (t?.isLive && t.startedAt) {
    const up = el('span', 'tw-uptime', duration((Date.now() - t.startedAt) / 1000));
    up.dataset.since = String(t.startedAt);
    up.title = `Live seit ${new Date(t.startedAt).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })} Uhr`;
    stats.append(up);
  }
  if (!t?.isLive && t?.views) stats.append(el('span', null, `${count(t.views)} Aufrufe`));
  if (!t?.isLive && t?.publishedAt) stats.append(el('span', null, relativeTime(t.publishedAt)));
  if (t?.curator) stats.append(el('span', null, `Geclippt von ${t.curator}`));
  if (stats.childElementCount) side.append(stats);
  head.append(avatar, text, side);
  main.append(head);
  // Clip: ab zur Stelle im ganzen Stream
  if (clip && t?.clipVod) {
    const b = el('button', 'pill small tw-vod-btn', 'Ganzen Stream ansehen');
    b.addEventListener('click', () => gx.play({ id: `twitch-vod:${t.clipVod}`, title: '', channelName: t.channelName ?? '', channelLogin: t.channelLogin ?? null, durationSec: -1, isLive: false }, null, (t.clipOffset || 0) * 1000));
    main.append(b);
  }
  if (!t) main.append(el('p', 'info-note', 'Lädt …'));
  if (login) main.append(twitchAbout(login, name, t));
}

/** "Über <Kanal>": Follower, Beschreibung und die Panels des Kanals (Bild, Titel, Text, Link). */
function twitchAbout(login, name, t) {
  if (twAbout?.login !== login) {
    const mine = (twAbout = { login, data: null });
    gx.twitchAbout(login)
      .then((data) => {
        mine.data = data;
        if (twAbout === mine && state.video && isTwitch(state.video)) renderInfo();
      })
      .catch(() => (mine.data = { description: '', panels: [] }));
  }
  const sec = el('section', 'tw-about');
  const head = el('div', 'tw-about-head');
  head.append(el('h2', null, `Über ${name}`));
  if (t?.followers != null) head.append(el('span', null, `${count(t.followers)} Follower`));
  sec.append(head);
  const d = twAbout.data;
  if (d?.description) sec.append(el('p', 'tw-about-desc', d.description));
  if (d?.panels?.length) {
    const grid = el('div', 'tw-panels');
    for (const p of d.panels) {
      const card = el('div', 'tw-panel');
      if (p.title) card.append(el('h3', null, p.title));
      if (p.image) {
        const pic = el('img');
        pic.src = p.image;
        pic.alt = p.alt || p.title || '';
        pic.loading = 'lazy';
        if (p.link) {
          pic.classList.add('link');
          pic.title = p.link;
          pic.addEventListener('click', () => gx.openExternal(p.link));
        }
        card.append(pic);
      }
      if (p.text) {
        const body = el('div', 'tw-panel-text');
        appendLinkedText(body, p.text);
        card.append(body);
      }
      grid.append(card);
    }
    sec.append(grid);
  } else if (!d) sec.append(el('p', 'info-note', 'Lädt …'));
  return sec;
}

/** Panel-Text (Markdown von twitch.tv): Links [Text](Adresse) und nackte Adressen klickbar, Sternchen weg. */
function appendLinkedText(target, text) {
  const re = /\[([^\]]{1,200})\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s)<>]+)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) target.append(document.createTextNode(text.slice(last, m.index).replace(/\*\*|__/g, '')));
    const url = m[2] || m[3];
    const a = el('a', 'rich-link', m[1] || url);
    a.href = '#';
    a.title = url;
    a.addEventListener('click', (e) => {
      e.preventDefault();
      gx.openExternal(url);
    });
    target.append(a);
    last = m.index + m[0].length;
  }
  if (last < text.length) target.append(document.createTextNode(text.slice(last).replace(/\*\*|__/g, '')));
}

function twitchQualityItems() {
  const s0 = state.stream;
  if (s0?.clip) {
    // Clips sind eine einzelne Datei – die Qualität steht beim Laden fest (bis zur maximalen Qualität)
    return [{ note: `Twitch-Clip als ${qualityLabel(s0.maxHeight)}-Datei · höchstens ${qualityLabel(state.settings?.maxQuality)} (Einstellungen → Höchste Qualität)`, small: true }];
  }
  const items = [{ label: 'Automatisch', checked: player.fixedHeight === 0, run: () => player.setQuality(0) }];
  for (const t of player.variants()) items.push({ label: variantLabel(t), checked: player.fixedHeight === t.height, run: () => player.setQuality(t.height) });
  const s = state.stream;
  const lines = [
    `Werbeblocker aktiv${state.ads ? ` · ${state.ads} Werbepause${state.ads === 1 ? '' : 'n'} ausgeblendet` : ''}${state.adsSpoofed ? ` · ${state.adsSpoofed}× als gesehen gemeldet` : ''}`,
    `Geladen über ${s?.client ?? 'Twitch'}${state.video?.id ? ` · ${state.video.id.replace(/^twitch(-vod)?:/, '')}` : ''}`,
  ];
  items.push({ note: lines.join('\n'), small: true });
  return items;
}

// Chat: liest anonym mit, schreibt mit Twitch-Konto – wie in der Twitch-App mit Abzeichen, Antworten,
// @-Erwähnungen, /-Befehlen, Emote-Auswahl und Profilkarten. Bei VODs: Chat-Wiedergabe zur Stelle im Video.
let chat = null;
let chatLogin = null;
let chatStick = true;
// Chat gewünscht? Beim Start ausgeblendet (außer in den Einstellungen anders gewählt), danach gilt die letzte Wahl
let chatWanted = null;
const CHAT_MAX = 250;
const BADGES = { broadcaster: ['▶', 'Streamer'], moderator: ['MOD', 'Moderator'], vip: ['VIP', 'VIP'], subscriber: ['★', 'Abonnent'], founder: ['★', 'Gründer'], staff: ['STAFF', 'Twitch-Mitarbeiter'], partner: ['✓', 'Partner'] };
const NAME_COLORS = ['#ff7f50', '#1e90ff', '#9acd32', '#ff69b4', '#daa520', '#5f9ea0', '#00ff7f', '#b22222', '#d2691e', '#8a2be2', '#2e8b57', '#ff4500'];
let chatBadges = {}; // "set/version" → Bild
let chatMe = null; // { name, mod, vip, broadcaster, badgeList }
let chatRoom = { slow: 0, followersOnly: -1, subsOnly: false, emoteOnly: false, uniqueChat: false, roomId: null };
let chatReplyTo = null;
const chatMsgs = new Map(); // id → Nachricht (für Profilkarte und Antworten)
let chatSuggest = { items: [], active: 0 };
let chatRecentEmotes = [];
let chatCooldownTimer = null;
// Chat-Wiedergabe bei VODs
let replay = null; // { vod, login, buffer, cursor, start, timer, shown, busy, failures }

function bindChat() {
  chat = new TwitchChat({
    onMessage: (m) => addChatLine(m),
    onDelete: ({ id, login }) => {
      const list = $('chatList');
      if (!id && !login) {
        list.replaceChildren(el('div', 'chat-line system', 'Der Chat wurde von einem Moderator geleert.'));
        return;
      }
      for (const line of list.querySelectorAll(id ? `[data-id="${CSS.escape(id)}"]` : `[data-login="${CSS.escape(login)}"]`)) markDeleted(line);
    },
    onUpdate: ({ id, newId, failed }) => {
      const line = $('chatList').querySelector(`[data-id="${CSS.escape(id)}"]`);
      const m = chatMsgs.get(id);
      if (failed) {
        line?.classList.add('failed');
        if (line) line.title = 'Nicht gesendet';
        return;
      }
      if (newId) {
        if (line) line.dataset.id = newId;
        if (m) {
          chatMsgs.delete(id);
          m.id = newId;
          chatMsgs.set(newId, m);
        }
      }
    },
    onInfo: (text) => chatInfo(text),
    onState: (s) => renderChatState(s),
    onRoom: (r) => {
      const roomChanged = r.roomId && r.roomId !== chatRoom.roomId;
      chatRoom = r;
      renderChatRoom();
      // Eigene Twitch-Emotes (Abos …) für die Auswahl und die eigene Nachricht
      if (roomChanged && chat.auth) gx.twitchEmotes(r.roomId).then((map) => chatRoom.roomId === r.roomId && chat.setTwitchEmotes(map)).catch(() => {});
    },
    onMe: (me) => {
      chatMe = me;
      renderChatRoom();
    },
    onEmotes: () => {
      if (!$('chatEmotes').hidden) renderEmotePicker();
    },
    onAuthFailed: () => chatInfo('Twitch hat die Anmeldung für den Chat abgelehnt – du liest weiter mit. Melde dich in den Einstellungen neu bei Twitch an.'),
  });
  const list = $('chatList');
  list.addEventListener('scroll', () => {
    chatStick = list.scrollTop + list.clientHeight >= list.scrollHeight - 40;
    if (chatStick) $('chatJump').hidden = true;
  });
  $('chatJump').addEventListener('click', () => {
    list.scrollTop = list.scrollHeight;
    chatStick = true;
    $('chatJump').hidden = true;
  });
  // Nachricht oder Erwähnung angeklickt: Profilkarte; Links öffnen
  list.addEventListener('click', (e) => {
    const link = e.target.closest('.chat-link');
    if (link) return openChatLink(link.dataset.url);
    const mention = e.target.closest('.chat-mention');
    if (mention) return openChatCard(mention.dataset.login, null);
    const line = e.target.closest('.chat-line');
    if (!line || line.classList.contains('system') || !line.dataset.login) return;
    if (window.getSelection()?.toString()) return; // Text markiert – nicht stören
    openChatCard(line.dataset.login, chatMsgs.get(line.dataset.id) ?? null);
  });
  $('chatForm').addEventListener('submit', (e) => {
    e.preventDefault();
    submitChat();
  });
  const input = $('chatInput');
  input.addEventListener('input', () => updateChatSuggestions());
  input.addEventListener('click', () => updateChatSuggestions());
  input.addEventListener('keydown', (e) => {
    // Tasten im Chat steuern nicht den Player
    e.stopPropagation();
    const open = !$('chatSuggest').hidden && chatSuggest.items.length;
    if (open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      chatSuggest.active = (chatSuggest.active + (e.key === 'ArrowDown' ? 1 : -1) + chatSuggest.items.length) % chatSuggest.items.length;
      renderChatSuggestions();
    } else if (open && (e.key === 'Tab' || (e.key === 'Enter' && chatSuggest.manual))) {
      e.preventDefault();
      applyChatSuggestion(chatSuggest.items[chatSuggest.active]);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      updateChatSuggestions(true);
    } else if (e.key === 'Escape') {
      if (open) hideChatSuggestions();
      else if (chatReplyTo) setChatReply(null);
      else input.blur();
    }
  });
  input.addEventListener('blur', () => setTimeout(() => {
    if (document.activeElement !== input) hideChatSuggestions();
  }, 150));
  $('chatEmoteBtn').addEventListener('click', () => {
    const box = $('chatEmotes');
    box.hidden = !box.hidden;
    if (!box.hidden) renderEmotePicker();
  });
  $('chatReplyClose').addEventListener('click', () => setChatReply(null));
  $('chatCard').addEventListener('keydown', (e) => e.stopPropagation());
  $('chatLoginBtn').addEventListener('click', () => Twitch.openLoginDialog());
  // Dem Handy melden, ob der Chat zu sehen ist
  new MutationObserver(() => gx.chatVisible(!$('chatPanel').hidden)).observe($('chatPanel'), { attributes: true, attributeFilter: ['hidden'] });
}

async function startChat(login) {
  if (!login) return;
  stopReplay();
  const fresh = chat.channel !== login || chatLogin !== login;
  chatLogin = login;
  $('chatTitle').textContent = 'Stream-Chat';
  $('chatSub').textContent = login;
  if (fresh) {
    $('chatList').replaceChildren(el('div', 'chat-line system', `Willkommen im Chat von ${login}!`));
    chatMsgs.clear();
    chatMe = null;
    chatRoom = { slow: 0, followersOnly: -1, subsOnly: false, emoteOnly: false, uniqueChat: false, roomId: null };
    setChatReply(null);
    closeChatCard();
    renderChatRoom();
    gx.twitchBadges(login).then((b) => {
      if (chatLogin === login) chatBadges = b ?? {};
    });
  }
  const auth = await gx.twitchChatAuth().catch(() => null);
  if (chatLogin !== login) return;
  if (!fresh && chat.auth?.login !== auth?.login) {
    // Im selben Chat an-, ab- oder umgemeldet: Rechte und eigene Emotes gehören zum alten Konto
    chatMe = null;
    chatRoom = { ...chatRoom, roomId: null };
    chat.setTwitchEmotes({});
    renderChatRoom();
  }
  chat.join(login, auth);
  if (state.settings?.twitchChatHistory !== false) chat.loadHistory();
  renderChatState();
  chatWanted ??= state.settings?.twitchChatOpen === true;
  if (chatWanted) toggleChat(true);
}

function stopChat() {
  chatLogin = null;
  chat?.close();
  stopReplay();
  closeChatCard();
  $('chatPanel').hidden = true;
  renderChatOpen();
}

function chatAvailable(v = state.video) {
  return twitchLive(v) || twitchVod(v);
}

function toggleChat(force) {
  if (!chatAvailable()) return;
  const panel = $('chatPanel');
  panel.hidden = force === undefined ? !panel.hidden : !force;
  chatWanted = !panel.hidden;
  renderChatOpen();
  if (!panel.hidden) {
    const list = $('chatList');
    list.scrollTop = list.scrollHeight;
  }
}

/** Chat rechts neben dem Video (auch im Vollbild): Breite merken, Knöpfe markieren. */
function renderChatOpen() {
  const open = !$('chatPanel').hidden;
  document.body.classList.toggle('chat-open', open);
  $('chatResize').hidden = !open;
  $('btnChat').classList.toggle('active', open);
  $('btnChat').title = open ? 'Chat ausblenden (c)' : 'Chat einblenden (c)';
  for (const b of document.querySelectorAll('.tw-chat-toggle')) b.textContent = open ? 'Chat ausblenden' : 'Chat einblenden';
}

function renderChatState(s) {
  if (replay) {
    $('chatForm').hidden = true;
    $('chatLogin').hidden = true;
    return;
  }
  const loggedIn = Boolean(chat?.auth);
  $('chatForm').hidden = !loggedIn;
  $('chatLogin').hidden = loggedIn;
  if (s === 'connecting' && chatLogin) $('chatSub').textContent = `${chatLogin} · verbinde …`;
  else if (s === 'open') $('chatSub').textContent = `${chatLogin}${loggedIn ? '' : ' · nur lesen'}`;
}

/** Chat-Modi oben (langsam, nur Follower …) und der Countdown im langsamen Modus. */
function renderChatRoom() {
  const box = $('chatRoom');
  const r = chatRoom;
  const chips = [];
  if (r.slow > 0) chips.push(`Langsam ${r.slow} s`);
  if (r.followersOnly === 0) chips.push('Nur Follower');
  else if (r.followersOnly > 0) chips.push(`Nur Follower (${minutesLabel(r.followersOnly)})`);
  if (r.subsOnly) chips.push('Nur Abos');
  if (r.emoteOnly) chips.push('Nur Emotes');
  if (r.uniqueChat) chips.push('Einzigartig');
  box.replaceChildren(...chips.map((c) => el('span', null, c)));
  box.hidden = !chips.length || Boolean(replay);
  $('chatInput').placeholder = chatReplyTo ? 'Antwort senden' : r.emoteOnly && !chatMe?.mod ? 'Nur Emotes' : 'Nachricht senden';
}

function minutesLabel(m) {
  if (m < 60) return `${m} Min.`;
  if (m < 1440) return `${Math.floor(m / 60)} Std.`;
  if (m < 43200) return `${Math.floor(m / 1440)} Tage`;
  return `${Math.floor(m / 43200)} Monate`;
}

function tickChatCooldown() {
  clearTimeout(chatCooldownTimer);
  const left = Math.ceil((chat?.cooldownLeft() ?? 0) / 1000);
  $('chatCooldown').hidden = left <= 0;
  $('chatSend').hidden = left > 0;
  $('chatCooldown').textContent = `${left} s`;
  if (left > 0) chatCooldownTimer = setTimeout(tickChatCooldown, 250);
}

/** Raid des laufenden Kanals im Chat ankündigen (der Hauptprozess wechselt beim Start selbst). */
function onTwitchRaid({ kind, raid, follow }) {
  if (!chat || !chatLogin) return;
  if (kind === 'cancel') chatInfo('Der Raid wurde abgebrochen.');
  else if (kind === 'update') chatInfo(`🚀 Raid zu ${raid.name}${raid.viewers ? ` mit ${count(raid.viewers)} Zuschauern` : ''}${follow ? ' – gleich geht es dorthin weiter' : ''}.`);
}

function chatInfo(text) {
  addChatLine({ id: `info-${Date.now()}-${Math.random()}`, system: true, frags: [{ text }], text });
}

function nameColor(color, login) {
  if (!color) {
    let h = 0;
    for (const c of login ?? '') h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return NAME_COLORS[h % NAME_COLORS.length];
  }
  // Zu dunkle Farben auf dem dunklen Hintergrund aufhellen
  const n = parseInt(color.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  if (lum >= 0.4) return color;
  const mix = (c) => Math.round(c + (255 - c) * 0.45);
  return `rgb(${mix(r)}, ${mix(g)}, ${mix(b)})`;
}

const chatTimeFormat = new Intl.DateTimeFormat('de-DE', { hour: '2-digit', minute: '2-digit' });

/** Eine Chat-Zeile bauen (Live-Chat und Chat-Wiedergabe). */
function chatLineElement(m, { replayMode = false } = {}) {
  const cls = ['chat-line'];
  if (m.system) cls.push('system');
  if (m.highlight) cls.push('highlight');
  if (m.mention) cls.push('mention');
  if (m.self) cls.push('self');
  if (m.history) cls.push('history');
  if (m.accent) cls.push('accent');
  const line = el('div', cls.join(' '));
  if (m.accent) line.style.setProperty('--accent', m.accent);
  line.dataset.id = m.id;
  if (m.login) line.dataset.login = m.login;
  if (m.label) line.append(el('span', 'chat-label', m.label));
  if (m.reply) {
    const r = el('div', 'chat-replyto');
    r.append(icon('reply'), el('span', null, `Antwort an @${m.reply.name}: ${m.reply.text}`));
    line.append(r);
  }
  if (state.settings?.twitchChatTimestamps && m.time != null) line.append(el('span', 'chat-time', replayMode ? duration(Math.floor(m.time / 1000)) : chatTimeFormat.format(new Date(m.time))));
  if (!m.system) {
    for (const b of m.badgeList ?? (m.badges ?? []).map((n) => `${n}/1`)) {
      const set = b.split('/')[0];
      const url = chatBadges[b] ?? chatBadges[`${set}/1`];
      if (url) {
        const img = el('img', 'chat-badge-img');
        img.src = url;
        img.alt = set;
        img.title = BADGES[set]?.[1] ?? set;
        line.append(img);
      } else if (BADGES[set]) {
        const span = el('span', `chat-badge ${set}`, BADGES[set][0]);
        span.title = BADGES[set][1];
        line.append(span);
      }
    }
    const name = el('span', 'chat-name', m.name);
    name.style.color = nameColor(m.color, m.login);
    line.append(name, document.createTextNode(m.action ? ' ' : ': '));
  }
  const body = el('span', m.action ? 'chat-text action' : 'chat-text');
  appendFrags(body, m.frags ?? []);
  if (m.action && !m.system) body.style.color = nameColor(m.color, m.login);
  line.append(body);
  return line;
}

function appendFrags(body, frags) {
  const mine = chat?.auth?.login;
  for (const f of frags) {
    if (f.emote) {
      const img = el('img', 'chat-emote');
      img.src = f.url;
      img.alt = f.name;
      img.title = f.name;
      body.append(img);
    } else if (f.mention) {
      const s = el('span', 'chat-mention' + (mine && f.mention.toLowerCase() === mine ? ' me' : ''), `@${f.mention}`);
      s.dataset.login = f.mention.toLowerCase();
      body.append(s);
    } else if (f.link) {
      const a = el('span', 'chat-link', f.link);
      a.dataset.url = f.link;
      body.append(a);
    } else body.append(document.createTextNode(f.text ?? ''));
  }
}

function markDeleted(line) {
  // Moderatoren sehen den Text durchgestrichen, alle anderen „‹Nachricht gelöscht›“ (eigene bleiben lesbar)
  if (chatMe?.mod || line.classList.contains('self')) {
    line.classList.add('deleted');
    return;
  }
  line.classList.add('hidden-text');
  line.querySelector('.chat-text')?.replaceChildren(document.createTextNode('‹Nachricht gelöscht›'));
}

function addChatLine(m) {
  const list = $('chatList');
  if (m.id && list.querySelector(`[data-id="${CSS.escape(m.id)}"]`)) return;
  if (m.login) {
    chatMsgs.set(m.id, m);
    if (chatMsgs.size > 600) chatMsgs.delete(chatMsgs.keys().next().value);
  }
  const line = chatLineElement(m);
  // Verlauf vor die Live-Nachrichten (nach Zeit), sonst unten anhängen
  if (m.history) {
    const later = [...list.children].find((c) => !c.classList.contains('history') && !c.classList.contains('system'));
    list.insertBefore(line, later ?? null);
  } else list.append(line);
  while (list.childElementCount > CHAT_MAX) list.firstElementChild.remove();
  if (chatStick) list.scrollTop = list.scrollHeight;
  else $('chatJump').hidden = false;
}

function openChatLink(url) {
  const full = /^https?:\/\//i.test(url) ? url : `https://${url}`;
  const tw = /^https?:\/\/(?:www\.|m\.)?twitch\.tv\/([a-z0-9_]{3,25})\/?$/i.exec(full);
  if (tw) {
    if (state.fullscreen) gx.setFullscreen(false);
    Twitch.openChannel(tw[1].toLowerCase());
  } else gx.openExternal(full);
}

// ---------------------------------------------------------------- Eingabe, Befehle, Vorschläge

function setChatReply(m) {
  chatReplyTo = m;
  $('chatReply').hidden = !m;
  $('chatReplyText').textContent = m ? `Antwort an @${m.name}: ${m.text ?? ''}` : '';
  renderChatRoom();
  if (m) $('chatInput').focus();
}

let chatCommandRuns = false;

async function submitChat() {
  const input = $('chatInput');
  const text = input.value.trim();
  if (!text || chatCommandRuns) return;
  hideChatSuggestions();
  const cmd = parseCommand(text);
  if (cmd && cmd.name !== 'me') {
    const def = findCommand(cmd.name);
    if (!def) return chatInfo(`Unbekannter Befehl: /${cmd.name} – /help zeigt alle Befehle.`);
    if (def.name === 'help') {
      input.value = '';
      chatInfo(`Befehle: ${COMMANDS.filter((c) => allowed(c, chatMe)).map((c) => `/${c.name}`).join('  ')}`);
      chatInfo('Tippe / für Vorschläge mit Erklärung. @ ergänzt Namen, : ergänzt Emotes, Tab vervollständigt.');
      return;
    }
    if (def.name === 'user') {
      if (!cmd.words[0]) return chatInfo(`So geht's: /user ${def.args} – ${def.description}`);
      input.value = '';
      return openChatCard(cmd.words[0].replace(/^@/, '').toLowerCase(), null);
    }
    // Gleich leeren: ein zweites Enter soll ihn nicht noch einmal ausführen, und was währenddessen getippt wird, bleibt
    chatCommandRuns = true;
    input.value = '';
    const r = await gx
      .twitchChatCommand(def.name, cmd.args, { roomId: chatRoom.roomId, broadcaster: Boolean(chatMe?.broadcaster), mod: Boolean(chatMe?.mod) })
      .catch((err) => ({ ok: false, error: cleanError(err) }));
    chatCommandRuns = false;
    if (r?.ok) {
      if (r.message) chatInfo(r.message);
    } else {
      if (!input.value) input.value = text;
      chatInfo(r?.error ?? 'Befehl fehlgeschlagen');
    }
    return;
  }
  if (chat.send(text, { replyTo: chatReplyTo })) {
    input.value = '';
    setChatReply(null);
    chatStick = true;
    chatRecentEmotes = [...new Set([...text.split(/\s+/).filter((w) => chat.twitchEmotes.has(w) || chat.emotes.has(w)), ...chatRecentEmotes])].slice(0, 24);
    tickChatCooldown();
  }
}

/** Wort vor dem Cursor: { start, word }. */
function chatWord(input) {
  const pos = input.selectionStart ?? input.value.length;
  const before = input.value.slice(0, pos);
  const start = before.lastIndexOf(' ') + 1;
  return { start, word: before.slice(start), pos };
}

function allChatEmotes() {
  return new Map([...(chat?.twitchEmotes ?? []), ...(chat?.emotes ?? [])]);
}

/** Vorschläge beim Tippen: /Befehle, @Namen, Namen nach /ban usw., :Emotes. [manual]: per Tab angefordert. */
function updateChatSuggestions(manual = false) {
  const input = $('chatInput');
  if (input.selectionStart !== input.selectionEnd) return hideChatSuggestions();
  const { start, word } = chatWord(input);
  const text = input.value;
  let items = [];
  if (start === 0 && word.startsWith('/')) {
    items = commandSuggestions(word.slice(1), chatMe).map((c) => ({ kind: 'cmd', cmd: c, insert: `/${c.name}` }));
  } else if (word.startsWith('@')) {
    items = chat.chattersMatching(word.slice(1)).map((u) => ({ kind: 'user', ...u, insert: `@${u.name}` }));
  } else if (start > 0 && text.startsWith('/') && !text.slice(0, start - 1).includes(' ') && findCommand(text.slice(1, start - 1))?.user) {
    items = chat.chattersMatching(word).map((u) => ({ kind: 'user', ...u, insert: u.name }));
  } else if ((word.startsWith(':') && word.length >= 3) || (manual && word.length >= 2)) {
    const q = word.replace(/^:/, '').toLowerCase();
    const list = [...allChatEmotes()].filter(([n]) => n.toLowerCase().includes(q));
    list.sort((a, b) => Number(!a[0].toLowerCase().startsWith(q)) - Number(!b[0].toLowerCase().startsWith(q)) || a[0].length - b[0].length);
    items = list.slice(0, 20).map(([name, url]) => ({ kind: 'emote', name, url, insert: name }));
    // Tab ohne ":" vervollständigt auch Namen aus dem Chat
    if (manual && !word.startsWith(':')) items.push(...chat.chattersMatching(word, 5).map((u) => ({ kind: 'user', ...u, insert: u.name })));
  }
  chatSuggest = { items, active: 0, manual };
  if (manual && items.length === 1) return applyChatSuggestion(items[0]);
  renderChatSuggestions();
}

function renderChatSuggestions() {
  const box = $('chatSuggest');
  box.replaceChildren();
  chatSuggest.items.slice(0, 30).forEach((s, i) => {
    const li = el('li', i === chatSuggest.active ? 'active' : null);
    if (s.kind === 'cmd') {
      const d = el('div', 'cmd');
      const b = el('b', null, `/${s.cmd.name}`);
      if (s.cmd.args) b.append(el('i', null, ` ${s.cmd.args}`));
      d.append(b, el('small', null, s.cmd.description));
      li.append(d);
    } else if (s.kind === 'user') {
      const n = el('b', null, s.insert);
      n.style.color = nameColor(null, s.login);
      li.append(n);
    } else {
      const img = el('img');
      img.src = s.url;
      img.alt = '';
      li.append(img, el('span', null, s.name));
    }
    li.addEventListener('mousedown', (e) => {
      e.preventDefault();
      applyChatSuggestion(s);
    });
    box.append(li);
  });
  box.hidden = !chatSuggest.items.length;
  if (!box.hidden) box.children[chatSuggest.active]?.scrollIntoView({ block: 'nearest' });
}

function hideChatSuggestions() {
  chatSuggest = { items: [], active: 0 };
  $('chatSuggest').hidden = true;
}

function applyChatSuggestion(s) {
  if (!s) return;
  const input = $('chatInput');
  const { start, pos } = chatWord(input);
  const after = input.value.slice(pos);
  const glue = after.startsWith(' ') ? '' : ' ';
  input.value = input.value.slice(0, start) + s.insert + glue + after;
  const caret = start + s.insert.length + 1;
  input.setSelectionRange(caret, caret);
  input.focus();
  if (s.kind === 'emote') chatRecentEmotes = [s.name, ...chatRecentEmotes.filter((n) => n !== s.name)].slice(0, 24);
  hideChatSuggestions();
  if (s.kind === 'cmd' && s.cmd.user) updateChatSuggestions();
}

function insertIntoChat(text) {
  const input = $('chatInput');
  const pos = input.selectionStart ?? input.value.length;
  const before = input.value.slice(0, pos);
  const after = input.value.slice(pos);
  const pre = before && !before.endsWith(' ') ? ' ' : '';
  input.value = `${before}${pre}${text} ${after.trimStart()}`;
  const caret = (before + pre + text + ' ').length;
  input.setSelectionRange(caret, caret);
  input.focus();
}

function renderEmotePicker(filter = '') {
  const box = $('chatEmotes');
  const search = el('input');
  search.type = 'text';
  search.placeholder = 'Emotes suchen';
  search.value = filter;
  search.addEventListener('keydown', (e) => e.stopPropagation());
  search.addEventListener('input', () => {
    renderEmotePicker(search.value);
    const s = $('chatEmotes').querySelector('input');
    s.focus();
    s.setSelectionRange(s.value.length, s.value.length);
  });
  box.replaceChildren(search);
  const all = allChatEmotes();
  const q = filter.trim().toLowerCase();
  const match = ([n]) => !q || n.toLowerCase().includes(q);
  const byName = (a, b) => a[0].localeCompare(b[0], 'de', { sensitivity: 'base' });
  const sections = [
    ['Zuletzt benutzt', chatRecentEmotes.filter((n) => all.has(n)).map((n) => [n, all.get(n)])],
    ['Kanal (7TV, BTTV, FFZ)', [...(chat?.channelEmotes ?? [])].sort(byName)],
    ['Twitch', [...(chat?.twitchEmotes ?? [])]],
    ['Global (7TV, BTTV, FFZ)', [...(chat?.globalEmotes ?? [])].sort(byName)],
  ];
  let any = false;
  for (const [title, list] of sections) {
    const items = list.filter(match).slice(0, 400);
    if (!items.length) continue;
    any = true;
    box.append(el('h4', null, title));
    const grid = el('div', 'grid');
    for (const [name, url] of items) {
      const b = el('button');
      b.type = 'button';
      b.title = name;
      const img = el('img');
      img.src = url;
      img.alt = name;
      img.loading = 'lazy';
      b.append(img);
      b.addEventListener('click', () => {
        chatRecentEmotes = [name, ...chatRecentEmotes.filter((n) => n !== name)].slice(0, 24);
        insertIntoChat(name);
      });
      grid.append(b);
    }
    box.append(grid);
  }
  if (!any) box.append(el('p', 'info-note', q ? 'Keine passenden Emotes' : 'Emotes werden geladen …'));
}

// ---------------------------------------------------------------- Profilkarte

function closeChatCard() {
  $('chatCard').hidden = true;
  $('chatCard').replaceChildren();
}

async function openChatCard(login, msg) {
  if (!login) return;
  const card = $('chatCard');
  const channel = chatLogin ?? replay?.login ?? '';
  const myLogin = chat?.auth?.login ?? null;
  const self = myLogin === login;
  const canSend = Boolean(chat?.canSend) && !replay;
  const canModerate = Boolean(chatMe?.mod) && !self && login !== channel && !replay;
  const theirs = [...chatMsgs.values()].filter((m) => m.login === login && !m.system);
  const last = msg ?? theirs[theirs.length - 1] ?? null;
  card.replaceChildren();
  const close = el('button', 'icon-btn close');
  close.append(icon('close'));
  close.title = 'Schließen';
  close.addEventListener('click', closeChatCard);
  const head = el('div', 'head');
  const avatar = el('img', 'avatar');
  avatar.alt = '';
  const text = el('div');
  const name = el('b', null, last?.name ?? login);
  name.style.color = nameColor(last?.color, login);
  const facts = el('small', null, 'Lädt …');
  text.append(name, facts);
  head.append(avatar, text);
  card.append(close, head);
  const desc = el('p', 'desc');
  desc.hidden = true;
  card.append(desc);
  if (msg?.text) card.append(el('div', 'quote', msg.text));
  const actions = el('div', 'actions');
  const action = (label, run, cls = '') => {
    const b = el('button', `pill small ${cls}`.trim(), label);
    b.addEventListener('click', run);
    actions.append(b);
  };
  const ctx = () => ({ roomId: chatRoom.roomId, broadcaster: Boolean(chatMe?.broadcaster), mod: Boolean(chatMe?.mod) });
  const run = async (name, args) => {
    closeChatCard();
    const r = await gx.twitchChatCommand(name, args, ctx());
    chatInfo(r?.ok ? r.message ?? 'Erledigt.' : r?.error ?? 'Fehlgeschlagen');
  };
  if (canSend && msg && !/^(self-|info-|sys-)/.test(msg.id)) action('Antworten', () => {
    closeChatCard();
    setChatReply(msg);
  });
  if (canSend && !self) {
    action('Erwähnen', () => {
      closeChatCard();
      insertIntoChat(`@${last?.name ?? login}`);
    });
    action('Flüstern', () => {
      closeChatCard();
      const input = $('chatInput');
      input.value = `/w ${login} `;
      input.focus();
    });
  }
  if (msg?.text) action('Kopieren', () => {
    navigator.clipboard?.writeText(msg.text).catch(() => {});
    closeChatCard();
    toast('Nachricht kopiert');
  });
  action('Kanal öffnen', () => {
    closeChatCard();
    if (state.fullscreen) gx.setFullscreen(false);
    Twitch.openChannel(login, last?.name ?? login);
  });
  if (canModerate) {
    if (msg && !/^(self-|info-|sys-)/.test(msg.id)) action('Löschen', async () => {
      closeChatCard();
      const r = await gx.twitchChatDelete(msg.id, ctx());
      if (!r?.ok) chatInfo(r?.error ?? 'Löschen fehlgeschlagen');
    }, 'mod');
    action('Timeout 1 Min.', () => run('timeout', `${login} 60`), 'mod');
    action('Timeout 10 Min.', () => run('timeout', `${login} 600`), 'mod');
    action('Timeout 1 Std.', () => run('timeout', `${login} 3600`), 'mod');
    action('Timeout 1 Tag', () => run('timeout', `${login} 86400`), 'mod');
    action('Bannen', () => run('ban', login), 'danger');
    action('Bann aufheben', () => run('unban', login), 'mod');
  }
  if (canSend && !self) action('Blockieren', () => run('block', login), 'danger');
  card.append(actions);
  if (theirs.length) {
    card.append(el('h5', null, `Nachrichten im Chat (${theirs.length})`));
    const h = el('div', 'history');
    for (const m of theirs.slice(-50).reverse()) h.append(el('div', null, `${chatTimeFormat.format(new Date(m.time ?? Date.now()))}  ${m.text ?? ''}`));
    card.append(h);
  }
  card.hidden = false;
  const info = await gx.twitchChatUser(login, channel).catch(() => null);
  if (card.hidden || !card.contains(facts)) return;
  if (!info) {
    facts.textContent = '';
    return;
  }
  if (info.avatar) avatar.src = info.avatar;
  name.textContent = info.name;
  const date = (t) => new Date(t).toLocaleDateString('de-DE', { day: 'numeric', month: 'long', year: 'numeric' });
  facts.textContent = [info.createdAt && `Konto erstellt am ${date(info.createdAt)}`, info.followedAt && `Folgt seit ${date(info.followedAt)}`, info.followers != null && `${count(info.followers)} Follower`].filter(Boolean).join(' · ');
  if (info.description) {
    desc.textContent = info.description;
    desc.hidden = false;
  }
}

// ---------------------------------------------------------------- Chat-Wiedergabe (VODs)

async function startReplay(vod, login) {
  if (!vod) return;
  chat?.close();
  stopReplay();
  chatLogin = null;
  replay = { vod, login, buffer: [], cursor: null, start: -1, timer: null, shown: 0, busy: false, failures: 0, emotes: new Map() };
  const r = replay;
  $('chatTitle').textContent = 'Chat-Wiedergabe';
  $('chatSub').textContent = `${login ?? ''} · läuft mit dem Video`;
  $('chatList').replaceChildren(el('div', 'chat-line system', 'Der Chat läuft passend zur Stelle im Video mit.'));
  chatMsgs.clear();
  setChatReply(null);
  closeChatCard();
  hideChatSuggestions();
  $('chatEmotes').hidden = true;
  $('chatRoom').hidden = true;
  renderChatState();
  replayExtras(r);
  r.timer = setInterval(() => replayTick(r), 700);
  chatWanted ??= state.settings?.twitchChatOpen === true;
  if (chatWanted) toggleChat(true);
}

function stopReplay() {
  if (!replay) return;
  clearInterval(replay.timer);
  replay = null;
}

/** Abzeichen und 7TV/BTTV/FFZ-Emotes des Kanals – sobald Kanal und Kanal-Nummer bekannt sind (kommen mit den Details). */
function replayExtras(r) {
  const t = state.details?.twitch;
  const login = r.login ?? t?.channelLogin ?? null;
  if (login && !r.badgesFor) {
    r.badgesFor = login;
    r.login = login;
    $('chatSub').textContent = `${login} · läuft mit dem Video`;
    gx.twitchBadges(login).then((b) => {
      if (replay === r) chatBadges = b ?? {};
    });
  }
  const room = t?.channelUserId ?? null;
  if (room && !r.emotesFor) {
    r.emotesFor = room;
    thirdPartyEmotes(room)
      .then((map) => {
        if (replay === r) r.emotes = map;
      })
      .catch(() => {});
  }
}

/** Ein Schritt: passende Nachrichten nachladen und bis zur aktuellen Stelle zeigen. */
async function replayTick(r) {
  if (replay !== r || r.busy || $('chatPanel').hidden) return;
  if (!r.badgesFor || !r.emotesFor) replayExtras(r);
  if (r.failures && Date.now() < r.retryAt) return;
  r.busy = true;
  try {
    const pos = Math.floor((player.positionMs || 0) / 1000);
    const step = replayStep(r, pos, Date.now());
    if (step === 'load') {
      // Gesprungen (oder Anfang): ab hier neu laden
      const atEnd = r.loadedAt && !r.cursor && pos >= r.start - 2;
      const from = Math.max(0, pos - 30);
      const page = await gx.twitchReplay(r.vod, from, null);
      if (replay !== r) return;
      r.loadedAt = Date.now();
      // Hinter der letzten Nachricht kam auch jetzt nichts dazu: das Gezeigte stehen lassen
      if (!atEnd || page.messages.length) {
        r.buffer = page.messages;
        r.cursor = page.next;
        r.start = from;
        r.shown = 0;
        $('chatList').replaceChildren();
      }
    } else if (step === 'rewind') {
      // Zurückgespult, aber noch im Geladenen: ab dort neu zeigen
      const at = r.buffer.findIndex((m) => m.offset >= pos - 30);
      r.shown = at < 0 ? r.buffer.length : at;
      $('chatList').replaceChildren();
    }
    let rounds = 0;
    while (r.cursor && (r.buffer.length ? r.buffer[r.buffer.length - 1].offset : 0) < pos + 20 && rounds++ < 5) {
      const page = await gx.twitchReplay(r.vod, null, r.cursor);
      if (replay !== r) return;
      r.buffer.push(...page.messages);
      r.cursor = page.next;
    }
    // Neue Nachrichten bis zur Stelle anhängen
    const list = $('chatList');
    while (r.shown < r.buffer.length && r.buffer[r.shown].offset <= pos) {
      const raw = r.buffer[r.shown++];
      if (list.querySelector(`[data-id="${CSS.escape(raw.id)}"]`)) continue;
      const m = replayMessage(raw, r.emotes);
      chatMsgs.set(m.id, m);
      if (chatMsgs.size > 600) chatMsgs.delete(chatMsgs.keys().next().value);
      list.append(chatLineElement(m, { replayMode: true }));
    }
    while (list.childElementCount > CHAT_MAX) list.firstElementChild.remove();
    if (chatStick) list.scrollTop = list.scrollHeight;
    // Weit hinter der Stelle: Speicher freigeben
    if (r.buffer.length > 3000) {
      const keep = r.buffer.findIndex((m) => m.offset >= pos - 600);
      if (keep > 0) {
        r.buffer = r.buffer.slice(keep);
        r.shown = Math.max(0, r.shown - keep);
        r.start = r.buffer[0]?.offset ?? pos;
      }
    }
    r.failures = 0;
  } catch (err) {
    r.failures++;
    r.retryAt = Date.now() + Math.min(30000, 2000 * r.failures);
    if (r.failures === 1 && !$('chatList').querySelector('.chat-line:not(.system)')) chatInfo(`Chat-Wiedergabe: ${cleanError(err)}`);
  } finally {
    r.busy = false;
  }
}

/** Nachricht der Chat-Wiedergabe → Chat-Zeile (Twitch-Emotes aus den Stücken, 7TV/BTTV/FFZ aus dem Text). */
function replayMessage(raw, emotes) {
  const frags = [];
  let text = '';
  for (const f of raw.frags) {
    if (f.emoteId) {
      frags.push({ emote: true, name: f.name, url: `https://static-cdn.jtvnw.net/emoticons/v2/${f.emoteId}/default/dark/1.0` });
      text += f.name;
    } else {
      frags.push(...fragmentsOf(f.text ?? '', '', emotes));
      text += f.text ?? '';
    }
  }
  let action = false;
  if (text.startsWith('\u0001ACTION ') && text.endsWith('\u0001')) {
    action = true;
    text = text.slice(8, -1);
    const first = frags.find((x) => x.text != null);
    if (first) first.text = first.text.replace('\u0001ACTION ', '');
    const lastText = [...frags].reverse().find((x) => x.text != null);
    if (lastText) lastText.text = lastText.text.replace(/\u0001$/, '');
  }
  return { id: raw.id, login: raw.login, name: raw.name, color: raw.color, badgeList: raw.badges, frags, text, action, time: raw.offset * 1000 };
}

function onTwitchAccount() {
  // Neu angemeldet oder abgemeldet: Chat mit dem passenden Zugang neu betreten
  if (chatLogin) startChat(chatLogin);
  if (!$('errorBox').hidden) renderStatus('error');
}

// Werbeblocker: meldet Werbepausen über einen BroadcastChannel
let adChannel = null;
// Werbepause: was verdeckt werden muss (AdCover), kurz in 360p, zeitversetzt aus der Aufzeichnung
const ad = { cover: new AdCover(), covered: false, pip: null, bridge: false, archive: null, timer: null };

// Protokoll des Werbeblockers (Einstellungen → „Kopieren“): seine letzten Meldungen, gleiche hintereinander
// zusammengefasst – ohne Playlists, Anfragen (Konto-Header) und Proxy-Zugangsdaten
const adLog = [];
const AD_LOG_MAX = 400;
const AD_LOG_SKIP = new Set(['proxy-fetch', 'proxy-fetch-response', 'fetch-request', 'fetch-response', 'seen-master', 'seen-playlist', 'viewer', 'spoofing', 'archive-mode', 'proxy', 'stalled', 'page']);

function logAdEvent(d) {
  if (!d?.event || AD_LOG_SKIP.has(d.event)) return;
  const { event, playlist: _playlist, headers: _headers, req: _req, init: _init, uris: _uris, ...rest } = d;
  const line = `${event}${Object.keys(rest).length ? ' ' + JSON.stringify(rest) : ''}`;
  const prev = adLog.at(-1);
  if (prev?.line === line) {
    prev.n++;
    prev.last = Date.now();
    return;
  }
  adLog.push({ at: Date.now(), last: Date.now(), line, n: 1 });
  if (adLog.length > AD_LOG_MAX) adLog.shift();
}

/** Proxy-Adressen ohne Zugangsdaten (httpproxy://user:pass@host → httpproxy://…@host). */
function redactProxies(text) {
  return String(text ?? '').replace(/(httpproxy:\/\/)[^\s,;/]*@/gi, '$1…@');
}

function adLogText() {
  const s = state.settings ?? {};
  const time = (ms) => new Date(ms).toLocaleTimeString('de-DE', { hour12: false }) + '.' + String(ms % 1000).padStart(3, '0');
  const head = [
    `GX Tube Desktop ${state.info?.version ?? '?'} – Protokoll des Twitch-Werbeblockers, ${new Date().toLocaleString('de-DE')}`,
    `Proxy: ${s.twitchProxyMode ?? 'fallback'} ${redactProxies(s.twitchProxyUrl) || '(Standard: luminous.dev)'} · Ad-Spoofing: ${s.twitchAdSpoofing !== false ? 'an' : 'aus'} · Aufzeichnung: ${s.twitchArchive !== false ? 'an' : 'aus'} · HEVC/AV1: ${s.twitchEnhanced ? 'an' : 'aus'} · angemeldet: ${Twitch.account()?.loggedIn ? 'ja' : 'nein'}`,
    isTwitch(state.video) ? `Twitch: ${state.video.channelLogin || state.video.id}` : 'Gerade kein Twitch-Stream offen',
    '',
  ];
  return head.concat(adLog.map((e) => `${time(e.at)} ${e.line}${e.n > 1 ? ` (${e.n}×, bis ${time(e.last)})` : ''}`)).join('\n');
}

/** Einstellungen des Werbeblockers: Ad-Spoofing, Aufzeichnung statt schwarz und Playlist-Proxy. */
function syncAdBlock(s) {
  notifyAdBlock({ event: 'spoofing', enabled: s?.twitchAdSpoofing !== false });
  notifyAdBlock({ event: 'archive-mode', enabled: s?.twitchArchive !== false });
  notifyAdBlock({ event: 'proxy', mode: s?.twitchProxyMode ?? 'fallback', url: s?.twitchProxyUrl ?? '' });
}

function notifyAdBlock(msg) {
  try {
    adChannel ??= new BroadcastChannel('gx-twitch-adblock');
    adChannel.postMessage(msg);
  } catch {
    // egal
  }
}

function bindAdBlock() {
  try {
    adChannel ??= new BroadcastChannel('gx-twitch-adblock');
  } catch {
    return;
  }
  adChannel.addEventListener('message', (e) => {
    const d = e.data ?? {};
    // v2 httpproxy://-Anfragen über den Hauptprozess (Node) tunneln – unabhängig vom aktuellen Zustand
    if (d.event === 'proxy-fetch' && d.id && d.req) {
      gx.twitchProxyFetch(d.req)
        .then((res) => notifyAdBlock({ event: 'proxy-fetch-response', id: d.id, ...(res ?? { ok: false, error: 'keine Antwort' }) }))
        .catch((err) => notifyAdBlock({ event: 'proxy-fetch-response', id: d.id, ok: false, status: 0, body: '', error: String(err?.message ?? err) }));
      return;
    }
    logAdEvent(d);
    if (!isTwitch(state.video)) {
      // Die stumme Vorschau der Startseite hat keine Einblendung: lieber das Standbild als Werbung oder Schwarz
      if (d.event === 'masked') stopPreview();
      return;
    }
    if (d.event === 'ad-start') state.ads = (state.ads ?? 0) + 1;
    // nur Werbung der eigenen Sitzung zählen – nicht die Start-Werbung der Ersatz-Sitzungen (auch außerhalb von Pausen)
    else if (d.event === 'ad-spoofed' && !d.backup) state.adsSpoofed = (state.adsSpoofed ?? 0) + (Number(d.count) || 1);
    else if (d.event === 'ad-summary') console.info('[twitch-werbung]', JSON.stringify(d));
    else if (d.event === 'masked') ad.cover.mask(d);
    else if (d.event === 'unmasked') ad.cover.unmask();
    else if (d.event === 'ad-end') {
      ad.cover.unmask();
      ad.bridge = false;
      ad.archive = null;
    } else if (d.event === 'bridge') ad.bridge = Boolean(d.on);
    else if (d.event === 'archive') {
      player.setArchive(Boolean(d.on));
      ad.archive = d.on ? { endsAt: Number(d.endsAt) || 0 } : null;
    }
    updateAdOverlay();
  });
}

const secondsLeft = (endsAt) => {
  const left = endsAt ? Math.ceil((endsAt - Date.now()) / 1000) : 0;
  return left > 0 && left <= 600 ? left : 0;
};

/** Verdeckt: [hold] schwarzes Ersatzbild, sonst Werbung · [archive]: gleich übernimmt die Aufzeichnung, sie holt noch auf. */
function coveredText({ hold, endsAt = 0, archive = false }) {
  const base = hold ? 'Twitch zeigt gerade überall Werbung' : 'Werbung läuft im Hintergrund stumm';
  const left = secondsLeft(endsAt);
  if (archive) return `${base} – gleich geht's zeitversetzt aus der Aufzeichnung weiter.`;
  return left ? `${base} – noch ca. ${left} s …` : `${base} – gleich geht's ${hold ? 'live ' : ''}weiter.`;
}

/**
 * Einblendung und Stummschaltung nach dem, was der Player gerade zeigt ([AdCover]) – läuft mit, solange noch etwas zu
 * verdecken ist oder ein Countdown steht. Sonst ein kleiner Hinweis in der Ecke, das Bild bleibt frei.
 */
function updateAdOverlay() {
  clearTimeout(ad.timer);
  ad.timer = null;
  const [shown, next, frame] = player.segmentsAhead();
  let cover = ad.cover.at(shown, next);
  // stumm, bis die Werbung vorbei ist – auch wenn währenddessen die Lautstärke geändert wird
  player.forceMute('ad', Boolean(cover && !cover.hold));
  // Der Ton ist schon wieder da, aber das letzte Werbebild steht noch
  const lingers = !cover && ad.cover.lingers(frame);
  if (lingers) cover = { hold: false };
  ad.covered = Boolean(cover && !cover.hold);
  adPip();
  let text = '';
  if (cover) text = coveredText({ ...ad.cover.masked, hold: cover.hold });
  else if (ad.archive) {
    const left = secondsLeft(ad.archive.endsAt);
    text = `Werbepause${left ? ` (noch ca. ${left} s)` : ''} – der Stream läuft so lange zeitversetzt aus der Aufzeichnung.`;
  } else if (ad.bridge) text = 'Werbepause übersprungen – kurz in niedrigerer Qualität.';
  const o = $('adOverlay');
  if (text && $('adText').textContent !== text) $('adText').textContent = text;
  o.classList.toggle('small', !cover);
  o.hidden = !text;
  const watch = ad.cover.pending || lingers;
  player.watchFrames(watch);
  if (watch) ad.timer = setTimeout(updateAdOverlay, 100);
  else if (ad.archive) ad.timer = setTimeout(updateAdOverlay, 1000);
}

/** Bild im Bild zeigt das nackte Video ohne Einblendung: Es schließt, solange Werbung verdeckt ist, und kommt danach wieder. */
function adPip() {
  if (ad.covered) {
    if (!document.pictureInPictureElement) return;
    ad.pip = state.video?.id ?? null;
    document.exitPictureInPicture().catch(() => {});
  } else if (ad.pip) {
    const same = ad.pip === state.video?.id;
    ad.pip = null;
    if (same) gx.enterPip();
  }
}

/** Neues Video oder Player zu: alles vergessen. */
function resetAdOverlay() {
  ad.cover.reset();
  ad.pip = null;
  ad.bridge = false;
  ad.archive = null;
  updateAdOverlay();
}

// ------------------------------------------------------------------ Hinweise

function toast(text, { action = null, run = null } = {}) {
  const t = el('div', 'toast', text);
  const ms = action && run ? 6000 : 3000;
  if (action && run) {
    const b = el('button', 'toast-action', action);
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      run();
      t.remove();
    });
    t.append(b);
  }
  $('toasts').append(t);
  setTimeout(() => t.classList.add('out'), ms);
  setTimeout(() => t.remove(), ms + 400);
  while ($('toasts').children.length > 3) $('toasts').firstElementChild.remove();
}

// ------------------------------------------------------------------ Verlauf der Ansichten (Zurück/Vorwärts)

// Wie im Browser: jede Seite ein Eintrag; Maustasten Zurück/Vorwärts und Alt+Pfeil blättern darin
const nav = { stack: [], index: -1, restoring: false };
// Seiten mit eigenem Inhalt (andere Suche, anderer Kanal …) bekommen immer einen neuen Eintrag
const CONTEXT_VIEWS = new Set(['search', 'channel', 'playlist', 'watch', 'twchannel', 'twcategory', 'twsearch']);
const YT_VIEWS = new Set(['home', 'search', 'channel', 'playlist', 'shorts', 'subs', 'history', 'playlists', 'later']);

/** Was auf der aktuellen Seite offen ist – damit "Zurück" genau dorthin führt. */
function captureView() {
  const v = state.view;
  if (v === 'search') return { view: v, query: state.search.query, filters: state.searchFilters };
  if (v === 'channel') return { view: v, id: state.channel?.id ?? null, name: state.channel?.data?.name ?? '' };
  if (v === 'playlist') return { view: v, id: state.playlist?.id ?? null, title: state.playlist?.data?.title ?? '' };
  if (v === 'watch') return { view: v, video: state.video ? { ...state.video } : null };
  if (v.startsWith('tw')) return { view: v, tw: Twitch.capture() };
  return { view: v };
}

const entryKey = (e) => JSON.stringify(e.view === 'watch' ? [e.view, e.video?.id ?? null] : e);

function navRecord(next) {
  if (nav.restoring) return;
  if (nav.index >= 0) nav.stack[nav.index] = captureView();
  // Zweimal dasselbe hintereinander (gleiche Suche, gleicher Kanal) zählt einmal
  if (nav.index > 0 && entryKey(nav.stack[nav.index - 1]) === entryKey(nav.stack[nav.index])) {
    nav.stack.splice(nav.index, 1);
    nav.index--;
  }
  const cur = nav.stack[nav.index];
  if (cur && cur.view === next && !CONTEXT_VIEWS.has(next)) return;
  nav.stack.splice(nav.index + 1);
  nav.stack.push({ view: next });
  if (nav.stack.length > 60) nav.stack.shift();
  nav.index = nav.stack.length - 1;
}

function navGo(delta) {
  const i = nav.index + delta;
  if (i < 0 || i >= nav.stack.length) return false;
  nav.stack[nav.index] = captureView();
  nav.index = i;
  restoreView(nav.stack[i]);
  return true;
}

function restoreView(e) {
  nav.restoring = true;
  try {
    // Seite gehört zu YouTube oder Twitch: den Umschalter oben mitnehmen
    const platform = e.view.startsWith('tw') ? 'twitch' : YT_VIEWS.has(e.view) ? 'youtube' : null;
    if (platform && platform !== state.platform) {
      state.platform = platform;
      gx.setSettings({ platform }).then((s) => (state.settings = s), () => {});
      renderPlatform();
    }
    switch (e.view) {
      case 'watch':
        if (state.video && (!e.video || e.video.id === state.video.id)) setWatch('full');
        else if (e.video) {
          gx.play(e.video, null);
          setWatch('full');
        } else showView('home');
        break;
      case 'search':
        if (e.query && (state.search.query !== e.query || state.searchFilters !== e.filters)) {
          if (e.filters) state.searchFilters = e.filters;
          $('searchInput').value = e.query;
          runSearch(e.query);
        } else showView('search');
        break;
      case 'channel':
        if (e.id && state.channel?.id !== e.id) openChannel(e.id, e.name);
        else showView('channel');
        break;
      case 'playlist':
        if (e.id && state.playlist?.id !== e.id) openPlaylist(e.id, e.title);
        else showView('playlist');
        break;
      default:
        if (!(e.tw && Twitch.restore(e.view, e.tw))) showView(e.view);
    }
  } finally {
    nav.restoring = false;
  }
}

function bindNav() {
  // Maustasten 4/5 (Zurück/Vorwärts)
  window.addEventListener('mouseup', (e) => {
    if (e.button !== 3 && e.button !== 4) return;
    e.preventDefault();
    navGo(e.button === 3 ? -1 : 1);
  });
}

// ------------------------------------------------------------------ YouTube-Seitenleiste

const GUIDE_MAIN = [['home', 'home', 'Startseite'], ['shorts', 'shorts', 'Shorts'], ['subs', 'subscriptions', 'Abos']];
const GUIDE_YOU = [['history', 'history', 'Verlauf'], ['playlists', 'library', 'Playlists'], ['later', 'clock', 'Später ansehen']];
const GUIDE_DOCK_MIN = 1000; // schmaler: nur noch zum Aufklappen (wie youtube.com)
const GUIDE_SUBS = 7;
let guideOverlay = false;
let guideAllSubs = false;

function bindGuide() {
  $('btnGuide').addEventListener('click', () => {
    if (guideDocked()) {
      const mini = !state.settings?.guideMini;
      state.settings = { ...state.settings, guideMini: mini };
      gx.setSettings({ guideMini: mini }).then((s) => (state.settings = s), () => {});
    } else guideOverlay = !guideOverlay;
    renderGuide();
  });
  $('guideBackdrop').addEventListener('click', () => closeGuideOverlay());
  window.addEventListener('resize', () => renderGuide());
}

// Fest am Rand nur bei YouTube, breitem Fenster und außerhalb der Wiedergabeseite (dort klappt sie über dem Inhalt auf)
const guideDocked = () => state.platform === 'youtube' && state.view !== 'watch' && window.innerWidth >= GUIDE_DOCK_MIN;

function closeGuideOverlay() {
  if (!guideOverlay) return;
  guideOverlay = false;
  renderGuide();
}

function renderGuide() {
  const box = $('ytGuide');
  const yt = state.platform === 'youtube';
  const docked = guideDocked();
  const mini = docked && Boolean(state.settings?.guideMini);
  document.body.classList.toggle('guide-docked', docked);
  document.body.classList.toggle('guide-mini', mini);
  $('btnGuide').hidden = !yt;
  if (!yt) guideOverlay = false;
  if (!yt || (!docked && !guideOverlay)) {
    box.hidden = true;
    $('guideBackdrop').hidden = true;
    return;
  }
  box.hidden = false;
  box.classList.toggle('overlay', !docked);
  box.classList.toggle('mini', mini);
  $('guideBackdrop').hidden = docked;
  const entry = ([view, ic, label]) => {
    const b = el('button', 'guide-item' + (state.view === view ? ' active' : ''));
    b.append(icon(ic), el('span', null, label));
    b.title = label;
    b.addEventListener('click', () => showView(view));
    return b;
  };
  const main = GUIDE_MAIN.filter(([v]) => v !== 'shorts' || showShorts());
  if (mini) {
    box.replaceChildren(...[...main, ['history', 'history', 'Verlauf']].map(entry));
    return;
  }
  const parts = [...main.map(entry), el('hr'), el('div', 'guide-head', 'Du'), ...GUIDE_YOU.map(entry)];
  if (state.subs.length) {
    parts.push(el('hr'), el('div', 'guide-head', 'Abos'));
    for (const c of guideAllSubs ? state.subs : state.subs.slice(0, GUIDE_SUBS)) {
      const b = el('button', 'guide-item guide-channel' + (state.view === 'channel' && state.channel?.id === c.id ? ' active' : ''));
      const img = el('img');
      img.loading = 'lazy';
      if (c.thumbnail) img.src = c.thumbnail;
      img.alt = '';
      b.append(img, el('span', null, c.name || 'Kanal'));
      b.title = c.name || '';
      b.addEventListener('click', () => openChannel(c.id, c.name));
      parts.push(b);
    }
    if (state.subs.length > GUIDE_SUBS) {
      const more = el('button', 'guide-item');
      more.append(icon(guideAllSubs ? 'chevronUp' : 'chevronDown'), el('span', null, guideAllSubs ? 'Weniger anzeigen' : `${state.subs.length - GUIDE_SUBS} weitere anzeigen`));
      more.addEventListener('click', () => {
        guideAllSubs = !guideAllSubs;
        renderGuide();
      });
      parts.push(more);
    }
  }
  parts.push(el('hr'), entry(['settings', 'settings', 'Einstellungen']));
  box.replaceChildren(...parts);
}

// ------------------------------------------------------------------ Seiten aus der Seitenleiste

function bindPages() {
  $('btnLaterPlay').addEventListener('click', async () => {
    const list = (await gx.watchLater()).map((w) => toRef(w.video));
    if (!list.length) return;
    gx.play(list[0], list);
    setWatch('full');
  });
  $('btnLaterSeen').addEventListener('click', async () => {
    const seen = (await gx.watchLater()).filter(watchedThrough);
    let ids = null;
    for (const w of seen) ids = await gx.setWatchLater(w.video, false);
    if (ids) state.later = new Set(ids);
    toast(`${seen.length} ${seen.length === 1 ? 'gesehenes Video' : 'gesehene Videos'} entfernt`);
    renderLaterPage();
  });
  $('historySearch').addEventListener('input', () => renderHistoryPage());
  $('btnHistoryClear').addEventListener('click', async () => {
    if (!window.confirm('Gesamten Verlauf löschen? „Weiter ansehen“ und die Empfehlungen daraus sind dann weg.')) return;
    await gx.removeHistory(null);
    toast('Verlauf gelöscht');
    renderHistoryPage();
  });
}

/** Shorts: neue von den Abos und welche, die bei ähnlichen Videos auftauchten. */
async function renderShortsPage() {
  const grid = $('shortsGrid');
  if (!grid.childElementCount) showLoading($('shortsStatus'), 'short', 12);
  const lib = await gx.library();
  const subsKey = state.subs.map((c) => c.id).sort().join(',');
  if (state.subs.length && (Date.now() - shortsFeedAt > 5 * 60 * 1000 || subsKey !== shortsFeedFor)) {
    subsShorts = await gx.subscriptionShorts().catch(() => subsShorts);
    shortsFeedAt = Date.now();
    shortsFeedFor = subsKey;
  }
  if (state.view !== 'shorts') return;
  const seen = new Set();
  const list = [...(state.subs.length ? subsShorts : []), ...(lib.shorts ?? [])].filter((v) => v?.id && !seen.has(v.id) && seen.add(v.id));
  grid.replaceChildren(...list.map((v) => videoCard({ ...v, isShort: true })));
  if (list.length) $('shortsStatus').textContent = '';
  else emptyState($('shortsStatus'), 'shorts', 'Noch keine Shorts', 'Sie kommen von deinen Abos und tauchen bei ähnlichen Videos auf.');
}

/** Abos: alle Kanäle oben, darunter ihre neuesten Videos. */
async function renderSubsPage() {
  $('subsPageChips').replaceChildren(...state.subs.map((c) => subChip(c)));
  $('subsPageHint').textContent = state.subs.length ? `${state.subs.length} ${state.subs.length === 1 ? 'Kanal' : 'Kanäle'}` : '';
  const grid = $('subsPageGrid');
  if (!state.subs.length) {
    grid.replaceChildren();
    emptyState($('subsPageStatus'), 'subscriptions', 'Noch keine Abos', 'Auf einer Kanalseite oder unter einem Video „Abonnieren“ klicken.');
    return;
  }
  if (!grid.childElementCount) showLoading($('subsPageStatus'), 'card', 12);
  try {
    const videos = await gx.subscriptionFeed();
    if (state.view !== 'subs') return;
    grid.replaceChildren(...videos.map((v) => videoCard(v)));
    $('subsPageStatus').textContent = videos.length ? '' : 'Noch keine neuen Videos';
  } catch (err) {
    $('subsPageStatus').textContent = 'Konnte nicht geladen werden: ' + cleanError(err);
  }
}

/** Verlauf nach Tagen wie auf youtube.com (Heute, Gestern, Wochentag, Datum). */
async function renderHistoryPage() {
  const all = (await gx.history()).filter((h) => !isTwitch(h.video));
  if (state.view !== 'history') return;
  const q = $('historySearch').value.trim().toLowerCase();
  const list = q ? all.filter((h) => `${h.video.title} ${displayTitle(h.video)} ${h.video.channelName}`.toLowerCase().includes(q)) : all;
  $('btnHistoryClear').hidden = !all.length;
  $('historySearch').hidden = !all.length;
  const parts = [];
  let lastDay = '';
  for (const h of list) {
    const day = dayLabel(h.watchedAt);
    if (day !== lastDay) parts.push(el('h2', 'grid-head', (lastDay = day)));
    parts.push(videoCard(h.video, { progress: h.durationMs > 0 ? h.positionMs / h.durationMs : null, historyId: h.video.id }));
  }
  $('historyGrid').replaceChildren(...parts);
  const status = $('historyStatus');
  if (list.length) status.textContent = '';
  else if (all.length) status.textContent = `Nichts zu „${$('historySearch').value.trim()}“ im Verlauf`;
  else if (state.settings?.historyEnabled === false) emptyState(status, 'history', 'Der Verlauf ist ausgeschaltet', 'Wieder einschalten: Einstellungen → Verlauf speichern.');
  else emptyState(status, 'history', 'Noch nichts angesehen', 'Hier stehen später die Videos, die du geschaut hast.');
}

// ------------------------------------------------------------------ Später ansehen

async function setLater(v, on) {
  try {
    state.later = new Set(await gx.setWatchLater(toRef(v), on));
    toast(on ? 'Unter „Später ansehen“ gemerkt' : 'Aus „Später ansehen“ entfernt', on ? {} : { action: 'Rückgängig', run: () => setLater(v, true).then(() => state.view === 'later' && renderLaterPage()) });
  } catch (err) {
    toast('Merken fehlgeschlagen: ' + cleanError(err));
  }
  for (const b of document.querySelectorAll('.later-btn')) if (b.dataset.later === v.id) fillLaterButton(b);
  if (state.view === 'later') renderLaterPage();
}

const laterItem = (v) => {
  const on = state.later.has(v.id);
  return { icon: 'clock', label: on ? 'Aus „Später ansehen“ entfernen' : 'Später ansehen', run: () => setLater(v, !on) };
};

/** Uhr oben rechts auf dem Bild (beim Überfahren, wie auf youtube.com). */
function laterButton(v) {
  const b = el('button', 'later-btn');
  b.dataset.later = v.id;
  fillLaterButton(b);
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    setLater(v, !state.later.has(v.id));
  });
  return b;
}

function fillLaterButton(b) {
  const on = state.later.has(b.dataset.later);
  b.classList.toggle('on', on);
  b.title = on ? 'Aus „Später ansehen“ entfernen' : 'Später ansehen';
  setIcon(b, on ? 'check' : 'clock');
}

const watchedThrough = (w) => w.durationMs > 0 && w.positionMs >= w.durationMs * 0.95;

async function renderLaterPage() {
  const list = await gx.watchLater();
  if (state.view !== 'later') return;
  const queue = () => list.map((w) => w.video);
  $('laterGrid').replaceChildren(...list.map((w) => videoCard(w.video, { progress: w.durationMs > 0 && w.positionMs > 0 ? w.positionMs / w.durationMs : null, queue })));
  $('laterHint').textContent = list.length ? `${list.length} ${list.length === 1 ? 'Video' : 'Videos'} · nur auf diesem PC` : '';
  $('btnLaterPlay').hidden = !list.length;
  $('btnLaterSeen').hidden = !list.some(watchedThrough);
  if (list.length) $('laterStatus').textContent = '';
  else emptyState($('laterStatus'), 'clock', 'Noch nichts gemerkt', 'Auf die Uhr auf einem Vorschaubild oder unter dem Video auf „Merken“ klicken.');
}

/** Leere Seite: Symbol, Überschrift und was man tun kann. */
function emptyState(status, name, title, text) {
  const box = el('div', 'empty-state');
  box.append(icon(name), el('b', null, title), el('span', null, text));
  status.replaceChildren(box);
}

function dayLabel(ms) {
  if (!ms) return 'Früher';
  const day = (t) => new Date(t).setHours(0, 0, 0, 0);
  const diff = Math.round((day(Date.now()) - day(ms)) / 86_400_000);
  if (diff <= 0) return 'Heute';
  if (diff === 1) return 'Gestern';
  if (diff < 7) return new Date(ms).toLocaleDateString('de-DE', { weekday: 'long' });
  return new Date(ms).toLocaleDateString('de-DE', diff > 300 ? { day: 'numeric', month: 'long', year: 'numeric' } : { day: 'numeric', month: 'long' });
}

let savedPlaylistIds = new Set();

async function renderPlaylistsPage() {
  const lib = await gx.library();
  if (state.view !== 'playlists') return;
  const list = lib.savedPlaylists ?? [];
  savedPlaylistIds = new Set(list.map((p) => p.id));
  $('playlistsGrid').replaceChildren(...list.map((p) => playlistCard(p)));
  if (list.length) $('playlistsStatus').textContent = '';
  else emptyState($('playlistsStatus'), 'library', 'Noch keine Playlists gespeichert', 'Auf einer Playlist-Seite „Speichern“ klicken.');
}

async function togglePlaylistSaved(d) {
  const on = !savedPlaylistIds.has(d.id);
  try {
    const list = await gx.savePlaylist({ id: d.id, title: d.title, thumbnail: d.thumbnail, channelName: d.channelName, channelId: d.channelId, countText: d.countText, mix: d.mix }, on);
    savedPlaylistIds = new Set(list.map((p) => p.id));
    toast(on ? 'Unter „Playlists“ gespeichert' : 'Aus „Playlists“ entfernt');
  } catch (err) {
    toast('Speichern fehlgeschlagen: ' + cleanError(err));
  }
  renderPlaylistHead();
}

// ------------------------------------------------------------------ Zahnrad-Menü, Statistiken, Ambient Mode

function openGear(page = 'main') {
  const anchor = $('btnGear');
  const tw = isTwitch(state.video);
  const sub = (title) => ({ title, above: true, back: () => openGear('main'), cls: 'gear' });
  if (page === 'quality') return openMenu(anchor, tw ? twitchQualityItems() : qualityItems(), sub('Qualität'));
  if (page === 'speed') return openMenu(anchor, SPEEDS.map((x) => ({ label: x === 1 ? 'Standard' : speedLabel(x), checked: video.playbackRate === x, run: () => player.setSpeed(x) })), sub('Wiedergabegeschwindigkeit'));
  if (page === 'captions') return openMenu(anchor, captionItems(), sub('Untertitel'));
  if (page === 'audio') return openMenu(anchor, audioItems(), sub('Tonspur'));
  if (page === 'sleep') return openMenu(anchor, sleepItems(), sub('Schlaf-Timer'));
  const again = (fn) => () => {
    fn();
    openGear('main');
  };
  const items = [];
  if (!tw) items.push({ icon: 'ambient', label: 'Ambient Mode', toggle: true, on: ambientOn(), keepOpen: true, run: again(() => setAmbient(!ambientOn())) });
  if (!player.isLive) items.push({ icon: 'loop', label: 'Endlosschleife', toggle: true, on: video.loop, keepOpen: true, run: again(() => {
    video.loop = !video.loop;
    // In der Schleife endet das Video nie – „Am Ende des Videos“ käme nicht mehr
    if (video.loop && sleep.atEnd) sleep.off();
  }) });
  if (state.captionTracks.length) {
    const cur = state.captionTracks.find((t) => t.key === player.caption);
    items.push({ icon: 'cc', label: `Untertitel (${state.captionTracks.length})`, value: cur ? cur.label : 'Aus', page: true, keepOpen: true, run: () => openGear('captions') });
  }
  if (!player.isLive) items.push({ icon: 'speed', label: 'Wiedergabegeschwindigkeit', value: video.playbackRate === 1 ? 'Standard' : speedLabel(video.playbackRate), page: true, keepOpen: true, run: () => openGear('speed') });
  const audios = tw ? [] : player.audioTracks();
  if (audios.length) {
    const cur = audios.find((t) => t.active);
    items.push({ icon: 'audio', label: 'Tonspur', value: cur ? audioName(cur) : '', page: true, keepOpen: true, run: () => openGear('audio') });
  }
  const h = Math.min(video.videoHeight, video.videoWidth) || player.currentHeight();
  const quality = player.fixedHeight ? qualityLabel(player.fixedHeight) : `Automatisch${h ? ` (${qualityLabel(h)})` : ''}`;
  items.push({ icon: 'tune', label: 'Qualität', value: quality, page: true, keepOpen: true, run: () => openGear('quality') });
  items.push({ icon: 'sleep', label: 'Schlaf-Timer', value: sleep.label(), page: true, keepOpen: true, run: () => openGear('sleep') });
  items.push({ icon: 'camera', label: 'Standbild speichern', value: 'S', run: () => saveFrame() });
  items.push({ icon: 'stats', label: 'Statistiken für Interessierte', toggle: true, on: !$('stats').hidden, keepOpen: true, run: again(() => toggleStats()) });
  openMenu(anchor, items, { above: true, cls: 'gear' });
}

function sleepItems() {
  const items = [{ label: 'Aus', checked: !sleep.active, run: () => sleep.off() }];
  if (!player.isLive) {
    items.push({ label: 'Am Ende des Videos', checked: sleep.atEnd, run: () => {
      sleep.startAtEnd();
      video.loop = false;
      toast('Nach diesem Video ist Schluss');
    } });
  }
  for (const min of SLEEP_MINUTES) {
    items.push({ label: `${min} Minuten`, checked: false, run: () => {
      sleep.start(min);
      toast(`Schlaf-Timer: Pause in ${min} Minuten`);
    } });
  }
  if (sleep.until) items.push({ note: `Läuft: ${sleep.label()}` });
  return items;
}

/** Das gezeigte Bild in voller Auflösung als PNG speichern (Bilder → GX Tube). */
async function saveFrame() {
  if (!state.video || video.readyState < 2 || !video.videoWidth) return toast('Gerade ist kein Bild da');
  // Verdeckte Werbung ist auch kein Standbild (der kleine Hinweis in der Ecke stört nicht)
  if (!$('adOverlay').hidden && !$('adOverlay').classList.contains('small')) return toast('Während der Werbepause geht kein Standbild');
  try {
    const c = document.createElement('canvas');
    c.width = video.videoWidth;
    c.height = video.videoHeight;
    c.getContext('2d').drawImage(video, 0, 0);
    const blob = await new Promise((resolve) => c.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('Bild nicht lesbar');
    const file = await gx.saveFrame(new Uint8Array(await blob.arrayBuffer()), displayTitle(state.video) || state.video.title);
    toast(`Standbild gespeichert: ${file}`);
  } catch (err) {
    toast('Standbild ging nicht: ' + cleanError(err));
  }
}

let statsTimer = null;

function toggleStats(force) {
  const box = $('stats');
  const show = force === undefined ? box.hidden : force;
  box.hidden = !show || !state.video;
  clearInterval(statsTimer);
  if (!box.hidden) {
    renderStats();
    statsTimer = setInterval(renderStats, 1000);
  }
}

/** "Statistiken für Interessierte" oben links im Video: Quelle, Auflösung, Codecs, Bitrate, Puffer, verworfene Bilder. */
function renderStats() {
  const box = $('stats');
  const v = state.video;
  if (!v) return toggleStats(false);
  const st = player.stats();
  const s = state.stream;
  const kbit = (b) => (b ? `${Math.round(b / 1000).toLocaleString('de-DE')} kbit/s` : '–');
  const stage = document.querySelector('.stage').getBoundingClientRect();
  const kind = { sabr: 'SABR', progressive: 'Datei', twitch: 'HLS', dash: 'DASH', hls: 'HLS' }[s?.kind] ?? s?.kind ?? '–';
  const rows = [
    ['Video-ID', isTwitch(v) ? v.id.replace(/^twitch(-vod|-clip)?:/, '') : v.id],
    ['Quelle', [kind, s?.client].filter(Boolean).join(' über ')],
    ['Ansicht / Bilder', `${Math.round(stage.width)}×${Math.round(stage.height)}*${window.devicePixelRatio} / ${st.dropped ?? 0} verworfen von ${st.frames ?? 0}`],
    ['Aktuell / Optimal', `${st.width}×${st.height}${st.frameRate ? '@' + Math.round(st.frameRate) : ''}${st.hdr && st.hdr !== 'SDR' ? ' ' + st.hdr : ''} / ${st.bestHeight ? qualityLabel(st.bestHeight) : '–'}${player.fixedHeight ? ' (fest)' : ''}`],
    ['Lautstärke', player.userMuted ? 'stumm' : `${Math.round(video.volume * 100)} %`],
    ['Codecs', [st.videoCodec, st.audioCodec].filter(Boolean).join(' / ') || '–'],
    ['Bitrate', kbit(st.bitrate)],
    ['Verbindung', kbit(st.estimate)],
    ['Puffer', `${(st.bufferMs / 1000).toFixed(2)} s`],
  ];
  if (player.isLive) rows.push(['Hinter Live', `${(player.behindLiveMs / 1000).toFixed(1)} s`]);
  const close = el('button', 'icon-btn stats-close');
  close.title = 'Schließen';
  close.append(icon('close'));
  close.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleStats(false);
  });
  const list = el('dl');
  for (const [k, val] of rows) list.append(el('dt', null, k), el('dd', null, val));
  box.replaceChildren(close, list);
}

let ambientTimer = null;
let ambientFresh = true;
const ambientOn = () => state.settings?.ambientMode !== false;

async function setAmbient(on) {
  state.settings = { ...state.settings, ambientMode: on };
  updateAmbient();
  state.settings = await gx.setSettings({ ambientMode: on }).catch(() => state.settings);
}

function resetAmbient() {
  ambientFresh = true;
  const c = $('ambient');
  c.getContext('2d').clearRect(0, 0, c.width, c.height);
}

/**
 * Ambient Mode: das Bild alle paar Hundertstelsekunden winzig auf eine Leinwand malen (sanft überblendet) – stark
 * weichgezeichnet und vergrößert ergibt das den Farbschein hinter dem Player. Nur in der Standardansicht.
 */
function updateAmbient() {
  const c = $('ambient');
  const want = ambientOn() && state.watch === 'full' && !state.fullscreen && !state.settings?.theater && Boolean(state.video) && !isTwitch(state.video);
  c.hidden = !want;
  clearInterval(ambientTimer);
  ambientTimer = null;
  if (!want) return;
  const ctx = c.getContext('2d');
  const draw = () => {
    if (document.hidden || video.readyState < 2 || !video.videoWidth) return;
    if (video.paused && !ambientFresh) return;
    ctx.globalAlpha = ambientFresh ? 1 : 0.12;
    try {
      ctx.drawImage(video, 0, 0, c.width, c.height);
      ambientFresh = false;
    } catch {
      // Bild gerade nicht lesbar – beim nächsten Mal
    }
  };
  draw();
  ambientTimer = setInterval(draw, 120);
}

// ------------------------------------------------------------------ Kinomodus, Bild im Bild, Miniplayer, Chat-Breite

function setTheater(on) {
  state.settings = { ...state.settings, theater: on };
  applyTheater();
  gx.setSettings({ theater: on }).then((s) => (state.settings = s), () => {});
}

function applyTheater() {
  const on = Boolean(state.settings?.theater);
  document.body.classList.toggle('theater', on);
  setIcon($('btnTheater'), on ? 'theaterExit' : 'theater');
  $('btnTheater').title = on ? 'Standardansicht (t)' : 'Kinomodus (t)';
  updateAmbient();
}

async function togglePip() {
  try {
    if (document.pictureInPictureElement) await document.exitPictureInPicture();
    else if (ad.covered) {
      ad.pip = ad.pip ? null : (state.video?.id ?? null);
      toast(ad.pip ? 'Bild im Bild kommt gleich nach der Werbung' : 'Bild im Bild bleibt aus');
    } else await video.requestPictureInPicture();
  } catch (err) {
    toast('Bild im Bild geht gerade nicht: ' + cleanError(err));
  }
}

function renderMiniInfo() {
  const v = state.video;
  $('miniTitle').textContent = v ? displayTitle(v) || v.title || '' : '';
  $('miniChannel').textContent = v?.channelName || state.details?.channelName || '';
}

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi));
const MINI_POS = 'gx.miniPos';
let miniDragged = false;

/** Miniplayer dorthin, wo man ihn zuletzt hingezogen hat (Abstand zum rechten und unteren Rand). */
function placeMini() {
  const w = $('watch');
  let pos = null;
  try {
    pos = JSON.parse(localStorage.getItem(MINI_POS) || 'null');
  } catch {
    pos = null;
  }
  if (!pos) {
    w.style.right = w.style.bottom = '';
    return;
  }
  const r = w.getBoundingClientRect();
  w.style.right = clamp(pos.right, 8, window.innerWidth - r.width - 8) + 'px';
  w.style.bottom = clamp(pos.bottom, 8, window.innerHeight - r.height - 8) + 'px';
}

function bindMiniDrag() {
  const w = $('watch');
  w.addEventListener('pointerdown', (e) => {
    if (state.watch !== 'mini' || e.button !== 0 || e.target.closest('button')) return;
    const r = w.getBoundingClientRect();
    const start = { x: e.clientX, y: e.clientY, right: window.innerWidth - r.right, bottom: window.innerHeight - r.bottom };
    let moved = false;
    const move = (ev) => {
      const dx = ev.clientX - start.x;
      const dy = ev.clientY - start.y;
      if (!moved && Math.hypot(dx, dy) < 5) return;
      moved = true;
      w.classList.add('dragging');
      w.style.right = clamp(start.right - dx, 8, window.innerWidth - r.width - 8) + 'px';
      w.style.bottom = clamp(start.bottom - dy, 8, window.innerHeight - r.height - 8) + 'px';
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      w.classList.remove('dragging');
      if (!moved) return;
      localStorage.setItem(MINI_POS, JSON.stringify({ right: parseFloat(w.style.right), bottom: parseFloat(w.style.bottom) }));
      // Der Klick nach dem Ziehen soll den Player nicht vergrößern
      miniDragged = true;
      setTimeout(() => (miniDragged = false), 0);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
  $('miniInfo').addEventListener('click', () => {
    if (state.watch === 'mini' && !miniDragged) setWatch('full');
  });
  window.addEventListener('resize', () => state.watch === 'mini' && placeMini());
}

const CHAT_WIDTH = 'gx.chatWidth';

function applyChatWidth(px = Number(localStorage.getItem(CHAT_WIDTH)) || 340) {
  document.body.style.setProperty('--chat-w', clamp(Math.round(px), 260, 640) + 'px');
}

/** Chat-Breite per Ziehen am linken Rand (Doppelklick: zurück auf Standard). */
function bindChatResize() {
  const handle = $('chatResize');
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add('resizing');
    const move = (ev) => applyChatWidth(window.innerWidth - ev.clientX);
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      document.body.classList.remove('resizing');
      localStorage.setItem(CHAT_WIDTH, String(parseInt(document.body.style.getPropertyValue('--chat-w'), 10) || 340));
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
  });
  handle.addEventListener('dblclick', () => {
    localStorage.removeItem(CHAT_WIDTH);
    applyChatWidth(340);
  });
}

boot().catch((err) => {
  console.error(err);
  toast('Start fehlgeschlagen: ' + cleanError(err));
});
