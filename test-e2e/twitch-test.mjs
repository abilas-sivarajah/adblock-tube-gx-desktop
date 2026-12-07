// Twitch durchspielen (braucht Internet):
// Umschalter → Twitch-Startseite → Live-Stream mit Werbeblocker und Chat → Qualität → Kategorie
// → Suche → Kanal folgen → VOD abspielen → Anmeldung per Code (ohne echtes Konto)
import { _electron as electron } from 'playwright-core';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-twitch-'));
const shots = process.env.SHOTS_DIR;
const shot = async (win, name) => shots && win.screenshot({ path: path.join(shots, name) });

const app = await electron.launch({
  args: [root, '--no-sandbox'],
  cwd: root,
  env: { ...process.env, GXTUBE_USER_DATA: ud, GXTUBE_PORT: '19885', GXTUBE_DISCOVERY_PORT: '19886', GXTUBE_NO_UPDATES: '1' },
});
const logs = [];
app.process().stderr.on('data', (d) => logs.push(String(d)));
app.process().stdout.on('data', (d) => logs.push(String(d)));
const win = await app.firstWindow();
win.on('console', (m) => {
  if (m.type() === 'error' || m.type() === 'warning') logs.push(`[fenster] ${m.text()}`);
});
await win.waitForSelector('#castHero h1');
try {
  // Werbeblocker ist vor Shaka geladen
  assert.equal(await win.evaluate(() => window.__abTwitchWorker === true), true, 'Werbeblocker nicht geladen');

  // ---- Startseite
  await win.click('#platformSwitch [data-platform="twitch"]');
  await win.waitForSelector('#view-twhome.active #twPopularGrid .tw-card', { timeout: 30_000 });
  await win.waitForSelector('#twGamesGrid .tw-game-card');
  const popular = await win.locator('#twPopularGrid .tw-card').count();
  console.log('[startseite]', popular, 'Streams,', await win.locator('#twGamesGrid .tw-game-card').count(), 'Kategorien');
  assert.ok(popular >= 10);
  await win.waitForFunction(() => [...document.querySelectorAll('#twPopularGrid img')].slice(0, 4).every((i) => i.complete), null, { timeout: 15_000 }).catch(() => {});
  await shot(win, 'twitch-home.png');
  // Merkt sich die Wahl
  assert.equal((await win.evaluate(() => window.gx.settings())).platform, 'twitch');

  // ---- Live-Stream
  const first = win.locator('#twPopularGrid .tw-card').first();
  const login = (await first.getAttribute('data-id')).slice(7);
  await first.locator('.thumb').click();
  await win.waitForFunction(() => document.getElementById('video').currentTime > 3, null, { timeout: 60_000 });
  const v = await win.evaluate(() => ({ h: document.getElementById('video').videoHeight, t: document.getElementById('video').currentTime }));
  console.log('[live]', login, v, '|', await win.locator('#vChannel').textContent());
  assert.ok(v.h >= 360, 'kein Bild');
  // Chat startet ausgeblendet, "c" blendet ihn ein; er liest mit
  await win.waitForTimeout(1500);
  assert.equal(await win.locator('#chatPanel').isHidden(), true, 'Chat sollte ausgeblendet starten');
  await win.keyboard.press('c');
  await win.waitForSelector('#chatPanel:not([hidden])');
  await win.waitForFunction(() => document.querySelectorAll('#chatList .chat-line:not(.system)').length >= 3, null, { timeout: 45_000 }).catch(() => {});
  const lines = await win.locator('#chatList .chat-line:not(.system)').count();
  console.log('[chat]', lines, 'Nachrichten,', await win.locator('#chatList .chat-emote').count(), 'Emotes |', await win.locator('#chatSub').textContent());
  assert.ok(lines >= 1, 'Chat zeigt nichts');
  assert.equal(await win.locator('#chatLogin').isVisible(), true, 'Ohne Konto: Hinweis zum Anmelden');
  await shot(win, 'twitch-live.png');
  // Qualität: Twitch-Stufen, ohne "nur Ton"
  await win.mouse.move(400, 400);
  await win.click('#btnGear');
  await win.click('#menu .menu-row:has-text("Qualität")');
  const quality = await win.locator('#menu button:not(.menu-back)').allTextContents();
  const note = await win.locator('#menu .menu-note').textContent();
  console.log('[qualität]', quality.join(' | '), '|', note.replace(/\n/g, ' / '));
  assert.ok(quality.some((q) => /^.?\d{3,4}p/.test(q)));
  assert.ok(/Werbeblocker aktiv/.test(note));
  await shot(win, 'twitch-quality.png');
  await win.keyboard.press('Escape');
  // Chat ein-/ausblenden
  await win.keyboard.press('c');
  assert.equal(await win.locator('#chatPanel').isHidden(), true);
  await win.keyboard.press('c');
  assert.equal(await win.locator('#chatPanel').isVisible(), true);

  // ---- Kanalname im Player → Kanalseite, folgen
  await win.click('#vChannel');
  await win.waitForSelector('#view-twchannel.active #twChannelHead h1', { timeout: 30_000 });
  await win.waitForSelector('#twChannelBody .tw-live-hero', { timeout: 30_000 });
  console.log('[kanal]', await win.locator('#twChannelHead h1').textContent(), '|', await win.locator('#twChannelHead .channel-meta').textContent(), '|', await win.locator('#twChannelBody .tw-card[data-id^="twitch-vod:"]').count(), 'VODs');
  assert.equal(await win.evaluate(() => document.getElementById('watch').classList.contains('mini')), true, 'Stream läuft im Mini-Player weiter');
  await win.locator('#twChannelHead .tw-follow').click();
  await win.waitForFunction(() => document.querySelector('#twChannelHead .tw-follow')?.textContent === 'Folge ich');
  await shot(win, 'twitch-channel.png');
  // Reiter Clips: beliebteste Clips, Zeitraum "Alle"
  await win.click('#twChannelTabs button:has-text("Clips")');
  await win.click('#twChannelBar .tw-chip:has-text("Alle")');
  await win.waitForFunction(() => !/Lädt/.test(document.getElementById('twChannelStatus').textContent) && document.querySelector('#twChannelBar .tw-chip.active')?.textContent === 'Alle', null, { timeout: 30_000 });
  const clipCount = await win.locator('#twChannelGrid .tw-card[data-id^="twitch-clip:"]').count();
  console.log('[clips]', clipCount, 'Clips |', await win.locator('#twChannelStatus').textContent());
  assert.ok(clipCount > 0 || /Keine Clips/.test(await win.locator('#twChannelStatus').textContent()), 'Reiter Clips zeigt nichts');
  await win.click('#twChannelTabs button:has-text("Startseite")');
  await win.click('#btnHome');
  await win.waitForSelector('#twShelfFollowed:not([hidden]) #twFollowedGrid .tw-card', { timeout: 30_000 });
  console.log('[gefolgt]', await win.locator('#twFollowedHint').textContent());

  // ---- Kategorie
  await win.locator('#twGamesGrid .tw-game-card').first().click();
  await win.waitForSelector('#view-twcategory.active #twCategoryGrid .tw-card', { timeout: 30_000 });
  const inCat = await win.locator('#twCategoryGrid .tw-card').count();
  await win.evaluate(() => {
    const v = document.getElementById('view-twcategory');
    v.scrollTop = v.scrollHeight;
  });
  await win.waitForFunction((n) => document.querySelectorAll('#twCategoryGrid .tw-card').length > n, inCat, { timeout: 20_000 }).catch(() => {});
  console.log('[kategorie]', await win.locator('#twCategoryHead h1').textContent(), inCat, '→', await win.locator('#twCategoryGrid .tw-card').count(), 'Streams');
  await shot(win, 'twitch-category.png');

  // ---- Vorschläge beim Tippen: Kanäle mit Bild, Kategorien mit Cover, Suchbegriffe
  await win.click('#searchInput');
  await win.keyboard.type('montanabl', { delay: 40 });
  await win.waitForSelector('#suggestions:not([hidden]) li .sug-avatar', { timeout: 20_000 });
  const sugg = await win.locator('#suggestions li').allTextContents();
  console.log('[vorschläge]', sugg.join(' | '));
  assert.ok(sugg.some((t) => /MontanaBlack88/i.test(t)), 'Kanal fehlt in den Vorschlägen');
  await shot(win, 'twitch-suggestions.png');
  // Kategorie mit den Pfeiltasten wählen, Enter öffnet sie direkt
  await win.fill('#searchInput', '');
  await win.keyboard.type('just chatt', { delay: 40 });
  await win.waitForSelector('#suggestions:not([hidden]) li .sug-boxart', { state: 'attached', timeout: 20_000 });
  const catIndex = await win.evaluate(() => [...document.querySelectorAll('#suggestions li')].findIndex((li) => li.querySelector('.sug-boxart')));
  for (let i = 0; i <= catIndex; i++) await win.keyboard.press('ArrowDown');
  assert.equal(await win.inputValue('#searchInput'), 'Just Chatting');
  await win.keyboard.press('Enter');
  await win.waitForSelector('#view-twcategory.active #twCategoryGrid .tw-card', { timeout: 30_000 });
  console.log('[vorschlag → kategorie]', await win.locator('#twCategoryHead h1').textContent());

  // ---- Suche: Kanäle, Kategorien, Live-Kanäle mit Tag, vergangene Videos
  await win.fill('#searchInput', 'deutsch');
  await win.press('#searchInput', 'Enter');
  await win.waitForSelector('#view-twsearch.active #twSearchLive .tw-card', { timeout: 30_000 });
  const shownChannels = await win.locator('#twSearchChannels .tw-channel-row').count();
  console.log('[suche deutsch]', await win.locator('#twSearchLiveHead h2').textContent(), '|', await win.locator('#twSearchLive .tw-card').count(), 'live,', await win.locator('#twSearchVideos .tw-card').count(), 'VODs,', shownChannels, 'Kanäle');
  await win.locator('#twSearchChannelsMore button').click();
  await win.waitForFunction((n) => document.querySelectorAll('#twSearchChannels .tw-channel-row').length > n, shownChannels, { timeout: 20_000 });
  await win.locator('#twSearchChannelsMore button').click();
  await win.waitForFunction(() => document.querySelectorAll('#twSearchChannels .tw-channel-row').length > 15, null, { timeout: 20_000 });
  console.log('[suche deutsch] mehr Kanäle:', await win.locator('#twSearchChannels .tw-channel-row').count());
  await shot(win, 'twitch-search-tags.png');

  await win.fill('#searchInput', 'montanablack88');
  await win.press('#searchInput', 'Enter');
  await win.waitForSelector('#view-twsearch.active #twSearchChannels .tw-channel-row', { timeout: 30_000 });
  console.log('[suche]', (await win.locator('#twSearchChannels .card-title').allTextContents()).slice(0, 4).join(', '));
  await shot(win, 'twitch-search.png');

  // ---- VOD: Kanal mit Videos öffnen und eins abspielen
  await win.locator('#twSearchChannels .tw-channel-row', { hasText: 'MontanaBlack88' }).first().click();
  // Startseite des Kanals: "Neueste Videos" als eigener Abschnitt
  await win.waitForSelector('#view-twchannel.active #twChannelBody .tw-card[data-id^="twitch-vod:"]', { timeout: 30_000 });
  const vodCard = win.locator('#twChannelBody .tw-card[data-id^="twitch-vod:"]').first();
  const vodTitle = await vodCard.locator('.card-title').textContent();
  await vodCard.locator('.thumb').click();
  // Erst wenn das VOD wirklich läuft (vorher spielt noch der Live-Stream im Mini-Player)
  await win.waitForFunction(
    (t) => {
      const v = document.getElementById('video');
      return document.getElementById('vTitle').textContent === t && v.currentTime > 2 && Number.isFinite(v.duration) && v.duration < 1e6 && !v.paused;
    },
    vodTitle,
    { timeout: 60_000 },
  );
  const before = await win.evaluate(() => document.getElementById('video').currentTime);
  // Spulen geht
  await win.keyboard.press('l');
  await win.waitForTimeout(1500);
  const vod = await win.evaluate(() => ({ t: Math.round(document.getElementById('video').currentTime), d: Math.round(document.getElementById('video').duration), h: document.getElementById('video').videoHeight }));
  console.log('[vod]', vod, '| Chat:', await win.locator('#chatPanel').isVisible() ? 'an' : 'aus');
  assert.ok(vod.d > 60 && vod.t >= before + 8 && vod.t < 120, 'VOD läuft nicht von vorne oder spult nicht');
  assert.equal(await win.locator('#seek').isVisible(), true, 'Spulleiste fehlt');
  await shot(win, 'twitch-vod.png');
  await win.evaluate(() => window.gx.stop());

  // ---- Vom Handy streamen (GX-Protokoll): Twitch-Stream an den PC schicken
  const phone = new WebSocket('ws://127.0.0.1:19885/gxtube');
  const states = [];
  await new Promise((resolve, reject) => {
    phone.once('open', resolve);
    phone.once('error', reject);
  });
  const notices = [];
  phone.on('message', (d) => {
    const m = JSON.parse(String(d));
    if (m.type === 'state') states.push(m);
    if (m.type === 'notice' || m.type === 'power') notices.push(m);
  });
  const waitState = async (check, what) => {
    for (let i = 0; i < 40; i++) {
      if (check(states.at(-1) ?? {})) return;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.fail(`Handy bekommt nicht: ${what}`);
  };
  phone.send(JSON.stringify({ type: 'hello', name: 'Test-Handy', deviceId: 'twitch-test', app: 'test', protocol: 1 }));
  phone.send(JSON.stringify({ type: 'play', video: { id: `twitch:${login}`, title: '', channelName: '' } }));
  await win.waitForFunction(() => document.getElementById('video').currentTime > 2 && document.getElementById('watch').classList.contains('full'), null, { timeout: 60_000 });
  for (let i = 0; i < 20 && !states.some((m) => m.status === 'playing' && m.video?.platform === 'twitch'); i++) await new Promise((r) => setTimeout(r, 500));
  const st = states.findLast((m) => m.video?.platform === 'twitch');
  console.log('[handy]', st?.status, st?.video?.id, st?.video?.title?.slice(0, 40), '| live:', st?.isLive);
  assert.equal(st?.isLive, true);
  assert.ok(st.video.title, 'Titel fürs Handy nachgetragen');
  // Chat am PC vom Handy aus (die letzte Wahl gilt weiter: an)
  await waitState((m) => m.twitchChat === true, 'Chat an');
  phone.send(JSON.stringify({ type: 'twitchChat', on: false }));
  await waitState((m) => m.twitchChat === false, 'Chat aus');
  assert.equal(await win.locator('#chatPanel').isHidden(), true);
  phone.send(JSON.stringify({ type: 'twitchChat' }));
  await waitState((m) => m.twitchChat === true, 'Chat umgeschaltet');
  assert.equal(await win.locator('#chatPanel').isVisible(), true);
  // PC ausschalten: hier abgeschaltet → nur ein Hinweis (sonst führe der Test-PC herunter)
  assert.equal(states.at(-1).power, true, 'Ausschalten ist erlaubt (Standard)');
  await win.evaluate(() => window.gx.setSettings({ remotePower: false }));
  await waitState((m) => m.power === false, 'Ausschalten abgeschaltet');
  phone.send(JSON.stringify({ type: 'power', action: 'shutdown' }));
  for (let i = 0; i < 20 && !notices.length; i++) await new Promise((r) => setTimeout(r, 250));
  console.log('[ausschalten]', notices.map((n) => n.type + ': ' + (n.message ?? n.action)).join(' | '));
  assert.equal(notices[0]?.type, 'notice');
  phone.send(JSON.stringify({ type: 'stop' }));
  await waitState((m) => m.twitchChat === null, 'kein Twitch-Chat ohne Stream');
  phone.close();

  // ---- Anmeldung per Code
  await win.click('#btnSettings');
  await win.waitForSelector('#twitchAccountRow');
  const row = win.locator('#twitchAccountRow');
  assert.match(await row.textContent(), /Nicht angemeldet/);
  await row.locator('button', { hasText: 'Mit dem Handy anmelden' }).click();
  await win.waitForSelector('#twitchDialog:not([hidden]) .device-code', { timeout: 30_000 });
  const code = (await win.locator('#twitchDialog .device-code').textContent()).trim();
  console.log('[code]', code.replace(/[A-Z0-9]/g, 'X'), '|', await win.locator('#twitchBody ol').first().textContent());
  assert.match(code, /^[A-Z0-9]{6,10}$/);
  await shot(win, 'twitch-code.png');
  // Lieber im Fenster: twitch.tv/activate mit vorausgefülltem Code
  await win.locator('#twitchBody button', { hasText: 'Lieber hier am PC anmelden' }).click();
  let page = null;
  for (let i = 0; i < 100 && !page; i++) {
    page = app.windows().find((p) => /twitch\.tv\/activate/.test(p.url())) ?? null;
    if (!page) await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(page, 'Anmeldefenster nicht gefunden');
  console.log('[fenster]', page.url().replace(code, 'CODE'));
  assert.ok(page.url().includes(`device-code=${code}`));
  await page.waitForTimeout(4000);
  if (shots) await page.screenshot({ path: path.join(shots, 'twitch-activate.png') }).catch(() => {});
  await win.locator('#twitchBody button', { hasText: 'Abbrechen' }).click();
  await win.waitForSelector('#twitchDialog', { state: 'hidden' });
  await win.waitForFunction(() => true);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(app.windows().some((p) => /twitch\.tv/.test(p.url())), false, 'Anmeldefenster bleibt offen');

  // Zurück zu YouTube
  await win.click('#platformSwitch [data-platform="youtube"]');
  await win.waitForSelector('#view-home.active');
  console.log('Twitch-Test bestanden');
} catch (err) {
  console.log(logs.join('').split('\n').filter((l) => /twitch|Twitch|fenster|Fehler|error/i.test(l)).slice(-40).join('\n'));
  await shot(win, 'twitch-failure.png').catch(() => {});
  throw err;
} finally {
  await app.close();
}
