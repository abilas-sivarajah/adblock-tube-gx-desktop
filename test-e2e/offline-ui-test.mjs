// Oberfläche im echten Programm ohne Internet: Beispiel-Bibliothek, nachgebaute Bilder und ein erzeugtes Video.
// Prüft Seitenleiste, "Später ansehen", Verlaufssuche, Reihen mit Pfeilen, 2× beim Halten, Standbild und Schlaf-Timer.
//
//   npm run test:offline-ui          (Linux ohne Bildschirm: xvfb-run -a npm run test:offline-ui)
//
// Braucht ffmpeg (libx264). Bilder landen in test-e2e/out/offline-*.png.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'test-e2e/out');
fs.mkdirSync(out, { recursive: true });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gxtube-offline-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [];
const check = (ok, what) => {
  console.log(ok ? '  ✔' : '  ✘', what);
  if (!ok) failures.push(what);
};

const media = path.join(dir, 'video.mp4');
execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'gradients=s=1280x720:d=20:c0=0x1b3a5c:c1=0xd98c3f', '-f', 'lavfi', '-i', 'sine=f=300:d=20', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', media]);

const TITLES = ['Wie funktioniert ein Quantencomputer?', 'Die 10 besten Wanderwege in den Alpen', 'Ich habe 100 Tage in einer Höhle überlebt', 'Musik zum Lernen und Entspannen', 'Rezept: Pizza Napoletana', 'Dokumentation in voller Länge', 'Test: Lohnt sich das Upgrade?', 'Physik-Experimente'];
const CHANNELS = ['Wissen kompakt', 'Bergzeit', 'Abenteuer', 'Ruhige Klänge', 'Küchenchef', 'Doku HD', 'Technik-Test', 'Physik Live'];
const videoId = (i) => 'vid' + String(i).padStart(8, '0');
const video = (i) => ({ id: videoId(i), title: TITLES[i % 8], channelName: CHANNELS[i % 8], channelId: 'UC' + 'a'.repeat(21) + (i % 8), thumbnail: `https://i.ytimg.com/vi/${videoId(i)}/hqdefault.jpg`, durationSec: 300 + i * 137, isLive: false, viewsText: `${(i + 2) * 37}.123 Aufrufe`, publishedText: `vor ${i + 2} Tagen` });

const userData = path.join(dir, 'daten');
const pictures = path.join(dir, 'bilder');
fs.mkdirSync(userData);
fs.mkdirSync(pictures);
const now = Date.now();
fs.writeFileSync(path.join(userData, 'library.json'), JSON.stringify({
  history: Array.from({ length: 14 }, (_, i) => ({ video: video(i), watchedAt: now - i * 9e6, positionMs: (i % 5) * 60_000, durationMs: (300 + i * 137) * 1000 })),
  recommendations: Array.from({ length: 12 }, (_, i) => video(i + 20)),
  subscriptions: CHANNELS.map((name, i) => ({ id: 'UC' + 'a'.repeat(21) + i, name, thumbnail: `https://yt3.ggpht.com/a${i}`, since: now })),
  watchLater: [{ video: video(4), at: now }],
}));

const app = await electron.launch({ args: [root, '--no-sandbox', '--mute-audio'], cwd: root, env: { ...process.env, GXTUBE_USER_DATA: userData, GXTUBE_PORT: '18795', GXTUBE_DISCOVERY_PORT: '18796', GXTUBE_NO_UPDATES: '1' } });
try {
  await app.context().route(/i\.ytimg\.com|yt3\.g/, (r) => {
    const h = [...r.request().url()].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7);
    r.fulfill({ contentType: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="hsl(${h},55%,45%)"/><stop offset="1" stop-color="hsl(${(h + 60) % 360},60%,22%)"/></linearGradient></defs><rect width="480" height="270" fill="url(#g)"/></svg>` });
  });
  await app.context().route(/sim\.googlevideo\.com/, (r) => {
    // Mit Range, sonst lässt sich im Video nicht springen
    const data = fs.readFileSync(media);
    const from = Number(/bytes=(\d+)/.exec(r.request().headers().range ?? '')?.[1] ?? 0);
    r.fulfill({ status: 206, contentType: 'video/mp4', headers: { 'accept-ranges': 'bytes', 'content-range': `bytes ${from}-${data.length - 1}/${data.length}` }, body: data.subarray(from) });
  });
  await app.evaluate(({ app: a }, p) => a.setPath('pictures', p), pictures);
  const win = await app.firstWindow();
  const errors = [];
  win.on('pageerror', (e) => errors.push(e.message));
  await win.waitForSelector('#castHero h1', { timeout: 30_000 });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('renderer/index.html')).setContentSize(1440, 860));
  const shot = (name) => win.screenshot({ path: path.join(out, `offline-${name}.png`) });
  const guide = (label) => win.locator('.guide-item', { hasText: label }).first().click();
  const vid = (f) => win.evaluate(f);
  const toast = (text) => win.locator('.toast', { hasText: text }).first().waitFor({ timeout: 5000 }).then(() => true, () => false);

  console.log('• Startseite');
  check((await win.locator('.guide-channel').count()) === 7, 'Seitenleiste zeigt die Abos gleich beim Start');
  check(await win.locator('#shelfSubs').isVisible(), 'Startseite zeigt die Abos gleich beim Start');
  const row = win.locator('#shelfContinue .row-wrap');
  check((await row.locator('.row-arrow.right').isVisible()) && !(await row.locator('.row-arrow.left').isVisible()), 'Reihe „Weiter ansehen“: am Anfang nur der Pfeil nach rechts');
  await row.locator('.row-arrow.right').click();
  await sleep(900);
  check(await row.locator('.row-arrow.left').isVisible(), 'Pfeil blättert weiter');
  const card = win.locator('#recoGrid .card').first();
  await card.hover();
  await sleep(300);
  await shot('start');

  console.log('• Später ansehen');
  await card.locator('.later-btn').click();
  check(await toast('Unter „Später ansehen“ gemerkt'), 'Uhr auf dem Bild merkt das Video');
  await guide('Später ansehen');
  await win.waitForFunction(() => document.querySelectorAll('#laterGrid .card').length === 2, null, { timeout: 5000 }).catch(() => {});
  check((await win.locator('#laterGrid .card').count()) === 2, 'Seite zeigt beide Videos');
  await shot('spaeter');
  await win.locator('#laterGrid .card').first().hover();
  await win.locator('#laterGrid .later-btn').first().click();
  await win.waitForFunction(() => document.querySelectorAll('#laterGrid .card').length === 1, null, { timeout: 5000 }).catch(() => {});
  check((await win.locator('#laterGrid .card').count()) === 1, 'noch ein Klick entfernt es wieder');

  console.log('• Verlauf');
  await guide('Verlauf');
  await win.fill('#historySearch', 'bergzeit');
  await win.waitForFunction(() => document.querySelectorAll('#historyGrid .card').length === 2, null, { timeout: 5000 }).catch(() => {});
  check((await win.locator('#historyGrid .card').count()) === 2, 'Suche findet nach Kanal');
  await shot('verlauf');

  console.log('• Player');
  await app.evaluate(({ BrowserWindow }, v) => {
    const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().includes('renderer/index.html'));
    w.webContents.send('player:loading', { token: 7, video: v });
    w.webContents.send('player:source', { token: 7, video: v, stream: { kind: 'progressive', url: 'https://sim.googlevideo.com/x.mp4', id: v.id, client: 'TV', captions: [], maxHeight: 720 }, startMs: 0, maxQuality: 1080 });
  }, video(0));
  await win.waitForFunction(() => document.getElementById('video').currentTime > 0.5, null, { timeout: 15_000 });
  await shot('player');
  await win.locator('#watch').focus();
  await win.keyboard.press('Space');
  await sleep(200);
  check(await vid(() => document.getElementById('video').paused), 'Leertaste kurz: Pause');
  await win.keyboard.press('Space');
  await sleep(300);
  check(!(await vid(() => document.getElementById('video').paused)), 'noch einmal: weiter');
  await win.keyboard.down('Space');
  await win.keyboard.down('Space'); // Wiederholung wie bei gehaltener Taste
  await sleep(200);
  check((await vid(() => document.getElementById('video').playbackRate)) === 2 && (await win.locator('#boost').isVisible()), 'Leertaste gehalten: 2×');
  await win.keyboard.up('Space');
  await sleep(200);
  check((await vid(() => [document.getElementById('video').playbackRate, document.getElementById('video').paused].join())) === '1,false', 'losgelassen: wieder 1×, läuft weiter');
  const box = await win.locator('#video').boundingBox();
  await win.mouse.move(box.x + 300, box.y + 200);
  await win.mouse.down();
  await sleep(800);
  check((await vid(() => document.getElementById('video').playbackRate)) === 2, 'Maustaste gehalten: 2×');
  await win.mouse.up();
  await sleep(200);
  check((await vid(() => [document.getElementById('video').playbackRate, document.getElementById('video').paused].join())) === '1,false', 'losgelassen: wieder 1×, der Klick hält nicht an');
  await win.keyboard.press('s');
  check(await toast('Standbild gespeichert'), 'Taste S speichert ein Standbild');
  const files = fs.existsSync(path.join(pictures, 'GX Tube')) ? fs.readdirSync(path.join(pictures, 'GX Tube')) : [];
  check(files.length === 1 && files[0].startsWith('Wie funktioniert ein Quantencomputer 20'), `Datei liegt im Bilder-Ordner (${files[0] ?? 'keine'})`);
  await win.click('#btnGear');
  await win.locator('.menu-row', { hasText: 'Schlaf-Timer' }).click();
  await shot('schlaf-timer');
  await win.locator('#menu button', { hasText: 'Am Ende des Videos' }).click();
  await win.click('#btnGear');
  check((await win.locator('.menu-row', { hasText: 'Schlaf-Timer' }).innerText()).includes('Ende des Videos'), 'Menü zeigt den gestellten Schlaf-Timer');
  await win.keyboard.press('Escape');
  await win.evaluate(() => { document.getElementById('video').currentTime = 19; });
  check(await win.locator('.toast', { hasText: 'kein weiteres Video' }).first().waitFor({ timeout: 8000 }).then(() => true, () => false), 'am Ende des Videos ist Schluss');

  console.log('• Twitch live hängt');
  await app.context().route(/ttvnw\.net|gql\.twitch\.tv/, () => {}); // keine Antwort: Der Stream lädt und lädt
  await app.evaluate(({ net, BrowserWindow }) => {
    const sim = (globalThis.sim = { net: true, live: true, asked: 0, sent: [] });
    const stream = { id: '1', title: 'Teststream', viewersCount: 5, createdAt: new Date().toISOString(), game: null };
    net.fetch = async (_url, init) => {
      if (!sim.net) throw new Error('net::ERR_INTERNET_DISCONNECTED');
      const { query } = JSON.parse(init?.body ?? '{}');
      if (query?.includes('PlaybackAccessToken')) return Response.json({ data: { streamPlaybackAccessToken: { value: `t${++sim.asked}`, signature: 's', authorization: { isForbidden: false } } } });
      if (query?.includes('user(login')) return Response.json({ data: { user: { id: '9', login: 'testkanal', displayName: 'Testkanal', followers: { totalCount: 1 }, stream: sim.live ? stream : null } } });
      return Response.json({ data: {} });
    };
    const contents = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('renderer/index.html')).webContents;
    const send = contents.send.bind(contents);
    contents.send = (channel, data) => {
      if (/^player:(source|error|loading)$/.test(channel)) sim.sent.push({ channel, token: data.token, url: data.stream?.url, restart: data.restart, offline: data.offline });
      send(channel, data);
    };
  });
  const sent = () => app.evaluate(() => globalThis.sim.sent);
  const until = async (ok) => {
    for (let i = 0; i < 40 && !ok(await sent()); i++) await sleep(100);
    return sent();
  };
  const stuck = (token) => win.evaluate((t) => window.gx.stuck({ token: t }), token);
  await win.evaluate(() => window.gx.play({ id: 'twitch:testkanal', title: 'Teststream', channelName: 'Testkanal', thumbnail: null, durationSec: -1, isLive: true }));
  const first = (await until((l) => l.some((m) => m.channel === 'player:source'))).at(-1);
  check(first?.url?.includes('t1'), 'Stream geöffnet');
  await stuck(first.token);
  const again = (await until((l) => l.some((m) => m.restart))).at(-1);
  check(again.restart && again.token === first.token && again.url !== first.url, 'steht das Bild: derselbe Stream mit neuer Adresse');
  const before = (await sent()).length;
  await stuck(first.token - 1);
  await app.evaluate(() => { globalThis.sim.net = false; });
  await stuck(first.token);
  await sleep(1000);
  check((await sent()).length === before, 'Netz weg (oder ein altes Video): nichts ändert sich');
  await app.evaluate(() => { globalThis.sim.net = true; globalThis.sim.live = false; });
  await stuck(first.token);
  check((await until((l) => l.some((m) => m.channel === 'player:error'))).at(-1).offline === true, 'Stream zu Ende: das steht da');
  check(await win.getByText('Testkanal ist gerade nicht live').first().waitFor({ timeout: 3000 }).then(() => true, () => false), '… auch im Fenster');
  check(errors.length === 0, `keine Fehler im Fenster${errors.length ? ': ' + errors.join(' | ') : ''}`);
} catch (err) {
  failures.push(String(err?.message ?? err));
  console.error(err);
} finally {
  await app.close().catch(() => {});
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(failures.length ? `\n${failures.length} Fehler:\n- ${failures.join('\n- ')}` : '\nAlles in Ordnung.');
process.exit(failures.length ? 1 : 0);
