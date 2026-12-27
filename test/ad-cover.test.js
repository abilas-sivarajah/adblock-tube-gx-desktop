import assert from 'node:assert/strict';
import test from 'node:test';
import { AdCover } from '../src/renderer/ad-cover.js';

test('Verdeckt ist, was der Player zeigt – nicht, was in der Playlist steht', () => {
  const c = new AdCover();
  assert.equal(c.at(['live1'], ['live2']), null);
  assert.equal(c.pending, false);
  c.mask({ hold: false, uris: ['ad1', 'ad2'] });
  assert.equal(c.at(['live1'], ['live2', 'ad1']), null, 'der Player zeigt noch Live-Bild aus dem Puffer');
  assert.ok(c.pending);
  assert.deepEqual(c.at(['ad1'], ['ad2']), { hold: false });
  c.unmask();
  assert.deepEqual(c.at(['ad2'], ['live9']), { hold: false }, 'Playlist wieder sauber, der Rest der Werbung bleibt verdeckt');
  assert.ok(c.pending, 'weiter nachsehen, bis sie vorbei ist');
  assert.equal(c.at(['live9']), null);
  assert.equal(c.pending, false, 'danach nichts mehr zu tun');
});

test('Nach der letzten Meldung hat der Player die Werbung noch vor sich', () => {
  const c = new AdCover();
  c.mask({ hold: true, uris: ['h1', 'h2'] });
  c.unmask();
  assert.equal(c.at(['live1'], ['h1', 'h2', 'live2']), null);
  assert.ok(c.pending);
  assert.deepEqual(c.at(['h2'], ['live2']), { hold: true });
  assert.ok(c.pending);
  c.at(['live2']);
  assert.equal(c.pending, false);
});

test('Am Übergang zwei Stücke: schon verdeckt, Werbung stumm auch neben Schwarz', () => {
  const c = new AdCover();
  c.mask({ hold: true, uris: ['h1'] });
  c.mask({ hold: false, uris: ['ad1'] });
  assert.deepEqual(c.at(['live1', 'h1']), { hold: true });
  assert.deepEqual(c.at(['h1', 'ad1']), { hold: false });
});

test('Meldung ohne Adressen: lieber verdecken als Werbung zeigen', () => {
  const c = new AdCover();
  c.mask({ hold: false });
  assert.deepEqual(c.at(['x1'], ['x2']), { hold: false });
  c.unmask();
  assert.equal(c.at(['x1']), null);
});

test('Stück unbekannt: die Playlist zählt', () => {
  const c = new AdCover();
  c.mask({ hold: false });
  assert.deepEqual(c.at(null), { hold: false });
  c.unmask();
  assert.equal(c.at(null), null);
});

test('Das letzte Werbebild steht noch, obwohl der Player schon weiter ist: verdeckt bis zum ersten neuen Bild', () => {
  const c = new AdCover();
  c.mask({ hold: false, uris: ['ad1'] });
  c.mask({ hold: true, uris: ['h1'] });
  c.unmask();
  assert.equal(c.lingers('ad1', 9_000), false, 'noch gar nicht an der Werbung gewesen');
  c.at(['ad1'], ['live2'], 10_000);
  assert.equal(c.at(['live2'], [], 10_300), null);
  assert.equal(c.lingers('ad1', 10_300), true);
  assert.equal(c.lingers('live2', 10_400), false, 'neues Bild');
  assert.equal(c.lingers(null, 10_400), false, 'Bild unbekannt');
  assert.equal(c.lingers('h1', 10_400), false, 'Schwarz ist keine Werbung');
  assert.equal(c.lingers('ad1', 13_100), false, 'nicht ewig schwarz, wenn keine Bilder mehr kommen');
  c.reset();
  assert.equal(c.lingers('ad1', 10_400), false);
});
