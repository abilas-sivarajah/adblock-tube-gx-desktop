// Schlaf-Timer: hält die Wiedergabe nach einer Zeit oder am Ende des Videos an.

export const SLEEP_MINUTES = [15, 30, 45, 60, 90, 120];
const WARN_MS = 60_000;

export class SleepTimer {
  /** [onFire]: Zeit ist um · [onWarn]: noch eine Minute · [now], [schedule], [cancel]: für Tests austauschbar */
  constructor({ onFire, onWarn = () => {}, now = Date.now, schedule = (fn, ms) => setTimeout(fn, ms), cancel = (t) => clearTimeout(t) }) {
    Object.assign(this, { onFire, onWarn, now, schedule, cancel });
    this.until = 0; // Zeitpunkt, 0 = keine Zeit gesetzt
    this.atEnd = false; // am Ende des laufenden Videos
    this.timers = [];
  }

  get active() {
    return this.atEnd || this.until > 0;
  }

  /** Restzeit in ms (0 bei "am Ende des Videos" oder aus). */
  get leftMs() {
    return this.until ? Math.max(0, this.until - this.now()) : 0;
  }

  off() {
    for (const t of this.timers) this.cancel(t);
    this.timers = [];
    this.until = 0;
    this.atEnd = false;
  }

  start(minutes) {
    this.off();
    const ms = minutes * 60_000;
    this.until = this.now() + ms;
    if (ms > WARN_MS) this.timers.push(this.schedule(() => this.onWarn(), ms - WARN_MS));
    this.timers.push(
      this.schedule(() => {
        this.off();
        this.onFire();
      }, ms),
    );
  }

  startAtEnd() {
    this.off();
    this.atEnd = true;
  }

  /** Das Video ist zu Ende: true = hier aufhören (kein nächstes Video). Gilt einmal. */
  takeEnd() {
    if (!this.atEnd) return false;
    this.off();
    return true;
  }

  /** Text fürs Menü. */
  label() {
    if (this.atEnd) return 'Ende des Videos';
    if (!this.until) return 'Aus';
    const min = Math.ceil(this.leftMs / 60_000);
    return min <= 1 ? 'noch 1 Min.' : `noch ${min} Min.`;
  }
}
