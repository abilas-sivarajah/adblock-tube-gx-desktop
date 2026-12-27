// Twitch-Werbepause: Wann muss das Bild verdeckt (und der Ton stumm) sein?
//
// Der Werbeblocker meldet „verdecken“, sobald er dem Player eine Playlist mit Werbung bzw. schwarzem Ersatzbild gibt. Der
// Player zeigt sie aber erst ein paar Sekunden später – und hört ebenso viel später damit auf. Nach den Meldungen allein
// lag die Einblendung am Anfang über dem Live-Bild, und am Ende kam der Rest der Werbung mit Bild und Ton. Deshalb zählt
// das Stück, das der Player gerade zeigt: Der Werbeblocker meldet die Adressen der Werbestücke.

const MAX = 400;
const LINGER = 3000; // ms: so lange höchstens auf das erste Bild nach der Werbung warten

export class AdCover {
  constructor() {
    this.reset();
  }

  reset() {
    /** Playlist hat gerade Werbung bzw. Schwarz: { hold, endsAt, archive } */
    this.masked = null;
    /** Stücke, die verdeckt werden müssen: Adresse → schwarzes Ersatzbild (true) oder Werbung (false) */
    this.segments = new Map();
    /** Eins davon zeigt der Player gerade oder hat er noch vor sich */
    this.ahead = false;
    /** Wann der Player zuletzt an einer Werbestelle war */
    this.adAt = 0;
  }

  /** Meldung „masked“ des Werbeblockers. */
  mask({ hold = false, endsAt = 0, archive = false, uris } = {}) {
    // ohne Adressen (Playlist, die der Werbeblocker nicht zuordnen kann) zählt nur die Playlist
    this.masked = { hold: Boolean(hold), endsAt: Number(endsAt) || 0, archive: Boolean(archive), blind: !Array.isArray(uris) };
    for (const u of Array.isArray(uris) ? uris : []) this.segments.set(u, Boolean(hold));
    while (this.segments.size > MAX) this.segments.delete(this.segments.keys().next().value);
  }

  /** Meldung „unmasked“: Die Playlist ist wieder sauber – der Player noch nicht unbedingt. */
  unmask() {
    this.masked = null;
  }

  /**
   * Was der Player gerade zeigt: { hold } oder null (nichts zu verdecken).
   * [shown]: Adressen der Stücke an seiner Stelle (null: unbekannt, dann zählt die Playlist) · [next]: die danach
   */
  at(shown, next = [], now = Date.now()) {
    const cover = this.#at(shown, next);
    if (cover && !cover.hold) this.adAt = now;
    return cover;
  }

  #at(shown, next) {
    this.ahead = [...(shown ?? []), ...next].some((u) => this.segments.has(u));
    if (shown === null || this.masked?.blind) return this.masked ? { hold: this.masked.hold } : null;
    const ads = shown.filter((u) => this.segments.has(u));
    // Werbung (stumm) geht vor schwarz
    return ads.length ? { hold: ads.every((u) => this.segments.get(u)) } : null;
  }

  /**
   * Steht noch ein Werbebild, obwohl der Player schon weiter ist? Wechselt am Ende der Werbung das Videoformat (oder kommt
   * der Decoder nicht nach), bleibt ihr letztes Bild kurz stehen. [frame]: Adresse des Stücks, zu dem das Bild gehört, das
   * wirklich zu sehen ist (null: unbekannt).
   */
  lingers(frame, now = Date.now()) {
    return this.segments.get(frame) === false && now - this.adAt < LINGER;
  }

  /** Kann sich noch etwas ändern – ist etwas verdeckt oder steht es bevor? (nach [at]) */
  get pending() {
    return Boolean(this.masked) || this.ahead;
  }
}
