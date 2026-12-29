// Fehler aus der Durchsicht vom Dezember 2026 – damit sie nicht wiederkommen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanTitle } from '../src/main/community.js';
import { MAX_QUEUE } from '../src/main/protocol.js';
import { Session } from '../src/main/session.js';
import { Store } from '../src/main/store.js';
import * as TW from '../src/main/twitch.js';
import * as TwChat from '../src/main/twitch-extras.js';
import { toVideo } from '../src/main/youtube.js';
import { humanDuration, parseDuration } from '../src/renderer/chat-commands.js';
import { replayStep } from '../src/renderer/twitch-chat.js';
import { textParts } from '../src/renderer/yt-extras.js';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const v = (id) => ({ id: id.padEnd(11, '_'), title: id, durationSec: 100 });

test('Warteschlange zu Ende gelaufen: ein neues Video startet gleich, sonst wird es eingereiht', () => {
  const s = new Session();
  const loads = [];
  s.on('load', (l) => loads.push(l.video.title));
  assert.equal(s.add(v('a')), 'started');
  assert.equal(s.add(v('b')), 'queued');
  assert.equal(s.add(v('c'), { idle: true }), 'queued', 'es kommt noch etwas');
  s.next();
  s.next();
  assert.equal(s.add(v('d'), { idle: true }), 'started');
  assert.equal(s.current.title, 'd');
  assert.equal(s.add(v('e'), { idle: true, next: true }), 'started');
  assert.deepEqual(loads, ['a', 'b', 'c', 'd', 'e']);
  while (s.items.length < MAX_QUEUE) s.add(v('x'));
  assert.equal(s.add(v('y')), 'full');
  assert.equal(s.items.length, MAX_QUEUE);
});

test('Einstellungen: Plattform und Twitch-Sprache nur mit bekannten Werten – auch auf der Platte', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-review-'));
  const s = new Store(dir);
  s.updateSettings({ platform: 'twitch', twitchLanguage: '' });
  s.updateSettings({ platform: 'vimeo', twitchLanguage: 'xx' });
  const again = new Store(dir);
  assert.equal(again.settings.platform, 'twitch');
  assert.equal(again.settings.twitchLanguage, '');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Kanalnamen, die nach Aufrufen oder Datum aussehen, bleiben Kanalnamen', () => {
  const lockup = (...parts) => toVideo({
    type: 'LockupView',
    content_type: 'VIDEO',
    content_id: 'dQw4w9WgXcQ',
    metadata: { title: { text: 'T' }, metadata: { metadata_rows: [{ metadata_parts: parts.map((t) => ({ text: { text: t } })) }] } },
  });
  for (const name of ['Santiago', 'Street Views', 'Vor Ort TV', 'Premiere Pro Tipps', 'Zuschauer TV']) {
    const r = lockup(name, '1.234 Aufrufe', 'vor 3 Tagen');
    assert.deepEqual([r.channelName, r.viewsText, r.publishedText], [name, '1.234 Aufrufe', 'vor 3 Tagen']);
  }
  const one = lockup('Kanal', '1 Aufruf', 'vor 1 Minute gestreamt');
  assert.deepEqual([one.viewsText, one.publishedText], ['1 Aufruf', 'vor 1 Minute gestreamt']);
  assert.equal(lockup('Kanal', 'Keine Aufrufe', 'vor 1 Minute').viewsText, 'Keine Aufrufe');
  const en = lockup('Channel', '12K views', 'Streamed 2 days ago');
  assert.deepEqual([en.channelName, en.viewsText, en.publishedText], ['Channel', '12K views', 'Streamed 2 days ago']);
  assert.equal(lockup('Kanal', '532 Zuschauer').viewsText, '532 Zuschauer');
});

test('Links behalten ihre Klammer, Satzzeichen dahinter nicht', () => {
  const link = (t) => textParts(t).find((p) => p.type === 'link').url;
  assert.equal(link('https://de.wikipedia.org/wiki/Foo_(Bar)'), 'https://de.wikipedia.org/wiki/Foo_(Bar)');
  assert.equal(link('(siehe https://de.wikipedia.org/wiki/Foo_(Bar)).'), 'https://de.wikipedia.org/wiki/Foo_(Bar)');
  assert.equal(link('(https://example.com/a), und'), 'https://example.com/a');
});

test('DeArrow: ">" vor einzelnen Wörtern gehört nicht zum Titel', () => {
  assert.equal(cleanTitle('Wie >iPhone und >eBay entstanden'), 'Wie iPhone und eBay entstanden');
  assert.equal(cleanTitle('A > B'), 'A > B');
});

test('Chat-Befehle: /followers ohne Einheit sind Minuten, Einzahl stimmt', async () => {
  assert.equal(parseDuration('10'), 10);
  assert.equal(parseDuration('10', 'm'), 600);
  assert.equal(parseDuration('10s', 'm'), 10);
  assert.deepEqual([1, 60, 120, 3600, 86400].map(humanDuration), ['1 Sekunde', '1 Minute', '2 Minuten', '1 Stunde', '1 Tag']);
  const bodies = [];
  TW.configure({
    fetch: async (_url, init) => {
      bodies.push(init?.body ? JSON.parse(init.body) : null);
      return new Response(null, { status: 204 });
    },
    auth: () => ({ token: 'tok', clientId: TW.TV_CLIENT }),
    unauthorized: () => {},
  });
  const ctx = { me: { userId: '42', mod: true }, roomId: '100', scopes: [] };
  await TwChat.runCommand('followers', '10', ctx);
  assert.deepEqual(bodies.at(-1), { follower_mode: true, follower_mode_duration: 10 });
  await assert.rejects(TwChat.runCommand('color', 'constructor', ctx), /Unbekannte Farbe/);
  TW.configure({ fetch: (...a) => fetch(...a), auth: () => null, unauthorized: () => {} });
});

test('Twitch-Token: nur eine Ablehnung heißt abgelaufen, "zu viele Anfragen" nicht', async () => {
  const tokens = { access_token: 'a', refresh_token: 'r', client_id: 'c' };
  for (const [status, signIn] of [[400, true], [401, true], [403, true], [429, false], [408, false], [503, false]]) {
    TW.configure({ fetch: async () => json({ message: 'x' }, status) });
    await assert.rejects(TW.refreshTokens(tokens), (err) => Boolean(err.signIn) === signIn, `HTTP ${status}`);
  }
  TW.configure({ fetch: (...a) => fetch(...a) });
});

test('Twitch: ein 401 nennt das abgelehnte Token (sonst meldete eine alte Anfrage das neue ab)', async () => {
  const seen = [];
  TW.configure({ fetch: async () => json({ status: 401 }, 401), auth: () => ({ token: 'alt', clientId: 'c' }), unauthorized: (t) => seen.push(t) });
  await assert.rejects(TW.gql('query { x }', {}, { auth: true }));
  await assert.rejects(TwChat.helix('GET', 'users'));
  assert.deepEqual(seen, ['alt', 'alt']);
  TW.configure({ fetch: (...a) => fetch(...a), auth: () => null, unauthorized: () => {} });
});

test('Twitch-Anmeldung per Code übersteht Störungen bei Twitch', async () => {
  const answers = [json({ message: 'authorization_pending' }, 400), json({}, 503), json({ message: 'too many' }, 429), json({ access_token: 'neu', refresh_token: 'r', scope: ['chat:read'] })];
  TW.configure({
    fetch: async (url) => (String(url).endsWith('/device') ? json({ device_code: 'd', user_code: 'ABCD', verification_uri: 'https://www.twitch.tv/activate', expires_in: 600, interval: 1 }) : answers.shift()),
  });
  const flow = await TW.startDeviceLogin({ wait: async () => {} });
  assert.equal((await flow.done).access_token, 'neu');
  TW.configure({ fetch: (...a) => fetch(...a) });
});

test('Chat-Wiedergabe: ohne neue Nachrichten nicht ständig nachfragen, Zurückspulen neu zeigen', () => {
  const now = 1_000_000;
  const buffer = [{ offset: 10 }, { offset: 50 }, { offset: 90 }];
  assert.equal(replayStep({ buffer: [], start: -1, shown: 0, cursor: null }, 0, now), 'load', 'Anfang');
  const empty = { buffer: [], start: 0, shown: 0, cursor: null, loadedAt: now };
  assert.equal(replayStep(empty, 5, now + 700), null, 'stiller Chat: keine Anfrage bei jedem Schritt');
  assert.equal(replayStep(empty, 200, now + 700), null);
  assert.equal(replayStep(empty, 200, now + 61_000), 'load', 'einmal pro Minute nachsehen');
  const r = { buffer, start: 0, shown: 3, cursor: null, loadedAt: now };
  assert.equal(replayStep(r, 95, now), null);
  assert.equal(replayStep(r, 20, now), 'rewind');
  assert.equal(replayStep({ ...r, cursor: 'c' }, 400, now), 'load', 'weit voraus gesprungen');
  assert.equal(replayStep({ ...r, start: 300 }, 20, now), 'load', 'vor das Geladene');
});
