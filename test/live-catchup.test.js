import assert from 'node:assert/strict';
import test from 'node:test';
import { isBlack, liveStep, RATE, TARGET } from '../src/renderer/live-catchup.js';

/** Stücke ab [start]: 'l' live, 'b' schwarz (1 s), 'a' Werbung */
function segs(start, kinds, dur = 2) {
  let at = start;
  return [...kinds].map((k) => {
    const s = { start: at, end: (at += k === 'b' ? 1 : dur), black: k === 'b', covered: k !== 'l' };
    return s;
  });
}

test('Normaler Abstand: nichts tun', () => {
  assert.deepEqual(liveStep({ t: 100.5, segments: segs(100, 'lll'), buffered: 106 }), { rate: 1 });
});

test('Zu weit zurück: etwas schneller, bis der normale Abstand wieder stimmt', () => {
  const at = (t, rate) => liveStep({ t, segments: segs(100, 'llllll'), buffered: 112, rate }).rate;
  assert.equal(at(101, 1), RATE);
  assert.equal(at(103, RATE), RATE, 'läuft weiter');
  assert.equal(at(103, 1), 1, 'beginnt aber nicht schon hier');
  assert.equal(at(112 - TARGET, RATE), 1);
});

test('Nach der Aufzeichnung einmal vorspringen', () => {
  const segments = segs(100, 'llllllllllll');
  assert.deepEqual(liveStep({ t: 101, segments, buffered: 124, afterArchive: true }), { rate: 1, to: 124 - TARGET });
  assert.equal(liveStep({ t: 101, segments, buffered: 124, archive: true }).to, undefined, 'solange sie läuft nicht');
  assert.deepEqual(liveStep({ t: 101, segments, buffered: 124, afterArchive: true, held: true }), { rate: 1 }, 'selbst zurückgespult');
});

test('Schwarz endet, sobald dahinter genug Stream liegt', () => {
  const step = (kinds, buffered, extra) => liveStep({ t: 100.2, segments: segs(100, kinds), buffered, ...extra });
  assert.equal(step('bbb', 103).to, undefined);
  assert.equal(step('bbbll', 107).to, undefined, 'zu wenig Vorrat');
  assert.equal(step('bbblll', 109).to, 103.05);
  assert.equal(step('bbblll', 104).to, undefined, 'noch nicht geladen');
  assert.equal(step('bbblll', 109, { archive: true }).to, undefined, 'Aufzeichnung: mehr Vorrat nötig');
  assert.equal(step('bbbaaa', 109).to, undefined, 'dahinter Werbung');
});

test('Steht noch Werbung bevor, bleibt es beim normalen Tempo', () => {
  assert.deepEqual(liveStep({ t: 100, segments: segs(100, 'llllllaa'), buffered: 116, rate: RATE }), { rate: 1 });
});

test('Schwarzes Ersatzbild an der Adresse erkannt', () => {
  assert.ok(isBlack('https://www.twitch.tv/__adblock_gx_hold.ts?n=3'));
  assert.ok(!isBlack('https://video-edge.hls.ttvnw.net/v1/segment/a.ts'));
});
