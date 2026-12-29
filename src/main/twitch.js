// Twitch: Abfragen über Twitchs GraphQL-Schnittstelle (wie twitch.tv selbst), Wiedergabe-Adressen
// für Live-Streams und VODs, Folgen und die Anmeldung per Code (twitch.tv/activate, wie die
// Twitch-App auf dem Fernseher). Die Werbung entfernt der Werbeblocker aus Adblock GX im Fenster
// (renderer/vendor/twitch-adblock.js) – hier wird nur die Adresse gebaut.
//
// Ohne Electron-Abhängigkeit, damit die Umwandlungen testbar bleiben: fetch und das Konto kommen
// über configure().

export const WEB_CLIENT = 'kimne78kx3ncx6brgo4mv6wki5h1ko'; // twitch.tv
export const TV_CLIENT = 'ue6666qo983tsx6so1t0vnawi233wa'; // Twitch auf dem Fernseher (Anmeldung per Code)
/** Grundrechte: Chat lesen/schreiben, Folgen. */
export const BASE_SCOPES = 'chat:read chat:edit user:read:follows user:edit:follows';
/** Dazu alles für die /-Befehle im Chat (Moderation, Namensfarbe, Flüstern, Emotes …) – wie in der Android-App. */
export const SCOPES =
  BASE_SCOPES +
  ' user:read:emotes user:manage:chat_color user:manage:whispers user:manage:blocked_users' +
  ' moderator:manage:banned_users moderator:manage:chat_messages moderator:manage:chat_settings' +
  ' moderator:manage:announcements moderator:manage:shoutouts moderator:manage:warnings moderator:read:chatters' +
  ' moderation:read channel:manage:moderators channel:manage:vips channel:read:vips channel:manage:raids' +
  ' channel:edit:commercial channel:manage:broadcast';

const GQL_URL = 'https://gql.twitch.tv/gql';
const LOGIN = /^[a-z0-9_]{1,25}$/;
const VOD = /^\d{1,15}$/;
const CLIP_SLUG = /^[A-Za-z0-9_-]{1,120}$/;
// Live: 'twitch:<login>', VOD: 'twitch-vod:<id>', Clip: 'twitch-clip:<slug>'
export const TWITCH_ID = /^twitch:[a-z0-9_]{1,25}$|^twitch-vod:\d{1,15}$|^twitch-clip:[A-Za-z0-9_-]{1,120}$/;

let fetchImpl = (...args) => fetch(...args);
let authImpl = () => null; // → { token, clientId } oder null
let onUnauthorized = () => {};

export function configure({ fetch: f, auth, unauthorized } = {}) {
  if (f) fetchImpl = f;
  if (auth) authImpl = auth;
  if (unauthorized) onUnauthorized = unauthorized;
}

/** Für andere Module (Chat-Befehle): Anfrage mit dem eingestellten fetch und das Konto. */
export const request = (...args) => fetchImpl(...args);
export const account = () => authImpl();
export const markUnauthorized = (token) => onUnauthorized(token);

export class TwitchError extends Error {
  constructor(message, { code = null, signIn = false } = {}) {
    super(message);
    this.code = code;
    this.signIn = signIn;
  }
}

// ------------------------------------------------------------------ IDs

/** 'twitch:<login>' (live), 'twitch-vod:<id>' oder 'twitch-clip:<slug>' → { login } bzw. { vod } bzw. { clip }. */
export function parseId(id) {
  if (typeof id !== 'string' || !TWITCH_ID.test(id)) return null;
  if (id.startsWith('twitch-clip:')) return { vod: null, login: null, clip: id.slice(12) };
  return id.startsWith('twitch-vod:') ? { vod: id.slice(11), login: null } : { vod: null, login: id.slice(7) };
}

export const clipId = (slug) => `twitch-clip:${slug}`;

export const liveId = (login) => `twitch:${String(login).toLowerCase()}`;
export const vodId = (id) => `twitch-vod:${id}`;
export const isTwitchId = (id) => typeof id === 'string' && TWITCH_ID.test(id);
export const validLogin = (login) => typeof login === 'string' && LOGIN.test(login.toLowerCase());

/** Vorschaubild eines Live-Streams (Twitch erneuert es alle paar Minuten). */
export function livePreview(login, width = 440, height = 248) {
  return `https://static-cdn.jtvnw.net/previews-ttv/live_user_${login}-${width}x${height}.jpg`;
}

// ------------------------------------------------------------------ GraphQL

const STREAM_FIELDS = 'id title viewersCount createdAt type previewImageURL(width: 440, height: 248) freeformTags { name } game { id name displayName boxArtURL(width: 72, height: 96) }';
const USER_FIELDS = 'id login displayName profileImageURL(width: 70)';
const VIDEO_FIELDS = 'id title lengthSeconds viewCount publishedAt broadcastType previewThumbnailURL(width: 320, height: 180) game { name displayName }';
const GAME_FIELDS = 'id name displayName viewersCount boxArtURL(width: 188, height: 250)';
const CLIP_FIELDS = `id slug title viewCount createdAt durationSeconds thumbnailURL(width: 480, height: 272) curator { login displayName } game { id name displayName } broadcaster { ${USER_FIELDS} }`;

function randomHex(n) {
  let s = '';
  for (let i = 0; i < n; i++) s += Math.floor(Math.random() * 16).toString(16);
  return s;
}

export const deviceId = randomHex(32);
export const clientSessionId = randomHex(16);

/**
 * Eine GraphQL-Abfrage. [auth]: mit dem angemeldeten Konto (wirft, wenn keins da ist).
 * Gibt data zurück; Teilfehler (errors neben data) werden ignoriert.
 */
export async function gql(query, variables = {}, { auth = false, clientId = null } = {}) {
  const account = auth ? authImpl() : null;
  if (auth && !account) throw new TwitchError('Nicht bei Twitch angemeldet', { signIn: true });
  // Ohne Konto wie die Fernseher-App: Twitch verlangt dort beim Weiterblättern keine Integritätsprüfung
  const headers = {
    'Client-ID': account?.clientId ?? clientId ?? TV_CLIENT,
    'Device-ID': deviceId,
    'X-Device-Id': deviceId,
    'Client-Session-Id': clientSessionId,
    'Content-Type': 'application/json',
  };
  if (account) headers.Authorization = `OAuth ${account.token}`;
  const res = await fetchImpl(GQL_URL, { method: 'POST', headers, body: JSON.stringify({ query, variables }) });
  const json = await res.json().catch(() => null);
  if (res.status === 401 || json?.status === 401) {
    if (account) onUnauthorized(account.token);
    throw new TwitchError('Twitch-Anmeldung abgelaufen', { code: 401, signIn: true });
  }
  if (!res.ok || !json) throw new TwitchError(`Twitch antwortet nicht (HTTP ${res.status})`, { code: res.status });
  if (!json.data) {
    const msg = json.errors?.[0]?.message ?? 'unbekannter Fehler';
    if (/unauthenticated|unauthorized/i.test(msg)) throw new TwitchError('Dafür musst du bei Twitch angemeldet sein', { code: 'auth', signIn: true });
    throw new TwitchError(`Twitch: ${msg}`, { code: json.errors?.[0]?.extensions?.code ?? null });
  }
  if (json.errors?.length && auth && json.errors.some((e) => /unauthenticated/i.test(e.message ?? ''))) {
    onUnauthorized(account?.token);
    throw new TwitchError('Twitch-Anmeldung abgelaufen', { code: 401, signIn: true });
  }
  return json.data;
}

// ------------------------------------------------------------------ Umwandlung (für die Oberfläche)

function ms(iso) {
  const t = Date.parse(iso ?? '');
  return Number.isFinite(t) ? t : null;
}

function game(g) {
  return g ? { id: g.id ?? null, name: g.name ?? '', displayName: g.displayName || g.name || '', boxArt: g.boxArtURL ?? null } : null;
}

/** Ein Live-Stream als Karte (id 'twitch:<login>'). [user]: Kanal, falls der Stream ihn nicht selbst mitbringt. */
export function toStream(node, user = null) {
  const b = node?.broadcaster ?? user;
  if (!node || !b?.login) return null;
  const login = b.login.toLowerCase();
  return {
    kind: 'stream',
    platform: 'twitch',
    id: liveId(login),
    title: node.title ?? '',
    channelName: b.displayName || b.login,
    channelLogin: login,
    channelUserId: b.id ?? null,
    avatar: b.profileImageURL ?? null,
    thumbnail: node.previewImageURL || livePreview(login),
    viewers: Number(node.viewersCount) || 0,
    startedAt: ms(node.createdAt),
    game: game(node.game),
    // Tags wie auf twitch.tv ("Deutsch", "DropsAktiviert" …)
    tags: (Array.isArray(node.freeformTags) ? node.freeformTags : []).map((t) => String(t?.name ?? '')).filter(Boolean).slice(0, 6),
    isLive: true,
    durationSec: -1,
  };
}

const PROCESSING = /\/_404\/|404_processing/;

/** Ein VOD (id 'twitch-vod:<id>'). */
export function toVod(node, owner = null) {
  const o = node?.owner ?? owner;
  if (!node?.id || !VOD.test(String(node.id))) return null;
  const login = o?.login?.toLowerCase() ?? '';
  const thumb = node.previewThumbnailURL && !PROCESSING.test(node.previewThumbnailURL) ? node.previewThumbnailURL : null;
  return {
    kind: 'vod',
    platform: 'twitch',
    id: vodId(node.id),
    vod: String(node.id),
    title: node.title ?? '',
    channelName: o?.displayName || o?.login || '',
    channelLogin: login || null,
    avatar: o?.profileImageURL ?? null,
    thumbnail: thumb ?? (login ? livePreview(login, 320, 180) : null),
    durationSec: Number(node.lengthSeconds) || 0,
    views: Number(node.viewCount) || 0,
    publishedAt: ms(node.publishedAt),
    broadcastType: node.broadcastType ?? null,
    game: game(node.game),
    isLive: false,
  };
}

/** Ein Clip (id 'twitch-clip:<slug>'). [owner]: Kanal, falls der Clip ihn nicht selbst mitbringt. */
export function toClip(node, owner = null) {
  const slug = node?.slug;
  if (typeof slug !== 'string' || !CLIP_SLUG.test(slug)) return null;
  const b = node.broadcaster ?? owner;
  const login = b?.login?.toLowerCase() ?? '';
  return {
    kind: 'clip',
    platform: 'twitch',
    id: clipId(slug),
    clip: slug,
    title: node.title ?? '',
    channelName: b?.displayName || b?.login || '',
    channelLogin: login || null,
    channelUserId: b?.id ?? null,
    avatar: b?.profileImageURL ?? null,
    thumbnail: node.thumbnailURL ?? null,
    durationSec: Math.max(1, Math.round(Number(node.durationSeconds) || 0)),
    views: Number(node.viewCount) || 0,
    publishedAt: ms(node.createdAt),
    curator: node.curator?.displayName || node.curator?.login || null,
    game: game(node.game),
    isLive: false,
  };
}

/** Zeiträume für Clips (wie auf twitch.tv). */
export const CLIP_PERIODS = { day: 'LAST_DAY', week: 'LAST_WEEK', month: 'LAST_MONTH', all: 'ALL_TIME' };

/** Beliebteste Clips eines Kanals im Zeitraum (Twitch blättert hier nicht weiter). */
export async function clips(login, period = 'week') {
  return (await channelClips(login, { period })).items;
}

export function toGame(node) {
  if (!node?.name) return null;
  return { kind: 'game', id: node.id ?? null, name: node.name, displayName: node.displayName || node.name, boxArt: node.boxArtURL ?? null, viewers: Number(node.viewersCount) || 0 };
}

/** Ein Kanal (Suche, Folgen). live: laufender Stream oder null. */
export function toChannel(u) {
  if (!u?.login) return null;
  const login = u.login.toLowerCase();
  return {
    kind: 'channel',
    platform: 'twitch',
    login,
    userId: u.id ?? null,
    name: u.displayName || u.login,
    avatar: u.profileImageURL ?? null,
    followers: u.followers?.totalCount ?? null,
    live: u.stream ? toStream(u.stream, u) : null,
  };
}

const edges = (conn) => (Array.isArray(conn?.edges) ? conn.edges : []);
const nextCursor = (conn) => {
  const list = edges(conn);
  return conn?.pageInfo?.hasNextPage && list.length ? (list[list.length - 1].cursor ?? null) : null;
};

// ------------------------------------------------------------------ Abfragen

const LANG = { de: 'DE', en: 'EN' };
// Werte aus Tabellen wie LANG nur über eigene Schlüssel – sonst käme z. B. "toString" als Funktion in die Abfrage
const pick = (table, key) => (Object.hasOwn(table, key) ? table[key] : undefined);

function streamOptions(language) {
  const lang = pick(LANG, language);
  return lang ? `{sort: VIEWER_COUNT, broadcasterLanguages: [${lang}]}` : '{sort: VIEWER_COUNT}';
}

/**
 * Weiterblättern mit Cursor lehnt Twitch ohne Integritäts-Prüfung ab ("failed integrity check").
 * Die erste Seite geht: oben höchstens 30 Streams, in einer Kategorie bis zu 100 (PAGE).
 * Lange Listen entstehen deshalb aus den Top-30 plus den Streams der größten Kategorien.
 */
const PAGE = 100;

/** Beliebte Live-Streams (Sprache), nach Zuschauern – ohne Weiterblättern, siehe PAGE. */
async function popular(language, { games = 12, perGame = 40 } = {}) {
  const opts = streamOptions(language);
  const data = await gql(
    `query { top: streams(first: 30, options: ${opts}) { edges { node { ${STREAM_FIELDS} broadcaster { ${USER_FIELDS} } } } }
      games(first: ${games}, options: {sort: VIEWER_COUNT}) { edges { node { streams(first: ${perGame}, options: ${opts}) { edges { node { ${STREAM_FIELDS} broadcaster { ${USER_FIELDS} } } } } } } } }`,
  );
  const seen = new Set();
  return [...edges(data.top), ...edges(data.games).flatMap((e) => edges(e.node?.streams))]
    .map((e) => toStream(e.node))
    .filter((v) => v && !seen.has(v.id) && seen.add(v.id))
    .sort((a, b) => b.viewers - a.viewers);
}

/** Startseite: beliebte Streams (Sprache), weltweit beliebt und die größten Kategorien. */
export async function home({ language = 'de' } = {}) {
  const [lang, data] = await Promise.all([
    popular(language, { games: 8, perGame: 30 }),
    gql(
      `query { top: streams(first: 12, options: {sort: VIEWER_COUNT}) { edges { node { ${STREAM_FIELDS} broadcaster { ${USER_FIELDS} } } } }
        games(first: 24, options: {sort: VIEWER_COUNT}) { edges { node { ${GAME_FIELDS} } } } }`,
    ),
  ]);
  return {
    streams: lang,
    // Weiterblättern geht nicht (siehe PAGE) – die Liste ist dafür gleich lang
    next: null,
    top: edges(data.top).map((e) => toStream(e.node)).filter(Boolean),
    games: edges(data.games).map((e) => toGame(e.node)).filter(Boolean),
  };
}

/** Live-Kanäle nach Zuschauern (Durchsuchen → Live-Kanäle). */
export async function streams({ language = '' } = {}) {
  return { items: await popular(language) };
}

/** Die meistgeschauten Kategorien (Durchsuchen → Kategorien). */
export async function games() {
  const data = await gql(`query { games(first: ${PAGE}, options: {sort: VIEWER_COUNT}) { edges { node { ${GAME_FIELDS} } } } }`);
  return { items: edges(data.games).map((e) => toGame(e.node)).filter(Boolean) };
}

/** Weitere beliebte Streams (Startseite weiter unten). Klappt nur mit Integritäts-Prüfung, siehe PAGE. */
export async function moreStreams({ language = 'de', cursor }) {
  const data = await gql(
    `query($after: Cursor) { streams(first: 24, after: $after, options: ${streamOptions(language)}) { edges { cursor node { ${STREAM_FIELDS} broadcaster { ${USER_FIELDS} } } } pageInfo { hasNextPage } } }`,
    { after: cursor },
  );
  return { items: edges(data.streams).map((e) => toStream(e.node)).filter(Boolean), next: nextCursor(data.streams) };
}

/** Streams einer Kategorie. */
export async function category(name, { language = '', cursor = null } = {}) {
  const data = await gql(
    `query($name: String!) { game(name: $name) { ${GAME_FIELDS} streams(first: ${PAGE}, options: ${streamOptions(language)}) { edges { node { ${STREAM_FIELDS} broadcaster { ${USER_FIELDS} } } } } } }`,
    { name: String(name).slice(0, 200) },
  );
  if (!data.game) throw new TwitchError('Kategorie nicht gefunden');
  // Kein Weiterblättern (siehe PAGE); [cursor] bleibt nur für ältere Aufrufer
  void cursor;
  return { game: toGame(data.game), items: edges(data.game.streams).map((e) => toStream(e.node)).filter(Boolean), next: null };
}

// Zeiträume für Clips wie auf twitch.tv: 24 Stunden, 7 Tage, 30 Tage, alle
const clipPeriod = (p) => pick(CLIP_PERIODS, p) ?? 'LAST_WEEK';

/** Beliebteste Clips einer Kategorie im Zeitraum (Sprache wie bei den Streams). */
export async function categoryClips(name, { period = 'week', language = '' } = {}) {
  const lang = pick(LANG, language);
  const data = await gql(
    `query($name: String!) { game(name: $name) { clips(first: 60, criteria: {period: ${clipPeriod(period)}, sort: VIEWS_DESC${lang ? `, languages: [${lang}]` : ''}}) { edges { node { ${CLIP_FIELDS} } } } } }`,
    { name: String(name).slice(0, 200) },
  );
  if (!data.game) throw new TwitchError('Kategorie nicht gefunden');
  return { items: edges(data.game.clips).map((e) => toClip(e.node)).filter(Boolean) };
}

/** Meistgesehene Videos (vergangene Streams, Highlights …) einer Kategorie. */
export async function categoryVideos(name, { language = '' } = {}) {
  const lang = pick(LANG, language) ? language : null;
  const data = await gql(
    `query($name: String!) { game(name: $name) { videos(first: 60, sort: VIEWS${lang ? `, languages: ["${lang}"]` : ''}) { edges { node { ${VIDEO_FIELDS} owner { ${USER_FIELDS} } } } } } }`,
    { name: String(name).slice(0, 200) },
  );
  if (!data.game) throw new TwitchError('Kategorie nicht gefunden');
  return { items: edges(data.game.videos).map((e) => toVod(e.node)).filter(Boolean) };
}

const SEARCH_CHANNELS = `channels { cursor items { ${USER_FIELDS} followers { totalCount } stream { ${STREAM_FIELDS} } } }`;

/** Kanäle einer Suchseite: genau der gesuchte zuerst, dann wer live ist (nach Zuschauern), dann der Rest. */
export function sortChannels(items, query) {
  const channels = (Array.isArray(items) ? items : []).map(toChannel).filter(Boolean);
  const wanted = String(query).trim().toLowerCase().replace(/^@/, '');
  const exact = channels.filter((c) => c.login === wanted || c.name.toLowerCase() === wanted);
  const rest = channels.filter((c) => !exact.includes(c));
  const live = rest.filter((c) => c.live).sort((a, b) => b.live.viewers - a.live.viewers);
  return [...exact, ...live, ...rest.filter((c) => !c.live)];
}

/**
 * Suche wie auf twitch.tv: Kanäle (mit Weiterblättern), Kategorien, Live-Kanäle mit passendem Tag
 * ("deutsch", "speedrun" …) und vergangene Videos. Alles in einer Abfrage.
 */
export async function search(query) {
  const q = String(query).slice(0, 200);
  const data = await gql(
    `query($q: String!) {
      channels: searchFor(userQuery: $q, platform: "web", options: {targets: [{index: CHANNEL}]}) { ${SEARCH_CHANNELS} }
      more: searchFor(userQuery: $q, platform: "web") {
        channelsWithTag { items { ${USER_FIELDS} stream { ${STREAM_FIELDS} } } }
        videos { items { ${VIDEO_FIELDS} owner { ${USER_FIELDS} } } } }
      searchCategories(query: $q, first: 12) { edges { node { ${GAME_FIELDS} } } } }`,
    { q },
  );
  const seen = new Set();
  const live = (data.more?.channelsWithTag?.items ?? [])
    .map((u) => (u?.stream ? toStream(u.stream, u) : null))
    .filter((v) => v && !seen.has(v.id) && seen.add(v.id))
    .sort((a, b) => b.viewers - a.viewers)
    .slice(0, 60);
  return {
    channels: sortChannels(data.channels?.channels?.items, q),
    next: data.channels?.channels?.cursor || null,
    games: edges(data.searchCategories).map((e) => toGame(e.node)).filter(Boolean),
    live,
    videos: (data.more?.videos?.items ?? []).map((v) => toVod(v)).filter(Boolean),
  };
}

/** Weitere Kanäle zur Suche ([cursor] aus search() bzw. dem letzten Aufruf). */
export async function searchChannels(query, cursor) {
  const q = String(query).slice(0, 200);
  const data = await gql(
    `query($q: String!, $after: String) { searchFor(userQuery: $q, platform: "web", options: {targets: [{index: CHANNEL, cursor: $after}]}) { ${SEARCH_CHANNELS} } }`,
    { q, after: String(cursor).slice(0, 100) },
  );
  return { items: sortChannels(data.searchFor?.channels?.items, q), next: data.searchFor?.channels?.cursor || null };
}

/** Vorschläge beim Tippen (wie im Suchfeld auf twitch.tv). */
export async function suggestions(query) {
  const q = String(query ?? '').trim().slice(0, 100);
  if (!q) return [];
  const data = await gql(
    `query($q: String!) { searchSuggestions(queryFragment: $q, withOfflineChannelContent: true) { edges { node { text
      content { __typename
        ... on SearchSuggestionChannel { isLive isVerified login profileImageURL(width: 50) user { ${USER_FIELDS} stream { ${STREAM_FIELDS} } } }
        ... on SearchSuggestionCategory { game { ${GAME_FIELDS} } } }
      matchingCharacters { start end } } } } }`,
    { q },
  );
  return toSuggestions(data.searchSuggestions);
}

/**
 * Vorschläge für die Oberfläche: { type: 'channel' | 'category' | 'query', text, match: [start, end] | null, … }.
 * Kanal: login, name, avatar, verified, live (Stream wie toStream oder null). Kategorie: game (wie toGame).
 */
export function toSuggestions(conn) {
  const out = [];
  const seen = new Set();
  for (const e of edges(conn)) {
    const n = e?.node;
    const text = String(n?.text ?? '').trim();
    if (!text) continue;
    const m = n.matchingCharacters;
    const match = m && Number.isInteger(m.start) && Number.isInteger(m.end) && m.start >= 0 && m.end > m.start && m.end <= text.length ? [m.start, m.end] : null;
    const c = n.content;
    let s;
    if (c?.__typename === 'SearchSuggestionChannel') {
      const login = String(c.login ?? c.user?.login ?? '').toLowerCase();
      if (!LOGIN.test(login)) continue;
      const live = c.user?.stream ? toStream(c.user.stream, { ...c.user, login }) : null;
      s = { type: 'channel', key: `c:${login}`, text, match, login, userId: c.user?.id ?? null, name: c.user?.displayName || text, avatar: c.user?.profileImageURL ?? c.profileImageURL ?? null, verified: c.isVerified === true, live };
    } else if (c?.__typename === 'SearchSuggestionCategory') {
      const game = toGame(c.game);
      if (!game) continue;
      s = { type: 'category', key: `g:${game.name.toLowerCase()}`, text, match, game };
    } else {
      s = { type: 'query', key: `q:${text.toLowerCase()}`, text, match };
    }
    if (seen.has(s.key)) continue;
    seen.add(s.key);
    out.push(s);
  }
  return out;
}

// Videos eines Kanals wie auf twitch.tv filtern: alle, vergangene Übertragungen, Highlights, hochgeladen
const VIDEO_TYPES = { all: null, archive: 'ARCHIVE', highlight: 'HIGHLIGHT', upload: 'UPLOAD' };

const videosField = (type) =>
  `videos(first: 30, after: $after, sort: TIME${pick(VIDEO_TYPES, type) ? `, type: ${pick(VIDEO_TYPES, type)}` : ''}) { edges { cursor node { ${VIDEO_FIELDS} } } pageInfo { hasNextPage } }`;

const CHANNEL_QUERY = `query($login: String!, $after: Cursor) { user(login: $login) {
  ${USER_FIELDS} profileImageURL150: profileImageURL(width: 150) description bannerImageURL followers { totalCount }
  stream { ${STREAM_FIELDS} }
  ${videosField('all')} } }`;

// Zuletzt live und Zeitplan – eigene Abfrage, damit die Kanalseite auch ohne sie lädt
const CHANNEL_EXTRAS = `query($login: String!) { user(login: $login) {
  lastBroadcast { startedAt title game { id name displayName } }
  channel { schedule { segments { id startAt endAt title isCancelled categories { id name displayName } } } } } }`;

/** Letzte Übertragung: { startedAt, title, game } oder null. */
export function toLastBroadcast(b) {
  const startedAt = ms(b?.startedAt);
  return startedAt ? { startedAt, title: b.title ?? '', game: game(b.game) } : null;
}

/** Zeitplan: die nächsten Termine (höchstens 7, ohne vergangene), { start, end, title, cancelled, category }. */
export function toSchedule(segments, now = Date.now()) {
  return (Array.isArray(segments) ? segments : [])
    .map((s) => ({ id: String(s?.id ?? ''), start: ms(s?.startAt), end: ms(s?.endAt), title: String(s?.title ?? ''), cancelled: s?.isCancelled === true, category: game(s?.categories?.[0]) }))
    .filter((s) => s.start && (s.end ?? s.start + 60 * 60 * 1000) > now)
    .sort((a, b) => a.start - b.start)
    .slice(0, 7);
}

/** Kanalseite: Kopf, laufender Stream, VODs, zuletzt live und Zeitplan. */
export async function channel(login) {
  if (!validLogin(login)) throw new TwitchError('Ungültiger Kanal');
  const [data, extras] = await Promise.all([gql(CHANNEL_QUERY, { login: login.toLowerCase(), after: null }), gql(CHANNEL_EXTRAS, { login: login.toLowerCase() }).catch(() => null)]);
  const u = data.user;
  if (!u) throw new TwitchError('Kanal nicht gefunden');
  const owner = { login: u.login, displayName: u.displayName, profileImageURL: u.profileImageURL };
  return {
    platform: 'twitch',
    login: u.login.toLowerCase(),
    userId: u.id,
    name: u.displayName || u.login,
    avatar: u.profileImageURL150 || u.profileImageURL || null,
    banner: u.bannerImageURL ?? null,
    description: u.description ?? '',
    followers: u.followers?.totalCount ?? null,
    live: u.stream ? toStream(u.stream, u) : null,
    lastLive: toLastBroadcast(extras?.user?.lastBroadcast),
    schedule: toSchedule(extras?.user?.channel?.schedule?.segments),
    items: edges(u.videos).map((e) => toVod(e.node, owner)).filter(Boolean),
    next: nextCursor(u.videos),
  };
}

/** "Über …" unter dem Stream: Beschreibung und Kanal-Panels (Bild, Titel, Text, Link) wie auf twitch.tv. */
export async function channelAbout(login) {
  if (!validLogin(login)) throw new TwitchError('Ungültiger Kanal');
  const data = await gql(
    `query($login: String!) { user(login: $login) { id description panels { id type ... on DefaultPanel { title description imageURL linkURL altText } } } }`,
    { login: login.toLowerCase() },
  );
  const u = data.user;
  if (!u) throw new TwitchError('Kanal nicht gefunden');
  const https = (url) => (typeof url === 'string' && /^https?:\/\//i.test(url) ? url.replace(/^http:/i, 'https:') : null);
  const panels = (Array.isArray(u.panels) ? u.panels : [])
    .filter((p) => p?.type === 'DEFAULT')
    .map((p) => ({
      id: String(p.id ?? ''),
      title: String(p.title ?? '').slice(0, 200),
      text: String(p.description ?? '').slice(0, 3000),
      image: https(p.imageURL),
      link: https(p.linkURL),
      alt: String(p.altText ?? '').slice(0, 200),
    }))
    .filter((p) => p.title || p.text || p.image)
    .slice(0, 30);
  return { description: String(u.description ?? '').slice(0, 1000), panels };
}

/** VODs eines Kanals, nach Art gefiltert ([type]: all | archive | highlight | upload), mit Weiterblättern. */
export async function channelVideos(login, { type = 'all', cursor = null } = {}) {
  if (!validLogin(login)) throw new TwitchError('Ungültiger Kanal');
  const data = await gql(`query($login: String!, $after: Cursor) { user(login: $login) { ${USER_FIELDS} ${videosField(type)} } }`, {
    login: login.toLowerCase(),
    after: cursor,
  });
  const u = data.user;
  if (!u) return { items: [], next: null };
  const owner = { login: u.login, displayName: u.displayName, profileImageURL: u.profileImageURL };
  return { items: edges(u.videos).map((e) => toVod(e.node, owner)).filter(Boolean), next: nextCursor(u.videos) };
}

/** Weitere VODs eines Kanals (alle Arten). */
export function channelMore(login, cursor, type = 'all') {
  return channelVideos(login, { type, cursor });
}

/** Beliebteste Clips eines Kanals im Zeitraum ([period]: day | week | month | all). */
export async function channelClips(login, { period = 'week' } = {}) {
  if (!validLogin(login)) throw new TwitchError('Ungültiger Kanal');
  const data = await gql(`query($login: String!) { user(login: $login) { ${USER_FIELDS} clips(first: 60, criteria: {period: ${clipPeriod(period)}, sort: VIEWS_DESC}) { edges { node { ${CLIP_FIELDS} } } } } }`, {
    login: login.toLowerCase(),
  });
  const u = data.user;
  if (!u) return { items: [] };
  return { items: edges(u.clips).map((e) => toClip(e.node, u)).filter(Boolean) };
}

/** Kanäle (z. B. die, denen man auf diesem PC folgt) mit ihrem Live-Status. */
export async function users(logins) {
  const list = [...new Set((logins ?? []).map((l) => String(l).toLowerCase()).filter((l) => LOGIN.test(l)))];
  const out = [];
  for (let i = 0; i < list.length; i += 50) {
    const data = await gql(`query($logins: [String!]) { users(logins: $logins) { ${USER_FIELDS} stream { ${STREAM_FIELDS} } } }`, { logins: list.slice(i, i + 50) });
    out.push(...(data.users ?? []).map(toChannel).filter(Boolean));
  }
  return out;
}

/**
 * Wer ist seit dem letzten Blick live gegangen? [seen]: Map Login → war live (letzter Blick), [channels]:
 * wie users(). Kanäle, die zum ersten Mal beobachtet werden, zählen nicht (beim Start, nach dem Folgen
 * oder Einschalten wären sonst alle Laufenden "neu"). → { seen: neue Map, fresh: Kanäle, die live gingen }.
 */
export function newlyLive(seen, channels) {
  const next = new Map();
  const fresh = [];
  for (const c of channels ?? []) {
    if (!c?.login) continue;
    const live = Boolean(c.live);
    if (live && seen?.has(c.login) && !seen.get(c.login)) fresh.push(c);
    next.set(c.login, live);
  }
  return { seen: next, fresh };
}

/** Was gerade läuft (für den Player): Titel, Kategorie, Zuschauer, Kanal. */
export async function watchInfo(id) {
  const t = parseId(id);
  if (!t) throw new TwitchError('Ungültiger Twitch-Stream');
  if (t.clip) {
    const data = await gql(`query($slug: ID!) { clip(slug: $slug) { ${CLIP_FIELDS} videoOffsetSeconds video { id } broadcaster { followers { totalCount } } } }`, { slug: t.clip });
    const c = toClip(data.clip);
    if (!c) throw new TwitchError('Diesen Clip gibt es nicht mehr');
    return { ...c, followers: data.clip.broadcaster?.followers?.totalCount ?? null, clipVod: data.clip.video?.id ?? null, clipOffset: Number(data.clip.videoOffsetSeconds) || 0 };
  }
  if (t.vod) {
    const data = await gql(`query($id: ID!) { video(id: $id) { ${VIDEO_FIELDS} owner { ${USER_FIELDS} followers { totalCount } } } }`, { id: t.vod });
    if (!data.video) throw new TwitchError('Dieses Video gibt es nicht mehr');
    const v = toVod(data.video);
    return { ...v, channelUserId: data.video.owner?.id ?? null, followers: data.video.owner?.followers?.totalCount ?? null };
  }
  const data = await gql(`query($login: String!) { user(login: $login) { ${USER_FIELDS} followers { totalCount } stream { ${STREAM_FIELDS} } } }`, { login: t.login });
  const u = data.user;
  if (!u) throw new TwitchError('Kanal nicht gefunden');
  if (!u.stream) throw new TwitchError(`${u.displayName || u.login} ist gerade nicht live`, { code: 'offline' });
  return { ...toStream(u.stream, u), followers: u.followers?.totalCount ?? null };
}

// ------------------------------------------------------------------ Spul-Vorschau

/**
 * Vorschaubilder für die Zeitleiste eines VODs aus Twitchs info.json – im Format von YouTubes Storyboard
 * ({ template mit $M für das Blatt, width, height, count, intervalMs, columns, rows }). Die Bilder liegen
 * neben der info.json ("…-high-0.jpg", "…-high-1.jpg" …).
 */
export function toStoryboard(info, url) {
  const list = Array.isArray(info) ? info : [];
  const best = list.find((x) => x?.quality === 'high') ?? list[0];
  if (!best || !Array.isArray(best.images) || !best.images.length || typeof url !== 'string') return null;
  const m = /^([\w.-]*-)0(\.(?:jpg|jpeg|png|webp))$/.exec(String(best.images[0]));
  const slash = url.lastIndexOf('/');
  if (!m || slash < 8) return null;
  const sb = { width: Number(best.width), height: Number(best.height), count: Number(best.count), columns: Number(best.cols), rows: Number(best.rows) };
  if (!Object.values(sb).every((n) => Number.isInteger(n) && n > 0)) return null;
  return { template: `${url.slice(0, slash + 1)}${m[1]}$M${m[2]}`, intervalMs: (Number(best.interval) || 0) * 1000, ...sb };
}

/** Spul-Vorschau eines VODs (null, wenn Twitch keine hat). */
export async function vodStoryboard(vod) {
  if (!VOD.test(String(vod))) return null;
  const data = await gql('query($id: ID!) { video(id: $id) { seekPreviewsURL } }', { id: String(vod) });
  const url = data.video?.seekPreviewsURL;
  if (typeof url !== 'string' || !/^https:\/\//.test(url)) return null;
  const res = await fetchImpl(url);
  if (!res.ok) return null;
  return toStoryboard(await res.json().catch(() => null), url);
}

// ------------------------------------------------------------------ Wiedergabe

const TOKEN_QUERY =
  'query PlaybackAccessToken_Template($login: String!, $isLive: Boolean!, $vodID: ID!, $isVod: Boolean!, $playerType: String!, $platform: String!) {' +
  '  streamPlaybackAccessToken(channelName: $login, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) { value signature authorization { isForbidden forbiddenReasonCode } __typename }' +
  '  videoPlaybackAccessToken(id: $vodID, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isVod) { value signature __typename } }';

const FORBIDDEN = {
  UNAUTHORIZED_ENTITLEMENTS: 'Nur für Abonnenten des Kanals – melde dich mit einem Konto an, das den Kanal abonniert hat.',
  GEOBLOCK: 'Dieser Stream ist in deinem Land nicht verfügbar.',
};

/**
 * Adressmuster der Playlist-Proxys des Twitch-Werbeblockers (Einstellung twitchProxyUrl, leer = luminous.dev;
 * cdn-perfprod.com antwortet seit 12/2026 nur noch mit einer Cloudflare-Sperre). httpproxy://-Adressen laufen über den Hauptprozess und brauchen keine CORS-Freigabe.
 * Gleiche Zerlegung wie parseProxyUrls im Werbeblocker.
 */
export function proxyPatterns(text) {
  const entries = String(text ?? '').split(/[\s,;]+/).filter(Boolean);
  const hosts = entries
    .filter((s) => /^https:\/\/[^/\s]+/i.test(s))
    .map((s) => {
      try {
        const u = new URL(s.split('{channel}').join('x'));
        return `${u.protocol}//${u.hostname}/*`;
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  if (hosts.length) return [...new Set(hosts)];
  if (entries.some((s) => /^httpproxy:\/\/[^/\s]+/i.test(s))) return [];
  return ['https://*.luminous.dev/*'];
}

/**
 * Usher-Adresse (HLS-Master-Playlist) bauen. [enhanced]: auch HEVC und AV1 anfragen (Enhanced Broadcasting,
 * bis 1440p) – Shaka nimmt davon nur, was der PC abspielen kann; sonst nur H.264.
 */
export function usherUrl({ login = null, vod = null, token, enhanced = false }) {
  const u = new URL(vod ? `https://usher.ttvnw.net/vod/${vod}.m3u8` : `https://usher.ttvnw.net/api/channel/hls/${login}.m3u8`);
  const p = u.searchParams;
  p.set('allow_source', 'true');
  p.set('allow_audio_only', 'true');
  p.set('cdm', 'wv');
  p.set('fast_bread', 'true');
  p.set('p', String(Math.floor(Math.random() * 1e7)));
  p.set('play_session_id', randomHex(32));
  p.set('player_backend', 'mediaplayer');
  p.set('playlist_include_framerate', 'true');
  p.set('reassignments_supported', 'true');
  // Standard nur H.264: läuft überall, und das schwarze Ersatz-Stück des Werbeblockers ist H.264 (bei
  // HEVC/AV1 verdeckt er die Werbung stattdessen)
  p.set('supported_codecs', enhanced ? 'av1,h265,h264' : 'h264');
  p.set('sig', token.signature);
  p.set('token', token.value);
  return u.toString();
}

/**
 * Die Datei eines Clips: beste Qualität bis [maxHeight] (sonst die kleinste), mit Zugangs-Token.
 * [clip]: { playbackAccessToken: { signature, value }, videoQualities: [{ quality, frameRate, sourceURL }] }.
 */
export function clipSource(clip, maxHeight = 1080) {
  const tok = clip?.playbackAccessToken;
  if (!tok?.signature || !tok.value) return null;
  const list = (Array.isArray(clip.videoQualities) ? clip.videoQualities : [])
    .map((q) => ({ height: parseInt(q?.quality, 10) || 0, fps: Number(q?.frameRate) || 0, url: q?.sourceURL }))
    .filter((q) => typeof q.url === 'string' && /^https:\/\//.test(q.url))
    .sort((a, b) => b.height - a.height || b.fps - a.fps);
  const pick = list.find((q) => q.height <= (maxHeight || 1080)) ?? list[list.length - 1];
  if (!pick) return null;
  const u = new URL(pick.url);
  u.searchParams.set('sig', tok.signature);
  u.searchParams.set('token', tok.value);
  return { url: u.toString(), height: pick.height };
}

/**
 * Stumme Vorschau im Titelbild der Startseite: anonym (zählt nicht als Zuschauer des Kontos) und als Player
 * "autoplay" wie bei twitch.tv – 360p, in der Regel ohne Werbung.
 */
export async function previewUrl(login) {
  if (!validLogin(login)) throw new TwitchError('Ungültiger Kanal');
  const name = login.toLowerCase();
  const data = await gql(TOKEN_QUERY, { isLive: true, login: name, isVod: false, vodID: '', playerType: 'autoplay', platform: 'android' }, { auth: false, clientId: WEB_CLIENT });
  const tok = data.streamPlaybackAccessToken;
  if (!tok?.value || !tok.signature || tok.authorization?.isForbidden) throw new TwitchError('Keine Vorschau');
  return usherUrl({ login: name, token: tok });
}

/**
 * Wiedergabe-Adresse für 'twitch:<login>' bzw. 'twitch-vod:<id>'. Angemeldet zuerst mit dem Konto
 * (Abo-Streams, Abonnenten ohne Werbung), sonst anonym. Clips ('twitch-clip:<slug>') sind eine
 * MP4-Datei (bis [maxHeight]).
 */
export async function playback(id, { maxHeight = 1080, enhanced = false } = {}) {
  const t = parseId(id);
  if (!t) throw new TwitchError('Ungültiger Twitch-Stream');
  if (t.clip) return clipPlayback(t.clip, maxHeight);
  const variables = { isLive: !t.vod, login: t.login ?? '', isVod: Boolean(t.vod), vodID: t.vod ?? '', playerType: 'site', platform: 'web' };
  let lastError = null;
  for (const auth of authImpl() ? [true, false] : [false]) {
    try {
      const data = await gql(TOKEN_QUERY, variables, { auth, clientId: WEB_CLIENT });
      const tok = data.streamPlaybackAccessToken ?? data.videoPlaybackAccessToken;
      if (!tok?.value || !tok.signature) throw new TwitchError(t.vod ? 'Dieses Video gibt es nicht mehr' : 'Kanal nicht gefunden');
      if (tok.authorization?.isForbidden) {
        const code = tok.authorization.forbiddenReasonCode;
        throw new TwitchError(FORBIDDEN[code] ?? `Twitch erlaubt die Wiedergabe nicht (${code || 'gesperrt'})`, { code, signIn: code === 'UNAUTHORIZED_ENTITLEMENTS' && !authImpl() });
      }
      const account = auth ? authImpl() : null;
      const viewer = {
        'Device-ID': deviceId,
        'X-Device-Id': deviceId,
        'Client-Session-Id': clientSessionId,
        'Client-ID': account?.clientId ?? WEB_CLIENT,
        Authorization: account?.token ? `OAuth ${account.token}` : '',
      };
      return { url: usherUrl({ login: t.login, vod: t.vod, token: tok, enhanced }), isLive: !t.vod, login: t.login, vod: t.vod, account: auth, viewer };
    } catch (err) {
      lastError = err;
      if (err.code && FORBIDDEN[err.code] && !auth) break;
    }
  }
  throw lastError;
}

/** Clip: MP4-Datei in der besten Qualität bis [maxHeight], mit Twitchs Zugangs-Token. */
export async function clipPlayback(slug, maxHeight = 1080) {
  if (!CLIP_SLUG.test(slug ?? '')) throw new TwitchError('Ungültiger Clip');
  const data = await gql(
    'query($slug: ID!) { clip(slug: $slug) { broadcaster { login } playbackAccessToken(params: {platform: "web", playerBackend: "mediaplayer", playerType: "site"}) { signature value } videoQualities { frameRate quality sourceURL } } }',
    { slug },
    { clientId: WEB_CLIENT },
  );
  const c = data.clip;
  if (!c) throw new TwitchError('Diesen Clip gibt es nicht mehr');
  const src = clipSource(c, maxHeight);
  if (!src) throw new TwitchError('Twitch gibt den Clip gerade nicht heraus');
  return { url: src.url, isLive: false, login: c.broadcaster?.login?.toLowerCase() ?? null, vod: null, clip: slug, account: false, viewer: null, height: src.height };
}

// ------------------------------------------------------------------ Mit Konto

/** Wer ist angemeldet? */
export async function currentUser() {
  const data = await gql(`query { currentUser { ${USER_FIELDS} } }`, {}, { auth: true });
  const u = data.currentUser;
  if (!u) throw new TwitchError('Twitch-Anmeldung abgelaufen', { code: 401, signIn: true });
  return { id: u.id, login: u.login.toLowerCase(), name: u.displayName || u.login, avatar: u.profileImageURL ?? null };
}

/**
 * Kanäle, denen das Konto folgt: über die offizielle Twitch-API (Berechtigung "user:read:follows"),
 * sonst über GraphQL. [userId]: das angemeldete Konto.
 */
export async function followedChannels(userId) {
  let helixError = null;
  if (userId) {
    try {
      return await followedHelix(userId);
    } catch (err) {
      if (err.code === 401) throw err;
      helixError = err;
    }
  }
  let list;
  try {
    list = await followedGql();
  } catch (err) {
    throw helixError ?? err;
  }
  // GraphQL kennt das Konto nicht (currentUser leer) – dann lieber den Fehler der offiziellen API melden
  if (!list.length && helixError) throw helixError;
  return list;
}

/**
 * Gefolgte über Helix: GET /helix/channels/followed (Bilder und Live-Status kommen danach über users()).
 * Die Liste trägt `complete`: true, wenn sie alle Gefolgten enthält (nicht am [limit] abgeschnitten).
 */
export async function followedHelix(userId, limit = 2000) {
  const account = authImpl();
  if (!account) throw new TwitchError('Nicht bei Twitch angemeldet', { signIn: true });
  const out = [];
  out.complete = false;
  let after = null;
  while (out.length < limit) {
    const url = `https://api.twitch.tv/helix/channels/followed?user_id=${encodeURIComponent(userId)}&first=100${after ? `&after=${encodeURIComponent(after)}` : ''}`;
    const res = await fetchImpl(url, { headers: { 'Client-Id': account.clientId, Authorization: `Bearer ${account.token}` } });
    const j = await res.json().catch(() => null);
    if (res.status === 401) {
      // Fehlende Berechtigung heißt nicht, dass die Anmeldung abgelaufen ist
      if (/scope/i.test(j?.message ?? '')) throw new TwitchError(`Twitch erlaubt das Lesen der gefolgten Kanäle nicht (${j.message})`, { code: 'scope', signIn: true });
      onUnauthorized();
      throw new TwitchError('Twitch-Anmeldung abgelaufen', { code: 401, signIn: true });
    }
    if (!res.ok || !j) throw new TwitchError(`Twitch-API: HTTP ${res.status} ${j?.message ?? ''}`.trim(), { code: res.status });
    for (const f of j.data ?? []) {
      const login = String(f.broadcaster_login ?? '').toLowerCase();
      if (LOGIN.test(login)) out.push({ kind: 'channel', platform: 'twitch', login, userId: f.broadcaster_id ?? null, name: f.broadcaster_name || login, avatar: null, followers: null, live: null, followedAt: ms(f.followed_at) });
    }
    after = j.pagination?.cursor ?? null;
    if (!after) {
      out.complete = true;
      break;
    }
  }
  return out;
}

async function followedGql(limit = 300) {
  const out = [];
  out.complete = false;
  let after = null;
  while (out.length < limit) {
    const data = await gql(
      `query($after: Cursor) { currentUser { follows(first: 100, after: $after) { edges { cursor followedAt node { ${USER_FIELDS} stream { ${STREAM_FIELDS} } } } pageInfo { hasNextPage } } } }`,
      { after },
      { auth: true },
    );
    const conn = data.currentUser?.follows;
    for (const e of edges(conn)) {
      const c = toChannel(e.node);
      if (c) out.push({ ...c, followedAt: ms(e.followedAt) });
    }
    after = nextCursor(conn);
    if (!after) {
      // Ohne Konto-Daten (currentUser leer) ist die Liste nicht verlässlich
      out.complete = Boolean(data.currentUser);
      break;
    }
  }
  return out;
}

/** Folgen / Entfolgen mit dem Konto. */
export async function follow(userId, on) {
  if (!/^\d{1,20}$/.test(String(userId ?? ''))) throw new TwitchError('Ungültiger Kanal');
  const query = on
    ? 'mutation($id: ID!) { followUser(input: {targetID: $id, disableNotifications: false}) { follow { followedAt } error { code } } }'
    : 'mutation($id: ID!) { unfollowUser(input: {targetID: $id}) { follow { followedAt } } }';
  const data = await gql(query, { id: String(userId) }, { auth: true });
  const code = data.followUser?.error?.code;
  if (code) throw new TwitchError(`Twitch: ${code}`);
  if (on ? !data.followUser : !data.unfollowUser) throw new TwitchError('Twitch hat nicht geantwortet');
  return true;
}

// ------------------------------------------------------------------ Anmeldung per Code (twitch.tv/activate)

export class DeviceLoginError extends Error {
  constructor(reason, message) {
    super(message ?? reason);
    this.reason = reason; // 'expired' | 'denied' | 'cancelled' | 'error'
  }
}

async function postForm(url, params) {
  const res = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params).toString() });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, json };
}

/**
 * Code holen. Ergebnis: { userCode, verificationUrl, activateUrl, expiresAt, done, cancel } –
 * done liefert die Tokens { access_token, refresh_token, expires_at, scopes, client_id }.
 */
export async function startDeviceLogin({ wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let scopes = SCOPES;
  let start = await postForm('https://id.twitch.tv/oauth2/device', { client_id: TV_CLIENT, scopes });
  // Nimmt Twitch die Rechte für die Chat-Befehle nicht an: mit den Grundrechten anmelden
  if (!start.json.device_code && start.status >= 400 && start.status < 500) {
    scopes = BASE_SCOPES;
    start = await postForm('https://id.twitch.tv/oauth2/device', { client_id: TV_CLIENT, scopes });
  }
  if (!start.ok || !start.json.device_code) throw new Error(`Twitch gibt gerade keinen Code heraus (${start.json.message ?? start.status})`);
  const { device_code: deviceCode, user_code: userCode, verification_uri: verificationUrl, expires_in: expiresIn = 1800, interval = 5 } = start.json;
  const expiresAt = Date.now() + expiresIn * 1000;
  let cancelled = false;
  let cancelWait = null;
  const done = (async () => {
    let delay = Math.max(2, interval) * 1000;
    while (!cancelled) {
      await Promise.race([wait(delay), new Promise((r) => (cancelWait = r))]);
      if (cancelled) break;
      if (Date.now() > expiresAt) throw new DeviceLoginError('expired', 'Der Code ist abgelaufen');
      const r = await postForm('https://id.twitch.tv/oauth2/token', {
        client_id: TV_CLIENT,
        device_code: deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        scopes,
      }).catch(() => null);
      if (!r) continue;
      if (r.ok && r.json.access_token) return tokensFrom(r.json, TV_CLIENT);
      const msg = String(r.json.message ?? '');
      if (/authorization_pending/.test(msg)) continue;
      if (/slow_down/.test(msg)) {
        delay += 5000;
        continue;
      }
      if (/expired|invalid device code/i.test(msg)) throw new DeviceLoginError('expired', 'Der Code ist abgelaufen');
      if (/denied/i.test(msg)) throw new DeviceLoginError('denied', 'Die Anmeldung wurde abgelehnt');
      // Twitch gerade überlastet oder gestört: der Code gilt weiter
      if (r.status >= 500 || r.status === 429 || r.status === 408) continue;
      throw new DeviceLoginError('error', msg || `HTTP ${r.status}`);
    }
    throw new DeviceLoginError('cancelled', 'Abgebrochen');
  })();
  return {
    userCode,
    verificationUrl,
    // Mit vorausgefülltem Code (fürs Anmeldefenster am PC)
    activateUrl: `${verificationUrl}${verificationUrl.includes('?') ? '&' : '?'}device-code=${encodeURIComponent(userCode)}`,
    expiresAt,
    done,
    cancel() {
      cancelled = true;
      cancelWait?.();
    },
  };
}

export function tokensFrom(json, clientId) {
  return {
    access_token: json.access_token,
    refresh_token: json.refresh_token ?? null,
    expires_at: json.expires_in ? Date.now() + json.expires_in * 1000 : null,
    scopes: Array.isArray(json.scope) ? json.scope : String(json.scope ?? '').split(' ').filter(Boolean),
    client_id: clientId,
  };
}

/** Zugangs-Token erneuern (öffentlicher Client: ohne Geheimnis). */
export async function refreshTokens(tokens) {
  if (!tokens?.refresh_token) throw new TwitchError('Twitch-Anmeldung abgelaufen', { code: 401, signIn: true });
  const r = await postForm('https://id.twitch.tv/oauth2/token', { client_id: tokens.client_id ?? TV_CLIENT, grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
  // Nur eine Ablehnung heißt "abgelaufen" – Server- und Netzfehler und "zu viele Anfragen" sind vorübergehend
  if ([400, 401, 403].includes(r.status)) throw new TwitchError('Twitch-Anmeldung abgelaufen', { code: 401, signIn: true });
  if (!r.ok) throw new TwitchError(`Twitch ist gerade nicht erreichbar (HTTP ${r.status})`);
  if (!r.json.access_token) throw new TwitchError('Twitch-Anmeldung abgelaufen', { code: 401, signIn: true });
  return tokensFrom({ ...r.json, refresh_token: r.json.refresh_token ?? tokens.refresh_token }, tokens.client_id ?? TV_CLIENT);
}

/** Token prüfen: { login, userId, clientId, scopes, expiresIn } oder null (ungültig). */
export async function validate(token) {
  const res = await fetchImpl('https://id.twitch.tv/oauth2/validate', { headers: { Authorization: `OAuth ${token}` } });
  if (res.status === 401) return null;
  const j = await res.json().catch(() => null);
  if (!res.ok || !j?.login) throw new TwitchError(`Twitch-Prüfung fehlgeschlagen (HTTP ${res.status})`);
  return { login: j.login, userId: j.user_id, clientId: j.client_id, scopes: j.scopes ?? [], expiresIn: j.expires_in ?? null };
}

/** Abmelden: Token bei Twitch widerrufen. */
export async function revoke(tokens) {
  if (!tokens?.access_token) return;
  await postForm('https://id.twitch.tv/oauth2/revoke', { client_id: tokens.client_id ?? TV_CLIENT, token: tokens.access_token }).catch(() => {});
}
