import test from 'node:test';
import assert from 'node:assert/strict';
import { SleepTimer } from '../src/renderer/sleep-timer.js';

function setup() {
  const log = [];
  let now = 1_000_000;
  let jobs = [];
  const timer = new SleepTimer({
    onFire: () => log.push('an'),
    onWarn: () => log.push('warnung'),
    now: () => now,
    schedule: (fn, ms) => {
      const job = { fn, at: now + ms };
      jobs.push(job);
      return job;
    },
    cancel: (job) => (jobs = jobs.filter((j) => j !== job)),
  });
  const pass = (ms) => {
    now += ms;
    const due = jobs.filter((j) => j.at <= now).sort((a, b) => a.at - b.at);
    jobs = jobs.filter((j) => j.at > now);
    for (const j of due) j.fn();
  };
  return { timer, log, pass, open: () => jobs.length };
}

test('Schlaf-Timer: warnt eine Minute vorher, hält dann einmal an', () => {
  const { timer, log, pass, open } = setup();
  timer.start(30);
  assert.equal(timer.label(), 'noch 30 Min.');
  pass(28.5 * 60_000);
  assert.deepEqual(log, []);
  assert.equal(timer.label(), 'noch 2 Min.');
  pass(60_000);
  assert.deepEqual(log, ['warnung']);
  assert.equal(timer.label(), 'noch 1 Min.');
  pass(60_000);
  assert.deepEqual(log, ['warnung', 'an']);
  assert.equal(timer.active, false);
  assert.equal(timer.label(), 'Aus');
  assert.equal(open(), 0);
});

test('Schlaf-Timer: neu stellen und ausschalten lassen nichts zurück', () => {
  const { timer, log, pass, open } = setup();
  timer.start(15);
  timer.start(60);
  pass(20 * 60_000);
  assert.deepEqual(log, [], 'die ersten 15 Minuten gelten nicht mehr');
  timer.off();
  assert.equal(open(), 0);
  pass(60 * 60_000);
  assert.deepEqual(log, []);
});

test('Schlaf-Timer: am Ende des Videos gilt genau einmal', () => {
  const { timer, log } = setup();
  assert.equal(timer.takeEnd(), false);
  timer.startAtEnd();
  assert.equal(timer.label(), 'Ende des Videos');
  assert.equal(timer.takeEnd(), true);
  assert.equal(timer.takeEnd(), false);
  assert.deepEqual(log, []);
});
