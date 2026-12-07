// Anzeige-Texte im Player (laufen im Fenster, hier ohne DOM geprüft)
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.document ??= { createElement: () => ({}) };
const { variantLabel, qualityLabel } = await import('../src/renderer/format.js');

test('Qualitätsmenü: Bildrate ab 50 und HDR wie bei YouTube', () => {
  assert.equal(variantLabel({ height: 1080, frameRate: 60 }), '1080p60');
  assert.equal(variantLabel({ height: 1080, frameRate: 59.94 }), '1080p60');
  assert.equal(variantLabel({ height: 720, frameRate: 30 }), '720p');
  assert.equal(variantLabel({ height: 2160, frameRate: 24, hdr: true }), '2160p HDR');
  assert.equal(variantLabel({ height: 2160, frameRate: 60, hdr: true }), '2160p60 HDR');
  assert.equal(variantLabel({ height: 0 }), 'Auto');
  assert.equal(qualityLabel(2160), '4K', 'Knopf bleibt kurz');
});
