import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import zlib from 'node:zlib';
import {
  configuredHttpProxies,
  isAllowedTwitchProxyTarget,
  isConfiguredHttpProxy,
  parseHttpProxy,
  responseComplete,
  sanitizeProxyHeaders,
  twitchProxyFetch,
} from '../src/main/twitch-proxy.js';

test('parseHttpProxy: erkennt httpproxy:// mit Port und optionalen Zugangsdaten', () => {
  assert.deepEqual(parseHttpProxy('httpproxy://chromium.api.cdn-perfprod.com:2023'), {
    host: 'chromium.api.cdn-perfprod.com',
    port: 2023,
    username: null,
    password: null,
  });
  assert.deepEqual(parseHttpProxy('httpproxy://alice:geheim@proxy.example:3128'), {
    host: 'proxy.example',
    port: 3128,
    username: 'alice',
    password: 'geheim',
  });
  assert.equal(parseHttpProxy('https://eu.luminous.dev'), null);
  assert.equal(parseHttpProxy('http://proxy.example:8080'), null);
  assert.equal(parseHttpProxy('httpproxy://bad:99999'), null);
});

test('isAllowedTwitchProxyTarget: nur Twitch-Playlists und GQL, nie Videostücke oder fremde Hosts', () => {
  assert.equal(isAllowedTwitchProxyTarget('https://gql.twitch.tv/gql'), true);
  assert.equal(isAllowedTwitchProxyTarget('https://usher.ttvnw.net/api/channel/hls/gronkh.m3u8'), true);
  assert.equal(isAllowedTwitchProxyTarget('https://euc12.playlist.ttvnw.net/v1/playlist/abc.m3u8'), true);
  assert.equal(isAllowedTwitchProxyTarget('https://video-weaver.fra02.hls.ttvnw.net/v1/playlist/abc.m3u8'), true);
  assert.equal(isAllowedTwitchProxyTarget('https://eun11.playlist.live-video.net/v1/playlist/abc.m3u8'), true);
  // Verboten:
  assert.equal(isAllowedTwitchProxyTarget('https://gql.twitch.tv/other'), false);
  assert.equal(isAllowedTwitchProxyTarget('http://usher.ttvnw.net/api/channel/hls/gronkh.m3u8'), false);
  assert.equal(isAllowedTwitchProxyTarget('https://video-edge-abc.hls.live-video.net/v1/segment/1.ts'), false);
  assert.equal(isAllowedTwitchProxyTarget('https://evil.example/gql'), false);
});

test('sanitizeProxyHeaders: entfernt Konto-Header und verhindert CR/LF-Injection', () => {
  const h = sanitizeProxyHeaders({
    'Client-ID': 'kimne78kx3ncx6brgo4mv6wki5h1ko',
    Authorization: 'OAuth geheim',
    Cookie: 'a=1',
    'Client-Integrity': 'token',
    'X-Device-Id': 'abc\r\nX-Injected: 1',
  });
  assert.equal(h['Client-ID'], 'kimne78kx3ncx6brgo4mv6wki5h1ko');
  assert.equal(h.Authorization, undefined);
  assert.equal(h.Cookie, undefined);
  assert.equal(h['Client-Integrity'], undefined);
  assert.equal(h['X-Device-Id'], 'abc X-Injected: 1');
});

test('twitchProxyFetch: baut HTTP-CONNECT-Tunnel auf, sendet Basic-Auth und liest chunked+gzip', async () => {
  const sentTcp = [];
  const sentTls = [];
  const fakeConnectNet = ({ host, port }) => {
    assert.equal(host, 'proxy.example');
    assert.equal(port, 2023);
    const sock = new EventEmitter();
    sock.write = (data) => {
      sentTcp.push(String(data));
      queueMicrotask(() => sock.emit('data', Buffer.from('HTTP/1.1 200 Connection Established\r\n\r\n')));
    };
    sock.unshift = () => {};
    sock.destroy = () => {};
    queueMicrotask(() => sock.emit('connect'));
    return sock;
  };
  const fakeConnectTls = ({ servername }) => {
    assert.equal(servername, 'euc12.playlist.ttvnw.net');
    const tlsSock = new EventEmitter();
    tlsSock.write = (data) => {
      sentTls.push(String(data));
      const gz = zlib.gzipSync(Buffer.from('#EXTM3U\n#EXTINF:2.0,live\nhttps://edge.example/1.ts\n'));
      const chunk = `${gz.length.toString(16)}\r\n`;
      queueMicrotask(() => {
        tlsSock.emit('data', Buffer.concat([
          Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Encoding: gzip\r\n\r\n' + chunk),
          gz,
          Buffer.from('\r\n0\r\n\r\n'),
        ]));
        tlsSock.emit('end');
      });
    };
    tlsSock.destroy = () => {};
    queueMicrotask(() => tlsSock.emit('secureConnect'));
    return tlsSock;
  };
  const res = await twitchProxyFetch(
    {
      proxy: 'httpproxy://user:pw@proxy.example:2023',
      url: 'https://euc12.playlist.ttvnw.net/v1/playlist/abc.m3u8',
      headers: { Authorization: 'OAuth geheim', 'X-Device-Id': 'dev1' },
    },
    { connectNet: fakeConnectNet, connectTls: fakeConnectTls },
  );
  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.match(res.body, /^#EXTM3U/);
  assert.match(sentTcp[0], /CONNECT euc12\.playlist\.ttvnw\.net:443 HTTP\/1\.1/);
  assert.match(sentTcp[0], /Proxy-Authorization: Basic dXNlcjpwdw==/);
  assert.doesNotMatch(sentTls[0], /Authorization/i, 'Konto-Header entfernt');
  assert.match(sentTls[0], /X-Device-Id: dev1/);
});

test('parseHttpProxy: Port 80 bleibt 80, IPv6 ohne Klammern, kaputte %-Kodierung wirft nicht', () => {
  assert.equal(parseHttpProxy('httpproxy://proxy.example:80').port, 80);
  assert.equal(parseHttpProxy('httpproxy://u:p@proxy.example:80/').port, 80);
  assert.equal(parseHttpProxy('httpproxy://proxy.example').port, 8080);
  assert.deepEqual(parseHttpProxy('httpproxy://[::1]:3128'), { host: '::1', port: 3128, username: null, password: null });
  assert.equal(parseHttpProxy('httpproxy://a%ZZ:b@proxy.example:3128').username, 'a%ZZ');
  assert.equal(parseHttpProxy('httpproxy://proxy.example:0'), null);
});

test('Nur Proxys aus den Einstellungen', () => {
  const setting = 'https://eu.luminous.dev, httpproxy://a.example:2023 httpproxy://u:p@b.example:80';
  assert.deepEqual(configuredHttpProxies(setting), ['httpproxy://a.example:2023', 'httpproxy://u:p@b.example:80']);
  assert.equal(isConfiguredHttpProxy('httpproxy://a.example:2023', setting), true);
  assert.equal(isConfiguredHttpProxy('httpproxy://u:p@b.example:80', setting), true);
  assert.equal(isConfiguredHttpProxy('httpproxy://192.168.0.1:22', setting), false, 'fremder Host');
  assert.equal(isConfiguredHttpProxy('https://eu.luminous.dev', setting), false, 'kein httpproxy');
  assert.equal(isConfiguredHttpProxy(undefined, setting), false);
  assert.equal(isConfiguredHttpProxy('httpproxy://a.example:2023', ''), false);
});

test('isAllowedTwitchProxyTarget: video-weaver auch unter live-video.net', () => {
  assert.equal(isAllowedTwitchProxyTarget('https://video-weaver.fra05.hls.live-video.net/v1/playlist/x.m3u8'), true);
  assert.equal(isAllowedTwitchProxyTarget('https://video-edge-1.fra05.hls.live-video.net/v1/segment/x.ts'), false);
});

test('responseComplete: Content-Length und letzter Chunk beenden die Antwort ohne Verbindungsende', () => {
  const b = (s) => Buffer.from(s, 'latin1');
  assert.equal(responseComplete(b('HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nabc')), false);
  assert.equal(responseComplete(b('HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nabcde')), true);
  assert.equal(responseComplete(b('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n')), false);
  assert.equal(responseComplete(b('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n')), true);
  assert.equal(responseComplete(b('HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nabc')), false, 'ohne Länge: bis die Verbindung endet');
  assert.equal(responseComplete(b('HTTP/1.1 204 No Content\r\n\r\n')), true);
});

test('twitchProxyFetch: fertig nach Content-Length, auch wenn der Server die Verbindung offen hält; Host mit Port, keine doppelten Header', async () => {
  const sentTls = [];
  const fakeConnectNet = () => {
    const sock = new EventEmitter();
    sock.write = () => queueMicrotask(() => sock.emit('data', Buffer.from('HTTP/1.1 200 Connection Established\r\n\r\n')));
    sock.unshift = () => {};
    sock.destroy = () => {};
    queueMicrotask(() => sock.emit('connect'));
    return sock;
  };
  const fakeConnectTls = () => {
    const tlsSock = new EventEmitter();
    tlsSock.write = (data) => {
      sentTls.push(String(data));
      // kein 'end': der Server hält die Verbindung offen
      queueMicrotask(() => tlsSock.emit('data', Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 8\r\n\r\n#EXTM3U\n')));
    };
    tlsSock.destroy = () => {};
    queueMicrotask(() => tlsSock.emit('secureConnect'));
    return tlsSock;
  };
  const started = Date.now();
  const res = await twitchProxyFetch(
    { proxy: 'httpproxy://proxy.example:80', url: 'https://usher.ttvnw.net:8443/api/channel/hls/x.m3u8', headers: { 'accept-encoding': 'identity' }, timeoutMs: 3000 },
    { connectNet: fakeConnectNet, connectTls: fakeConnectTls },
  );
  assert.equal(res.ok, true, res.error);
  assert.equal(res.body, '#EXTM3U\n');
  assert.ok(Date.now() - started < 1000, 'nicht erst nach dem Zeitlimit');
  assert.match(sentTls[0], /\r\nHost: usher\.ttvnw\.net:8443\r\n/);
  assert.equal((sentTls[0].match(/accept-encoding/gi) || []).length, 1, 'Accept-Encoding nur einmal');
});
