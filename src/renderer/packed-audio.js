// YouTube-Livestreams (HLS): Die getrennte Tonspur (itag 233/234) ist "packed audio" – ein ID3-Kopf mit dem Zeitstempel,
// dann AAC in ADTS-Rahmen –, liegt aber unter …/file/seg.ts. Shaka hält sie deshalb für MPEG-TS:
//  - findet keinen TS-Zeitstempel: der Ton landet Stunden neben dem Bild, das Video bleibt stehen;
//  - sucht das ganze Stück nach einem MP3-Kopf ab und verwirft es beim ersten Zufallstreffer in den AAC-Daten
//    (Fehler 3018, etwa jedes hundertste Stück).
// Abhilfe: In der Playlist der Tonspur bekommen die Stücke die Endung ".aac" (…/seg.ts.aac). Shaka nimmt dann seinen
// Weg für rohes AAC (Zeitstempel aus dem ID3-Kopf), und vor dem Laden wird daraus wieder …/seg.ts.

const MARK = '.aac';

/** Adressen der Tonspuren (#EXT-X-MEDIA mit TYPE=AUDIO) einer Master-Playlist, absolut. */
export function audioRenditions(master, base) {
  const out = new Set();
  for (const line of String(master).split('\n')) {
    if (!line.startsWith('#EXT-X-MEDIA:') || !/TYPE=AUDIO/.test(line)) continue;
    const uri = /URI="([^"]+)"/.exec(line)?.[1];
    if (!uri) continue;
    try {
      out.add(new URL(uri, base).toString());
    } catch {
      // kaputte Adresse: überspringen
    }
  }
  return out;
}

/** Erste Stück-Adresse einer Medien-Playlist (absolut) oder null. */
export function firstSegment(playlist, base) {
  const line = String(playlist).split('\n').find((l) => l.trim() && !l.startsWith('#'));
  if (!line) return null;
  try {
    return new URL(line.trim(), base).toString();
  } catch {
    return null;
  }
}

/** Stücke einer Medien-Playlist, die auf .ts enden, als ".ts.aac" markieren (Tags und andere Zeilen bleiben). */
export function markPackedAudio(playlist) {
  return String(playlist)
    .split('\n')
    .map((line) => (line && !line.startsWith('#') && /\.ts\r?$/.test(line) ? line.replace(/\.ts(\r?)$/, `.ts${MARK}$1`) : line))
    .join('\n');
}

/** Vor dem Laden: aus …/seg.ts.aac wieder …/seg.ts. */
export function unmarkSegmentUrl(uri) {
  const path = uri.split(/[?#]/, 1)[0];
  if (!path.endsWith('.ts' + MARK)) return uri;
  return path.slice(0, -MARK.length) + uri.slice(path.length);
}

/** Länge der ID3-Köpfe am Anfang (0, wenn keiner da ist). */
export function id3Length(bytes) {
  let offset = 0;
  while (offset + 10 <= bytes.length && bytes[offset] === 0x49 && bytes[offset + 1] === 0x44 && bytes[offset + 2] === 0x33) {
    const size = ((bytes[offset + 6] & 0x7f) << 21) | ((bytes[offset + 7] & 0x7f) << 14) | ((bytes[offset + 8] & 0x7f) << 7) | (bytes[offset + 9] & 0x7f);
    const footer = bytes[offset + 5] & 0x10 ? 10 : 0;
    offset += 10 + size + footer;
  }
  return offset;
}

/** ADTS-Rahmenkopf an [offset]: Länge des ganzen Rahmens, sonst 0. */
function adtsFrame(bytes, offset) {
  if (offset + 7 > bytes.length || bytes[offset] !== 0xff || (bytes[offset + 1] & 0xf6) !== 0xf0) return 0;
  const length = ((bytes[offset + 3] & 0x03) << 11) | (bytes[offset + 4] << 3) | ((bytes[offset + 5] & 0xe0) >>> 5);
  const header = bytes[offset + 1] & 0x01 ? 7 : 9;
  return length > header ? length : 0;
}

/** "Packed audio" mit AAC: ID3-Kopf, direkt dahinter zwei ADTS-Rahmen (oder einer bis zum Ende)? */
export function isPackedAdts(bytes) {
  const start = id3Length(bytes);
  if (start === 0 || start >= bytes.length) return false;
  const first = adtsFrame(bytes, start);
  if (!first) return false;
  const next = start + first;
  return next >= bytes.length || adtsFrame(bytes, next) > 0;
}
