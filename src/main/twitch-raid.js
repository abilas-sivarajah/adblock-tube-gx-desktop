// Raids wie auf twitch.tv: Startet der Streamer, den man gerade schaut, einen Raid, nimmt GX Tube einen
// zum anderen Kanal mit. Twitch meldet das über PubSub (Thema "raid.<Kanal-ID>", ohne Anmeldung lesbar).
// Ohne Electron-Abhängigkeit, damit es sich mit einem nachgebauten WebSocket testen lässt.

const PUBSUB_URL = 'wss://pubsub-edge.twitch.tv/v1';
const PING_MS = 4 * 60_000; // Twitch trennt ohne PING nach 5 Minuten
const LOGIN = /^[a-z0-9_]{1,25}$/;
const CHANNEL_ID = /^\d{1,15}$/;

/**
 * Eine PubSub-Nachricht → { kind: 'update' | 'go' | 'cancel', channelId, raid: { id, login, name, avatar, viewers, seconds } }
 * oder null (anderes Thema, kaputt).
 */
export function parseRaidMessage(text) {
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return null;
  }
  if (msg?.type !== 'MESSAGE') return null;
  const topic = /^raid\.(\d{1,15})$/.exec(msg.data?.topic ?? '');
  if (!topic) return null;
  let inner;
  try {
    inner = JSON.parse(msg.data.message);
  } catch {
    return null;
  }
  const kind = { raid_update_v2: 'update', raid_update: 'update', raid_go_v2: 'go', raid_go: 'go', raid_cancel_v2: 'cancel', raid_cancel: 'cancel' }[inner?.type];
  const r = inner?.raid;
  if (!kind || !r) return null;
  const login = String(r.target_login ?? '').toLowerCase();
  if (kind !== 'cancel' && !LOGIN.test(login)) return null;
  const avatar = typeof r.target_profile_image === 'string' && /^https:\/\//.test(r.target_profile_image) ? r.target_profile_image.replace('%s', '70x70') : null;
  return {
    kind,
    channelId: topic[1],
    raid: {
      id: String(r.id ?? ''),
      login: LOGIN.test(login) ? login : null,
      name: String(r.target_display_name || login || ''),
      avatar,
      viewers: Number(r.viewer_count) || 0,
      seconds: Number(r.force_raid_now_seconds) || 0,
    },
  };
}

/**
 * Hört auf die Raids eines Kanals. watch(id) wechselt den Kanal (null: keiner – die Verbindung geht zu).
 * [onRaid]({ kind, channelId, raid }) kommt nur für den gerade beobachteten Kanal.
 */
export class RaidWatcher {
  constructor({ onRaid = () => {}, WebSocketImpl = globalThis.WebSocket, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    this.onRaid = onRaid;
    this.WebSocketImpl = WebSocketImpl;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.channelId = null;
    this.ws = null;
    this.listening = null;
    this.retry = 0;
    this.timer = null;
    this.pingTimer = null;
  }

  watch(channelId) {
    const id = CHANNEL_ID.test(String(channelId ?? '')) ? String(channelId) : null;
    if (id === this.channelId) return;
    this.channelId = id;
    if (!id) {
      this.#close();
      return;
    }
    if (this.ws?.readyState === 1) this.#listen();
    else if (!this.ws) this.#connect();
  }

  stop() {
    this.watch(null);
  }

  #send(obj) {
    try {
      this.ws?.send(JSON.stringify(obj));
    } catch {
      // geht beim nächsten Verbinden wieder
    }
  }

  #listen() {
    if (this.listening === this.channelId) return;
    if (this.listening) this.#send({ type: 'UNLISTEN', nonce: `u${Date.now()}`, data: { topics: [`raid.${this.listening}`] } });
    this.listening = this.channelId;
    if (this.channelId) this.#send({ type: 'LISTEN', nonce: `l${Date.now()}`, data: { topics: [`raid.${this.channelId}`] } });
  }

  #connect() {
    if (!this.WebSocketImpl || !this.channelId) return;
    this.clearTimer(this.timer);
    let ws;
    try {
      ws = new this.WebSocketImpl(PUBSUB_URL);
    } catch {
      this.#later();
      return;
    }
    this.ws = ws;
    this.listening = null;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.retry = 0;
      this.#listen();
      this.#schedulePing();
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      const text = String(e.data);
      if (text.includes('"RECONNECT"')) {
        ws.close();
        return;
      }
      const m = parseRaidMessage(text);
      if (m && m.channelId === this.channelId) this.onRaid(m);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.listening = null;
      this.clearTimer(this.pingTimer);
      this.#later();
    };
    ws.onerror = () => {};
  }

  #later() {
    if (!this.channelId) return;
    const wait = Math.min(60_000, 2000 * 2 ** this.retry++);
    this.timer = this.setTimer(() => this.#connect(), wait);
  }

  #schedulePing() {
    this.clearTimer(this.pingTimer);
    this.pingTimer = this.setTimer(() => {
      this.#send({ type: 'PING' });
      this.#schedulePing();
    }, PING_MS);
  }

  #close() {
    this.clearTimer(this.timer);
    this.clearTimer(this.pingTimer);
    const ws = this.ws;
    this.ws = null;
    this.listening = null;
    this.retry = 0;
    try {
      ws?.close();
    } catch {
      // schon zu
    }
  }
}
