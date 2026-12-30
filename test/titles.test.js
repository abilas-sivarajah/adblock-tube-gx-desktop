import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { knownTitle, originalTitles, resetTitles } from '../src/main/titles.js';
import { createBrandingLoader } from '../src/renderer/yt-extras.js';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const idOf = (url) => new URL(new URL(url).searchParams.get('url')).searchParams.get('v');

beforeEach(resetTitles);

test('Originaltitel je Video, höchstens sechs Anfragen gleichzeitig, danach aus dem Speicher', async () => {
  let running = 0;
  let most = 0;
  let asked = 0;
  const fetchImpl = async (url) => {
    asked++;
    most = Math.max(most, ++running);
    await new Promise((r) => setTimeout(r, 2));
    running--;
    return json({ title: `Titel ${idOf(url)}` });
  };
  const ids = Array.from({ length: 20 }, (_, i) => `video${String(i).padStart(6, '0')}`);
  const got = await originalTitles([...ids, ids[0], 'kaputt'], fetchImpl);
  assert.equal(Object.keys(got).length, 20);
  assert.equal(got[ids[3]], `Titel ${ids[3]}`);
  assert.equal(most, 6);
  await originalTitles(ids, fetchImpl);
  assert.equal(asked, 20);
  assert.equal(knownTitle(ids[3]), `Titel ${ids[3]}`);
});

test('Private Videos haben keine Auskunft; bei Fehlern wird später wieder gefragt', async () => {
  const privat = 'privat_____';
  const netz = 'netzweg____';
  let asked = 0;
  const fetchImpl = async (url) => {
    asked++;
    if (idOf(url) === privat) return new Response('Unauthorized', { status: 401 });
    throw new TypeError('fetch failed');
  };
  assert.deepEqual(await originalTitles([privat, netz], fetchImpl), { [privat]: null });
  await originalTitles([privat, netz], fetchImpl);
  assert.equal(asked, 3);
});

test('Zu viele Anfragen (429): eine Pause statt weiterzufragen', async () => {
  let asked = 0;
  const fetchImpl = async () => {
    asked++;
    return new Response('', { status: 429 });
  };
  const ids = Array.from({ length: 30 }, (_, i) => `video${String(i).padStart(6, '0')}`);
  assert.deepEqual(await originalTitles(ids, fetchImpl), {});
  assert.ok(asked <= 6);
  await originalTitles(ids, fetchImpl);
  assert.ok(asked <= 6);
});

test('Sammelabfrage: Was in der Antwort fehlt, gilt nicht als „gibt es nicht“', async () => {
  const calls = [];
  const loader = createBrandingLoader(async (ids) => {
    calls.push(ids);
    return calls.length === 1 ? { a: 'Titel A' } : { b: 'Titel B' };
  }, { delayMs: 1, partial: true });
  const got = [];
  const ask = async (id) => {
    loader.get(id, (t) => got.push(t));
    await new Promise((r) => setTimeout(r, 15));
  };
  loader.get('a', (t) => got.push(t));
  await ask('b');
  await ask('b');
  assert.deepEqual(got, ['Titel A', 'Titel B']);
  assert.deepEqual(calls, [['a', 'b'], ['b']]);
});
