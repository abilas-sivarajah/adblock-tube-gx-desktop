// Kleine Lücken im Puffer, an denen Shaka am Live-Ende stehen bleibt (src/renderer/gap-jump.js)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_GAP, smallGapTarget } from '../src/renderer/gap-jump.js';

// wie im Praxistest (Mingo, Aufzeichnung): das Bild stand bei 47,95 s, Lücke 48,01–48,08, dahinter 10 s
const RANGES = [{ start: 26.03, end: 48.01 }, { start: 48.08, end: 58.05 }];

test('Abspielpunkt knapp vor einer kleinen Lücke: hinter ihren Anfang springen', () => {
  assert.equal(smallGapTarget(RANGES, 47.95), 48.1);
});

test('schon in der Lücke: ebenso', () => {
  assert.equal(smallGapTarget(RANGES, 48.03), 48.1);
});

test('noch genug Bild vor der Lücke: nichts tun', () => {
  assert.equal(smallGapTarget(RANGES, 40), null);
  assert.equal(smallGapTarget(RANGES, 47.6), null);
});

test('große Lücke: bleibt Shaka überlassen (nichts überspringen, was fehlt)', () => {
  assert.equal(smallGapTarget([{ start: 0, end: 10 }, { start: 10 + MAX_GAP + 0.1, end: 20 }], 9.9), null);
});

test('ohne zweiten Bereich oder hinter allem: nichts', () => {
  assert.equal(smallGapTarget([{ start: 0, end: 10 }], 9.95), null);
  assert.equal(smallGapTarget(RANGES, 58), null);
  assert.equal(smallGapTarget([], 0), null);
});
