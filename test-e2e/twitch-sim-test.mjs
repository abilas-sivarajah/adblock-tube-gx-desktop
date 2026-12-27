// Werbepausen im echten Programm, ohne Internet: Twitch ist nachgebaut (Token, usher, Playlists, Stücke), der Werbeblocker,
// Shaka und die Oberfläche sind echt. Geprüft wird, was der Zuschauer sieht und hört – jede Quelle hat ihre Farbe:
//   grün = eigene Sitzung · türkis = Ersatz-Sitzung · blau = Aufzeichnung · rot = Werbung · schwarz = Ersatzbild
// Rot darf nie zu sehen (Einblendung deckt es ganz ab) und nie zu hören sein (stumm).
//
//   npm run test:twitch-sim                      alles (Linux ohne Bildschirm: xvfb-run -a npm run test:twitch-sim)
//   SIM_VERBOSE=1                                zeigt jeden Wechsel von Bild und Einblendung
//   SIM_FORMAT=mp4 SIM_CASES=verdeckt npm run …  nur ein Format (ts | mp4) bzw. einzelne Fälle
//   SIM_MEDIA=/pfad                               Testvideos dort anlegen und beim nächsten Mal wieder verwenden
//
// Braucht ffmpeg (libx264). Bilder der Einblendungen landen in test-e2e/out/.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'test-e2e/out');
fs.mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ Videostücke

const COLORS = { live: '0x00a000', backup: '0x00a0a0', archive: '0x0000c0', ad: '0xc00000' };
const LENGTH = 400; // Sekunden Material je Quelle (Zeitstempel laufen durch)

function makeMedia(dir) {
  for (const [name, color] of Object.entries(COLORS)) {
    const seg = name === 'archive' ? 10 : 2;
    for (const format of ['ts', 'mp4']) {
      const base = path.join(dir, `${name}-${format}`);
      fs.mkdirSync(base);
      execFileSync('ffmpeg', [
        '-v', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=320x180:r=30:d=${LENGTH}`, '-f', 'lavfi', '-i', `sine=f=440:r=48000:d=${LENGTH}`,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-profile:v', 'main', '-pix_fmt', 'yuv420p', '-g', '60', '-keyint_min', '60', '-sc_threshold', '0', '-c:a', 'aac', '-b:a', '64k',
        '-f', 'hls', '-hls_time', String(seg), '-hls_list_size', '0', '-hls_segment_type', format === 'mp4' ? 'fmp4' : 'mpegts',
        ...(format === 'mp4' ? ['-hls_fmp4_init_filename', 'init.mp4'] : []), '-hls_segment_filename', path.join(base, `%d.${format}`), path.join(base, 'x.m3u8'),
      ]);
    }
  }
}

// ------------------------------------------------------------------ Im Fenster: nachgebautes Twitch

/** Läuft vor dem Werbeblocker und beantwortet alle Twitch-Adressen selbst. */
function installFakeTwitch() {
  const real = window.fetch.bind(window);
  const sim = (window.__sim = { format: 'ts', t0: Date.now() - 60_000, from: 0, until: 0, who: 'none', later: 0, laterFor: 0, archive: true, archiveLag: 3000, deadProxies: false, line: [] });
  const SEG = 2000;
  const WINDOW = 15; // Stücke in der Playlist, wie bei Twitch (rund 30 s)
  const text = (body, status = 200) => new Response(body, { status, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
  const iso = (ms) => new Date(ms).toISOString();
  /** Auf eine Größe wie bei Twitch auffüllen (die Farbflächen sind winzig, daraus kann Shaka keine Leitung schätzen) */
  const padded = (video, name) => {
    const size = name.startsWith('archive') ? 1_000_000 : 200_000;
    const packets = Math.floor((size - video.length) / 188);
    if (packets <= 0) return video;
    const out = new Uint8Array(video.length + packets * 188);
    out.set(video);
    if (name.endsWith('.ts')) for (let i = 0; i < packets; i++) out.set([0x47, 0x1f, 0xff, 0x10], video.length + i * 188); // Leerpakete
    else {
      new DataView(out.buffer).setUint32(video.length, packets * 188);
      out.set([0x66, 0x72, 0x65, 0x65], video.length + 4); // 'free'
    }
    return out;
  };
  const bytes = async (name) => {
    const b64 = await window.__segment(name);
    if (b64 === null) return new Response('', { status: 404 });
    const video = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const data = /\/init\./.test(name) ? video : padded(video, name);
    // Leitung nach Plan ([[ms nach Werbebeginn, kbit/s]]): Danach wählt Shaka die Qualität, wie bei einer echten
    const kbps = sim.line.filter(([at]) => Date.now() - sim.from >= at).at(-1)?.[1];
    if (kbps) await new Promise((ok) => setTimeout(ok, (data.length * 8) / kbps));
    return new Response(data, { status: 200, headers: { 'content-type': 'video/mp2t' } });
  };
  /** Werbung dieser Sitzung: [von, bis] – [later] ms später erreicht sie bei 'later' auch alle Ersatz-Sitzungen ([laterFor] ms lang) */
  const adOf = (session) => {
    if (sim.who === 'all' || (session === 'native' && sim.who !== 'none')) return [sim.from, sim.until];
    return sim.who === 'later' ? [sim.from + sim.later, sim.from + sim.later + sim.laterFor] : null;
  };

  const playlist = (session) => {
    const { format, t0 } = sim;
    const end = Math.floor((Date.now() - t0) / SEG);
    const name = session === 'native' ? 'live' : 'backup';
    const offset = session === 'native' ? 0 : 1000 + (session.length % 7) * 100;
    let b = `#EXTM3U\n#EXT-X-VERSION:${format === 'mp4' ? 6 : 3}\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:${end - WINDOW + offset}\n#EXT-X-TWITCH-ELAPSED-SECS:${((end - WINDOW) * SEG) / 1000}\n`;
    const [from, until] = adOf(session) ?? [0, 0];
    const isAd = (n) => t0 + n * SEG >= from && t0 + n * SEG < until;
    const nums = Array.from({ length: WINDOW }, (_, i) => end - WINDOW + i);
    if (nums.some(isAd)) {
      b += `#EXT-X-DATERANGE:ID="stitched-ad-${from}",CLASS="twitch-stitched-ad",START-DATE="${iso(from)}",DURATION=${(until - from) / 1000},X-TV-TWITCH-AD-ROLL-TYPE="MIDROLL"\n`;
    }
    let prev = null;
    for (const n of nums) {
      const src = isAd(n) ? 'ad' : name;
      if (prev !== null && prev !== src) b += '#EXT-X-DISCONTINUITY\n';
      if (format === 'mp4' && prev !== src) b += `#EXT-X-MAP:URI="https://video-edge.hls.ttvnw.net/${src}-mp4/init.mp4"\n`;
      prev = src;
      b += `#EXT-X-PROGRAM-DATE-TIME:${iso(t0 + n * SEG)}\n#EXTINF:2.000,${src === 'ad' ? 'Amazon|1' : 'live'}\nhttps://video-edge.hls.ttvnw.net/${src}-${format}/${n % 200}.${format}?s=${session}\n`;
    }
    return b;
  };
  const archive = () => {
    const { format, t0 } = sim;
    const count = Math.floor((Date.now() - t0 - sim.archiveLag) / 10_000);
    let b = `#EXTM3U\n#EXT-X-VERSION:${format === 'mp4' ? 6 : 3}\n#EXT-X-TARGETDURATION:10\n#ID3-EQUIV-TDTG:${iso(t0 + count * 10_000).slice(0, 19)}\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-TWITCH-ELAPSED-SECS:0.000\n`;
    if (format === 'mp4') b += '#EXT-X-MAP:URI="https://video-edge.hls.ttvnw.net/archive-mp4/init.mp4"\n';
    for (let k = 0; k < count; k++) {
      if (format === 'ts') b += `#EXT-X-PROGRAM-DATE-TIME:${iso(t0 + k * 10_000)}\n`;
      b += `#EXTINF:10.000,\nhttps://video-edge.hls.ttvnw.net/archive-${format}/${k % 40}.${format}\n`;
    }
    return b;
  };
  /** Master-Playlist mit drei Qualitäten (dieselben Stücke, eigene Playlists – wie bei Twitch gleich nummeriert) */
  const master = (base) =>
    '#EXTM3U\n' +
    [[1080, 6_000_000], [720, 3_000_000], [480, 1_400_000]]
      .map(([h, bw]) => `#EXT-X-STREAM-INF:BANDWIDTH=${bw},RESOLUTION=${(h * 16) / 9 | 0}x${h},CODECS="avc1.4D401F,mp4a.40.2",VIDEO="${h}p",FRAME-RATE=30.000\n${base}-${h}.m3u8\n`)
      .join('');
  const sessionOf = (url) => url.split('/').pop().replace(/-\d+\.m3u8$/, '');

  /** [sim.unready]: Beim Wechsel der Qualität scheitert so lange (ms) die Playlist der neuen – mit [sim.unreadyAll] einmal jede */
  const quality = { last: null, asked: {}, all: 0 };
  const unready = (q) => {
    const now = Date.now();
    const other = Boolean(sim.unready && quality.last && q !== quality.last);
    if (other && sim.unreadyAll) quality.all ||= now;
    const since = sim.unreadyAll ? quality.all : other ? (quality.asked[q] ??= now) : 0;
    if (now - since < sim.unready) throw new TypeError('Failed to fetch');
    quality.last = q;
    quality.asked = {};
  };
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input?.url ?? String(input));
    if (url.startsWith('https://gql.twitch.tv/')) {
      const q = JSON.parse(init?.body ?? (await input.text()));
      if (Array.isArray(q)) return Response.json(q.map(() => ({ errors: [{ message: 'sim' }] }))); // Ad-Spoofing wirkt nicht: der schwere Fall
      if (q.query?.includes('archiveVideo')) return Response.json({ data: { user: { stream: { id: '1', createdAt: iso(sim.t0), archiveVideo: sim.archive ? { id: '777' } : null }, videos: { edges: [] } } } });
      if (q.variables?.isVod) return Response.json({ data: { videoPlaybackAccessToken: { value: 'vod', signature: 'sig' } } });
      if (q.variables?.playerType) return Response.json({ data: { streamPlaybackAccessToken: { value: q.variables.playerType, signature: 'sig', authorization: { isForbidden: false } } } });
      return Response.json({ data: {} });
    }
    if (url.startsWith('https://usher.ttvnw.net/vod/')) return text(master('https://video-weaver.sim.hls.ttvnw.net/v1/archive/x'));
    if (url.startsWith('https://usher.ttvnw.net/')) return text(master(`https://video-weaver.sim.hls.ttvnw.net/v1/playlist/${new URL(url).searchParams.get('token')}`));
    if (url.includes('/v1/archive/')) return text(archive());
    if (url.includes('/v1/playlist/')) {
      if (sessionOf(url) === 'native') unready(/-(\d+)\.m3u8/.exec(url)?.[1]);
      return text(playlist(sessionOf(url)));
    }
    if (url.startsWith('https://video-edge.hls.ttvnw.net/')) return bytes(new URL(url).pathname.slice(1));
    // Die Vorgabe-Proxys, wie sie Ende 2026 oft antworten: gar nicht (bis der Werbeblocker aufgibt)
    if (sim.deadProxies && url.includes('.luminous.dev/')) {
      return new Promise((_, no) => init?.signal?.addEventListener('abort', () => no(new DOMException('aborted', 'AbortError'))));
    }
    if (/^https:/.test(url) && !url.startsWith(location.origin)) return new Response('', { status: 403 });
    return real(input, init);
  };
}

/** Alle 50 ms: welche Farbe zeigt das Video, ist sie verdeckt, ist der Ton an? */
function installProbe() {
  const v = document.getElementById('video');
  const o = document.getElementById('adOverlay');
  const c = Object.assign(document.createElement('canvas'), { width: 4, height: 4 });
  const g = c.getContext('2d', { willReadFrequently: true });
  window.__events = [];
  new BroadcastChannel('gx-twitch-adblock').addEventListener('message', (e) => {
    const { event, type, on, hold, error } = e.data ?? {};
    window.__events.push({ t: Date.now(), event, type, on, hold, error });
  });
  window.__samples = [];
  /** Abstand zu live (s): Ende des neuesten Stücks, das der Player bekam, minus was er davon noch vor sich hat */
  const quality = () => (document.getElementById('btnGear').title.match(/\d+p?/) ?? [''])[0];
  const behind = () => {
    const tl = [...(window.__abTwitchTest?.contexts.values() ?? [])].at(-1)?.tl;
    const end = v.buffered.length ? v.buffered.end(v.buffered.length - 1) : 0;
    return tl?.lastEnd && end ? (Date.now() - tl.lastEnd) / 1000 + end - v.currentTime : null;
  };
  const pip = () => document.pictureInPictureElement === v;
  setInterval(() => {
    if (v.readyState < 2) {
      window.__samples.push({ t: Date.now(), ct: v.currentTime, color: 'nichts', covered: !o.hidden && !o.classList.contains('small'), hint: '', muted: v.muted });
      return;
    }
    g.drawImage(v, 0, 0, 4, 4);
    const [r, gr, b] = g.getImageData(1, 1, 1, 1).data;
    const color = r > 90 && gr < 60 ? 'rot' : gr > 90 && b > 90 ? 'türkis' : gr > 90 ? 'grün' : b > 90 ? 'blau' : 'schwarz';
    window.__samples.push({ t: Date.now(), ct: v.currentTime, color, covered: !o.hidden && !o.classList.contains('small'), hint: o.hidden ? '' : document.getElementById('adText').textContent, muted: v.muted, behind: behind(), rate: v.playbackRate, pip: pip(), q: quality(), spin: document.querySelector('.stage').classList.contains('buffering') });
  }, 50);
}

// ------------------------------------------------------------------ Durchspielen

const PORT = Number(process.env.SIM_PORT) || 19_971;
// SIM_MEDIA: Ordner für die Testvideos, bleibt stehen (das Erzeugen dauert länger als ein einzelner Fall)
const media = process.env.SIM_MEDIA || fs.mkdtempSync(path.join(os.tmpdir(), 'gx-sim-media-'));
const failures = [];

async function runFormat(format, port, cases) {
  const lines = [];
  const say = (s) => lines.push(s);
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-twitch-sim-'));
  const app = await electron.launch({
    args: [root, '--no-sandbox', '--mute-audio', '--autoplay-policy=no-user-gesture-required'],
    cwd: root,
    env: { ...process.env, GXTUBE_USER_DATA: userData, GXTUBE_PORT: String(port), GXTUBE_DISCOVERY_PORT: String(port + 1), GXTUBE_NO_UPDATES: '1' },
  });
  try {
    await app.context().addInitScript(installFakeTwitch);
    const win = await app.firstWindow();
    const cache = new Map();
    await win.exposeFunction('__segment', (name) => {
      if (!/^[a-z]+-(ts|mp4)\/(\d+|init)\.(ts|mp4)$/.test(name)) return null;
      if (!cache.has(name)) {
        const f = path.join(media, name);
        cache.set(name, fs.existsSync(f) ? fs.readFileSync(f).toString('base64') : null);
      }
      return cache.get(name);
    });
    await win.waitForSelector('#platformSwitch', { timeout: 30_000 });
    await win.evaluate(() => { window.__beforeReload = true; });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('renderer/index.html'))?.webContents.reload());
    await win.waitForFunction(() => !window.__beforeReload && Boolean(window.__sim) && Boolean(document.querySelector('#platformSwitch')), null, { timeout: 30_000 });
    await sleep(1000);
    await win.evaluate(installProbe);

    // „Bild steht“: statt des Hauptprozesses (er fragte Twitch) hier derselbe Stream noch einmal; wie oft: __gxStuck
    await app.evaluate(({ ipcMain, BrowserWindow }) => {
      globalThis.__gxStuck = 0;
      const again = () => {
        globalThis.__gxStuck++;
        const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().includes('renderer/index.html'));
        // Netz weg: Der Hauptprozess bekäme keine neue Adresse, der Player bliebe, wie er ist
        w.webContents.executeJavaScript('Boolean(window.__simOffline?.())').then((off) => {
          if (!off && globalThis.__gxLast) w.webContents.send('player:source', { ...globalThis.__gxLast, restart: true });
        });
      };
      ipcMain.on('player:stuck', again);
      ipcMain.on('player:failed', again);
    });
    let token = 5000;
    const open = (sim) =>
      win.evaluate((x) => Object.assign(window.__sim, x, { t0: Date.now() - 60_000 }), sim).then(() =>
        app.evaluate(({ BrowserWindow }, t) => {
          const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().includes('renderer/index.html'));
          const video = { id: `twitch:sim${t}`, title: 'Simulation', channelName: 'Sim', channelLogin: `sim${t}`, isLive: true, durationSec: -1 };
          w.webContents.send('player:loading', { token: t, video });
          globalThis.__gxLast = { token: t, video, stream: { kind: 'twitch', url: `https://usher.ttvnw.net/api/channel/hls/sim${t}.m3u8?token=native&sig=x&supported_codecs=h264`, isLive: true, login: `sim${t}`, viewer: {} }, startMs: null, maxQuality: 1080 };
          w.webContents.send('player:source', globalThis.__gxLast);
        }, ++token));

    /** [who]: welche Sitzungen Werbung haben · [preroll]: schon beim Öffnen · [allow]: höchstens so viele s je Farbe */
    async function run(name, { who = 'all', archive = true, adSec = 14, later = 0, laterFor = 0, archiveLag = 3000, deadProxies = false, line = [], unready = 0, unreadyAll = false, hang = 2500, behind = 9, tail = 14, preroll = false, allow = {}, need = [], shot = null, pip = false }) {
      const label = `${format} · ${name}`;
      const check = (ok, what) => {
        say(`  ${ok ? '✔' : '✘'} ${what}`);
        if (!ok) failures.push(`${label}: ${what}`);
      };
      const ad = () => win.evaluate((x) => Object.assign(window.__sim, { who: x.who, later: x.later, laterFor: x.laterFor, line: x.line, unready: x.unready, unreadyAll: x.unreadyAll, from: x.preroll ? 0 : Date.now(), until: Date.now() + x.adSec * 1000 }), { who, preroll, adSec, later, laterFor, line, unready, unreadyAll });
      const from = await win.evaluate(() => ({ s: window.__samples.length, e: window.__events.length }));
      await open({ format, archive, archiveLag, deadProxies, unready: 0, who: 'none', line: [] });
      if (preroll) await ad();
      else {
        await win.waitForFunction((n) => window.__samples.slice(n).filter((s) => s.color === 'grün' && s.ct > 0).length > 60, from.s, { timeout: 30_000 });
        if (pip) check(await win.evaluate(() => document.getElementById('btnPip').click()).then(() => sleep(800)).then(() => win.evaluate(() => Boolean(document.pictureInPictureElement))), 'Bild im Bild ist an');
        await ad();
      }
      const start = Date.now();
      await sleep((adSec * 1000) / 2 + 3000);
      if (shot) await win.screenshot({ path: path.join(out, `${shot}-${format}.png`) });
      // bis die Werbung vorbei ist und der Player den Rest seines Puffers gezeigt hat
      await sleep(Math.max(0, adSec * 1000 + (preroll ? 30_000 : tail * 1000) - (Date.now() - start)));
      const { samples, events } = await win.evaluate((f) => ({ samples: window.__samples.slice(f.s), events: window.__events.slice(f.e) }), from);
      const during = samples.filter((s) => s.t >= start - 200);
      const secs = (f) => during.reduce((a, s, i) => (i && f(s) ? a + Math.min(500, s.t - during[i - 1].t) : a), 0) / 1000;
      const seen = Object.fromEntries(['grün', 'türkis', 'blau', 'rot', 'schwarz', 'nichts'].map((c) => [c, secs((s) => s.color === c)]));
      let stall = 0, longest = 0;
      for (let i = 1; i < during.length; i++) {
        stall = during[i].ct - during[i - 1].ct < 0.001 ? stall + during[i].t - during[i - 1].t : 0;
        longest = Math.max(longest, stall);
      }
      say(`\n── ${label}`);
      const again = await app.evaluate(() => { const n = globalThis.__gxStuck; globalThis.__gxStuck = 0; return n; });
      say(`  gesehen: ${Object.entries(seen).filter(([, v]) => v > 0.1).map(([k, v]) => `${k} ${v.toFixed(1)} s`).join(' · ')} · längster Hänger ${(longest / 1000).toFixed(1)} s · hinter live vorher ${during[0].behind?.toFixed(1) ?? '–'} s, nachher ${during.at(-1).behind?.toFixed(1) ?? '–'} s${again ? ` · ${again}× neu geladen` : ''}`);
      say(`  Meldungen: ${events.filter((e) => !['masked', 'ahead', 'seen-master', 'seen-playlist', 'fetch-request', 'fetch-response', 'viewer', 'spoofing', 'proxy', 'archive-mode', 'backup-result', 'ad-spoofed'].includes(e.event)).map((e) => `${((e.t - start) / 1000).toFixed(1)}s ${e.event}${e.type ? ':' + e.type : ''}${e.on === false ? ' aus' : ''}`).join(', ')}`);
      if (process.env.SIM_VERBOSE) {
        let prev = '';
        for (const s of during) {
          const now = `${s.q ? s.q.replace('p', ' p').replace(/\d+/, (d) => [...d].map((c) => '⁰¹²³⁴⁵⁶⁷⁸⁹'[c]).join('')) + ' ' : ''}${s.color}${s.covered ? ', verdeckt' : ''}${s.muted ? ', stumm' : ''}${s.hint ? ` („${s.hint.slice(0, 50)}“)` : ''}`;
          if (now.replace(/\d+/g, '') !== prev) say(`    ${((s.t - start) / 1000).toFixed(2).padStart(6)} s · Stelle ${s.ct.toFixed(1)} · ${s.behind?.toFixed(1) ?? '–'} s hinter live · ${now}`);
          prev = now.replace(/\d+/g, '');
        }
      }
      const leak = during.filter((s) => s.color === 'rot' && !s.covered);
      check(leak.length === 0, `keine Werbung zu sehen (${(leak.length * 0.05).toFixed(1)} s)`);
      if (pip) {
        const naked = during.filter((s) => s.color === 'rot' && s.pip);
        check(naked.length === 0, `keine Werbung im Bild-im-Bild-Fenster (${(naked.length * 0.05).toFixed(1)} s)`);
        check(during.at(-1).pip, 'danach ist das Bild-im-Bild-Fenster wieder da');
        await win.evaluate(() => document.exitPictureInPicture().catch(() => {}));
      }
      const loud = during.filter((s) => s.color === 'rot' && !s.muted);
      check(loud.length === 0, `keine Werbung zu hören (${(loud.length * 0.05).toFixed(1)} s)`);
      const hidden = secs((s) => ['grün', 'türkis', 'blau'].includes(s.color) && s.covered);
      check(hidden <= 0.8, `das Live-Bild wird nicht verdeckt (${hidden.toFixed(1)} s)`);
      const silent = secs((s) => ['grün', 'türkis', 'blau'].includes(s.color) && s.muted);
      check(silent <= 0.8, `und nicht stumm (${silent.toFixed(1)} s)`);
      for (const [c, max] of Object.entries(allow)) check(seen[c] <= max, `höchstens ${max} s ${c} (${seen[c].toFixed(1)} s)`);
      for (const c of need) check(seen[c] > 1, `${c} zu sehen (${seen[c].toFixed(1)} s)`);
      check(during.at(-1).color === 'grün', `am Ende wieder die eigene Sitzung (${during.at(-1).color})`);
      check(!again, 'ohne Neuladen');
      // was er stillstand, holt er erst nach und nach auf
      check(during.at(-1).behind <= (preroll ? 14 : behind) + Math.max(0, hang - 2500) / 1000, `nicht weiter hinter live als nötig (${during.at(-1).behind?.toFixed(1)} s, zuletzt ${during.at(-1).rate}×)`);
      check(longest <= (preroll ? 6000 : hang), `kein langer Hänger (${(longest / 1000).toFixed(1)} s)`);
    }

    /** Die stumme Vorschau auf der Startseite hat keine Einblendung: Bei Werbung muss sie dem Standbild weichen. */
    async function preview() {
      await app.evaluate(({ ipcMain }, [channel, url]) => {
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, () => url);
      }, ['tw:preview', 'https://usher.ttvnw.net/api/channel/hls/simvorschau.m3u8?token=native&sig=x&supported_codecs=h264']);
      const seen = await win.evaluate(async (fmt) => {
        const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
        Object.assign(window.__sim, { format: fmt, archive: false, who: 'none', from: 0, until: 0, t0: Date.now() - 60_000 });
        const stage = document.body.appendChild(document.createElement('div'));
        stage.append(document.createElement('span'));
        const { showPreview, stopPreview } = await import(new URL('live-preview.js', location.href).href);
        showPreview(stage, 'simvorschau', () => true);
        const g = Object.assign(document.createElement('canvas'), { width: 4, height: 4 }).getContext('2d', { willReadFrequently: true });
        const n = { grün: 0, rot: 0 };
        const look = async (ms) => {
          for (const end = Date.now() + ms; Date.now() < end; await wait(50)) {
            const v = stage.querySelector('video.ready');
            if (!v || v.readyState < 2) continue;
            g.drawImage(v, 0, 0, 4, 4);
            const [red, green] = g.getImageData(1, 1, 1, 1).data;
            if (red > 90 && green < 60) n.rot++;
            else if (green > 90) n.grün++;
          }
        };
        await look(6000);
        const before = n.grün;
        Object.assign(window.__sim, { who: 'all', from: Date.now(), until: Date.now() + 10_000 });
        await look(16_000);
        stopPreview();
        stage.remove();
        window.__sim.who = 'none';
        return { before, rot: n.rot };
      }, format);
      say(`\n── ${format} · Vorschau auf der Startseite`);
      for (const [ok, what] of [[seen.before > 10, 'die Vorschau läuft'], [seen.rot === 0, `keine Werbung in der Vorschau (${(seen.rot * 0.05).toFixed(1)} s)`]]) {
        say(`  ${ok ? '✔' : '✘'} ${what}`);
        if (!ok) failures.push(`${format} · Vorschau: ${what}`);
      }
    }

    const all = {
      vorschau: preview, // zuerst: Sie läuft nur, solange kein Video offen ist
      // nur die eigene Sitzung hat Werbung: Ersatz-Sitzung ohne Unterbrechung
      ersatz: () => run('Werbung in der eigenen Sitzung', { who: 'native', need: ['türkis'], allow: { schwarz: 0.3, blau: 0.3, rot: 0 } }),
      // überall Werbung, Aufzeichnung da: kein Schwarz, der Vorrat reicht, bis deren nächstes 10-s-Stück fertig ist. Danach
      // holt der Player unmerklich schneller auf (vorspringen erst ab 14 s, JUMP in live-catchup.js)
      aufzeichnung: () => run('Werbung überall, mit Aufzeichnung', { need: ['blau'], allow: { schwarz: 0.3 }, behind: 14, tail: 24, shot: 'twitch-aufzeichnung' }),
      // überall Werbung, keine Aufzeichnung: schwarz (MPEG-TS) bzw. verdeckt und stumm (fMP4)
      verdeckt: () => run('Werbung überall, ohne Aufzeichnung', { archive: false, need: format === 'ts' ? ['schwarz'] : ['rot'], shot: 'twitch-verdeckt' }),
      // das Bild-im-Bild-Fenster zeigt das nackte Video ohne Einblendung
      bildimbild: () => run('Werbung überall, Bild im Bild', { archive: false, pip: true }),
      // wie bei mingo am 27.12.2026: erst nur die eigene Sitzung, 4,5 s später auch alle anderen; die Vorgabe-Proxys antworten
      // nicht, die Aufzeichnung ist 5–15 s zurück und die Leitung gibt währenddessen nur 720p her
      nachgezogen: () => run('Werbung erst in der eigenen Sitzung, dann überall', { who: 'later', adSec: 34, later: 4500, laterFor: 30_000, archiveLag: 5000, deadProxies: true, line: [[3000, 4500], [50_000, 20_000]], tail: 45, need: ['türkis', 'blau'], allow: { schwarz: 0.3 }, shot: 'twitch-nachgezogen' }),
      // die Playlist der neuen Qualität ist beim Wechsel 4 s lang nicht zu haben: Shaka gab sie danach für immer auf (Dauer-Ladekreis)
      umschalten: () => run('Qualitätswechsel klappt nicht gleich', { who: 'native', line: [[0, 1500], [16_000, 40_000]], unready: 4000, tail: 34, need: ['türkis'], allow: { schwarz: 0.3, blau: 0.3, rot: 0 } }),
      // ... und dabei sind 6 s lang alle weg (im Puffer sind rund 4): Danach geht es ohne Neuladen weiter
      aussetzer: () => run('Qualitätswechsel, während das Netz kurz weg ist', { who: 'native', line: [[0, 1500], [16_000, 40_000]], unready: 6000, unreadyAll: true, hang: 5500, tail: 34, need: ['türkis'], allow: { schwarz: 0.3, blau: 0.3, rot: 0 } }),
      oeffnen: () => run('Werbung schon beim Öffnen, überall', { preroll: true, need: ['blau'] }),
    };
    for (const name of cases) await all[name]();
  } catch (e) {
    failures.push(`${format}: ${e.stack ?? e}`);
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
    console.log(lines.join('\n'));
  }
}

const list = (v, all) => (v ? v.split(',').map((s) => s.trim()).filter((s) => all.includes(s)) : all);
const formats = list(process.env.SIM_FORMAT, ['ts', 'mp4']);
const cases = list(process.env.SIM_CASES, ['vorschau', 'ersatz', 'aufzeichnung', 'verdeckt', 'bildimbild', 'nachgezogen', 'umschalten', 'aussetzer', 'oeffnen']);
try {
  if (!fs.existsSync(path.join(media, 'live-ts'))) makeMedia(media);
  // beide Formate gleichzeitig (eigene Fenster, eigene Ports)
  await Promise.all(formats.map((f, i) => runFormat(f, PORT + i * 4, cases)));
} finally {
  if (!process.env.SIM_MEDIA) fs.rmSync(media, { recursive: true, force: true });
}
console.log(failures.length ? `\n${failures.length} Prüfung(en) fehlgeschlagen:\n  ${failures.join('\n  ')}` : '\nBestanden: keine Werbung zu sehen oder zu hören');
process.exit(failures.length ? 1 : 0);
