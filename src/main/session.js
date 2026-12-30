// Warteschlange und "Was läuft gerade" – gemeinsam für Handy und PC-Oberfläche.

import { EventEmitter } from 'node:events';
import { MAX_QUEUE } from './protocol.js';

/** So viele abgelöste Warteschlangen merkt sich „Zurück“. */
const MAX_TRAIL = 50;

/**
 * Ereignisse:
 *  - 'load'  ({ video, startMs, reason })  → Player soll dieses Video laden
 *  - 'stop'  ()                            → Wiedergabe beenden
 *  - 'queue' ({ items, index, autoplay })  → Warteschlange hat sich geändert
 */
export class Session extends EventEmitter {
  /** [broken]: Ließ sich das laufende Video nicht laden? Dann führt „Zurück“ später nicht wieder dorthin. */
  constructor({ autoplay = true, recentlyWatched = () => [], broken = () => false } = {}) {
    super();
    // Was vorher lief – [{ items, index }]: Ein angeklickter Vorschlag ersetzt die ganze Warteschlange
    this.trail = [];
    this.broken = broken;
    this.items = [];
    this.index = -1;
    this.autoplay = autoplay;
    this.related = { id: null, list: [] };
    this.recentlyWatched = recentlyWatched;
  }

  get current() {
    return this.items[this.index] ?? null;
  }

  get hasNext() {
    return this.index >= 0 && this.index < this.items.length - 1;
  }

  /** Gibt es ein voriges Video – in der Warteschlange oder davor? */
  get hasPrevious() {
    return this.index > 0 || this.trail.length > 0;
  }

  snapshot() {
    return { items: this.items, index: this.index, autoplay: this.autoplay };
  }

  #changed() {
    this.emit('queue', this.snapshot());
  }

  #load(startMs = null, reason = 'play') {
    const video = this.current;
    if (!video) return;
    this.emit('load', { video, startMs, reason });
  }

  /** Video sofort abspielen. Mit Warteschlange (z. B. Playlist) wird sie übernommen. */
  play(video, { queue = null, startMs = null } = {}) {
    const list = Array.isArray(queue) && queue.length ? aroundVideo(queue, video.id) : null;
    const at = list ? list.findIndex((v) => v.id === video.id) : -1;
    if (this.current && this.current.id !== video.id && !this.broken()) {
      this.trail.push({ items: this.items, index: this.index });
      if (this.trail.length > MAX_TRAIL) this.trail.shift();
    }
    if (list && at >= 0) {
      this.items = list;
      this.index = at;
    } else {
      this.items = [video];
      this.index = 0;
    }
    this.#changed();
    this.#load(startMs, 'play');
  }

  /**
   * Hinten anhängen oder als Nächstes einreihen. Läuft nichts, startet das Video – auch wenn das letzte Video
   * der Warteschlange schon zu Ende ist ([idle]). Ergebnis: 'started', 'queued' oder 'full' (nichts passiert).
   */
  add(video, { next = false, idle = false } = {}) {
    if (!this.current) {
      this.play(video);
      return 'started';
    }
    if (this.items.length >= MAX_QUEUE) return 'full';
    const start = idle && !this.hasNext;
    if (next) this.items.splice(this.index + 1, 0, video);
    else this.items.push(video);
    if (start) this.index++;
    this.#changed();
    if (start) this.#load(null, 'next');
    return start ? 'started' : 'queued';
  }

  /**
   * Restliche Seiten einer Playlist nachreichen – nur, solange noch diese Playlist in der Warteschlange steht ([last]
   * ist ihr letzter Eintrag). [shuffle]: unter die noch kommenden mischen. Gibt false zurück, wenn sie nicht mehr passt.
   */
  extend(last, videos, shuffle = false) {
    if (!this.current || !this.items.some((v) => v.id === last)) return false;
    const have = new Set(this.items.map((v) => v.id));
    const fresh = videos.filter((v) => !have.has(v.id)).slice(0, Math.max(0, MAX_QUEUE - this.items.length));
    if (!fresh.length) return this.items.length < MAX_QUEUE;
    if (shuffle) {
      for (const v of fresh) this.items.splice(this.index + 1 + Math.floor(Math.random() * (this.items.length - this.index)), 0, v);
    } else {
      this.items.splice(this.items.findIndex((v) => v.id === last) + 1, 0, ...fresh);
    }
    this.#changed();
    return this.items.length < MAX_QUEUE;
  }

  jump(index) {
    if (index < 0 || index >= this.items.length) return;
    this.index = index;
    this.#changed();
    this.#load(null, 'jump');
  }

  remove(index) {
    if (index < 0 || index >= this.items.length) return;
    if (index === this.index) {
      this.items.splice(index, 1);
      if (this.items.length === 0) {
        this.clear();
        return;
      }
      this.index = Math.min(index, this.items.length - 1);
      this.#changed();
      this.#load(null, 'jump');
      return;
    }
    this.items.splice(index, 1);
    if (index < this.index) this.index--;
    this.#changed();
  }

  /** Alles außer dem laufenden Video entfernen. */
  clearUpcoming() {
    const cur = this.current;
    this.items = cur ? [cur] : [];
    this.index = cur ? 0 : -1;
    this.#changed();
  }

  clear() {
    this.trail = [];
    this.items = [];
    this.index = -1;
    this.#changed();
    this.emit('stop');
  }

  setAutoplay(enabled) {
    this.autoplay = enabled;
    this.#changed();
  }

  /** Ähnliche Videos des laufenden Videos – daraus kommt das nächste Video bei Autoplay. */
  setRelated(id, list) {
    this.related = { id, list: Array.isArray(list) ? list : [] };
  }

  nextRelated() {
    const cur = this.current;
    if (!cur || this.related.id !== cur.id) return null;
    // Der Verlauf kann ausgeschaltet sein – dann weiß nur [trail], was gerade erst lief
    const recent = new Set([...this.recentlyWatched(), ...this.items.map((v) => v.id), ...this.trail.map((t) => t.items[t.index]?.id)]);
    const ok = (v) => v && !v.isLive && !v.isUpcoming && !v.isShort && v.durationSec !== 0;
    return this.related.list.find((v) => ok(v) && !recent.has(v.id)) ?? this.related.list.find((v) => ok(v) && v.id !== cur.id) ?? null;
  }

  /** Weiter (Knopf): nächstes Video der Warteschlange, sonst ein ähnliches. */
  next() {
    if (this.hasNext) {
      this.index++;
      this.#changed();
      this.#load(null, 'next');
      return true;
    }
    const rel = this.nextRelated();
    if (!rel) return false;
    // Autoplay hängt immer weiter an: ältere, schon gesehene Videos vorne abschneiden, sonst wächst
    // die Liste über MAX_QUEUE hinaus (das Handy nimmt nur so viele an, die Position stimmt dann nicht)
    while (this.items.length >= MAX_QUEUE && this.index > 0) {
      this.items.shift();
      this.index--;
    }
    this.items.push({ ...rel, autoplay: true });
    this.index = this.items.length - 1;
    this.#changed();
    this.#load(null, 'next');
    return true;
  }

  /**
   * Zurück. In einer Warteschlange (Playlist) nach 5 Sekunden erst an den Anfang, sonst zum vorigen Eintrag. Hat
   * Autoplay das laufende Video geholt oder gibt es keinen vorigen Eintrag, gleich zu dem Video, das vorher lief.
   * Gibt true zurück, wenn neu geladen wird – sonst soll das laufende an den Anfang.
   */
  previous(positionMs = 0) {
    if (this.index > 0) {
      const auto = this.current.autoplay === true;
      if (positionMs > 5000 && !auto) return false;
      this.index--;
      this.#changed();
      this.#load(auto ? null : 0, 'previous');
      return true;
    }
    const before = this.trail.pop();
    if (!before) return false;
    this.items = before.items;
    this.index = before.index;
    this.#changed();
    // Weiter, wo man war (gemerkte Stelle)
    this.#load(null, 'previous');
    return true;
  }

  /** Video ist zu Ende. */
  ended() {
    if (this.hasNext) return this.next();
    if (this.autoplay) return this.next();
    return false;
  }
}

/** Höchstens MAX_QUEUE Einträge – bei einer längeren Playlist die um das gewählte Video, sonst fehlte es darin. */
function aroundVideo(queue, id) {
  if (queue.length <= MAX_QUEUE) return queue.slice();
  const at = queue.findIndex((v) => v.id === id);
  const from = Math.min(Math.max(0, at - 50), queue.length - MAX_QUEUE);
  return queue.slice(from, from + MAX_QUEUE);
}
