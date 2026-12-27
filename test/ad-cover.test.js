import assert from 'node:assert/strict';
import test from 'node:test';
import { AdCover } from '../src/renderer/ad-cover.js';

test('Verdeckt ist, was der Player zeigt – nicht, was in der Playlist steht', () => {
  const c = new AdCover();
  assert.equal(c.at(95_000), null);
  c.mask({ hold: false, from: 100_000, until: 104_000 });
  assert.equal(c.at(95_000), null, 'der Player zeigt noch Live-Bild aus dem Puffer');
  assert.ok(c.pending(95_000));
  assert.deepEqual(c.at(100_000), { hold: false });
  c.mask({ hold: false, from: 100_000, until: 130_000 });
  c.unmask();
  assert.deepEqual(c.at(127_000), { hold: false }, 'Playlist wieder sauber, der Rest der Werbung bleibt verdeckt');
  assert.ok(c.pending(127_000));
  assert.equal(c.at(130_500), null);
  assert.equal(c.pending(130_500), false, 'danach nichts mehr zu tun');
});

test('Mehrere Strecken in einer Pause: dazwischen ist das Bild frei', () => {
  const c = new AdCover();
  c.mask({ hold: true, from: 100_000, until: 103_000 });
  c.unmask();
  c.mask({ hold: false, from: 120_000, until: 124_000 });
  assert.deepEqual(c.at(101_000), { hold: true });
  assert.equal(c.at(110_000), null);
  assert.deepEqual(c.at(121_000), { hold: false });
});

test('Ohne Uhr oder ohne Angabe von wo bis wo zählt die Playlist', () => {
  const c = new AdCover();
  c.mask({ hold: false });
  assert.deepEqual(c.at(null), { hold: false });
  assert.deepEqual(c.at(5_000), { hold: false });
  c.mask({ hold: false, from: 1_000, until: 2_000 });
  assert.deepEqual(c.at(9_000), { hold: false }, 'Werbung hinter allem Bekannten: lieber verdecken');
  c.unmask();
  assert.equal(c.at(null), null);
  c.reset();
  assert.equal(c.pending(1_500), false);
});
