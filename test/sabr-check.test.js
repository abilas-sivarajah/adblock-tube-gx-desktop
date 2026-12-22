import test from 'node:test';
import assert from 'node:assert/strict';

import { isWrongSegment } from '../src/renderer/sabr-check.js';

test('SABR: übersprungene Stücke werden erkannt (Werte aus echten Videos)', () => {
  assert.equal(isWrongSegment({ startMs: 33000, endMs: 39800 }, { startMs: '39800' }), true);
  assert.equal(isWrongSegment({ startMs: 49923, endMs: 59907 }, { startMs: '59907' }), true);
  assert.equal(isWrongSegment({ startMs: 20000, endMs: 25000 }, { startMs: '15000' }), true, 'auch ein früheres Stück');
});

test('SABR: das richtige Stück bleibt, auch mit Rundung und sehr kurz', () => {
  assert.equal(isWrongSegment({ startMs: 9985, endMs: 19969 }, { startMs: '9984' }), false);
  assert.equal(isWrongSegment({ startMs: 0, endMs: 6256 }, { startMs: '0' }), false);
  assert.equal(isWrongSegment({ startMs: 5000, endMs: 5400 }, { startMs: '5001' }), false);
  assert.equal(isWrongSegment({ startMs: 5000, endMs: 5400 }, { startMs: '5400' }), true);
});

test('SABR: ohne Angaben oder beim Anfangsstück wird nichts verworfen', () => {
  assert.equal(isWrongSegment(undefined, { startMs: '5000' }), false);
  assert.equal(isWrongSegment({ startMs: 5000, endMs: 9000 }, undefined), false);
  assert.equal(isWrongSegment({ startMs: 5000, endMs: 9000 }, {}), false);
  assert.equal(isWrongSegment({ startMs: 5000, endMs: 9000 }, { startMs: '0', isInitializationSegment: true }), false);
});
