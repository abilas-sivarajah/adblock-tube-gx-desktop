// Netz weg: Der Player wartet und lädt danach weiter – er meldet nicht „YouTube hat den Stream abgelehnt“ (dann suchte
// die App vergeblich andere Zugänge und verlor die Stelle im Video).
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

const failed = [];
globalThis.window = { shaka: { util: { Error: { Severity: { RECOVERABLE: 1, CRITICAL: 2 }, Code: {} } } }, gx: { failed: (f) => failed.push(f) } };
globalThis.shaka = globalThis.window.shaka;
const net = { onLine: true };
Object.defineProperty(globalThis, 'navigator', { value: net, configurable: true });
const { Player } = await import('../src/renderer/player.js');

const stream = { kind: 'dash', id: 'abc', manifest: '<MPD/>' };

function player(errors) {
  failed.length = 0;
  const p = new Player({ currentTime: 0, duration: 100, muted: false, volume: 1, buffered: { length: 0 }, play: async () => {} });
  const calls = { load: 0, retry: 0 };
  p.shaka = {
    configure() {},
    load: async () => {
      calls.load++;
      const err = errors.shift();
      if (err) throw err;
    },
    retryStreaming: () => calls.retry++,
    isLive: () => false,
    getVariantTracks: () => [],
    getAudioLanguagesAndRoles: () => [],
  };
  return { p, calls };
}

test('Ohne Netz geöffnet: kein Fehler, nach der Rückkehr lädt es von selbst', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  try {
    net.onLine = false;
    const { p, calls } = player([{ code: 1002, severity: 2, data: [] }, { code: 1002, severity: 2, data: [] }]);
    await p.load({ token: 't', stream, startMs: 5000, maxQuality: 720 });
    assert.equal(failed.length, 0, 'YouTube ist nicht schuld');
    mock.timers.tick(60_000);
    assert.equal(calls.load, 1, 'ohne Netz kein neuer Versuch');
    net.onLine = true;
    p.online();
    mock.timers.tick(1000);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.load, 2, 'gleich nach der Rückkehr – scheitert noch einmal');
    assert.equal(failed.length, 0);
    mock.timers.tick(2500);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.load, 3);
    assert.equal(p.waiting, null);
  } finally {
    mock.timers.reset();
  }
});

test('Inzwischen gestoppt: nach der Rückkehr des Netzes passiert nichts', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  try {
    net.onLine = false;
    const { p, calls } = player([{ code: 1002, severity: 2, data: [] }]);
    p.shaka.unload = async () => {};
    await p.load({ token: 't', stream, startMs: 0, maxQuality: 720 });
    await p.stop();
    net.onLine = true;
    p.online();
    mock.timers.tick(5000);
    assert.equal(calls.load, 1);
    assert.equal(calls.retry, 0);
  } finally {
    mock.timers.reset();
  }
});

test('Mit Netz, oder wenn YouTube wirklich ablehnt: wie bisher melden', async () => {
  net.onLine = true;
  const a = player([{ code: 1002, severity: 2, data: [] }]);
  await a.p.load({ token: 't', stream, startMs: 0, maxQuality: 720 });
  assert.equal(failed.length, 1);
  net.onLine = false;
  const b = player([{ code: 1001, severity: 2, data: ['https://x', 403] }]);
  await b.p.load({ token: 't', stream, startMs: 0, maxQuality: 720 });
  assert.equal(failed.length, 1, 'eine Antwort mit 403 ist eine Absage');
});
