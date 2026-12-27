# Twitch-Werbeblocker aus Adblock GX

`twitch_worker.js` und `twitch_hold.ts` stammen unverändert aus
[adblock-browser-gx](https://github.com/abilas-sivarajah/adblock-browser-gx) (`scripts/`), Stand siehe
`SOURCE`. Techniken nach [TTV-AB](https://github.com/GosuDRM/TTV-AB) von GosuDRM (MIT-Lizenz).

`scripts/vendor.mjs` setzt daraus `src/renderer/vendor/twitch-adblock.js` zusammen (Einstellungen und
das schwarze Ersatz-Stück eingesetzt). Das Skript läuft im Fenster vor dem Shaka Player und hängt sich
in `fetch` ein: Twitch-Playlists mit Werbung bekommt der Player aus einer werbefreien Sitzung.

Zum Aktualisieren die beiden Dateien aus dem Browser-Repo neu kopieren und `SOURCE` anpassen.

**Eigene Änderung (2026-11-09)** in `twitch_worker.js`, beim Aktualisieren übernehmen: eine zweite
360p-Brücke (`picture-by-picture` als iOS neben `autoplay` als Android, beide gleichzeitig gefragt),
Brücken nach Werbung schon nach 5 s neu fragen, und eine werbefreie Sitzung, die ein paar Sekunden
zurückliegt, sofort nehmen statt bis zu 6 s schwarzes Bild. Getestet in `test/twitch-adblock.test.js`.

**Eigene Änderung (2026-11-13)**, ebenfalls beim Aktualisieren übernehmen:

- **Nach der Werbung gleich zurück zur eigenen Sitzung** (`adOver`, `T.nativeTail`): Sobald am Ende der
  eigenen Playlist wieder Live-Stücke liegen, bekommt der Player sie – ohne die Werbestücke und
  -Markierungen, die Twitch noch im Fenster stehen lässt (nach einer Start-Werbung minutenlang). Vorher
  blieb der Player so lange auf der Ersatz-Sitzung, oft in 360p. Stehen nur noch Markierungen ohne
  Werbestücke im Fenster, zählt die Endzeit der Werbung (DATERANGE).
- **Der Player wartet nicht auf langsame Anfragen**: Von den beiden 360p-Brücken gewinnt die erste
  werbefreie (`firstGood`, höchstens `T.bridgeWait`), auf das Melden der Werbung (Ad-Spoofing) wartet er
  höchstens `T.spoofWait` – sonst läuft sein Puffer leer und das Bild steht.
- **Ad-Spoofing nur für laufende Werbung**: Alte Werbestücke weiter oben im Fenster werden nicht (noch
  einmal) als gesehen gemeldet.

**Eigene Änderung (2026-12-02)**, ebenfalls beim Aktualisieren übernehmen: **Zeitstempel ohne Sprung**
(`opdt`, `tl.pdtShift`, `tl.outEnd`, `tagsOf`). Shaka legt die Stücke nach `EXT-X-PROGRAM-DATE-TIME` auf
seine Zeitachse und rechnet einen Sprung an einem Bruch für jede Qualitätsstufe getrennt heraus. Beim
Wechsel auf eine Quelle, die ein paar Sekunden zurückliegt (Sekunden kommen doppelt), und nach dem
schwarzen Ersatzbild (Werbezeit übersprungen, Ersatz-Stücke ohne Zeitstempel) sprang der Zeitstempel.
Wechselte Shaka danach die Qualität, passte die Zeitachse der neuen Stufe nicht mehr zur alten: Stücke
kamen immer wieder doppelt (je ~2 s, oft 7–9 Mal hintereinander) oder wurden übersprungen, bis der
Sprung aus dem Fenster gerutscht war. Jetzt läuft der Zeitstempel in allen weitergegebenen Playlisten
ohne Sprung weiter (auch über die Ersatz-Stücke), ein Stück behält seinen Zeitstempel. Getestet in
`test/twitch-adblock.test.js` (Zeitstempel-Fälle).

Dazu (ebenfalls 2026-12-02):
- **Kurz warten statt doppelt:** Liegt jede werbefreie Quelle ein Stück hinter dem, was der Player schon
  hat, bleibt seine Playlist einmal (`T.lagWait`, 1,5 s) unverändert – der Player hat noch Vorlauf, und
  meist hat die Quelle bis zur nächsten Abfrage aufgeholt. Erst danach wird wie bisher trotzdem gewechselt.
  Hat der Player gerade die Qualität gewechselt, bekommt er so lange die aktuelle Quelle ohne Werbung.
  (`ctx.lagSince`, `tl.texts`, Ereignis `lag-wait`)
- **Qualitätswechsel direkt nach dem Quellwechsel:** Eine Playlist, die der Player seit dem Wechsel noch
  nicht hatte (die andere Qualität), bekommt auch die Stücke der neuen Quelle vor dem Wechsel – vorher
  begann sie erst am Wechsel, und der Player übersprang die Lücke bis dorthin (~2 s).

`test-e2e/twitch-ad-test.mjs` spielt Werbepausen im echten Programm durch (MPEG-TS- und fMP4-Kanäle).

**Eigene Änderung (2026-12-07)**, ebenfalls beim Aktualisieren übernehmen: **Format bei Start-Werbung**
(`canHold`, `learnFormat`, `ctx.adFmp4`). Bestand die erste Playlist nur aus Werbung, blieb das Format
unbekannt und das MPEG-TS-Ersatzbild landete in fMP4-Streams (Decoder-Fehler). Jetzt verrät eine
Ersatz-Sitzung mit Live-Stücken das Format, sonst entscheiden die Werbestücke selbst (fMP4-Werbung →
verdecken statt schwarzes Bild). Getestet in `test/twitch-adblock.test.js` (Start-Werbung).

**Eigene Änderungen (2026-12-07, Phase 1)**, ebenfalls beim Aktualisieren übernehmen:

- **Playlist-Proxy** (`proxyMaster`, `trustedMaster`, `proxyMode` 'off' | 'fallback' | 'always', Ereignis
  `proxy`): letzte Möglichkeit vor dem schwarzen Bild. Nur Master-Playlists, ohne Anmeldung, Cookies und
  Geräte-ID; nur Playlists, in denen jede Adresse https und `*.ttvnw.net` / `*.twitch.tv` ist. Der zuletzt
  funktionierende Proxy zuerst, sonst alle gleichzeitig; mit Werbung oder Fehler 20 s Pause.
- **Mehr Player-Typen** (`embed`, `tv` mit eigener Client-ID, `thunderdome`), **eigene Geräte-ID** je
  anonymer Ersatz-Sitzung (`freshIdentity`, neu nach Werbung), **gespeicherte Abfrage** (`PAT_HASH`), wenn
  Twitch die Abfrage selbst nicht annimmt.
- **Vorwärmen** (`prewarm`), **nochmal schauen nach dem Melden** (`spoofSettle`), **angekündigte Werbung
  gleich melden** (`earlySpoof`), **Zusammenfassung je Werbepause** (Ereignis `ad-summary`).
- Die Einstellungen der App stehen in `scripts/twitch-init.mjs`; die Tests prüfen auch genau diese.

**Eigene Änderungen (2026-12-11, Phase 2)**, ebenfalls beim Aktualisieren übernehmen:

- **Vorgewärmte Sitzungen wachhalten (`keepalive`) & gehaltene Ersatz-Sitzungen (`holdBackups` / `recheckHeldBackups`)**:
  Sitzungen, die mitten in einer Werbepause neu angefragt werden, bekommen bei Twitch fast immer selbst Werbung,
  während vor der Pause geöffnete und sanft abgefragte anonyme Sitzungen meist werbefrei bleiben. Ersatz-Sitzungen
  mit kurzer Start-Werbung werden nicht mehr sofort verworfen (kein neuer Start-Werbeblock alle 5 s), sondern
  offen gehalten, erneut geprüft und erst nach `T.rotateAfterAd` (35 s) mit neuer Geräte-ID erneuert.
- **Aktuelle Player-Typen (12/2026) & parallele HQ-Suche**: `channel_home_live`, `dashboard`,
  `mobile_feed@android`, `site@android` (Android-Client-ID), `site@ios`, `autoplay@ios` vor `embed` und
  `picture-by-picture`; `searchHq` fragt in parallelen Dreier-Gruppen statt nacheinander.
- **Saubere Live-Erkennung (`MARKED_LIVE`, `liveSourceAfterAd`, `tailClean`)**: Backups ohne Werbestücke
  (nur Markierungen) oder mit bereits beendeter eigener Werbung werden gestrippt statt verworfen; rein
  markierte Live-Playlists der eigenen Sitzung werden nie durch ein schwarzes Ersatzbild ersetzt.
- **Ad-Spoofing korrigiert**: liest das echte Attribut `X-TV-TWITCH-AD-AD-SESSION-ID`, prüft den `viewer`
  im RADS-JWT für `Authorization`, sendet `video_ad_pod_complete` bei mehrteiligen Werbeblöcken erst am
  Block-Ende, prüft auch `data.recordAdEvent.error` und meldet Start-Werbung auf gehaltenen Backups mit deren
  eigener Geräte-ID als gesehen.
- **TTV-LOL-PRO-v2-HTTP-Proxy (`httpproxy://`)**: neben v1-Playlist-Proxys (`https://…`, totes `eu3.luminous.dev`
  ersetzt durch `lb-as.cdn-perfprod.com`) werden auch HTTP-CONNECT-Proxys (`httpproxy://[user:pass@]host:port`)
  über den Hauptprozess (`src/main/twitch-proxy.js`) unterstützt, sodass auch alle `*.playlist.ttvnw.net`-Abrufe
  über den Proxy laufen (Videostücke und Konto bleiben immer direkt).

**Korrekturen zu Phase 2 (2026-12-11)**:

- Ersatz-Sitzungen mit Werbe-Markierung, aber ohne Werbestücke zählen nur dann als werbefrei, wenn die Werbung
  laut Markierung schon vorbei ist (`adOver`) – sonst wechselte der Player von voller Qualität auf eine 360p-Brücke
  mit derselben Markierung.
- Modus „immer“ mit `httpproxy://`: ein fehlschlagender Proxy wird pausiert (`T.proxyCooldown`), die Playlists
  kommen solange direkt; auch das erneute Nachschauen nach dem Melden läuft über den Proxy (`fetchNativeText`).
- Ad-Spoofing: Reihenfolge wieder nach Client-ID (Web: angemeldet zuerst, TV: anonym zuerst); nennt das RADS-JWT
  einen angemeldeten Zuschauer und die App ist als TV-App angemeldet, gehen beide Meldungen gleichzeitig raus.
- Wachhalten (`startKeepalive`): erneuerte oder fehlgeschlagene Sitzungen werden nach ihrer Pause wieder geöffnet,
  das Wachhalten läuft nach einer Wiedergabe-Pause wieder an und endet sofort, wenn ein anderer Kanal startet.
- `live-video.net` gilt als Twitch-Host (Master-Playlists der Proxys); der Hauptprozess tunnelt nur Proxys aus den
  Einstellungen, liest Port 80 richtig und beendet Antworten nach `Content-Length` bzw. dem letzten Chunk.

**Proxy-Notlösung robuster (2026-12-11)**, ebenfalls beim Aktualisieren übernehmen:

- `lb-as.cdn-perfprod.com` aus den Standard-Proxys entfernt: antwortet nur noch mit einer Cloudflare-Sperre
  (HTTP 403 „Just a moment“). luminous.dev antwortet (eu/eu2, `as` steht in Kasachstan).
- `proxyMaster(login, usherTemplate, want)`: in der Werbepause prüft jeder Proxy auch die Media-Playlist der
  gewünschten Qualität – es gewinnt der erste **werbefreie**, nicht der erste, der antwortet. Jeder Proxy mit
  Werbung oder Fehler pausiert allein (`T.proxyCooldown`) und landet mit Grund im Ereignis `backup-result`.
- Ein Proxy mit Werbung sperrt nicht mehr die ganze Proxy-Notlösung für 20 s (`s.retryAt` 0 statt
  `T.proxyCooldown`); bekommt der laufende Proxy mitten in der Pause Werbung, übernimmt in derselben Abfrage
  der nächste (`askProxy`). Sind alle pausiert, wird wieder gefragt, sobald der erste darf (`proxyResumeAt`) –
  keine von Fehler zu Fehler wachsende Wartezeit (bis 60 s schwarz) mehr.
- Der Proxy läuft parallel zum erneuten Prüfen der gehaltenen Ersatz-Sitzungen statt danach, und gleich von
  Anfang an, wenn der Player schon das schwarze Bild hat (`tl.source === 'hold'`).

**Aufzeichnung statt schwarzem Bild (2026-12-13)**, ebenfalls beim Aktualisieren übernehmen:

- Zeigen alle Sitzungen (eigene, Ersatz-Sitzungen, Brücken, Proxys) Werbung, spielt der Werbeblocker statt der
  schwarzen Ersatz-Stücke die **laufende Aufzeichnung des Streams** (Live-VOD, `user.stream.archiveVideo`). Sie
  hat keine Werbung und liegt nur ~2–10 s hinter live (10-s-Stücke, `index-dvr.m3u8` auf CloudFront).
  Schalter `INIT.archive` (Standard an), zur Laufzeit per Ereignis `archive-mode` (`{enabled}`).
- `openArchive`/`ensureArchive`: VOD-ID per GQL (anonym mit eigener Geräte-ID, `identityFor(ctx, 'archive')`),
  Zugangs-Token `isVod`, Master über usher `/vod/<id>.m3u8`; erst anonym, bei Fehler als angemeldeter Zuschauer.
  Wird schon beim Vorwärmen (`prewarm`) geöffnet; Fehler pausieren mit wachsender Wartezeit (bis
  `T.archiveCooldown`), „offline“/„keine Aufzeichnung“ gleich für `T.archiveCooldown`.
- Ohne `archiveVideo` (manche Kanäle lassen Twitch die Aufzeichnung verstecken, solange sie live sind – z. B.
  mingo, Dez. 2026) oder wenn usher sie nicht herausgibt: `cdnArchive` sucht sie direkt auf dem VOD-CDN unter
  `https://<Host>/<sha1(Name), erste 20 Hex-Zeichen>_<Name>/<Qualität>/index-dvr.m3u8` mit
  Name = `<login>_<stream.id>_<stream.createdAt in Unix-Sekunden>` (±2 s). Host: der von `seekPreviewsURL` der
  letzten Aufzeichnung des Kanals (gleiche GQL-Abfrage), sonst die Liste `ARCHIVE_HOSTS` (nur
  `*.cloudfront.net`, die App gibt dort CORS frei). Die Qualitäten kommen aus der Live-Master-Playlist (Ordner =
  `VIDEO`-Gruppe, `ctx.liveVariants`); fehlt eine (HTTP 403/404), wird gleich die nächste genommen. Im
  Protokoll `backup-result` mit `cdn: true` statt `vod`. Wie sonst auch werden nur die neuesten Stücke
  weitergegeben (höchstens `T.archiveMaxBehind` hinter live) – also nur, was gerade live läuft.
- `parseArchive`: nur die letzten `ARCHIVE_TAIL` Stücke, MAP/KEY/DISCONTINUITY bleiben erhalten. Zeitstempel:
  MPEG-TS-Aufzeichnungen haben `EXT-X-PROGRAM-DATE-TIME` auf derselben Uhr wie live; fMP4-Aufzeichnungen
  nicht – dann aus `EXT-X-TWITCH-ELAPSED-SECS` der Live-Playlist (`noteLive`: Uhrzeit von Sendesekunde 0)
  plus Position in der Aufzeichnung, notfalls `ID3-EQUIV-TDTG` (≈ Ende des neuesten Stücks).
- `archivePlaylist` nimmt die Aufzeichnung nur, wenn sie dasselbe Format wie live hat (MPEG-TS/fMP4), keine
  Werbung enthält und höchstens `T.archiveMaxBehind` hinter live liegt; die Playlist wird höchstens alle
  `T.archiveRefresh` neu geholt.
- Anschluss ohne Lücke (`align(…, overlap)`, `tl.contentEnd`): weil die Aufzeichnung hinter live liegt, beginnt
  der Player mit dem Stück, das den ersten noch nicht gezeigten Moment enthält – bis zu 10 s Wiederholung,
  nichts übersprungen. Hat die Aufzeichnung diesen Moment noch nicht, behält der Player bis `T.archiveKeep` seine
  Playlist und spielt seinen Puffer (Ereignis `archive-wait`), erst danach kommt das schwarze Ersatz-Stück.
- Zurück auf live (`tl.debt`): was doppelt kam und die Zeit in Schwarz merkt sich die Zeitleiste beim Wechsel zur
  Aufzeichnung (Zuwachs von `tl.pdtShift`, höchstens `T.archiveMaxDebt`); beim nächsten Wechsel auf eine
  Live-Quelle wird so viel übersprungen, wie sie reicht; was eine Quelle, die selbst hinter live liegt (z. B. ein
  Proxy), nicht schafft, beim Wechsel danach (meist zurück zur eigenen Sitzung). Sonst läge der Player nach jeder
  Werbepause ein paar Sekunden weiter hinter live (im Praxistest +6 bis +9 s).
- Ereignisse: `archive` (`{on, endsAt}`) beim Ein- und Ausschalten, `backup` mit `type: 'archive'` (`res`,
  `behind` in s), `backup-result` mit `type: 'archive'`; `masked` meldet `archive: true`, solange die
  Aufzeichnung noch geholt wird. Die App setzt im Aufzeichnungs-Modus Shakas `manifest.updatePeriod` auf 2 s
  (sonst fragte Shaka wegen der 10-s-Stücke nur alle 10 s nach) und zeigt einen kleinen Hinweis mit Countdown.
- Kleine Lücken im Puffer zwischen zwei Stücken der Aufzeichnung (Praxistest: 0,07 s) überspringt Shaka nur, wenn
  sie vor dem Ende des Suchbereichs liegen – in der Aufzeichnung spielt der Player aber nah am Live-Ende, das Bild
  stand dann bis zum nächsten 10-s-Stück. Die App springt solche Lücken (bis 0,5 s) selbst: `src/renderer/gap-jump.js`.
- Kommt die Aufzeichnung nicht rechtzeitig (`T.archiveWait`) oder passt nicht, bleibt es beim schwarzen
  Ersatz-Stück (MPEG-TS) bzw. dem Verdecken (fMP4/HEVC/AV1). Getestet in `test/twitch-adblock.test.js`
  („Aufzeichnung statt schwarz“).

**Eigene Änderungen (2026-12-27)**, ebenfalls beim Aktualisieren übernehmen:

- **Verdecken nach Bild statt nach Playlist** (`tl.adUris`, `masked` meldet `uris`): Der Player zeigt eine Playlist erst
  ein paar Sekunden, nachdem er sie bekommen hat. Verdeckte und stumme Werbung (fMP4) wurde deshalb zu früh wieder
  freigegeben: Am Ende jeder Pause waren im nachgebauten Fall rund 4 s Werbung zu sehen und zu hören, am Anfang war
  das Live-Bild ebenso lange verdeckt. `masked` nennt jetzt die Adressen der Stücke, die der Player nicht zeigen darf;
  die App vergleicht sie mit dem Stück an der Abspielstelle (`src/renderer/ad-cover.js`). Ohne `uris` (Playlist, die in
  keiner Master-Playlist stand) zählt weiter die Playlist.
- **Aussetzer der werbefreien Quelle** (`T.failKeep`, `ctx.failSince`, Ereignis `fail-wait`): Antwortet die Ersatz-Sitzung
  mitten in der Pause einmal nicht, bleibt die Playlist kurz stehen, statt sofort schwarz zu zeigen – der Player hat
  noch ein paar Sekunden im Puffer. Idee: [TTV-AB](https://github.com/GosuDRM/TTV-AB).
- **Aufzeichnung**: Host `d3vd9lfkzbru3h.cloudfront.net` ergänzt (11 von 137 geprüften Kanälen). `isAdUri` lässt den
  Ordner der Aufzeichnung außer Acht: Er enthält den Kanalnamen, und ein Kanal mit „stitched“ im Namen galt sonst als
  Werbung.
- Die App holt nach der Pause auf und überspringt schwarzes Ersatzbild, sobald dahinter genug Stream geladen ist:
  `src/renderer/live-catchup.js`.

Getestet in `test/twitch-adblock.test.js`, `test/ad-cover.test.js`, `test/live-catchup.test.js` und im echten Programm
mit nachgebautem Twitch: `npm run test:twitch-sim` (Werbung ist dort rot; geprüft wird, dass sie nie zu sehen oder zu
hören ist).
