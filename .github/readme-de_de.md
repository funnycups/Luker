<a name="readme-top"></a>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/hero-dark.png">
  <img alt="Luker — Rollenspiel-Chatplattform der nächsten Generation" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/hero-light.png">
</picture>

<div align="center">

[English](readme.md) | **Deutsch** | [简体中文](readme-zh_cn.md) | [繁體中文](readme-zh_tw.md) | [日本語](readme-ja_jp.md) | [Русский](readme-ru_ru.md) | [한국어](readme-ko_kr.md)

[![GitHub Stars](https://img.shields.io/github/stars/funnycups/Luker.svg?style=flat)](https://github.com/funnycups/Luker/stargazers)
[![GitHub Forks](https://img.shields.io/github/forks/funnycups/Luker.svg?style=flat)](https://github.com/funnycups/Luker/forks)
[![GitHub Issues](https://img.shields.io/github/issues/funnycups/Luker.svg?style=flat)](https://github.com/funnycups/Luker/issues)
[![License](https://img.shields.io/github/license/funnycups/Luker.svg?style=flat)](../LICENSE)
[![Docs](https://img.shields.io/badge/docs-luker.cups.moe-orange?style=flat)](https://luker.cups.moe)
[![Android APK](https://img.shields.io/badge/download-Android%20APK-3ddc84?style=flat&logo=android&logoColor=white)](https://github.com/funnycups/Luker/releases)
[![HarmonyOS HAP](https://img.shields.io/badge/build-HarmonyOS%20HAP-000000?style=flat)](https://luker.cups.moe/getting-started/clients/harmonyos)
[![iOS IPA](https://img.shields.io/badge/download-iOS%20IPA-000000?style=flat&logo=apple&logoColor=white)](https://github.com/funnycups/Luker/releases)
[![Desktop app](https://img.shields.io/badge/download-Windows%2C%20macOS%20%26%20Linux-0078d4?style=flat)](https://luker.cups.moe/getting-started/clients/desktop)

</div>

---

Luker ist eine Rollenspiel-Chatplattform der nächsten Generation.

- **Graph-basiertes Langzeitgedächtnis** — verdichtet Rollenspiele zu einem lebenden Wissensgraphen mit LLM- und RAG-Recall für konsistente Langzeit-Handlungen
- **Multi-Agent-Szenenregie** — von festen Pipelines bis zum Director-Team unter Leitung eines Hauptautors, das Kontext prüft, Szenen plant, Entwürfe bewertet und Skills bei Bedarf lädt
- **KI-native Workbench & MCP** — integrierter AI Assistant sowie eigenständiges CLI und MCP-Server für externe Coding-Agenten, mit Live-Diagnose, zeilenweisen Diffs und verlustfreiem Undo über Neuladen hinweg
- **Interaktive CardApps & multimodale Immersion** — spielbare Anwendungen direkt in Charakterkarten, kombiniert mit zweistufiger Auto-Illustration, globalem Charakterarchiv und Mehrstimmen-TTS mit NPC-Dialogzuordnung
- **Native Apps & flexibles Deployment** — eigenständige Desktop- und Mobil-Apps mit integriertem Server oder Self-Hosting über npm, Docker und Node.js; Generierungen laufen im Backend weiter, mit LAN- und verschlüsseltem S3-Sync sowie voller SillyTavern-Kompatibilität

## Was ist Luker

Luker ist eine eigens für Rollenspiele mit großen Sprachmodellen gebaute Umgebung. An Bord: das adaptive **Lens**-Theme, eine einheitliche **Workbench** (`Alt+W`) mit integriertem **AI Assistant**, ein graphbasiertes Langzeitgedächtnis, ein Multi-Agent-Szenenplaner mit wiederverwendbarer Skill-Bibliothek und Live-Run-Panel, **CardApp Studio**, ein Bildstudio mit automatischer Szenen-Illustration, LAN- und verschlüsselter S3-Sync sowie native Desktop- und Mobil-Apps, die das komplette Backend lokal ausführen — alles in einer Installation, ohne Drittanbieter-Erweiterungen.

Luker baut auf [SillyTavern](https://github.com/SillyTavern/SillyTavern) auf und bleibt **100 % datenkompatibel** damit. Charakterkarten, Weltinfos, Presets und Chats lassen sich in beide Richtungen verschieben — ohne Migrationsaufwand.

## Highlights

### Workbench — konfigurieren, prüfen und verwalten in einem Fenster

Öffne die **Workbench** (`Alt+W`, über die obere Leiste oder das Zauberstab-Menü) und wechsle zwischen dem **Easy**-Modus (Ein-Klick-Startprofile und Statusprüfungen) und dem **Expert**-Modus (Prompt-Token-Aufschlüsselung, lokale Diagnosevorschläge, zentrale API- und Preset-Verwaltung, Konfigurations-Snapshots, rückgängig machbare Änderungen über Neustarts hinweg sowie eingebettete Arbeitsbereiche für Memory Graph, Orchestration und Bildgenerierung).

<img alt="Workbench-Übersicht mit Prompt-Token-Verteilung, Vorschlägen und Arbeitsbereichen" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/workbench/01-overview.png" width="720">

→ [Workbench-Dokumentation](https://luker.cups.moe/advanced/workbench/)

### AI Assistant — Live-Läufe diagnostizieren und Inhalte im Dialog bearbeiten

Direkt in der **Workbench** integriert und über die **AI**-Schaltfläche in den Werkzeugleisten für Charakterkarten, Weltbücher, Presets und das Run-Panel erreichbar: Der **AI Assistant** prüft aktuelle Roh-Anfragen, Frontend- und Server-Logs, Prompt-Simulationen und den Live-UI-Zustand. Im selben Gespräch bearbeitet er Charakterkarten, Weltbücher, Chat-Completion-Presets, Regex-Skripte, Memory Graph, Orchestrator-Profile und Skills — mit aufklappbaren zeilenweisen Diffs und verlustfreiem **Undo** auch nach dem Neuladen.

![AI-Assistant-Demo](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/ai-assistant-demo.gif)

→ [AI-Assistant-Dokumentation](https://luker.cups.moe/advanced/workbench/ai-assistant)

### CLI & MCP — externe KI-Agenten mit dem laufenden Server verbinden

Das schlanke eigenständige Paket `@funnycups/luker-cli` kommt ohne Server-Abhängigkeiten aus (`npm i -g @funnycups/luker-cli` oder `npx -y @funnycups/luker-cli`). `luker-cli` und der integrierte stdio-MCP-Server (`luker-cli mcp`) verbinden sich direkt mit einem laufenden Luker-Server und nutzen dasselbe serverseitige virtuelle Dateisystem, dieselbe Browser-Seitenbrücke und dasselbe transaktionale Drei-Wege-Undo wie der integrierte **AI Assistant**. Externe AI-Agent-Harnesses wie Claude Code, Codex und OpenCode sowie beliebige MCP-Clients lesen und bearbeiten damit unter den Rechten deines aktuellen Kontos Charakterkarten, Weltbücher, Presets, Memory Graph und Chat-Status, führen serverseitige Sandbox-Suchen sowie bidirektionale Dateisynchronisierung aus und prüfen Anfrage-Logs sowie Leistungsmetriken.

Im lokalen Einzelbenutzermodus erfolgt der Loopback-CSRF-Handshake automatisch; Remote- und Mehrbenutzer-Bereitstellungen unterstützen die standardisierte RFC-8628-Geräteautorisierung im Browser, sodass `luker-cli auth login` und Drittanbieter-Clients per Ein-Klick-Freigabe auf der Bestätigungsseite persönliche Zugriffstoken mit unabhängigem Lebenszyklus erhalten — zusätzlich zur manuellen Verwaltung in den Kontoeinstellungen, während Server-Logs und Backend-Leistungsdiagnosen strikt Administratoren vorbehalten bleiben. Mit `luker-cli skill install` oder `npx skills add funnycups/Luker` installierst du den Harness-Skill, und `luker-cli mcp print-config` gibt direkt ein fertiges `mcpServers`-Konfigurationssnippet für deinen Client aus.

→ [CLI- und MCP-Dokumentation](https://luker.cups.moe/advanced/workbench/cli-and-mcp)

### Memory Graph — deine Charaktere erinnern sich wirklich

Ein Langzeitgedächtnis auf Basis eines Wissensgraphen. Chat-Inhalte werden zu typisierten Knoten verdichtet (Charaktere, Orte, Ereignisse, Handlungsstränge), die untereinander verknüpft sind. Vor einer Antwort durchläuft LLM- oder RAG-Recall den Graphen und injiziert die relevantesten Erinnerungen — wenn die Hauptfigur an einen früher besuchten Ort zurückkehrt, werden längst abwesende Figuren und Details präzise erinnert.

![Memory-Graph-Demo](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/memory-graph-demo.gif)

→ [Memory-Graph-Dokumentation](https://luker.cups.moe/advanced/memory-graph)

### Multi-Agent-Orchestrator — von festen Pipelines bis zum Director-Team

Ein frei konfigurierbares Agententeam läuft vorab oder verfasst direkt: Scouts prüfen Lore und offene Fäden, Planer entwerfen die Szene, Kritiker kontrollieren Tonfall und Kontinuität. Der Fortschritt streamt live in das schwebende **Run Panel** und speichert vollständige Laufzeit-Traces in **Workbench → Orchestration**. Wähle zwischen **Pipeline (Spec)**, **Single Assistant**, **Dispatch (Agenda)**, **Research Loop** oder **Director Team**.

![Orchestrator-Demo](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/orchestrator-demo.gif)

→ [Orchestrator-Dokumentation](https://luker.cups.moe/advanced/orchestrator/)

### Skills — wiederverwendbare Wissenspakete, bei Bedarf geladen

Wiederverwendbare Wissenspakete, die ein Agent bei Bedarf liest: Schreibregeln, Tonfall-Konventionen, Anti-Klischee-Checklisten. Das Format ist mit Claude Skills von Anthropic kompatibel. Das Standard-Director-Profil und der Workbench AI Assistant bringen mitgelieferte Skills mit, und Skills lassen sich zusammen mit einer Charakterkarte oder einem Preset verteilen.

<img alt="Skill-Manager mit installierten und mitgelieferten Skills" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/skills/manager-installed-tab.png" width="720">

→ [Skills-Dokumentation](https://luker.cups.moe/advanced/skills/)

### CardApp Studio — interaktive Charakterkarten entwickeln

Bearbeite reguläre Charakterkarten und Weltbücher direkt im **Workbench → AI Assistant**, oder öffne **CardApp Studio** für interaktive **CardApps** in Charakterkarten — mit CodeMirror-6-Editor, KI-Chat-Panel, Dateibaum, Live-Vorschau, Git-Verlauf und einzelner Diff-Freigabe.

![CardApp-Studio-Demo](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/cardapp-studio-demo.gif)

→ [CardApp-Übersicht](https://luker.cups.moe/advanced/cardapp/) · [CardApp Studio](https://luker.cups.moe/advanced/cardapp/studio)

### Bildgenerierung & Studio — konversationelle Bilderstellung und Auto-Illustration

Erzeuge Szenen-Illustrationen automatisch während des Rollenspiels oder gestalte Bilder im **Workbench → Image Studio** mit Referenzbildern, mehrstufiger Bearbeitung und einem globalen **Character Archive** für konsistentes Figurenaussehen.

<img alt="Image Studio in der Workbench" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/image-generation/03-workbench-studio-gallery.png" width="720">

→ [Dokumentation zur Bildgenerierung](https://luker.cups.moe/extensions/image-generation)

### Lens-Theme & Lesetypografie — für lange Lesesitzungen gemacht

Luker enthält das integrierte **Lens**-Theme mit den Paletten **Night**, **Mist**, **Ink**, **Paper** und **Auto**, kombiniert mit rollenspezifischer Lesetypografie, Live-Vorschau und einer synchronisierten Bibliothek für lokale und Online-Schriftarten.

<img alt="Lens-Theme und Einstellungen für die Lesetypografie" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/themes/01-theme-picker.png" width="720">

→ [Theme-Dokumentation](https://luker.cups.moe/core/settings/themes)

### Native Android-APK — die komplette Plattform auf deinem Smartphone

Das Luker-Backend läuft *innerhalb* einer Android-App. Installiere die APK, öffne sie, und du bekommst den kompletten Server samt UI auf einem einzigen Gerät — kein Termux, keine manuelle Node-Installation, kein Port-Forwarding. Der Backup-ZIP-Import im Erststart-Bildschirm erleichtert den Umstieg.

![Android-APK-Demo](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/android-apk-demo.gif)

→ [Android-App-Anleitung](https://luker.cups.moe/getting-started/clients/android)

### Native HarmonyOS-App — die komplette Plattform auf deinem Gerät

Das Luker-Backend läuft ebenfalls *innerhalb* einer HarmonyOS-App. Baue die HAP aus dem Quellcode mit DevEco Studio, signiere sie mit deinem eigenen Huawei-Entwicklerkonto und installiere sie — der komplette Server samt UI läuft auf einem einzigen Gerät, ohne Terminal-Tools und ohne manuelle Node-Installation.

![HarmonyOS-Demo](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/harmonyos-demo.gif)

→ [HarmonyOS-App-Anleitung](https://luker.cups.moe/getting-started/clients/harmonyos)

### Native iOS-App — die komplette Plattform auf iPhone und iPad

Das Luker-Backend läuft ebenfalls *innerhalb* einer iOS-App. Installiere die unsignierte IPA, signiere sie mit deiner eigenen Apple ID über AltStore oder SideStore, und der komplette Server samt UI läuft auf einem Gerät — ohne Terminal, ohne manuelle Node-Installation und ohne Port-Forwarding.

![iOS-Demo](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/ios-demo.gif)

→ [iOS-App-Anleitung](https://luker.cups.moe/getting-started/clients/ios)

### Native Desktop-App — Windows, macOS und Linux

Das Luker-Backend läuft ebenfalls *innerhalb* einer gepackten Desktop-App. Lade den Installer oder das Archiv für deine Plattform von Releases herunter, öffne es und nutze Server samt UI in einem nativen Fenster — ohne Terminal, ohne manuelle Node-Installation, ohne Port-Forwarding.

![Desktop-App-Demo](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/desktop-app-demo.gif)

→ [Desktop-App-Anleitung](https://luker.cups.moe/getting-started/clients/desktop)

### Search Tools — Charaktere können im Web suchen

Gib dem schreibenden LLM ein Live-Websuchwerkzeug (DuckDuckGo, SearXNG, Brave) oder lass vor der Generierung einen Such-Agenten laufen, der die Ergebnisse in die Weltinfos schreibt, bevor die Antwort beginnt. Gestützt auf echte Suchmaschinen, nicht nur einen Blick in die Trainingsdaten.

→ [Search-Tools-Dokumentation](https://luker.cups.moe/extensions/search-tools)

### LAN- & S3-Sync

Koppel zwei Luker-Instanzen im selben lokalen Netzwerk oder synchronisiere über verschlüsselten S3-kompatiblen Objektspeicher. Chats, Karten, Weltinfos und Einstellungen bleiben zwischen Desktop und Mobilgerät auf dem gleichen Stand.

→ [Sync-Übersicht](https://luker.cups.moe/operations/sync/) · [LAN Sync](https://luker.cups.moe/operations/sync/lan-sync) · [S3 Sync](https://luker.cups.moe/operations/sync/s3-sync)

### Chats zusammenführen & aufteilen

Teile einen langen Chat an beliebiger Stelle oder führe Chats zusammen; der Verzweigungsverlauf bleibt konsistent.

<img alt="Chats zusammenführen und aufteilen" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/chat-merge-split/07-split-dialog-three-segments.png" width="720">

→ [Chats zusammenführen & aufteilen](https://luker.cups.moe/core/chat/merge-split)

### TTS — NPC-Dialogen die passende Stimme zuordnen

Wenn TTS aktiviert ist, können zitierte Zeilen einer Antwort mit der Stimme des jeweiligen Sprechers abgespielt werden. Ein Hintergrund-Durchgang ermittelt die Sprecherzuordnung — NPCs, die er entdeckt, erscheinen automatisch in der Stimmenzuordnung, und Namen, die du vorab hinzufügst, werden schon beim ersten Abspielen erkannt.

<img alt="Abspiel-Buttons für einzelne Zitate in einer Chat-Nachricht" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/tts-npc-attribution/03-inline-buttons-zoom.png" width="678">

→ [TTS — NPC-Dialogen die passende Stimme zuordnen](https://luker.cups.moe/extensions/tts/npc-attribution)

### Modell wechseln, Prompt-Setup behalten

In SillyTavern hängen API-Verbindungen und Chat-Completion-Presets zusammen, sodass ein Modellwechsel deine Prompt-Konfiguration mitzieht. Luker entkoppelt beides: Modell wechseln, ohne das Prompt-Setup neu aufzubauen; Preset wechseln, ohne die API-Schlüssel anzufassen.

→ [Preset-Entkopplung](https://luker.cups.moe/operations/architecture/preset-decoupling)

### Tab schließen — die Antwort wird weitergeschrieben

Die Generierung läuft auf dem Backend und wird per WebSocket an die UI gestreamt. Tab neu laden, Laptop zuklappen, WLAN verlieren — die Antwort wird auf dem Server weitergeschrieben und verbindet sich automatisch wieder mit deiner UI, sobald du zurück bist. Nichts geht verloren, nichts muss neu starten.

→ [Backend-Speicher & Lebenszyklus](https://luker.cups.moe/operations/architecture/backend-storage)

---

Eine lange Reihe kleiner Annehmlichkeiten rundet das Ganze ab — Gruppen für Presets und Prompts, in Charakterkarten eingebettete Personas und Presets, Rückgängig-Toasts, ein Trace für ausgelöste Weltinfo-Einträge, ein Live-Request-Inspector sowie Modelllisten direkt vom jeweiligen Anbieter. All das ist in der [Dokumentation](https://luker.cups.moe) beschrieben.

## Screenshots

<table>
  <tr>
    <td width="50%"><img alt="Workbench AI Assistant mit Diff und Rückgängig" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/workbench/02-ai-assistant.png"></td>
    <td width="50%"><img alt="Memory-Graph-Inspektor" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/memory-graph/memory-graph-view.png"></td>
  </tr>
  <tr>
    <td width="50%"><img alt="Orchestrator-Runtime-Trace in der Workbench" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/orchestrator/orch-runtime-trace.png"></td>
    <td width="50%"><img alt="CardApp-Studio-Arbeitsbereich" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/cardapp-studio/studio-overview.png"></td>
  </tr>
</table>

## Erste Schritte

- **Desktop (Node.js)** — `git clone https://github.com/funnycups/Luker.git && cd Luker && npm install && node server.js`. Erfordert Node.js 24 oder neuer. → [Schnellstart](https://luker.cups.moe/getting-started/quick-start)
- **Desktop-App** — lade den Installer oder das Archiv für deine Plattform von der [Releases](https://github.com/funnycups/Luker/releases)-Seite herunter und installiere ihn. → [Desktop-App-Anleitung](https://luker.cups.moe/getting-started/clients/desktop)
- **Android APK** — lade die neueste signierte APK von der [Releases](https://github.com/funnycups/Luker/releases)-Seite herunter und installiere sie. → [Android-App-Anleitung](https://luker.cups.moe/getting-started/clients/android)
- **iOS IPA** — lade die unsignierte IPA von der [Releases](https://github.com/funnycups/Luker/releases)-Seite herunter und signiere sie mit AltStore oder SideStore. → [iOS-App-Anleitung](https://luker.cups.moe/getting-started/clients/ios)
- **HarmonyOS HAP** — baue die unsignierte HAP aus dem Quellcode, signiere sie mit deinem Huawei-Entwicklerkonto und installiere sie. → [HarmonyOS-App-Anleitung](https://luker.cups.moe/getting-started/clients/harmonyos)
- **Docker** — `docker compose up` mit der Compose-Datei im Repository-Stammverzeichnis. → [Schnellstart](https://luker.cups.moe/getting-started/quick-start)

## Umstieg von SillyTavern?

Luker ist in beide Richtungen zu 100 % datenkompatibel mit SillyTavern. Kopiere einfach deinen `data/`-Ordner herüber — Karten, Weltinfos, Presets, Chats, Personas, Einstellungen. Globale Drittanbieter-Erweiterungen liegen außerhalb von `data/` in `public/scripts/extensions/third-party/` und müssen separat kopiert werden. Willst du zurück, kopierst du in die andere Richtung; Luker-eigene Daten (Memory Graphs, Orchestrator-Konfigurationen) liegen in separaten Zustandsdateien, die SillyTavern ignoriert. **Mach vor der Migration trotzdem ein Backup.**

→ [Migrationsanleitung](https://luker.cups.moe/getting-started/migration/from-sillytavern)

## Community & Feedback

- Fehlerberichte und Funktionswünsche: [GitHub Issues](https://github.com/funnycups/Luker/issues)
- Bitte lies die Dokumentation, bevor du ein Issue eröffnest: [luker.cups.moe](https://luker.cups.moe)

## Mitwirken

Pull Requests sind willkommen. Siehe [CONTRIBUTING.md](../CONTRIBUTING.md) und prüfe bitte zuerst bestehende Issues, bevor du ein neues eröffnest.

## Lizenz und Danksagungen

Lizenziert unter **AGPL-3.0**. Dieses Programm wird in der Hoffnung verteilt, dass es nützlich ist, aber OHNE JEGLICHE GEWÄHRLEISTUNG; Einzelheiten stehen in der [GNU Affero General Public License](../LICENSE).

- Baut auf **SillyTavern** von Cohee, RossAscends, Wolfsblvt und über 300 Mitwirkenden auf: <https://github.com/SillyTavern/SillyTavern>
- [TavernAI](https://github.com/TavernAI/TavernAI-v1) 1.2.8 von Humi (MIT-Lizenz)
- Teile von CncAnons TavernAITurbo-Mod werden mit Erlaubnis verwendet
- Visual Novel Mode inspiriert von [PepperTaco](https://github.com/peppertaco/Tavern/)
- Schriftart Noto Sans von Google (OFL-Lizenz)
- Lexer/Parser von [Chevrotain](https://github.com/chevrotain/chevrotain) (Apache-2.0)
- Icon-Theme von [Font Awesome](https://fontawesome.com) (Icons CC BY 4.0, Schriftarten SIL OFL 1.1, Code MIT)
- Standard-Charakterinhalte von @OtisAlejandro (Seraphina) und @kallmeflocc
- Docker-Anleitung von [@mrguymiah](https://github.com/mrguymiah) und [@Bronya-Rand](https://github.com/Bronya-Rand)
- kokoro-js-Bibliothek von [@hexgrad](https://github.com/hexgrad) (Apache-2.0)

## Top-Mitwirkende

[![Contributors](https://contrib.rocks/image?repo=funnycups/Luker)](https://github.com/funnycups/Luker/graphs/contributors)
