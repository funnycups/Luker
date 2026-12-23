# User Settings Additions

The **User Settings** drawer opens from the **User Settings** icon in the top bar. Its header displays the Luker version, the matching SillyTavern compatibility version, UI language, update controls, account and diagnostic actions, and **Search Settings**.

## Layout, categories and search

Settings are organized into task-oriented category panels:

- **Appearance & Reading** — UI themes, palettes, reading typography, layout, display options, and collapsed **More Appearance Options**, **Theme Colors, Effects & CSS**, and desktop **Movable UI Panels** sections.
- **Chat & Input** — message sending, scrolling and swipes, streaming output, AI impersonation, message metadata badges, and a collapsed **More Chat & Automation Options** section.
- **Notifications & Runtime** — completion notifications, sounds, toast placement, app and background execution controls, and chat and storage maintenance.
- **Characters & Lorebooks** — card tag and lorebook import behavior, card prompt overrides, spoiler mode, and a collapsed **Character List & Avatars** section.
- **Advanced & Compatibility** — compatibility switches, simplified sampling sliders, experimental macro options, debugging tools, and a collapsed **AutoComplete & STscript** section.

Wide drawers display a vertical category sidebar alongside a single-column card pane; narrow drawers switch to a horizontally scrollable category strip. Each setting row displays a persistent plain-language description under its title. Controls specific to desktop, mobile viewports, hover pointers, or native client apps appear only in supported environments.

**Search Settings** filters across all categories by setting title, description, dropdown option labels, keywords, and aliases. Matching items in inactive categories and collapsed sections expand during search; clearing the search box restores the previous category and collapsed state, while selecting a category tab exits search, restores collapsed sections, and switches to that category.

## Logs, request inspector and diagnostics

The drawer header provides troubleshooting controls:

- **Logs** — opens the log viewer. Select a source: **Server** when permitted to read server logs, or **Frontend**. You can filter by time range and maximum entries, search, copy, clear, refresh manually, and leave auto-refresh enabled. Server logs are held in memory and are cleared when the server restarts.
- **Inspector** — opens the [Request Inspector](/improvements/request-inspector): the lifecycle and token usage of every generation request, including image generation and embedding / rerank calls.
- **Diagnostics** — opens a menu of troubleshooting actions:
  - **Export Debug Logs** — downloads one bundled report for troubleshooting: `luker-debug-<timestamp>.json`, containing frontend logs, performance marks, device and viewport details, server logs, the [Request Inspector](/improvements/request-inspector) buffer, and runtime information. In the Android and iOS apps, this entry invokes the app's native diagnostics export instead.
  - **Download Performance Profile** — saves a profile snapshot from the browser's JS Self-Profiling API. Shown in browsers that support the JS Self-Profiling API.
  - **Enable JS Self-Profiling (Experimental)** — shown in browsers that support the JS Self-Profiling API. Starts the browser's JS Self-Profiling API as early as possible and keeps sampling until you turn it off. While the switch stays on, sampling continues after a profile download.
  - **Frontend debug logs** — lets all console levels reach the browser console. Console output is written to the in-memory buffer regardless of this switch.
  - **Android debug recording** — Android app only. Records extra diagnostics including console output, heap samples, render markers, and web view crashes into the native debug trail used by crash reports. It takes effect after the next app restart.
  - **Capture Memory Snapshot** and **Start Performance Recording** — available in the Android and HarmonyOS apps for both local and custom endpoints. The first saves a heap snapshot; the second starts a performance trace and turns into **Stop Performance Recording**, which saves the trace when stopped.
  - **Capture Backend Memory Snapshot** — available to administrators. Captures and downloads a memory snapshot of the backend.

The Logs viewer and the frontend log buffer are described in more detail under [Logging](/features/logging).

## Appearance and themes

Under **Appearance & Reading → Theme & Typography**, Luker provides read-only built-in theme hosting, a **Theme palette** selector row for multi-palette themes, and a collapsible **Reading & Appearance** panel for per-theme interface font, reading font, and reading typography overrides. **Chat Style** and **Avatar Style** under **Layout & Display** remember overrides per theme with one-click reset buttons, while **Theme Colors, Effects & CSS** groups theme colors, blur and text shadow effects, and **Custom CSS** with **Create editable copy** and unified draft saving. See [Themes](/features/themes) for details.

## Immersive mode

**Enter immersive mode** hides the interface chrome and goes fullscreen where the browser allows it. Exit from the same button, from the on-screen exit control, with `Esc`, or in the Android app with the back gesture. Luker remembers whether you were in immersive mode and restores it.

One related switch is located under **Appearance & Reading → More Appearance Options**:

- **Keep top bar in immersive mode** — keep the top navigation bar visible while immersive mode is on.

## Backup, migration and storage

The **Account** button in the top row opens a popup with the following Luker additions:

- **Backup & Restore** — a catalog-level backup manager. Choose which **Data Categories** to include: **Settings**, **API Keys / Secrets**, **Characters / Avatars**, **Chats / Groups**, **Lorebooks**, **Presets / UI Layout**, **Assets / Files**, **User Extensions**, **Global Extensions (Admin)**, and **Vector Indexes**. **Select All**, **Use Defaults** and **Clear** set the entire selection at once, and the selection applies to ZIP download, ZIP restore, and LAN migration.

  Then either **Download Backup ZIP**, or restore one with **Select ZIP** and **Restore Backup** in either **Incremental Update** mode to write files from the backup and keep everything else, or **Overwrite Update** mode to clear the selected categories first and then restore. If the ZIP comes from a server running a different storage engine, Luker detects the cross-mode restore and requests a temporary database connection through which it stages the restore.

- **LAN Migration** — a one-time transfer to a new device: **Create Migration Link** on the old device, then paste it into **Migrate from Link** on the new one. Migration links expire quickly and can be used only once. The selected restore mode also applies when importing from a migration link. For ongoing use across devices, use [Sync](/improvements/sync) through [LAN pairing](/improvements/lan-sync) or [encrypted S3 storage](/improvements/s3-sync).

- **Sync** — open **User Settings → Account → Backup & Restore → Sync → Open Sync**. The [Sync overview](/improvements/sync) covers automatic synchronization, categories, pending decisions, chat branches and Undo; the LAN and S3 guides above cover setup.

- **Storage Inspector** and **Browser Storage** — inspect server and browser storage. The [Storage Inspector](/features/storage-inspector) breaks down your server-side data directory by category with a quota bar and size-only entries for sensitive blobs; **Browser Storage** inspects this browser's `localStorage`, `sessionStorage`, IndexedDB and Cache Storage, and can delete individual keys, stores, databases and caches.

- **Data directory** — shown in native apps running the local backend, displaying where Luker keeps chats, backups, server configuration, plugins and extensions:

  - **Desktop** — **Change** moves data to another folder and restarts Luker, or switches to an existing Luker data folder; the folder must be writable and have enough free space. If it is unavailable at startup, Luker offers retry, another folder, or quit. See [Changing the Data Directory](/guide/desktop#changing-the-data-directory).
  - **Android Full** — when using the local service, **Change** moves data to another folder on internal shared storage, switches to an existing Luker data folder, or moves back to app private storage. See [Data Directory](/guide/android#data-directory).
  - **iOS Full** — when using the local service, displays the shared folder location in the system **Files** app and provides **Open in Files** to open it directly. See [Data directory](/guide/ios#data-directory).

## Background generation and notifications

These settings control generation when Luker moves to the background.

- **Background keep-alive on mobile** under **Notifications & Runtime → App & Background Execution** — maintains AI requests when the app or browser is in the background:

  - **Android and HarmonyOS** — asks the native shell to keep AI requests active in the background for both local and remote server connections.
  - **iOS** — keeps AI requests active in the background using silent audio that mixes alongside other audio playback. On iOS 16.2 and later, active generations also display a Live Activity on the Lock Screen and Dynamic Island showing the character name, elapsed time, character count, and a live preview, then show the completion, stopped, or failure status briefly before closing automatically.
  - **Mobile browsers** — opens a popup where you choose between **Picture-in-Picture** and **Audio**:
    - **Picture-in-Picture** — a small floating window stays on screen, shows the character, the generation status, and the streaming reply, and plays alongside other music playback. Tapping the window returns to Luker and closes it; while a generation is running, **Restore Picture-in-Picture** reopens it. Omitted on iPhone Home Screen web apps.
    - **Audio** — a silent media session that engages while an AI request or background task is running and disengages shortly after it finishes; other music or video apps pause while it runs.

  Browser mode selection is remembered. On desktop the row is hidden.

- **Generation Complete Notification** and **Notification Detail** under **Notifications & Runtime → Notifications & Sounds** — display system notifications while Luker is in the background. A progress notification appears when generation starts, then gives way to the result; a failed generation produces a failure notification as well. **Notification Detail** chooses between **Status only** and **Include message content**, so a notification can convey the reply content without switching back to the app. Notifications are suppressed when the page is focused.

## Server address

- **Server Address** under **Notifications & Runtime → App & Background Execution** and **Endpoint** in the top row appear in the **Android**, **HarmonyOS**, and **iOS** apps, and are hidden in browsers and the desktop app:
  - **Full** — switches between the built-in local service and a custom remote `http://` or `https://` Luker server.
  - **Lite** — enters, updates, or clears the saved remote Luker server address.

## External links

- **Open external links in the system browser** under **Notifications & Runtime → App & Background Execution** — shown in the desktop, Android and HarmonyOS apps, and enabled by default. When turned off, ordinary third-party links open inside the Luker window, and links that request a separate window open as an in-app floating window. In a browser the row is hidden; the iOS app always opens external links in the system browser.

## Input bar

- **Expand input bar on long drafts** — located under **Chat & Input → Sending & Input** and enabled by default. When a draft contains line breaks or exceeds the single-row input width, the text box expands onto its own full-width row above the action buttons and stays expanded after losing focus or shortening the text until the draft is cleared.

![Auto-expanding input bar in Lens Night palette](/images/user-settings/composer-expand-lens-night.gif)

![Auto-expanding input bar in Lens Mist palette](/images/user-settings/composer-expand-lens-mist.gif)

## Chat rendering

- **Scroll to start of new messages** under **Chat & Input → Reading, Scrolling & Swipes** — scrolls to the start of each new reply or swipe instead of the bottom.
- **Arrow key swipes** under **Chat & Input → Reading, Scrolling & Swipes** — enabled by default on desktop. When turned off, the left and right arrow keys leave the active reply unchanged.
- **Lazy-load Message Media** under **Chat & Input → More Chat & Automation Options** — enabled by default. Chat images and videos load only as they approach the viewport, keeping the rendering cost of media-heavy chats low. Extensions that need a specific element loaded immediately can opt out per element.

::: tip Related pages
[Themes](/features/themes) · [Logging](/features/logging) · [Request Inspector](/improvements/request-inspector) · [Storage Inspector](/features/storage-inspector) · [Sync](/improvements/sync) · [LAN Sync](/improvements/lan-sync) · [S3 Sync](/improvements/s3-sync) · [Other Features](/features/other-features)
:::
