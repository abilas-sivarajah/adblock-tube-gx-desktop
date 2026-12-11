import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import zlib from 'node:zlib';
import { isAllowedTwitchProxyTarget, parseHttpProxy, sanitizeProxyHeaders, twitchProxyFetch } from '../src/main/twitch-proxy.js';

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
