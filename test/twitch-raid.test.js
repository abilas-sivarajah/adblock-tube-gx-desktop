// Raids des laufenden Kanals über Twitch-PubSub (mit nachgebautem WebSocket, ohne Netz).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RaidWatcher, parseRaidMessage } from '../src/main/twitch-raid.js';

const pubsub = (channelId, type, raid) => JSON.stringify({ type: 'MESSAGE', data: { topic: `raid.${channelId}`, message: JSON.stringify({ type, raid }) } });
const RAID = {
  id: 'r1',
  creator_id: '50985620',
  source_id: '50985620',
  target_id: '12345',
  target_login: 'Trymacs',
  target_display_name: 'Trymacs',
  target_profile_image: 'https://static-cdn.jtvnw.net/jtv_user_pictures/x-profile_image-%s.png',
  transition_jitter_seconds: 3,
  force_raid_now_seconds: 90,
  viewer_count: 4321,
};

test('Raid-Nachrichten von PubSub', () => {
  const m = parseRaidMessage(pubsub('50985620', 'raid_update_v2', RAID));
  assert.equal(m.kind, 'update');
  assert.equal(m.channelId, '50985620');
  assert.deepEqual(m.raid, { id: 'r1', login: 'trymacs', name: 'Trymacs', avatar: 'https://static-cdn.jtvnw.net/jtv_user_pictures/x-profile_image-70x70.png', viewers: 4321, seconds: 90 });
  assert.equal(parseRaidMessage(pubsub('50985620', 'raid_go_v2', RAID)).kind, 'go');
  assert.equal(parseRaidMessage(pubsub('50985620', 'raid_cancel_v2', { id: 'r1' })).kind, 'cancel');
  // Unbekanntes, Kaputtes und fremde Themen
  assert.equal(parseRaidMessage(pubsub('50985620', 'raid_update_v2', { ...RAID, target_login: '../x' })), null);
  assert.equal(parseRaidMessage(pubsub('50985620', 'something_else', RAID)), null);
  assert.equal(parseRaidMessage(JSON.stringify({ type: 'MESSAGE', data: { topic: 'video-playback.1', message: '{}' } })), null);
  assert.equal(parseRaidMessage('{"type":"PONG"}'), null);
  assert.equal(parseRaidMessage('kaputt'), null);
  assert.equal(parseRaidMessage(pubsub('1', 'raid_update_v2', { ...RAID, target_profile_image: 'javascript:x' })).raid.avatar, null);
});

/** Nachgebauter WebSocket: merkt sich, was gesendet wurde. */
function fakeSockets() {
  const all = [];
  class FakeWs {
    constructor(url) {
      this.url = url;
      this.sent = [];
      this.readyState = 0;
      this.closed = false;
      all.push(this);
    }
    send(text) {
      this.sent.push(JSON.parse(text));
    }
    close() {
      this.closed = true;
      this.readyState = 3;
      this.onclose?.();
    }
    open() {
      this.readyState = 1;
      this.onopen?.();
    }
    receive(text) {
      this.onmessage?.({ data: text });
    }
  }
  return { all, FakeWs };
}

test('Hört nur auf den laufenden Kanal und wechselt sauber', () => {
  const { all, FakeWs } = fakeSockets();
  const timers = [];
  const got = [];
  const w = new RaidWatcher({ onRaid: (m) => got.push(m), WebSocketImpl: FakeWs, setTimer: (fn, ms) => timers.push({ fn, ms }) && timers.length, clearTimer: () => {} });
  w.watch('50985620');
  assert.equal(all.length, 1);
  assert.equal(all[0].url, 'wss://pubsub-edge.twitch.tv/v1');
  all[0].open();
  assert.deepEqual(all[0].sent.map((m) => [m.type, m.data?.topics]), [['LISTEN', ['raid.50985620']]]);
  all[0].receive(pubsub('50985620', 'raid_update_v2', RAID));
  all[0].receive(pubsub('999', 'raid_update_v2', RAID)); // anderer Kanal
  assert.equal(got.length, 1);
  assert.equal(got[0].raid.login, 'trymacs');
  // Anderer Kanal: altes Thema ab-, neues anmelden – gleiche Verbindung
  w.watch('777');
  assert.equal(all.length, 1);
  assert.deepEqual(all[0].sent.slice(1).map((m) => [m.type, m.data?.topics]), [['UNLISTEN', ['raid.50985620']], ['LISTEN', ['raid.777']]]);
  // Ungültig oder nichts mehr: Verbindung zu, kein Neuverbinden
  w.watch('abc');
  assert.ok(all[0].closed);
  assert.equal(all.length, 1);
});

test('Verbindung weg: verbindet neu und meldet sich wieder an', () => {
  const { all, FakeWs } = fakeSockets();
  const timers = [];
  const w = new RaidWatcher({ WebSocketImpl: FakeWs, setTimer: (fn, ms) => timers.push({ fn, ms }) && timers.length, clearTimer: () => {} });
  w.watch('42');
  all[0].open();
  all[0].receive('{"type":"RECONNECT"}');
  assert.ok(all[0].closed);
  const retry = timers.find((t) => t.ms === 2000);
  assert.ok(retry, 'neuer Versuch nach 2 s');
  retry.fn();
  assert.equal(all.length, 2);
  all[1].open();
  assert.deepEqual(all[1].sent.map((m) => [m.type, m.data?.topics]), [['LISTEN', ['raid.42']]]);
  // PING alle 4 Minuten
  const ping = timers.find((t) => t.ms === 4 * 60_000);
  ping.fn();
  assert.ok(all[1].sent.some((m) => m.type === 'PING'));
});
