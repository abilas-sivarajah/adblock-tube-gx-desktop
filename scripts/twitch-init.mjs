// Einstellungen des Twitch-Werbeblockers, wie sie in die App eingebaut werden (scripts/vendor.mjs).
// Die Tests (test/twitch-adblock.test.js) prüfen auch genau diese Einstellungen.
export const TWITCH_INIT = {
  clientId: 'kimne78kx3ncx6brgo4mv6wki5h1ko',
  channel: 'gx-twitch-adblock', // BroadcastChannel für Meldungen und das Konto (Authorization)
  relay: false,
  adSpoofing: true, // Primär Ad-Spoofing versuchen, Ersatz-Sitzung als Fallback
  earlySpoof: true, // angekündigte Werbung (nur ihre Markierung im Fenster) gleich melden
  prewarm: true, // Brücken und erste volle Qualität kurz nach dem Start schon öffnen
  keepalive: true, // vorgewärmte Sitzungen außerhalb von Werbepausen sanft wachhalten (Start-Werbung brennt vor Midrolls ab)
  holdBackups: true, // Ersatz-Sitzungen mit kurzer Start-Werbung offen halten und erneut prüfen statt sofort wegzuwerfen
  freshIdentity: true, // anonyme Ersatz-Sitzungen mit eigener Geräte-ID, nach langer Werbung eine neue
  archive: true, // statt schwarz: die laufende Aufzeichnung des Streams (werbefrei, ein paar Sekunden hinter live); die App meldet die Einstellung ('archive-mode')
  // Ersatz-Sitzungen (Stand 12/2026): die saubersten Typen zuerst; embed / picture-by-picture tragen oft Werbung
  backupTypes: [
    'channel_home_live',
    'dashboard',
    'mobile_feed@android',
    'popout',
    'site@android',
    'mobile_web',
    'tv',
    'site@ios',
    'frontpage',
    'embed',
    'autoplay',
    'autoplay@ios',
    'picture-by-picture',
  ],
  proxyMode: 'off', // die App meldet die Einstellung beim Start ('proxy'); bis dahin nichts an Dritte
  timing: {
    hqDwell: 2000, // nach 2 s auf der 360p-Brücke schon volle Qualität suchen
    spoofSettle: 400, // gemeldet, Werbung noch da: nach 0,4 s noch einmal schauen
    keepaliveInterval: 25000, // vorgewärmte Sitzungen alle 25 s sanft auffrischen
    heldRecheck: 2500, // gehaltene Ersatz-Sitzungen alle 2,5 s erneut prüfen (ohne neues Token)
    rotateAfterAd: 35000, // erst nach 35 s Werbung auf derselben Ersatz-Sitzung neue Geräte-ID + neues Token
  },
};
