// Twitch live: nicht weiter hinter live als nötig – sonst läuft der Chat dem Bild davon.
//
// Shaka hält den Abstand, mit dem es begonnen hat, für immer. Wer einen Stream mitten in der Werbung öffnete, begann mit
// der Aufzeichnung (10-s-Stücke) und blieb danach rund 30 s zurück. Android (ExoPlayer) holt von selbst auf, hier tut es
// diese Regel: nach der Aufzeichnung einmal vorspringen, sonst unmerklich schneller abspielen – und schwarzes Ersatzbild
// nur so lange zeigen, bis dahinter genug Stream im Puffer liegt.

/** Das schwarze Ersatzbild des Werbeblockers (HOLD_URL in twitch_worker.js). */
export const isBlack = (uri) => String(uri ?? '').includes('/__adblock_gx_hold.ts');

export const RATE = 1.05; // so viel schneller hört und sieht man nicht
export const TARGET = 6; // s Vorrat, wie beim normalen Start eines Streams
const FAR = 10; // s: ab hier aufholen, bis TARGET + 1
const JUMP = 14; // s: nach der Aufzeichnung ab hier vorspringen
// So viel Stream muss hinter dem Schwarz im Puffer liegen; die Aufzeichnung liefert nur alle 10 s nach
const RESERVE = 5;
const RESERVE_ARCHIVE = 14;

/**
 * Was der Player tun soll: { to } vorspringen, { rate } Geschwindigkeit.
 * [t] Abspielstelle · [segments] ab dem gezeigten Stück: [{ start, end, black, covered }] · [buffered] Ende des Puffers ·
 * [rate] jetzige Geschwindigkeit · [archive] Aufzeichnung läuft · [afterArchive] sie ist gerade vorbei ·
 * [held] der Nutzer hat selbst zurückgespult
 */
export function liveStep({ t, segments, buffered, rate = 1, archive = false, afterArchive = false, held = false }) {
  if (!segments.length || held) return { rate: 1 };
  const end = segments.at(-1).end;
  if (segments[0].black) {
    const next = segments.find((s) => !s.black);
    const reserve = archive ? RESERVE_ARCHIVE : RESERVE;
    // Werbung hinter dem Schwarz ist kein Grund zur Eile
    if (next && !next.covered && Math.min(end, buffered) - next.start >= reserve && next.start - t > 0.3) return { rate: 1, to: next.start + 0.05 };
    return { rate: 1 };
  }
  if (archive || segments.some((s) => s.black || s.covered)) return { rate: 1 };
  const ahead = end - t;
  if (afterArchive && ahead > JUMP) return { rate: 1, to: end - TARGET };
  if (ahead > FAR) return { rate: RATE };
  return { rate: rate > 1 && ahead > TARGET + 1 ? RATE : 1 };
}
