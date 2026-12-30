import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session } from '../src/main/session.js';

const v = (id, extra = {}) => ({ id: id.padEnd(11, '_'), title: id, durationSec: 100, ...extra });

function record(session) {
  const loads = [];
  session.on('load', (l) => loads.push(l.video.id.replace(/_+$/, '')));
  return loads;
}

test('Abspielen ersetzt die Warteschlange, Playlist wird übernommen', () => {
  const s = new Session();
  const loads = record(s);
  s.play(v('a'));
  assert.equal(s.items.length, 1);
  s.play(v('c'), { queue: [v('b'), v('c'), v('d')] });
  assert.equal(s.index, 1);
  assert.deepEqual(loads, ['a', 'c']);
});

test('Anhängen und als Nächstes', () => {
  const s = new Session();
  const loads = record(s);
  s.add(v('a')); // läuft nichts → startet
  s.add(v('c'));
  s.add(v('b'), { next: true });
  assert.deepEqual(s.items.map((x) => x.title), ['a', 'b', 'c']);
  assert.ok(s.next());
  assert.ok(s.next());
  assert.ok(!s.hasNext);
  assert.deepEqual(loads, ['a', 'b', 'c']);
});

test('Zurück: nach 5 Sekunden an den Anfang, sonst vorheriges Video', () => {
  const s = new Session();
  s.play(v('b'), { queue: [v('a'), v('b')] });
  assert.equal(s.previous(12000), false);
  assert.equal(s.index, 1);
  assert.equal(s.previous(2000), true);
  assert.equal(s.index, 0);
  assert.equal(s.previous(0), false);
});

test('Entfernen verschiebt die Position richtig', () => {
  const s = new Session();
  const loads = record(s);
  s.play(v('c'), { queue: [v('a'), v('b'), v('c'), v('d')] });
  s.remove(0);
  assert.equal(s.current.title, 'c');
  s.remove(1); // das laufende → nächstes startet
  assert.equal(s.current.title, 'd');
  assert.deepEqual(loads, ['c', 'd']);
  let stopped = false;
  s.on('stop', () => (stopped = true));
  s.remove(1);
  s.remove(0);
  assert.ok(stopped);
  assert.equal(s.current, null);
});

test('Autoplay nimmt ein ähnliches, noch nicht gesehenes Video', () => {
  const s = new Session({ recentlyWatched: () => ['seen'.padEnd(11, '_')] });
  s.play(v('a'));
  s.setRelated(s.current.id, [v('seen'), v('live', { isLive: true }), v('short', { isShort: true }), v('fresh')]);
  assert.ok(s.ended());
  assert.equal(s.current.title, 'fresh');
  assert.equal(s.current.autoplay, true);
  s.setAutoplay(false);
  assert.equal(s.ended(), false);
});

test('Ähnliche Videos eines alten Videos zählen nicht', () => {
  const s = new Session();
  s.play(v('a'));
  s.setRelated('anderes_id', [v('x')]);
  assert.equal(s.nextRelated(), null);
});

test('Zurück führt nach einem angeklickten Vorschlag zum Video davor', () => {
  const s = new Session();
  const loads = record(s);
  s.play(v('a'));
  assert.equal(s.hasPrevious, false);
  s.play(v('b')); // Vorschlag unter dem Video: ersetzt die Warteschlange
  s.play(v('c'));
  assert.equal(s.hasPrevious, true);
  // Auch mitten im Video: Es gibt ja ein voriges
  assert.equal(s.previous(60_000), true);
  assert.equal(s.previous(0), true);
  assert.equal(s.hasPrevious, false);
  assert.equal(s.previous(0), false);
  assert.deepEqual(loads, ['a', 'b', 'c', 'b', 'a']);
});

test('Zurück aus einem Vorschlag stellt die Playlist samt Platz wieder her', () => {
  const s = new Session();
  s.play(v('b'), { queue: [v('a'), v('b'), v('c')] });
  s.play(v('x'));
  assert.ok(s.previous(9000));
  assert.equal(s.current.title, 'b');
  assert.equal(s.items.length, 3);
  assert.ok(s.next());
  assert.equal(s.current.title, 'c');
});

test('Zurück nach Autoplay geht sofort, in der Playlist erst an den Anfang', () => {
  const s = new Session();
  s.play(v('a'));
  s.setRelated(v('a').id, [v('b')]);
  assert.ok(s.next());
  assert.equal(s.current.autoplay, true);
  assert.equal(s.previous(60_000), true);
  assert.equal(s.current.title, 'a');
});

test('Ein gescheitertes Video landet nicht im Zurück-Weg, Beenden vergisst ihn', () => {
  let broken = false;
  const s = new Session({ broken: () => broken });
  s.play(v('a'));
  s.play(v('kaputt'));
  broken = true;
  s.play(v('b'));
  broken = false;
  assert.ok(s.previous(0));
  assert.equal(s.current.title, 'a');
  s.play(v('c'));
  s.clear();
  assert.equal(s.hasPrevious, false);
});

test('Autoplay ohne Verlauf pendelt nicht zwischen zwei Videos, geplante Streams lässt es aus', () => {
  const s = new Session();
  s.play(v('a'));
  s.play(v('b'));
  s.setRelated(v('b').id, [v('a'), v('bald', { isUpcoming: true }), v('neu')]);
  assert.equal(s.nextRelated().title, 'neu');
});

test('Lange Playlist: Das gewählte Video hinter dem 500. ist dabei', () => {
  const s = new Session();
  const list = Array.from({ length: 800 }, (_, i) => v(`v${i}`));
  s.play(list[700], { queue: list });
  assert.equal(s.current.title, 'v700');
  assert.equal(s.items.length, 500);
  assert.ok(s.hasPrevious && s.hasNext);
});

test('Restliche Playlist-Seiten kommen dazu – nur, solange die Playlist noch läuft', () => {
  const s = new Session();
  s.play(v('a'), { queue: [v('a'), v('b')] });
  s.add(v('eigenes'));
  assert.equal(s.extend(v('b').id, [v('b'), v('c'), v('d')]), true);
  // Hinter die Playlist, nicht hinter das selbst Angehängte
  assert.deepEqual(s.items.map((x) => x.title), ['a', 'b', 'c', 'd', 'eigenes']);
  s.play(v('x'));
  assert.equal(s.extend(v('d').id, [v('e')]), false);
  assert.equal(s.items.length, 1);
});

test('Gemischt: Nachgereichtes landet nur unter den kommenden Videos', () => {
  const s = new Session();
  s.play(v('b'), { queue: [v('a'), v('b'), v('c')] });
  s.extend(v('c').id, Array.from({ length: 30 }, (_, i) => v(`n${i}`)), true);
  assert.deepEqual(s.items.slice(0, 2).map((x) => x.title), ['a', 'b']);
  assert.equal(new Set(s.items.map((x) => x.id)).size, 33);
});
