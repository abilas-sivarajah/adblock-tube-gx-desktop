// HTTP-CONNECT-Proxy für Twitch-Playlists (TTV-LOL-PRO-v2-Format: httpproxy://[user:pass@]host:port).
// Anders als reine Master-Playlist-Proxys (luminous.dev) laufen hier sowohl Token/Usher als auch
// jede einzelne Media-Playlist (*.playlist.ttvnw.net) über den Proxy – Videostücke (.ts/.m4s)
// und das Twitch-Konto (Authorization/Cookies) gehen dagegen nie über den Proxy.

import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';

const ALLOWED_TARGETS = [
  /^gql\.twitch\.tv$/i,
  /^usher\.ttvnw\.net$/i,
  /^[a-z0-9-]+\.playlist\.(?:ttvnw|live-video)\.net$/i,
  /^video-weaver\.[a-z0-9-]+\.hls\.(?:ttvnw|live-video)\.net$/i,
];

const BLOCKED_REQ_HEADERS = new Set([
  'authorization',
  'cookie',
  'client-integrity',
  'host',
  'connection',
  'content-length',
  'proxy-authorization',
  'transfer-encoding',
]);

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 4500;
const MAX_TIMEOUT_MS = 8000;

/**
 * Zerlegt eine Proxy-Adresse der Form httpproxy://[user:pass@]host[:port].
 * Gibt null zurück, wenn es keine gültige httpproxy-Adresse ist.
 */
export function parseHttpProxy(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^httpproxy:\/\//i.test(trimmed)) return null;
  let u;
  try {
    u = new URL('http://' + trimmed.slice('httpproxy://'.length));
  } catch {
    return null;
  }
  if (!u.hostname) return null;
  // new URL('http://…:80') lässt den Standardport 80 weg – deshalb den Port selbst aus der Adresse lesen
  const authority = trimmed.slice('httpproxy://'.length).split(/[/?#]/)[0];
  const explicit = /:(\d+)$/.exec(authority.slice(authority.lastIndexOf('@') + 1));
  const port = u.port ? Number(u.port) : explicit ? Number(explicit[1]) : 8080;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const decode = (s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  const username = u.username ? decode(u.username) : null;
  const password = u.password ? decode(u.password) : null;
  return { host: u.hostname.replace(/^\[|\]$/g, ''), port, username, password };
}

/** Die httpproxy://-Adressen aus der Einstellung twitchProxyUrl (gleiche Zerlegung wie im Werbeblocker). */
export function configuredHttpProxies(text) {
  return String(text ?? '')
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter((s) => /^httpproxy:\/\/[^/\s]+/i.test(s));
}

/** Nur Proxys, die in den Einstellungen stehen – der Hauptprozess verbindet sich sonst mit keinem Host. */
export function isConfiguredHttpProxy(proxy, settingText) {
  return typeof proxy === 'string' && configuredHttpProxies(settingText).includes(proxy.trim());
}

/** Nur Twitchs Token-, Usher- und Media-Playlist-Hosts über HTTPS – nie beliebige Ziele oder Videostücke. */
export function isAllowedTwitchProxyTarget(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  if (!ALLOWED_TARGETS.some((re) => re.test(u.hostname))) return false;
  if (/^gql\.twitch\.tv$/i.test(u.hostname) && u.pathname !== '/gql') return false;
  return true;
}

/** Entfernt Konto- und Hop-by-Hop-Header und verhindert Header-Injection (CR/LF). */
export function sanitizeProxyHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [k, v] of Object.entries(headers)) {
    const key = String(k).trim();
    if (!key || /[\r\n:]/.test(key)) continue;
    if (BLOCKED_REQ_HEADERS.has(key.toLowerCase())) continue;
    const val = String(v ?? '').replace(/[\r\n]+/g, ' ').trim();
    if (val) out[key] = val;
  }
  return out;
}

/** Chunked-Body → { body, complete } (complete: der letzte, leere Chunk samt Abschluss ist da). */
function decodeChunked(buf) {
  const parts = [];
  let i = 0;
  let complete = false;
  while (i < buf.length) {
    const crlf = buf.indexOf('\r\n', i);
    if (crlf === -1) break;
    const sizeText = buf.subarray(i, crlf).toString('latin1').split(';')[0].trim();
    const len = parseInt(sizeText, 16);
    if (!Number.isFinite(len) || len < 0) break;
    const start = crlf + 2;
    if (len === 0) {
      // ohne Trailer folgt direkt eine Leerzeile, sonst Trailer bis zur Leerzeile
      complete = buf.subarray(start, start + 2).toString('latin1') === '\r\n' || buf.indexOf('\r\n\r\n', start) !== -1;
      break;
    }
    if (start + len > buf.length) break;
    parts.push(buf.subarray(start, start + len));
    i = start + len + 2;
  }
  return { body: Buffer.concat(parts), complete };
}

function decompressBody(buf, encoding) {
  const enc = String(encoding || '').toLowerCase().trim();
  if (!enc || enc === 'identity') return buf;
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf);
    if (enc === 'deflate') return zlib.inflateSync(buf);
    if (enc === 'br') return zlib.brotliDecompressSync(buf);
  } catch {
    return buf;
  }
  return buf;
}

function parseHead(raw) {
  const split = raw.indexOf('\r\n\r\n');
  if (split === -1) return null;
  const headers = {};
  const lines = raw.subarray(0, split).toString('latin1').split('\r\n');
  for (let i = 1; i < lines.length; i++) {
    const col = lines[i].indexOf(':');
    if (col > 0) headers[lines[i].slice(0, col).trim().toLowerCase()] = lines[i].slice(col + 1).trim();
  }
  return { split, headers, status: Number((/^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(lines[0] || '') || [])[1] || 0) };
}

/**
 * Ist die Antwort schon vollständig, ohne dass der Server die Verbindung schließt? (Content-Length oder
 * letzter Chunk – manche Server halten die Verbindung trotz „Connection: close“ offen.)
 */
export function responseComplete(raw) {
  const head = parseHead(raw);
  if (!head) return false;
  const bodyLen = raw.length - head.split - 4;
  if (head.status === 204 || head.status === 304 || (head.status >= 100 && head.status < 200)) return true;
  if (/chunked/i.test(head.headers['transfer-encoding'] || '')) return decodeChunked(raw.subarray(head.split + 4)).complete;
  const len = Number(head.headers['content-length']);
  return head.headers['content-length'] !== undefined && Number.isFinite(len) && bodyLen >= len;
}

export function parseHttpResponse(raw) {
  const split = raw.indexOf('\r\n\r\n');
  if (split === -1) throw new Error('Ungültige HTTP-Antwort vom Proxy');
  const headText = raw.subarray(0, split).toString('latin1');
  const lines = headText.split('\r\n');
  const statusMatch = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(lines[0] || '');
  if (!statusMatch) throw new Error('Ungültige Statuszeile vom Proxy');
  const status = Number(statusMatch[1]);
  const headers = {};
  for (let i = 1; i < lines.length; i++) {
    const col = lines[i].indexOf(':');
    if (col <= 0) continue;
    const name = lines[i].slice(0, col).trim().toLowerCase();
    headers[name] = lines[i].slice(col + 1).trim();
  }
  let bodyBuf = raw.subarray(split + 4);
  if (/chunked/i.test(headers['transfer-encoding'] || '')) bodyBuf = decodeChunked(bodyBuf).body;
  else if (headers['content-length'] !== undefined && Number.isFinite(Number(headers['content-length']))) {
    bodyBuf = bodyBuf.subarray(0, Number(headers['content-length']));
  }
  bodyBuf = decompressBody(bodyBuf, headers['content-encoding']);
  return { status, ok: status >= 200 && status < 300, body: bodyBuf.toString('utf8') };
}

/**
 * Sendet eine einzelne HTTPS-Anfrage über einen HTTP-CONNECT-Proxy.
 * [connectTls]: injizierbar für Unit-Tests (ohne echtes Netz).
 */
export async function twitchProxyFetch(
  { proxy, url, method = 'GET', headers = {}, body = null, timeoutMs = DEFAULT_TIMEOUT_MS } = {},
  { connectNet = net.connect, connectTls = tls.connect } = {},
) {
  const px = parseHttpProxy(proxy);
  if (!px) return { ok: false, status: 0, body: '', error: 'Ungültige HTTP-Proxy-Adresse' };
  if (!isAllowedTwitchProxyTarget(url)) return { ok: false, status: 0, body: '', error: 'Ziel für Proxy nicht erlaubt' };

  const target = new URL(url);
  const targetPort = Number(target.port) || 443;
  const httpMethod = String(method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
  const cleanHeaders = sanitizeProxyHeaders(headers);
  const bodyBuf = httpMethod === 'POST' && body != null ? Buffer.from(String(body), 'utf8') : null;
  if (bodyBuf && bodyBuf.length > 65536) return { ok: false, status: 0, body: '', error: 'Anfrage zu groß' };
  const ms = Math.min(MAX_TIMEOUT_MS, Math.max(500, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));

  return new Promise((resolve) => {
    let settled = false;
    let sock = null;
    let tlsSock = null;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { tlsSock?.destroy(); } catch {}
      try { sock?.destroy(); } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => done({ ok: false, status: 0, body: '', error: 'Proxy-Zeitlimit' }), ms);

    try {
      sock = connectNet({ host: px.host, port: px.port });
    } catch (err) {
      return done({ ok: false, status: 0, body: '', error: String(err?.message || err) });
    }

    sock.on('error', (err) => done({ ok: false, status: 0, body: '', error: String(err?.message || err) }));
    sock.on('close', () => {
      if (!tlsSock) done({ ok: false, status: 0, body: '', error: 'Proxy-Verbindung abgebrochen' });
    });
    sock.on('connect', () => {
      const authority = `${target.hostname}:${targetPort}`;
      const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
      if (px.username != null || px.password != null) {
        const auth = Buffer.from(`${px.username ?? ''}:${px.password ?? ''}`, 'utf8').toString('base64');
        lines.push(`Proxy-Authorization: Basic ${auth}`);
      }
      sock.write(lines.join('\r\n') + '\r\n\r\n');
    });

    let connectBuf = Buffer.alloc(0);
    const onConnectData = (chunk) => {
      connectBuf = Buffer.concat([connectBuf, chunk]);
      if (connectBuf.length > 16384) return done({ ok: false, status: 0, body: '', error: 'Proxy-Antwort zu groß' });
      const idx = connectBuf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      sock.off('data', onConnectData);
      const statusLine = connectBuf.subarray(0, connectBuf.indexOf('\r\n')).toString('latin1');
      if (!/^HTTP\/\d(?:\.\d)?\s+200\b/.test(statusLine)) {
        return done({ ok: false, status: 0, body: '', error: `Proxy CONNECT: ${statusLine.slice(0, 80)}` });
      }
      const leftover = connectBuf.subarray(idx + 4);
      if (leftover.length) sock.unshift(leftover);

      try {
        tlsSock = connectTls({ socket: sock, servername: target.hostname });
      } catch (err) {
        return done({ ok: false, status: 0, body: '', error: String(err?.message || err) });
      }
      tlsSock.on('error', (err) => done({ ok: false, status: 0, body: '', error: String(err?.message || err) }));
      tlsSock.on('secureConnect', () => {
        // eigene Header ersetzen die Vorgaben ohne Rücksicht auf Groß-/Kleinschreibung (nie doppelt)
        const defaults = { 'Accept-Encoding': 'gzip, identity' };
        for (const k of Object.keys(cleanHeaders)) {
          for (const d of Object.keys(defaults)) if (d.toLowerCase() === k.toLowerCase()) delete defaults[d];
        }
        const reqHeaders = {
          Host: targetPort === 443 ? target.hostname : `${target.hostname}:${targetPort}`,
          ...defaults,
          Connection: 'close',
          ...cleanHeaders,
          ...(bodyBuf ? { 'Content-Length': String(bodyBuf.length) } : {}),
        };
        const head =
          `${httpMethod} ${target.pathname}${target.search} HTTP/1.1\r\n` +
          Object.entries(reqHeaders).map(([k, v]) => `${k}: ${v}`).join('\r\n') +
          '\r\n\r\n';
        tlsSock.write(head);
        if (bodyBuf) tlsSock.write(bodyBuf);
      });

      const chunks = [];
      let total = 0;
      const finish = () => {
        try {
          done(parseHttpResponse(Buffer.concat(chunks)));
        } catch (err) {
          done({ ok: false, status: 0, body: '', error: String(err?.message || err) });
        }
      };
      tlsSock.on('data', (c) => {
        total += c.length;
        if (total > MAX_BODY_BYTES) return done({ ok: false, status: 0, body: '', error: 'Antwort zu groß' });
        chunks.push(c);
        if (responseComplete(Buffer.concat(chunks))) finish();
      });
      tlsSock.on('end', finish);
    };
    sock.on('data', onConnectData);
  });
}
