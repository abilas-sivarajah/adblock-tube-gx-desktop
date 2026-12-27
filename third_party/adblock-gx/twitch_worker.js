// Runs inside Twitch's video player Web Worker (prepended by twitch_main.js).
//
// Twitch stitches ads into the live HLS media playlist: ad segments have an #EXTINF title other
// than "live" (e.g. "Amazon|123") and there are DATERANGE tags of class "twitch-stitched-ad".
// Ads are per playback session, so another session of the same stream (requested with another
// player type, "backup") is often ad-free at the same moment.
//
// Several techniques follow TTV-AB by GosuDRM (https://github.com/GosuDRM/TTV-AB, MIT license
// with attribution): the 360p "autoplay" session (platform android) as a quick bridge, a second
// look before trusting a full-quality backup, codec-matched backup variants, returning to the
// player's own session after the ad on one continuous timeline, and a blank hold segment with
// advancing timestamps instead of the ad when nothing is ad-free.
//
// - During ads the player gets the playlist of an ad-free backup session: the 360p bridge right
//   away, a full-quality player type once it looked ad-free twice (1.5 s apart).
// - Once the player's own session has been ad-free for 3 refreshes, it gets its own playlist
//   again (full quality, low latency).
// - Everything handed to the player is renumbered onto one timeline: segment numbers only go up,
//   a change of source is a discontinuity, aligned by EXT-X-PROGRAM-DATE-TIME so nothing repeats
//   or jumps. (Sessions number their segments differently; lower numbers make the player wait
//   forever - that is why the previous version stayed on the backup until the next reload.)
//   The EXT-X-PROGRAM-DATE-TIME handed on runs on without a jump across a change of source, too:
//   Shaka places segments by it and corrects a jump separately for each quality - after a quality
//   change seconds came twice, again and again, as long as the jump stood in the playlist.
// - If no source is ad-free (a streamer's ad break reaches every player type), the ad segments
//   are cut out and replaced by black, silent 1.024 s segments ("hold"), and the page shows its
//   hint over the player. The playlist never runs empty: an empty playlist makes the player
//   re-request it many times a second and open new sessions, each starting with a new ad.
//   Streams in fMP4 / HEVC / AV1 get the ad passed on instead, covered and muted by the page
//   ('masked', twitch_main.js) - the hold segment is MPEG-TS/H.264.
// - Last resort before black (INIT.proxyMode / event 'proxy'): a playlist proxy in a country without
//   ads (luminous.dev or the user's own). Only master playlists go through it - no login, no cookies,
//   no IDs - and only playlists whose every address is Twitch's own are used. 'always': the player's
//   master playlist comes from the proxy right away.
// - Instead of black (INIT.archive / event 'archive-mode'): the broadcast's own recording - the archive
//   VOD Twitch writes while the stream runs. It carries none of the ads stitched into the live playlists,
//   runs on the live stream's clock (EXT-X-PROGRAM-DATE-TIME; fMP4 recordings: EXT-X-TWITCH-ELAPSED-SECS)
//   and lags its edge by a few seconds in 10 s segments. The player continues with the first moment it
//   has not seen (up to 10 s of it again, nothing skipped), a little behind live, and returns to live as
//   soon as a live session is ad-free again. Only for channels that keep recordings, and only when the
//   recording's format matches the stream's (MPEG-TS / fMP4).
// - Backups ask anonymously with a device ID of their own (INIT.freshIdentity), the TV app's session
//   ('tv') with its own Client-ID; Twitch's stored query when it does not take the query text.
(function () {
    'use strict';
    if (self.__abTwitchWorker) return;
    self.__abTwitchWorker = true;

    const INIT = __AB_WORKER_INIT__;
    const HOLD_TS = __AB_HOLD_SEGMENT__;  // base64: 1.024 s black + silence, MPEG-TS (H.264 + AAC)
    // 360p only, but quick and usually ad-free - separate sessions (Android / iOS / web), so one ad
    // decision does not hit all of them. Supports "<playerType>@<platform>" (e.g. "mobile_feed@android",
    // "site@android", "autoplay@ios") and "tv" (TV app Client-ID).
    const TV_CLIENT = 'ue6666qo983tsx6so1t0vnawi233wa';
    const ANDROID_CLIENT = 'kd1unb4b3q4t58fwlpcbzcbnm76a8fp';
    const LQ_BASE = ['autoplay', 'picture-by-picture'];
    function parseType(type) {
        if (type === 'tv') return {playerType: 'site', platform: 'web', clientId: TV_CLIENT, lq: false};
        const at = type.indexOf('@');
        if (at > 0) {
            const pt = type.slice(0, at);
            const pl = type.slice(at + 1);
            const cid = pt === 'site' && pl === 'android' ? ANDROID_CLIENT : INIT.clientId;
            return {playerType: pt, platform: pl, clientId: cid, lq: LQ_BASE.indexOf(pt) !== -1};
        }
        return {
            playerType: type,
            platform: type === 'autoplay' ? 'android' : type === 'picture-by-picture' ? 'ios' : 'web',
            clientId: INIT.clientId,
            lq: LQ_BASE.indexOf(type) !== -1
        };
    }
    const TYPES = INIT.backupTypes || ['popout', 'frontpage', 'mobile_web', 'site', 'autoplay', 'picture-by-picture'];
    const LQ_TYPES = TYPES.filter(function (t) { return parseType(t).lq; });
    const HQ_TYPES = TYPES.filter(function (t) { return !parseType(t).lq; });
    function isLq(type) { return parseType(type).lq; }
    function platformOf(type) { return parseType(type).platform; }
    function gqlPlayerType(type) { return parseType(type).playerType; }
    function clientFor(type) { return parseType(type).clientId; }
    const PAT_HASH = 'ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9';
    const GQL_URL = 'https://gql.twitch.tv/gql';
    const GQL_QUERY = 'query PlaybackAccessToken_Template($login: String!, $isLive: Boolean!, $vodID: ID!, $isVod: Boolean!, $playerType: String!, $platform: String!) {  streamPlaybackAccessToken(channelName: $login, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) {    value    signature   authorization { isForbidden forbiddenReasonCode }   __typename  }  videoPlaybackAccessToken(id: $vodID, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isVod) {    value    signature   __typename  }}';
    const HOLD_URL = 'https://www.twitch.tv/__adblock_gx_hold.ts';
    function isHoldUri(uri) { return uri.indexOf(HOLD_URL) === 0; }
    const T = Object.assign({
        fetch: 3500,          // any single request
        search: 1500,         // longest a player request waits for the full-quality search
        proof: 1500,          // full-quality backup: second ad-free look at least this much later
        adCooldown: 15000,    // a backup that showed ads is asked again after this
        lqAdCooldown: 5000,   // the same for the 360p bridges: every second without them is black
        heldRecheck: 2500,    // re-poll a held backup session (no new token) while nothing is ad-free
        rotateAfterAd: 35000, // keep a backup session through its own preroll before rotating its token/ID
        errorCooldown: 5000,  // ... after an error (doubles per error, up to 60 s)
        forbidden: 300000,    // ... when Twitch refuses the player type / codec does not match
        stalled: 10000,       // ... when the page reports the video stuck on it
        hqDwell: 8000,        // on the 360p bridge at least this long before searching full quality
        nativeClean: 3,       // own session ad-free for this many new playlists -> back to it
        nativeTail: 2,        // ... or this many live segments behind the ad, while the ad is still in the window
        bridgeWait: 2500,     // longest a player request waits for the 360p bridges (the first ad-free one wins)
        lagWait: 1500,        // an ad-free source a few seconds behind: wait this long for it to catch up
        spoofWait: 1500,      // longest a player request waits for the ad-spoofing report
        spoofSettle: 0,       // reported, but the ad is still at the live edge: look once more after this
        prewarmDelay: 1500,   // after a new stream: open the first backups this much later (INIT.prewarm)
        keepaliveInterval: 25000, // gentle poll of warmed backups before midrolls (INIT.keepalive)
        proxyCooldown: 20000, // a playlist proxy that failed or showed ads is asked again after this
        proxyWait: 2500,      // longest a player request waits for the proxy (else black now, the proxy next time)
        archiveWait: 2500,    // longest a player request waits for the broadcast's recording (INIT.archive)
        archiveCooldown: 60000, // no recording (channel keeps none, other format) - asked again after this
        archiveMaxBehind: 60000, // a recording further behind the live edge than this is not used
        archiveRefresh: 500,  // a fetched recording playlist is used again for this long (requests at the same moment)
        archiveKeep: 3000,    // recording not yet as far as the player: its playlist stays as it is this long after its last
                              // new segment (while the page does not tell how much the player has left, event 'ahead')
        archiveLead: 4000,    // ... the page does: until this much is left (the recording's next segment has to load)
        liveTry: 1200,        // the recording is ready: longest a player request looks for an ad-free live source
        archiveMaxDebt: 20000, // back to live after the recording: at most this much is skipped
        failKeep: 1500        // the ad-free source just failed (network): the player's playlist stays this long (buffer)
    }, INIT.timing || {});
    let archiveOn = !!INIT.archive;
    // Playlist proxies:
    // - v1 (https://...): luminous.dev (master playlist via another country; lb-as.cdn-perfprod.com answers
    //   only with a Cloudflare challenge since 12/2026)
    // - v2 (httpproxy://[user:pass@]host:port): full HTTP CONNECT proxy via host bridge (GQL + usher + media playlists)
    // Only playlists go through proxies, never the video segments or viewer credentials.
    // 'off' | 'fallback' (when no session of our own is ad-free) | 'always' (master playlist from there)
    const DEFAULT_PROXIES = ['https://eu.luminous.dev', 'https://eu2.luminous.dev', 'https://as.luminous.dev'];
    let proxyMode = INIT.proxyMode || 'off';
    let proxyUrls = parseProxyUrls(INIT.proxyUrl);
    function isHttpProxy(base) { return /^httpproxy:\/\/[^/\s]+/i.test(String(base || '')); }
    function parseProxyUrls(text) {
        const list = String(text || '').split(/[\s,;]+/).map(function (s) { return s.trim(); })
            .filter(function (s) { return /^(https|httpproxy):\/\/[^/\s]+/i.test(s); });
        return list.length ? list : DEFAULT_PROXIES.slice();
    }
    function setProxy(mode, url) {
        proxyMode = mode === 'always' || mode === 'fallback' ? mode : 'off';
        proxyUrls = parseProxyUrls(url);
        proxyState.good = null;
        proxyState.pausedUntil.clear();
        contexts.forEach(function (ctx) {
            ctx.sessions.delete('proxy');
            ctx.alwaysHttpProxy = null;
        });
    }
    const proxyState = {good: null, pausedUntil: new Map()};  // last proxy that worked; proxy -> asked again from
    const AD_TEXT = /stitched-ad|X-TV-TWITCH-AD|\/adsquared\/|SCTE35-OUT|EXT-X-CUE-OUT|CLASS="twitch-(?:stitched-)?ad(?:-|")|"MIDROLL"/i;
    let adSpoofing = INIT.adSpoofing !== false;  // primär aktiv (Ad-Spoofing zuerst, Ersatz-Sitzung als Fallback)
    const GQL_EVENT_HASH = '7e6c69e6eb59f8ccb97ab73686f3d8b7d85a72a0298745ccd8bfc68e4054ca5b';
    const spoofedAdIds = new Set();
    const recentSpoofedAdIds = new Map(); // adId -> timestamp, capped at 50
    const failedSpoofAt = new Map();      // adId -> time of the last failed attempt (no retry on every refresh)
    const SPOOF_RETRY_MS = 60000;

    function randomHex(n) {
        let s = '';
        for (let i = 0; i < n; i++) s += Math.floor(Math.random() * 16).toString(16);
        return s;
    }

    const realFetch = self.fetch.bind(self);
    const contexts = new Map();      // 'live:<login>' | 'vod:<id>' -> playback context
    const variantIndex = new Map();  // player's media playlist URL -> {ctx, want}
    const tokens = new Map();        // ctx key|type -> {value, signature, until}
    const relayed = new Map();       // relay request id -> resolve
    const proxyRelayed = new Map();  // v2 httpproxy request id -> resolve
    const seenAdIds = new Set();     // stitched-ad ids already counted for the statistics
    const defaultDeviceId = INIT.deviceId || randomHex(32);
    const defaultSessionId = randomHex(16);
    const viewer = Object.assign({}, INIT.viewer || {});  // headers of Twitch's own GQL requests
    if (INIT.authHeader && !viewer.Authorization) viewer.Authorization = INIT.authHeader;
    if (!viewer['X-Device-Id']) {
        viewer['Device-ID'] = defaultDeviceId;
        viewer['X-Device-Id'] = defaultDeviceId;
    }
    if (!viewer['Client-Session-Id']) viewer['Client-Session-Id'] = defaultSessionId;
    let pageIsVod = !!INIT.vod;
    let sessionSeq = 0;
    let fallbackMasked = false;

    // how much the player has left in its buffer (event 'ahead', every second or so while an ad runs); null: not told
    let playerAhead = null;
    function aheadLeft() {
        const age = playerAhead ? Date.now() - playerAhead.at : Infinity;
        return age < 3000 ? Math.max(0, playerAhead.ms - age) : null;
    }

    let channel = null;
    try { channel = new BroadcastChannel(INIT.channel); } catch (e) {}
    if (channel) {
        channel.addEventListener('message', function (e) {
            const d = e.data || {};
            if (d.event === 'viewer') {
                Object.assign(viewer, d.headers || {});
                if (!viewer.Authorization) delete viewer.Authorization;
                if (typeof d.vod === 'boolean') pageIsVod = d.vod;
            }
            else if (d.event === 'page') pageIsVod = !!d.vod;
            else if (d.event === 'spoofing') adSpoofing = d.enabled !== false;
            else if (d.event === 'proxy') setProxy(d.mode, d.url);
            else if (d.event === 'archive-mode') archiveOn = d.enabled !== false;
            else if (d.event === 'fetch-response' && relayed.has(d.id)) relayed.get(d.id)(d);
            else if (d.event === 'proxy-fetch-response' && proxyRelayed.has(d.id)) proxyRelayed.get(d.id)(d);
            else if (d.event === 'stalled') onStalled();
            else if (d.event === 'ahead') playerAhead = {at: Date.now(), ms: Number(d.ms) || 0};
        });
    }

    function report(event, extra) {
        if (channel) {
            try { channel.postMessage(Object.assign({event: event}, extra || {})); } catch (e) {}
        }
    }

    function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

    function withTimeout(promise, ms) {
        return Promise.race([promise, sleep(ms || T.fetch).then(function () { throw new Error('timeout'); })]);
    }

    function within(promise, ms) {
        return Promise.race([promise, sleep(ms).then(function () { return null; })]);
    }

    // The results that are in once the first good one arrives (or all are done, or `ms` have passed).
    // A slow request does not hold up the others; it finishes in the background.
    function firstGood(promises, good, ms) {
        return new Promise(function (resolve) {
            const got = [];
            let left = promises.length, done = false, timer = null;
            function finish() {
                if (done) return;
                done = true;
                if (timer) clearTimeout(timer);
                resolve(got);
            }
            if (!left) return finish();
            promises.forEach(function (p) {
                p.then(function (r) {
                    if (r) got.push(r);
                    left--;
                    if ((r && good(r)) || !left) finish();
                }, function () {
                    left--;
                    if (!left) finish();
                });
            });
            timer = setTimeout(finish, ms);
        });
    }

    async function fetchText(url, init) {
        const r = await withTimeout(realFetch(url, init));
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
    }

    // ---- playlist parsing ----
    const ATTR_REGEX = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/gi;
    function parseAttrs(str) {
        const result = {};
        ATTR_REGEX.lastIndex = 0;
        let match = ATTR_REGEX.exec(str);
        while (match !== null) {
            let val = match[2];
            if (val && val.charCodeAt(0) === 34 && val.charCodeAt(val.length - 1) === 34) {
                val = val.slice(1, -1);
            }
            result[match[1].toUpperCase()] = val;
            match = ATTR_REGEX.exec(str);
        }
        return result;
    }

    function attr(line, name) {
        const m = line.match(new RegExp('[:,]' + name + '=("[^"]*"|[^,]*)'));
        return m ? m[1].replace(/^"|"$/g, '') : '';
    }

    function absolute(uri, base) {
        if (!base || /^[a-z][a-z0-9+.-]*:/i.test(uri)) return uri;
        try { return new URL(uri, base).href; } catch (e) { return uri; }
    }

    function absoluteTag(line, base) {
        return line.replace(/URI="([^"]+)"/, function (_, u) { return 'URI="' + absolute(u, base) + '"'; });
    }

    function isAdTitle(extinf) {
        const i = extinf.indexOf(',');
        const title = i < 0 ? '' : extinf.slice(i + 1).trim();
        return title !== '' && title !== 'live';
    }

    function isAdUri(uri) {
        const ad = /stitched|\/adsquared\/|\/_404\/|edge\.ads\.twitch\.tv|amazon-adsystem/i;
        // a recording's folder holds the login, which may well be "stitched...": <sha1, 20>_<login>_<stream>_<start>
        return ad.test(uri) && ad.test(uri.replace(/\/[0-9a-f]{20}_[a-z0-9_]+_\d+_\d+\//i, '/'));
    }

    function isAdMarker(line) {
        if (!line.startsWith('#EXT-X-DATERANGE')) return false;
        if (line.indexOf('stitched-ad') !== -1 || line.indexOf('X-TV-TWITCH-AD') !== -1) return true;
        // stream source "Amazon|..." instead of "live" drives the player's ad overlay
        const m = line.match(/X-TV-TWITCH-STREAM-SOURCE="([^"]*)"/);
        return !!m && m[1] !== 'live';
    }

    function isAdLine(line) {
        return line.charAt(0) === '#' && (AD_TEXT.test(line) || isAdMarker(line));
    }

    function hasAds(text) {
        if (AD_TEXT.test(text)) return true;
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            if ((line.startsWith('#EXTINF:') && isAdTitle(line)) || isAdMarker(line)) return true;
            if (line.startsWith('#EXT-X-TWITCH-PREFETCH:') && isAdUri(line.slice(23))) return true;
            if (line && line.charAt(0) !== '#' && isAdUri(line)) return true;
        }
        return false;
    }

    // When does the ad pod end? (START-DATE + DURATION of the stitched-ad DATERANGE tags)
    function adEndsAt(text) {
        let end = 0;
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (!line.startsWith('#EXT-X-DATERANGE') || line.indexOf('stitched-ad') === -1) continue;
            const start = Date.parse((line.match(/START-DATE="([^"]+)"/) || [])[1] || '');
            const dur = parseFloat((line.match(/[,:]DURATION=([\d.]+)/) || [])[1] ||
                                   (line.match(/AD-POD-FILLED-DURATION="([\d.]+)"/) || [])[1] || 'NaN');
            if (isFinite(start) && isFinite(dur)) end = Math.max(end, start + dur * 1000);
        }
        return end || null;
    }

    // Twitch emits a twitch-stream-source="live" DATERANGE after a stitched ad ends while keeping the
    // finished ad's segments/tags in the playlist window for ~30 s (Purple F-39 / B-066).
    function liveSourceAfterAd(text) {
        let lastAdStart = 0, lastLiveStart = 0;
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (!line.startsWith('#EXT-X-DATERANGE')) continue;
            const start = Date.parse((line.match(/START-DATE="([^"]+)"/) || [])[1] || '');
            if (!isFinite(start)) continue;
            if (line.indexOf('stitched-ad') !== -1 || line.indexOf('CLASS="twitch-stitched-ad') !== -1) {
                lastAdStart = Math.max(lastAdStart, start);
            } else if (line.indexOf('X-TV-TWITCH-STREAM-SOURCE="live"') !== -1) {
                lastLiveStart = Math.max(lastLiveStart, start);
            }
        }
        return lastAdStart > 0 && lastLiveStart > lastAdStart;
    }

    // Is the ad in this playlist over? Live segments are at its end again (at least `need`), behind the
    // ad's segments - or, when only the ad's tags are left in the window, behind the ad's end time or
    // Twitch's live-return stream-source marker.
    // After a pre-roll Twitch keeps the ad's segments and tags in the playlist for minutes.
    function adOver(p, text, need) {
        const segs = p.segs;
        let live = 0;
        for (let i = segs.length - 1; i >= 0 && !segs[i].ad; i--) live++;
        if (!live || live < need) return false;
        if (live < segs.length) return true;
        if (liveSourceAfterAd(text)) return true;
        const end = adEndsAt(text);
        return !!end && segs[0].pdt !== null && segs[0].pdt >= end - 1000;
    }

    function decodeJwtPayload(token) {
        if (!token || typeof token !== 'string') return null;
        const parts = token.split('.');
        if (parts.length < 2) return null;
        try {
            let b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
            while (b64.length % 4) b64 += '=';
            return JSON.parse(atob(b64));
        } catch (e) {
            return null;
        }
    }

    // Only the ad's tags in the window, no ad segment yet, and by its tags the ad is still to come or
    // running at the live edge: Twitch announces a break. Reporting it now often keeps it away.
    function adAnnounced(p, text) {
        if (!p.segs.length || p.segs.some(function (s) { return s.ad; })) return false;
        if (text.indexOf('X-TV-TWITCH-AD-RADS-TOKEN') === -1) return false;
        const end = adEndsAt(text);
        const lastSeg = p.segs[p.segs.length - 1];
        return !!end && lastSeg.pdt !== null && lastSeg.pdt + lastSeg.dur * 1000 < end;
    }

    // ---- ad spoofing (TTV-AB technique): report ad impressions & quartiles to Twitch GQL ----
    // opts (optional): { ident, clientId, isBackup } when spoofing a backup session's own preroll/ad
    async function notifyAdComplete(text, ctx, opts) {
        if (!adSpoofing || !text || typeof text !== 'string') return false;
        opts = opts || null;
        const lines = text.split(/\r?\n/);
        const adLines = [];
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (line.startsWith('#EXT-X-DATERANGE') && (line.indexOf('stitched-ad') !== -1 || line.indexOf('twitch-stitched-ad') !== -1 || line.indexOf('X-TV-TWITCH-AD-RADS-TOKEN') !== -1)) {
                adLines.push(line);
            }
        }
        if (!adLines.length) return false;

        const podLenMatch = text.match(/X-TV-TWITCH-AD-POD-LENGTH="(\d+)"/);
        const explicitPodLength = podLenMatch ? parseInt(podLenMatch[1], 10) : 0;
        const podLength = explicitPodLength > 0 ? explicitPodLength : adLines.length;
        const ctxSpoofed = (ctx && ctx.spoofedAdIds) || spoofedAdIds;
        if (ctx && !ctx.spoofedPods) ctx.spoofedPods = new Map();
        const now = Date.now();
        let spoofedAny = false;

        for (let i = 0; i < adLines.length; i++) {
            const line = adLines[i];
            const attr = parseAttrs(line);
            const radToken = attr['X-TV-TWITCH-AD-RADS-TOKEN'];
            if (!radToken) continue;

            const idMatch = line.match(/\bID="([^"]+)"/);
            const stitchedAdId = (idMatch && idMatch[1]) || attr['ID'] || attr['X-TV-TWITCH-AD-COMMERCIAL-ID'] || radToken.slice(0, 32);
            if (!stitchedAdId) continue;

            const recentAt = recentSpoofedAdIds.get(stitchedAdId);
            if (recentAt && now - recentAt < 90000) {
                ctxSpoofed.add(stitchedAdId);
                spoofedAdIds.add(stitchedAdId);
                continue;
            }
            if (ctxSpoofed.has(stitchedAdId)) continue;
            // failed a moment ago: do not hold up every playlist refresh with the same doomed requests
            const failedAt = failedSpoofAt.get(stitchedAdId);
            if (failedAt && now - failedAt < SPOOF_RETRY_MS) continue;

            const jwt = decodeJwtPayload(radToken);
            const rollType = (attr['X-TV-TWITCH-AD-ROLL-TYPE'] || 'midroll').toLowerCase();
            const parsedPos = parseInt(attr['X-TV-TWITCH-AD-POD-POSITION'], 10);
            const adPos = isFinite(parsedPos) && parsedPos >= 0 ? parsedPos : i;
            const dur = parseFloat(attr['X-TV-TWITCH-AD-DURATION'] || attr['DURATION'] || attr['X-TV-TWITCH-AD-POD-FILLED-DURATION'] || (jwt && jwt.duration) || '30') || 30;
            const adDuration = Math.max(1, Math.round(dur));
            // Real Twitch playlists name this attribute X-TV-TWITCH-AD-AD-SESSION-ID (double AD-)
            const adSessionId = attr['X-TV-TWITCH-AD-AD-SESSION-ID'] || attr['X-TV-TWITCH-AD-SESSION-ID'] || attr['X-TV-TWITCH-AD-POD-ID'] || (jwt && jwt.session) || '';
            const linePodLen = parseInt(attr['X-TV-TWITCH-AD-POD-LENGTH'], 10);
            const thisPodLength = isFinite(linePodLen) && linePodLen > 0 ? linePodLen : podLength;

            const payload = {
                stitched: true,
                ad_id: stitchedAdId,
                ad_session_id: adSessionId,
                roll_type: rollType,
                creative_id: attr['X-TV-TWITCH-AD-CREATIVE-ID'] || '',
                order_id: attr['X-TV-TWITCH-AD-ORDER-ID'] || '',
                line_item_id: attr['X-TV-TWITCH-AD-LINE-ITEM-ID'] || '',
                player_mute: false,
                player_volume: 1.0,
                visible: true,
                duration: adDuration,
                ad_position: adPos,
                total_ads: thisPodLength,
            };
            if (attr['X-TV-TWITCH-AD-AD-FORMAT']) payload.ad_format = attr['X-TV-TWITCH-AD-AD-FORMAT'];
            if (attr['X-TV-TWITCH-AD-COMMERCIAL-ID']) payload.commercial_id = attr['X-TV-TWITCH-AD-COMMERCIAL-ID'];

            const makePacket = function (eventName, extra) {
                return {
                    operationName: 'ClientSideAdEventHandling_RecordAdEvent',
                    variables: {
                        input: {
                            eventName: eventName,
                            eventPayload: JSON.stringify(Object.assign({}, payload, extra || {})),
                            radToken: radToken,
                        },
                    },
                    extensions: {
                        persistedQuery: {
                            version: 1,
                            sha256Hash: GQL_EVENT_HASH,
                        },
                    },
                };
            };

            const podKey = adSessionId || ('pod:' + thisPodLength);
            let podSet = null;
            if (ctx && ctx.spoofedPods) {
                podSet = ctx.spoofedPods.get(podKey);
                if (!podSet) {
                    podSet = new Set();
                    ctx.spoofedPods.set(podKey, podSet);
                }
                podSet.add(stitchedAdId);
            }

            ctxSpoofed.add(stitchedAdId);
            spoofedAdIds.add(stitchedAdId);
            recentSpoofedAdIds.set(stitchedAdId, now);
            while (recentSpoofedAdIds.size > 50) {
                const oldest = recentSpoofedAdIds.keys().next().value;
                if (oldest === undefined) break;
                recentSpoofedAdIds.delete(oldest);
            }

            const batch = [
                makePacket('video_ad_impression', { ad_time: 0 }),
                makePacket('video_ad_quartile_complete', { quartile: 1, ad_time: Math.round(adDuration * 0.25) }),
                makePacket('video_ad_quartile_complete', { quartile: 2, ad_time: Math.round(adDuration * 0.5) }),
                makePacket('video_ad_quartile_complete', { quartile: 3, ad_time: Math.round(adDuration * 0.75) }),
                makePacket('video_ad_quartile_complete', { quartile: 4, ad_time: adDuration }),
            ];
            const podDone = explicitPodLength > 0 || (isFinite(linePodLen) && linePodLen > 0)
                ? (adPos + 1 >= thisPodLength || (podSet ? podSet.size >= thisPodLength : ctxSpoofed.size >= thisPodLength))
                : (i === adLines.length - 1);
            if (podDone) {
                batch.push(makePacket('video_ad_pod_complete', { ad_time: adDuration }));
            }

            let ok = false;
            let tries, gqlOpts, parallel = false;
            if (opts && opts.isBackup) {
                // Backup session: always report anonymously using that backup session's own Device-ID & Client-ID
                tries = [false];
                gqlOpts = {clientId: opts.clientId || null, ident: opts.ident || null};
            } else {
                // RecordAdEvent is a mutation of the web player: with the web player's login it goes first. With
                // the TV app's login (GX Tube signs in as the TV app) Twitch often refuses it - then the anonymous
                // web report goes first. Only when the RADS JWT names a logged-in viewer is it unclear which way
                // Twitch credits: then both go out at once, so neither waits for the other (T.spoofWait).
                const jwtHasViewer = !!(jwt && typeof jwt.viewer === 'string' && jwt.viewer.length > 0);
                const webViewer = !viewer['Client-ID'] || viewer['Client-ID'] === INIT.clientId;
                tries = !viewer.Authorization ? [false] : webViewer ? [true, false] : [false, true];
                parallel = !!viewer.Authorization && !webViewer && jwtHasViewer;
                gqlOpts = undefined;
            }
            const reportOnce = function (asViewer) {
                return gql(batch, asViewer, gqlOpts).then(function (res) {
                    const list = Array.isArray(res) ? res : [res];
                    return !list.some(function (r) {
                        return !r || (r.errors && r.errors.length) || (r.data && r.data.recordAdEvent && r.data.recordAdEvent.error);
                    });
                }, function () { return false; });
            };
            if (parallel) {
                ok = (await Promise.all(tries.map(reportOnce))).some(Boolean);
            } else {
                for (let t = 0; t < tries.length && !ok; t++) ok = await reportOnce(tries[t]);
            }
            if (ok) {
                failedSpoofAt.delete(stitchedAdId);
                spoofedAny = true;
                report('ad-spoofed', {count: 1, id: stitchedAdId, roll: rollType, backup: !!(opts && opts.isBackup)});
            } else {
                ctxSpoofed.delete(stitchedAdId);
                if (podSet) podSet.delete(stitchedAdId);
                spoofedAdIds.delete(stitchedAdId);
                recentSpoofedAdIds.delete(stitchedAdId);
                failedSpoofAt.set(stitchedAdId, now);
                while (failedSpoofAt.size > 50) {
                    const oldest = failedSpoofAt.keys().next().value;
                    if (oldest === undefined) break;
                    failedSpoofAt.delete(oldest);
                }
                if (!(opts && opts.isBackup)) report('error', {error: 'Ad spoofing failed'});
            }
        }
        return spoofedAny;
    }

    // seconds of ads seen (each stitched ad once) - for the statistics
    function countAdSeconds(text) {
        const re = /#EXT-X-DATERANGE:[^\n]*ID="(stitched-ad-[^"]{1,200})"[^\n]*/g;
        let m, seconds = 0;
        while ((m = re.exec(text))) {
            if (seenAdIds.has(m[1])) continue;
            seenAdIds.add(m[1]);
            const d = parseFloat((m[0].match(/[,:]DURATION=([\d.]+)/) || [])[1] ||
                                 (m[0].match(/X-TV-TWITCH-AD-DURATION="([\d.]+)"/) || [])[1] || '0');
            if (d > 0 && d < 600) seconds += d;
        }
        if (seenAdIds.size > 500) seenAdIds.clear();
        if (seconds) report('ad-seconds', {seconds: Math.round(seconds)});
    }

    function codecFamily(codecs) {
        const c = (codecs || '').toLowerCase();
        if (/(^|,)\s*(hev1|hvc1)/.test(c)) return 'hevc';
        if (/(^|,)\s*av01/.test(c)) return 'av1';
        if (/(^|,)\s*avc[13]/.test(c)) return 'avc';
        return '';
    }

    function parseVariants(master, base) {
        const lines = master.split(/\r?\n/);
        const list = [];
        for (let i = 0; i < lines.length - 1; i++) {
            if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
            const uri = lines[i + 1].trim();
            if (!uri || uri.startsWith('#')) continue;
            const res = attr(lines[i], 'RESOLUTION');
            list.push({uri: absolute(uri, base), raw: uri, res: res,
                       fps: parseFloat(attr(lines[i], 'FRAME-RATE')) || 0,
                       height: parseInt(res.split('x')[1] || '0', 10),
                       family: codecFamily(attr(lines[i], 'CODECS')),
                       name: attr(lines[i], 'IVS-NAME') || attr(lines[i], 'STABLE-VARIANT-ID'),
                       group: attr(lines[i], 'VIDEO')});
        }
        return list;
    }

    // The backup variant for what the player plays: same codec family (a codec change mid-stream
    // breaks the decoder), then same name / resolution / frame rate, else the best one below.
    function pickVariant(list, want) {
        let pool = list;
        if (want.family) {
            pool = list.filter(function (v) { return !v.family || v.family === want.family; });
            if (!pool.length) return null;
        }
        if (want.name) {
            const named = pool.filter(function (v) { return v.name === want.name; });
            if (named.length) return named[0];
        }
        const exact = pool.filter(function (v) { return v.res && v.res === want.res; });
        if (exact.length) {
            exact.sort(function (a, b) { return Math.abs(a.fps - want.fps) - Math.abs(b.fps - want.fps); });
            return exact[0];
        }
        const lower = pool.filter(function (v) { return v.height <= want.height; });
        const sorted = (lower.length ? lower : pool).slice().sort(function (a, b) { return b.height - a.height || b.fps - a.fps; });
        return sorted[0] || null;
    }

    // Media playlist -> {header, segs, tail, ended}. A segment keeps the EXT-X-MAP / EXT-X-KEY in
    // effect for it, its discontinuity number (as players count them) and its start time (PDT).
    const SEG_TAG = /^#EXT(INF|-X-(DISCONTINUITY$|PROGRAM-DATE-TIME|MAP|KEY|BYTERANGE|GAP|TWITCH-PREFETCH|PART|PRELOAD-HINT))/;

    function parseMedia(text, base) {
        const lines = text.split(/\r?\n/);
        let lastUri = -1;
        for (let i = lines.length - 1; i >= 0; i--) {
            const l = lines[i].trim();
            if (l && l.charAt(0) !== '#') { lastUri = i; break; }
        }
        const p = {header: [], segs: [], tail: [], ended: false, text: text};
        let seq = 0, ds = 0, inHeader = true, tags = [], disc = false, map = null, key = null;
        let pdt = null, nextPdt = null, extinf = null;
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            if (!line) continue;
            if (line === '#EXT-X-ENDLIST') { p.ended = true; continue; }
            if (inHeader) {
                if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
                    seq = parseInt(line.slice(22), 10) || 0;
                    p.header.push('#EXT-X-MEDIA-SEQUENCE:');  // filled in by render()
                    continue;
                }
                if (line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) { ds = parseInt(line.slice(30), 10) || 0; continue; }
                if (line.charAt(0) === '#' && !SEG_TAG.test(line)) { p.header.push(line); continue; }
                inHeader = false;
            }
            if (lastUri >= 0 && i > lastUri) {
                if (!isAdLine(line) && !(line.startsWith('#EXT-X-TWITCH-PREFETCH:') && isAdUri(line.slice(23)))) {
                    p.tail.push(line);
                }
                continue;
            }  // prefetch hints etc.
            if (line === '#EXT-X-DISCONTINUITY') {
                disc = true;
                map = null;  // Twitch: fMP4 ads inside MPEG-TS streams - an ad's MAP must not stick to live segments
                continue;
            }
            if (line.startsWith('#EXT-X-MAP:')) { map = absoluteTag(line, base); continue; }
            if (line.startsWith('#EXT-X-KEY:')) { key = /METHOD=NONE/.test(line) ? null : absoluteTag(line, base); continue; }
            if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
                const t = Date.parse(line.slice(25));
                if (isFinite(t)) pdt = t;
                tags.push(line);
                continue;
            }
            if (line.startsWith('#EXTINF:')) extinf = line;
            if (line.charAt(0) === '#') { tags.push(line); continue; }
            const dur = extinf ? parseFloat(extinf.slice(8)) || 0 : 0;
            const uri = absolute(line, base);
            const start = pdt !== null ? pdt : nextPdt;
            if (disc) ds++;
            p.segs.push({seq: seq, ds: ds, disc: disc, map: map, key: key, tags: tags, uri: uri, dur: dur, pdt: start,
                         ad: (!!extinf && isAdTitle(extinf)) || isAdUri(uri)});
            seq++;
            nextPdt = start !== null ? start + dur * 1000 : null;
            tags = [];
            disc = false;
            pdt = null;
            extinf = null;
        }
        return p;
    }

    function keyLine(e) {
        if (!e.key) return null;
        if (e.out === e.seq || /[:,]IV=/.test(e.key)) return e.key;
        // AES-128 without IV uses the segment number as IV: keep the original one
        let hex = e.seq.toString(16);
        while (hex.length < 32) hex = '0' + hex;
        return e.key + ',IV=0x' + hex;
    }

    function render(header, entries, tail) {
        const first = entries[0];
        const ds = Math.max(0, first.ds - (first.disc ? 1 : 0));
        const seqLines = ['#EXT-X-MEDIA-SEQUENCE:' + first.out];
        if (ds > 0) seqLines.push('#EXT-X-DISCONTINUITY-SEQUENCE:' + ds);
        const out = header[0] === '#EXTM3U' ? [] : ['#EXTM3U'];
        let seqWritten = false;
        header.forEach(function (l) {
            if (l === '#EXT-X-MEDIA-SEQUENCE:') {
                if (!seqWritten) out.push.apply(out, seqLines);
                seqWritten = true;
            } else {
                out.push(l);
            }
        });
        if (!seqWritten) out.splice.apply(out, [1, 0].concat(seqLines));
        let map = null, key = null;
        entries.forEach(function (e) {
            if (e.disc) out.push('#EXT-X-DISCONTINUITY');
            if (e.map && e.map !== map) out.push(e.map);
            map = e.map;
            const k = keyLine(e);
            if (k !== key) {
                if (k || key) out.push(k || '#EXT-X-KEY:METHOD=NONE');
                key = k;
            }
            out.push.apply(out, tagsOf(e));
            out.push(e.uri);
        });
        out.push.apply(out, tail);
        return out.join('\n') + '\n';
    }

    // The segment's tags with its time on the player's timeline (`opdt`) as EXT-X-PROGRAM-DATE-TIME.
    // Without `opdt` (VODs) the tags stay as they are.
    function tagsOf(e) {
        if (e.opdt === undefined) return e.tags;
        const tags = e.tags.filter(function (l) { return !l.startsWith('#EXT-X-PROGRAM-DATE-TIME:'); });
        if (e.opdt === null) return tags;
        const at = tags.findIndex(function (l) { return l.startsWith('#EXTINF:'); });
        tags.splice(at < 0 ? tags.length : at, 0, '#EXT-X-PROGRAM-DATE-TIME:' + new Date(Math.round(e.opdt)).toISOString());
        return tags;
    }

    // ---- one timeline for everything the player gets ----
    // lastEnd: end of the newest segment handed on, by the source's own time (aligns the next source).
    // outEnd: the same on the player's timeline; pdtShift: player's time minus the current source's.
    // contentEnd: end of the newest real (not ad, not black) segment handed on, by the source's time -
    // where the recording continues (lastEnd runs on with the ad's time while the player gets black).
    function newTimeline(source) {
        return {source: source, switched: false, epoch: 0, offset: 0, dsShift: 0, boundary: -Infinity,
                lastOut: -1, lastDs: 0, lastEnd: 0, lastHoldAt: 0, holdSeq: 0, hist: new Map(),
                pdtShift: 0, outEnd: 0, contentEnd: 0, debt: 0, liveEnd: 0, texts: new Map(),
                adUris: [], fedAt: 0};
    }

    // The first segment of `segs` the player does not have yet (by time), or null if there is none.
    // overlap (the recording: 10 s segments, a few seconds behind live): the segment with the first moment
    // the player has not had - it may begin up to 10 s earlier (that part comes twice, nothing is skipped).
    // Not further back than the recording's second newest segment; nothing yet: null (wait) - or, with
    // overlap 'again', its newest one: up to 20 s come twice, but the picture goes on instead of black.
    // Back to live after the recording: what came twice or in black (tl.debt) is skipped - as far as the
    // source reaches -, so every ad break does not leave the player a little further behind live.
    function align(tl, segs, overlap) {
        if (overlap && tl.lastOut >= 0) {
            const seen = tl.contentEnd;
            const floor = Math.max(0, segs.length - 2);
            if (!seen) return segs[floor] || null;
            const i = segs.findIndex(function (s) { return s.pdt !== null && s.pdt + s.dur * 1000 > seen + 250; });
            return i < 0 ? (overlap === 'again' ? segs[segs.length - 1] : null) : segs[Math.max(i, floor)];
        }
        if (tl.lastOut < 0) return segs[0] || null;
        if (tl.lastEnd && segs.some(function (s) { return s.pdt !== null; })) {
            const from = tl.lastEnd - 500;
            if (tl.debt > 0) {
                const ahead = segs.filter(function (s) { return s.pdt !== null && s.pdt >= from; });
                if (!ahead.length) return null;
                return ahead.find(function (s) { return s.pdt >= from + tl.debt; }) || ahead[ahead.length - 1];
            }
            return segs.find(function (s) { return s.pdt !== null && s.pdt >= from; }) || null;
        }
        return segs[segs.length - 1] || null;
    }

    // Continue the player's timeline with source `id`: its next new segment gets the next number,
    // behind a discontinuity. false: the source has nothing newer yet (and `force` is not set).
    function switchTo(tl, id, segs, force, overlap) {
        let cand = align(tl, segs, overlap);
        if (!cand) {
            if (!force || !segs.length) return false;
            cand = segs[segs.length - 1];
        }
        tl.epoch++;
        tl.source = id;
        tl.lastHoldAt = 0;
        if (tl.lastOut < 0) {
            tl.offset = 0;
            tl.dsShift = 0;
            tl.boundary = -Infinity;
        } else {
            tl.boundary = tl.lastOut + 1;
            tl.offset = tl.boundary - cand.seq;
            tl.dsShift = tl.lastDs + 1 - cand.ds;
            tl.switched = true;
            // the player's time runs on where it stopped - also when the new source is a few seconds
            // behind (they come twice) or the ad's time is skipped
            const shift = tl.pdtShift;
            if (cand.pdt !== null && tl.outEnd) tl.pdtShift = tl.outEnd - cand.pdt;
            if (overlap) {
                // the recording goes back in time: by the source's time the player's segments now end where
                // it begins. What comes twice, and the black before, the player is now behind live in addition.
                if (cand.pdt !== null) tl.lastEnd = cand.pdt;
                tl.debt = Math.min(T.archiveMaxDebt, tl.debt + Math.max(0, tl.pdtShift - shift));
            } else if (tl.debt > 0 && cand.pdt !== null && tl.lastEnd) {
                // made up by align as far as this source reaches. One behind live itself (e.g. a proxy) may not
                // reach far enough: the rest at the next change, mostly back to the player's own session. At
                // the live edge there is nothing left to make up.
                const newest = segs[segs.length - 1];
                const behind = newest.pdt !== null && tl.liveEnd > 0 && newest.pdt + newest.dur * 1000 < tl.liveEnd - 1000;
                tl.debt = behind ? Math.max(0, tl.debt - Math.max(0, cand.pdt - tl.lastEnd)) : 0;
                if (tl.debt < 1000) tl.debt = 0;
            } else {
                tl.debt = 0;
            }
        }
        return true;
    }

    // Without the ads: the live segments after the ad (ad over) or before it (ad running) - one
    // contiguous run, as segment numbers are implicit in HLS.
    function liveRun(segs) {
        let firstAd = -1, lastAd = -1;
        segs.forEach(function (s, i) {
            if (!s.ad) return;
            if (firstAd < 0) firstAd = i;
            lastAd = i;
        });
        if (lastAd < 0) return segs;
        return lastAd < segs.length - 1 ? segs.slice(lastAd + 1) : segs.slice(0, firstAd);
    }

    // The playlist for the player's request `url` from source `id` (null: source not usable yet).
    // strip: leave out ad segments and ad tags. force: switch even if the source has nothing newer.
    // overlap: the recording (see align).
    function serve(ctx, url, id, src, opts) {
        opts = opts || {};
        const tl = ctx.tl;
        const segs = opts.strip ? liveRun(src.segs) : src.segs;
        if (!segs.length) return null;
        if (tl.source !== id) {
            // a source that stays behind for long is taken anyway (a few seconds repeat) - not the
            // recording: it would only repeat what the player has seen, then wait again
            const waited = !opts.overlap && ctx.wait && ctx.wait.id === id && Date.now() - ctx.wait.since > 6000;
            if (!switchTo(tl, id, segs, opts.force || waited, opts.overlap)) {
                if (!ctx.wait || ctx.wait.id !== id) ctx.wait = {id: id, since: Date.now()};
                return null;
            }
            ctx.wait = null;
        } else if ((tl.switched || opts.strip) && tl.lastOut >= 0) {
            // same source, but cut-out ads leave a gap in the numbering: continue behind a discontinuity
            const next = segs.find(function (s) { return s.seq + tl.offset > tl.lastOut; });
            if (next && next.seq + tl.offset > tl.lastOut + 1) switchTo(tl, id, segs, true);
        }
        const verbatim = !tl.switched && id === ctx.nativeId && !opts.strip;
        return emit(ctx, url, src, segs, !!opts.strip, verbatim ? src.text : null);
    }

    // The segments of `hist` right before number `out`, without a hole; no ads (black is fine). Without those of `epoch`.
    function endingAt(hist, out, epoch) {
        const prev = [];
        for (let i = hist.length - 1; i >= 0; i--) {
            const e = hist[i];
            if (e.epoch === epoch || e.out >= out) continue;
            if ((e.ad && !isHoldUri(e.uri)) || e.out !== (prev.length ? prev[0].out : out) - 1) break;
            prev.unshift(e);
        }
        return prev;
    }

    // What the player got right before number `out`, whichever quality that was
    function gotBefore(tl, url, out) {
        let best = endingAt(tl.hist.get(url) || [], out, null);
        tl.hist.forEach(function (hist) {
            if (best.length) return;
            best = endingAt(hist, out, null);
        });
        return best;
    }

    function emit(ctx, url, src, segs, strip, verbatim) {
        const tl = ctx.tl;
        const cur = [];
        segs.forEach(function (s) {
            const out = s.seq + tl.offset;
            if (out < tl.boundary) return;
            cur.push({out: out, ds: s.ds + tl.dsShift, disc: s.disc || out === tl.boundary, map: s.map, key: s.key,
                      seq: s.seq, tags: strip ? s.tags.filter(function (l) { return !isAdLine(l); }) : s.tags,
                      uri: s.uri, dur: s.dur, pdt: s.pdt, ad: s.ad, epoch: tl.epoch,
                      opdt: s.pdt !== null ? s.pdt + tl.pdtShift : null});
        });
        const hist = tl.hist.get(url) || [];
        let entries = hist;
        if (cur.length) {
            // keep the end of what the player got from the previous source, so the change is seamless
            let prev = endingAt(hist, cur[0].out, tl.epoch);
            if (!prev.length && cur[0].out === tl.boundary && tl.lastOut >= 0) {
                // a playlist the player has not had since the switch (the other quality): it gets the
                // new source's segments before the switch as well, so the player finds the time it
                // continues from (it used to skip ahead to the switch). Never a number it had before.
                const had = hist.length ? hist[hist.length - 1].out : -Infinity;
                const b = cur[0];
                segs.forEach(function (s) {
                    const out = s.seq + tl.offset;
                    if (out >= tl.boundary || out <= had || s.ad || s.ds + tl.dsShift !== b.ds) return;
                    prev.push({out: out, ds: b.ds - 1, disc: false, map: s.map, key: s.key, seq: s.seq,
                               tags: strip ? s.tags.filter(function (l) { return !isAdLine(l); }) : s.tags,
                               uri: s.uri, dur: s.dur, pdt: s.pdt, ad: false, epoch: tl.epoch - 0.5,
                               opdt: s.pdt !== null ? s.pdt + tl.pdtShift : null});
                });
                // From or to the recording (10 s segments) these would carry other times than the same numbers had in
                // the quality before. Shaka keeps one time per number for all qualities and threw the new playlist
                // away again (the picture stood still): then what the player got before the switch, as it was.
                const got = gotBefore(tl, url, b.out);
                const fits = prev.every(function (e) {
                    const g = got.find(function (x) { return x.out === e.out; });
                    return !g || g.opdt === null || e.opdt === null || Math.abs(g.opdt - e.opdt) < 500;
                });
                if (!fits) prev = got.filter(function (e) { return e.out > had; });
            }
            const room = Math.max(src.segs.length, 4) - cur.length;
            entries = (room > 0 ? prev.slice(-room) : []).concat(cur);
        }
        if (!entries.length) return null;
        tl.hist.set(url, entries);
        // which of them the page has to cover (and mute) once the player shows them ('masked') - it does so
        // a few seconds after the playlist
        tl.adUris = entries.filter(function (e) { return e.ad; }).map(function (e) { return e.uri; });
        for (let i = cur.length - 1; i >= 0; i--) {
            if (cur[i].ad || cur[i].pdt === null) continue;
            tl.contentEnd = Math.max(tl.contentEnd, cur[i].pdt + cur[i].dur * 1000);
            break;
        }
        const last = entries[entries.length - 1];
        if (last.out > tl.lastOut) {
            tl.lastOut = last.out;
            tl.lastDs = last.ds;
            if (last.opdt !== null) tl.outEnd = last.opdt + last.dur * 1000;
            ctx.lagSince = 0;
            tl.fedAt = Date.now();
        }
        if (last.pdt !== null) tl.lastEnd = Math.max(tl.lastEnd, last.pdt + last.dur * 1000);
        const header = strip ? src.header.filter(function (l) { return !isAdLine(l); }) : src.header;
        const text = verbatim || render(header, entries, cur.length && !strip ? src.tail : []);
        tl.texts.set(url, {text: text, at: Date.now()});
        return text;
    }

    // Black, silent segments instead of the ad - as many as real time has passed, so the player's
    // buffer neither runs dry nor grows. The ad's time is skipped: afterwards the stream continues live.
    function hold(ctx, url, src) {
        const tl = ctx.tl;
        const now = Date.now();
        const last = src.segs[src.segs.length - 1];
        if (tl.lastOut < 0) {
            tl.lastOut = src.segs[0].seq - 1;
            tl.lastDs = src.segs[0].ds;
            if (last.pdt !== null) tl.outEnd = last.pdt + last.dur * 1000;
        }
        const count = tl.lastHoldAt ? Math.min(3, Math.max(1, Math.round((now - tl.lastHoldAt) / 1024))) : 2;
        tl.lastHoldAt = now;
        tl.epoch++;
        const entries = [];
        for (let i = 0; i < count; i++) {
            tl.holdSeq++;
            tl.lastOut++;
            tl.lastDs++;
            // on the player's timeline right behind what it has, like every other segment
            entries.push({out: tl.lastOut, ds: tl.lastDs, disc: true, map: null, key: null, seq: tl.lastOut,
                          tags: ['#EXTINF:1.024,live'], uri: HOLD_URL + '?n=' + tl.holdSeq, dur: 1.024, pdt: null,
                          ad: true, epoch: tl.epoch, opdt: tl.outEnd || null});
            if (tl.outEnd) tl.outEnd += 1024;
        }
        tl.source = 'hold';
        tl.switched = true;
        if (last.pdt !== null) tl.lastEnd = Math.max(tl.lastEnd, last.pdt + last.dur * 1000);
        tl.debt = 0;  // after the black the player goes on at the live edge anyway
        // What the player had before stays in its playlist: a segment it has not loaded yet (slow line) would
        // be gone for good - a hole in its buffer the picture then stands in front of. Not the ad itself.
        const list = gotBefore(tl, url, entries[0].out).slice(-12).concat(entries);
        tl.hist.set(url, list);
        tl.adUris = list.filter(function (e) { return e.ad; }).map(function (e) { return e.uri; });
        ctx.lagSince = 0;
        tl.fedAt = Date.now();
        const td = Math.max(2, Math.ceil(parseFloat((src.header.find(function (l) {
            return l.startsWith('#EXT-X-TARGETDURATION:');
        }) || ':2').split(':')[1]) || 2));
        const text = render(['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:' + td, '#EXT-X-MEDIA-SEQUENCE:'], list, []);
        tl.texts.set(url, {text: text, at: Date.now()});
        return text;
    }

    // The hold segment with its timestamps moved on by n * 1.024 s (90 kHz clock, 33 bits).
    let holdBytes = null;
    function holdSegment(n) {
        if (!holdBytes) holdBytes = Uint8Array.from(atob(HOLD_TS), function (c) { return c.charCodeAt(0); });
        const b = holdBytes.slice();
        const shift = (n % 80000) * 92160;
        const WRAP = 8589934592;  // 2^33
        function moveTs(o) {
            let v = ((b[o] >> 1) & 7) * 1073741824 + b[o + 1] * 4194304 + (b[o + 2] >> 1) * 32768 +
                    b[o + 3] * 128 + (b[o + 4] >> 1);
            v = (v + shift) % WRAP;
            b[o] = (b[o] & 0xF1) | ((Math.floor(v / 1073741824) & 7) << 1);
            b[o + 1] = Math.floor(v / 4194304) & 0xFF;
            b[o + 2] = ((Math.floor(v / 32768) & 0x7F) << 1) | 1;
            b[o + 3] = Math.floor(v / 128) & 0xFF;
            b[o + 4] = ((v % 128) << 1) | 1;
        }
        function movePcr(o) {
            let v = b[o] * 33554432 + b[o + 1] * 131072 + b[o + 2] * 512 + b[o + 3] * 2 + (b[o + 4] >> 7);
            v = (v + shift) % WRAP;
            b[o] = Math.floor(v / 33554432) & 0xFF;
            b[o + 1] = Math.floor(v / 131072) & 0xFF;
            b[o + 2] = Math.floor(v / 512) & 0xFF;
            b[o + 3] = Math.floor(v / 2) & 0xFF;
            b[o + 4] = (b[o + 4] & 0x7F) | ((v % 2) << 7);
        }
        for (let i = 0; i + 188 <= b.length; i += 188) {
            if (b[i] !== 0x47) break;
            let p = i + 4;
            const afc = (b[i + 3] >> 4) & 3;
            if (afc & 2) {
                const len = b[p];
                if (len >= 7 && (b[p + 1] & 0x10)) movePcr(p + 2);
                p += 1 + len;
            }
            if (!(afc & 1) || !(b[i + 1] & 0x40)) continue;  // no payload / not the start of a PES packet
            if (p + 19 > i + 188 || b[p] !== 0 || b[p + 1] !== 0 || b[p + 2] !== 1) continue;
            const flags = b[p + 7] >> 6;
            if (flags & 2) moveTs(p + 9);
            if (flags === 3) moveTs(p + 14);
        }
        return b;
    }

    // ---- backup sessions ----
    // opts.clientId: another app's Client-ID ('tv') · opts.ident: own device / session ID of an anonymous backup
    function gqlHeaders(asViewer, opts) {
        opts = opts || {};
        const clientId = opts.clientId || (asViewer && viewer['Client-ID']) || INIT.clientId;
        const h = {'Client-ID': clientId, 'Content-Type': 'text/plain;charset=UTF-8'};
        const ident = !asViewer && opts.ident;
        const device = ident ? ident.device : viewer['X-Device-Id'] || viewer['Device-ID'] || defaultDeviceId;
        h['Device-ID'] = device;
        h['X-Device-Id'] = device;
        h['Client-Session-Id'] = ident ? ident.session : viewer['Client-Session-Id'] || defaultSessionId;
        if (viewer['Client-Version'] && clientId === INIT.clientId) h['Client-Version'] = viewer['Client-Version'];
        if (asViewer) {
            if (viewer.Authorization) h.Authorization = viewer.Authorization;
            if (viewer['Client-Integrity']) h['Client-Integrity'] = viewer['Client-Integrity'];
        }
        return h;
    }

    // GQL through the page as a fallback: requests from the worker sometimes get "server error".
    function relayFetch(url, init) {
        if (!channel || INIT.relay === false) return Promise.resolve(null);
        const id = 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2);
        return new Promise(function (resolve) {
            const timer = setTimeout(function () { relayed.delete(id); resolve(null); }, T.fetch);
            relayed.set(id, function (d) {
                clearTimeout(timer);
                relayed.delete(id);
                resolve(d.error ? null : new Response(d.body, {status: d.status || 200}));
            });
            report('fetch-request', {id: id, url: url, init: {method: init.method, headers: init.headers, body: init.body}});
        });
    }

    async function gql(body, asViewer, opts) {
        const init = {method: 'POST', headers: gqlHeaders(asViewer, opts), body: JSON.stringify(body)};
        let r = null, json = null;
        try {
            r = await withTimeout(realFetch(GQL_URL, init));
            if (r.ok) json = await r.json();
        } catch (e) {}
        if (!json || (json.errors && !json.data)) {
            const relay = await relayFetch(GQL_URL, init);
            if (relay && relay.ok) json = await relay.json();
        }
        if (!json) throw new Error(r ? 'GQL HTTP ' + r.status : 'GQL nicht erreichbar');
        return json;
    }

    function tokenUntil(value) {
        try {
            const exp = JSON.parse(value).expires;
            if (exp) return Math.min(exp * 1000 - 60000, Date.now() + 15 * 60000);
        } catch (e) {}
        return Date.now() + 5 * 60000;
    }

    // Anonymous backups ask with a device / session ID of their own (INIT.freshIdentity): Twitch decides
    // ads per device, too, and the viewer's own ID is not linked to every backup. A new one after ads.
    function identityFor(ctx, type) {
        if (!INIT.freshIdentity) return null;
        if (!ctx.ids) ctx.ids = new Map();
        let id = ctx.ids.get(type);
        if (!id) {
            id = {device: randomHex(32), session: randomHex(16)};
            ctx.ids.set(type, id);
        }
        return id;
    }

    function newIdentity(ctx, type) {
        if (!INIT.freshIdentity || !ctx.ids) return false;
        ctx.ids.delete(type);
        tokens.delete(ctx.key + '|' + type);
        return true;
    }

    function tokenBody(variables, persisted) {
        return persisted
            ? {operationName: 'PlaybackAccessToken', variables: variables, extensions: {persistedQuery: {version: 1, sha256Hash: PAT_HASH}}}
            : {operationName: 'PlaybackAccessToken_Template', query: GQL_QUERY, variables: variables};
    }

    async function getToken(ctx, type) {
        const key = ctx.key + '|' + type;
        const cached = tokens.get(key);
        if (cached && cached.until > Date.now()) return cached;
        const pt = parseType(type);
        const variables = {isLive: !ctx.vod, login: ctx.vod ? '' : ctx.login, isVod: !!ctx.vod, vodID: ctx.vod || '',
                           playerType: pt.playerType, platform: pt.platform};
        const cid = pt.clientId !== INIT.clientId ? pt.clientId : null;
        const opts = {clientId: cid, ident: identityFor(ctx, type)};
        let error = 'kein Token';
        // anonymous first; with the viewer's login only if Twitch refuses (e.g. sub-only streams). A token
        // belongs to its Client-ID, so only try asViewer when the viewer's Client-ID matches.
        for (const asViewer of [false, true]) {
            if (asViewer && (!viewer.Authorization || (cid && viewer['Client-ID'] !== cid))) break;
            // the query itself first; if Twitch does not take it (errors, no token), the stored query of the web player
            for (const persisted of [false, true]) {
                const j = await gql(tokenBody(variables, persisted), asViewer, opts);
                const t = j && j.data && (j.data.streamPlaybackAccessToken || j.data.videoPlaybackAccessToken);
                if (t && t.authorization && t.authorization.isForbidden) {
                    error = 'forbidden ' + (t.authorization.forbiddenReasonCode || '');
                    break;
                }
                if (t && t.value && t.signature) {
                    const token = {value: t.value, signature: t.signature, until: tokenUntil(t.value)};
                    tokens.set(key, token);
                    return token;
                }
                if (j && j.errors && j.errors.length) error = String(j.errors[0].message || error);
            }
        }
        throw new Error(error);
    }

    // ---- playlist proxy (INIT.proxyMode / event 'proxy') ----
    // v1 (https://...): master playlist from the proxy (luminous.dev).
    // v2 (httpproxy://[user:pass@]host:port): full HTTP CONNECT proxy via host bridge for anonymous GQL
    // token, usher master playlist AND every media playlist refresh (*.playlist.ttvnw.net) – video segments
    // and viewer credentials never go through any proxy.
    function proxyMasterUrl(base, login) {
        const ch = encodeURIComponent(login);
        const u = new URL(base.indexOf('{channel}') !== -1 ? base.split('{channel}').join(ch) : base.replace(/\/+$/, '') + '/live/' + ch);
        ['allow_source', 'allow_audio_only', 'fast_bread'].forEach(function (k) {
            if (!u.searchParams.has(k)) u.searchParams.set(k, 'true');
        });
        return u.href;
    }

    function isTwitchUrl(uri) {
        try {
            const u = new URL(uri);
            // live-video.net: Twitch's newer playlist / video hosts (Amazon IVS), also in usher's master playlists
            return u.protocol === 'https:' && /(^|\.)(ttvnw\.net|live-video\.net|twitch\.tv)$/i.test(u.hostname);
        } catch (e) {
            return false;
        }
    }

    // every URI in the master playlist absolute and Twitch's (so it can go to the player as it is)
    function trustedMaster(text) {
        if (text.indexOf('#EXTM3U') !== 0) return false;
        const lines = text.split('\n');
        let any = false;
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            if (!line) continue;
            if (line.charAt(0) !== '#') {
                if (!isTwitchUrl(line)) return false;
                any = true;
            } else {
                const m = line.match(/URI="([^"]*)"/);
                if (m && !isTwitchUrl(m[1])) return false;
            }
        }
        return any;
    }

    // Tunnel a single Twitch playlist/GQL request through a v2 httpproxy:// via the app's main process.
    function httpProxyFetch(proxy, url, opts) {
        opts = opts || {};
        if (!channel) return Promise.reject(new Error('Proxy-Brücke nicht verfügbar'));
        const id = 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2);
        const timeoutMs = opts.timeoutMs || T.fetch;
        return new Promise(function (resolve, reject) {
            const timer = setTimeout(function () {
                proxyRelayed.delete(id);
                reject(new Error('Proxy-Zeitlimit'));
            }, timeoutMs + 1000);
            proxyRelayed.set(id, function (d) {
                clearTimeout(timer);
                proxyRelayed.delete(id);
                if (!d || d.error || !d.ok) {
                    reject(new Error((d && d.error) || ('Proxy HTTP ' + ((d && d.status) || 0))));
                } else {
                    resolve(String(d.body || ''));
                }
            });
            report('proxy-fetch', {
                id: id,
                req: {
                    proxy: proxy,
                    url: url,
                    method: opts.method || 'GET',
                    headers: opts.headers || {},
                    body: opts.body || null,
                    timeoutMs: timeoutMs
                }
            });
        });
    }

    // 'always' with a v2 httpproxy: the player's own media playlists come through it, too. A proxy that
    // failed is paused (T.proxyCooldown) - meanwhile they come directly, else every refresh would wait
    // for a hanging proxy until its timeout and the stream stalled.
    function alwaysProxyOf(ctx) {
        const px = proxyMode === 'always' && ctx && ctx.alwaysHttpProxy;
        return px && !(proxyState.pausedUntil.get(px) > Date.now()) ? px : null;
    }

    async function fetchNativeText(ctx, url) {
        const px = alwaysProxyOf(ctx);
        if (px) {
            try {
                return await httpProxyFetch(px, url);
            } catch (e) {
                pauseProxy(px);
                report('backup-result', {type: 'proxy', result: 'fehler', error: String(e && e.message || e)});
            }
        }
        return fetchText(url);
    }

    async function httpProxyMaster(base, login, usherTemplate) {
        const dev = randomHex(32);
        const ses = randomHex(16);
        const variables = {isLive: true, login: login, isVod: false, vodID: '', playerType: 'site', platform: 'web'};
        const headers = {
            'Client-ID': INIT.clientId,
            'Content-Type': 'text/plain;charset=UTF-8',
            'Device-ID': dev,
            'X-Device-Id': dev,
            'Client-Session-Id': ses
        };
        let tok = null, error = 'Proxy: kein Token';
        // the stored query of the web player first, then the query itself - also when the first one
        // fails outright (HTTP error, no JSON), not only when it brings no token
        for (const persisted of [true, false]) {
            let j = null;
            try {
                j = JSON.parse(await httpProxyFetch(base, GQL_URL, {
                    method: 'POST',
                    headers: headers,
                    body: JSON.stringify(tokenBody(variables, persisted))
                }));
            } catch (e) {
                error = String(e && e.message || e);
                continue;
            }
            const t = j && j.data && j.data.streamPlaybackAccessToken;
            if (t && t.authorization && t.authorization.isForbidden) throw new Error('Proxy: forbidden ' + (t.authorization.forbiddenReasonCode || ''));
            if (t && t.value && t.signature) {
                tok = t;
                break;
            }
        }
        if (!tok) throw new Error(error);
        const u = usherTemplate
            ? new URL(usherTemplate)
            : new URL('https://usher.ttvnw.net/api/channel/hls/' + encodeURIComponent(login) + '.m3u8?allow_source=true&allow_audio_only=true&fast_bread=true&player_backend=mediaplayer&playlist_include_framerate=true&reassignments_supported=true&supported_codecs=h264');
        u.searchParams.set('sig', tok.signature);
        u.searchParams.set('token', tok.value);
        u.searchParams.set('p', String(Math.floor(Math.random() * 1e7)));
        u.searchParams.set('play_session_id', randomHex(32));
        const text = await httpProxyFetch(base, u.href);
        if (!trustedMaster(text)) throw new Error('keine Twitch-Playlist');
        const variants = parseVariants(text, u.href);
        if (!variants.length) throw new Error('keine Varianten');
        return {base: base, text: text, variants: variants, httpProxy: base};
    }

    // A proxy whose own playlist carries an ad (its country shows ads, too) is no way out: with [want]
    // (fallback during an ad break) the media playlist of that quality decides as well, so the first
    // AD-FREE proxy wins - not the first one that answers. Each failing proxy pauses on its own.
    async function proxyMaster(login, usherTemplate, want) {
        const now = Date.now();
        const usable = proxyUrls.filter(function (p) { return !(proxyState.pausedUntil.get(p) > now); });
        if (!usable.length) {
            const e = new Error('Proxys pausieren');
            e.until = proxyResumeAt();
            throw e;
        }
        async function ask(base) {
            try {
                let m;
                if (isHttpProxy(base)) {
                    m = await httpProxyMaster(base, login, usherTemplate);
                } else {
                    const url = proxyMasterUrl(base, login);
                    const r = await withTimeout(realFetch(url, {credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer'}));
                    if (!r.ok) throw new Error('HTTP ' + r.status);
                    const text = await r.text();
                    if (!trustedMaster(text)) throw new Error('keine Twitch-Playlist');
                    const variants = parseVariants(text, url);
                    if (!variants.length) throw new Error('keine Varianten');
                    m = {base: base, text: text, variants: variants, httpProxy: null};
                }
                if (want) {
                    const v = pickVariant(m.variants, want);
                    if (!v) throw new Error('kein passender Codec (' + want.family + ')');
                    const mt = m.httpProxy ? await httpProxyFetch(m.httpProxy, v.uri) : await withTimeout(fetchText(v.uri));
                    const mp = parseMedia(mt, v.uri);
                    if (!mp.segs.length || mp.ended) throw new Error('leere Playlist');
                    if ((hasAds(mt) || mp.segs.some(function (seg) { return seg.ad; })) && !adOver(mp, mt, 1)) throw new Error('Werbung');
                }
                return m;
            } catch (e) {
                proxyState.pausedUntil.set(base, Date.now() + T.proxyCooldown);
                report('backup-result', {type: 'proxy', result: 'fehler', proxy: proxyLabel(base), error: String(e && e.message || e)});
                throw e;
            }
        }
        // the one that worked last time first, else all others at once (the first answer wins)
        let rest = usable;
        if (proxyState.good && usable.indexOf(proxyState.good) !== -1) {
            try {
                return await ask(proxyState.good);
            } catch (e) {}
            rest = usable.filter(function (p) { return p !== proxyState.good; });
        }
        const got = await firstGood(rest.map(ask), function () { return true; }, T.fetch + 500);
        if (!got.length) throw new Error('kein Proxy erreichbar');
        proxyState.good = got[0].base;
        return got[0];
    }

    function pauseProxy(base) {
        if (!base) return;
        proxyState.pausedUntil.set(base, Date.now() + T.proxyCooldown);
        if (proxyState.good === base) proxyState.good = null;
    }

    // when the first paused proxy may be asked again (now, if one is usable)
    function proxyResumeAt() {
        const now = Date.now();
        let at = Infinity;
        proxyUrls.forEach(function (p) { at = Math.min(at, Math.max(now, proxyState.pausedUntil.get(p) || 0)); });
        return isFinite(at) ? at : now + T.proxyCooldown;
    }

    // for logs: host[:port], never the credentials of an httpproxy:// address
    function proxyLabel(base) {
        if (!base) return '';
        if (isHttpProxy(base)) return base.replace(/^httpproxy:\/\/([^/]*@)?/i, '').split('/')[0];
        try { return new URL(base.split('{channel}').join('x')).host; } catch (e) { return '?'; }
    }

    // ---- the broadcast's recording (INIT.archive / event 'archive-mode') ----
    // Twitch records a live stream while it runs (the archive VOD, if the channel keeps recordings). Its
    // playlist holds the whole broadcast in 10 s segments, a few seconds behind the live edge, without the
    // ads stitched into the live playlists. Looked up anonymously, with a device ID of its own; with the
    // viewer's login only if Twitch keeps the recording for subscribers. Some channels have Twitch hide
    // the recording while they are live (no archiveVideo, Dec 2026) - it is written all the same, on the
    // VOD CDN under a path of login, broadcast ID and start time; the host is that of the channel's last
    // recording. Only its newest segments are ever handed on: what is live right now.
    const ARCHIVE_QUERY = 'query ArchiveVideo($login: String!) { user(login: $login) { stream { id createdAt archiveVideo { id } } ' +
                          'videos(first: 1, type: ARCHIVE, sort: TIME) { edges { node { seekPreviewsURL } } } } }';
    const ARCHIVE_TAIL = 6;  // the recording's newest segments handed on
    // VOD CDN hosts seen in Dec 2026, for a channel without a recording of its own to tell its host
    const ARCHIVE_HOSTS = ['d2nvs31859zcd8.cloudfront.net', 'd2vi6trrdongqn.cloudfront.net', 'd3fi1amfgojobc.cloudfront.net',
                           'd3stzm2eumvgb4.cloudfront.net', 'd1m7jfoe9zdc1j.cloudfront.net', 'dgeft87wbj63p.cloudfront.net',
                           'd3vd9lfkzbru3h.cloudfront.net'];
    const ARCHIVE_HOST = /^[a-z0-9-]+\.cloudfront\.net$/i;  // the app lets the player read these (CORS)

    function archiveState(ctx) {
        if (!ctx.archive) {
            ctx.archive = {id: 'archive:' + (++sessionSeq), key: null, vod: null, cdn: false, variants: null, retryAt: 0,
                           errors: 0, opening: null, texts: new Map(), last: null, pending: false};
        }
        return ctx.archive;
    }

    function noteArchive(a, result, extra) {
        if (a.last === result) return;  // only changes
        a.last = result;
        report('backup-result', Object.assign({type: 'archive', result: result}, extra || {}));
    }

    // what the log tells about the recording: Twitch's video ID, or that it was found on the CDN
    function archiveInfo(a, extra) {
        return Object.assign(a.cdn ? {cdn: true} : {vod: a.vod}, extra || {});
    }

    async function archiveToken(ctx, vod, asViewer) {
        const variables = {isLive: false, login: '', isVod: true, vodID: vod, playerType: 'site', platform: 'web'};
        const opts = asViewer ? undefined : {ident: identityFor(ctx, 'archive')};
        for (const persisted of [false, true]) {
            const j = await gql(tokenBody(variables, persisted), asViewer, opts);
            const t = j && j.data && j.data.videoPlaybackAccessToken;
            if (t && t.value && t.signature) return t;
        }
        throw new Error('kein Token');
    }

    function archiveError(message, cooldown) {
        const e = new Error(message);
        e.cooldown = cooldown;
        return e;
    }

    // The recording's qualities through usher, with a token of its own: [] - none (the reason in out.error)
    async function usherArchive(ctx, vod, out) {
        let codecs = 'h264';
        try { codecs = new URL(ctx.usher).searchParams.get('supported_codecs') || codecs; } catch (e) {}
        out.error = 'keine Varianten';
        for (const asViewer of [false, true]) {
            if (asViewer && !viewer.Authorization) break;
            try {
                const tok = await archiveToken(ctx, vod, asViewer);
                const u = new URL('https://usher.ttvnw.net/vod/' + vod + '.m3u8');
                const p = u.searchParams;
                p.set('allow_source', 'true');
                p.set('allow_audio_only', 'true');
                p.set('player_backend', 'mediaplayer');
                p.set('playlist_include_framerate', 'true');
                p.set('supported_codecs', codecs);
                p.set('sig', tok.signature);
                p.set('token', tok.value);
                p.set('p', String(Math.floor(Math.random() * 1e7)));
                p.set('play_session_id', randomHex(32));
                const variants = parseVariants(await fetchText(u.href), u.href);
                if (variants.length) return variants;
            } catch (e) {
                out.error = String(e && e.message || e);  // HTTP 403: for subscribers only - once more with the login
            }
        }
        return [];
    }

    async function sha1Hex(text) {
        const subtle = typeof crypto !== 'undefined' && crypto && crypto.subtle;
        if (!subtle) return '';
        const bytes = new Uint8Array(await subtle.digest('SHA-1', new TextEncoder().encode(text)));
        let hex = '';
        for (let i = 0; i < bytes.length; i++) hex += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
        return hex;
    }

    // The running recording on the VOD CDN, without Twitch's link to it: https://<host>/<first 20 hex of
    // sha1(name)>_<name>/<quality>/index-dvr.m3u8, name = <login>_<broadcast ID>_<start in Unix seconds>
    // (createdAt of the broadcast, a second or two off at times). Its qualities are the live stream's (the
    // folders are named as VIDEO in the live master playlist). null: not found.
    async function cdnArchive(ctx, user, stream) {
        const id = String(stream.id || '');
        const start = Date.parse(stream.createdAt || '');
        const login = String(ctx.login || '').toLowerCase();
        if (!/^\d{1,20}$/.test(id) || !isFinite(start) || !/^[a-z0-9_]{1,40}$/.test(login)) return null;
        let host = '';
        try { host = new URL(user.videos.edges[0].node.seekPreviewsURL).hostname; } catch (e) {}
        const t0 = Math.floor(start / 1000);
        const rounds = [];
        if (ARCHIVE_HOST.test(host)) rounds.push([0, -1, 1, -2, 2].map(function (d) { return {host: host, ts: t0 + d}; }));
        rounds.push(ARCHIVE_HOSTS.filter(function (h) { return h !== host; }).map(function (h) { return {host: h, ts: t0}; }));
        for (const round of rounds) {
            const found = await Promise.all(round.map(async function (c) {
                const name = login + '_' + id + '_' + c.ts;
                const hash = (await sha1Hex(name)).slice(0, 20);
                if (!hash) return null;
                const base = 'https://' + c.host + '/' + hash + '_' + name + '/';
                try {
                    return /^#EXTM3U/.test(await fetchText(base + 'chunked/index-dvr.m3u8')) ? base : null;
                } catch (e) {
                    return null;
                }
            }));
            const base = found.find(Boolean);
            if (base) return {key: base, vod: null, cdn: true, variants: cdnVariants(ctx, base)};
        }
        return null;
    }

    function cdnVariants(ctx, base) {
        const live = (ctx.liveVariants || []).filter(function (v) { return /^[a-z0-9_]{1,40}$/i.test(v.group || ''); });
        const list = live.length ? live : [{res: '', fps: 0, height: 0, family: '', name: '', group: 'chunked'}];
        return list.map(function (v) {
            const uri = base + v.group + '/index-dvr.m3u8';
            return {uri: uri, raw: uri, res: v.res, fps: v.fps, height: v.height, family: v.family, name: v.name, group: v.group};
        });
    }

    // Which recording, and its qualities: Twitch's own (usher), else the one on the CDN
    async function openArchive(ctx) {
        const j = await gql({operationName: 'ArchiveVideo', query: ARCHIVE_QUERY, variables: {login: ctx.login}}, false,
                            {ident: identityFor(ctx, 'archive')});
        const user = j && j.data && j.data.user;
        const stream = user && user.stream;
        if (!stream) throw archiveError(j && j.errors && j.errors.length ? String(j.errors[0].message || 'GQL') : 'offline');
        const video = stream.archiveVideo;
        const out = {error: 'keine Aufzeichnung'};
        if (video && /^\d{1,15}$/.test(String(video.id))) {
            const vod = String(video.id);
            const variants = await usherArchive(ctx, vod, out);
            if (variants.length) return {key: 'vod:' + vod, vod: vod, cdn: false, variants: variants};
        }
        const cdn = await cdnArchive(ctx, user, stream);
        if (cdn) return cdn;
        throw archiveError(out.error, T.archiveCooldown);
    }

    function ensureArchive(ctx) {
        const a = archiveState(ctx);
        if (a.variants) return Promise.resolve(a);
        if (!a.opening) {
            a.opening = openArchive(ctx).then(function (o) {
                if (a.key !== o.key) a.texts.clear();
                a.key = o.key;
                a.vod = o.vod;
                a.cdn = o.cdn;
                a.variants = o.variants;
                return a;
            }).finally(function () { a.opening = null; });
        }
        return a.opening;
    }

    // The recording's newest ARCHIVE_TAIL segments as a playlist of their own: numbered, discontinuities
    // counted and with the init segment in effect, as in the whole recording; the target duration of the
    // live playlist (Shaka refreshes by it). Each segment gets its time on the live stream's clock - TS
    // recordings carry it (EXT-X-PROGRAM-DATE-TIME), for fMP4 ones it comes from the segment's place in
    // the broadcast: the live playlist tells where broadcast second 0 lies (ctx.elapsedBase), else the
    // time the recording was last written (ID3-EQUIV-TDTG, about the end of its newest segment).
    function parseArchive(ctx, text, base) {
        const lines = text.split(/\r?\n/);
        const uris = [];
        let firstSeg = -1;
        for (let i = 0; i < lines.length; i++) {
            const l = lines[i].trim();
            if (!l) continue;
            if (l.charAt(0) !== '#') uris.push(i);
            if (firstSeg < 0 && (l.charAt(0) !== '#' || SEG_TAG.test(l))) firstSeg = i;
        }
        const drop = Math.max(0, uris.length - ARCHIVE_TAIL);
        const cut = drop ? uris[drop - 1] + 1 : Math.max(0, firstSeg);
        let seq = 0, ds = 0, map = null, key = null, version = '#EXT-X-VERSION:3', elapsed = 0, pos = 0, written = NaN;
        for (let i = 0; i < cut; i++) {
            const l = lines[i].trim();
            if (l.startsWith('#EXT-X-VERSION:')) version = l;
            else if (l.startsWith('#ID3-EQUIV-TDTG:')) {
                const t = l.slice(16).trim();
                written = Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(t) ? t : t + 'Z');
            }
            else if (l.startsWith('#EXT-X-TWITCH-ELAPSED-SECS:')) elapsed = parseFloat(l.slice(27)) || 0;
            else if (l.startsWith('#EXT-X-MEDIA-SEQUENCE:')) seq = parseInt(l.slice(22), 10) || 0;
            else if (l.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) ds = parseInt(l.slice(30), 10) || 0;
            else if (l === '#EXT-X-DISCONTINUITY') ds++;
            else if (l.startsWith('#EXT-X-MAP:')) map = l;
            else if (l.startsWith('#EXT-X-KEY:')) key = /METHOD=NONE/.test(l) ? null : l;
            else if (l.startsWith('#EXTINF:')) pos += parseFloat(l.slice(8)) || 0;
        }
        const head = ['#EXTM3U', version, '#EXT-X-TARGETDURATION:' + Math.max(2, ctx.td || 6), '#EXT-X-MEDIA-SEQUENCE:' + (seq + drop)];
        if (ds) head.push('#EXT-X-DISCONTINUITY-SEQUENCE:' + ds);
        if (map) head.push(map);
        if (key) head.push(key);
        const p = parseMedia(head.concat(lines.slice(cut)).join('\n'), base);
        if (p.segs.length && p.segs.some(function (s) { return s.pdt === null; })) {
            let at = elapsed + pos;  // where the first segment lies in the broadcast (s)
            let zero = typeof ctx.elapsedBase === 'number' ? ctx.elapsedBase : null;
            if (zero === null && isFinite(written)) {
                const total = p.segs.reduce(function (n, s) { return n + s.dur; }, 0);
                zero = written - (at + total) * 1000;
            }
            if (zero !== null) {
                p.segs.forEach(function (s) {
                    if (s.pdt === null) s.pdt = zero + at * 1000;
                    at += s.dur;
                });
            }
        }
        return p;
    }

    // The recording's playlist for the variant the player plays: {id, parsed, res, behind} - null: not
    // usable right now (the reason goes to the log; a recording that is missing or of another format is
    // asked again after T.archiveCooldown).
    async function archivePlaylist(ctx, want) {
        if (!archiveOn || !ctx.login || ctx.vod) return null;
        const a = archiveState(ctx);
        if (a.retryAt > Date.now()) return null;
        try {
            await ensureArchive(ctx);
            let v, text;
            for (;;) {
                v = pickVariant(a.variants || [], want);
                if (!v) throw archiveError('kein passender Codec (' + want.family + ')', T.archiveCooldown);
                const cached = a.texts.get(v.uri);
                if (cached && Date.now() - cached.at < T.archiveRefresh) {
                    text = cached.text;
                    break;
                }
                try {
                    text = await fetchText(v.uri);
                } catch (e) {
                    // a quality the recording found on the CDN lacks (they come from the live stream): the next one
                    if (a.cdn && a.variants && a.variants.length > 1 && /^HTTP 40[34]$/.test(String(e && e.message))) {
                        a.variants = a.variants.filter(function (x) { return x !== v; });
                        continue;
                    }
                    a.variants = null;  // next time with a new token
                    throw e;
                }
                a.texts.set(v.uri, {at: Date.now(), text: text});
                break;
            }
            const parsed = parseArchive(ctx, text, v.uri);
            if (parsed.ended) {
                a.variants = null;  // a new broadcast has a recording of its own
                throw archiveError('beendet');
            }
            if (!parsed.segs.length) throw archiveError('leere Playlist');
            if (parsed.segs.some(function (s) { return s.pdt === null; })) throw archiveError('ohne Zeitstempel');
            if (hasAds(text) || parsed.segs.some(function (s) { return s.ad; })) throw archiveError('Werbung');
            // the player's decoder: an MPEG-TS stream cannot take fMP4 segments, nor the other way round
            const fmp4 = parsed.segs.some(isFmp4Seg);
            const liveFmp4 = ctx.fmp4 !== undefined ? ctx.fmp4 : !!ctx.adFmp4;
            if (fmp4 !== liveFmp4) throw archiveError('anderes Format (' + (fmp4 ? 'fMP4' : 'MPEG-TS') + ')', T.archiveCooldown);
            const newest = parsed.segs[parsed.segs.length - 1];
            const behind = ctx.liveEnd ? Math.max(0, ctx.liveEnd - (newest.pdt + newest.dur * 1000)) : 0;
            if (behind > T.archiveMaxBehind) throw archiveError('zu weit hinter live (' + Math.round(behind / 1000) + ' s)');
            a.errors = 0;
            noteArchive(a, 'frei', archiveInfo(a, {res: v.res, hinter: Math.round(behind / 1000)}));
            return {type: 'archive', id: a.id, parsed: parsed, res: v.res, behind: behind};
        } catch (e) {
            a.errors++;
            a.retryAt = Date.now() + (e && e.cooldown || Math.min(T.archiveCooldown, 2500 * Math.pow(2, a.errors - 1)));
            noteArchive(a, 'fehler', {error: String(e && e.message || e)});
            return null;
        }
    }

    // While the player is on the recording (event 'archive'): the page shows a hint instead of black
    function setArchive(ctx, on, extra) {
        if (!on) ctx.archiveKeepSince = 0;  // the next wait for the recording may keep the playlist again
        if (!!ctx.archiveSince === on) return;
        ctx.archiveSince = on ? Date.now() : 0;
        report('archive', Object.assign({on: on}, extra || {}));
    }

    // What the recording needs from the live playlist: its target duration, its live edge, and where
    // broadcast second 0 lies on the stream's clock (EXT-X-TWITCH-ELAPSED-SECS is the place of its first
    // segment in the broadcast).
    function noteLive(ctx, p) {
        const tdLine = p.header.find(function (l) { return l.startsWith('#EXT-X-TARGETDURATION:'); });
        const td = tdLine ? parseFloat(tdLine.slice(22)) : 0;
        if (td > 0) ctx.td = Math.ceil(td);
        const lastSeg = p.segs[p.segs.length - 1];
        if (lastSeg && lastSeg.pdt !== null) ctx.liveEnd = lastSeg.pdt + lastSeg.dur * 1000;
        if (ctx.tl) ctx.tl.liveEnd = ctx.liveEnd;  // switchTo: is a source behind live itself?
        const first = p.segs[0];
        const el = p.header.find(function (l) { return l.startsWith('#EXT-X-TWITCH-ELAPSED-SECS:'); });
        if (el && first && first.pdt !== null && !first.ad) {
            const secs = parseFloat(el.slice(27));
            if (isFinite(secs)) ctx.elapsedBase = first.pdt - secs * 1000;
        }
    }

    async function openSession(ctx, type, old, want) {
        if (type === 'proxy') {
            const m = await proxyMaster(ctx.login, ctx.usher, want);
            return {id: ++sessionSeq, type: type, variants: m.variants, base: m.base, httpProxy: m.httpProxy || null,
                    retryAt: 0, errors: old ? old.errors : 0, cleanLooks: 0, firstClean: 0, lastLook: 0,
                    adSince: 0, trusted: false, last: old ? old.last : null, stalledAt: 0};
        }
        const token = await getToken(ctx, type);
        const u = new URL(ctx.usher);  // the player's own request, so codecs, low latency etc. match
        u.searchParams.set('sig', token.signature);
        u.searchParams.set('token', token.value);
        u.searchParams.set('p', String(Math.floor(Math.random() * 1e7)));
        u.searchParams.set('play_session_id', randomHex(32));
        const master = await fetchText(u.href);
        const variants = parseVariants(master, u.href);
        if (!variants.length) throw new Error('keine Varianten');
        const ident = ctx.ids && ctx.ids.get(type) ? Object.assign({}, ctx.ids.get(type)) : null;
        return {id: ++sessionSeq, type: type, variants: variants, ident: ident, clientId: clientFor(type),
                retryAt: 0, errors: old ? old.errors : 0, cleanLooks: 0, firstClean: 0, lastLook: 0,
                adSince: 0, trusted: false, last: old ? old.last : null, stalledAt: 0};
    }

    function note(ctx, s, result, extra) {
        if (s.last === result) return;  // only changes, not every 2 s
        s.last = result;
        report('backup-result', Object.assign({type: s.type, result: result}, extra || {}));
    }

    // the proxy stands in a country without ads: one ad-free look is enough
    function proven(s) {
        return isLq(s.type) || s.type === 'proxy' || s.trusted || (s.cleanLooks >= 2 && Date.now() - s.firstClean >= T.proof);
    }

    function fail(ctx, type, s, error, cooldown) {
        s = s || {id: 0, type: type, errors: 0, last: null};
        s.variants = null;
        s.errors = (s.errors || 0) + 1;
        s.cleanLooks = 0;
        s.retryAt = Date.now() + (cooldown || Math.min(60000, T.errorCooldown * Math.pow(2, s.errors - 1)));
        ctx.sessions.set(type, s);
        note(ctx, s, 'fehler', {error: error});
    }

    // The backup's playlist for the variant the player asked for (null: not usable right now).
    async function backupPlaylist(ctx, type, want, respectCooldown) {
        let s = ctx.sessions.get(type);
        const now = Date.now();
        if (s && s.stalledAt && now - s.stalledAt < T.stalled) return null;
        if (respectCooldown && s && s.retryAt > now) return null;
        for (let attempt = 0; attempt < 2; attempt++) {
            const fresh = !s || !s.variants;
            try {
                if (fresh) {
                    s = await openSession(ctx, type, s, want);
                    ctx.sessions.set(type, s);
                }
                const v = pickVariant(s.variants, want);
                if (!v) {
                    fail(ctx, type, s, 'kein passender Codec (' + want.family + ')', T.forbidden);
                    return null;
                }
                const text = s.httpProxy ? await httpProxyFetch(s.httpProxy, v.uri) : await fetchText(v.uri);
                const parsed = parseMedia(text, v.uri);
                if (!parsed.segs.length || parsed.ended) throw new Error('leere Playlist');
                learnFormat(ctx, parsed.segs, false);
                const rawAds = hasAds(text);
                const segAds = parsed.segs.some(function (seg) { return seg.ad; });
                // A backup whose own ad is over - live segments back at the tail, or only the finished ad's
                // tags left (end time passed / live-return marker) - is usable right away, stripped. Tags of
                // an ad that is announced or still running count as ads, exactly as for the player's own
                // session: else the player would leave its full-quality session for a 360p bridge that
                // carries the very same tags (and its own ad a moment later).
                const over = (rawAds || segAds) && adOver(parsed, text, 1);
                const ads = (rawAds || segAds) && !over;
                const strip = !ads && (rawAds || segAds);
                const lookedAt = Date.now();
                s.lastLook = lookedAt;
                s.errors = 0;
                if (ads) {
                    s.cleanLooks = 0;
                    s.trusted = false;
                    if (!s.adSince) s.adSince = lookedAt;
                    if (adSpoofing && type !== 'proxy') {
                        notifyAdComplete(text, ctx, {isBackup: true, ident: s.ident, clientId: s.clientId}).catch(function () {});
                    }
                    // ask the bridges more often; a proxy with ads pauses on its own (pauseProxy below), the
                    // other proxies may be asked at once
                    s.retryAt = type === 'proxy' ? 0 : lookedAt + (isLq(type) ? T.lqAdCooldown : T.adCooldown);
                    // Hold an ad-marked backup session alive through its short preroll (Purple F-40 / F-61)
                    // instead of throwing it away into a new preroll loop; rotate only after T.rotateAfterAd.
                    const holdSession = type !== 'proxy' && INIT.holdBackups && T.rotateAfterAd > 0 && !(isLq(type) && T.lqAdCooldown === 0);
                    if (type === 'proxy') {
                        pauseProxy(s.base);
                        report('backup-result', {type: 'proxy', result: 'fehler', proxy: proxyLabel(s.base), error: 'Werbung'});
                        s.variants = null;
                        s.httpProxy = null;
                        s.adSince = 0;
                    } else if (!holdSession || lookedAt - s.adSince >= T.rotateAfterAd) {
                        if (newIdentity(ctx, type)) {
                            s.variants = null;
                            s.adSince = 0;
                        }
                    }
                    note(ctx, s, 'werbung', {neu: fresh, endsAt: adEndsAt(text)});
                } else {
                    if (!s.cleanLooks) s.firstClean = s.lastLook;
                    s.cleanLooks++;
                    s.adSince = 0;
                    s.retryAt = 0;
                    note(ctx, s, 'frei', {neu: fresh});
                }
                return {type: type, id: type + ':' + s.id, session: s, parsed: parsed, text: text, ads: ads,
                        strip: strip, lq: isLq(type), res: v.res, want: want, proven: !ads && proven(s)};
            } catch (e) {
                if (!fresh) {  // the old session expired: once more with a new one
                    s.variants = null;
                    s.httpProxy = null;
                    s.adSince = 0;
                    continue;
                }
                const msg = String(e && e.message || e);
                // proxies: each failing one pauses on its own (proxyMaster) - ask again as soon as one is
                // usable, not after a growing error cooldown (up to 60 s of black in a long break)
                const cooldown = type === 'proxy' ? Math.max(500, (e && e.until || proxyResumeAt()) - Date.now())
                    : /forbidden/i.test(msg) ? T.forbidden : 0;
                fail(ctx, type, s, msg, cooldown);
                return null;
            }
        }
        return null;
    }

    // Re-poll already-open backup sessions that had ads (no new tokens!) when nothing is clean yet
    // (Purple F-59): as soon as a held backup's short preroll ends, it takes over the rest of a long midroll.
    async function recheckHeldBackups(ctx, want, exclude) {
        if (!INIT.holdBackups) return [];
        const now = Date.now();
        const held = TYPES.map(function (t) { return ctx.sessions.get(t); }).filter(function (s) {
            return s && s.type !== exclude && s.type !== 'proxy' && s.variants && s.last === 'werbung' &&
                   (!s.stalledAt || now - s.stalledAt >= T.stalled) &&
                   now - s.lastLook >= T.heldRecheck;
        }).sort(function (a, b) {
            // prefer HQ over LQ, then oldest checked first
            const la = isLq(a.type) ? 1 : 0, lb = isLq(b.type) ? 1 : 0;
            return la - lb || a.lastLook - b.lastLook;
        }).slice(0, 3);
        if (!held.length) return [];
        const ps = held.map(function (s) {
            return backupPlaylist(ctx, s.type, want, false).catch(function () { return null; });
        });
        const got = await firstGood(ps, function (b) { return !b.ads; }, Math.min(T.search, T.fetch));
        return got.filter(function (b) { return !b.ads; });
    }

    // Second look at a full-quality backup that was ad-free before (null: none ready).
    async function provenHq(ctx, want, exclude) {
        const now = Date.now();
        const candidates = HQ_TYPES.map(function (t) { return ctx.sessions.get(t); }).filter(function (s) {
            return s && s.type !== exclude && s.variants && s.cleanLooks > 0 && s.retryAt <= now &&
                   (proven(s) || now - s.firstClean >= T.proof);
        }).sort(function (a, b) { return b.lastLook - a.lastLook; });
        if (!candidates.length) return null;
        const b = await backupPlaylist(ctx, candidates[0].type, want, true);
        return b && !b.ads && b.proven ? b : null;
    }

    // Look through the full-quality player types in small parallel batches (one search at a time).
    function searchHq(ctx, want, exclude) {
        if (ctx.scan) return ctx.scan;
        if (ctx.bridgeSince && Date.now() - ctx.bridgeSince < T.hqDwell) return Promise.resolve(null);
        const order = HQ_TYPES.filter(function (t) { return t !== exclude; }).sort(function (a, b) {
            const sa = ctx.sessions.get(a), sb = ctx.sessions.get(b);
            const ca = sa ? sa.cleanLooks : 0, cb = sb ? sb.cleanLooks : 0;
            if (ca !== cb) return cb - ca;
            const ea = sa ? sa.errors : 0, eb = sb ? sb.errors : 0;
            return ea - eb;
        });
        ctx.scan = (async function () {
            const BATCH = 3;
            for (let i = 0; i < order.length; i += BATCH) {
                const slice = order.slice(i, i + BATCH);
                const ps = slice.map(function (t) {
                    return backupPlaylist(ctx, t, want, true).catch(function () { return null; });
                });
                const got = await firstGood(ps, function (b) { return !b.ads; }, T.fetch);
                const clean = got.find(function (b) { return !b.ads; });
                if (clean) return clean;
            }
            return null;
        })().catch(function () { return null; }).finally(function () { ctx.scan = null; });
        return ctx.scan;
    }

    function typeOf(source) {
        const i = source.indexOf(':');
        const type = i < 0 ? '' : source.slice(0, i);
        return type && type !== 'native' ? type : null;
    }

    function onStalled() {
        // the page sees the video stuck: put the backup in use aside, the next refresh takes another source
        // (not the recording: stuck there, its next 10 s segment is late - the alternative would be black)
        contexts.forEach(function (ctx) {
            const type = ctx.tl && typeOf(ctx.tl.source);
            const s = type && ctx.sessions.get(type);
            if (s) {
                s.stalledAt = Date.now();
                s.trusted = false;
                note(ctx, s, 'haengt');
            }
        });
    }

    // ---- what the player gets ----
    function startAd(ctx, text) {
        countAdSeconds(text);
        if (ctx.inAd) return;
        ctx.inAd = true;
        ctx.failSince = 0;
        // for the summary at its end: how long, from where (refreshes per source), how often black / covered
        ctx.adStats = {start: Date.now(), sources: {}, hold: 0, masked: 0, spoofed: false};
        ctx.sessions.forEach(function (s) { if (s.last === 'werbung') s.retryAt = 0; });  // new ad break: ask again
        report('ad-start', {playlist: text.slice(0, 15000), endsAt: adEndsAt(text)});  // kept for the ad log
    }

    function endAd(ctx) {
        unmask(ctx);
        setArchive(ctx, false);
        if (!ctx.inAd) return;
        ctx.inAd = false;
        if (ctx.spoofedAdIds) ctx.spoofedAdIds.clear();
        if (ctx.spoofedPods) ctx.spoofedPods.clear();
        spoofedAdIds.clear();
        report('ad-end');
        const st = ctx.adStats;
        ctx.adStats = null;
        if (st) report('ad-summary', {ms: Date.now() - st.start, spoofed: st.spoofed, sources: st.sources, hold: st.hold, masked: st.masked});
    }

    function countSource(ctx, type) {
        if (ctx.adStats) ctx.adStats.sources[type] = (ctx.adStats.sources[type] || 0) + 1;
    }

    function mask(ctx, out, adText, isHold) {
        if (ctx.adStats) ctx.adStats[isHold ? 'hold' : 'masked']++;
        ctx.masked = true;
        // archive: the recording is there, but not yet as far as what the player has seen - it takes over shortly
        report('masked', {endsAt: adEndsAt(adText), hold: !!isHold, archive: !!(ctx.archive && ctx.archive.pending),
                          uris: ctx.tl.adUris});
        return out;
    }

    function unmask(ctx) {
        if (!ctx.masked) return;
        ctx.masked = false;
        report('unmasked');
    }

    function setBridge(ctx, on) {
        if (!!ctx.bridgeSince === on) return;
        ctx.bridgeSince = on ? Date.now() : 0;
        report('bridge', {on: on});
    }

    // The black hold segment is MPEG-TS: in an fMP4 stream it breaks the decoder. While the format is
    // unknown (a pre-roll: no live segment seen yet) the ad's own segments decide - is the ad fMP4, the
    // stream may well be, too; is it MPEG-TS, the player gets MPEG-TS anyway.
    function canHold(ctx, want) {
        if (INIT.hold === false || ctx.vod || want.family === 'hevc' || want.family === 'av1') return false;
        return ctx.fmp4 === undefined ? !ctx.adFmp4 : ctx.fmp4 === false;
    }

    function isFmp4Seg(s) { return !!s.map || /\.(mp4|m4s|m4v|cmfv)(\?|$)/i.test(s.uri); }

    // fMP4 or MPEG-TS? The live segments tell (an ad may come as fMP4 inside an MPEG-TS stream) - also
    // while an ad that is over still stands in the window, else the format stayed unknown for minutes.
    // undefined: no live segment in `segs`.
    function formatOf(segs) {
        const live = segs.filter(function (s) { return !s.ad; });
        return live.length ? live.some(isFmp4Seg) : undefined;
    }

    function learnFormat(ctx, segs, own) {
        const f = formatOf(segs);
        // a backup is the same stream: it tells the format when the player's own session has only ads
        if (f !== undefined && (own || ctx.fmp4 === undefined)) ctx.fmp4 = f;
        if (own && f === undefined) ctx.adFmp4 = segs.some(isFmp4Seg);
    }

    function trackNative(ctx, nat, ads) {
        const lastSeq = nat.segs[nat.segs.length - 1].seq;
        if (ads) {
            ctx.cleanStreak = 0;
        } else if (ctx.natLastSeq === null || lastSeq > ctx.natLastSeq) {
            ctx.cleanStreak++;  // only new playlists count
        }
        learnFormat(ctx, nat.segs, true);
        ctx.natLastSeq = lastSeq;
    }

    async function processLive(ctx, url, want, text) {
        const tl = ctx.tl;
        ctx.lastNativeAt = Date.now();
        ctx.lastWant = want;
        if (!ctx.keepaliveTimer && ctx.prewarmed === ctx.gen) startKeepalive(ctx);  // again after a pause
        let nat = parseMedia(text, url);
        if (!nat.segs.length || nat.ended) return text;
        let natAds = hasAds(text);

        // 1. PRIMÄR: Ad-Spoofing versuchen, sobald Werbung in der eigenen Sitzung auftaucht.
        // Wenn Twitch nach dem Spoofing (RecordAdEvent) die Werbung sofort aus der eigenen Playlist
        // entfernt, läuft der Original-Stream ohne Qualitätswechsel direkt weiter.
        // Nur solange die Werbung am Live-Ende läuft (nicht für alte Werbestücke weiter oben im Fenster),
        // und der Player wartet darauf höchstens T.spoofWait – die Meldung läuft sonst im Hintergrund weiter.
        if (natAds && adSpoofing && nat.segs[nat.segs.length - 1].ad) {
            const began = Date.now();
            const spoofed = await within(notifyAdComplete(text, ctx).catch(function () { return false; }), T.spoofWait);
            if (spoofed) {
                if (ctx.adStats) ctx.adStats.spoofed = true;
                // look again; Twitch often takes a moment: is the ad still at the live edge, once more after
                // T.spoofSettle (as long as the player has not waited longer than T.spoofWait in all)
                for (let look = 0; look < 2; look++) {
                    if (look && (!(T.spoofSettle > 0) || Date.now() - began + T.spoofSettle > T.spoofWait * 2)) break;
                    if (look) await sleep(T.spoofSettle);
                    let freshText, freshNat;
                    try {
                        freshText = await fetchNativeText(ctx, url);
                        freshNat = parseMedia(freshText, url);
                    } catch (e) {
                        break;
                    }
                    if (!freshNat.segs.length || freshNat.ended) break;
                    if (!hasAds(freshText)) {
                        text = freshText;
                        nat = freshNat;
                        natAds = false;
                        ctx.cleanStreak = T.nativeClean;
                        if (!ctx.inAd) report('ad-summary', {ms: Date.now() - began, spoofed: true, sources: {native: 1}, hold: 0, masked: 0});
                        break;
                    }
                    if (freshNat.segs.some(function (s) { return s.ad; }) && !freshNat.segs[freshNat.segs.length - 1].ad) {
                        text = freshText;
                        nat = freshNat;
                        break;
                    }
                }
            }
        } else if (natAds && adSpoofing && INIT.earlySpoof && adAnnounced(nat, text)) {
            // a break is announced (its tags, no ad segment yet): report it now, in the background
            notifyAdComplete(text, ctx).then(function (ok) { if (ok) report('ad-announced', {spoofed: true}); }, function () {});
        }

        trackNative(ctx, nat, natAds);
        noteLive(ctx, nat);
        const nid = ctx.nativeId;

        // the player's own session, whenever it is (again) ad-free
        if (!natAds && (tl.source === nid || ctx.cleanStreak >= T.nativeClean)) {
            const wasBackup = typeOf(tl.source);
            const out = serve(ctx, url, nid, nat);
            if (out) {
                if (wasBackup) report('native-back', {from: wasBackup});
                setBridge(ctx, false);
                endAd(ctx);
                return out;
            }
        }
        // Die Werbung ist vorbei – am Live-Ende liegen wieder Live-Stücke –, steht aber noch im HLS-Fenster
        // (nach einer Start-Werbung minutenlang): Der Player bekommt gleich wieder die eigene Sitzung, ohne
        // die Werbestücke. Vorher blieb er auf der Ersatz-Sitzung (oft 360p), bis das Fenster ganz sauber war.
        if (natAds && adOver(nat, text, tl.source === nid ? 1 : T.nativeTail)) {
            const from = typeOf(tl.source);
            const out = serve(ctx, url, nid, nat, {strip: true});
            if (out) {
                if (from) report('native-back', {from: from, early: true});
                setBridge(ctx, false);
                endAd(ctx);
                return out;
            }
        }
        if (natAds) startAd(ctx, text);

        // 2. FALLBACK: Wenn die Werbung trotz Ad-Spoofing weiter in der eigenen Playlist steckt,
        // auf eine werbefreie Ersatz-Sitzung (360p-Brücke bzw. volle Qualität) ausweichen.
        // The recording is no session of that kind: on it, the live sources are looked through as on black.
        const srcType = typeOf(tl.source);
        const curType = srcType === 'archive' ? null : srcType;
        // The broadcast's recording (instead of black): asked right away when the player is on black or on
        // the recording already, else alongside the last live attempts below.
        let arP = null;
        let arReady = null;  // null after T.liveTry, once the recording is there - ends the waiting below
        const asked = Date.now();
        function askArchive() {
            if (!arP) {
                arP = archivePlaylist(ctx, want);
                arReady = arP.then(function (ar) {
                    return ar ? sleep(Math.max(0, T.liveTry - (Date.now() - asked))).then(function () { return null; }) : new Promise(function () {});
                });
            }
            return arP;
        }
        // Wait for a live source - but with the recording ready not longer than T.liveTry: every second the
        // player gets nothing new runs its buffer down (dead proxies used to take 4 s, then it was black).
        // What is still being asked goes on in the background, for the next refresh.
        function patient(promise) {
            return arReady ? Promise.race([promise, arReady]) : promise;
        }
        if (archiveOn && (tl.source === 'hold' || srcType === 'archive')) askArchive();
        // The proxy (last resort before black): is the player on black already - nothing of our own was
        // ad-free a moment ago -, it is asked right away, alongside the searches below; else only once
        // those are through, alongside the re-check of the held backups. Every second spent one after the
        // other here is a second the player's buffer runs down.
        const wantProxy = proxyMode !== 'off' && !!ctx.login;
        let pxP = null;
        function askProxy() {
            if (!pxP) {
                pxP = (async function () {
                    let px = await backupPlaylist(ctx, 'proxy', want, true).catch(function () { return null; });
                    // the proxy that served so far shows an ad now (it pauses): straight on to the next one
                    if (px && px.ads) px = await backupPlaylist(ctx, 'proxy', want, true).catch(function () { return null; });
                    return px;
                })();
            }
            return pxP;
        }
        if (wantProxy && tl.source === 'hold') askProxy();
        const cur = curType ? await backupPlaylist(ctx, curType, want, false) : null;
        const curOk = !!cur && !cur.ads;
        // Nothing ad-free is playing: the recording gets ready alongside, so it can take over at once
        if (!curOk && natAds && archiveOn && tl.lastOut >= 0) askArchive();
        if (!curOk && !natAds) {
            // backup gone or with ads, own session ad-free: back to it
            const out = serve(ctx, url, nid, nat, {force: true});
            if (out) {
                if (srcType) report('native-back', {from: srcType});
                setBridge(ctx, false);
                endAd(ctx);
                return out;
            }
        }

        // otherwise / better: a 360p bridge right away (both asked at once), full quality once it proved ad-free
        let hq = null;
        const lqPs = curOk ? [] : LQ_TYPES.filter(function (t) { return t !== curType; }).map(function (t) {
            return backupPlaylist(ctx, t, want, true).catch(function () { return null; });
        });
        if (!curOk || cur.lq) {
            hq = await provenHq(ctx, want, curType);
            if (!hq) {
                const scan = searchHq(ctx, want, curType);
                hq = curOk ? null : await patient(within(scan, T.search));  // wait only if nothing ad-free is playing
                if (hq && hq.want !== want) hq = await backupPlaylist(ctx, hq.type, want, true);
                if (hq && hq.ads) hq = null;
            }
        }
        // the first ad-free bridge wins: a slow one must not hold up the player's request
        const lqs = (await patient(firstGood(lqPs, function (b) { return !b.ads; }, T.bridgeWait)) || []).filter(function (b) { return !b.ads; });
        const picks = [];
        if (curOk && !cur.lq) picks.push(cur);
        if (hq && hq.proven) picks.push(hq);
        if (curOk) picks.push(cur);
        lqs.forEach(function (b) { picks.push(b); });
        if (hq) picks.push(hq);
        function use(b, force) {
            const before = ctx.tl.source;
            const out = serve(ctx, url, b.id, b.parsed, {force: force, strip: !!b.strip});
            if (!out) return null;
            if (before !== b.id) {
                report('backup', {type: b.type, res: b.res, lq: b.lq, forced: force});
                if (!typeOf(before)) report('replaced', {type: b.type});
            }
            b.session.trusted = true;
            ctx.failSince = 0;
            countSource(ctx, b.type);
            // first the black / the recording away, then the bridge's hint (else 'unmasked' hid it again)
            unmask(ctx);
            setArchive(ctx, false);
            setBridge(ctx, b.lq);
            return out;
        }
        if (!picks.length && archiveOn && tl.lastOut >= 0) askArchive();
        // Before falling back to black: re-poll already-open held backup sessions (no new tokens) in case
        // one of their short prerolls just finished - and, at the same time, the playlist proxy (another
        // country, usually without ads). Only now, so the proxy does not learn what is watched as long as
        // a session of our own is ad-free; a held backup that is ad-free again still comes first.
        if (!picks.length && (INIT.holdBackups || wantProxy)) {
            const px = wantProxy ? askProxy() : null;
            const held = INIT.holdBackups ? await patient(recheckHeldBackups(ctx, want, curType)) || [] : [];
            held.forEach(function (b) { picks.push(b); });
            if (!picks.length && px) {
                const got = await patient(within(px, T.proxyWait));
                if (got && !got.ads) picks.push(got);
            }
        }
        for (let i = 0; i < picks.length; i++) {
            const out = use(picks[i], false);  // null: nothing newer than what the player has yet
            if (out) return out;
        }
        // ad-free but a few seconds behind: the player still has a few seconds in its buffer, so its
        // playlist stays as it is for one refresh (T.lagWait) - mostly the source has caught up by then
        // and nothing comes twice. Then switch anyway - a few seconds twice beat the ad break in black.
        if (picks.length && tl.source !== 'hold' && tl.lastOut >= 0 && T.lagWait > 0 &&
            (!ctx.lagSince || Date.now() - ctx.lagSince < T.lagWait)) {
            // the playlist the player has just had - or, for one it has not had lately (it changed the
            // quality), the current source without its ads
            const kept = tl.texts.get(url);
            let keep = kept && Date.now() - kept.at < 4000 ? kept.text : null;
            if (!keep) {
                const own = tl.source === nid ? nat : cur && cur.id === tl.source ? cur.parsed : null;
                keep = own ? serve(ctx, url, tl.source, own, {strip: true}) : null;
            }
            if (keep) {
                if (!ctx.lagSince) ctx.lagSince = Date.now();
                report('lag-wait', {type: picks[0].type});
                return keep;
            }
        }
        for (let i = 0; i < picks.length; i++) {
            const out = use(picks[i], true);
            if (out) return out;
        }

        // The ad-free source the player is on did not answer (network, session expired), and nothing else is
        // ad-free right now: the player has a few seconds in its buffer, so its playlist stays as it is for a
        // moment (T.failKeep) - mostly it answers again on the next refresh. No black for a hiccup.
        const hiccup = curType && !cur ? tl.texts.get(url) : null;
        if (hiccup && Date.now() - hiccup.at < 4000) {
            if (!ctx.failSince) {
                ctx.failSince = Date.now();
                report('fail-wait', {type: curType});
            }
            if (Date.now() - ctx.failSince < T.failKeep) return hiccup.text;
        }

        // nothing ad-free
        setBridge(ctx, false);
        // Never replace 100% live video segments (only ad marker tags / client-side slots) with black hold
        if (!nat.segs.some(function (s) { return s.ad; })) {
            const liveOnly = serve(ctx, url, nid, nat, {strip: true, force: true});
            if (liveOnly) {
                unmask(ctx);
                setArchive(ctx, false);
                return liveOnly;
            }
        }
        const black = canHold(ctx, want);
        if (black) {
            // live segments of the player's playlist that are new
            const tl2 = ctx.tl;
            // (on the recording: only behind the ad - those before it are part of the recording's next segments)
            const behind = typeOf(tl2.source) === 'archive' && nat.segs[nat.segs.length - 1].ad;
            const fresh = !behind && liveRun(nat.segs).some(function (s) {
                return tl2.lastOut < 0 || (tl2.source === nid ? s.seq + tl2.offset > tl2.lastOut
                                                               : s.pdt !== null && s.pdt >= tl2.lastEnd - 500);
            });
            const live = fresh && serve(ctx, url, nid, nat, {strip: true});
            if (live) {
                unmask(ctx);  // the ad is over, only its tags are still in Twitch's window
                setArchive(ctx, false);
                return live;
            }
        }
        // The broadcast's recording instead of black (or the covered ad): the stream goes on a few seconds
        // behind live. Not yet as far as what the player has (it is written in 10 s segments, 5 to 15 s behind
        // live): the player's playlist stays as it is while its buffer lasts - often the recording catches up.
        // If not, its newest segment comes again: up to 20 s twice, but no black.
        if (archiveOn && ctx.tl.lastOut >= 0) {
            let answered = false;
            const ar = await within(askArchive().then(function (x) { answered = true; return x; }), T.archiveWait);
            if (ctx.archive) ctx.archive.pending = !answered;  // it takes a while: black, but it is on its way
            if (ar) {
                const was = ctx.tl.source;
                let out = serve(ctx, url, ar.id, ar.parsed, {overlap: true});
                if (!out) {
                    const kept = was !== 'hold' ? ctx.tl.texts.get(url) : null;
                    const left = aheadLeft();
                    const wait = left !== null ? left > T.archiveLead : Date.now() - ctx.tl.fedAt < T.archiveKeep;
                    if (kept && wait) {
                        if (!ctx.archiveKeepSince) {
                            ctx.archiveKeepSince = Date.now();
                            report('archive-wait', left !== null ? {puffer: Math.round(left / 100) / 10} : {});
                        }
                        return kept.text;
                    }
                    out = serve(ctx, url, ar.id, ar.parsed, {overlap: 'again'});
                }
                if (out) {
                    if (was !== ar.id) report('backup', {type: 'archive', res: ar.res, behind: Math.round(ar.behind / 1000)});
                    countSource(ctx, 'archive');
                    unmask(ctx);
                    setArchive(ctx, true, {endsAt: adEndsAt(text)});
                    ctx.archiveKeepSince = 0;
                    return out;
                }
            }
        }
        setArchive(ctx, false);
        if (black) return mask(ctx, hold(ctx, url, nat), text, true);
        // stay with what the player has and let the page cover the ad
        if (cur) {
            const out = serve(ctx, url, cur.id, cur.parsed);
            if (out) return mask(ctx, out, cur.text, false);
        }
        return mask(ctx, serve(ctx, url, nid, nat, {force: true}) || text, text, false);
    }

    // VODs: the playlist is complete, ad segments are simply left out.
    function processVod(url, text) {
        if (!hasAds(text)) return text;
        const p = parseMedia(text, url);
        const keep = p.segs.filter(function (s) { return !s.ad; });
        if (!keep.length || keep.length === p.segs.length) return text;
        const first = p.segs[0].seq;
        const entries = keep.map(function (s, i) {
            return Object.assign({}, s, {out: first + i, tags: s.tags.filter(function (l) { return !isAdLine(l); })});
        });
        report('vod-stripped', {segments: p.segs.length - keep.length});
        return render(p.header.filter(function (l) { return !isAdLine(l); }), entries, p.ended ? ['#EXT-X-ENDLIST'] : []);
    }

    function lookupVariant(url) {
        const v = variantIndex.get(url);
        if (v || url.indexOf('_HLS_') === -1) return v;
        return variantIndex.get(url.replace(/([?&])_HLS_[a-z]+=[^&]*&?/gi, '$1').replace(/[?&]$/, ''));
    }

    async function processMediaPlaylist(url, text) {
        const v = lookupVariant(url);
        if (v && v.ctx.vod) return processVod(url, text);
        if (v) return processLive(v.ctx, url, v.want, text);
        if (hasAds(text)) notifyAdComplete(text).catch(function () {});
        // a playlist that was not in a master playlist we saw (should not happen): only cover ads
        if (!hasAds(text)) {
            if (fallbackMasked) report('unmasked');
            fallbackMasked = false;
            return text;
        }
        report('backup-result', {type: '-', result: 'fehler', error: 'Playlist nicht in der Master-Liste'});
        fallbackMasked = true;
        report('masked', {endsAt: adEndsAt(text)});
        return text;
    }

    function usherContext(url) {
        if (url.indexOf('usher.ttvnw.net/') === -1) return null;
        let m = url.match(/\/channel\/hls\/([^/.?]+)\.m3u8/);
        if (m) {
            const login = decodeURIComponent(m[1]).toLowerCase();
            return {key: 'live:' + login, login: login, vod: null};
        }
        m = url.match(/\/vod\/(?:v2\/)?(\d+)\.m3u8/);
        return m ? {key: 'vod:' + m[1], login: null, vod: m[1]} : null;
    }

    function registerMaster(u, url, text, alwaysHttpProxy) {
        let ctx = contexts.get(u.key);
        if (!ctx) {
            ctx = {key: u.key, login: u.login, vod: u.vod, sessions: new Map(), gen: 0, tl: null, inAd: false,
                   masked: false, bridgeSince: 0, scan: null, cleanStreak: 0, natLastSeq: null, fmp4: undefined,
                   wait: null, spoofedAdIds: new Set(), spoofedPods: new Map(), lastNativeAt: Date.now(),
                   lastWant: null, keepaliveTimer: null, alwaysHttpProxy: null,
                   archive: null, archiveSince: 0, archiveKeepSince: 0, failSince: 0, td: 0, liveEnd: 0, elapsedBase: null};
            contexts.set(u.key, ctx);
        }
        stopKeepalive(ctx);
        // one player: another channel's warm sessions need no more looks (back there, processLive restarts them)
        contexts.forEach(function (other) { if (other !== ctx) stopKeepalive(other); });
        ctx.usher = url;
        ctx.alwaysHttpProxy = alwaysHttpProxy || null;
        ctx.lastNativeAt = Date.now();
        ctx.gen++;
        ctx.nativeId = 'native:' + ctx.gen;
        ctx.natLastSeq = null;
        // a new session of the player's own: numbered anew. If the player was already on our timeline,
        // the timeline continues (its own segments get aligned like any other source).
        if (!ctx.tl || !ctx.tl.switched) ctx.tl = newTimeline(ctx.nativeId);
        const variants = parseVariants(text, url);
        if (variants.length) ctx.liveVariants = variants;  // the qualities of a recording found on the CDN
        variants.forEach(function (v) {
            variantIndex.set(v.uri, {ctx: ctx, want: v});
            if (v.raw !== v.uri) variantIndex.set(v.raw, {ctx: ctx, want: v});
        });
        if (!ctx.lastWant && variants.length) ctx.lastWant = variants[0];
        while (variantIndex.size > 400) variantIndex.delete(variantIndex.keys().next().value);
        if (INIT.prewarm && !ctx.vod) prewarm(ctx, ctx.gen);
    }

    // A moment after the start (INIT.prewarm): open the top 360p bridges and full-quality backups so
    // the first ad break does not wait for tokens. When INIT.keepalive is on, gently poll the warmed
    // sessions outside breaks so their initial preroll burns off BEFORE a midroll hits – Dec 2026
    // measurements show pre-opened, active anonymous sessions stay ad-free through most midrolls,
    // while sessions opened inside a midroll almost always get ads.
    function unrefTimer(t) {
        if (t && typeof t.unref === 'function') t.unref();
        return t;
    }

    function prewarm(ctx, gen) {
        const warmTypes = LQ_TYPES.slice(0, 2).concat(HQ_TYPES.slice(0, 2));
        unrefTimer(setTimeout(function () {
            if (ctx.gen !== gen) return;
            warmTypes.forEach(function (type) {
                const s = ctx.sessions.get(type);
                if (s && (s.variants || s.retryAt > Date.now())) return;
                openSession(ctx, type, s).then(function (fresh) {
                    const now = ctx.sessions.get(type);
                    if (ctx.gen !== gen) return;
                    if (!now || !now.variants) ctx.sessions.set(type, fresh);
                    if (INIT.keepalive && !ctx.inAd && ctx.lastWant && keepTypes().indexOf(type) !== -1) {
                        backupPlaylist(ctx, type, ctx.lastWant, false).catch(function () {});
                    }
                }, function () {});
            });
            // the broadcast's recording, too: which one and its qualities (then an ad break only needs its playlist)
            if (archiveOn && ctx.login) {
                const a = archiveState(ctx);
                if (!a.variants && a.retryAt <= Date.now()) {
                    ensureArchive(ctx).then(function (st) { noteArchive(st, 'bereit', archiveInfo(st)); }, function (e) {
                        a.errors++;
                        a.retryAt = Date.now() + (e && e.cooldown || Math.min(T.archiveCooldown, 2500 * Math.pow(2, a.errors - 1)));
                        noteArchive(a, 'fehler', {error: String(e && e.message || e)});
                    });
                }
            }
            ctx.prewarmed = gen;
            startKeepalive(ctx);
        }, T.prewarmDelay));
    }

    function keepTypes() { return LQ_TYPES.slice(0, 1).concat(HQ_TYPES.slice(0, 1)); }

    function stopKeepalive(ctx) {
        if (ctx.keepaliveTimer) clearTimeout(ctx.keepaliveTimer);
        ctx.keepaliveTimer = null;
    }

    // INIT.keepalive: every T.keepaliveInterval one look at the first bridge and the first full-quality
    // backup, outside ad breaks. A session that was renewed after a long ad of its own (T.rotateAfterAd)
    // or failed is opened again once its cooldown is over - so its new preroll, too, burns off before the
    // next midroll. Stops while the player asks for nothing (paused, closed); processLive starts it again.
    function startKeepalive(ctx) {
        if (!INIT.keepalive || !(T.keepaliveInterval > 0) || ctx.vod || ctx.keepaliveTimer) return;
        const gen = ctx.gen;
        function tick() {
            ctx.keepaliveTimer = null;
            if (ctx.gen !== gen) return;
            if (Date.now() - (ctx.lastNativeAt || 0) > Math.max(20000, T.keepaliveInterval * 1.5)) return;
            if (!ctx.inAd && ctx.lastWant) {
                keepTypes().forEach(function (type) {
                    backupPlaylist(ctx, type, ctx.lastWant, true).catch(function () {});
                });
            }
            ctx.keepaliveTimer = unrefTimer(setTimeout(tick, T.keepaliveInterval));
        }
        ctx.keepaliveTimer = unrefTimer(setTimeout(tick, T.keepaliveInterval));
    }

    // VOD ads come as separate VAST requests (client-side ads)
    function isVodAdRequest(url, init) {
        const method = (init && init.method || 'GET').toUpperCase();
        return method === 'GET' &&
               /^https:\/\/(edge\.ads\.twitch\.tv|vaes\.amazon-adsystem\.com)\/(2018-01-01\/3p\/ads|ads\/format|ads)(?=[/?]|$)/.test(url);
    }

    self.fetch = async function (input, init) {
        const url = typeof input === 'string' ? input : (input && input.url) || String(input);
        if (url.indexOf(HOLD_URL) === 0) {
            const n = parseInt((url.match(/[?&]n=(\d+)/) || [])[1] || '1', 10);
            return new Response(holdSegment(n), {status: 200, headers: {'Content-Type': 'video/mp2t', 'Cache-Control': 'no-store'}});
        }
        // Twitch's ad-server requests (VAST etc.): on VODs they start client-side ads; on live streams the
        // ads are stitched into the playlist anyway, so blocking them there costs nothing either
        if (isVodAdRequest(url, input && input.method ? input : init)) {
            report(pageIsVod ? 'vod-ad-blocked' : 'ad-request-blocked');
            return new Response(null, {status: 204});
        }
        const usher = usherContext(url);
        const isMedia = !usher && (url.indexOf('.ttvnw.net/v1/playlist/') !== -1 || !!lookupVariant(url));
        if (!usher && !isMedia) return realFetch(input, init);

        report(usher ? 'seen-master' : 'seen-playlist');
        // proxy 'always': the master playlist from the proxy (ad decision of its country), else as usual
        if (usher && !usher.vod && proxyMode === 'always') {
            try {
                const m = await proxyMaster(usher.login, url);
                registerMaster(usher, url, m.text, m.httpProxy);
                report('proxy-master', {proxy: proxyLabel(m.base), v2: !!m.httpProxy});
                return new Response(m.text, {status: 200, headers: {'Content-Type': 'application/vnd.apple.mpegurl'}});
            } catch (e) {
                report('backup-result', {type: 'proxy', result: 'fehler', error: String(e && e.message || e)});
            }
        }
        // v2 httpproxy in 'always' mode: every media playlist refresh also goes through the HTTP proxy
        if (isMedia && proxyMode === 'always') {
            const mv = lookupVariant(url);
            const px = mv && alwaysProxyOf(mv.ctx);
            if (px) {
                let pText = null;
                try {
                    pText = await httpProxyFetch(px, url);
                } catch (e) {
                    pauseProxy(px);  // directly until T.proxyCooldown has passed
                    report('backup-result', {type: 'proxy', result: 'fehler', error: String(e && e.message || e)});
                }
                if (pText !== null) {
                    let out = pText;
                    try { out = await processMediaPlaylist(url, pText); } catch (e) { report('error', {error: String(e && e.message || e)}); }
                    return new Response(out, {status: 200, headers: {'Content-Type': 'application/vnd.apple.mpegurl'}});
                }
            }
        }
        const resp = await realFetch(input, init);
        if (!resp.ok) return resp;
        const text = await resp.text();
        let out = text;
        try {
            if (usher) registerMaster(usher, url, text);
            else out = await processMediaPlaylist(url, text);
        } catch (e) {
            report('error', {error: String(e && e.message || e)});
        }
        return new Response(out, {status: resp.status, statusText: resp.statusText, headers: resp.headers});
    };

    // exposed for tests only
    self.__abTwitchTest = {
        hasAds: hasAds,
        adEndsAt: adEndsAt,
        parseVariants: parseVariants,
        pickVariant: pickVariant,
        parseMedia: parseMedia,
        render: render,
        holdSegment: holdSegment,
        contexts: contexts,
        parseAttrs: parseAttrs,
        parseType: parseType,
        isHttpProxy: isHttpProxy,
        liveSourceAfterAd: liveSourceAfterAd,
        decodeJwtPayload: decodeJwtPayload,
        notifyAdComplete: notifyAdComplete,
        spoofedAdIds: spoofedAdIds,
        recentSpoofedAdIds: recentSpoofedAdIds,
        failedSpoofAt: failedSpoofAt,
        setAdSpoofing: function (on) { adSpoofing = !!on; },
        setProxy: setProxy,
        proxyState: proxyState,
        trustedMaster: trustedMaster,
        proxyMasterUrl: proxyMasterUrl,
        proxyMaster: proxyMaster,
        proxyUrls: function () { return proxyUrls.slice(); },
        proxyLabel: proxyLabel,
        parseArchive: parseArchive,
        archiveOn: function () { return archiveOn; },
        viewer: viewer
    };
    report('worker-hooked');
})();
