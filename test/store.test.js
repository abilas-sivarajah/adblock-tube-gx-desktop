import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, asStored } from '../src/main/store.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gxtube-store-'));
const video = (id) => ({ id, title: id, channelName: 'K', durationSec: 600 });

test('Einstellungen: Standardwerte, Gerätekennung, nur bekannte Felder', () => {
  const dir = tmp();
  const s = new Store(dir);
  assert.ok(s.settings.deviceId.length > 10);
  assert.ok(s.settings.deviceName);
  s.updateSettings({ maxQuality: 720, autoplay: false, hacker: true, deviceId: 'x', volume: 300, deviceName: '  Wohnzimmer  ' });
  const again = new Store(dir);
  assert.equal(again.settings.maxQuality, 720);
  assert.equal(again.settings.autoplay, false);
  assert.equal(again.settings.hacker, undefined);
  assert.equal(again.settings.deviceId, s.settings.deviceId);
  assert.equal(again.settings.volume, 100);
  assert.equal(again.settings.deviceName, 'Wohnzimmer');
});

test('Twitch: Proxy-Modus nur bekannte Werte, Proxy-Adressen dürfen lang sein, 1440p aus', () => {
  const s = new Store(tmp());
  assert.equal(s.settings.twitchProxyMode, 'fallback', 'Standard: nur als Notlösung');
  assert.equal(s.settings.twitchEnhanced, false);
  s.updateSettings({ twitchProxyMode: 'irgendwas' });
  assert.equal(s.settings.twitchProxyMode, 'fallback');
  s.updateSettings({ twitchProxyMode: 'off' });
  assert.equal(s.settings.twitchProxyMode, 'off');
  const urls = Array.from({ length: 5 }, (_, i) => `https://proxy-${i}.example.org/live/{channel}`).join(' ');
  s.updateSettings({ twitchProxyUrl: urls });
  assert.equal(s.settings.twitchProxyUrl, urls, 'länger als 60 Zeichen');
  s.updateSettings({ twitchProxyUrl: 'x'.repeat(900) });
  assert.equal(s.settings.twitchProxyUrl.length, 500);
});

test('Verlauf und Weiterschauen', () => {
  const dir = tmp();
  const s = new Store(dir);
  s.recordWatch(video('aaaaaaaaaaa'));
  s.updateProgress('aaaaaaaaaaa', 120000, 600000);
  assert.equal(s.resumePosition('aaaaaaaaaaa'), 120000);
  s.updateProgress('aaaaaaaaaaa', 595000, 600000);
  assert.equal(s.resumePosition('aaaaaaaaaaa'), 0, 'fast fertig → von vorn');
  s.recordWatch(video('bbbbbbbbbbb'));
  assert.equal(s.history[0].video.id, 'bbbbbbbbbbb');
  s.saveLibraryNow();
  const again = new Store(dir);
  assert.equal(again.history.length, 2);
  again.removeHistory('aaaaaaaaaaa');
  assert.equal(again.history.length, 1);
});

test('Empfehlungen ohne Gesehenes, Shorts getrennt (für die Shorts-Reihe)', () => {
  const dir = tmp();
  const s = new Store(dir);
  s.recordWatch(video('seen_______'));
  s.addRecommendations([video('seen_______'), { ...video('short______'), isShort: true }, video('new________')]);
  assert.deepEqual(s.recommendations.map((v) => v.id), ['new________']);
  assert.deepEqual(s.shortRecommendations.map((v) => v.id), ['short______']);
  // Neue zuerst, nichts doppelt; bleibt gespeichert
  s.addRecommendations([{ ...video('short2_____'), isShort: true }, { ...video('short______'), isShort: true }]);
  assert.deepEqual(s.shortRecommendations.map((v) => v.id), ['short2_____', 'short______']);
  s.saveLibraryNow();
  assert.deepEqual(new Store(dir).shortRecommendations.map((v) => v.id), ['short2_____', 'short______']);
});

test('Empfehlungen: keine Livestreams, und was seitdem gesehen wurde, fällt weg', () => {
  const s = new Store(tmp());
  s.addRecommendations([{ ...video('live_______'), isLive: true }, { ...video('bald_______'), isUpcoming: true }, video('eins_______'), video('zwei_______')]);
  assert.deepEqual(s.recommendations.map((v) => v.id), ['eins_______', 'zwei_______']);
  s.recordWatch(video('eins_______'));
  assert.deepEqual(s.unseen(s.recommendations).map((v) => v.id), ['zwei_______']);
});

test('Verlauf: Ein vergangener Livestream steht nicht für immer als „LIVE“ da', () => {
  const live = { video: { ...video('live_______'), isLive: true }, watchedAt: 1 };
  assert.equal(asStored(live).video.isLive, false);
  assert.equal(live.video.isLive, true);
  const twitch = { video: { id: 'twitch:gronkh', isLive: true } };
  assert.equal(asStored(twitch), twitch);
});

test('Abos: abonnieren, beenden, aus dem Konto dazunehmen, bleiben gespeichert', () => {
  const dir = tmp();
  const s = new Store(dir);
  const rick = { id: 'UCuAXFkgsw1L7xaCfnd5JJOw', name: 'Rick Astley', thumbnail: null };
  s.setSubscribed(rick, true);
  s.setSubscribed({ id: 'UC0000000000000000000001', name: 'Zwei', thumbnail: null }, true);
  assert.equal(s.subscriptions[0].name, 'Zwei', 'neueste zuerst');
  assert.ok(s.isSubscribed(rick.id));
  s.setSubscribed(rick, false);
  assert.equal(s.isSubscribed(rick.id), false);
  assert.equal(s.mergeSubscriptions([{ id: 'UC0000000000000000000001', name: 'Zwei', thumbnail: null }]), false, 'nichts Neues');
  assert.equal(s.mergeSubscriptions([rick, { id: 'UC0000000000000000000001', name: 'Zwei (neu)', thumbnail: null }]), true);
  s.saveLibraryNow();
  const again = new Store(dir);
  assert.deepEqual(again.subscriptions.map((c) => c.name).sort(), ['Rick Astley', 'Zwei (neu)']);
});

test('Später ansehen: merken, nach vorn holen, entfernen, gespeichert', () => {
  const dir = tmp();
  const s = new Store(dir);
  s.setWatchLater(video('eins_______'), true);
  s.setWatchLater(video('zwei_______'), true);
  s.setWatchLater(video('eins_______'), true);
  assert.deepEqual(s.watchLater.map((w) => w.video.id), ['eins_______', 'zwei_______'], 'nichts doppelt, neueste zuerst');
  s.setWatchLater({ id: 'zwei_______' }, false);
  s.setWatchLater(null, true);
  s.saveLibraryNow();
  assert.deepEqual(new Store(dir).watchLater.map((w) => w.video.id), ['eins_______']);
  // Kaputte Einträge aus der Datei stören nicht
  fs.writeFileSync(path.join(dir, 'library.json'), JSON.stringify({ watchLater: [null, {}, { video: video('drei_______') }] }));
  assert.deepEqual(new Store(dir).watchLater.map((w) => w.video.id), ['drei_______']);
});

test('Twitch-Favoriten: setzen, entfernen, auffrischen, gespeichert', () => {
  const dir = tmp();
  const s = new Store(dir);
  s.setFavorite({ login: 'gronkh', userId: '1', name: 'GRONKH', avatar: null }, true);
  s.setFavorite({ login: 'trymacs', userId: null, name: 'Trymacs', avatar: null }, true);
  assert.deepEqual(s.twitchFavorites.map((f) => f.login), ['trymacs', 'gronkh'], 'neueste zuerst');
  // Nochmal setzen: kein Doppel, Daten bleiben
  s.setFavorite({ login: 'gronkh', userId: null, name: 'GRONKH', avatar: 'https://x/a.png' }, true);
  assert.equal(s.twitchFavorites.length, 2);
  assert.equal(s.twitchFavorites.find((f) => f.login === 'gronkh').userId, '1');
  assert.equal(s.refreshFavorites([{ login: 'trymacs', userId: '2', name: 'Trymacs', avatar: null }]), true);
  assert.equal(s.refreshFavorites([{ login: 'trymacs', userId: '2', name: 'Trymacs', avatar: null }]), false, 'nichts Neues');
  s.setFavorite({ login: 'trymacs' }, false);
  s.saveLibraryNow();
  const again = new Store(dir);
  assert.deepEqual(again.twitchFavorites.map((f) => f.login), ['gronkh']);
  assert.equal(again.twitchFavorites[0].avatar, 'https://x/a.png');
});

test('Twitch-Gefolgte: aus dem Konto übernehmen, auf twitch.tv entfolgte fallen weg, eigene bleiben', () => {
  const dir = tmp();
  const s = new Store(dir);
  // Nur auf diesem PC gefolgt (ohne Konto) und ein Eintrag von früher (ohne Herkunft)
  s.setFollowing({ login: 'lokal', userId: null, name: 'Lokal', avatar: null, account: false }, true);
  s.twitchFollows.push({ login: 'alt', userId: '9', name: 'Alt', avatar: null, since: 1 });
  const fromAccount = (logins, complete) => Object.assign(logins.map((login) => ({ login, userId: login, name: login, avatar: null, followedAt: 5 })), { complete });
  assert.equal(s.mergeFollows(fromAccount(['papaplatte', 'trymacs', 'alt'], true), { fromAccount: true, complete: true }), true);
  assert.deepEqual(s.twitchFollows.map((f) => f.login).sort(), ['alt', 'lokal', 'papaplatte', 'trymacs']);
  assert.equal(s.twitchFollows.find((f) => f.login === 'alt').account, true, 'jetzt als "im Konto" bekannt');
  // Auf twitch.tv entfolgt: fällt weg – aber nur bei vollständiger Liste
  assert.equal(s.mergeFollows(fromAccount(['papaplatte'], false), { fromAccount: true, complete: false }), false);
  assert.equal(s.twitchFollows.length, 4, 'unvollständige Liste entfernt nichts');
  assert.equal(s.mergeFollows(fromAccount(['papaplatte'], true), { fromAccount: true, complete: true }), true);
  assert.deepEqual(s.twitchFollows.map((f) => f.login).sort(), ['lokal', 'papaplatte'], 'nur auf diesem PC gefolgte bleiben');
  // Live-Abfrage frischt nur auf – fügt nichts hinzu und markiert nichts als "im Konto"
  assert.equal(s.mergeFollows([{ login: 'fremd', name: 'Fremd' }, { login: 'lokal', name: 'Lokal Neu' }]), true);
  assert.deepEqual(s.twitchFollows.map((f) => f.login).sort(), ['lokal', 'papaplatte']);
  assert.equal(s.twitchFollows.find((f) => f.login === 'lokal').name, 'Lokal Neu');
  assert.ok(!s.twitchFollows.find((f) => f.login === 'lokal').account);
});

test('Unlesbare Bibliothek wird gesichert statt überschrieben', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'library.json'), '{"subscriptions": [kaputt');
  const s = new Store(dir);
  assert.deepEqual(s.subscriptions, []);
  const backups = fs.readdirSync(dir).filter((f) => f.startsWith('library.json.broken-'));
  assert.equal(backups.length, 1, 'Kopie der kaputten Datei');
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), '{"subscriptions": [kaputt');
  // Speichern geht weiter, die Kopie bleibt
  s.saveLibraryNow();
  assert.ok(fs.existsSync(path.join(dir, backups[0])));
});

test('Suchverlauf: YouTube und Twitch getrennt', () => {
  const dir = tmp();
  const s = new Store(dir);
  s.addSearch('minecraft');
  s.addSearch('papaplatte', true);
  s.addSearch('Minecraft');
  assert.deepEqual(s.searchHistory, ['Minecraft'], 'ohne Doppel, neueste zuerst');
  assert.deepEqual(s.twitchSearchHistory, ['papaplatte']);
  s.saveLibraryNow();
  const again = new Store(dir);
  assert.deepEqual(again.searchHistory, ['Minecraft']);
  assert.deepEqual(again.twitchSearchHistory, ['papaplatte']);
});
