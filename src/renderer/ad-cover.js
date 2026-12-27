// Twitch-Werbepause: Wann muss das Bild verdeckt (und der Ton stumm) sein?
//
// Der Werbeblocker meldet „verdecken“, sobald er dem Player eine Playlist mit Werbung bzw. schwarzem Ersatzbild gibt. Der
// Player zeigt sie aber erst ein paar Sekunden später – und hört ebenso viel später damit auf. Nach den Meldungen allein
// lag die Einblendung am Anfang über dem Live-Bild, und am Ende kam der Rest der Werbung mit Bild und Ton. Deshalb zählt,
// was auf der Uhr des Players gerade dran ist (EXT-X-PROGRAM-DATE-TIME; der Werbeblocker meldet von wo bis wo).

const MARGIN = 300;

export class AdCover {
  constructor() {
    this.reset();
  }

  reset() {
    /** Playlist hat gerade Werbung bzw. Schwarz: { hold, endsAt, archive } */
    this.masked = null;
    /** Strecken auf der Uhr des Players: { from, until, hold } */
    this.ranges = [];
  }

  /** Meldung „masked“ des Werbeblockers. */
  mask({ hold = false, endsAt = 0, archive = false, from = 0, until = 0 } = {}) {
    this.masked = { hold: Boolean(hold), endsAt: Number(endsAt) || 0, archive: Boolean(archive) };
    if (!(from > 0) || !(until > from)) return;
    this.ranges = this.ranges.filter((r) => r.from !== from && r.until > from - 60_000);
    this.ranges.push({ from, until, hold: Boolean(hold) });
    if (this.ranges.length > 6) this.ranges.shift();
  }

  /** Meldung „unmasked“: Die Playlist ist wieder sauber – der Player noch nicht unbedingt. */
  unmask() {
    this.masked = null;
  }

  /** Was der Player gerade zeigt: { hold } oder null (nichts zu verdecken). [clock]: seine Uhrzeit in ms, null: unbekannt. */
  at(clock) {
    const now = this.masked ? { hold: this.masked.hold } : null;
    if (clock === null || !this.ranges.length) return now;
    const r = this.ranges.findLast((x) => clock >= x.from - MARGIN && clock < x.until + MARGIN);
    if (r) return { hold: r.hold };
    // hinter allem Bekannten, und die Playlist hat noch Werbung: lieber verdecken
    return clock >= this.ranges.at(-1).until ? now : null;
  }

  /** Steht noch etwas bevor, das verdeckt werden muss? */
  pending(clock) {
    return Boolean(this.masked) || (clock !== null && this.ranges.some((r) => clock < r.until + MARGIN));
  }
}
