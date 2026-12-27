// Kleine Lücken im Puffer (Twitch live): Shaka springt über eine Lücke nur, wenn sie vor dem Ende des
// Suchbereichs liegt (live: Live-Ende minus Verzögerung). Spielt der Player die Aufzeichnung, aus der der
// Twitch-Werbeblocker in einer Werbepause liefert (10-s-Stücke), läuft er so nah an diesem Ende, dass Shaka
// bis zum nächsten Stück wartet – im Praxistest stand das Bild 7 s vor einer Lücke von 0,07 s, obwohl
// dahinter 10 s im Puffer lagen. Shakas Stall-Erkennung hilft dort nicht: an einer Lücke fragt Shaka sie nicht.

export const MAX_GAP = 0.5; // s: nur so kleine Lücken sofort – größere sind zuerst Shakas Sache
export const ANY_GAP = 60; // s: steht das Bild trotzdem noch davor, über jede Lücke
const NEAR_END = 0.3; // s: so nah am Ende seines Bereichs steht der Abspielpunkt „vor der Lücke“

/**
 * Wohin springen, wenn der Abspielpunkt [t] vor einer kleinen Lücke festhängt: knapp hinter den Anfang des
 * nächsten Bereichs, sonst null. [ranges]: [{ start, end }] in s, aufsteigend wie video.buffered · [nearEnd]: so nah
 * davor (s) gilt als „vor der Lücke“.
 */
export function smallGapTarget(ranges, t, maxGap = MAX_GAP, nearEnd = NEAR_END) {
  // noch vor allem, was im Puffer liegt (die Stücke davor gibt es nicht mehr)
  if (ranges.length && t < ranges[0].start - 0.01) return ranges[0].start - t > maxGap ? null : ranges[0].start + 0.02;
  for (let i = 0; i < ranges.length - 1; i++) {
    const { start, end } = ranges[i];
    const next = ranges[i + 1].start;
    if (t >= next) continue;
    if (end - t > nearEnd) return null; // noch genug Bild vor der Lücke
    if (next <= end || next - end > maxGap) return null;
    return next + 0.02;
  }
  return null;
}

/** video.buffered als [{ start, end }]. */
export function bufferedRanges(b) {
  return Array.from({ length: b.length }, (_, i) => ({ start: b.start(i), end: b.end(i) }));
}
