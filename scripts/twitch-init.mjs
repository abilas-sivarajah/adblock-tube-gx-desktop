// Einstellungen des Twitch-Werbeblockers, wie sie in die App eingebaut werden (scripts/vendor.mjs).
// Die Tests (test/twitch-adblock.test.js) prüfen auch genau diese Einstellungen.
export const TWITCH_INIT = {
  clientId: 'kimne78kx3ncx6brgo4mv6wki5h1ko',
  channel: 'gx-twitch-adblock', // BroadcastChannel für Meldungen und das Konto (Authorization)
  relay: false,
  adSpoofing: true, // Primär Ad-Spoofing versuchen, Ersatz-Sitzung als Fallback
  earlySpoof: true, // angekündigte Werbung (nur ihre Markierung im Fenster) gleich melden
  prewarm: true, // Brücken kurz nach dem Start schon öffnen: die erste Werbepause wartet nicht auf Tokens
  freshIdentity: true, // anonyme Ersatz-Sitzungen mit eigener Geräte-ID, nach Werbung eine neue
  // Ersatz-Sitzungen: volle Qualität der Reihe nach, dann die beiden 360p-Brücken (Android-, iOS-App)
  backupTypes: ['embed', 'popout', 'tv', 'frontpage', 'thunderdome', 'mobile_web', 'autoplay', 'picture-by-picture'],
  proxyMode: 'off', // die App meldet die Einstellung beim Start ('proxy'); bis dahin nichts an Dritte
  timing: {
    hqDwell: 2000, // nach 2 s auf der 360p-Brücke schon volle Qualität suchen
    spoofSettle: 400, // gemeldet, Werbung noch da: nach 0,4 s noch einmal schauen
  },
};
