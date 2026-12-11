// Temporäre Messung (nur CI): Welche Ersatz-Typen und Proxys tragen gerade Werbung?
// Öffnet je Kanal eine Sitzung pro Player-Typ (anonym, eigene Geräte-ID) und schaut ~4 min alle 8 s in die
// Playlist. Zeichen je Blick: P/M = Pre-/Midroll am Live-Ende, A = Werbung am Live-Ende (Art unbekannt),
// a = Werbestücke nur weiter oben, m = nur Markierungen, . = werbefrei, x = Fehler.
import { TWITCH_INIT } from './twitch-init.mjs';

const CID = TWITCH_INIT.clientId;
const TV_CLIENT = 'ue6666qo983tsx6so1t0vnawi233wa';
const ANDROID_CLIENT = 'kd1unb4b3q4t58fwlpcbzcbnm76a8fp';
const LQ_BASE = ['autoplay', 'picture-by-picture'];
const PROXIES = ['https://eu.luminous.dev', 'https://eu2.luminous.dev', 'https://as.luminous.dev', 'https://lb-as.cdn-perfprod.com'];
const QUERY = 'query PlaybackAccessToken_Template($login: String!, $isLive: Boolean!, $vodID: ID!, $isVod: Boolean!, $playerType: String!, $platform: String!) {  streamPlaybackAccessToken(channelName: $login, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) {    value    signature   authorization { isForbidden forbiddenReasonCode }   __typename  }  videoPlaybackAccessToken(id: $vodID, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isVod) {    value    signature   __typename  }}';
const AD_TEXT = /stitched-ad|X-TV-TWITCH-AD|\/adsquared\/|SCTE35-OUT|EXT-X-CUE-OUT|CLASS="twitch-(?:stitched-)?ad(?:-|")|"MIDROLL"/i;
const ROUNDS = Number(process.env.ROUNDS || 30), EVERY = 8000;

function parseType(type) {
  if (type === 'tv') return { playerType: 'site', platform: 'web', clientId: TV_CLIENT };
  const at = type.indexOf('@');
  if (at > 0) {
    const pt = type.slice(0, at), pl = type.slice(at + 1);
    return { playerType: pt, platform: pl, clientId: pt === 'site' && pl === 'android' ? ANDROID_CLIENT : CID };
  }
  return { playerType: type, platform: type === 'autoplay' ? 'android' : type === 'picture-by-picture' ? 'ios' : 'web', clientId: CID };
}
const hex = (n) => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(url, init = {}, ms = 6000) {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
  return { status: r.status, text: await r.text() };
}
async function gql(body, cid) {
  const dev = hex(32);
  const r = await get('https://gql.twitch.tv/gql', { method: 'POST', headers: { 'Client-ID': cid, 'Device-ID': dev, 'X-Device-Id': dev, 'Client-Session-Id': hex(16), 'Content-Type': 'text/plain;charset=UTF-8' }, body: JSON.stringify(body) });
  return JSON.parse(r.text);
}
function variants(master, base) {
  const out = [], lines = master.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
    const res = (lines[i].match(/RESOLUTION=(\d+)x(\d+)/) || [])[2];
    const uri = lines.slice(i + 1).find((l) => l && !l.startsWith('#'));
    if (uri) out.push({ h: Number(res) || 0, uri: new URL(uri.trim(), base).href });
  }
  return out;
}
function classify(text) {
  if (!text.startsWith('#EXTM3U')) return 'x';
  const lines = text.split('\n');
  const segs = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (l.startsWith('#EXTINF:')) {
      const t = l.slice(l.indexOf(',') + 1).trim();
      const uri = lines.slice(i + 1).find((x) => x && !x.startsWith('#')) || '';
      segs.push((t !== '' && t !== 'live') || /stitched|\/adsquared\/|amazon-adsystem/i.test(uri));
    }
  }
  const any = AD_TEXT.test(text) || lines.some((l) => /X-TV-TWITCH-STREAM-SOURCE="(?!live")/.test(l));
  if (segs.length && segs[segs.length - 1]) {
    if (/ROLL-TYPE="PREROLL"|"PREROLL"/i.test(text)) return 'P';
    if (/ROLL-TYPE="MIDROLL"|"MIDROLL"/i.test(text)) return 'M';
    return 'A';
  }
  if (segs.some(Boolean)) return 'a';
  return any ? 'm' : '.';
}
async function topLogins() {
  const q = (lang) => `query{streams(first:3${lang ? `, options:{broadcasterLanguages:[${lang}]}` : ''}){edges{node{broadcaster{login} viewersCount}}}}`;
  const out = [];
  for (const lang of ['DE', 'EN']) {
    const j = await gql({ query: q(lang) }, CID);
    (j.data?.streams?.edges || []).slice(0, 2).forEach((e) => out.push(`${e.node.broadcaster.login}`));
  }
  return out;
}
async function openSession(login, type) {
  const pt = parseType(type);
  const variables = { isLive: true, login, isVod: false, vodID: '', playerType: pt.playerType, platform: pt.platform };
  const j = await gql({ operationName: 'PlaybackAccessToken_Template', query: QUERY, variables }, pt.clientId);
  const t = j.data?.streamPlaybackAccessToken;
  if (!t) throw new Error('kein Token ' + JSON.stringify(j.errors || j).slice(0, 80));
  if (t.authorization?.isForbidden) throw new Error('forbidden ' + t.authorization.forbiddenReasonCode);
  const u = new URL(`https://usher.ttvnw.net/api/channel/hls/${login}.m3u8`);
  Object.entries({ sig: t.signature, token: t.value, allow_source: 'true', fast_bread: 'true', p: String(Math.floor(Math.random() * 1e7)), player_backend: 'mediaplayer', playlist_include_framerate: 'true', reassignments_supported: 'true', supported_codecs: 'h264', platform: pt.platform, player_type: pt.playerType }).forEach(([k, v]) => u.searchParams.set(k, v));
  const m = await get(u.href);
  if (m.status !== 200) throw new Error('usher ' + m.status);
  const vs = variants(m.text, u.href).sort((a, b) => a.h - b.h);
  return { url: vs[0].uri, maxH: vs[vs.length - 1].h };
}
async function openProxy(login, base) {
  const u = new URL(base + '/live/' + encodeURIComponent(login));
  ['allow_source', 'allow_audio_only', 'fast_bread'].forEach((k) => u.searchParams.set(k, 'true'));
  const m = await get(u.href, {}, 8000);
  if (m.status !== 200 || !m.text.startsWith('#EXTM3U')) throw new Error('HTTP ' + m.status + ' ' + m.text.slice(0, 60).replace(/\s+/g, ' '));
  const vs = variants(m.text, u.href).sort((a, b) => a.h - b.h);
  if (!vs.length) throw new Error('keine Varianten');
  const host = new URL(vs[0].uri).hostname;
  const info = (m.text.split('\n').find((l) => l.startsWith('#EXT-X-TWITCH-INFO')) || '');
  const pick = (k) => (info.match(new RegExp(k + '="([^"]*)"')) || [])[1] || '?';
  return { url: vs[0].uri, maxH: vs[vs.length - 1].h, host: `${host} Land=${pick('USER-COUNTRY')} Cluster=${pick('CLUSTER')}` };
}

const logins = process.argv.slice(2).length ? process.argv.slice(2) : await topLogins();
console.log('Kanäle:', logins.join(', '));
const types = ['site', ...TWITCH_INIT.backupTypes];
const rows = [];
await Promise.all(logins.flatMap((login) => [
  ...types.map(async (type) => {
    const row = { login, name: type, line: '', note: '' };
    rows.push(row);
    try { Object.assign(row, await openSession(login, type)); } catch (e) { row.note = String(e.message || e); }
  }),
  ...PROXIES.map(async (base) => {
    const row = { login, name: 'proxy ' + new URL(base).hostname, line: '', note: '' };
    rows.push(row);
    const t0 = Date.now();
    try { const r = await openProxy(login, base); Object.assign(row, r); row.note = `${Date.now() - t0} ms, ${r.host}`; } catch (e) { row.note = `${Date.now() - t0} ms ${e.message || e}`; }
  }),
]));
for (let round = 0; round < ROUNDS; round++) {
  const t = Date.now();
  await Promise.all(rows.map(async (row) => {
    if (!row.url) return;
    try { row.line += classify((await get(row.url)).text); } catch { row.line += 'x'; }
  }));
  await sleep(Math.max(0, EVERY - (Date.now() - t)));
}
rows.sort((a, b) => a.login.localeCompare(b.login));
for (const login of logins) {
  console.log(`\n== ${login}`);
  rows.filter((r) => r.login === login).forEach((r) => console.log(`${r.name.padEnd(30)} ${String(r.maxH || '').padStart(5)}p  ${r.line.padEnd(ROUNDS)}  ${r.note}`));
}
