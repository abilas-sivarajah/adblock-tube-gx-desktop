// SABR: Liefert YouTube wirklich das angefragte Stück? Der Server entscheidet selbst, was er schickt, und
// überspringt dabei gelegentlich eins (angefragt ab 33,0 s, geliefert ab 39,8 s). Ungeprüft landete es an seiner
// eigenen Stelle im Puffer, davor blieb eine Lücke – und Shaka sprang darüber: mitten im Video fehlten Sekunden.

/**
 * Ist das gelieferte Stück ein anderes als das angefragte? [expected]: { startMs, endMs } laut Index des Videos,
 * [header]: MediaHeader der Antwort. Ohne Angaben (Anfangsstück, keine Startzeit) gilt es als richtig.
 */
export function isWrongSegment(expected, header) {
  if (!expected || !header || header.isInitializationSegment || header.startMs === undefined || header.startMs === null) return false;
  const got = Number(header.startMs);
  const length = expected.endMs - expected.startMs;
  if (!Number.isFinite(got) || !(length > 0)) return false;
  // Index und Stück weichen um einzelne Millisekunden ab; ein Nachbarstück liegt mindestens eine halbe Länge daneben
  return Math.abs(got - expected.startMs) > Math.min(1000, length / 2);
}
