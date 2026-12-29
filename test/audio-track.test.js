// Tonspur und Qualität: Wer die Qualität wechselt, behält die Sprache (früher gewann die Synchronfassung mit der
// höchsten Bitrate – aus Englisch wurde mitten im Video Deutsch oder Indonesisch).
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.window ??= { shaka: { util: { Error: { Severity: {}, Code: {} } } }, gx: { failed() {} } };
globalThis.shaka ??= globalThis.window.shaka;
const { Player } = await import('../src/renderer/player.js');
const { originalTrack, sameChoice, variantFor } = await import('../src/renderer/audio-track.js');

const EN = { language: 'en-US', label: 'Englisch (US)', roles: ['main'], bitrate: 131_818 };
const DE = { language: 'de', label: 'Deutsch', roles: ['alternate', 'dub'], bitrate: 131_963 };
const DRC = { language: 'en-US', label: 'Englisch (US) (Stable Volume)', roles: ['main'], bitrate: 140_000 };

/** Shaka wie beim echten Video: jede Bildstufe mit jeder Tonspur. */
function fakeShaka(audios = [DE, EN, DRC]) {
  let id = 0;
  const variants = [1080, 720, 480].flatMap((height) => audios.map((a) => ({
    id: id++, height, active: false, language: a.language, label: a.label, audioRoles: a.roles, bandwidth: height * 3000 + a.bitrate,
  })));
  variants[0].active = true;
  const activate = (v) => variants.forEach((x) => (x.active = x === v));
  return {
    configure() {},
    load: async () => {},
    isLive: () => false,
    getVariantTracks: () => variants,
    selectVariantTrack: (t) => activate(variants.find((v) => v.id === t.id)),
    getAudioTracks: () => audios.map((a) => ({ language: a.language, label: a.label, roles: a.roles, active: variants.some((v) => v.active && v.label === a.label) })),
    // Wie Shaka: nimmt eine Bildstufe nach Leitung, nicht die eingestellte
    selectAudioTrack: (t) => activate(variants.find((v) => v.label === t.label)),
    now: () => variants.find((v) => v.active),
  };
}

async function player(kind = 'dash', audios) {
  const p = new Player({ currentTime: 0, duration: 100, muted: false, volume: 1, buffered: { length: 0 }, play: async () => {} });
  p.shaka = fakeShaka(audios);
  const stream = { kind, id: 'abc', manifest: '<MPD/>', url: 'https://x', audioTracks: kind === 'dash' ? [{ id: 'en-US.4', label: EN.label, lang: 'en-US', original: true }] : undefined };
  await p.load({ token: 't', stream, startMs: 0, maxQuality: 1080 });
  return { p, stream };
}

test('Qualität wählen lässt die Tonspur in Ruhe', async () => {
  const { p } = await player();
  assert.equal(p.shaka.now().label, EN.label, 'startet mit dem Original');
  for (const h of [720, 480, 1080]) {
    p.setQuality(h);
    assert.deepEqual([p.shaka.now().height, p.shaka.now().label], [h, EN.label]);
  }
});

test('Die selbst gewählte Synchronfassung bleibt beim Wechsel der Qualität, die Qualität beim Wechsel der Tonspur', async () => {
  const { p } = await player();
  p.setQuality(480);
  p.selectAudio(p.audioTracks().find((t) => t.language === 'de'));
  assert.deepEqual([p.shaka.now().height, p.shaka.now().label], [480, DE.label]);
  p.setQuality(720);
  assert.deepEqual([p.shaka.now().height, p.shaka.now().label], [720, DE.label]);
  p.selectAudio(p.audioTracks().find((t) => t.label === EN.label));
  assert.deepEqual([p.shaka.now().height, p.shaka.now().label], [720, EN.label], 'zurück zum Original');
});

test('Erneutes Laden behält die gewählte Tonspur, das nächste Video beginnt mit dem Original', async () => {
  const { p, stream } = await player();
  p.selectAudio(p.audioTracks().find((t) => t.language === 'de'));
  p.shaka = fakeShaka();
  await p.load({ token: 't', stream, startMs: 0, maxQuality: 1080 });
  assert.equal(p.shaka.now().label, DE.label);
  p.shaka = fakeShaka();
  await p.load({ token: 't2', stream: { ...stream, id: 'def' }, startMs: 0, maxQuality: 1080 });
  assert.equal(p.shaka.now().label, EN.label);
});

test('HLS (Livestreams): das Original steht nur im Namen der Spur', async () => {
  const { p } = await player('hls', [{ ...DE, label: 'Deutsch - dubbed-auto', roles: [] }, { ...EN, label: 'American English - original', roles: [] }]);
  assert.equal(p.shaka.now().language, 'en-US');
});

test('Auswahl: ohne passende Spur zählt die Höhe, unbekannte Höhe ergibt nichts', () => {
  const list = [{ height: 720, language: 'de', bandwidth: 2 }, { height: 720, language: 'fr', bandwidth: 3 }];
  assert.equal(variantFor(list, 720, { language: 'en' }).language, 'fr');
  assert.equal(variantFor(list, 720, null).language, 'fr');
  assert.equal(variantFor(list, 480, null), null);
  assert.equal(originalTrack([{ label: 'Deutsch' }], null), null);
  assert.equal(sameChoice([{ language: 'de', label: 'German', roles: ['dub'] }], { language: 'de', label: 'Deutsch', roles: ['dub'] }).label, 'German');
});
