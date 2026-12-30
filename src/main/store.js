// Einstellungen, Verlauf und Empfehlungen als JSON-Dateien im Benutzerordner der App.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

export const DEFAULT_SETTINGS = {
  deviceName: '',
  deviceId: '',
  maxQuality: 1080,
  autoplay: true,
  sponsorBlock: true,
  sponsorCategories: ['sponsor', 'selfpromo', 'interaction'],
  captions: false, // Untertitel automatisch einschalten (in der Sprache unten, sonst die erste)
  captionLang: 'de',
  dearrow: false, // DeArrow: Titel und Vorschaubilder ohne Clickbait (Community)
  returnDislike: false, // Return YouTube Dislike: Dislike-Zahl im Info-Bereich
  showShorts: true, // Shorts-Reihen auf der Startseite, in der Suche und im Kanal
  theater: false, // Kinomodus: Video über die ganze Breite (Taste t)
  ambientMode: true, // Ambient Mode: Farbschein des Videos hinter dem Player (wie youtube.com)
  guideMini: false, // YouTube-Seitenleiste eingeklappt (nur Symbole)
  castBanner: true, // Hinweis "Streamen vom Handy" auf der Startseite
  volume: 100,
  speed: 1,
  fullscreenOnCast: false,
  focusOnCast: true,
  closeToTray: true,
  openAtLogin: false,
  autoUpdate: true,
  historyEnabled: true,
  platform: 'youtube', // was beim Start offen ist: 'youtube' oder 'twitch'
  twitchLanguage: 'de', // beliebte Twitch-Streams: 'de', 'en' oder '' (alle Sprachen)
  twitchAdSpoofing: true, // Twitch-Werbung zuerst als gesehen melden (Ad-Spoofing), sonst nur Ersatz-Sitzungen
  twitchArchive: true, // Werbung überall: zeitversetzt aus der laufenden Aufzeichnung weiter statt schwarzem Bild
  twitchChatOpen: false, // Chat neben Twitch-Live-Streams gleich zeigen (sonst ausgeblendet)
  // Playlist-Proxy gegen Werbung: 'off', 'fallback' (nur wenn keine eigene Sitzung werbefrei ist) oder 'always'
  twitchProxyMode: 'fallback',
  twitchProxyUrl: '', // eigene Proxy-Adressen (mehrere mit Leerzeichen/Komma); leer = luminous.dev
  twitchEnhanced: false, // Twitch in 1440p / HEVC / AV1 anfragen (Enhanced Broadcasting), sonst nur H.264
  twitchPreview: true, // stumme Live-Vorschau im Titelbild der Twitch-Startseite
  twitchNotify: true, // Benachrichtigung, wenn ein Twitch-Favorit (Stern) live geht
  twitchNotifyFollowed: false, // ... auch für alle gefolgten Kanäle
  twitchFollowRaids: true, // bei einem Raid des laufenden Kanals zum Ziel mitgehen (wie twitch.tv)
  twitchChatHistory: true, // beim Betreten die letzten Chat-Nachrichten laden (recent-messages.robotty.de)
  twitchChatTimestamps: false, // Uhrzeit vor Chat-Nachrichten
  remotePower: true, // Handy darf den PC neu starten und herunterfahren
};

// Einstellungen mit festen Werten und längere Texte (sonst höchstens 60 Zeichen)
const CHOICES = { platform: ['youtube', 'twitch'], twitchLanguage: ['de', 'en', ''], twitchProxyMode: ['off', 'fallback', 'always'] };
const MAX_TEXT = { twitchProxyUrl: 500 };

const MAX_HISTORY = 500;
const MAX_WATCH_LATER = 500;
const MAX_RECOMMENDATIONS = 200;
const MAX_SHORT_RECOMMENDATIONS = 60;

function readJson(file, fallback) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return fallback; // gibt es (noch) nicht
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    // Unlesbar: sonst überschreibt das nächste Speichern sie mit leeren Daten (Abos, Verlauf … weg).
    // Darum zur Rettung beiseitelegen
    console.warn(`[speicher] ${path.basename(file)} ist unlesbar – Kopie wird gesichert`, err?.message ?? err);
    try {
      fs.copyFileSync(file, `${file}.broken-${Date.now()}`);
    } catch {
      // egal – dann eben ohne Kopie
    }
    return fallback;
  }
}

/** Schreibt erst in eine Hilfsdatei – ein Absturz zerstört so nie die alte Datei. */
function writeJson(file, data) {
  const tmp = file + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
  fs.renameSync(tmp, file);
}

/** Gemerkter Eintrag (Verlauf, "Später ansehen"): War das Video damals live, ist es das heute nicht mehr. */
export const asStored = (entry) => (entry.video?.isLive && !String(entry.video.id).startsWith('twitch:') ? { ...entry, video: { ...entry.video, isLive: false, durationSec: -1 } } : entry);

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.settingsFile = path.join(dir, 'settings.json');
    this.libraryFile = path.join(dir, 'library.json');
    this.settings = { ...DEFAULT_SETTINGS, ...readJson(this.settingsFile, {}) };
    // bis 0.1.21: Chat immer gleich offen (jetzt startet er ausgeblendet)
    delete this.settings.twitchChat;
    const lib = readJson(this.libraryFile, {});
    this.history = Array.isArray(lib.history) ? lib.history : [];
    this.recommendations = Array.isArray(lib.recommendations) ? lib.recommendations : [];
    this.shortRecommendations = Array.isArray(lib.shortRecommendations) ? lib.shortRecommendations : [];
    this.searchHistory = Array.isArray(lib.searchHistory) ? lib.searchHistory : [];
    // Twitch hat einen eigenen Suchverlauf
    this.twitchSearchHistory = Array.isArray(lib.twitchSearchHistory) ? lib.twitchSearchHistory : [];
    // Abos: { id, name, thumbnail, since } – auf diesem PC, mit Google-Konto zusätzlich bei YouTube
    this.subscriptions = Array.isArray(lib.subscriptions) ? lib.subscriptions : [];
    // Twitch-Kanäle, denen man folgt: { login, userId, name, avatar, since }
    this.twitchFollows = Array.isArray(lib.twitchFollows) ? lib.twitchFollows : [];
    // Twitch-Favoriten (Stern) – nur auf diesem PC, unabhängig vom Folgen
    this.twitchFavorites = Array.isArray(lib.twitchFavorites) ? lib.twitchFavorites : [];
    // Gespeicherte YouTube-Playlists: { id, title, thumbnail, channelName, channelId, countText, mix, since }
    this.savedPlaylists = Array.isArray(lib.savedPlaylists) ? lib.savedPlaylists : [];
    // "Später ansehen": { video, at } – neueste zuerst, nur auf diesem PC
    this.watchLater = Array.isArray(lib.watchLater) ? lib.watchLater.filter((w) => w?.video?.id) : [];
    let dirty = false;
    if (!this.settings.deviceId) {
      this.settings.deviceId = randomUUID();
      dirty = true;
    }
    if (!this.settings.deviceName) {
      this.settings.deviceName = defaultDeviceName();
      dirty = true;
    }
    if (dirty) this.saveSettings();
    this.libraryTimer = null;
  }

  saveSettings() {
    try {
      writeJson(this.settingsFile, this.settings);
    } catch (err) {
      // z. B. Datei kurz vom Virenscanner gesperrt – nicht das ganze Programm abstürzen lassen
      console.warn('[speicher] Einstellungen nicht gespeichert', err?.message ?? err);
    }
  }

  updateSettings(patch) {
    const next = { ...this.settings };
    for (const [key, value] of Object.entries(patch ?? {})) {
      if (!(key in DEFAULT_SETTINGS) || key === 'deviceId') continue;
      const def = DEFAULT_SETTINGS[key];
      if (typeof def === 'boolean' && typeof value === 'boolean') next[key] = value;
      else if (typeof def === 'number' && Number.isFinite(value)) next[key] = value;
      else if (typeof def === 'string' && typeof value === 'string') {
        if (CHOICES[key] && !CHOICES[key].includes(value)) continue;
        next[key] = value.trim().slice(0, MAX_TEXT[key] ?? 60);
      }
      else if (Array.isArray(def) && Array.isArray(value)) next[key] = value.filter((v) => typeof v === 'string').slice(0, 20);
    }
    if (!next.deviceName) next.deviceName = defaultDeviceName();
    next.volume = Math.min(100, Math.max(0, Math.round(next.volume)));
    next.speed = Math.min(3, Math.max(0.25, next.speed));
    this.settings = next;
    this.saveSettings();
    return this.settings;
  }

  saveLibrarySoon() {
    clearTimeout(this.libraryTimer);
    this.libraryTimer = setTimeout(() => this.saveLibraryNow(), 500);
  }

  saveLibraryNow() {
    clearTimeout(this.libraryTimer);
    try {
      writeJson(this.libraryFile, { history: this.history, recommendations: this.recommendations, shortRecommendations: this.shortRecommendations, searchHistory: this.searchHistory, twitchSearchHistory: this.twitchSearchHistory, subscriptions: this.subscriptions, twitchFollows: this.twitchFollows, twitchFavorites: this.twitchFavorites, savedPlaylists: this.savedPlaylists, watchLater: this.watchLater });
    } catch (err) {
      // Läuft aus einem Timer: eine Ausnahme hier brächte Electrons Absturz-Dialog. Beim nächsten Mal klappt es
      console.warn('[speicher] Bibliothek nicht gespeichert', err?.message ?? err);
    }
  }

  historyEntry(id) {
    return this.history.find((h) => h.video.id === id) ?? null;
  }

  recordWatch(video, positionMs = 0, durationMs = 0) {
    if (!this.settings.historyEnabled) return;
    const old = this.historyEntry(video.id);
    const entry = {
      video: { ...old?.video, ...video },
      watchedAt: Date.now(),
      positionMs: positionMs || old?.positionMs || 0,
      durationMs: durationMs || old?.durationMs || 0,
    };
    this.history = [entry, ...this.history.filter((h) => h.video.id !== video.id)].slice(0, MAX_HISTORY);
    this.saveLibrarySoon();
  }

  updateProgress(id, positionMs, durationMs) {
    const entry = this.historyEntry(id);
    if (!entry) return;
    entry.positionMs = Math.max(0, Math.round(positionMs));
    if (durationMs > 0) entry.durationMs = Math.round(durationMs);
    this.saveLibrarySoon();
  }

  /** Ab wo weiterschauen (wie in der Android-App). */
  resumePosition(id) {
    const e = this.historyEntry(id);
    if (!e) return 0;
    const pos = e.positionMs;
    return pos > 5000 && (e.durationMs <= 0 || pos < e.durationMs - 15000) ? pos : 0;
  }

  removeHistory(id) {
    this.history = id ? this.history.filter((h) => h.video.id !== id) : [];
    this.saveLibrarySoon();
  }

  /** Empfehlungen ohne das, was seitdem gesehen wurde – und ohne Livestreams, die ältere Versionen noch merkten. */
  unseen(list) {
    const watched = new Set(this.history.map((h) => h.video.id));
    return list.filter((v) => v?.id && !v.isLive && !watched.has(v.id));
  }

  /** Ähnliche Videos merken – Shorts getrennt (für die Shorts-Reihe der Startseite). */
  addRecommendations(list) {
    const watched = new Set(this.history.slice(0, 100).map((h) => h.video.id));
    const merge = (old, add, max) => {
      const ids = new Set(add.map((v) => v.id));
      return [...add, ...old.filter((v) => !ids.has(v.id))].slice(0, max);
    };
    // Livestreams nicht: Die Liste bleibt Wochen, dann sind sie längst vorbei (stünden aber noch mit „LIVE“ da)
    const fresh = (list ?? []).filter((v) => v && !v.isLive && !v.isUpcoming && !watched.has(v.id));
    this.recommendations = merge(this.recommendations, fresh.filter((v) => !v.isShort).slice(0, 12), MAX_RECOMMENDATIONS);
    this.shortRecommendations = merge(this.shortRecommendations, fresh.filter((v) => v.isShort).slice(0, 10), MAX_SHORT_RECOMMENDATIONS);
    this.saveLibrarySoon();
  }

  /** Playlist merken (Seitenleiste "Playlists") oder vergessen. */
  setPlaylistSaved(playlist, on) {
    const id = typeof playlist?.id === 'string' ? playlist.id.slice(0, 64) : '';
    if (!/^[\w-]{10,64}$/.test(id)) return this.savedPlaylists;
    const rest = this.savedPlaylists.filter((p) => p.id !== id);
    const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');
    const entry = {
      id,
      title: str(playlist.title),
      thumbnail: /^https:\/\//.test(playlist.thumbnail ?? '') ? str(playlist.thumbnail, 500) : null,
      channelName: str(playlist.channelName, 100),
      channelId: /^UC[\w-]{22}$/.test(playlist.channelId ?? '') ? playlist.channelId : null,
      countText: str(playlist.countText, 60),
      mix: playlist.mix === true,
      since: Date.now(),
    };
    this.savedPlaylists = on ? [entry, ...rest].slice(0, 200) : rest;
    this.saveLibrarySoon();
    return this.savedPlaylists;
  }

  /** Video für später merken oder wieder entfernen (merken stellt es nach vorn). */
  setWatchLater(video, on) {
    const id = String(video?.id ?? '');
    if (!id) return this.watchLater;
    const rest = this.watchLater.filter((w) => w.video.id !== id);
    this.watchLater = on ? [{ video, at: Date.now() }, ...rest].slice(0, MAX_WATCH_LATER) : rest;
    this.saveLibrarySoon();
    return this.watchLater;
  }

  isSubscribed(id) {
    return this.subscriptions.some((s) => s.id === id);
  }

  /** Kanal abonnieren bzw. das Abo beenden (neueste zuerst). */
  setSubscribed(channel, on) {
    const old = this.subscriptions.find((s) => s.id === channel.id);
    const rest = this.subscriptions.filter((s) => s.id !== channel.id);
    this.subscriptions = on ? [{ ...old, ...channel, name: channel.name || old?.name || '', since: old?.since ?? Date.now() }, ...rest] : rest;
    this.saveLibrarySoon();
    return this.subscriptions;
  }

  /** Abos aus dem YouTube-Konto dazunehmen (vorhandene bleiben, Namen/Bilder werden aufgefrischt). */
  mergeSubscriptions(list) {
    const known = new Map(this.subscriptions.map((s) => [s.id, s]));
    let changed = false;
    for (const c of list ?? []) {
      const old = known.get(c.id);
      if (!old) {
        known.set(c.id, { ...c, since: Date.now() });
        changed = true;
      } else if ((c.name && c.name !== old.name) || (c.thumbnail && c.thumbnail !== old.thumbnail)) {
        known.set(c.id, { ...old, name: c.name || old.name, thumbnail: c.thumbnail || old.thumbnail });
        changed = true;
      }
    }
    if (changed) {
      this.subscriptions = [...known.values()];
      this.saveLibrarySoon();
    }
    return changed;
  }

  isFollowing(login) {
    return this.twitchFollows.some((f) => f.login === login);
  }

  /** Twitch-Kanal folgen bzw. entfolgen (neueste zuerst). */
  setFollowing(channel, on) {
    const old = this.twitchFollows.find((f) => f.login === channel.login);
    const rest = this.twitchFollows.filter((f) => f.login !== channel.login);
    this.twitchFollows = on ? [{ ...old, ...channel, userId: channel.userId || old?.userId || null, avatar: channel.avatar || old?.avatar || null, since: old?.since ?? Date.now() }, ...rest] : rest;
    this.saveLibrarySoon();
    return this.twitchFollows;
  }

  /** Twitch-Kanal als Favorit markieren bzw. den Stern entfernen (neueste zuerst). */
  setFavorite(channel, on) {
    const old = this.twitchFavorites.find((f) => f.login === channel.login);
    const rest = this.twitchFavorites.filter((f) => f.login !== channel.login);
    this.twitchFavorites = on
      ? [{ ...old, ...channel, userId: channel.userId || old?.userId || null, avatar: channel.avatar || old?.avatar || null, since: old?.since ?? Date.now() }, ...rest].slice(0, 500)
      : rest;
    this.saveLibrarySoon();
    return this.twitchFavorites;
  }

  /** Namen und Bilder der Favoriten auffrischen (aus einer Live-Abfrage). */
  refreshFavorites(list) {
    const byLogin = new Map((list ?? []).map((c) => [c.login, c]));
    let changed = false;
    this.twitchFavorites = this.twitchFavorites.map((f) => {
      const c = byLogin.get(f.login);
      if (!c || ((!c.name || c.name === f.name) && (!c.avatar || c.avatar === f.avatar) && (!c.userId || c.userId === f.userId))) return f;
      changed = true;
      return { ...f, name: c.name || f.name, avatar: c.avatar || f.avatar, userId: c.userId || f.userId };
    });
    if (changed) this.saveLibrarySoon();
    return changed;
  }

  /**
   * Gefolgte Kanäle dazunehmen bzw. Namen/Bilder auffrischen. [fromAccount]: die Liste stammt aus dem
   * Twitch-Konto – ihre Kanäle werden als "im Konto" markiert. [complete]: sie enthält alle Gefolgten des
   * Kontos – dann fallen im Konto markierte Kanäle weg, die nicht mehr darin stehen (auf twitch.tv
   * entfolgt). Nur auf diesem PC gefolgte Kanäle bleiben immer.
   */
  mergeFollows(list, { fromAccount = false, complete = false } = {}) {
    const known = new Map(this.twitchFollows.map((f) => [f.login, f]));
    let changed = false;
    for (const c of list ?? []) {
      const old = known.get(c.login);
      if (!old) {
        if (!fromAccount) continue;
        known.set(c.login, { login: c.login, userId: c.userId ?? null, name: c.name || c.login, avatar: c.avatar ?? null, since: c.followedAt ?? Date.now(), account: true });
        changed = true;
      } else if ((c.name && c.name !== old.name) || (c.avatar && c.avatar !== old.avatar) || (c.userId && c.userId !== old.userId) || (fromAccount && !old.account)) {
        known.set(c.login, { ...old, name: c.name || old.name, avatar: c.avatar || old.avatar, userId: c.userId || old.userId, ...(fromAccount ? { account: true } : {}) });
        changed = true;
      }
    }
    if (fromAccount && complete) {
      const inAccount = new Set((list ?? []).map((c) => c.login));
      for (const [login, f] of known) {
        if (f.account && !inAccount.has(login)) {
          known.delete(login);
          changed = true;
        }
      }
    }
    if (changed) {
      this.twitchFollows = [...known.values()];
      this.saveLibrarySoon();
    }
    return changed;
  }

  /** Suche merken – YouTube und Twitch getrennt. */
  addSearch(query, twitch = false) {
    const q = String(query ?? '').trim().slice(0, 200);
    if (!q || !this.settings.historyEnabled) return;
    const key = twitch ? 'twitchSearchHistory' : 'searchHistory';
    this[key] = [q, ...this[key].filter((s) => s.toLowerCase() !== q.toLowerCase())].slice(0, 30);
    this.saveLibrarySoon();
  }
}

export function defaultDeviceName() {
  const host = os.hostname().replace(/\.local$/, '').replace(/[-_]+/g, ' ').trim();
  return host ? host.slice(0, 40) : 'GX Tube PC';
}

/** IPv4-Adressen im lokalen Netz (für "Per Adresse verbinden" in der App). */
export function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      // Virtuelle Adapter (VirtualBox, WSL, Docker, VPN) nach hinten
      const virtual = /vbox|virtual|vmware|docker|wsl|hyper-v|vethernet|tailscale|zerotier|utun|tun|tap/i.test(name);
      out.push({ address: a.address, name, virtual });
    }
  }
  return out.sort((a, b) => Number(a.virtual) - Number(b.virtual)).map((a) => a.address);
}
