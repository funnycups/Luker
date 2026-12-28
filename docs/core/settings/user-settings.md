# User Settings & Interface

::: tip What User Settings & Interface Controls Do
Configure themes, reading typography, chat display, backgrounds, input behavior, background notifications, diagnostics, and backups in one categorized panel with instant search, alongside the in-chat **Current chat tools** panel.
:::

::: quick

## Step 1: Open User Settings and Search Any Option {#quick-search}

1. Click **User Settings** in the top bar.
2. Browse the left category tabs (**Appearance & Reading**, **Chat & Input**, **Notifications & Runtime**, **Characters & Lorebooks**, **Advanced & Compatibility**), or type a keyword such as `Enter` into **Search Settings** to filter across all categories and expand matching collapsed sections automatically.
3. Clear **Search Settings** to return to the previous category view.

![User Settings overview showing task categories, header utilities, and settings search](/images/user-settings/01-user-settings-overview.png)

## Step 2: Adjust Chat Layout and Sending Behavior {#quick-layout}

1. Under **Appearance & Reading → Layout & Display**, choose a **Chat Style** (**Flat**, **Bubbles**, or **Document**), pick an **Avatar Style**, and drag **Font Scale** or **Chat Width** to taste.
2. Switch to **Chat & Input → Sending & Input** and set **Send on Enter** to **Disabled**, **Automatic (PC)**, or **Enabled**.
3. Keep **Expand input bar on long drafts** checked so multi-line drafts expand into a full-width row automatically.

## Step 3: Set a Chat Background {#quick-backgrounds}

1. Click **Change Background Image** in the top bar.
2. Select the **Global** tab (applies across chats) or the **Chat** tab (current chat only).
3. Click **Add Background** to upload an image or video, click its thumbnail to apply it, and select a **Background Fitting** mode such as **Cover** or **Contain**.

## Step 4: Use In-Chat Tools, Immersive Mode, and Full Backups {#quick-tools}

1. **Search, batch-hide, batch-delete, or insert messages**: click the chat options menu beside the message input box, select **Current chat tools**, type a keyword to jump with **Previous match** / **Next match**, or mark messages with **Select all** before clicking **Hide message** or **Delete message**.
2. **Enter fullscreen reading**: open **User Settings** and click **Enter immersive mode** in the header. Press `Esc` or click the on-screen exit control to return.
3. **Download a full ZIP backup**: open **User Settings → Account → Backup**, click **Select all**, and click **Download backup**.

## Verify {#quick-verify}

Changes to layout, background, and sending behavior apply immediately in the active chat and persist after reloading the page.

:::

::: full

## Layout, Categories, and Search

Open **User Settings** from the top bar. The header displays the Luker version, the matching SillyTavern compatibility version, **UI Language**, update controls, account and diagnostic actions, and **Search Settings**.

![User Settings overview showing task categories, header utilities, and settings search](/images/user-settings/01-user-settings-overview.png)

Settings are grouped into task-oriented categories:

- **Appearance & Reading** — UI themes, palettes, reading typography, layout, display options, and collapsed **More Appearance Options**, **Theme Colors, Effects & CSS**, and desktop **Movable UI Panels** sections.
- **Chat & Input** — message sending, scrolling and swipes, streaming output, AI impersonation, message metadata badges, and a collapsed **More Chat & Automation Options** section.
- **Notifications & Runtime** — completion notifications, sounds, toast placement, app and background execution controls, and chat and storage maintenance.
- **Characters & Lorebooks** — card tag and lorebook import behavior, card prompt overrides, spoiler mode, and a collapsed **Character List & Avatars** section.
- **Advanced & Compatibility** — compatibility switches, simplified sampling sliders, experimental macro options, debugging tools, and a collapsed **AutoComplete & STscript** section.

Wide drawers show a vertical category sidebar alongside a single-column card pane; narrow drawers switch to a horizontally scrollable category strip. Each setting row shows a persistent description beneath its title. Controls specific to desktop, mobile viewports, hover pointers, or native apps appear in matching environments.

**Search Settings** matches setting titles, descriptions, dropdown option labels, keywords, and aliases across all categories, expanding collapsed matches temporarily. Clearing the search box restores the previous category and collapsed state; selecting a category tab exits search and opens that category.

## Appearance, Chat Display, and Themes

Under **User Settings → Appearance & Reading**:

- **Theme & Typography** — switch **UI Theme** (read-only built-in themes and custom copies), pick a **Theme palette** on multi-palette themes, and expand **Reading & Appearance** for per-theme interface font, reading font, and typography overrides.
- **Layout & Display** — configure **Chat Style** (**Flat**, **Bubbles**, **Document**), **Avatar Style** (**Circle**, **Square**, **Rounded**, **Rectangle**), **Hide Chat Avatars**, **Chat Width**, **Font Scale**, and **Reduced Motion**. **Chat Style** and **Avatar Style** remember per-theme overrides and provide reset buttons.
- **More Appearance Options** — configure **Media Style**, **No Blur Effect**, **Visual Novel Mode**, **Keep top bar in immersive mode**, **Avatar Hover Magnification**, and mobile **Compact Input Area**.
- **Theme Colors, Effects & CSS** — adjust theme color pickers, blur strength, text shadow width, and **Custom CSS** with **Create editable copy** and unified draft saving. See [Themes](/core/settings/themes).

## Backgrounds

Open **Change Background Image** from the top bar to manage chat backgrounds:

- Switch between **Global** backgrounds and **Chat** backgrounds generated in the current conversation.
- Click **Add Background** to upload images or videos, **New Folder** to group backgrounds, and **Auto-select** to pick a background from chat context.
- Filter by name, sort by name or date, adjust thumbnail zoom, and switch **Background Fitting** between **Classic**, **Cover**, **Contain**, **Stretch**, and **Center**.

## Chat, Input Bar, and Rendering

Under **User Settings → Chat & Input**:

- **Sending & Input**:
  - **Send on Enter** — choose **Disabled**, **Automatic (PC)**, or **Enabled**.
  - **Expand input bar on long drafts** — enabled by default. When a draft contains line breaks or wraps past one line, the text area expands onto its own full-width row above the action buttons until cleared.
  - **Send empty input to continue**, **Quick "Continue" button**, **Click to Edit**, and **Confirm message deletion**.

![Auto-expanding input bar in Lens Night palette](/images/user-settings/composer-expand-lens-night.gif)

![Auto-expanding input bar in Lens Mist palette](/images/user-settings/composer-expand-lens-mist.gif)

- **Reading, Scrolling & Swipes**:
  - **Auto-load Last Chat** and **Auto-scroll Chat**.
  - **Scroll to start of new messages** — scrolls to the top of each incoming reply or swipe.
  - **Swipes**, mobile **Swipe gestures**, and desktop **Arrow key swipes**.
- **Streaming Output** — toggle **Smooth Streaming** with speed control and **Streaming FPS**.
- **More Chat & Automation Options** — **Lazy-load Message Media** loads chat images and videos as they approach the viewport to keep long media-rich chats responsive.

## Chat Tools Panel

Open the chat options menu beside the message input and select **Current chat tools** to open an inline utility bar above the composer for the active chat:

- **Search & jump** — filter messages by keyword and step across results with **Previous match** and **Next match**.
- **Batch selection** — mark matched messages using **Select all**, **Invert selection**, and **Clear selection**.
- **Batch message actions** — run **Hide message**, **Unhide message**, **Delete message**, or toggle **Delete mode** on selected or active messages.
- **Direct insertion** — pick a role (**Assistant**, **User**, or **System**), type message text, enter an optional target index, and click **Insert above** or **Insert below**.

## Immersive Mode

Click **Enter immersive mode** in the **User Settings** header to hide interface chrome and enter fullscreen where supported. Exit from the same button, the on-screen exit control, `Esc`, or the Android back gesture. Luker restores your last immersive state on reload.

Enable **Appearance & Reading → More Appearance Options → Keep top bar in immersive mode** to keep top navigation accessible while in immersive mode.

## Logs, Request Inspector, and Diagnostics

Header actions in **User Settings** provide troubleshooting tools:

- **Logs** — opens the log viewer with **Server** (when permitted) and **Frontend** sources, time/entry filters, search, copy, clear, manual refresh, and auto-refresh. Server logs reside in memory until server restart. See [Logging](/operations/diagnostics/logging).
- **Request Inspector** — inspects the lifecycle, payloads, and token usage of generation, image, embedding, and rerank requests. See [Request Inspector](/operations/diagnostics/request-inspector).
- **Diagnostics** — opens the troubleshooting menu:
  - **Export Debug Logs** — downloads `luker-debug-<timestamp>.json` containing frontend logs, performance marks, device/viewport metadata, server logs, [Request Inspector](/operations/diagnostics/request-inspector) history, and runtime info (triggers native diagnostics export on Android and iOS apps).
  - **Download Performance Profile** and **Enable JS Self-Profiling (Experimental)** — shown in browsers supporting the JS Self-Profiling API.
  - **Frontend debug logs** — forwards all console levels to the browser console alongside the in-memory log buffer.
  - **Android debug recording** — Android app only; captures extra crash-report diagnostics after the next restart.
  - **Capture Memory Snapshot** and **Start Performance Recording** — available in Android and HarmonyOS apps for heap snapshots and traces.
  - **Capture Backend Memory Snapshot** — administrator-only backend memory capture.

## Backup, migration and storage {#backup-migration-and-storage}

Click **Account** in the **User Settings** header to open the unified **Account** window for backups, migration, sync, snapshots, storage, and (for administrators) user and server management:

- **Backup** and **Restore** — select categories under **Backup** or **Restore** via individual toggles or **Select all** / **Default**, click **Download backup** to export a ZIP archive, or restore an archive in **Incremental** or **Replace** mode (cross-storage-engine restores prompt for a temporary staging database connection). Administrators can also click **Backup Settings** in the **Backup** header to configure automatic backup retention and prune old backups; see [Admin Panel › Backup Settings](/getting-started/deployment/admin-panel#backup-settings).
- **Migrate** — performs a single-use LAN transfer to a new device from **User Settings → Account → Migrate**. For continuous multi-device sync, use [Sync](/operations/sync/) via [LAN Sync](/operations/sync/lan-sync) or [S3 Sync](/operations/sync/s3-sync).
- **Sync** — open **User Settings → Account → Sync**. See [Sync Overview](/operations/sync/).
- **Storage** — switch between **Server storage** ([Storage Inspector](/operations/sync/storage-inspector)) and **Browser Storage** (`localStorage`, `sessionStorage`, IndexedDB, and Cache Storage).
- **User management** — opens the [Admin Panel](/getting-started/deployment/admin-panel) (**Users** and **Server**, including visual `config.yaml` configuration, **Raw YAML**, **Backup Settings**, **Server Plugins**, and **Storage Backend**).
- **Data directory** — displayed under **Account → Storage → Server storage** in native apps running the local backend:
  - **Desktop** — click **Change** to move data to a writable folder or switch to an existing Luker data folder. See [Changing the Data Directory](/getting-started/clients/desktop#changing-the-data-directory).
  - **Android Full** — click **Change** to relocate data between shared storage folders and app private storage. See [Data Directory](/getting-started/clients/android#data-directory).
  - **iOS Full** — shows the shared folder in the system **Files** app with **Open in Files**. See [Data directory](/getting-started/clients/ios#data-directory).

## Background Generation, Notifications, and Native Apps

Under **User Settings → Notifications & Runtime**:

- **Background keep-alive on mobile** (under **App & Background Execution**) — maintains active AI requests when backgrounded:
  - **Android and HarmonyOS** — keeps both local and remote server requests active through the native shell.
  - **iOS** — uses silent mixable audio in the background; on iOS 16.2 and later, active generations also render a Lock Screen and Dynamic Island Live Activity with character name, elapsed time, character count, live preview, and final status.
  - **Mobile browsers** — offers **Picture-in-Picture** (floating status/stream window compatible with background audio; omitted on iPhone Home Screen web apps) or **Audio** (silent media session active during generation).
- **Generation Complete Notification** and **Notification Detail** (under **Notifications & Sounds**) — sends system progress, completion, and failure notifications while Luker is unfocused, choosing between **Status only** and **Include message content**.
- **Server Address** (and header **Endpoint**) — shown in Android, HarmonyOS, and iOS apps to switch between local service and remote `http://` or `https://` endpoints (Full) or configure the remote endpoint (Lite).
- **Open external links in the system browser** — shown in desktop, Android, and HarmonyOS apps; enabled by default, opening third-party links in-app when turned off.

## Related Pages

- [Admin Panel](/getting-started/deployment/admin-panel)
- [Themes](/core/settings/themes)
- [Chat Management](/core/chat/management)
- [Logging](/operations/diagnostics/logging)
- [Request Inspector](/operations/diagnostics/request-inspector)
- [Storage Inspector](/operations/sync/storage-inspector)
- [Sync Overview](/operations/sync/)

:::
