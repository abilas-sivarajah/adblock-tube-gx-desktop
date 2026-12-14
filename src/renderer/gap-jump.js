// Kleine Lücken im Puffer (Twitch live): Shaka springt über eine Lücke nur, wenn sie vor dem Ende des
// Suchbereichs liegt (live: Live-Ende minus Verzögerung). Spielt der Player die Aufzeichnung, aus der der
// Twitch-Werbeblocker in einer Werbepause liefert (10-s-Stücke), läuft er so nah an diesem Ende, dass Shaka
// bis zum nächsten Stück wartet – im Praxistest stand das Bild 7 s vor einer Lücke von 0,07 s, obwohl
// dahinter 10 s im Puffer lagen. Shakas Stall-Erkennung hilft dort nicht: an einer Lücke fragt Shaka sie nicht.

export const MAX_GAP = 0.5; // s: nur so kleine Lücken – größere bleiben Shaka überlassen
const NEAR_END = 0.3; // s: so nah am Ende seines Bereichs steht der Abspielpunkt „vor der Lücke“

/**
 * Wohin springen, wenn der Abspielpunkt [t] vor einer kleinen Lücke festhängt: knapp hinter den Anfang des
 * nächsten Bereichs, sonst null. [ranges]: [{ start, end }] in s, aufsteigend wie video.buffered.
 */
export function smallGapTarget(ranges, t, maxGap = MAX_GAP) {
  for (let i = 0; i < ranges.length - 1; i++) {
    const { start, end } = ranges[i];
    const next = ranges[i + 1].start;
    if (t < start - 0.01 || t >= next) continue;
    if (end - t > NEAR_END) return null; // noch genug Bild vor der Lücke
    if (next <= end || next - end > maxGap) return null;
    return next + 0.02;
  }
  return null;
}

/** video.buffered als [{ start, end }]. */
export function bufferedRanges(b) {
  return Array.from({ length: b.length }, (_, i) => ({ start: b.start(i), end: b.end(i) }));
}
