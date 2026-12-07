// Stummschaltung bei verdeckter Werbung und SponsorBlock: Wer währenddessen die Lautstärke ändert, darf die
// Werbung nicht hören. Der Wunsch des Nutzers gilt danach.
import { test } from 'node:test';
import assert from 'node:assert/strict';
// player.js holt Shaka beim Laden aus dem Fenster – hier reicht ein leeres
globalThis.window ??= {};
const { Player } = await import('../src/renderer/player.js');

function fakePlayer({ muted = false, volume = 0.5 } = {}) {
  const p = Object.create(Player.prototype);
  p.video = { muted, volume };
  p.forcedMute = new Set();
  p.wantMuted = false;
  return p;
}

test('Lautstärke ändern während der Werbung hebt die Stummschaltung nicht auf', () => {
  const p = fakePlayer();
  p.forceMute('ad', true);
  assert.equal(p.video.muted, true);
  p.setVolume(80);
  assert.equal(p.video.muted, true, 'Werbung bleibt stumm');
  assert.equal(p.video.volume, 0.8, 'die neue Lautstärke ist eingestellt');
  assert.equal(p.userMuted, false, 'der Nutzer will Ton');
  p.forceMute('ad', false);
  assert.equal(p.video.muted, false, 'nach der Werbung wieder mit Ton');
});

test('Stumm geschaltet während der Werbung: bleibt nach der Werbung stumm', () => {
  const p = fakePlayer();
  p.forceMute('ad', true);
  p.setMuted(true);
  p.forceMute('ad', false);
  assert.equal(p.video.muted, true);
});

test('War vorher stumm: nach der Werbung weiter stumm', () => {
  const p = fakePlayer({ muted: true });
  p.forceMute('ad', true);
  p.forceMute('ad', false);
  assert.equal(p.video.muted, true);
});

test('Werbung und SponsorBlock gleichzeitig: Ton erst, wenn beide vorbei sind', () => {
  const p = fakePlayer();
  p.forceMute('ad', true);
  p.forceMute('sponsor', true);
  p.forceMute('ad', false);
  assert.equal(p.video.muted, true, 'SponsorBlock-Abschnitt läuft noch');
  p.forceMute('sponsor', false);
  assert.equal(p.video.muted, false);
});

test('Ohne Werbung wirkt Stummschalten sofort', () => {
  const p = fakePlayer();
  p.setMuted(true);
  assert.equal(p.video.muted, true);
  p.setVolume(30);
  assert.equal(p.video.muted, false);
});
