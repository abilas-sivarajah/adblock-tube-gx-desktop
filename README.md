# 🖥️ GX Tube Desktop – YouTube und Twitch ohne Werbung, gesteuert vom Handy

Desktop-App für Windows und Linux: ein werbefreier YouTube-Player, den du mit der
[GX Tube Android-App](https://github.com/abilas-sivarajah/adblock-tube-gx) fernsteuerst –
so wie die echte YouTube-App einen Fernseher oder die PlayStation steuert.
Am Handy suchen, tippen, auf dem PC läuft's. Pause, Vorspulen, Lautstärke, Warteschlange: alles vom Sofa.

Wie die Android-App holt GX Tube die Videos **direkt** (über [YouTube.js](https://github.com/LuanRT/YouTube.js)),
die Werbedaten von YouTube werden gar nicht erst geladen. Oben links schaltest du auf **Twitch** um –
Live-Streams, VODs und Chat, die Werbung entfernt der Twitch-Werbeblocker aus
[Adblock GX](https://github.com/abilas-sivarajah/adblock-gx-extension).

---

## 📥 Installieren

**[Releases → neueste Version](https://github.com/abilas-sivarajah/adblock-tube-gx-desktop/releases/latest)**

| System | Datei |
|---|---|
| **Windows** | `GXTube-Setup-….exe` (installiert und aktualisiert sich selbst) oder `GXTube-…-portable.exe` (ohne Installation) |
| **Linux** | `GXTube-…-x86_64.AppImage` (ausführbar machen, aktualisiert sich selbst) oder `GXTube-…-amd64.deb` |

- **Windows:** SmartScreen meldet „Unbekannter Herausgeber“ → *Weitere Informationen* → *Trotzdem ausführen*.
  Beim ersten Start fragt die **Windows-Firewall** → Zugriff für **private Netzwerke erlauben**, sonst findet das Handy den PC nicht.
- **Linux (Ubuntu 24.04+):** Startet das AppImage nicht, mit `--no-sandbox` starten.

Jeder Push auf `main` baut automatisch eine neue Version (GitHub Actions).

## 📱 Mit dem Handy verbinden

1. Handy und PC ins **selbe WLAN/Netz**.
2. GX Tube Desktop starten – es wartet im Hintergrund auf das Handy.
3. In der GX Tube Android-App oben auf das **Streamen-Symbol** tippen und den PC auswählen.
4. Video antippen → läuft auf dem PC. Auf dem Handy erscheint die Fernbedienung.

Findet die App den PC nicht (manche Router blockieren die Suche), in der App **„Per Adresse verbinden“**
wählen und die Adresse eingeben, die GX Tube Desktop auf der Startseite anzeigt (z. B. `192.168.178.23`).

Im Streamen-Menü der App lässt sich der PC außerdem ganz vom Sofa aus bedienen: Lautstärke, Vollbild,
Bildschirm wählen, Twitch-Chat ein-/ausblenden und **PC neu starten / herunterfahren**. Das Ausschalten ist
erzwungen – offene Programme werden ohne Nachfrage geschlossen – und lässt sich am PC unter
*Einstellungen → Handy darf den PC ausschalten* abschalten. Damit GX Tube nach einem Neustart wieder
erreichbar ist, *Mit dem Computer starten* einschalten.

## 🔑 Mit Google anmelden (optional)

Manchmal sperrt YouTube Anfragen ohne Anmeldung aus deinem Netz („Bestätige, dass du kein Bot bist“),
gibt nur niedrige Qualität frei oder ein Video ist altersbeschränkt. Dafür gibt es in den
**Einstellungen → Google-Konto** (und in der Fehlermeldung bzw. im Qualitäts-Menü) die Anmeldung:

- **Mit dem Handy anmelden** (wie YouTube auf dem Fernseher): Der PC zeigt einen Code. Auf dem Handy
  **google.com/device** öffnen, Code eingeben, Konto wählen, „Zulassen“ – fertig, am PC muss nichts getippt werden.
- **Hier im Fenster:** Googles normale Anmeldeseite direkt am PC.
- Dein Passwort geht nur an Google, nie an GX Tube. Die Anmeldung bleibt **nur auf diesem PC**
  (Tokens verschlüsselt über das Betriebssystem); „Abmelden“ löscht sie wieder und widerruft den Zugang.
- GX Tube lädt Videos weiter **ohne** Konto. Erst wenn YouTube ablehnt, geht es mit Konto weiter –
  und danach für eine halbe Stunde gleich mit Konto. Videos bleiben werbefrei.

## 🟣 Twitch

Oben links **YouTube | Twitch** umschalten (GX Tube merkt sich die Wahl):

- **Aufgebaut wie twitch.tv:** links die **Seitenleiste** mit den Kanälen, denen du folgst (live mit Zuschauern,
  offline ausgegraut) und empfohlenen Kanälen – einklappbar. Oben **Startseite | Folge ich | Durchsuchen**.
- **Startseite:** großes Titelbild mit den beliebtesten Streams, Live-Kanäle, denen du folgst, empfohlene
  Live-Kanäle (Deutsch, Englisch oder alle Sprachen) mit „Mehr anzeigen“, Kategorien, „Weiter ansehen“ für VODs.
- **Folge ich:** wer gerade live ist, angefangene VODs und alle gefolgten Kanäle.
- **Favoriten:** Mit dem Stern (auf jeder Stream-Karte, im Menü und auf der Kanalseite) markierst du Kanäle
  als Favoriten – auch solche, denen du nicht folgst. Sie stehen ganz oben in der Seitenleiste, als eigene Reihe
  auf der Startseite und unter *Folge ich → Favoriten*. Favoriten bleiben nur auf diesem PC.
- **Durchsuchen:** die meistgeschauten Kategorien und Live-Kanäle.
- **Suche wie auf twitch.tv:** Schon beim Tippen erscheinen **Vorschläge** – Kanäle mit Bild (live mit Spiel und
  Zuschauern, ein Klick startet den Stream), Kategorien und Suchbegriffe, dazu passende frühere Suchen; mit den
  Pfeiltasten wählen, Enter öffnet direkt. Die Ergebnisse zeigen Kategorien, Kanäle (mit „Mehr anzeigen“),
  **Live-Kanäle mit passendem Tag** (z. B. „deutsch“ oder „speedrun“) und **vergangene Videos**.
- **Kanalseite:** Banner, Reiter **Startseite | Videos | Clips | Info** – läuft gerade ein Stream, steht er groß
  oben, sonst wann er zuletzt live war und der nächste geplante Stream; darunter die neuesten Videos und die
  beliebtesten Clips der Woche. **Videos** lassen sich filtern (vergangene Übertragungen, Highlights,
  hochgeladen), **Clips** nach Zeitraum (24 Std., 7 Tage, 30 Tage, alle). **Info** zeigt auch den Zeitplan.
  **Folgen** speichert den Kanal auf dem PC – mit Twitch angemeldet auch in deinem Twitch-Konto; wem du auf
  twitch.tv nicht mehr folgst, der verschwindet beim nächsten Abgleich auch hier.
- **Kategorien** mit den Reitern **Live-Kanäle | Videos | Clips** (in der gewählten Sprache).
- **Clips abspielen:** direkt im Player als Datei, in der eingestellten höchsten Qualität (bis 1080p);
  „Ganzen Stream ansehen“ in den Infos (`I`) springt an die Stelle im VOD.
- **VODs:** Beim Fahren über die Zeitleiste zeigt ein Vorschaubild, was an der Stelle läuft (wie bei YouTube).
- **Während des Streams:** Titel, Kategorie und Zuschauer frischen sich jede Minute auf. Unter dem Stream stehen
  wie auf twitch.tv Kategorie, Tags, Laufzeit, der Kanal mit Folgen und Stern und die **„Über“-Panels** des Kanals;
  der **Kinomodus** (`T`) blendet die Kopfzeile aus.
- **Live-Vorschau:** Das Titelbild der Startseite zeigt den Stream stumm als Vorschau (abschaltbar).
- **Benachrichtigung, wenn ein Favorit live geht** (Kanäle mit Stern, abschaltbar unter Einstellungen → Twitch) –
  ein Klick spielt den Stream ab. Auf Wunsch auch für alle gefolgten Kanäle.
- **Raids:** Startet der Streamer einen Raid, steht das im Chat, und beim Start geht es automatisch beim
  anderen Kanal weiter – wie auf twitch.tv (abschaltbar unter Einstellungen → Twitch).
- **Ohne Werbung:** Der Werbeblocker aus Adblock GX überspringt Werbepausen: Der Stream läuft über eine
  zweite, werbefreie Twitch-Sitzung weiter (sofort in 360p – zwei getrennte Sitzungen als Android- und
  iOS-App –, dann wieder in voller Qualität). Zeigt Twitch überall Werbung, läuft der Stream für die Dauer
  der Werbung **zeitversetzt aus der laufenden Aufzeichnung** weiter – werbefrei, ein paar Sekunden hinter live,
  danach wieder live (abschaltbar unter Einstellungen → Twitch: „Zeitversetzt weiter statt schwarzem Bild“).
  Das klappt auch bei Kanälen, bei denen Twitch die Aufzeichnung während des Streams versteckt. Nur wenn der
  Kanal gar keine Aufzeichnung speichert, kommt ein schwarzes Bild (bei fMP4-Kanälen läuft die Werbung
  stumm und verdeckt darunter – Bild im Bild schließt so lange und kommt danach von selbst wieder). Die Vorschau auf der
  Startseite weicht dem Standbild. Zuerst wird die Werbung per
  Ad-Spoofing als „gesehen“ gemeldet – oft endet
  die Pause dann sofort ohne Wechsel. Abschaltbar unter Einstellungen → Twitch („Werbung als gesehen melden“).
  Ist die Werbung vorbei, geht es **sofort** auf die eigene Sitzung in voller Qualität zurück – auch wenn
  Twitch die Werbestücke noch minutenlang in der Playlist stehen lässt (nach Start-Werbung üblich).
  Nach der Werbepause holt der Player den Rückstand wieder auf und ist kurz darauf zurück bei live.
  Beim Wechsel zwischen den Sitzungen bleiben die Zeitstempel durchgehend, so springt der Player auch bei
  einem Qualitätswechsel nicht zurück (früher wiederholten sich danach Stücke von ~2 s mehrmals hintereinander).
- **Kein Dauer-Ladekreis:** Bleibt das Bild trotz Vorrat stehen oder war das Netz kurz weg, kommt der Player von selbst
  wieder in Gang – ohne den Stream von Hand neu zu laden. Neu geladen wird erst nach 10 s Stillstand; das steht dann als
  „haengt“ im Protokoll des Werbeblockers.
- **Werbefreier Proxy (Notlösung):** Zeigt Twitch in *allen* eigenen Sitzungen Werbung, fragt GX Tube als letzte
  Möglichkeit einen Playlist-Proxy in einem Land ohne Twitch-Werbung (Standard: luminous.dev, eigene Adressen
  möglich). Über ihn laufen **nur die Playlists** – das Video, dein Konto, Cookies und Geräte-IDs nie; er sieht aber,
  welchen Kanal du schaust. Einstellbar unter Einstellungen → Twitch: **Als Notlösung** (Standard), **Immer** oder **Aus**.
  Es gewinnt der erste Proxy, dessen Playlist *gerade keine Werbung* hat; einer mit Werbung pausiert allein, die
  anderen übernehmen sofort. Kam schon ein schwarzes Bild, wird der Proxy gleich bei der nächsten Abfrage mitgefragt.
- **Protokoll des Werbeblockers:** Kommt trotzdem Werbung oder ein schwarzes Bild, unter Einstellungen → Twitch
  **„Protokoll des Werbeblockers“ → Kopieren** und mitschicken: zeigt, welche Ersatz-Sitzungen und Proxys Werbung
  hatten oder nicht antworteten (ohne Konto, Playlists und Proxy-Zugangsdaten).
- **Höhere Qualität (bis 1440p, HEVC/AV1):** Schalter unter Einstellungen → Twitch (standardmäßig aus). Streams mit
  Enhanced Broadcasting kommen dann in besserer Qualität, wenn der PC HEVC oder AV1 abspielen kann.
- **Alle Kanäle spielen:** Etwa jeder dritte große Kanal kommt bei Twitch inzwischen als fMP4 (Bild und Ton
  in einer Datei) statt als MPEG-TS. GX Tube spielt beide Formate – auch durch die Werbepausen hindurch.
- **Chat** rechts neben Live-Streams, wie in der Twitch-App: startet ausgeblendet, mit **c**, dem
  Chat-Knopf oder vom Handy ein-/ausblenden; die Breite lässt sich mit der Maus verstellen. Mitlesen geht ohne Konto, **schreiben** mit Twitch-Anmeldung.
  Abzeichen als Bilder, Emotes von Twitch, 7TV, BTTV und FFZ mit **Emote-Auswahl** (Smiley-Knopf, mit Suche),
  **Antworten** auf Nachrichten, **@-Erwähnungen** mit Namensvorschlägen, `:kek` schlägt Emotes vor, **Tab**
  vervollständigt. **`/`-Befehle** mit Vorschlägen und Erklärung (`/me`, `/color`, `/w`, `/block` …, für
  Moderatoren `/ban`, `/timeout`, `/slow`, `/announce`, `/shoutout` …, für Streamer `/raid`, `/mod`, `/vip`,
  `/marker` …). Nachricht anklicken → **Profilkarte** (Konto-Alter, folgt seit, Erwähnen, Flüstern, Kopieren,
  Nachrichten des Nutzers, als Mod löschen/Timeout/Bann). Links sind anklickbar; Ankündigungen, Abos, Raids und
  erste Nachrichten sind hervorgehoben; Chat-Modi (langsam, nur Follower/Abos/Emotes) stehen oben, im langsamen
  Modus läuft ein Countdown. Beim Öffnen kommen die letzten Nachrichten (über recent-messages.robotty.de,
  abschaltbar), optional mit Uhrzeit. Bricht die Verbindung still ab (z. B. nach dem Standby), verbindet sich
  der Chat selbst neu.
  Für die Mod- und Streamer-Befehle braucht GX Tube mehr Rechte als früher: wer vorher angemeldet war, meldet
  sich dafür einmal ab und neu an.
- **Chat-Wiedergabe bei VODs:** Bei vergangenen Streams läuft der Chat passend zur Stelle im Video mit (auch
  nach dem Springen).
- **Eigener Suchverlauf** für Twitch (getrennt von YouTube).
- **Bei Twitch anmelden** (Einstellungen → Twitch): wie die Twitch-App auf dem Fernseher –
  der PC zeigt einen Code für **twitch.tv/activate** auf dem Handy, oder „Hier im Fenster“ öffnet die Seite
  mit schon eingetragenem Code. Das Passwort bekommt GX Tube nie; das Token bleibt verschlüsselt auf dem PC.
- **Vom Handy streamen:** Die Android-App kann Twitch-Streams genauso an den PC schicken wie YouTube-Videos
  (`twitch:<kanal>` / `twitch-vod:<id>` / `twitch-clip:<slug>`, siehe [PROTOCOL.md](PROTOCOL.md)).

## 🌟 Funktionen

| | |
|---|---|
| **Vom Handy steuern** | Abspielen, Pause, Springen, Weiter/Zurück, Lautstärke (auch mit den Lautstärketasten des Handys), Geschwindigkeit, Warteschlange („Als Nächstes“, „Zur Warteschlange hinzufügen“), **Vollbild** und **Bildschirm wählen** (bei mehreren Monitoren), mehrere Handys gleichzeitig |
| **Automatisch finden** | Der PC meldet sich im WLAN; kein Code, kein Konto nötig |
| **Keine Werbung** | Keine Videowerbung, keine Banner. Schneidet YouTube Werbung serverseitig in einen SABR-Stream, erkennt der Player sie an den Metadaten der Videostücke und springt darüber. Jede Anfrage verlangt außerdem ausdrücklich eine Wiedergabe ohne Werbung (`isInlinePlaybackNoAd`); das soll die Wartezeit vor dem Start vermeiden, die YouTube Playern ohne Werbung aufbrummt (selbst nicht nachgemessen) |
| **SponsorBlock** | Gesponserte Abschnitte werden übersprungen (grün auf dem Fortschrittsbalken) – mit **„Rückgängig“** im Hinweis. Als „stumm“ markierte Abschnitte werden stumm geschaltet (gelb), das **Highlight** steht als ◆ auf der Zeitleiste und in den Infos, Hinweis „ganzes Video ist gesponsert“, Kapitel aus SponsorBlock, wenn YouTube keine hat. Kategorien einstellbar |
| **Auch ohne Handy** | Aufgebaut wie youtube.com: **Seitenleiste** (Startseite, Shorts, Abos, Verlauf, Playlists, abonnierte Kanäle – einklappbar), Zurück/Vorwärts wie im Browser (Maustasten, `Alt`+Pfeile). Suche mit Vorschlägen und **Filtern** (Videos, Kanäle, Playlists, Datum, Länge, Beliebtheit, dazu **Live, 4K, HD, HDR, Untertitel, Creative Commons**), **Playlists** und **Mixe** (Alle abspielen / Zufällig), „Weiter ansehen“, Verlauf nach Tagen mit Suche, Empfehlungen aus deinem Verlauf, **Entdecken** (Gaming-Trends, Live), Vorschau beim Überfahren der Karten |
| **Wiedergabeseite** | Wie auf youtube.com: Video oben, darunter Titel, Kanal mit Abonnieren, Daumen, Teilen, aufklappbare Beschreibung mit Kapiteln und Kommentare (laden beim Hinscrollen); rechts Warteschlange und Empfehlungen mit Filtern (Alle, Von <Kanal>, Ähnlich, Angesehen). **Kinomodus**, **Ambient Mode** (die Farben des Videos leuchten in den Hintergrund), verschiebbarer **Miniplayer** beim Stöbern, Bild im Bild. In schmalen Fenstern einspaltig |
| **Shorts** | Eigene Seite, Shorts-Reihen auf der Startseite (neue Shorts deiner Abos und ähnliche) und in der Suche – abschaltbar unter Einstellungen („Shorts anzeigen“) |
| **Player** | Bis 4K, Qualität mit Bildrate und HDR (z. B. 1080p60, 2160p HDR), Geschwindigkeit, Autoplay, Vollbild, Medientasten der Tastatur. **Zahnrad-Menü** wie auf youtube.com (Ambient Mode, Endlosschleife, Untertitel, Geschwindigkeit, Tonspur, Qualität mit HD-/4K-Abzeichen, „Statistiken für Interessierte“). **Kapitel** (Striche auf der Zeitleiste, Name neben der Zeit), **Vorschaubilder** beim Überfahren der Zeitleiste, **Untertitel** (CC, auf Wunsch automatisch in deiner Sprache). **Tonspur:** standardmäßig der Originalton, Synchronfassungen lassen sich wählen. **Livestreams:** bis zu einer Stunde zurückspulen, der Knopf **„● LIVE“** holt wieder auf |
| **Originaltitel, Zurück & Weiter** | Videotitel stehen so da, wie der Kanal sie geschrieben hat, nicht in YouTubes Übersetzung. „Zurück“ führt zum Video davor, auch nach einem angeklickten Vorschlag. Playlists laufen bis 500 Videos durch, Gelöschtes und Privates wird übersprungen |
| **Infos & Kommentare** | Unter dem Video: Titel, Aufrufe, Datum, Likes, Kanal mit Abonnieren, Kapitel, Beschreibung mit klickbaren Links und Zeitstempeln, Kommentare (Top oder neueste, mit Antworten) |
| **Community (optional)** | **DeArrow**: Titel und Vorschaubilder ohne Clickbait. **Return YouTube Dislike**: Dislike-Zahl in den Infos. Beide standardmäßig aus |
| **Später ansehen** | Uhr auf dem Vorschaubild oder „Merken“ unter dem Video; eigene Seite mit „Alle abspielen“ und „Gesehene entfernen“ (nur auf diesem PC) |
| **Schlaf-Timer** | Zahnrad → Schlaf-Timer: nach 15–120 Minuten oder am Ende des Videos anhalten, eine Minute vorher mit „+15 Min.“ |
| **Standbild** | Zahnrad oder Taste `S`: das gezeigte Bild in voller Auflösung als PNG unter Bilder → GX Tube |
| **Im Hintergrund** | Fenster schließen legt GX Tube in den Infobereich – das Handy findet den PC trotzdem. Optional mit dem Computer starten. |
| **Updates** | Installierte Windows- und AppImage-Versionen aktualisieren sich selbst |
| **Google-Konto** | Optional, falls YouTube ohne Anmeldung sperrt (siehe oben) |
| **Kanäle & Abos** | Kanalname anklicken (an jedem Video und im Player) öffnet die Kanalseite mit den Reitern **Videos, Shorts, Live, Playlists** (nur die vorhandenen) und Sortierung **Neueste / Beliebt / Älteste**. **Abonnieren** speichert den Kanal auf dem PC – mit Google angemeldet auch bei YouTube; auf der Startseite stehen dann die neuesten Videos deiner Abos |
| **Twitch** | Live-Streams, VODs mit Chat-Wiedergabe, Clips, Kategorien, Chat mit Befehlen und Emote-Auswahl, Raids, Folgen, Anmeldung per Code – werbefrei, mit Proxy als Notlösung (siehe oben) |

### ⌨️ Tastatur (im Player)

| Taste | |
|---|---|
| `Leertaste` / `K` | Abspielen / Pause |
| `Leertaste` oder Maustaste halten | 2× Geschwindigkeit, solange man hält |
| `←` `→` | ±5 Sekunden |
| `J` `L` | ±10 Sekunden |
| `↑` `↓` | Lautstärke (auch Mausrad über dem Regler, im Vollbild überall) |
| `M` | Stumm |
| `S` | Standbild speichern |
| `F` / Doppelklick | Vollbild |
| `T` | Kinomodus |
| `I` | Miniplayer |
| `C` | Twitch-Chat bzw. Chat-Wiedergabe ein/aus (bei YouTube: Untertitel) |
| `U` | Untertitel ein/aus |
| `,` `.` | Einzelbild zurück / vor (pausiert) |
| `<` `>` | Langsamer / schneller |
| `Pos1` / `Ende` | Zum Anfang / zum Ende (bei Livestreams: aufholen) |
| `Shift+N` / `Shift+P` | Nächstes / vorheriges Video |
| `0`–`9` | An 0 %–90 % springen |
| `Esc` | Menü schließen / Vollbild verlassen / Miniplayer |
| `Alt+←` `Alt+→` | Zurück / vorwärts (auch Maustasten) |
| `/` | Suchen |

## ⚠️ Grenzen

- Das Streamen geht nur im **lokalen Netz** (kein Streamen über das Internet wie mit dem YouTube-TV-Code).
- Die **offizielle** YouTube-App kann GX Tube Desktop nicht steuern – nur die GX Tube Android-App.
- YouTube ändert regelmäßig seine Schnittstellen. Lädt nichts mehr, hilft meist eine neuere Version von
  YouTube.js (`package.json` → `youtubei.js`) – GitHub baut dann automatisch eine neue Version.
- Wenn YouTube zu viele Anfragen aus deinem Netz sieht, verlangt es eine Bot-Bestätigung. Dann hilft
  **mit Google anmelden** oder warten. Unter der Fehlermeldung steht, was jeder YouTube-Client geantwortet hat.
- Lehnt Google die Anmeldung im Fenster ab („Browser nicht sicher“), meldet GX Tube das – dann mit dem Handy anmelden.
  (Das Anmeldefenster meldet sich bewusst ehrlich als Electron-App; als Chrome getarnt lehnt Google ab.)
- Sperrt YouTube die höheren Qualitäten, fragt GX Tube die anderen Clients, lädt dann wie der YouTube-Webplayer
  über SABR und nimmt erst zuletzt die beste freigegebene Qualität (notfalls die 360p-Datei). Der Qualitäts-Knopf zeigt immer die echte Auflösung, das
  Qualitäts-Menü sagt dann „Höhere Qualität sperrt YouTube gerade“ – mit Google angemeldet geht es meist wieder in HD.

## 🛠️ Selbst bauen

Braucht Node.js 22:

```bash
git clone https://github.com/abilas-sivarajah/adblock-tube-gx-desktop
cd adblock-tube-gx-desktop
npm install
npm start               # App starten
npm test                # Unit-Tests
npm run smoke           # App starten und wie das Handy fernsteuern (Linux ohne Bildschirm: xvfb-run npm run smoke)
npm run test:account    # Code fürs Handy, Anmeldefenster und Laden mit Konto durchspielen (ohne echtes Konto)
npm run test:channel    # Kanalseite, Abonnieren, Abo-Videos auf der Startseite
npm run test:twitch-ads # Twitch-Werbepausen im echten Programm durchspielen (unsichtbar; MPEG-TS- und fMP4-Kanal)
npm run test:twitch-sim # Nachgestelltes Twitch mit farbiger Werbung: misst im Bild, ob Werbung zu sehen oder zu hören ist
npm run test:offline-ui # Neue Bedienung ohne Internet: Später ansehen, Schlaf-Timer, Standbild, Halten für 2×
npm run dist:win        # Windows-Installer → dist/  (auch dist:linux)

# Fehlersuche: Video wie vom Handy abspielen, abgelehnte Anfragen anzeigen
npm run debug:play -- <Video-ID> [Sekunden]
BLOCK_CLIENT=IOS npm run debug:play -- dQw4w9WgXcQ 60   # simuliert eine YouTube-Sperre → Wechsel auf den nächsten Client
```

## 🧩 Technik

| | |
|---|---|
| Programm | Electron, Oberfläche in reinem HTML/CSS/JS (ohne Framework) |
| YouTube-Daten | YouTube.js (InnerTube): Suche, Vorschläge, Details, ähnliche Videos. Streams über mehrere YouTube-Clients (Mobile Web, iOS, TV …): Vor dem Abspielen wird die gewählte Qualität mitten in der Datei geprüft; lehnt YouTube während der Wiedergabe ab, geht es an derselben Stelle mit dem nächsten Client weiter |
| SABR | Wie der YouTube-Webplayer: Stücke per POST im UMP-Format holen ([googlevideo](https://github.com/LuanRT/googlevideo), Shaka-Anbindung nach dessen Beispiel) – der Ausweg, wenn YouTube direkte Adressen nur noch für 360p herausgibt |
| PO-Token | Wie im Browser: YouTubes BotGuard läuft in einem unsichtbaren Fenster ([BgUtils](https://github.com/LuanRT/BgUtils)), damit bekommt Mobile Web gültige „Proof of Origin“-Tokens |
| Google-Konto | Per Code: OAuth-Geräteanmeldung von YouTube auf dem Fernseher (google.com/device), Tokens mit Electron `safeStorage` verschlüsselt, geladen wird über die TV-Clients. Im Fenster: eigenes Chromium-Profil (`persist:gx-google`), Anfragen mit Konto laufen über dieses Profil (erneuerte Cookies bleiben gespeichert), geladen über TV und Mobile Web (PO-Token an die DataSync-ID gebunden) |
| Player | Shaka Player: Video- und Tonspur getrennt als DASH, Live-Streams als HLS. Die getrennte Tonspur von YouTube-Livestreams ist „packed audio“ (ID3 + AAC): `renderer/packed-audio.js` reicht sie Shaka als rohes AAC weiter, sonst läuft der Ton neben dem Bild |
| Fernsteuerung | WebSocket (Port 8765) + UDP-Suche (Port 8766), siehe **[PROTOCOL.md](PROTOCOL.md)** |
| Werbung im Video | SponsorBlock-API (Abfrage über Hash-Präfix, die Video-ID bleibt privat): Überspringen, Stummschalten, Highlight, „ganzes Video“, Kapitel |
| Player-Skript | Die Entschlüsselung der Stream-Adressen (Code aus YouTubes Player-Skript) läuft in einem abgeschotteten `vm`-Kontext ohne Node-Zugriff, ohne `eval` und mit Zeitlimit |
| Details | Nur die `/next`-Abfrage (Titel, Beschreibung, Kapitel, ähnliche Videos) – keine zusätzliche Player-Anfrage pro Video. Die Stream-Suche bricht ab, sobald ein anderes Video gewählt wird |
| Abos | RSS-Feeds der Kanäle; fallen sie aus, höchstens 25 Kanalseiten pro Aktualisierung – mit Google angemeldet stattdessen der Abo-Feed des Kontos (eine Anfrage) |
| Titel | Im Original: YouTube schickt sie auf Deutsch übersetzt, das Original kommt aus der oEmbed-Auskunft von YouTube (ohne Konto) – erst, wenn die Kachel in Sichtweite kommt |
| Community | DeArrow (Titel über Hash-Präfix; Vorschaubilder vom DeArrow-Server) und Return YouTube Dislike – nur wenn eingeschaltet |
| Twitch | GraphQL-Abfragen wie twitch.tv (ohne Konto mit der Kennung der Fernseher-App, dort verlangt Twitch beim Weiterblättern keine Integritätsprüfung), HLS über `usher.ttvnw.net`. Werbeblocker: `third_party/adblock-gx/twitch_worker.js` aus Adblock GX (Techniken nach [TTV-AB](https://github.com/GosuDRM/TTV-AB), MIT) hängt sich im Fenster vor Shaka in `fetch` ein und schreibt die Playlisten um. fMP4-Kanäle (Bild und Ton in einer Datei): `renderer/mp4-fix.js` holt in jedem Stück die Bildspur nach vorn – Shaka liest sonst den Zeitstempel der Tonspur mit der Zeitbasis der Bildspur, setzt die Stücke an falsche Stellen und das Bild friert ein. Chat über IRC-WebSocket, Raids über PubSub. Werbefreier Proxy nur als Notlösung: nur Playlists mit Twitch-Adressen, ohne Anmeldung, Cookies und Geräte-IDs, nur über `https`. Anmeldung: OAuth-Geräteanmeldung (twitch.tv/activate) |

```
src/
├── main/                    # Hauptprozess (Node.js)
│   ├── main.js              # Fenster, Tray, Verbindung Handy ↔ Player
│   ├── cast-server.js       # Empfänger: WebSocket + UDP-Suche
│   ├── protocol.js          # Befehle prüfen, erlaubte Adressen
│   ├── session.js           # Warteschlange, Weiter/Zurück, Autoplay
│   ├── youtube.js           # alle YouTube-Abfragen
│   ├── potoken.js           # PO-Token (BotGuard im unsichtbaren Fenster)
│   ├── account.js           # optionale Google-Anmeldung
│   ├── twitch.js            # Twitch-Abfragen, Wiedergabe-Adressen, Anmeldung per Code
│   ├── twitch-account.js    # Twitch-Konto (Token verschlüsselt, Anmeldefenster)
│   ├── twitch-extras.js     # Chat-Extras: Abzeichen, Profilkarten, Chat-Wiedergabe, /-Befehle (Helix)
│   ├── twitch-raid.js       # Raids über PubSub (mitgehen wie auf twitch.tv)
│   ├── sponsorblock.js      # Überspringen, Stummschalten, Highlight, Kapitel
│   ├── titles.js            # Videotitel im Original (YouTube schickt sie übersetzt)
│   ├── community.js         # DeArrow, Return YouTube Dislike (optional)
│   ├── store.js             # Einstellungen, Verlauf (JSON im Benutzerordner)
│   └── updater.js           # automatische Updates (GitHub-Releases)
├── preload/preload.cjs      # sichere Brücke zum Fenster
└── renderer/                # Fenster: Startseite, Suche, Player (sabr.js: SABR für Shaka), Einstellungen
                             #   twitch-ui.js: Twitch-Seiten, twitch-chat.js: Chat, mp4-fix.js: Twitch als fMP4,
                             #   packed-audio.js: Ton von YouTube-Livestreams, live-preview.js: stumme Live-Vorschau
third_party/adblock-gx/      # Twitch-Werbeblocker aus Adblock GX (scripts/vendor.mjs baut daraus vendor/twitch-adblock.js)
test/                        # Unit-Tests (node --test)
test-e2e/smoke.mjs           # startet die echte App und steuert sie wie das Handy
test-e2e/account-test.mjs    # Code fürs Handy, Anmeldefenster, Laden mit Konto, Abmelden
test-e2e/channel-test.mjs    # Kanalseite, Abonnieren, "Neu von deinen Abos"
test-e2e/twitch-test.mjs     # Twitch: Startseite, Live mit Werbeblocker und Chat, Kanal, VOD, vom Handy, Anmeldung
test-e2e/twitch-ad-test.mjs  # Twitch-Werbepausen nachgestellt im echten Player: Hänger, 360p-Zeit, Rückweg, beide Formate
test-e2e/twitch-sim-test.mjs # Twitch komplett nachgestellt (ohne Internet): Werbung überall, mit und ohne Aufzeichnung, beim Öffnen, Bild im Bild, Vorschau, langsame Leitung, Netzausfall
test-e2e/offline-ui-test.mjs # Oberfläche ohne Internet mit Beispieldaten
test-e2e/youtube-ui-test.mjs # YouTube-Oberfläche (unsichtbar, stumm): Infos, Kapitel, Untertitel, Suche, Playlists, SponsorBlock
```

## 📄 Lizenz

GPL-3.0 (wie die Android-App). GX Tube ist ein privates Projekt und steht in keiner Verbindung zu YouTube, Google oder Twitch.
