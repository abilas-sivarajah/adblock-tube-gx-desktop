// YouTube-Livestreams: Tonspur ist "packed audio" (ID3 + AAC/ADTS) unter …/seg.ts – Shaka bekommt sie als rohes AAC
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { audioRenditions, firstSegment, id3Length, isPackedAdts, markPackedAudio, unmarkSegmentUrl } from '../src/renderer/packed-audio.js';

/** ID3-Kopf (wie bei YouTube: PRIV-Rahmen mit dem Zeitstempel) und [frames] ADTS-Rahmen à [size] Bytes. */
function packedAac(frames = 3, size = 373, payload = 0x21) {
  const out = [0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 63, ...new Array(63).fill(0)];
  for (let i = 0; i < frames; i++) {
    out.push(0xff, 0xf1, 0x50, 0x80 | ((size >> 11) & 0x03), (size >> 3) & 0xff, ((size & 0x07) << 5) | 0x1f, 0xfc, ...new Array(size - 7).fill(payload));
  }
  return new Uint8Array(out);
}

test('"packed audio" mit AAC erkennen – auch mit Bytes, die wie ein MP3-Kopf aussehen', () => {
  const seg = packedAac();
  assert.equal(id3Length(seg), 73);
  assert.equal(isPackedAdts(seg), true);
  seg.set([0xff, 0xfb, 0x90, 0x00, 0xff, 0xfb], 600); // daran scheiterte Shaka (Fehler 3018)
  assert.equal(isPackedAdts(seg), true);
  assert.equal(isPackedAdts(packedAac(1)), true, 'ein Rahmen bis zum Ende');
  assert.equal(isPackedAdts(packedAac().subarray(0, 500)), true, 'nur der Anfang geladen');
  // MPEG-TS und MP3 hinter ID3 sind es nicht
  assert.equal(isPackedAdts(new Uint8Array(188 * 3).fill(0x47)), false);
  const mp3 = packedAac();
  mp3[74] = 0xfb;
  assert.equal(isPackedAdts(mp3), false);
  assert.equal(isPackedAdts(new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0])), false, 'nur ID3');
});

const MASTER = `#EXTM3U
#EXT-X-MEDIA:URI="https://rr1---sn-x.googlevideo.com/videoplayback/id/a.1/itag/233/playlist/index.m3u8",TYPE=AUDIO,GROUP-ID="233",NAME="Default",DEFAULT=YES
#EXT-X-MEDIA:URI="/api/manifest/hls_playlist/itag/234/index.m3u8",TYPE=AUDIO,GROUP-ID="234",NAME="Default",DEFAULT=YES
#EXT-X-MEDIA:URI="https://x.googlevideo.com/subs.m3u8",TYPE=SUBTITLES,GROUP-ID="s",NAME="de"
#EXT-X-STREAM-INF:BANDWIDTH=630239,CODECS="avc1.4D4015,mp4a.40.2",RESOLUTION=426x240,AUDIO="234"
https://rr1---sn-x.googlevideo.com/videoplayback/id/a.1/itag/229/playlist/index.m3u8`;

test('Tonspuren aus der Master-Playlist (absolut), Untertitel und Bild nicht', () => {
  const set = audioRenditions(MASTER, 'https://manifest.googlevideo.com/api/manifest/hls_variant/x/file/index.m3u8');
  assert.deepEqual([...set], ['https://rr1---sn-x.googlevideo.com/videoplayback/id/a.1/itag/233/playlist/index.m3u8', 'https://manifest.googlevideo.com/api/manifest/hls_playlist/itag/234/index.m3u8']);
});

test('Stücke der Tonspur als .aac markieren und vor dem Laden zurück', () => {
  const pl = '#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5.0,\nhttps://rr1.googlevideo.com/videoplayback/sq/1/file/seg.ts\n#EXTINF:5.0,\r\nhttps://rr1.googlevideo.com/videoplayback/sq/2/file/seg.ts\r\n#EXT-X-ENDLIST';
  const marked = markPackedAudio(pl);
  assert.match(marked, /sq\/1\/file\/seg\.ts\.aac\n/);
  assert.match(marked, /sq\/2\/file\/seg\.ts\.aac\r\n/);
  assert.ok(marked.startsWith('#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5.0,\n'), 'Tags bleiben');
  assert.equal(firstSegment(pl, 'https://rr1.googlevideo.com/x/index.m3u8'), 'https://rr1.googlevideo.com/videoplayback/sq/1/file/seg.ts');
  assert.equal(unmarkSegmentUrl('https://rr1.googlevideo.com/videoplayback/sq/1/file/seg.ts.aac'), 'https://rr1.googlevideo.com/videoplayback/sq/1/file/seg.ts');
  assert.equal(unmarkSegmentUrl('https://rr1.googlevideo.com/videoplayback/sq/1/file/seg.ts.aac?range=0-9'), 'https://rr1.googlevideo.com/videoplayback/sq/1/file/seg.ts?range=0-9');
  assert.equal(unmarkSegmentUrl('https://rr1.googlevideo.com/videoplayback/sq/1/file/seg.ts'), 'https://rr1.googlevideo.com/videoplayback/sq/1/file/seg.ts');
  assert.equal(unmarkSegmentUrl('https://x/a.aac'), 'https://x/a.aac', 'echtes AAC bleibt');
});
