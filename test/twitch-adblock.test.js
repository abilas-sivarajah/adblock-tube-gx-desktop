// Werbepause gegen ein nachgebautes Twitch (ohne Netz): Der Player soll statt Werbung oder schwarzem
// Bild gleich eine werbefreie Sitzung bekommen. Gleiche Fälle wie TwitchAdSkipTest in der Android-App.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { TWITCH_INIT } from '../scripts/twitch-init.mjs';

const SRC = fs.readFileSync(new URL('../third_party/adblock-gx/twitch_worker.js', import.meta.url), 'utf8');
const HOLD = fs.readFileSync(new URL('../third_party/adblock-gx/twitch_hold.ts', import.meta.url)).toString('base64');
const T0 = 1_792_872_000_000;
const ALL_HQ = ['popout', 'frontpage', 'mobile_web', 'site'];
const TV_CLIENT = 'ue6666qo983tsx6so1t0vnawi233wa';
// die laufende Aufzeichnung auf dem VOD-CDN, wie Twitch sie ablegt: <sha1(Name), 20 Zeichen>_<Name>, Name = Login_Sendung_Startsekunde
const CDN_HOST = 'dvod0test.cloudfront.net';
const cdnDir = (offset = 0) => {
  const name = `streamer_1_${T0 / 1000 + offset}`;
  return `${createHash('sha1').update(name).digest('hex').slice(0, 20)}_${name}`;
};

/** Nachgebautes Twitch: jede Sitzung (playerType) hat ihre eigene Playlist, mit oder ohne Werbung. */
function fakeTwitch({ clearOnSpoof = false, tailLiveOnSpoof = false, failSpoof = false, slowSpoofMs = 0, clearAfterSpoofMs = 0, timing = undefined, fmp4 = false, adFmp4 = false,
  prod = false, init = {}, proxies = {}, rejectTemplate = false, archive = null } = {}) {
  // prod: die Einstellungen der App (scripts/twitch-init.mjs) · init: weitere Einstellungen
  // proxies: Adresse -> 'ok' | 'ok:<Sitzung>' | 'ads' | 'fail' | 'evil' (Playlist mit fremden Adressen) · rejectTemplate: Twitch nimmt nur die gespeicherte Abfrage
  // slow: Sitzungen (playerType), deren Token-Anfrage hängt · tagsOnly: nur noch die Werbe-Markierung im Fenster
  // fmp4: Kanal in fMP4 (alle Stücke) · adFmp4: nur die Werbestücke in fMP4 (wie bei Twitch in MPEG-TS-Kanälen)
  // archive: laufende Aufzeichnung (10-s-Stücke) { lag: ms hinter dem Live-Ende, fmp4, pdt (Zeitstempel, Standard: nur
  //   MPEG-TS wie bei Twitch), none: Kanal zeichnet nicht auf, ended: Aufzeichnung beendet, hidden: Twitch verlinkt sie nicht
  //   (kein archiveVideo), sie liegt nur auf dem CDN – cdnOffset: s Versatz ihres Startzeitpunkts, cdnMissing: Qualitäten, die ihr fehlen } – ohne: Kanal zeichnet nicht auf
  const tw = { head: 50, ads: new Set(), tailLive: new Set(), tagsOnly: new Set(), slow: new Map(), adDuration: 30, adStart: T0, lag: {}, adFromOf: {}, tokens: [], tokenCalls: [], spoofCalls: [], proxyCalls: [], proxyCallTimes: [], usherCalls: 0, events: [], proxies,
    failing: new Set(), archive, archiveCalls: 0, vodTokenCalls: [], vodUsherCalls: 0, archiveFetches: 0, cdnFetches: [], channels: [] };
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const offsetOf = (s) => [...s].reduce((a, c) => a + c.charCodeAt(0), 0) * 10; // jede Sitzung nummeriert anders
  tw.playlist = (session) => {
    const end = tw.head - (tw.lag[session] ?? 0);
    const ad = tw.ads.has(session);
    // [adFrom]: Werbung erst ab diesem Stück (davor stehen noch Live-Stücke im Fenster, wie bei Twitch)
    const adFrom = tw.adFromOf[session] ?? tw.adFrom ?? -Infinity;
    const tailLive = tw.tailLive.has(session);
    // wie bei Twitch: ELAPSED-SECS ist die Stelle des ersten Stücks in der Sendung (Sekunde 0 = T0)
    let b = `#EXTM3U\n#EXT-X-VERSION:${fmp4 ? 6 : 3}\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:${end - 5 + offsetOf(session)}\n#EXT-X-TWITCH-ELAPSED-SECS:${((end - 5) * 2).toFixed(3)}\n`;
    if (ad || tailLive || tw.tagsOnly.has(session)) {
      b += `#EXT-X-DATERANGE:ID="stitched-ad-${tw.head}",CLASS="twitch-stitched-ad",START-DATE="${new Date(tw.adStart).toISOString()}",DURATION=${tw.adDuration.toFixed(1)},X-TV-TWITCH-AD-RADS-TOKEN="rads-tok-${tw.head}",X-TV-TWITCH-AD-ROLL-TYPE="MIDROLL",X-TV-TWITCH-AD-POD-POSITION="0",X-TV-TWITCH-AD-POD-LENGTH="1"\n`;
    }
    if (fmp4) b += `#EXT-X-MAP:URI="https://video-edge.example/${session}/init.mp4"\n`;
    let prevAd = null;
    for (let n = end - 5; n < end; n++) {
      const segAd = (ad && n >= adFrom) || (tailLive && n < end - 2);
      const adMp4 = adFmp4 && segAd;
      if (!fmp4 && adFmp4 && prevAd !== null && prevAd !== segAd) b += '#EXT-X-DISCONTINUITY\n';
      if (adMp4 && prevAd !== true) b += `#EXT-X-MAP:URI="https://video-edge.example/ad/init.mp4"\n`;
      prevAd = segAd;
      const ext = fmp4 || adMp4 ? 'mp4' : 'ts';
      b += `#EXT-X-PROGRAM-DATE-TIME:${new Date(T0 + n * 2000).toISOString()}\n${segAd ? '#EXTINF:2.000,Amazon|1' : '#EXTINF:2.000,live'}\nhttps://video-edge.example/${session}/${n}.${ext}\n`;
    }
    return b;
  };
  // Die Aufzeichnung: 10-s-Stücke ab Sekunde 0 der Sendung (T0), so weit, wie sie [lag] ms hinter dem Live-Ende ist
  const ARCHIVE_BASE = 'https://d1.cloudfront.example/abc_streamer_1/';
  tw.archivePlaylist = (variant) => {
    const a = tw.archive;
    const mp4 = a.fmp4 ?? fmp4;
    const count = Math.max(0, Math.floor((tw.head * 2000 - (a.lag ?? 3000)) / 10000));
    let b = `#EXTM3U\n#EXT-X-VERSION:${mp4 ? 6 : 3}\n#EXT-X-TARGETDURATION:10\n#ID3-EQUIV-TDTG:${new Date(T0 + count * 10000).toISOString().slice(0, 19)}\n` +
      `#EXT-X-PLAYLIST-TYPE:EVENT\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-TWITCH-ELAPSED-SECS:0.000\n#EXT-X-TWITCH-TOTAL-SECS:${(count * 10).toFixed(3)}\n`;
    if (mp4) b += '#EXT-X-MAP:URI="init-0.mp4"\n';
    for (let k = 0; k < count; k++) {
      if (a.pdt ?? !mp4) b += `#EXT-X-PROGRAM-DATE-TIME:${new Date(T0 + k * 10000).toISOString()}\n`;
      b += `#EXTINF:10.000,\n${k}.${mp4 ? 'mp4' : 'ts'}\n`;
    }
    if (a.ended) b += '#EXT-X-ENDLIST\n';
    return b;
  };
  const archiveMaster = () => '#EXTM3U\n' +
    `#EXT-X-STREAM-INF:BANDWIDTH=3100000,CODECS="avc1.4D4020,mp4a.40.2",RESOLUTION=1280x720,VIDEO="720p60",FRAME-RATE=60.000\n${ARCHIVE_BASE}720p60/index-dvr.m3u8\n` +
    `#EXT-X-STREAM-INF:BANDWIDTH=1200000,CODECS="avc1.4D401F,mp4a.40.2",RESOLUTION=852x480,VIDEO="480p30",FRAME-RATE=30.000\n${ARCHIVE_BASE}480p30/index-dvr.m3u8\n`;
  const master = (session) => '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3422999,RESOLUTION=1280x720,CODECS="avc1.4D401F,mp4a.40.2",VIDEO="720p60",FRAME-RATE=60.000\n' +
    `https://video-weaver.example.hls.ttvnw.net/v1/playlist/${session}-720.m3u8\n` +
    '#EXT-X-STREAM-INF:BANDWIDTH=1427999,RESOLUTION=852x480,CODECS="avc1.4D401F,mp4a.40.2",VIDEO="480p30",FRAME-RATE=30.000\n' +
    `https://video-weaver.example.hls.ttvnw.net/v1/playlist/${session}-480.m3u8\n`;
  const fakeFetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    let body;
    const proxy = Object.keys(tw.proxies).find((base) => url.startsWith(base));
    if (proxy) {
      tw.proxyCalls.push({ proxy, url, init });
      tw.proxyCallTimes.push(Date.now());
      const how = tw.proxies[proxy];
      if (how === 'fail') return new Response('nope', { status: 502 });
      if (how === 'evil') return new Response(master('proxy').replace(/https:\/\/video-weaver\.example\.hls\.ttvnw\.net/g, 'https://evil.example'), { status: 200 });
      if (how.startsWith('ok:')) return new Response(master(how.slice(3)), { status: 200 }); // eigene Sitzung je Proxy
      return new Response(master(how === 'ads' ? 'proxyads' : 'proxy'), { status: 200 });
    }
    if (url.startsWith('https://gql.twitch.tv/')) {
      const parsed = JSON.parse(init.body);
      if (Array.isArray(parsed) && parsed[0]?.operationName === 'ClientSideAdEventHandling_RecordAdEvent') {
        tw.spoofCalls.push({ headers: init.headers, batch: parsed });
        if (slowSpoofMs) await pause(slowSpoofMs);
        if (failSpoof) return new Response(JSON.stringify(parsed.map(() => ({ errors: [{ message: 'service error' }] }))), { status: 200 });
        if (clearOnSpoof) tw.ads.delete('native');
        if (clearAfterSpoofMs) setTimeout(() => tw.ads.delete('native'), clearAfterSpoofMs);
        if (tailLiveOnSpoof) {
          tw.ads.delete('native');
          tw.tailLive.add('native');
        }
        body = JSON.stringify(parsed.map(() => ({ data: { recordAdEvent: { __typename: 'RecordAdEventPayload' } } })));
      } else if (parsed.query?.includes('archiveVideo')) {
        tw.archiveCalls++;
        tw.archiveHeaders = init.headers;
        const has = tw.archive && !tw.archive.none && !tw.archive.hidden;
        // die letzte Aufzeichnung des Kanals verrät den CDN-Host
        const videos = { edges: tw.archive?.hidden ? [{ node: { seekPreviewsURL: `https://${CDN_HOST}/0123456789abcdef0123_streamer_0_1792000000/storyboards/5-info.json` } }] : [] };
        body = JSON.stringify({ data: { user: { stream: { id: '1', createdAt: new Date(T0).toISOString(), archiveVideo: has ? { id: '777' } : null }, videos } } });
      } else if (parsed.variables?.isVod) {
        tw.vodTokenCalls.push({ vod: parsed.variables.vodID, headers: init.headers });
        body = JSON.stringify({ data: { videoPlaybackAccessToken: { value: 'vod', signature: 'sig' } } });
      } else {
        const v = parsed.variables;
        const type = init.headers['Client-ID'] === TV_CLIENT ? 'tv' : v.playerType;
        tw.tokenCalls.push({ type, op: parsed.operationName, headers: init.headers });
        if (rejectTemplate && parsed.query) return new Response(JSON.stringify({ errors: [{ message: 'PersistedQueryNotFound' }] }), { status: 200 });
        tw.tokens.push(`${type}/${v.platform}`);
        if (tw.slow.has(type)) await pause(tw.slow.get(type));
        body = JSON.stringify({ data: { streamPlaybackAccessToken: { value: type, signature: 'sig', authorization: { isForbidden: false } } } });
      }
    } else if (url.startsWith('https://usher.ttvnw.net/vod/777.m3u8')) {
      tw.vodUsherCalls++;
      body = archiveMaster();
    } else if (url.includes('usher.ttvnw.net/')) {
      tw.usherCalls++;
      body = master(new URL(url).searchParams.get('token'));
    } else if (url.startsWith(ARCHIVE_BASE)) {
      tw.archiveFetches++;
      body = tw.archivePlaylist(url.slice(ARCHIVE_BASE.length).split('/')[0]);
    } else if (/^https:\/\/[a-z0-9-]+\.cloudfront\.net\//.test(url)) {
      // der VOD-CDN: nur unter dem richtigen Pfad, sonst 403 wie bei Twitch
      tw.cdnFetches.push(url);
      const m = url.match(/^https:\/\/([^/]+)\/([^/]+)\/([^/]+)\/index-dvr\.m3u8$/);
      const a = tw.archive;
      if (!a?.hidden || !m || m[1] !== CDN_HOST || m[2] !== cdnDir(a.cdnOffset ?? 0) || (a.cdnMissing ?? []).includes(m[3])) {
        return new Response('<Error>AccessDenied</Error>', { status: 403 });
      }
      tw.archiveFetches++;
      body = tw.archivePlaylist(m[3]);
    }
    else if (url.includes('/v1/playlist/')) {
      const session = url.split('/').pop().replace(/-(720|480)\.m3u8$/, '');
      if (session === 'proxyads') tw.ads.add(session);
      if (tw.failing.has(session)) return new Response('', { status: 503 });
      if (tw.slowPlaylist?.has(session)) await pause(tw.slowPlaylist.get(session));
      body = tw.playlist(session);
    }
    else throw new Error('unerwartet: ' + url);
    return new Response(body, { status: 200 });
  };
  let proxyFetchHandler = null;
  class Channel {
    constructor() {
      this._listeners = [];
      tw.channels.push(this);
    }
    postMessage(m) {
      tw.events.push(m);
      if (m && m.event === 'proxy-fetch' && proxyFetchHandler) {
        Promise.resolve(proxyFetchHandler(m.req)).then((res) => {
          const reply = { data: { event: 'proxy-fetch-response', id: m.id, ...res } };
          for (const fn of this._listeners) fn(reply);
        });
      }
    }
    addEventListener(ev, fn) { if (ev === 'message') this._listeners.push(fn); }
  }
  const self = { fetch: fakeFetch };
  const ctx = vm.createContext({ self, Response, URL, URLSearchParams, setTimeout, clearTimeout, console, atob, btoa, TextEncoder, TextDecoder, BroadcastChannel: Channel, crypto });
  const base = prod ? { ...TWITCH_INIT, channel: 'test', timing: { ...TWITCH_INIT.timing, ...timing } } : { clientId: 'x', channel: 'test', relay: false, adSpoofing: true, timing };
  vm.runInContext(SRC.replace('__AB_WORKER_INIT__', () => JSON.stringify({ ...base, ...init }))
    .replace('__AB_HOLD_SEGMENT__', () => JSON.stringify(HOLD)), ctx);
  const usher = 'https://usher.ttvnw.net/api/channel/hls/streamer.m3u8?token=native&sig=x&supported_codecs=avc1';
  const media = 'https://video-weaver.example.hls.ttvnw.net/v1/playlist/native-720.m3u8';
  tw.start = () => self.fetch(usher);
  tw.refresh = async (quality = 720) => {
    const url = media.replace('-720.', `-${quality}.`);
    return self.__abTwitchTest.parseMedia(await (await self.fetch(url)).text(), url);
  };
  tw.refreshUrl = async (url) => self.__abTwitchTest.parseMedia(await (await self.fetch(url)).text(), url);
  tw.testApi = self.__abTwitchTest;
  tw.setProxyFetch = (fn) => { proxyFetchHandler = fn; };
  // eine Meldung der App an den Werbeblocker (BroadcastChannel)
  tw.send = (data) => { for (const c of tw.channels) for (const fn of c._listeners) fn({ data }); };
  return tw;
}

const holds = (p) => p.segs.filter((s) => s.uri.startsWith('https://www.twitch.tv/__adblock_gx_hold.ts')).length;
const last = (p) => p.segs[p.segs.length - 1];

test('Zweite 360p-Brücke, wenn die erste auch Werbung hat', async () => {
  const tw = fakeTwitch();
  await tw.start();
  await tw.refresh();
  for (const s of ['native', ...ALL_HQ, 'autoplay']) tw.ads.add(s);
  tw.head++;
  const p = await tw.refresh();
  assert.equal(holds(p), 0, 'kein schwarzes Bild');
  assert.match(last(p).uri, /\/picture-by-picture\//);
  assert.ok(!p.segs.some((s) => s.ad));
  assert.ok(tw.tokens.includes('picture-by-picture/ios') && tw.tokens.includes('autoplay/android'), tw.tokens.join());
  assert.ok(tw.events.some((e) => e.event === 'bridge' && e.on));
});

test('Brücke, die ein paar Sekunden zurückliegt: kurz warten, dann sie statt schwarz', async () => {
  const tw = fakeTwitch({ timing: { lagWait: 40 } });
  await tw.start();
  const before = await tw.refresh();
  for (const s of ['native', ...ALL_HQ, 'picture-by-picture']) tw.ads.add(s);
  tw.lag.autoplay = 3; // 6 s hinter dem, was der Player schon hat
  tw.head++;
  const w = await tw.refresh();
  assert.deepEqual(w.segs.map((s) => s.uri), before.segs.map((s) => s.uri), 'erst einmal nichts Neues (der Player hat noch Vorlauf)');
  assert.ok(tw.events.some((e) => e.event === 'lag-wait'));
  await new Promise((r) => setTimeout(r, 50));
  const p = await tw.refresh();
  assert.equal(holds(p), 0, 'kein schwarzes Bild');
  assert.match(last(p).uri, /\/autoplay\//);
  let seq = last(p).seq;
  for (let i = 0; i < 5; i++) {
    tw.head++;
    const q = await tw.refresh();
    assert.equal(holds(q), 0);
    assert.ok(last(q).seq > seq, 'Nummern steigen nur');
    seq = last(q).seq;
  }
  tw.ads.clear();
  for (let i = 0; i < 4; i++) {
    tw.head++;
    await tw.refresh();
  }
  assert.match(last(await tw.refresh()).uri, /\/native\//, 'nach der Werbung zurück zur eigenen Sitzung');
});

test('Alles mit Werbung: schwarzes Ersatzbild, nie die Werbung', async () => {
  const tw = fakeTwitch();
  await tw.start();
  await tw.refresh();
  for (const s of ['native', ...ALL_HQ, 'autoplay', 'picture-by-picture']) tw.ads.add(s);
  tw.head++;
  const p = await tw.refresh();
  assert.ok(holds(p) > 0);
  assert.ok(p.segs.every((s) => !s.ad || s.uri.startsWith('https://www.twitch.tv/__adblock_gx_hold.ts')));
  assert.equal(tw.spoofCalls.length, 1, 'Ad-Spoofing wurde zuerst versucht');
});

test('Primär Ad-Spoofing: beendet Werbung sofort auf eigener Sitzung ohne Wechsel', async () => {
  const tw = fakeTwitch({ clearOnSpoof: true });
  await tw.start();
  await tw.refresh();
  tw.ads.add('native');
  tw.head++;
  const p = await tw.refresh();
  assert.equal(tw.spoofCalls.length, 1, 'RecordAdEvent gesendet');
  const call = tw.spoofCalls[0];
  assert.match(call.headers['X-Device-Id'], /^[0-9a-f]{32}$/i, 'echte 32-stellige Device-ID statt oauth');
  assert.equal(call.batch.length, 6, 'Impression + 4 Quartile + Pod-Complete');
  assert.equal(tw.tokens.length, 0, 'keine Ersatz-Sitzung nötig, wenn Spoofing greift');
  assert.match(last(p).uri, /\/native\//, 'bleibt auf der eigenen Sitzung');
  assert.ok(!p.segs.some((s) => s.ad));
});

test('Ad-Spoofing: schneidet Rest-Werbung im oberen HLS-Fenster lückenlos heraus, sobald am Ende wieder Live-Stücke liegen', async () => {
  const tw = fakeTwitch({ tailLiveOnSpoof: true });
  await tw.start();
  const first = await tw.refresh();
  const prevLastSeq = last(first).seq;
  tw.ads.add('native');
  tw.head += 2;
  const p = await tw.refresh();
  assert.equal(tw.spoofCalls.length, 1, 'RecordAdEvent gesendet');
  assert.equal(tw.tokens.length, 0, 'kein Wechsel auf 360p-Brücke nötig');
  assert.match(last(p).uri, /\/native\//, 'bleibt auf eigener Sitzung');
  assert.ok(!p.segs.some((s) => s.ad), 'alte Werbestücke wurden herausgeschnitten');
  assert.ok(last(p).seq > prevLastSeq, 'Segmentnummern steigen lückenlos weiter');
  for (let i = 1; i < p.segs.length; i++) {
    assert.equal(p.segs[i].seq, p.segs[i - 1].seq + 1, 'keine Lücke in der Nummerierung');
  }
});

test('Prefetch-Werbung am Playlist-Ende wird herausgefiltert, Live-Prefetch bleibt', () => {
  const tw = fakeTwitch();
  const raw =
    '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:10\n' +
    '#EXTINF:2.000,live\nhttps://video-edge.example/native/10.ts\n' +
    '#EXT-X-TWITCH-PREFETCH:https://video-edge.example/stitched-ad/ad1.ts\n' +
    '#EXT-X-TWITCH-PREFETCH:https://video-edge.example/native/11.ts\n';
  const parsed = tw.testApi.parseMedia(raw, 'https://video-weaver.example/native.m3u8');
  assert.deepEqual([...parsed.tail], ['#EXT-X-TWITCH-PREFETCH:https://video-edge.example/native/11.ts']);
});

test('Ad-Spoofing fehlgeschlagen: kein neuer Versuch bei jeder Aktualisierung, Ersatz-Sitzung übernimmt', async () => {
  const tw = fakeTwitch({ failSpoof: true });
  await tw.start();
  await tw.refresh();
  tw.ads.add('native');
  tw.head++;
  const p = await tw.refresh();
  assert.equal(tw.spoofCalls.length, 1, 'einmal versucht');
  assert.ok(!p.segs.some((s) => s.ad), 'Werbung trotzdem weg (Ersatz-Sitzung)');
  await tw.refresh();
  await tw.refresh();
  assert.equal(tw.spoofCalls.length, 1, 'gleiche Werbung nicht sofort wieder gemeldet');
});

test('Ad-Spoofing abgeschaltet: nichts wird gemeldet', async () => {
  const tw = fakeTwitch({ clearOnSpoof: true });
  tw.testApi.setAdSpoofing(false);
  await tw.start();
  await tw.refresh();
  tw.ads.add('native');
  tw.head++;
  const p = await tw.refresh();
  assert.equal(tw.spoofCalls.length, 0);
  assert.ok(!p.segs.some((s) => s.ad));
});

// ---- Nach der Werbung: Twitch lässt die Werbestücke noch im Fenster stehen (nach Start-Werbung minutenlang)

/** Werbepause in der eigenen Sitzung und allen in voller Qualität: der Player landet auf einer 360p-Brücke. */
async function onBridge(options) {
  const tw = fakeTwitch(options);
  await tw.start();
  await tw.refresh();
  for (const s of ['native', ...ALL_HQ]) tw.ads.add(s);
  tw.head++;
  const p = await tw.refresh();
  assert.match(last(p).uri, /\/(autoplay|picture-by-picture)\//, 'während der Werbung trägt die Brücke');
  return { tw, seq: last(p).seq };
}

test('Werbung vorbei, Werbestücke noch im Fenster: gleich zurück zur eigenen Sitzung', async () => {
  const { tw, seq } = await onBridge();
  tw.ads.delete('native');
  tw.tailLive.add('native'); // am Ende wieder Live-Stücke, davor noch die Werbung
  tw.head++;
  const p = await tw.refresh();
  assert.match(last(p).uri, /\/native\//, 'eigene Sitzung statt weiter 360p');
  assert.ok(!p.segs.some((s) => s.ad), 'ohne die Werbestücke');
  assert.doesNotMatch(p.text, /stitched-ad/, 'und ohne die Werbe-Markierung');
  assert.equal(holds(p), 0);
  assert.ok(last(p).seq > seq, 'Nummern steigen weiter');
  assert.ok(tw.events.some((e) => e.event === 'native-back' && e.early), 'als früher Rückweg gemeldet');
  assert.ok(tw.events.some((e) => e.event === 'ad-end'));
  assert.ok(tw.events.some((e) => e.event === 'bridge' && e.on === false), 'Brücken-Hinweis verschwindet');
  // danach läuft es auf der eigenen Sitzung weiter
  tw.tailLive.clear();
  tw.ads.clear();
  let before = last(p).seq;
  for (let i = 0; i < 3; i++) {
    tw.head++;
    const q = await tw.refresh();
    assert.match(last(q).uri, /\/native\//);
    assert.ok(last(q).seq > before, 'Nummern steigen nur');
    before = last(q).seq;
  }
});

test('Erst wenn genug Live-Stücke hinter der Werbung liegen, geht es von der Ersatz-Sitzung zurück', async () => {
  const { tw } = await onBridge({ timing: { nativeTail: 3 } });
  tw.ads.delete('native');
  tw.tailLive.add('native'); // nur zwei Live-Stücke am Ende
  tw.head++;
  const p = await tw.refresh();
  assert.match(last(p).uri, /\/(autoplay|picture-by-picture)\//, 'bleibt vorerst auf der Brücke');
  assert.ok(!p.segs.some((s) => s.ad));
});

test('Nur noch die Werbe-Markierung im Fenster, Werbezeit vorbei: eigene Sitzung läuft weiter', async () => {
  const tw = fakeTwitch();
  await tw.start();
  await tw.refresh();
  tw.tagsOnly.add('native');
  tw.head++;
  const p = await tw.refresh();
  assert.match(last(p).uri, /\/native\//);
  assert.doesNotMatch(p.text, /stitched-ad/, 'Markierung herausgefiltert');
  assert.equal(tw.tokens.length, 0, 'keine Ersatz-Sitzung nötig');
  assert.equal(tw.spoofCalls.length, 0, 'alte Werbung wird nicht noch einmal gemeldet');
});

test('Werbe-Markierung, deren Zeit noch läuft: vorsichtshalber Ersatz-Sitzung', async () => {
  const tw = fakeTwitch();
  tw.adDuration = 100_000; // Werbung läuft laut Markierung noch – auch wenn kein Stück markiert ist
  await tw.start();
  await tw.refresh();
  tw.tagsOnly.add('native');
  tw.head++;
  const p = await tw.refresh();
  assert.doesNotMatch(last(p).uri, /\/native\//, 'nicht die eigene Sitzung');
  assert.ok(tw.tokens.length > 0);
});

test('Alte Werbung weiter oben im Fenster wird nicht (noch einmal) als gesehen gemeldet', async () => {
  const tw = fakeTwitch();
  await tw.start();
  await tw.refresh();
  tw.tailLive.add('native');
  tw.head++;
  const p = await tw.refresh();
  assert.equal(tw.spoofCalls.length, 0);
  assert.match(last(p).uri, /\/native\//);
  assert.ok(!p.segs.some((s) => s.ad));
  // Das Format (hier MPEG-TS) steht fest, auch solange noch Werbung im Fenster steht – wichtig fürs Ersatzbild
  assert.equal(tw.testApi.contexts.get('live:streamer').fmp4, false);
});

// ---- Der Player darf nicht auf langsame Anfragen warten (sonst läuft sein Puffer leer und das Bild steht)

test('Eine hängende 360p-Brücke hält den Player nicht auf: die andere übernimmt sofort', async () => {
  const tw = fakeTwitch();
  await tw.start();
  await tw.refresh();
  for (const s of ['native', ...ALL_HQ]) tw.ads.add(s);
  tw.slow.set('autoplay', 2000);
  tw.head++;
  const t0 = Date.now();
  const p = await tw.refresh();
  assert.ok(Date.now() - t0 < 1000, `Antwort nach ${Date.now() - t0} ms`);
  assert.match(last(p).uri, /\/picture-by-picture\//);
  assert.equal(holds(p), 0, 'kein schwarzes Bild');
  assert.ok(!p.segs.some((s) => s.ad));
});

test('Hängt das Melden der Werbung, wartet der Player nicht darauf', async () => {
  const tw = fakeTwitch({ slowSpoofMs: 2000, timing: { spoofWait: 150 } });
  await tw.start();
  await tw.refresh();
  for (const s of ['native', ...ALL_HQ]) tw.ads.add(s);
  tw.head++;
  const t0 = Date.now();
  const p = await tw.refresh();
  assert.ok(Date.now() - t0 < 1200, `Antwort nach ${Date.now() - t0} ms`);
  assert.equal(tw.spoofCalls.length, 1, 'gemeldet wird trotzdem (im Hintergrund)');
  assert.ok(!p.segs.some((s) => s.ad), 'Werbung weg (Brücke)');
  assert.equal(holds(p), 0);
});

// ---- Zeitstempel: Shaka legt die Stücke nach EXT-X-PROGRAM-DATE-TIME auf seine Zeitachse und rechnet
// einen Sprung für jede Qualitätsstufe getrennt heraus. Sprang der Zeitstempel beim Wechsel der Quelle,
// passte nach einem Qualitätswechsel die Zeitachse nicht mehr: Shaka spielte Sekunden immer wieder doppelt.

/**
 * Jedes Stück hat einen Zeitstempel, der genau ans vorige Stück anschließt (auch über Playlisten hinweg),
 * und ein Stück behält seinen Zeitstempel. [seen]: Nummer → { pdt, dur } aus früheren Playlisten.
 */
function assertSmoothTime(p, seen, what) {
  for (const s of p.segs) {
    assert.ok(s.tags.some((l) => l.startsWith('#EXT-X-PROGRAM-DATE-TIME:')), `${what}: Stück ${s.seq} ohne Zeitstempel`);
    const before = seen.get(s.seq - 1);
    if (before) {
      const jump = s.pdt - (before.pdt + before.dur * 1000);
      assert.ok(Math.abs(jump) <= 2, `${what}: Zeitsprung von ${jump} ms vor Stück ${s.seq}`);
    }
    const known = seen.get(s.seq);
    if (known) assert.equal(s.pdt, known.pdt, `${what}: Stück ${s.seq} hat jetzt einen anderen Zeitstempel`);
    seen.set(s.seq, { pdt: s.pdt, dur: s.dur });
  }
}

test('Brücke liegt ein paar Sekunden zurück: die Zeitstempel laufen trotzdem ohne Sprung weiter', async () => {
  const tw = fakeTwitch({ timing: { lagWait: 0 } });
  await tw.start();
  const seen = new Map();
  assertSmoothTime(await tw.refresh(), seen, 'vorher');
  for (const s of ['native', ...ALL_HQ, 'picture-by-picture']) tw.ads.add(s);
  tw.lag.autoplay = 3; // 6 s hinter dem, was der Player schon hat: diese Sekunden kommen doppelt
  tw.head++;
  const p = await tw.refresh();
  assert.match(last(p).uri, /\/autoplay\//);
  assertSmoothTime(p, seen, 'Wechsel auf die Brücke');
  for (let i = 0; i < 3; i++) {
    tw.head++;
    assertSmoothTime(await tw.refresh(), seen, 'auf der Brücke');
  }
  tw.ads.clear();
  for (let i = 0; i < 5; i++) {
    tw.head++;
    assertSmoothTime(await tw.refresh(), seen, 'zurück zur eigenen Sitzung');
  }
  assert.match(last(await tw.refresh()).uri, /\/native\//, 'wieder auf der eigenen Sitzung');
});

test('Die werbefreie Quelle antwortet kurz nicht: der Player spielt seinen Puffer statt schwarz', async () => {
  const tw = fakeTwitch({ timing: { failKeep: 60 } });
  await tw.start();
  await tw.refresh();
  for (const s of ['native', ...ALL_HQ, 'picture-by-picture']) tw.ads.add(s);
  tw.head++;
  const bridge = await tw.refresh();
  assert.match(last(bridge).uri, /\/autoplay\//);
  tw.failing.add('autoplay');
  tw.head++;
  const kept = await tw.refresh();
  assert.equal(holds(kept), 0, 'kein schwarzes Bild');
  assert.equal(last(kept).uri, last(bridge).uri, 'die Playlist bleibt, wie sie war');
  assert.ok(tw.events.some((e) => e.event === 'fail-wait' && e.type === 'autoplay'));
  tw.failing.clear();
  tw.head++;
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(holds(await tw.refresh()), 0, 'antwortet wieder: ohne Schwarz weiter');
  // bleibt sie weg, kommt doch das Ersatzbild (nie die Werbung)
  tw.failing.add('autoplay');
  tw.head++;
  await tw.refresh();
  await new Promise((r) => setTimeout(r, 80));
  tw.head++;
  const p = await tw.refresh();
  assert.ok(holds(p) > 0);
  assert.ok(!p.segs.some((s) => s.ad && !s.uri.startsWith(HOLD_URI)));
});

test('„Verdecken“ nennt die Stücke, die der Player nicht zeigen darf – nicht die Live-Stücke davor', async () => {
  for (const fmp4 of [false, true]) {
    const tw = fakeTwitch({ fmp4 });
    await tw.start();
    await tw.refresh();
    for (const s of EVERYONE) tw.ads.add(s);
    if (fmp4) tw.adFrom = tw.head; // davor stehen noch Live-Stücke im Fenster
    for (let i = 0; i < 3; i++) {
      tw.head++;
      await tw.refresh();
    }
    const masked = tw.events.filter((e) => e.event === 'masked');
    assert.equal(masked.length, 3);
    assert.ok(masked.every((e) => e.hold === !fmp4 && e.uris.length > 0));
    const uris = [...new Set(masked.flatMap((e) => [...e.uris]))];
    if (fmp4) assert.deepEqual(uris, [50, 51, 52].map((n) => `https://video-edge.example/native/${n}.mp4`), 'nur die Werbestücke');
    else assert.ok(uris.length >= 4 && uris.every((u) => u.startsWith(HOLD_URI)));
  }
});

test('Ein Kanalname mit „stitched“ im Pfad der Aufzeichnung ist keine Werbung', () => {
  const tw = fakeTwitch();
  const parse = (uri) => tw.testApi.parseMedia(`#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:10.000,\n${uri}\n`,
    `https://${CDN_HOST}/0123456789abcdef0123_stitched_girl_123456_1792000000/chunked/index-dvr.m3u8`).segs[0].ad;
  assert.equal(parse('5.ts'), false);
  assert.equal(parse('https://video-edge.example/stitched-ad/5.ts'), true);
});

test('Schwarzes Ersatzbild: die Zeitstempel laufen durch, danach geht es live ohne Sprung weiter', async () => {
  const tw = fakeTwitch();
  await tw.start();
  const seen = new Map();
  assertSmoothTime(await tw.refresh(), seen, 'vorher');
  for (const s of ['native', ...ALL_HQ, 'autoplay', 'picture-by-picture']) tw.ads.add(s);
  for (let i = 0; i < 4; i++) {
    tw.head++;
    const p = await tw.refresh();
    assert.ok(holds(p) > 0, 'schwarzes Ersatzbild');
    assertSmoothTime(p, seen, 'Ersatzbild');
  }
  tw.ads.clear();
  for (let i = 0; i < 4; i++) {
    tw.head++;
    const p = await tw.refresh();
    assertSmoothTime(p, seen, 'nach der Werbung');
  }
  assert.match(last(await tw.refresh()).uri, /\/native\//, 'live auf der eigenen Sitzung');
});

test('Brücke nur ein Stück zurück: einmal warten, dann weiter ohne Wiederholung', async () => {
  const tw = fakeTwitch();
  await tw.start();
  const seen = new Map();
  assertSmoothTime(await tw.refresh(), seen, 'vorher');
  for (const s of ['native', ...ALL_HQ, 'picture-by-picture']) tw.ads.add(s);
  tw.lag.autoplay = 1;
  tw.head++;
  const w = await tw.refresh();
  assert.match(last(w).uri, /\/native\/49\.ts$/, 'der Player behält, was er hat');
  assert.equal(holds(w), 0);
  tw.head++;
  const p = await tw.refresh();
  assert.match(last(p).uri, /\/autoplay\/50\.ts$/, 'die Brücke hat aufgeholt');
  assertSmoothTime(p, seen, 'Wechsel');
  const content = Array.from(p.segs, (s) => Number(/\/(\d+)\.ts$/.exec(s.uri)[1]));
  assert.deepEqual(content, [...content].sort((a, b) => a - b), 'kein Stück doppelt');
  assert.equal(new Set(content).size, content.length, 'kein Stück doppelt');
});

test('Qualitätswechsel gleich nach dem Wechsel der Quelle: die neue Qualität hat auch die Sekunden davor', async () => {
  const tw = fakeTwitch();
  await tw.start();
  const seen = new Map();
  assertSmoothTime(await tw.refresh(), seen, 'vorher');
  for (const s of ['native', ...ALL_HQ, 'picture-by-picture']) tw.ads.add(s);
  tw.head++;
  const p = await tw.refresh();
  assert.match(last(p).uri, /\/autoplay\//);
  assertSmoothTime(p, seen, 'Wechsel auf die Brücke');
  const switchAt = p.segs.find((s) => s.disc);
  assert.ok(switchAt, 'Wechsel hinter einer Unterbrechung');
  const q = await tw.refresh(480);
  assert.ok(q.segs[0].pdt < switchAt.pdt, 'die 480p-Playlist beginnt vor dem Wechsel');
  assert.equal(last(q).seq, last(p).seq);
  assertSmoothTime(q, seen, '480p');
  tw.head++;
  assertSmoothTime(await tw.refresh(480), seen, '480p weiter');
});


test('Qualitätswechsel, während die Brücke ein Stück zurückliegt: auch die neue Qualität wartet kurz', async () => {
  const tw = fakeTwitch();
  await tw.start();
  const seen = new Map();
  assertSmoothTime(await tw.refresh(), seen, 'vorher');
  for (const s of ['native', ...ALL_HQ, 'picture-by-picture']) tw.ads.add(s);
  tw.lag.autoplay = 1;
  tw.adFrom = 50;
  tw.head++;
  const w = await tw.refresh(480); // erste Abfrage dieser Qualität
  assert.ok(tw.events.some((e) => e.event === 'lag-wait'), 'wartet statt sofort umzuschalten');
  assert.equal(holds(w), 0);
  assert.ok(!w.segs.some((s) => s.ad), 'ohne Werbung');
  assert.match(last(w).uri, /\/native\/49\.ts$/, 'nur was der Player schon hat');
  assertSmoothTime(w, seen, '480p beim Warten');
  tw.head++;
  const p = await tw.refresh(480);
  assert.match(last(p).uri, /\/autoplay\/50\.ts$/, 'die Brücke hat aufgeholt');
  const content = Array.from(p.segs, (s) => Number(/\/(\d+)\.ts$/.exec(s.uri)[1]));
  assert.equal(new Set(content).size, content.length, 'kein Stück doppelt');
  assertSmoothTime(p, seen, '480p auf der Brücke');
});

// ---- Start-Werbung: noch kein Live-Stück gesehen, das Format (MPEG-TS oder fMP4) ist unbekannt. Das schwarze
// Ersatzbild ist MPEG-TS – in einem fMP4-Stream bricht es den Decoder (Absturz).

const EVERYONE = ['native', ...ALL_HQ, 'autoplay', 'picture-by-picture'];

test('Start-Werbung auf einem fMP4-Kanal: kein MPEG-TS-Ersatzbild, die Werbung wird verdeckt', async () => {
  const tw = fakeTwitch({ fmp4: true });
  for (const s of EVERYONE) tw.ads.add(s);
  await tw.start();
  const p = await tw.refresh();
  assert.equal(holds(p), 0, 'kein MPEG-TS-Stück im fMP4-Stream');
  assert.ok(tw.events.some((e) => e.event === 'masked' && !e.hold), 'Werbung verdeckt und stumm');
  tw.head++;
  assert.equal(holds(await tw.refresh()), 0, 'auch bei der nächsten Abfrage nicht');
});

test('Start-Werbung auf einem MPEG-TS-Kanal: schwarzes Ersatzbild wie bisher', async () => {
  const tw = fakeTwitch();
  for (const s of EVERYONE) tw.ads.add(s);
  await tw.start();
  const p = await tw.refresh();
  assert.ok(holds(p) > 0);
  assert.ok(p.segs.every((s) => !s.ad || s.uri.startsWith('https://www.twitch.tv/__adblock_gx_hold.ts')));
});

test('Start-Werbung in fMP4 auf einem MPEG-TS-Kanal: eine Ersatz-Sitzung verrät das Format', async () => {
  const tw = fakeTwitch({ adFmp4: true });
  for (const s of EVERYONE) tw.ads.add(s);
  // die Ersatz-Sitzungen haben vor ihrer Werbung noch Live-Stücke im Fenster (MPEG-TS)
  for (const s of EVERYONE.slice(1)) tw.adFromOf[s] = tw.head - 2;
  await tw.start();
  const p = await tw.refresh();
  assert.equal(tw.testApi.contexts.get('live:streamer').fmp4, false, 'MPEG-TS erkannt');
  assert.ok(holds(p) > 0, 'schwarzes Ersatzbild statt verdeckter Werbung');
});

test('fMP4-Kanal mitten im Stream: Werbung überall, trotzdem nie ein MPEG-TS-Stück', async () => {
  const tw = fakeTwitch({ fmp4: true });
  await tw.start();
  await tw.refresh();
  assert.equal(tw.testApi.contexts.get('live:streamer').fmp4, true);
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head++;
  const p = await tw.refresh();
  assert.equal(holds(p), 0);
  assert.ok(tw.events.some((e) => e.event === 'masked'));
});

// ---- Playlist-Proxy (Notlösung): erst wenn keine eigene Sitzung werbefrei ist ----

const PX1 = 'https://px1.example';
const PX2 = 'https://px2.example';

test('Proxy als Notlösung: erst wenn auch die Brücken Werbung haben, und ohne Anmeldung', async () => {
  const tw = fakeTwitch({ init: { proxyMode: 'fallback', proxyUrl: PX1 }, proxies: { [PX1]: 'ok' } });
  Object.assign(tw.testApi.viewer, { Authorization: 'OAuth geheim', 'Client-Integrity': 'integrity' });
  await tw.start();
  await tw.refresh();
  tw.ads.add('native');
  tw.ads.add('picture-by-picture');
  tw.head++;
  await tw.refresh();
  assert.equal(tw.proxyCalls.length, 0, 'eine Brücke ist werbefrei: der Proxy erfährt nichts');
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head += 3;
  const p = await tw.refresh();
  assert.equal(holds(p), 0, 'kein schwarzes Bild');
  assert.match(last(p).uri, /\/proxy\//, 'Playlist vom Proxy, Video von Twitch');
  assert.equal(tw.proxyCalls.length, 1);
  const call = tw.proxyCalls[0];
  assert.match(call.url, /^https:\/\/px1\.example\/live\/streamer\?allow_source=true&allow_audio_only=true&fast_bread=true$/);
  assert.equal(call.init.credentials, 'omit', 'keine Cookies');
  assert.equal(call.init.headers, undefined, 'keine Anmeldung, keine Geräte-ID');
  assert.ok(tw.events.some((e) => e.event === 'backup' && e.type === 'proxy'));
});

test('Proxy aus: schwarzes Ersatzbild, keine Anfrage an Dritte', async () => {
  const tw = fakeTwitch({ init: { proxyMode: 'off', proxyUrl: PX1 }, proxies: { [PX1]: 'ok' } });
  await tw.start();
  await tw.refresh();
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head++;
  assert.ok(holds(await tw.refresh()) > 0);
  assert.equal(tw.proxyCalls.length, 0);
});

test('Proxy mit fremden Adressen in der Playlist wird nie benutzt, der nächste übernimmt', async () => {
  const tw = fakeTwitch({ init: { proxyMode: 'fallback', proxyUrl: `${PX1} ${PX2}` }, proxies: { [PX1]: 'evil', [PX2]: 'ok' } });
  await tw.start();
  await tw.refresh();
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head++;
  const p = await tw.refresh();
  assert.ok(p.segs.every((s) => !s.uri.includes('evil.example')));
  assert.match(last(p).uri, /\/proxy\//);
  assert.equal(tw.testApi.proxyState.good, PX2);
  assert.equal(tw.testApi.trustedMaster('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nhttps://evil.example/a.m3u8\n'), false);
  assert.equal(tw.testApi.trustedMaster('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nhttp://x.hls.ttvnw.net/a.m3u8\n'), false, 'nur https');
  assert.equal(tw.testApi.trustedMaster('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nhttps://x.hls.ttvnw.net.evil.example/a.m3u8\n'), false);
  assert.equal(tw.testApi.trustedMaster('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nhttps://x.hls.ttvnw.net/a.m3u8\n'), true);
});

test('Proxy: der zuletzt gute zuerst, die anderen nur, wenn er versagt', async () => {
  const tw = fakeTwitch({ init: { proxyMode: 'fallback', proxyUrl: `${PX1}, ${PX2}` }, proxies: { [PX1]: 'fail', [PX2]: 'ok' } });
  await tw.testApi.proxyMaster('streamer');
  assert.deepEqual(tw.proxyCalls.map((c) => c.proxy).sort(), [PX1, PX2], 'beim ersten Mal alle gleichzeitig');
  tw.proxyCalls.length = 0;
  tw.proxies[PX1] = 'ok';
  await tw.testApi.proxyMaster('streamer');
  assert.deepEqual(tw.proxyCalls.map((c) => c.proxy), [PX2], 'danach nur der gute');
  assert.equal(tw.testApi.proxyMasterUrl('https://my.proxy/hls/{channel}.m3u8?x=1', 'a b'), 'https://my.proxy/hls/a%20b.m3u8?x=1&allow_source=true&allow_audio_only=true&fast_bread=true');
});

test('Proxy mit Werbung: wird pausiert, schwarzes Ersatzbild', async () => {
  const tw = fakeTwitch({ init: { proxyMode: 'fallback', proxyUrl: PX1 }, proxies: { [PX1]: 'ads' } });
  await tw.start();
  await tw.refresh();
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head++;
  const p = await tw.refresh();
  assert.ok(holds(p) > 0);
  assert.ok(!p.segs.some((s) => s.uri.includes('/proxyads/')));
  assert.ok(tw.testApi.proxyState.pausedUntil.get(PX1) > Date.now());
});

test('Proxy mit Werbung: der nächste werbefreie übernimmt noch in derselben Abfrage', async () => {
  const tw = fakeTwitch({ init: { proxyMode: 'fallback', proxyUrl: `${PX1} ${PX2}` }, proxies: { [PX1]: 'ads', [PX2]: 'ok' } });
  await tw.start();
  await tw.refresh();
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head++;
  const p = await tw.refresh();
  assert.equal(holds(p), 0, 'kein schwarzes Bild, obwohl ein Proxy selbst Werbung hat');
  assert.match(last(p).uri, /\/proxy\//);
  // PX1 prüft im Hintergrund noch zu Ende (PX2 hat das Rennen schon gewonnen)
  for (let i = 0; i < 100 && !(tw.testApi.proxyState.pausedUntil.get(PX1) > Date.now()); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(tw.testApi.proxyState.pausedUntil.get(PX1) > Date.now(), 'der Proxy mit Werbung pausiert');
  assert.equal(tw.testApi.proxyState.good, PX2);
  assert.ok(tw.events.some((e) => e.event === 'backup-result' && e.type === 'proxy' && e.proxy === 'px1.example' && e.error === 'Werbung'), 'im Protokoll');
});

test('Proxy bekommt mitten in der Pause Werbung: sofort der nächste, nicht 20 s schwarz', async () => {
  const tw = fakeTwitch({ init: { proxyMode: 'fallback', proxyUrl: `${PX1} ${PX2}` }, proxies: { [PX1]: 'fail', [PX2]: 'ok' } });
  await tw.start();
  await tw.refresh();
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head++;
  assert.match(last(await tw.refresh()).uri, /\/proxy\//);
  assert.equal(tw.testApi.proxyState.good, PX2);
  // PX2 bekommt selbst Werbung, PX1 ist wieder da (eigene Sitzung)
  tw.ads.add('proxy');
  tw.proxies[PX1] = 'ok:proxy1';
  tw.testApi.proxyState.pausedUntil.delete(PX1);
  tw.head++;
  const p = await tw.refresh();
  assert.equal(holds(p), 0);
  assert.match(last(p).uri, /\/proxy1\//, 'gleich der andere Proxy');
  assert.ok(tw.testApi.proxyState.pausedUntil.get(PX2) > Date.now());
});

test('Proxys alle pausiert: wieder gefragt, sobald der erste darf – keine wachsende Wartezeit', async () => {
  const tw = fakeTwitch({ init: { proxyMode: 'fallback', proxyUrl: PX1 }, proxies: { [PX1]: 'fail' } });
  await tw.start();
  await tw.refresh();
  for (const s of EVERYONE) tw.ads.add(s);
  for (let i = 0; i < 4; i++) {
    tw.head++;
    assert.ok(holds(await tw.refresh()) > 0);
    // Pause vorbei: der Proxy darf sofort wieder (früher: 5, 10, 20, 40 … s Wartezeit obendrauf)
    tw.testApi.proxyState.pausedUntil.clear();
    const s = [...tw.testApi.contexts.values()][0].sessions.get('proxy');
    assert.ok(s.retryAt <= Date.now() + 20_500, `Wartezeit nach ${i + 1} Fehlern: ${s.retryAt - Date.now()} ms`);
    s.retryAt = 0;
  }
  tw.proxies[PX1] = 'ok';
  tw.head++;
  assert.match(last(await tw.refresh()).uri, /\/proxy\//);
});

test('Nach schwarzem Bild wird der Proxy gleich mitgefragt, nicht erst nach den langsamen Brücken', async () => {
  const tw = fakeTwitch({ init: { proxyMode: 'fallback', proxyUrl: PX1 }, proxies: { [PX1]: 'fail' } });
  await tw.start();
  await tw.refresh();
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head++;
  assert.ok(holds(await tw.refresh()) > 0, 'schwarz: Proxy kaputt');
  tw.proxies[PX1] = 'ok';
  tw.testApi.proxyState.pausedUntil.clear();
  [...tw.testApi.contexts.values()][0].sessions.get('proxy').retryAt = 0;
  // die Ersatz-Sitzungen antworten langsam
  tw.slowPlaylist = new Map([...ALL_HQ, 'autoplay', 'picture-by-picture'].map((s) => [s, 1500]));
  for (const s of [...ALL_HQ, 'autoplay', 'picture-by-picture']) [...tw.testApi.contexts.values()][0].sessions.get(s).retryAt = 0;
  tw.head++;
  const t0 = Date.now();
  const p = await tw.refresh();
  assert.match(last(p).uri, /\/proxy\//);
  assert.ok(tw.proxyCalls.length >= 2);
  const askedAfter = tw.proxyCallTimes.at(-1) - t0;
  assert.ok(askedAfter >= 0 && askedAfter < 400, `Proxy erst nach ${askedAfter} ms gefragt`);
});

test('Standard-Proxys: nur luminous.dev (cdn-perfprod antwortet nur noch mit Cloudflare-Sperre)', () => {
  const tw = fakeTwitch({ init: { proxyMode: 'fallback' } });
  assert.deepEqual([...tw.testApi.proxyUrls()], ['https://eu.luminous.dev', 'https://eu2.luminous.dev', 'https://as.luminous.dev']);
  assert.equal(tw.testApi.proxyLabel('httpproxy://us:p@ss@px.example:2023'), 'px.example:2023', 'keine Zugangsdaten im Protokoll');
  assert.equal(tw.testApi.proxyLabel('https://my.proxy/hls/{channel}.m3u8'), 'my.proxy');
});

test('Proxy immer: die Master-Playlist kommt vom Proxy, Twitch selbst wird dafür nicht gefragt', async () => {
  const tw = fakeTwitch({ init: { proxyMode: 'always', proxyUrl: PX1 }, proxies: { [PX1]: 'ok' } });
  const m = await (await tw.start()).text();
  assert.match(m, /\/v1\/playlist\/proxy-720\.m3u8/);
  assert.equal(tw.usherCalls, 0);
  const p = await tw.refreshUrl('https://video-weaver.example.hls.ttvnw.net/v1/playlist/proxy-720.m3u8');
  assert.match(last(p).uri, /\/proxy\//);
  // Proxy kaputt: wie immer von Twitch
  const tw2 = fakeTwitch({ init: { proxyMode: 'always', proxyUrl: PX1 }, proxies: { [PX1]: 'fail' } });
  assert.match(await (await tw2.start()).text(), /native-720/);
  assert.equal(tw2.usherCalls, 1);
});

test('Proxy umschalten über die Einstellung (Ereignis "proxy")', async () => {
  const tw = fakeTwitch({ proxies: { [PX1]: 'ok' } });
  await tw.start();
  await tw.refresh();
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head++;
  assert.ok(holds(await tw.refresh()) > 0, 'aus, solange die App nichts anderes meldet');
  tw.testApi.setProxy('fallback', PX1);
  tw.head++;
  assert.match(last(await tw.refresh()).uri, /\/proxy\//);
});

// ---- Aufzeichnung statt schwarz: die laufende Aufzeichnung des Streams (Archiv-VOD) ----

const HOLD_URI = 'https://www.twitch.tv/__adblock_gx_hold.ts';
const archiveSegs = (p) => p.segs.filter((s) => s.uri.startsWith('https://d1.cloudfront.example/'));

test('Werbung überall: der Stream läuft zeitversetzt aus der Aufzeichnung weiter statt schwarz', async () => {
  // archiveRefresh 0: hier liegen zwischen zwei Abfragen nur Millisekunden statt der echten 1–2 s
  const tw = fakeTwitch({ init: { archive: true }, archive: { lag: 3000 }, timing: { archiveRefresh: 0 } });
  tw.head = 53; // der Player hat die Live-Stücke bis 106 s
  await tw.start();
  const seen = new Map();
  const before = await tw.refresh();
  assertSmoothTime(before, seen, 'vorher');
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head++; // Live-Ende 108 s, die Aufzeichnung reicht bis 100 s: das Gesehene hat sie noch nicht eingeholt
  let p = await tw.refresh();
  assert.equal(holds(p), 0, 'nicht schwarz: der Player spielt erst seinen Puffer');
  assert.equal(last(p).uri, last(before).uri, 'die Playlist bleibt, wie sie war – keine Werbung');
  assert.ok(tw.events.some((e) => e.event === 'archive-wait'));
  assert.ok(!tw.events.some((e) => e.event === 'masked'), 'nichts verdeckt');
  assertSmoothTime(p, seen, 'Puffer');
  tw.head = 57; // Live-Ende 114 s: das Stück 100–110 s der Aufzeichnung ist da
  p = await tw.refresh();
  const first = archiveSegs(p)[0];
  assert.ok(first, 'Aufzeichnung übernimmt');
  assert.match(first.uri, /\/720p60\/10\.ts$/, 'gleiche Qualität, ab dem Stück mit der ersten ungesehenen Sekunde (nichts verpasst)');
  assert.ok(first.disc, 'Wechsel der Quelle als Bruch markiert');
  assert.ok(!p.segs.some((s) => s.ad && !s.uri.startsWith(HOLD_URI)), 'nie die Werbung');
  assertSmoothTime(p, seen, 'Wechsel zur Aufzeichnung');
  assert.ok(tw.events.some((e) => e.event === 'archive' && e.on), 'die Seite zeigt den Hinweis statt des schwarzen Bilds');
  assert.ok(tw.events.some((e) => e.event === 'backup' && e.type === 'archive'));
  assert.ok(!tw.events.some((e) => e.event === 'masked'), 'nie schwarz oder verdeckt');
  // läuft weiter: neue Stücke der Aufzeichnung, Nummern und Zeitstempel ohne Sprung
  let seq = last(p).seq;
  for (let i = 0; i < 6; i++) {
    tw.head++;
    p = await tw.refresh();
    assertSmoothTime(p, seen, 'Aufzeichnung');
    assert.ok(last(p).seq >= seq, 'Nummern steigen nur');
    assert.equal(holds({ segs: p.segs.filter((s) => s.seq > seq) }), 0, 'kein schwarzes Bild mehr');
    seq = last(p).seq;
  }
  assert.match(last(p).uri, /\/720p60\/11\.ts$/, 'das nächste Stück der Aufzeichnung');
  assert.equal(tw.archiveCalls, 1, 'Aufzeichnung nur einmal gesucht');
  // Werbung vorbei: zurück live auf die eigene Sitzung
  tw.ads.clear();
  let back = null;
  for (let i = 0; i < 3; i++) {
    tw.head++;
    p = await tw.refresh();
    assertSmoothTime(p, seen, 'zurück');
    back ??= p.segs.find((s) => s.seq > seq && /\/native\//.test(s.uri));
  }
  // die Aufzeichnung kam bis 120 s; 100–106 s kamen doppelt: die eigene Sitzung geht bei 126 s weiter, nicht bei 120 s
  assert.match(back?.uri ?? '', /\/native\/63\.ts$/, 'die doppelten Sekunden werden übersprungen – danach nicht weiter hinter live als vorher');
  assert.match(last(await tw.refresh()).uri, /\/native\//, 'wieder live auf der eigenen Sitzung');
  assert.ok(tw.events.some((e) => e.event === 'archive' && e.on === false), 'Hinweis wieder weg');
  assert.ok(tw.events.some((e) => e.event === 'native-back' && e.from === 'archive'));
  const sum = tw.events.find((e) => e.event === 'ad-summary');
  assert.ok(sum?.sources.archive > 0, JSON.stringify(sum));
});

test('Nach der Aufzeichnung erst eine Sitzung, die selbst hinter live liegt: der Rest der doppelten Sekunden beim Wechsel zurück', async () => {
  const tw = fakeTwitch({ init: { archive: true }, archive: { lag: 3000 }, timing: { archiveRefresh: 0, lqAdCooldown: 0 } });
  tw.head = 53;
  await tw.start();
  const seen = new Map();
  assertSmoothTime(await tw.refresh(), seen, 'vorher');
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head++;
  await tw.refresh();
  tw.head = 57;
  let p = await tw.refresh();
  assert.ok(archiveSegs(p).length > 0, 'Aufzeichnung übernimmt');
  let seq = last(p).seq;
  // die 360p-Brücke wird werbefrei, liegt aber selbst 2 s hinter live: sie reicht nur bis 112 s
  tw.lag.autoplay = 1;
  tw.ads.delete('autoplay');
  tw.head++;
  p = await tw.refresh();
  assertSmoothTime(p, seen, 'Brücke');
  const tl = tw.testApi.contexts.get('live:streamer').tl;
  // die Aufzeichnung kam bis 110 s, 6 s davon doppelt: die Brücke springt nur 2 s vor (ihr neuestes Stück)
  assert.match(p.segs.find((s) => s.seq > seq)?.uri ?? '', /\/autoplay\/56\.ts$/);
  assert.equal(tl.debt, 4000, 'der Rest bleibt gemerkt');
  seq = last(p).seq;
  tw.ads.clear();
  let back = null, before = null;
  for (let i = 0; i < 3 && !back; i++) {
    tw.head++;
    p = await tw.refresh();
    assertSmoothTime(p, seen, 'zurück');
    back = p.segs.find((s) => s.seq > seq && /\/native\//.test(s.uri));
    before = p.segs.filter((s) => s.seq > seq && s !== back && (!back || s.seq < back.seq)).at(-1) ?? before;
    seq = back ? seq : last(p).seq;
  }
  // die Brücke kam bis 118 s, 4 s Rest: die eigene Sitzung (bis 122 s) geht bei 120 s weiter statt bei 118 s
  assert.match(before?.uri ?? '', /\/autoplay\/58\.ts$/);
  assert.match(back?.uri ?? '', /\/native\/60\.ts$/, 'der Rest wird beim Wechsel zurück übersprungen, so weit sie reicht');
  assert.equal(tl.debt, 0, 'die eigene Sitzung ist am Live-Ende: weiter vor geht es nicht, nichts mehr nachzuholen');
});

test('Werbung schon beim Öffnen (Preroll), überall: erst kurz schwarz, dann die Aufzeichnung, danach live am Live-Ende', async () => {
  const tw = fakeTwitch({ init: { archive: true }, archive: { lag: 3000 }, timing: { archiveRefresh: 0 } });
  tw.head = 53;
  for (const s of EVERYONE) tw.ads.add(s);
  await tw.start();
  const seen = new Map();
  let p = await tw.refresh();
  assert.ok(holds(p) > 0, 'die Aufzeichnung wird erst gesucht: schwarz');
  assertSmoothTime(p, seen, 'Start');
  tw.head = 55;
  p = await tw.refresh();
  // noch nichts gesehen: ab dem zweitneuesten Stück der Aufzeichnung (80 s, Live-Ende 110 s) – Vorlauf, damit sie nicht gleich leerläuft
  assert.match(archiveSegs(p)[0]?.uri ?? '', /\/720p60\/8\.ts$/);
  assertSmoothTime(p, seen, 'Aufzeichnung');
  assert.ok(tw.events.some((e) => e.event === 'archive' && e.on));
  for (let i = 0; i < 3; i++) {
    tw.head += 2;
    assertSmoothTime(await tw.refresh(), seen, 'Aufzeichnung');
  }
  const seq = last(p).seq;
  tw.ads.clear();
  tw.head = 63;
  p = await tw.refresh();
  assertSmoothTime(p, seen, 'zurück');
  assert.equal(p.segs.find((s) => s.seq > seq && /\/native\//.test(s.uri))?.uri, 'https://video-edge.example/native/62.ts', 'gleich ans Live-Ende');
  assert.equal(tw.testApi.contexts.get('live:streamer').tl.debt, 0, 'am Live-Ende bleibt nichts nachzuholen');
  assert.ok(tw.events.some((e) => e.event === 'native-back' && e.from === 'archive'));
});

test('Aufzeichnung noch nicht so weit und der Puffer reicht nicht: ihr neuestes Stück noch einmal statt schwarz, danach live', async () => {
  const tw = fakeTwitch({ init: { archive: true }, archive: { lag: 3000 }, timing: { archiveRefresh: 0, archiveKeep: 30 } });
  tw.head = 53;
  await tw.start();
  const seen = new Map();
  assertSmoothTime(await tw.refresh(), seen, 'vorher');
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head++;
  assert.equal(holds(await tw.refresh()), 0, 'erst der Puffer');
  await new Promise((r) => setTimeout(r, 40));
  let p = await tw.refresh();
  assert.equal(holds(p), 0, 'Puffer aufgebraucht: trotzdem nicht schwarz');
  assert.match(archiveSegs(p)[0]?.uri ?? '', /\/720p60\/9\.ts$/, 'das neueste Stück der Aufzeichnung (bis 100 s)');
  assertSmoothTime(p, seen, 'Wiederholung');
  tw.head = 57;
  p = await tw.refresh();
  assert.match(archiveSegs(p).at(-1)?.uri ?? '', /\/720p60\/10\.ts$/, 'weiter mit dem nächsten Stück');
  assert.equal(archiveSegs(p).filter((s) => /\/9\.ts$/.test(s.uri)).length, 1, 'nur einmal wiederholt');
  assertSmoothTime(p, seen, 'Aufzeichnung');
  const seq = last(p).seq;
  // doppelt gesehen (gut 10 s): beim Zurück wird übersprungen, so weit die eigene Sitzung reicht
  tw.ads.clear();
  tw.head++;
  p = await tw.refresh();
  assertSmoothTime(p, seen, 'zurück');
  const back = p.segs.filter((s) => s.seq > seq);
  assert.match(back[0]?.uri ?? '', /\/native\/57\.ts$/, 'gleich das neueste Live-Stück (114 s) statt 110 s');
  assert.ok(tw.events.some((e) => e.event === 'native-back' && e.from === 'archive'));
});

test('Aufzeichnung noch nicht so weit: gewartet wird, solange der Player noch Vorrat hat (Meldung ahead)', async () => {
  const tw = fakeTwitch({ init: { archive: true }, archive: { lag: 3000 }, timing: { archiveRefresh: 0, archiveKeep: 10 } });
  tw.head = 53;
  await tw.start();
  await tw.refresh();
  for (const s of EVERYONE) tw.ads.add(s);
  for (const ms of [9000, 7000, 4500]) {
    tw.head++;
    tw.send({ event: 'ahead', ms });
    await new Promise((r) => setTimeout(r, 20)); // länger als archiveKeep: der Vorrat zählt
    const p = await tw.refresh();
    assert.equal(holds(p) + archiveSegs(p).length, 0, `${ms} ms Vorrat: nichts doppelt, nichts schwarz`);
    assert.ok(!p.segs.some((s) => s.ad), 'keine Werbung');
  }
  assert.ok(tw.events.some((e) => e.event === 'archive-wait' && e.puffer > 8));
  tw.send({ event: 'ahead', ms: 3000 });
  const p = await tw.refresh();
  assert.equal(holds(p), 0);
  assert.ok(archiveSegs(p).length > 0, 'der Vorrat geht zu Ende: jetzt aus der Aufzeichnung');
});

test('Auf der Aufzeichnung kein Sprung zurück zu den Live-Stücken vor der Werbung', async () => {
  const tw = fakeTwitch({ init: { archive: true }, archive: { lag: 5000 }, timing: { archiveRefresh: 0, archiveKeep: 0 } });
  tw.head = 57;
  await tw.start();
  await tw.refresh();
  for (const s of EVERYONE) tw.ads.add(s);
  tw.adFrom = 57; // davor stehen noch Live-Stücke im Fenster
  const uris = [];
  for (let i = 0; i < 4; i++) {
    tw.head++;
    for (const s of (await tw.refresh()).segs) if (!uris.includes(`${s.seq} ${s.uri}`)) uris.push(`${s.seq} ${s.uri}`);
  }
  const played = uris.map((u) => u.split('/').slice(-2).join('/'));
  assert.equal(new Set(played).size, played.length, `nichts zweimal: ${played.join(' ')}`);
  assert.ok(played.some((u) => u.startsWith('720p60/')), 'aus der Aufzeichnung');
  assert.ok(!played.slice(played.findIndex((u) => u.startsWith('720p60/'))).some((u) => u.startsWith('native/')), played.join(' '));
});

test('Qualitätswechsel während der Aufzeichnung: gleiche Nummern, gleiche Zeiten', async () => {
  const tw = fakeTwitch({ init: { archive: true }, archive: { lag: 0 }, timing: { archiveRefresh: 0, archiveKeep: 0 } });
  tw.head = 57;
  await tw.start();
  const seen = new Map();
  assertSmoothTime(await tw.refresh(), seen, '720p');
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head += 3;
  assertSmoothTime(await tw.refresh(), seen, '720p aus der Aufzeichnung');
  const low = await tw.refresh(480);
  assert.match(last(low).uri, /\/480p30\//);
  assert.ok(low.segs.length > 1, 'mit dem, was davor lief');
  assertSmoothTime(low, seen, '480p'); // Shaka führt eine Zeit je Nummer für alle Qualitäten
  tw.head += 5;
  assertSmoothTime(await tw.refresh(480), seen, '480p, das nächste Stück');
  assertSmoothTime(await tw.refresh(), seen, 'zurück zu 720p');
  tw.ads.clear();
  tw.head++;
  assertSmoothTime(await tw.refresh(480), seen, 'wieder live');
  assertSmoothTime(await tw.refresh(), seen, 'wieder live in 720p');
});

test('Tote Proxys halten den Player nicht auf, wenn die Aufzeichnung bereitliegt', async () => {
  const dead = 'https://tot.example';
  const tw = fakeTwitch({ init: { archive: true, proxyMode: 'fallback', proxyUrl: dead }, proxies: { [dead]: 'ok' }, archive: { lag: 3000 }, timing: { archiveRefresh: 0, liveTry: 60, proxyWait: 3000 } });
  tw.head = 55;
  tw.slow.set('proxy', 3000);
  tw.slowPlaylist = new Map([['proxy', 3000]]);
  await tw.start();
  await tw.refresh();
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head++;
  const began = Date.now();
  let p = await tw.refresh();
  assert.ok(Date.now() - began < 1000, `Antwort nach ${Date.now() - began} ms`);
  assert.equal(holds(p), 0, 'nicht schwarz');
  assert.ok(!p.segs.some((s) => s.ad), 'keine Werbung');
});

test('Schwarz: die Stücke davor bleiben in der Playlist (sonst fehlen sie einem Player mit langsamer Leitung)', async () => {
  const tw = fakeTwitch();
  await tw.start();
  const before = await tw.refresh();
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head++;
  const p = await tw.refresh();
  assert.ok(holds(p) > 0);
  assert.deepEqual(p.segs.filter((s) => /\/native\//.test(s.uri)).map((s) => s.uri), before.segs.map((s) => s.uri));
  assert.ok(!p.segs.some((s) => s.ad && !s.uri.includes('__adblock_gx_hold')), 'aber keine Werbung');
  for (let i = 1; i < p.segs.length; i++) assert.equal(p.segs[i].seq, p.segs[i - 1].seq + 1);
  tw.ads.clear();
  tw.head++;
  const q = await tw.refresh();
  assert.ok(q.segs.find((s) => s.seq === before.segs.at(-1).seq), 'auch danach noch da');
});

test('Aufzeichnung schon weit genug: sofort weiter, ohne schwarzes Bild', async () => {
  const tw = fakeTwitch({ init: { archive: true }, archive: { lag: 0 } });
  tw.head = 54; // der Player hat bis 108 s, die Aufzeichnung bis 100 s – das Stück 100–110 s fehlt ihr noch
  await tw.start();
  const seen = new Map();
  assertSmoothTime(await tw.refresh(), seen, 'vorher');
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head = 55; // Live-Ende 110 s: jetzt hat sie es
  const p = await tw.refresh();
  assert.equal(holds(p), 0, 'kein schwarzes Bild');
  assert.match(last(p).uri, /\/720p60\/10\.ts$/);
  assertSmoothTime(p, seen, 'Wechsel');
  assert.ok(!tw.events.some((e) => e.event === 'masked'), 'nichts verdeckt');
});

test('Aufzeichnung in fMP4 ohne Zeitstempel: die Zeit kommt aus EXT-X-TWITCH-ELAPSED-SECS der Live-Playlist', async () => {
  const tw = fakeTwitch({ fmp4: true, init: { archive: true }, archive: { lag: 3000 } });
  tw.head = 53;
  await tw.start();
  const seen = new Map();
  assertSmoothTime(await tw.refresh(), seen, 'vorher');
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head = 57;
  const p = await tw.refresh();
  const first = archiveSegs(p)[0];
  assert.ok(first, 'Aufzeichnung übernimmt (statt verdeckter Werbung)');
  assert.match(first.uri, /\/720p60\/10\.mp4$/, 'das Stück mit der ersten ungesehenen Sekunde – richtig eingeordnet');
  assert.match(first.map ?? '', /abc_streamer_1\/720p60\/init-0\.mp4/, 'mit dem Init-Stück der Aufzeichnung');
  assertSmoothTime(p, seen, 'Wechsel');
  assert.ok(!tw.events.some((e) => e.event === 'masked'), 'nichts verdeckt');
  // die Zeit der Stücke selbst (vor dem Verschieben auf die Zeitleiste des Players)
  const parsed = tw.testApi.parseArchive(tw.testApi.contexts.get('live:streamer'), tw.archivePlaylist('720p60'), 'https://d1.cloudfront.example/abc_streamer_1/720p60/index-dvr.m3u8');
  assert.deepEqual(Array.from(parsed.segs, (s) => (s.pdt - T0) / 1000), [50, 60, 70, 80, 90, 100]);
  assert.deepEqual(Array.from(parsed.segs, (s) => s.seq), [5, 6, 7, 8, 9, 10], 'nur die neuesten Stücke, Nummern wie in der ganzen Aufzeichnung');
});

test('Aufzeichnung: ohne Live-Angabe die Zeit des letzten Schreibens (ID3-EQUIV-TDTG)', () => {
  const tw = fakeTwitch({ fmp4: true, init: { archive: true }, archive: { lag: 3000 } });
  const parsed = tw.testApi.parseArchive({ td: 6 }, tw.archivePlaylist('720p60'), 'https://d1.cloudfront.example/abc_streamer_1/720p60/index-dvr.m3u8');
  assert.equal(parsed.segs.length, 6);
  assert.equal(last(parsed).pdt + last(parsed).dur * 1000, T0 + 90_000, 'Ende des neuesten Stücks = Zeit des letzten Schreibens');
  assert.ok(parsed.header.includes('#EXT-X-TARGETDURATION:6'), 'Zieldauer der Live-Playlist');
  assert.ok(!parsed.header.some((l) => /PLAYLIST-TYPE|ELAPSED|TOTAL-SECS|TDTG/.test(l)), parsed.header.join(' '));
});

test('Kanal ohne Aufzeichnung: schwarzes Ersatzbild wie bisher, Twitch wird nicht bei jeder Abfrage gefragt', async () => {
  const tw = fakeTwitch({ init: { archive: true }, archive: { none: true } });
  await tw.start();
  await tw.refresh();
  for (const s of EVERYONE) tw.ads.add(s);
  for (let i = 0; i < 4; i++) {
    tw.head++;
    assert.ok(holds(await tw.refresh()) > 0);
  }
  assert.equal(tw.archiveCalls, 1, 'einmal gefragt, dann Pause');
  assert.ok(tw.events.some((e) => e.event === 'backup-result' && e.type === 'archive' && e.error === 'keine Aufzeichnung'));
  assert.ok(!tw.events.some((e) => e.event === 'archive'));
  const probes = tw.cdnFetches.length;
  assert.ok(probes > 0 && probes <= 7, `auf dem CDN nur kurz nachgesehen (${probes})`);
  tw.head++;
  await tw.refresh();
  assert.equal(tw.cdnFetches.length, probes, 'und nicht bei jeder Abfrage wieder');
});

test('Twitch verlinkt die laufende Aufzeichnung nicht (kein archiveVideo): sie kommt direkt vom VOD-CDN', async () => {
  const tw = fakeTwitch({ init: { archive: true }, archive: { lag: 0, hidden: true, cdnOffset: -1 }, timing: { archiveRefresh: 0 } });
  tw.head = 54;
  await tw.start();
  const seen = new Map();
  assertSmoothTime(await tw.refresh(), seen, 'vorher');
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head = 55;
  const p = await tw.refresh();
  assert.equal(holds(p), 0, 'kein schwarzes Bild');
  assert.equal(last(p).uri, `https://${CDN_HOST}/${cdnDir(-1)}/720p60/10.ts`, 'Host der letzten Aufzeichnung, Startsekunde eine daneben gefunden, gleiche Qualität');
  assert.ok(!p.segs.some((s) => s.ad && !s.uri.startsWith(HOLD_URI)), 'nie die Werbung');
  assertSmoothTime(p, seen, 'Wechsel');
  assert.ok(tw.events.some((e) => e.event === 'archive' && e.on));
  assert.ok(tw.events.some((e) => e.event === 'backup-result' && e.type === 'archive' && e.result === 'frei' && e.cdn), 'im Protokoll: vom CDN');
  assert.equal(tw.vodTokenCalls.length, 0, 'ohne VOD-Token');
  assert.ok(tw.cdnFetches.every((u) => u.startsWith(`https://${CDN_HOST}/`)), 'nur beim Host des Kanals gesucht');
  // läuft weiter, ohne neu zu suchen
  tw.head += 5;
  assert.match(last(await tw.refresh()).uri, /\/720p60\/11\.ts$/);
  assert.equal(tw.archiveCalls, 1);
});

test('Aufzeichnung vom CDN ohne die Qualität des Players: gleich die nächstniedrigere', async () => {
  const tw = fakeTwitch({ init: { archive: true }, archive: { lag: 0, hidden: true, cdnMissing: ['720p60'] } });
  tw.head = 54;
  await tw.start();
  await tw.refresh();
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head = 55;
  const p = await tw.refresh();
  assert.equal(holds(p), 0, 'kein schwarzes Bild');
  assert.equal(last(p).uri, `https://${CDN_HOST}/${cdnDir(0)}/480p30/10.ts`);
});

test('Aufzeichnung in anderem Format als der Stream: nie benutzt (Decoder), schwarzes Ersatzbild', async () => {
  const tw = fakeTwitch({ init: { archive: true }, archive: { lag: 0, fmp4: true, pdt: true } });
  await tw.start();
  await tw.refresh();
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head += 5;
  const p = await tw.refresh();
  assert.ok(holds(p) > 0);
  assert.equal(archiveSegs(p).length, 0);
  assert.ok(tw.events.some((e) => e.event === 'backup-result' && e.type === 'archive' && /anderes Format/.test(e.error)));
});

test('Aufzeichnung weit hinter live (hängt): nicht benutzt', async () => {
  const tw = fakeTwitch({ init: { archive: true, timing: { archiveMaxBehind: 30_000 } }, archive: { lag: 45_000 } });
  await tw.start();
  await tw.refresh();
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head++;
  const p = await tw.refresh();
  assert.ok(holds(p) > 0);
  assert.equal(archiveSegs(p).length, 0);
  assert.ok(tw.events.some((e) => e.event === 'backup-result' && e.type === 'archive' && /zu weit hinter live/.test(e.error)));
});

test('Aufzeichnung: eine werbefreie Live-Sitzung geht vor, auch mitten in der Pause', async () => {
  const tw = fakeTwitch({ init: { archive: true }, archive: { lag: 0 }, timing: { lqAdCooldown: 0 } });
  await tw.start();
  const seen = new Map();
  assertSmoothTime(await tw.refresh(), seen, 'vorher');
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head = 60;
  let p = await tw.refresh();
  assert.ok(archiveSegs(p).length > 0, 'erst die Aufzeichnung');
  tw.ads.delete('autoplay'); // die 360p-Brücke ist wieder werbefrei
  tw.head++;
  p = await tw.refresh();
  assert.match(last(p).uri, /\/autoplay\//, 'live (360p) statt zeitversetzt');
  assertSmoothTime(p, seen, 'Wechsel zur Brücke');
  assert.ok(tw.events.some((e) => e.event === 'archive' && e.on === false));
  assert.ok(tw.events.some((e) => e.event === 'bridge' && e.on));
});

test('Aufzeichnung abgeschaltet (Ereignis "archive-mode"): schwarzes Ersatzbild, Twitch wird nicht gefragt', async () => {
  const tw = fakeTwitch({ init: { archive: true }, archive: { lag: 0 } });
  tw.send({ event: 'archive-mode', enabled: false });
  await tw.start();
  await tw.refresh();
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head += 5;
  assert.ok(holds(await tw.refresh()) > 0);
  assert.equal(tw.archiveCalls, 0);
  tw.send({ event: 'archive-mode', enabled: true });
  tw.head++;
  assert.ok(archiveSegs(await tw.refresh()).length > 0, 'wieder an: die Aufzeichnung übernimmt');
});

test('Aufzeichnung: anonym mit eigener Geräte-ID gesucht, Token für das VOD, ohne Konto', async () => {
  const tw = fakeTwitch({ init: { archive: true, freshIdentity: true, authHeader: 'OAuth secret' }, archive: { lag: 0 } });
  await tw.start();
  await tw.refresh();
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head += 5;
  await tw.refresh();
  assert.equal(tw.archiveHeaders.Authorization, undefined, 'ohne Anmeldung');
  assert.equal(tw.vodTokenCalls[0]?.vod, '777');
  assert.equal(tw.vodTokenCalls[0].headers.Authorization, undefined);
  assert.notEqual(tw.archiveHeaders['X-Device-Id'], tw.testApi.viewer['X-Device-Id'], 'eigene Geräte-ID');
});

test('App-Einstellungen: Aufzeichnung an, schon beim Start gesucht (Vorwärmen)', async () => {
  assert.equal(TWITCH_INIT.archive, true);
  const tw = fakeTwitch({ prod: true, archive: { lag: 0 }, timing: { prewarmDelay: 5, keepaliveInterval: 60_000 } });
  await tw.start();
  await tw.refresh();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(tw.archiveCalls, 1, 'beim Start gesucht');
  assert.equal(tw.vodUsherCalls, 1, 'Qualitäten der Aufzeichnung schon bekannt');
  for (const s of PROD_ALL) tw.ads.add(s);
  tw.head += 5;
  const p = await tw.refresh();
  assert.ok(archiveSegs(p).length > 0, 'Aufzeichnung statt schwarz');
  assert.equal(tw.archiveCalls, 1, 'nicht noch einmal gesucht');
});

// ---- Token: andere Player-Typen, eigene Geräte-ID, gespeicherte Abfrage ----

test('Twitch nimmt die Abfrage nicht: die gespeicherte Abfrage des Web-Players', async () => {
  const tw = fakeTwitch({ rejectTemplate: true });
  await tw.start();
  await tw.refresh();
  for (const s of ['native', ...ALL_HQ]) tw.ads.add(s);
  tw.head++;
  const p = await tw.refresh();
  assert.equal(holds(p), 0);
  assert.match(last(p).uri, /\/(autoplay|picture-by-picture)\//);
  assert.ok(tw.tokenCalls.some((c) => c.op === 'PlaybackAccessToken'), 'gespeicherte Abfrage benutzt');
});

test('App-Einstellungen: TV-Sitzung mit eigener Client-ID, anonyme Ersatz-Sitzungen mit eigener Geräte-ID', async () => {
  const tw = fakeTwitch({ prod: true, timing: { prewarmDelay: 60_000 } });
  Object.assign(tw.testApi.viewer, { 'X-Device-Id': 'meinegeraeteid', 'Device-ID': 'meinegeraeteid' });
  await tw.start();
  await tw.refresh();
  // alle mit Werbung außer der TV-Sitzung
  for (const s of PROD_ALL.filter((x) => x !== 'tv')) tw.ads.add(s);
  tw.head++;
  await tw.refresh();
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 20));
    tw.head++;
    await tw.refresh();
  }
  const tv = tw.tokenCalls.find((c) => c.type === 'tv');
  assert.ok(tv, tw.tokens.join());
  assert.equal(tv.headers['Client-ID'], TV_CLIENT);
  const devices = tw.tokenCalls.map((c) => c.headers['X-Device-Id']);
  assert.ok(devices.every((d) => /^[0-9a-f]{32}$/.test(d)), 'nie die Geräte-ID des Zuschauers');
  assert.equal(new Set(devices).size, devices.length, 'jede Sitzung ihre eigene');
});

test('Ersatz-Sitzung mit Werbung: beim nächsten Mal mit neuer Geräte-ID', async () => {
  const tw = fakeTwitch({ init: { freshIdentity: true }, timing: { lqAdCooldown: 0 } });
  await tw.start();
  await tw.refresh();
  for (const s of EVERYONE) tw.ads.add(s);
  tw.head++;
  await tw.refresh();
  tw.head++;
  await tw.refresh();
  const auto = tw.tokenCalls.filter((c) => c.type === 'autoplay').map((c) => c.headers['X-Device-Id']);
  assert.ok(auto.length >= 2, auto.join());
  assert.notEqual(auto[0], auto[1]);
});

test('Vorwärmen: die Brücken sind beim ersten Werbeblock schon offen', async () => {
  const tw = fakeTwitch({ prod: true, timing: { prewarmDelay: 5, keepaliveInterval: 60_000 } });
  await tw.start();
  await tw.refresh();
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(['autoplay/android', 'autoplay/ios', 'channel_home_live/web', 'dashboard/web'].every((t) => tw.tokens.includes(t)), tw.tokens.join());
  const before = tw.tokens.length;
  for (const s of ['native', 'channel_home_live', 'dashboard', 'mobile_feed', 'popout', 'site', 'mobile_web', 'tv', 'frontpage', 'embed']) tw.ads.add(s);
  tw.head++;
  const p = await tw.refresh();
  assert.match(last(p).uri, /\/autoplay\//);
  assert.ok(!tw.tokens.slice(before).some((t) => /^autoplay\//.test(t)), 'kein neues Token für die vorgewärmten Brücken');
});

// ---- Ad-Spoofing: noch einmal schauen, angekündigte Werbung, Reihenfolge ----

test('Ad-Spoofing: Twitch braucht einen Moment – noch einmal schauen statt Ersatz-Sitzung', async () => {
  const tw = fakeTwitch({ clearAfterSpoofMs: 15, timing: { spoofSettle: 40 } });
  await tw.start();
  await tw.refresh();
  tw.ads.add('native');
  tw.head++;
  const p = await tw.refresh();
  assert.equal(tw.tokens.length, 0, 'keine Ersatz-Sitzung');
  assert.match(last(p).uri, /\/native\//);
  assert.ok(tw.events.some((e) => e.event === 'ad-summary' && e.spoofed));
});

test('Angekündigte Werbung (nur ihre Markierung) wird gleich gemeldet', async () => {
  const tw = fakeTwitch({ init: { earlySpoof: true } });
  await tw.start();
  await tw.refresh();
  tw.tagsOnly.add('native');
  tw.adStart = T0 + (tw.head + 3) * 2000;  // beginnt erst hinter dem Live-Ende
  tw.head++;
  await tw.refresh();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(tw.spoofCalls.length, 1);
  // ohne die Einstellung nicht
  const tw2 = fakeTwitch();
  await tw2.start();
  await tw2.refresh();
  tw2.tagsOnly.add('native');
  tw2.adStart = T0 + (tw2.head + 3) * 2000;
  tw2.head++;
  await tw2.refresh();
  assert.equal(tw2.spoofCalls.length, 0);
});

test('Ad-Spoofing-Reihenfolge: mit TV-Anmeldung zuerst anonym, mit Web-Anmeldung zuerst angemeldet', async () => {
  for (const [client, firstAuth] of [[TV_CLIENT, undefined], ['kimne78kx3ncx6brgo4mv6wki5h1ko', 'OAuth t']]) {
    const tw = fakeTwitch({ failSpoof: true, init: { clientId: 'kimne78kx3ncx6brgo4mv6wki5h1ko' } });
    Object.assign(tw.testApi.viewer, { Authorization: 'OAuth t', 'Client-ID': client });
    await tw.start();
    await tw.refresh();
    tw.ads.add('native');
    tw.head++;
    await tw.refresh();
    assert.equal(tw.spoofCalls.length, 2, 'beide Wege versucht');
    assert.equal(tw.spoofCalls[0].headers.Authorization, firstAuth, client);
  }
});

test('Zusammenfassung am Ende jeder Werbepause', async () => {
  const tw = fakeTwitch();
  await tw.start();
  await tw.refresh();
  for (const s of ['native', ...ALL_HQ]) tw.ads.add(s);
  tw.head++;
  await tw.refresh();
  tw.ads.clear();
  for (let i = 0; i < 4; i++) {
    tw.head++;
    await tw.refresh();
  }
  const sum = tw.events.find((e) => e.event === 'ad-summary');
  assert.ok(sum, 'Zusammenfassung gemeldet');
  assert.ok(sum.sources.autoplay || sum.sources['picture-by-picture'], JSON.stringify(sum));
  assert.equal(sum.hold, 0);
});

// ---- dieselben Fälle mit den Einstellungen der App ----

const PROD_ALL = ['native', 'channel_home_live', 'dashboard', 'mobile_feed', 'popout', 'site', 'mobile_web', 'tv', 'frontpage', 'embed', 'thunderdome', 'autoplay', 'picture-by-picture'];

test('App-Einstellungen: Werbung überall → schwarzes Ersatzbild, nie die Werbung', async () => {
  const tw = fakeTwitch({ prod: true });
  await tw.start();
  await tw.refresh();
  for (const s of PROD_ALL) tw.ads.add(s);
  tw.head++;
  const p = await tw.refresh();
  assert.ok(holds(p) > 0);
  assert.ok(p.segs.every((s) => !s.ad || s.uri.startsWith('https://www.twitch.tv/__adblock_gx_hold.ts')));
});

test('App-Einstellungen: Ad-Spoofing wirkt, keine Ersatz-Sitzung', async () => {
  const tw = fakeTwitch({ prod: true, clearOnSpoof: true });
  await tw.start();
  await tw.refresh();
  tw.ads.add('native');
  tw.head++;
  const p = await tw.refresh();
  assert.match(last(p).uri, /\/native\//);
  assert.ok(!p.segs.some((s) => s.ad));
});

test('App-Einstellungen: Brücke sofort, nach 2 s volle Qualität', async () => {
  const tw = fakeTwitch({ prod: true, timing: { hqDwell: 30, proof: 0, prewarmDelay: 60_000 } });
  await tw.start();
  await tw.refresh();
  for (const s of PROD_ALL.filter((x) => x !== 'popout' && x !== 'autoplay')) tw.ads.add(s);
  tw.head++;
  assert.match(last(await tw.refresh()).uri, /\/autoplay\//, 'erst die Brücke');
  let p;
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 20));
    tw.head++;
    p = await tw.refresh();
  }
  assert.match(last(p).uri, /\/popout\//, 'dann volle Qualität');
  assert.equal(TWITCH_INIT.timing.hqDwell, 2000);
});

// ---- Phase 2 (12/2026): gehaltene Backups, Keepalive, MARKED_LIVE, Ad-Spoofing-Fixes, v2 httpproxy:// ----

test('Gehaltene Ersatz-Sitzungen (holdBackups): kein neues Token bei kurzer Start-Werbung, übernimmt sofort sobald frei', async () => {
  const tw = fakeTwitch({
    init: { holdBackups: true, freshIdentity: true, backupTypes: ['popout', 'autoplay'] },
    timing: { heldRecheck: 10, rotateAfterAd: 60_000, adCooldown: 60_000, lqAdCooldown: 60_000 },
  });
  await tw.start();
  await tw.refresh();
  for (const s of ['native', 'popout', 'autoplay']) tw.ads.add(s);
  tw.head++;
  const p1 = await tw.refresh();
  assert.ok(holds(p1) > 0, 'zuerst schwarzes Ersatzbild, weil überall Werbung läuft');
  const tokensAfterFirst = tw.tokenCalls.length;

  // Start-Werbung auf popout endet (Rest-Werbestücke stehen noch im oberen Fenster) – eigene Sitzung hat weiter Werbung
  tw.ads.delete('popout');
  tw.tailLive.add('popout');
  await new Promise((r) => setTimeout(r, 20));
  tw.head++;
  const p2 = await tw.refresh();
  assert.equal(holds({ segs: p2.segs.filter((s) => s.seq > last(p1).seq) }), 0, 'sofort kein schwarzes Bild mehr');
  assert.match(last(p2).uri, /\/popout\//, 'gehaltene popout-Sitzung übernimmt sofort');
  assert.ok(!p2.segs.some((s) => s.ad), 'alte Werbestücke der Backup-Sitzung wurden herausgeschnitten');
  assert.equal(tw.tokenCalls.length, tokensAfterFirst, 'kein neues Token angefordert (Sitzung wurde gehalten)');
});

test('Gehaltene Ersatz-Sitzung rotiert Geräte-ID erst nach rotateAfterAd', async () => {
  const tw = fakeTwitch({
    init: { holdBackups: true, freshIdentity: true, backupTypes: ['autoplay'] },
    timing: { heldRecheck: 5, rotateAfterAd: 30, lqAdCooldown: 5 },
  });
  await tw.start();
  await tw.refresh();
  tw.ads.add('native');
  tw.ads.add('autoplay');
  tw.head++;
  await tw.refresh();
  const firstDev = tw.tokenCalls.find((c) => c.type === 'autoplay').headers['X-Device-Id'];
  // Vor Ablauf von rotateAfterAd: bestehende Sitzung wird weiter abgefragt, kein neues Token
  await new Promise((r) => setTimeout(r, 10));
  tw.head++;
  await tw.refresh();
  assert.equal(tw.tokenCalls.filter((c) => c.type === 'autoplay').length, 1, 'vor rotateAfterAd noch kein neues Token');
  // Nach rotateAfterAd: Identität wird rotiert, danach öffnet der nächste Versuch ein neues Token
  await new Promise((r) => setTimeout(r, 35));
  tw.head++;
  await tw.refresh();
  await new Promise((r) => setTimeout(r, 10));
  tw.head++;
  await tw.refresh();
  const autoDevs = tw.tokenCalls.filter((c) => c.type === 'autoplay').map((c) => c.headers['X-Device-Id']);
  assert.ok(autoDevs.length >= 2, 'nach rotateAfterAd neues Token geholt');
  assert.notEqual(autoDevs[autoDevs.length - 1], firstDev, 'mit neuer Geräte-ID');
});

test('Rein markierte Live-Playlist (ohne Werbestücke) wird nie durch schwarzes Ersatzbild ersetzt', async () => {
  const tw = fakeTwitch({ init: { backupTypes: ['popout', 'autoplay'] } });
  tw.adDuration = 100_000; // Markierung sagt "läuft noch", aber alle Segmente sind live
  await tw.start();
  await tw.refresh();
  tw.tagsOnly.add('native');
  tw.ads.add('popout');
  tw.ads.add('autoplay');
  tw.head++;
  const p = await tw.refresh();
  assert.equal(holds(p), 0, 'kein schwarzes Ersatzbild über echten Live-Stücken');
  assert.match(last(p).uri, /\/native\//, 'eigene Live-Stücke laufen weiter');
  assert.doesNotMatch(p.text, /stitched-ad/, 'Werbe-Markierung entfernt');
});

test('Live-Rückkehr-Markierung (twitch-stream-source="live" nach stitched-ad) beendet Pause sofort', () => {
  const tw = fakeTwitch();
  const raw =
    '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:10\n' +
    '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="2026-12-11T00:10:00.000Z",DURATION=90.0\n' +
    '#EXT-X-DATERANGE:ID="source-1",CLASS="twitch-stream-source",START-DATE="2026-12-11T00:10:15.000Z",X-TV-TWITCH-STREAM-SOURCE="live"\n' +
    '#EXTINF:2.000,live\nhttps://video-edge.example/native/10.ts\n';
  assert.equal(tw.testApi.liveSourceAfterAd(raw), true);
});

test('Ad-Spoofing: liest X-TV-TWITCH-AD-AD-SESSION-ID, meldet bei JWT-viewer mit TV-Anmeldung beide Wege gleichzeitig und sendet pod_complete erst am Block-Ende', async () => {
  const tw = fakeTwitch({ init: { clientId: 'kimne78kx3ncx6brgo4mv6wki5h1ko' } });
  Object.assign(tw.testApi.viewer, { Authorization: 'OAuth tvtok', 'Client-ID': TV_CLIENT });
  const jwtPayload = Buffer.from(JSON.stringify({ viewer: '123456', session: 'sess-jwt', duration: 15 })).toString('base64url');
  const radToken = `eyJhbGciOiJIUzUxMiJ9.${jwtPayload}.sig`;
  const pl1 =
    '#EXTM3U\n' +
    `#EXT-X-DATERANGE:ID="stitched-ad-a1",CLASS="twitch-stitched-ad",DURATION=15.0,X-TV-TWITCH-AD-AD-SESSION-ID="ad-sess-42",X-TV-TWITCH-AD-RADS-TOKEN="${radToken}",X-TV-TWITCH-AD-ROLL-TYPE="MIDROLL",X-TV-TWITCH-AD-POD-POSITION="0",X-TV-TWITCH-AD-POD-LENGTH="2"\n`;
  const pl2 =
    '#EXTM3U\n' +
    `#EXT-X-DATERANGE:ID="stitched-ad-a2",CLASS="twitch-stitched-ad",DURATION=15.0,X-TV-TWITCH-AD-AD-SESSION-ID="ad-sess-42",X-TV-TWITCH-AD-RADS-TOKEN="${radToken}",X-TV-TWITCH-AD-ROLL-TYPE="MIDROLL",X-TV-TWITCH-AD-POD-POSITION="1",X-TV-TWITCH-AD-POD-LENGTH="2"\n`;
  const fakeCtx = { spoofedAdIds: new Set(), spoofedPods: new Map() };
  assert.equal(await tw.testApi.notifyAdComplete(pl1, fakeCtx), true);
  assert.equal(tw.spoofCalls.length, 2, 'TV-Anmeldung + JWT-viewer: angemeldet und anonym gleichzeitig');
  assert.deepEqual(tw.spoofCalls.map((c) => c.headers.Authorization).sort(), ['OAuth tvtok', undefined].sort());
  for (const call of tw.spoofCalls) {
    const ev1 = call.batch.map((x) => x.variables.input.eventName);
    assert.ok(!ev1.includes('video_ad_pod_complete'), 'bei Spot 1 von 2 noch kein pod_complete');
    const p1 = JSON.parse(call.batch[0].variables.input.eventPayload);
    assert.equal(p1.ad_session_id, 'ad-sess-42', 'X-TV-TWITCH-AD-AD-SESSION-ID übernommen');
  }

  assert.equal(await tw.testApi.notifyAdComplete(pl2, fakeCtx), true);
  assert.equal(tw.spoofCalls.length, 4);
  for (const call of tw.spoofCalls.slice(2)) {
    const ev2 = call.batch.map((x) => x.variables.input.eventName);
    assert.ok(ev2.includes('video_ad_pod_complete'), 'bei Spot 2 von 2 wird pod_complete gesendet');
  }
});

test('Ad-Spoofing: mit Web-Anmeldung und JWT-viewer weiter nacheinander, angemeldet zuerst', async () => {
  const tw = fakeTwitch({ init: { clientId: 'kimne78kx3ncx6brgo4mv6wki5h1ko' } });
  Object.assign(tw.testApi.viewer, { Authorization: 'OAuth webtok', 'Client-ID': 'kimne78kx3ncx6brgo4mv6wki5h1ko' });
  const jwtPayload = Buffer.from(JSON.stringify({ viewer: '123456' })).toString('base64url');
  const pl =
    '#EXTM3U\n' +
    `#EXT-X-DATERANGE:ID="stitched-ad-w1",CLASS="twitch-stitched-ad",DURATION=15.0,X-TV-TWITCH-AD-RADS-TOKEN="eyJhbGciOiJIUzUxMiJ9.${jwtPayload}.sig",X-TV-TWITCH-AD-POD-POSITION="0",X-TV-TWITCH-AD-POD-LENGTH="1"\n`;
  assert.equal(await tw.testApi.notifyAdComplete(pl, { spoofedAdIds: new Set(), spoofedPods: new Map() }), true);
  assert.equal(tw.spoofCalls.length, 1, 'erster Weg klappt: kein zweiter');
  assert.equal(tw.spoofCalls[0].headers.Authorization, 'OAuth webtok');
});

test('Nur markierte Ersatz-Sitzung zählt nicht als werbefrei: die eigene Sitzung in voller Qualität bleibt', async () => {
  const tw = fakeTwitch({ init: { backupTypes: ['popout', 'autoplay'] } });
  tw.adDuration = 100_000; // angekündigte bzw. laufende Werbung: Markierung im Fenster, alle Stücke live
  await tw.start();
  await tw.refresh();
  for (const s of ['native', 'popout', 'autoplay']) tw.tagsOnly.add(s);
  tw.head++;
  const p = await tw.refresh();
  assert.equal(holds(p), 0, 'kein schwarzes Bild');
  assert.match(last(p).uri, /\/native\//, 'keine 360p-Brücke mit derselben Markierung');
});

test('Ersatz-Sitzung mit Markierung einer schon beendeten Werbung ist sofort nutzbar', async () => {
  const tw = fakeTwitch({ init: { backupTypes: ['popout'] }, timing: { proof: 0 } });
  await tw.start();
  await tw.refresh();
  tw.adStart = T0 - 600_000; // Werbung lange vorbei, ihre Markierung steht noch im Fenster
  tw.tagsOnly.add('popout');
  tw.ads.add('native');
  tw.head++;
  const p = await tw.refresh();
  assert.equal(holds(p), 0);
  assert.match(last(p).uri, /\/popout\//, 'Markierung entfernt, popout übernimmt');
  assert.doesNotMatch(p.text, /stitched-ad/);
});

test('Wachhalten: nach langer Werbung erneuerte Sitzung wird wieder geöffnet, anderer Kanal hält an', async () => {
  const tw = fakeTwitch({
    init: { prewarm: true, keepalive: true, holdBackups: true, freshIdentity: true, backupTypes: ['autoplay', 'popout'] },
    timing: { prewarmDelay: 5, keepaliveInterval: 20, rotateAfterAd: 1, lqAdCooldown: 1, adCooldown: 1 },
  });
  await tw.start();
  await tw.refresh();
  tw.ads.add('autoplay');
  const autoplayTokens = () => tw.tokenCalls.filter((c) => c.type === 'autoplay');
  for (let i = 0; i < 8 && autoplayTokens().length < 2; i++) {
    await new Promise((r) => setTimeout(r, 15));
    tw.head++;
    await tw.refresh(); // der Player fragt weiter (Stream läuft)
  }
  const devs = autoplayTokens().map((c) => c.headers['X-Device-Id']);
  assert.ok(devs.length >= 2, 'nach dem Erneuern wieder geöffnet: ' + devs.length);
  assert.notEqual(devs[0], devs[1], 'mit neuer Geräte-ID');

  const ctxA = tw.testApi.contexts.get('live:streamer');
  assert.ok(ctxA.keepaliveTimer, 'läuft');
  await tw.refreshUrl('https://usher.ttvnw.net/api/channel/hls/other.m3u8?token=other&sig=x&supported_codecs=avc1');
  assert.equal(ctxA.keepaliveTimer, null, 'anderer Kanal: kein Wachhalten mehr für den alten');
  tw.head++;
  await tw.refresh();
  assert.ok(ctxA.keepaliveTimer, 'zurück auf dem Kanal: läuft wieder');
  for (const c of tw.testApi.contexts.values()) if (c.keepaliveTimer) clearTimeout(c.keepaliveTimer);
});

test('Modus „immer“ mit httpproxy://: ein fehlschlagender Proxy wird pausiert, die Playlist kommt direkt', async () => {
  const tw = fakeTwitch({ init: { proxyMode: 'always', proxyUrl: 'httpproxy://px.example:2023' } });
  const media = [];
  tw.setProxyFetch((req) => {
    if (req.url.startsWith('https://gql.twitch.tv/')) {
      return { ok: true, status: 200, body: JSON.stringify({ data: { streamPlaybackAccessToken: { value: 'proxy', signature: 'sig', authorization: { isForbidden: false } } } }) };
    }
    if (req.url.includes('usher.ttvnw.net/')) {
      return { ok: true, status: 200, body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3422999,RESOLUTION=1280x720,CODECS="avc1.4D401F,mp4a.40.2",FRAME-RATE=60.000\nhttps://video-weaver.example.hls.ttvnw.net/v1/playlist/proxy-720.m3u8\n' };
    }
    media.push(req.url);
    return { ok: false, status: 0, body: '', error: 'Proxy-Zeitlimit' };
  });
  await tw.start();
  const url = 'https://video-weaver.example.hls.ttvnw.net/v1/playlist/proxy-720.m3u8';
  const p1 = await tw.refreshUrl(url);
  assert.ok(p1.segs.length > 0, 'direkt geladen');
  tw.head++;
  const p2 = await tw.refreshUrl(url);
  assert.ok(p2.segs.length > 0);
  assert.equal(media.length, 1, 'pausierter Proxy wird nicht bei jedem Abruf wieder gefragt');
});

test('v2 HTTP-Proxy (httpproxy://): tunnelt GQL, Usher und jede Media-Playlist ohne Konto', async () => {
  const tw = fakeTwitch({
    init: { proxyMode: 'fallback', proxyUrl: 'httpproxy://px.example:2023', backupTypes: ['autoplay'] },
  });
  Object.assign(tw.testApi.viewer, { Authorization: 'OAuth geheim', 'Client-Integrity': 'int' });
  const proxied = [];
  tw.setProxyFetch((req) => {
    proxied.push(req);
    assert.equal(req.proxy, 'httpproxy://px.example:2023');
    assert.equal(req.headers.Authorization, undefined, 'kein Konto über den Proxy');
    if (req.url.startsWith('https://gql.twitch.tv/')) {
      return { ok: true, status: 200, body: JSON.stringify({ data: { streamPlaybackAccessToken: { value: 'proxy', signature: 'sig', authorization: { isForbidden: false } } } }) };
    }
    if (req.url.includes('usher.ttvnw.net/')) {
      return {
        ok: true,
        status: 200,
        body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3422999,RESOLUTION=1280x720,CODECS="avc1.4D401F,mp4a.40.2",FRAME-RATE=60.000\nhttps://eun11.playlist.ttvnw.net/v1/playlist/proxy-720.m3u8\n',
      };
    }
    if (req.url.includes('playlist.ttvnw.net/')) {
      return { ok: true, status: 200, body: tw.playlist('proxy') };
    }
    return { ok: false, status: 404, body: '', error: 'unexpected ' + req.url };
  });
  await tw.start();
  await tw.refresh();
  tw.ads.add('native');
  tw.ads.add('autoplay');
  tw.head++;
  const p = await tw.refresh();
  assert.equal(holds(p), 0, 'kein schwarzes Bild');
  assert.match(last(p).uri, /\/proxy\//, 'saubere Playlist vom v2-Proxy');
  assert.ok(proxied.some((r) => r.url.includes('gql.twitch.tv')), 'GQL über Proxy');
  assert.ok(proxied.some((r) => r.url.includes('usher.ttvnw.net')), 'Usher über Proxy');
  assert.ok(proxied.some((r) => r.url.includes('playlist.ttvnw.net')), 'Media-Playlist über Proxy');
});
