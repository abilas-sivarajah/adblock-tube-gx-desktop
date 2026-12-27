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

/**
 * Um wie viel (s) Shakas Live-Rand [edge] verschoben werden muss, damit er am Ende der Playlist [end] liegt; 0: passt.
 * Shaka rechnet ihn aus der Uhr und der Länge des längsten Stücks, das es je sah: Nach den 10-s-Stücken der Aufzeichnung
 * läge er bis zum nächsten Laden 8 s und mehr zu früh. Alles dahinter gilt dann als „noch nicht gesendet“ – vor einer
 * Lücke im Puffer blieb das Bild deshalb stehen, obwohl dahinter genug lag (Dauer-Ladekreis nach einer Werbepause).
 * [last]: Länge des letzten Stücks – so lange darf das nächste auf sich warten lassen.
 */
export function edgeShift({ edge, end, last }) {
  if (![edge, end, last].every(Number.isFinite)) return 0;
  if (edge < end - 0.05) return end - edge;
  const latest = end + last + 2;
  return edge > latest ? latest - edge : 0;
}

const STUCK = 10; // s Stillstand, ab denen ein neuer Anfang hilft …
const STUCK_SLOW = 20; // … und wenn noch geladen wird (langsame Leitung)

/**
 * Hängt der Player fest? [still]: s, seit denen das Bild steht · [ahead]: s Vorrat hinter dieser Stelle (auch hinter
 * Lücken) · [idle]: s, seit denen nichts mehr in den Puffer kam.
 */
export function isStuck({ still, ahead, idle }) {
  return still >= STUCK_SLOW || (still >= STUCK && (ahead >= 2 || idle >= STUCK - 2));
}
