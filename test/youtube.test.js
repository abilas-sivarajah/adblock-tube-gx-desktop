import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toVideo } from '../src/main/youtube.js';

test('LockupView (ähnliche Videos) wird zu einem Video', () => {
  const v = toVideo({
    type: 'LockupView',
    content_type: 'VIDEO',
    content_id: 'C6Vwl8bD33s',
    content_image: { image: [{ url: 'https://i.ytimg.com/a.jpg', width: 168 }, { url: 'https://i.ytimg.com/b.jpg', width: 336 }], overlays: [{ badges: [{ text: '1:01:35' }] }] },
    metadata: { title: { text: 'Together Forever' }, metadata: { metadata_rows: [{ metadata_parts: [{ text: { text: 'Jacob' } }] }, { metadata_parts: [{ text: { text: '400.610 Aufrufe' } }, { text: { text: 'vor 11 Jahren' } }] }] } },
  });
  assert.equal(v.id, 'C6Vwl8bD33s');
  assert.equal(v.title, 'Together Forever');
  assert.equal(v.channelName, 'Jacob');
  assert.equal(v.durationSec, 3695);
  assert.equal(v.thumbnail, 'https://i.ytimg.com/b.jpg');
  assert.equal(v.viewsText, '400.610 Aufrufe');
  assert.equal(v.publishedText, 'vor 11 Jahren');
});

test('Playlists und Mixe sind keine Videos', () => {
  assert.equal(toVideo({ type: 'LockupView', content_type: 'PLAYLIST', content_id: 'RDxyz' }), null);
  assert.equal(toVideo({ type: 'Shelf' }), null);
  assert.equal(toVideo(null), null);
});

test('Suchergebnis-Video', () => {
  const v = toVideo({ type: 'Video', video_id: 'dQw4w9WgXcQ', title: { text: 'Rick' }, author: { name: 'Rick Astley' }, duration: { seconds: 213 }, short_view_count: { text: '1,8 Mrd. Aufrufe' }, published: { text: 'vor 16 Jahren' }, thumbnails: [{ url: '//i.ytimg.com/x.jpg', width: 720 }] });
  assert.equal(v.durationSec, 213);
  assert.equal(v.thumbnail, 'https://i.ytimg.com/x.jpg');
  assert.equal(v.channelName, 'Rick Astley');
});

test('Online: Suche und Stream (nur mit GXTUBE_ONLINE_TESTS=1)', { skip: !process.env.GXTUBE_ONLINE_TESTS }, async () => {
  const yt = await import('../src/main/youtube.js');
  const res = await yt.search('Rick Astley Never Gonna Give You Up');
  assert.ok(res.items.some((i) => i.kind === 'video'));
  const s = await yt.stream('dQw4w9WgXcQ');
  assert.equal(s.kind, 'dash');
  assert.match(s.manifest, /<MPD/);
});

test('Online: Gelöschtes Video – zwei Anfragen reichen, Grund auf Deutsch', { skip: !process.env.GXTUBE_ONLINE_TESTS }, async () => {
  const yt = await import('../src/main/youtube.js');
  const err = await yt.stream('aaaaaaaaaaa').catch((e) => e);
  assert.equal(err.unavailable, true);
  assert.equal(err.reasons.length, 2);
  assert.match(err.message, /nicht verfügbar/);
});

test('Clients, die mitten im Video abgelehnt wurden, kommen ans Ende', async () => {
  const yt = await import('../src/main/youtube.js');
  const first = yt.STREAM_CLIENTS[0];
  assert.equal(yt.preferredClients()[0], first);
  yt.reportClientFailure(first);
  const order = yt.preferredClients();
  assert.equal(order.at(-1), first);
  assert.equal(order.length, yt.STREAM_CLIENTS.length);
  assert.ok(!yt.preferredClients([yt.STREAM_CLIENTS[1]]).includes(yt.STREAM_CLIENTS[1]));
});

test('ytcfg der YouTube-Startseite: angemeldet, Besucher- und DataSync-ID', async () => {
  const { parseYtcfg } = await import('../src/main/youtube.js');
  const html = '<script>ytcfg.set({"LOGGED_IN":true,"VISITOR_DATA":"CgtBQkNkZWYxMjM0NSi\\u003d","DATASYNC_ID":"10987654321||","X":"a\\"b"});</script>';
  assert.deepEqual(parseYtcfg(html), { loggedIn: true, visitorData: 'CgtBQkNkZWYxMjM0NSi=', dataSyncId: '10987654321||' });
  assert.deepEqual(parseYtcfg('{"LOGGED_IN":false}'), { loggedIn: false, visitorData: null, dataSyncId: null });
  assert.deepEqual(parseYtcfg('<html>Einwilligung</html>'), { loggedIn: null, visitorData: null, dataSyncId: null });
});

test('Mit Google-Konto gibt es weitere Clients zum Ausweichen', async () => {
  const yt = await import('../src/main/youtube.js');
  let loggedIn = false;
  yt.configure({ account: { loggedIn: () => loggedIn, cookieHeader: async () => null, fetch: globalThis.fetch } });
  const all = [...yt.STREAM_CLIENTS, ...yt.SABR_CLIENTS.map((c) => 'SABR ' + c)];
  assert.equal(yt.clientsLeft(yt.STREAM_CLIENTS), yt.SABR_CLIENTS.length, 'SABR bleibt als Ausweg');
  assert.equal(yt.clientsLeft(all), 0);
  loggedIn = true;
  const sabr = yt.ACCOUNT_SABR_CLIENTS.map((c) => 'Konto SABR ' + c);
  assert.equal(yt.clientsLeft(all), yt.ACCOUNT_CLIENTS.length + sabr.length, 'Konto-Clients und SABR mit Konto');
  assert.equal(yt.clientsLeft([...all, ...yt.ACCOUNT_CLIENTS.map((c) => 'Konto ' + c)]), sabr.length);
  assert.equal(yt.clientsLeft([...all, ...yt.ACCOUNT_CLIENTS.map((c) => 'Konto ' + c), sabr[0]]), sabr.length - 1, 'scheitert ein SABR-Weg, bleibt der andere');
  assert.equal(yt.clientsLeft([...all, ...yt.ACCOUNT_CLIENTS.map((c) => 'Konto ' + c), ...sabr]), 0);
  yt.configure({ account: null });
});

test('Notlösung: höchste Qualität gewinnt, bei Gleichstand DASH', async () => {
  const { bestCandidate } = await import('../src/main/youtube.js');
  assert.equal(bestCandidate([]), null);
  const file = { kind: 'progressive', maxHeight: 360, client: 'MWEB' };
  const dash360 = { kind: 'dash', maxHeight: 360, client: 'IOS' };
  const dash720 = { kind: 'dash', maxHeight: 720, client: 'Konto TV' };
  assert.equal(bestCandidate([file, dash360]), dash360);
  assert.equal(bestCandidate([file, dash720, dash360]), dash720);
});

test('Zuletzt erfolgreicher Client kommt zuerst (nur wenn vorhanden)', async () => {
  const { withLastGoodFirst, STREAM_CLIENTS } = await import('../src/main/youtube.js');
  assert.deepEqual(withLastGoodFirst(STREAM_CLIENTS, 'Test '), STREAM_CLIENTS);
});

test('Kanal-ID aus ähnlichen Videos (LockupView) und Suchergebnissen', async () => {
  const { toVideo } = await import('../src/main/youtube.js');
  const lockup = toVideo({
    type: 'LockupView',
    content_type: 'VIDEO',
    content_id: 'PXC_PYeB6F8',
    content_image: { image: [{ url: 'https://i.ytimg.com/a.jpg', width: 1 }] },
    metadata: {
      title: { text: 'Angels On My Side' },
      image: { renderer_context: { command_context: { on_tap: { payload: { browseId: 'UCuAXFkgsw1L7xaCfnd5JJOw' } } } } },
      metadata: { metadata_rows: [{ metadata_parts: [{ text: { text: '109.546 Aufrufe' } }, { text: { text: 'vor 3 Monaten' } }] }] },
    },
  });
  assert.equal(lockup.channelId, 'UCuAXFkgsw1L7xaCfnd5JJOw');
  assert.equal(lockup.channelName, '', 'Aufrufe sind kein Kanalname');
  assert.equal(lockup.viewsText, '109.546 Aufrufe');
  const video = toVideo({ type: 'Video', video_id: 'dQw4w9WgXcQ', title: { text: 'Rick' }, author: { name: 'Rick Astley', id: 'UCuAXFkgsw1L7xaCfnd5JJOw' }, duration: { seconds: 213 } });
  assert.equal(video.channelId, 'UCuAXFkgsw1L7xaCfnd5JJOw');
  assert.equal(toVideo({ type: 'Video', video_id: 'dQw4w9WgXcQ', author: { name: 'X', id: 'N/A' } }).channelId, null);
});

test('Abo-Feed (RSS) wird gelesen, Shorts erkannt', async () => {
  const { parseFeed } = await import('../src/main/youtube.js');
  const xml = `<feed><entry><id>yt:video:E_MGy41IYVw</id><yt:videoId>E_MGy41IYVw</yt:videoId><yt:channelId>UCuAXFkgsw1L7xaCfnd5JJOw</yt:channelId>
    <title>Kurz &amp; gut</title><link rel="alternate" href="https://www.youtube.com/shorts/E_MGy41IYVw"/><author><name>Rick Astley</name></author>
    <published>2026-09-20T08:52:27+00:00</published><media:statistics views="1234"/></entry>
    <entry><yt:videoId>dQw4w9WgXcQ</yt:videoId><title>Never Gonna Give You Up</title><link rel="alternate" href="https://www.youtube.com/watch?v=dQw4w9WgXcQ"/>
    <author><name>Rick Astley</name></author><published>2009-10-25T06:57:33+00:00</published></entry><entry><yt:videoId>kaputt</yt:videoId></entry></feed>`;
  const list = parseFeed(xml, { id: 'UCuAXFkgsw1L7xaCfnd5JJOw', name: 'Rick' });
  assert.equal(list.length, 2);
  assert.equal(list[0].title, 'Kurz & gut');
  assert.equal(list[0].isShort, true);
  assert.equal(list[0].viewsText, '1.234 Aufrufe');
  assert.equal(list[1].isShort, false);
  assert.equal(list[1].channelId, 'UCuAXFkgsw1L7xaCfnd5JJOw');
  assert.ok(list[0].publishedAt > list[1].publishedAt);
});

test('Immer der Originalton: Original-Spur wird erkannt', async () => {
  const { originalAudioTrack } = await import('../src/main/youtube.js');
  const a = (id, extra = {}) => ({ has_audio: true, has_video: false, audio_track: { id, display_name: extra.name ?? id, audio_is_default: Boolean(extra.def) }, is_original: extra.orig ?? false, is_dubbed: extra.dub ?? false, is_auto_dubbed: extra.auto ?? false });
  // Markiert: Deutsch ist Original, Englisch KI-synchronisiert und Standard
  assert.equal(originalAudioTrack([a('en.3', { auto: true, def: true }), a('de.4', { orig: true })]), 'de.4');
  // Keine Markierung (alle "original"), aber der Name verrät es
  assert.equal(originalAudioTrack([a('en.3', { orig: true, def: true, name: 'Englisch' }), a('de.4', { orig: true, name: 'Deutsch (original)' })]), 'de.4');
  // Nur eine Spur: nichts aussortieren
  assert.equal(originalAudioTrack([a('de.4', { orig: true }), a('de.4', { orig: true })]), null);
  assert.equal(originalAudioTrack([{ has_audio: true, has_video: false }]), null);
});

test('Tonspur-Menü: Original zuerst und markiert, Synchronfassungen wählbar, DRC nicht doppelt', async () => {
  const { audioTracksOf } = await import('../src/main/youtube.js');
  const a = (id, extra = {}) => ({ has_audio: true, has_video: false, language: id.split('.')[0], is_drc: Boolean(extra.drc), audio_track: { id, display_name: extra.name ?? id, audio_is_default: Boolean(extra.def) }, is_original: extra.orig ?? false, is_auto_dubbed: extra.auto ?? false });
  const tracks = audioTracksOf([a('en.3', { auto: true, def: true, name: 'Englisch (automatisch synchronisiert)' }), a('de.4', { orig: true, name: 'Deutsch (Original)' }), a('de.4', { orig: true, drc: true }), a('fr.3', { auto: true, name: 'Französisch' })]);
  assert.deepEqual(tracks.map((t) => [t.id, t.original]), [['de.4', true], ['en.3', false], ['fr.3', false]]);
  assert.equal(tracks[0].label, 'Deutsch (Original)');
  assert.equal(tracks[1].lang, 'en');
  assert.deepEqual(audioTracksOf([a('de.4', { orig: true })]), [], 'nur eine Spur: kein Menü');
});

test('Ungefähres Datum aus "vor 3 Tagen" für den Abo-Feed', async () => {
  const { approxPublished } = await import('../src/main/youtube.js');
  const now = Date.parse('2026-10-22T12:00:00Z');
  assert.equal(approxPublished('vor 3 Tagen', now), now - 3 * 864e5);
  assert.equal(approxPublished('Gestreamt vor 2 Stunden', now), now - 2 * 36e5);
  assert.equal(approxPublished('1 year ago', now), now - 31536e6);
  assert.equal(approxPublished('', now), 0);
});

test('Player-Anfragen verlangen die Wiedergabe ohne Werbung (sonst erzwungene Wartezeit)', async () => {
  const { noAdFetch } = await import('../src/main/youtube.js');
  const sent = [];
  const f = noAdFetch(async (input, init) => sent.push(init.body && String(init.body)));
  const url = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false&alt=json';
  await f(url, { body: JSON.stringify({ videoId: 'x', playbackContext: { contentPlaybackContext: { signatureTimestamp: 5 }, reloadPlaybackContext: { a: 1 } } }) });
  assert.deepEqual(JSON.parse(sent[0]), { videoId: 'x', playbackContext: { contentPlaybackContext: { signatureTimestamp: 5, isInlinePlaybackNoAd: true }, reloadPlaybackContext: { a: 1 } } });
  await f(url, { body: JSON.stringify({ videoId: 'x' }) });
  assert.equal(JSON.parse(sent[1]).playbackContext.contentPlaybackContext.isInlinePlaybackNoAd, true);
  // alles andere bleibt, wie es ist
  await f('https://www.youtube.com/youtubei/v1/next', { body: '{"videoId":"x"}' });
  await f(url, { body: 'kein JSON' });
  await f('https://www.youtube.com/youtubei/v1/player/heartbeat', { body: '{"videoId":"x"}' });
  assert.deepEqual(sent.slice(2), ['{"videoId":"x"}', 'kein JSON', '{"videoId":"x"}']);
});

test('Fernseher-Client meldet sich wie ein Samsung-Fernseher', async () => {
  const { tvFetch, TV_SAMSUNG } = await import('../src/main/youtube.js');
  const calls = [];
  const f = tvFetch(async (input, init) => {
    calls.push({ input, init });
    return new Response('{}');
  });
  const headers = new Headers({ 'User-Agent': 'Electron', 'X-Youtube-Client-Version': '7.1' });
  const tv = JSON.stringify({ videoId: 'x', context: { client: { clientName: 'TVHTML5', clientVersion: '7.1', browserName: 'Chrome' } } });
  await f(new Request('https://www.youtube.com/youtubei/v1/player'), { method: 'POST', body: tv, headers });
  const sent = JSON.parse(calls[0].init.body).context.client;
  assert.equal(sent.clientVersion, TV_SAMSUNG.version);
  assert.equal(sent.deviceMake, 'Samsung');
  assert.equal(sent.osName, 'Tizen');
  assert.equal(sent.browserName, undefined);
  assert.equal(calls[0].init.headers.get('User-Agent'), TV_SAMSUNG.userAgent);
  assert.equal(calls[0].init.headers.get('X-Youtube-Client-Version'), TV_SAMSUNG.version);
  // Andere Clients und andere Adressen bleiben unverändert
  const web = JSON.stringify({ context: { client: { clientName: 'WEB', clientVersion: '2.1' } } });
  await f('https://www.youtube.com/youtubei/v1/player', { body: web });
  assert.equal(calls[1].init.body, web);
  await f('https://rr1---sn.googlevideo.com/videoplayback', { body: tv });
  assert.equal(calls[2].init.body, tv);
});

test('Abo-Feed: Sonderzeichen im Titel (auch hexadezimal) werden lesbar', async () => {
  const { parseFeed } = await import('../src/main/youtube.js');
  const xml = '<feed><entry><yt:videoId>dQw4w9WgXcQ</yt:videoId><title>Rock &#x26; Roll &amp; mehr &#39;live&#39;</title><published>2026-01-01T00:00:00Z</published></entry></feed>';
  const [v] = parseFeed(xml, { id: 'UCuAXFkgsw1L7xaCfnd5JJOw', name: 'Rick' });
  assert.equal(v.title, "Rock & Roll & mehr 'live'");
});

// Seit Ende 2026 kürzt YouTube die Kacheln – die Texte hier sind so gekommen
const tile = (rows, badges = [], extra = {}) =>
  toVideo({
    type: 'LockupView',
    content_type: 'VIDEO',
    content_id: 'dQw4w9WgXcQ',
    metadata: { title: { text: 'Titel' }, metadata: { metadata_rows: rows.map((r) => ({ metadata_parts: r.map((t) => ({ text: { text: t } })) })) } },
    content_image: { overlays: [{ badges: badges.map((t) => ({ text: t })) }] },
    ...extra,
  });

test('Aufrufe ohne das Wort „Aufrufe“ und kurze Zeiten', () => {
  const v = tile([['Kanal'], ['1,3 Mio.', 'vor 7 Std.']], ['12:34']);
  assert.equal(v.channelName, 'Kanal');
  assert.equal(v.viewsText, '1,3 Mio. Aufrufe');
  assert.equal(v.publishedText, 'vor 7 Std.');
  assert.equal(tile([['Kanal'], ['258.684', 'vor 1 Tag']]).viewsText, '258.684 Aufrufe');
  assert.equal(tile([['Kanal'], ['1', 'vor 2 Min.']]).viewsText, '1 Aufruf');
  assert.equal(tile([['Kanal'], ['8,4 Mio. Aufrufe', 'vor 2 Jahren']]).viewsText, '8,4 Mio. Aufrufe');
});

test('Kanalseite: Die Zahl ist kein Kanalname – ein Kanal, der wie eine Zahl heißt, schon', () => {
  assert.equal(tile([['1591', 'vor 2 Min.']]).channelName, '');
  const v = tile([['1337'], ['49', 'vor 3 Tagen']]);
  assert.equal(v.channelName, '1337');
  assert.equal(v.viewsText, '49 Aufrufe');
});

test('Geplanter Livestream: Startzeit statt Aufrufen', () => {
  const v = tile([['tagesschau'], ['5 warten', 'Geplant für: 30.12.26, 19:00']], ['Anstehend']);
  assert.equal(v.isUpcoming, true);
  assert.equal(v.isLive, false);
  assert.equal(v.viewsText, '');
  assert.equal(v.publishedText, 'Geplant für 30.12.26, 19:00');
  assert.equal(v.publishedAt, new Date(2026, 11, 30, 19, 0).getTime());
  const search = toVideo({ type: 'Video', video_id: 'dQw4w9WgXcQ', author: { name: 'X' }, is_upcoming: true, upcoming: new Date(2027, 0, 4, 7, 0) });
  assert.equal(search.isUpcoming, true);
  assert.equal(search.publishedText, 'Geplant für 04.01.27, 07:00');
  assert.equal('isUpcoming' in tile([['Kanal'], ['49', 'vor 3 Tagen']]), false);
});

test('Shorts: Aufrufe aus der neuen Stelle', async () => {
  const { withOldTexts } = await import('../src/main/youtube.js');
  const body = (overlay) => JSON.stringify({ contents: [{ shortsLockupViewModel: { overlayMetadata: overlay } }] });
  const row = { secondRow: { metadataParts: [{ text: { content: '62.532 Aufrufe' } }, { text: { content: 'vor 5 Std.' } }] } };
  const got = JSON.parse(withOldTexts(body(row))).contents[0].shortsLockupViewModel.overlayMetadata;
  assert.equal(got.secondaryText.content, '62.532 Aufrufe · vor 5 Std.');
  const old = body({ ...row, secondaryText: { content: 'alt' } });
  assert.equal(JSON.parse(withOldTexts(old)).contents[0].shortsLockupViewModel.overlayMetadata.secondaryText.content, 'alt');
  assert.equal(withOldTexts('{"kein":"Short"}'), '{"kein":"Short"}');
});

test('Kurze Zeitangaben zählen für die Sortierung', async () => {
  const { approxPublished, feedOrder } = await import('../src/main/youtube.js');
  const now = Date.UTC(2026, 11, 30);
  assert.equal(approxPublished('vor 7 Std.', now), now - 7 * 36e5);
  assert.equal(approxPublished('vor 2 Min.', now), now - 2 * 6e4);
  assert.equal(approxPublished('vor 3 Mon.', now), now - 3 * 2592e6);
  assert.equal(approxPublished('vor 5 Monaten gestreamt', now), now - 5 * 2592e6);
  assert.equal(approxPublished('3 yr ago', now), now - 3 * 31536e6);
  // Abo-Feed: live nach oben, ein Stream in ferner Zukunft nicht
  const list = [{ n: 'alt', publishedAt: now - 9e8 }, { n: 'fern', isUpcoming: true, publishedAt: now + 9e8 }, { n: 'live', isLive: true, publishedAt: 0 }, { n: 'neu', publishedAt: now - 1e6 }];
  assert.deepEqual(list.sort((a, b) => feedOrder(b, now) - feedOrder(a, now)).map((v) => v.n), ['live', 'neu', 'alt', 'fern']);
});

test('Kanalkopf: Abonnenten und Videos in einem Text, nur durch Symbole getrennt', async () => {
  const { withOldTexts } = await import('../src/main/youtube.js');
  const icon = (name) => ({ sources: [{ customImageSource: { youtubeIconSource: { clientResource: { icon: name } } } }] });
  const parts = (content, cut) => {
    const part = { text: { content, attachmentRuns: cut == null ? undefined : [{ startIndex: cut, length: 0, element: { image: icon('YTICON_OUTLINE_VIDEO_S24') } }] }, leadingIcon: { ytIcon: icon('YTICON_OUTLINE_PERSON2_S24') } };
    const body = JSON.stringify({ header: { pageHeaderViewModel: { metadata: { contentMetadataViewModel: { metadataRows: [{ metadataParts: [{ text: { content: '@tagesschau' } }, part] }] } } } } });
    return JSON.parse(withOldTexts(body)).header.pageHeaderViewModel.metadata.contentMetadataViewModel.metadataRows[0].metadataParts.map((p) => p.text.content);
  };
  assert.deepEqual(parts('2,31 Mio.38.618', 9), ['@tagesschau', '2,31 Mio. Abonnenten', '38.618 Videos']);
  assert.deepEqual(parts('11', 1), ['@tagesschau', '1 Abonnent', '1 Video']);
  assert.deepEqual(parts('2,31 Mio. Abonnenten'), ['@tagesschau', '2,31 Mio. Abonnenten']);
});
