<a name="readme-top"></a>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/hero-dark.png">
  <img alt="Luker — платформа для ролевого общения нового поколения" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/hero-light.png">
</picture>

<div align="center">

[English](readme.md) | [Deutsch](readme-de_de.md) | [简体中文](readme-zh_cn.md) | [繁體中文](readme-zh_tw.md) | [日本語](readme-ja_jp.md) | **Русский** | [한국어](readme-ko_kr.md)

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

Luker — платформа для ролевого общения нового поколения.

- **Долговременная память на графе знаний** — автоматически превращает сюжет в связный граф с LLM- и RAG-припоминанием, сохраняя целостность длинных историй и отношений
- **Мультиагентная режиссура сцен** — от фиксированных конвейеров до команды режиссёров во главе с ведущим автором: разведка контекста, планирование сцен, рецензирование и загрузка Skills по требованию
- **AI-нативный Workbench и экосистема MCP** — встроенный AI Assistant плюс автономный CLI и MCP-сервер для внешних кодинг-агентов: диагностика запросов и редактирование активов на естественном языке с построчными diff и безопасным Undo после перезагрузки
- **Интерактивные CardApp и мультимодальное погружение** — встраиваемые интерактивные приложения внутри карточек персонажей в сочетании с двухслойным автоиллюстрированием, глобальным архивом персонажей и многоголосым TTS с атрибуцией реплик NPC
- **Нативные приложения и гибкое развёртывание** — автономные десктопные и мобильные приложения со встроенным сервером, а также самостоятельный хостинг через npm, Docker и Node.js; фоновая генерация с автопереподключением, синхронизация по LAN и зашифрованному S3 и полная совместимость с SillyTavern

## Что такое Luker

Luker — это среда, созданная специально для ролевой игры с большими языковыми моделями. В комплекте — адаптивная тема **Lens**, единый **Workbench** (`Alt+W`) со встроенным **AI Assistant**, долговременная память на основе графа, мультиагентный оркестратор сцен с библиотекой переиспользуемых навыков и живой панелью выполнения, **CardApp Studio**, студия генерации изображений с автоматическим иллюстрированием, синхронизация по LAN и зашифрованному S3, а также нативные десктопные и мобильные приложения с локальным бэкендом — всё в одной установке, без сторонних расширений.

Luker построен на базе [SillyTavern](https://github.com/SillyTavern/SillyTavern) и сохраняет с ним **100% совместимость данных**. Карточки персонажей, информация о мире, пресеты и чаты переносятся в обе стороны без каких-либо затрат на миграцию.

## Ключевые возможности

### Workbench — настройка, диагностика и управление в одном окне

Откройте **Workbench** (`Alt+W`, кнопку в верхней панели или меню волшебной палочки), чтобы переключаться между режимом **Easy** (готовые стартовые профили и проверки состояния в один клик) и режимом **Expert** (разбивка токенов промпта, локальные диагностические подсказки, централизованное управление API и пресетами, снимки конфигурации, откат изменений после перезагрузки и встроенные рабочие области для Memory Graph, оркестратора и генерации изображений).

<img alt="Обзор Workbench с разбивкой токенов промпта, подсказками и рабочими областями" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/workbench/01-overview.png" width="720">

→ [Документация Workbench](https://luker.cups.moe/advanced/workbench/)

### AI Assistant — диагностика запусков и редактирование любых настроек в диалоге

Встроенный в **Workbench** и доступный по кнопке **AI** на панелях карточек персонажей, книг мира, пресетов и панели выполнения, **AI Assistant** проверяет последние сырые запросы, логи фронтенда и сервера, симуляции сборки промпта и текущее состояние интерфейса. В том же диалоге он редактирует карточки персонажей, книги мира, пресеты чат-комплита, регулярные выражения, Memory Graph, профили оркестратора и Skills — с раскрываемыми построчными diff и безопасным **Undo**, работающим даже после перезагрузки страницы.

![Демонстрация AI Assistant](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/ai-assistant-demo.gif)

→ [Документация AI Assistant](https://luker.cups.moe/advanced/workbench/ai-assistant)

### CLI и MCP — подключение внешних ИИ-агентов к работающему серверу

Лёгкий автономный пакет `@funnycups/luker-cli` не требует серверных зависимостей и устанавливается через `npm i -g @funnycups/luker-cli` или запускается напрямую через `npx -y @funnycups/luker-cli`. `luker-cli` и встроенный stdio MCP-сервер (`luker-cli mcp`) подключаются напрямую к запущенному серверу Luker, используя ту же серверную виртуальную файловую систему, мост к странице браузера и транзакционный трёхсторонний **Undo**, что и встроенный **AI Assistant**. Внешние среды запуска ИИ-агентов, такие как Claude Code, Codex и OpenCode, а также любые MCP-клиенты работают с правами вашей текущей учётной записи: читают и редактируют карточки персонажей, книги мира, пресеты, Memory Graph и состояние чата, выполняют серверный поиск в песочнице и двустороннюю синхронизацию файлов, а также анализируют логи запросов и метрики производительности.

В локальном однопользовательском режиме loopback-рукопожатие CSRF выполняется автоматически; удалённые и многопользовательские развёртывания поддерживают стандартную авторизацию устройств в браузере по RFC 8628 — `luker-cli auth login` и сторонние клиенты запрашивают подтверждение в один клик на странице браузера для выпуска персональных токенов доступа с независимым жизненным циклом, при этом доступно и ручное управление в настройках учётной записи. Серверные логи и диагностика производительности бэкенда остаются строго привилегией администраторов. Установить навык для harness-сред можно командой `luker-cli skill install` или `npx skills add funnycups/Luker`, а `luker-cli mcp print-config` выводит готовый фрагмент конфигурации `mcpServers` для вашего клиента.

→ [Документация CLI и MCP](https://luker.cups.moe/advanced/workbench/cli-and-mcp)

### Memory Graph — персонажи действительно помнят

Долговременная память на основе графа знаний. Содержимое чата превращается в типизированные узлы (персонажи, локации, события, сюжетные линии), связанные между собой. Перед ответом LLM- или RAG-припоминание идёт по графу и подставляет в контекст самые релевантные воспоминания — когда герой возвращается в прежнее место, точно всплывают давние персонажи и детали.

![Демонстрация Memory Graph](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/memory-graph-demo.gif)

→ [Документация Memory Graph](https://luker.cups.moe/advanced/memory-graph)

### Мультиагентный оркестратор — от фиксированных конвейеров до команды режиссёров

Настраиваемая команда агентов сначала исследует контекст, планирует сцену или напрямую пишет текст: разведчики проверяют лор и открытые сюжетные нити, планировщики выстраивают сцену, критики проверяют голос и связность. Ход работы стримится в плавающую **Run Panel**, а полная трассировка сохраняется в **Workbench → Orchestration**. Доступны режимы **Pipeline (Spec)**, **Single Assistant**, **Dispatch (Agenda)**, **Research Loop** и **Director Team**.

![Демонстрация мультиагентного оркестратора](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/orchestrator-demo.gif)

→ [Документация мультиагентного оркестратора](https://luker.cups.moe/advanced/orchestrator/)

### Skills — переиспользуемые наборы знаний по мере необходимости

Переиспользуемые наборы знаний, которые агент читает по мере необходимости: правила письма, речевые конвенции, чек-листы против штампов. Формат совместим с Anthropic Claude Skills. Профиль Director по умолчанию и Workbench AI Assistant поставляются со встроенными навыками, а ещё навыки можно передавать вместе с карточкой персонажа или пресетом.

<img alt="Менеджер навыков с установленными и встроенными навыками" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/skills/manager-installed-tab.png" width="720">

→ [Документация Skills](https://luker.cups.moe/advanced/skills/)

### CardApp Studio — создание интерактивных карточек персонажей

Обычные карточки персонажей и книги мира редактируются напрямую в **Workbench → AI Assistant**, а для разработки интерактивных **CardApp**, встроенных в карточки, открывается **CardApp Studio** — полноценная IDE с редактором CodeMirror 6, панелью ИИ-ассистента, деревом файлов, живым предпросмотром, историей коммитов Git и построчным подтверждением diff.

![Демонстрация CardApp Studio](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/cardapp-studio-demo.gif)

→ [Обзор CardApp](https://luker.cups.moe/advanced/cardapp/) · [CardApp Studio](https://luker.cups.moe/advanced/cardapp/studio)

### Генерация изображений и студия — диалоговое создание иллюстраций

Автоматически создавайте иллюстрации сцен во время ролевой игры или дорабатывайте изображения в **Workbench → Image Studio** с референсами, многошаговыми правками и общим **Character Archive** для сохранения внешности персонажей между сценами.

<img alt="Image Studio внутри Workbench" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/image-generation/03-workbench-studio-gallery.png" width="720">

→ [Документация по генерации изображений](https://luker.cups.moe/extensions/image-generation)

### Тема Lens и типографика чтения — создано для длинных сессий

В Luker встроена тема **Lens** с палитрами **Night**, **Mist**, **Ink**, **Paper** и **Auto**, настройками типографики чтения по ролям, живым предпросмотром и синхронизируемой библиотекой локальных и онлайн-шрифтов.

<img alt="Настройки темы Lens и типографики чтения" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/themes/01-theme-picker.png" width="720">

→ [Документация по темам](https://luker.cups.moe/core/settings/themes)

### Нативное приложение для Android — вся платформа в вашем телефоне

Бэкенд Luker работает *внутри* приложения для Android. Установите APK, откройте его — и получите полноценный сервер вместе с интерфейсом на одном устройстве: без Termux, без ручной установки Node, без проброса портов. На экране первого запуска доступен импорт резервной копии ZIP.

![Демонстрация Android APK](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/android-apk-demo.gif)

→ [Руководство по приложению для Android](https://luker.cups.moe/getting-started/clients/android)

### Нативное приложение для HarmonyOS — вся платформа в вашем устройстве

Бэкенд Luker также работает *внутри* приложения для HarmonyOS. Соберите HAP из исходного кода с помощью DevEco Studio, подпишите его своим аккаунтом разработчика Huawei и установите — полноценный сервер вместе с интерфейсом работает на одном устройстве.

![Демонстрация HarmonyOS](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/harmonyos-demo.gif)

→ [Руководство по приложению для HarmonyOS](https://luker.cups.moe/getting-started/clients/harmonyos)

### Нативное приложение для iOS — вся платформа на iPhone и iPad

Бэкенд Luker также работает *внутри* приложения для iOS. Установите неподписанную IPA, подпишите её своим Apple ID через AltStore или SideStore — и полноценный сервер вместе с интерфейсом заработает на одном устройстве.

![Демонстрация iOS](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/ios-demo.gif)

→ [Руководство по приложению для iOS](https://luker.cups.moe/getting-started/clients/ios)

### Нативное приложение для десктопа — Windows, macOS и Linux

Бэкенд Luker также работает *внутри* упакованного десктопного приложения. Скачайте установщик или архив для своей платформы со страницы Releases и откройте — полноценный сервер вместе с интерфейсом заработает в нативном окне.

![Демонстрация десктопного приложения](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/desktop-app-demo.gif)

→ [Руководство по приложению для десктопа](https://luker.cups.moe/getting-started/clients/desktop)

### Поисковые инструменты — персонажи умеют искать в сети

Дайте LLM-писателю инструмент живого веб-поиска (DuckDuckGo, SearXNG, Brave) или запустите поискового агента перед генерацией, который запишет результаты в информацию о мире ещё до начала ответа. В основе — настоящие поисковые системы.

→ [Документация по поисковым инструментам](https://luker.cups.moe/extensions/search-tools)

### Синхронизация по LAN и S3

Свяжите два экземпляра Luker в одной локальной сети или синхронизируйте данные через зашифрованное S3-совместимое объектное хранилище. Чаты, карточки, книги мира и настройки остаются синхронными между компьютером и мобильными устройствами.

→ [Обзор синхронизации](https://luker.cups.moe/operations/sync/) · [LAN Sync](https://luker.cups.moe/operations/sync/lan-sync) · [S3 Sync](https://luker.cups.moe/operations/sync/s3-sync)

### Объединение и разделение чатов

Разделите длинный чат в любой реплике или объедините чаты — история ветвлений остаётся согласованной.

<img alt="Объединение и разделение чатов" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/chat-merge-split/07-split-dialog-three-segments.png" width="720">

→ [Объединение и разделение чатов](https://luker.cups.moe/core/chat/merge-split)

### Атрибуция реплик NPC в TTS

Когда TTS включён, реплики в кавычках могут звучать голосом своего персонажа. Фоновый проход определяет, кому принадлежит реплика: обнаруженные NPC автоматически попадают в карту голосов, а заранее добавленные имена распознаются уже при первом воспроизведении.

<img alt="Кнопки воспроизведения у реплик в сообщении чата" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/tts-npc-attribution/03-inline-buttons-zoom.png" width="678">

→ [Атрибуция реплик NPC в TTS](https://luker.cups.moe/extensions/tts/npc-attribution)

### Меняйте модель, сохраняя настройку промптов

В SillyTavern API-подключения и пресеты чат-комплита связаны между собой, поэтому переключение на другую модель тянет за собой всю конфигурацию промптов. Luker развязывает эти две вещи: меняйте модель, не пересобирая промпты, и меняйте пресет, не трогая API-ключи.

→ [Развязка пресетов](https://luker.cups.moe/operations/architecture/preset-decoupling)

### Закройте вкладку — ответ продолжит писаться

Генерация выполняется на бэкенде и стримится в интерфейс по WebSocket. Перезагрузите вкладку, закройте крышку ноутбука, потеряйте Wi-Fi — ответ продолжит писаться на сервере и подключится к вашему интерфейсу, как только вы вернётесь. Ничего не теряется и не перезапускается.

→ [Хранение на бэкенде и жизненный цикл](https://luker.cups.moe/operations/architecture/backend-storage)

---

Завершает картину набор повседневных удобств — группировка пресетов и промптов, персоны и пресеты, встраиваемые в карточки персонажей, уведомления с отменой, трассировка срабатывания записей книг мира, живой Request Inspector и списки моделей напрямую от каждого провайдера. Всё это описано в [документации](https://luker.cups.moe).

## Скриншоты

<table>
  <tr>
    <td width="50%"><img alt="Workbench AI Assistant с построчным diff и Undo" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/workbench/02-ai-assistant.png"></td>
    <td width="50%"><img alt="Инспектор Memory Graph" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/memory-graph/memory-graph-view.png"></td>
  </tr>
  <tr>
    <td width="50%"><img alt="Трассировка выполнения оркестратора в Workbench" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/orchestrator/orch-runtime-trace.png"></td>
    <td width="50%"><img alt="Рабочее пространство CardApp Studio" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/cardapp-studio/studio-overview.png"></td>
  </tr>
</table>

## Начало работы

- **Десктоп (Node.js)** — `git clone https://github.com/funnycups/Luker.git && cd Luker && npm install && node server.js`. Требуется Node.js 24 или новее. → [Быстрый старт](https://luker.cups.moe/getting-started/quick-start)
- **Десктоп-приложение** — скачайте установщик или архив для своей платформы со страницы [Releases](https://github.com/funnycups/Luker/releases) и установите. → [Руководство по приложению для десктопа](https://luker.cups.moe/getting-started/clients/desktop)
- **Android APK** — скачайте последний подписанный APK со страницы [Releases](https://github.com/funnycups/Luker/releases) и установите. → [Руководство по приложению для Android](https://luker.cups.moe/getting-started/clients/android)
- **iOS IPA** — скачайте неподписанную IPA со страницы [Releases](https://github.com/funnycups/Luker/releases) и подпишите её через AltStore или SideStore. → [Руководство по приложению для iOS](https://luker.cups.moe/getting-started/clients/ios)
- **HarmonyOS HAP** — соберите неподписанный HAP из исходного кода, подпишите его своим аккаунтом разработчика Huawei и установите. → [Руководство по приложению для HarmonyOS](https://luker.cups.moe/getting-started/clients/harmonyos)
- **Docker** — `docker compose up` с использованием compose-файла в корне репозитория. → [Быстрый старт](https://luker.cups.moe/getting-started/quick-start)

## Переходите из SillyTavern?

Luker на 100% совместим с SillyTavern по данным в обе стороны. Скопируйте папку `data/` целиком — карточки, информацию о мире, пресеты, чаты, персоны и настройки. Глобальные сторонние расширения хранятся вне `data/`, в `public/scripts/extensions/third-party/`, поэтому их нужно скопировать отдельно. Если решите вернуться, скопируйте всё обратно; эксклюзивные данные Luker (графы памяти, конфигурации оркестратора) лежат в отдельных файлах состояния, которые SillyTavern игнорирует. **В любом случае сделайте резервную копию перед миграцией.**

→ [Руководство по миграции](https://luker.cups.moe/getting-started/migration/from-sillytavern)

## Сообщество и обратная связь

- Сообщения об ошибках и предложения функций: [GitHub Issues](https://github.com/funnycups/Luker/issues)
- Перед открытием issue ознакомьтесь с документацией: [luker.cups.moe](https://luker.cups.moe)

## Участие в разработке

Pull request приветствуются. См. [CONTRIBUTING.md](../CONTRIBUTING.md) и, пожалуйста, проверьте существующие issues перед созданием нового.

## Лицензия и благодарности

Лицензировано под **AGPL-3.0**. Программа распространяется в надежде, что она будет полезной, но БЕЗ КАКИХ-ЛИБО ГАРАНТИЙ; подробности см. в [GNU Affero General Public License](../LICENSE).

- Построено на **SillyTavern** от Cohee, RossAscends, Wolfsblvt и более 300 участников: <https://github.com/SillyTavern/SillyTavern>
- [TavernAI](https://github.com/TavernAI/TavernAI-v1) 1.2.8 от Humi (лицензия MIT)
- Части мода TavernAITurbo от CncAnon использованы с разрешения
- Visual Novel Mode вдохновлён [PepperTaco](https://github.com/peppertaco/Tavern/)
- Шрифт Noto Sans от Google (лицензия OFL)
- Лексер/парсер от [Chevrotain](https://github.com/chevrotain/chevrotain) (Apache-2.0)
- Тема иконок от [Font Awesome](https://fontawesome.com) (иконки CC BY 4.0, шрифты SIL OFL 1.1, код MIT)
- Контент персонажей по умолчанию от @OtisAlejandro (Seraphina) и @kallmeflocc
- Руководство по Docker от [@mrguymiah](https://github.com/mrguymiah) и [@Bronya-Rand](https://github.com/Bronya-Rand)
- Библиотека kokoro-js от [@hexgrad](https://github.com/hexgrad) (Apache-2.0)

## Основные участники

[![Contributors](https://contrib.rocks/image?repo=funnycups/Luker)](https://github.com/funnycups/Luker/graphs/contributors)
