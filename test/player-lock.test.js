// Gemeinsame Sperre für YouTube-Abfragen: Ein hängender Server darf nicht alle weiteren Videos blockieren.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withPlayerLock, StreamAborted } from '../src/main/youtube.js';

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

test('Nacheinander: der Zweite beginnt erst, wenn der Erste fertig ist', async () => {
  const log = [];
  const a = withPlayerLock(async () => { log.push('a+'); await pause(30); log.push('a-'); return 'a'; });
  const b = withPlayerLock(async () => { log.push('b+'); return 'b'; });
  assert.deepEqual(await Promise.all([a, b]), ['a', 'b']);
  assert.deepEqual(log, ['a+', 'a-', 'b+']);
});

test('Hängt der Erste, gibt die Sperre nach dem Zeitlimit frei und sein Versuch wird abgebrochen', async () => {
  let innerSignal = null;
  const hung = withPlayerLock((inner) => { innerSignal = inner.signal; return new Promise(() => {}); }, { trail: [] }, 80);
  const t0 = Date.now();
  const next = withPlayerLock(async () => 'weiter');
  await assert.rejects(hung, /Zeitlimit/);
  assert.equal(await next, 'weiter');
  assert.ok(Date.now() - t0 < 1000, 'nicht ewig gewartet');
  assert.equal(innerSignal.aborted, true, 'der hängende Versuch merkt den Abbruch');
});

test('Videowechsel: wer auf die Sperre wartet, hört sofort auf', async () => {
  let done;
  const busy = withPlayerLock(() => new Promise((r) => (done = r)));
  const ac = new AbortController();
  const waiting = withPlayerLock(async () => 'nie', { signal: ac.signal });
  ac.abort();
  await assert.rejects(waiting, StreamAborted);
  // der Abgebrochene darf den Nächsten nicht vor dem Ersten durchlassen
  let thirdRan = false;
  const third = withPlayerLock(async () => { thirdRan = true; });
  await pause(20);
  assert.equal(thirdRan, false, 'der Erste hat die Sperre noch');
  done('ok');
  assert.equal(await busy, 'ok');
  await third;
  assert.equal(thirdRan, true);
});

test('Videowechsel während der Abfrage: StreamAborted statt Zeitlimit', async () => {
  const ac = new AbortController();
  const run = withPlayerLock(() => new Promise(() => {}), { signal: ac.signal }, 5000);
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(run, StreamAborted);
});

test('Das ctx im Versuch teilt alles außer signal mit dem Original', async () => {
  const ctx = { trail: [], signal: null, maxHeight: 720 };
  await withPlayerLock((inner) => { inner.trail.push('x'); assert.equal(inner.maxHeight, 720); assert.ok(inner.signal); }, ctx);
  assert.deepEqual(ctx.trail, ['x']);
});
