# Quick Start

::: tip From Installation to First Chat
Install Luker on a computer, phone, or server, connect an LLM service and save a **Connection Profile**, load a character card, and send your first message.
:::

::: quick

## Prerequisites {#quick-prerequisites}

Prepare one working LLM API key or a running local inference endpoint:

- **OpenAI**: create a key at [platform.openai.com](https://platform.openai.com)
- **Anthropic (Claude)**: create a key at [console.anthropic.com](https://console.anthropic.com)
- **Google AI Studio (Gemini)**: create a key at [aistudio.google.com](https://aistudio.google.com)
- **OpenRouter**: create a key at [openrouter.ai](https://openrouter.ai)

## Step 1: Install and Launch Luker {#quick-install}

Choose one of the installation paths below.

### Option A: Standalone App {#quick-option-app}

1. Open [Luker GitHub Releases](https://github.com/funnycups/Luker/releases/latest) and download the package for your device:
   - **Windows**: `.exe` installer
   - **macOS**: `.dmg` disk image
   - **Linux**: `.AppImage` or `.deb` package
   - **Android**: `Full` `.apk` package (bundles the local server on your phone)
2. Install and launch Luker. The Desktop app and Android `Full` edition open the chat interface directly.
3. For iPhone/iPad or HarmonyOS installation, follow [iOS](/getting-started/clients/ios) or [HarmonyOS](/getting-started/clients/harmonyos).

### Option B: npm CLI {#quick-option-npm}

1. Install **Node.js 24.0 or newer** from [nodejs.org](https://nodejs.org/).
2. Open a terminal:
   - **Windows**: press `Win + R`, type `powershell`, and press `Enter`.
   - **macOS**: press `Cmd + Space`, type `Terminal`, and press `Enter`.
   - **Linux**: open your desktop Terminal application.
3. Verify your Node.js version (output must be `v24.0.0` or higher):

   ```bash
   node -v
   ```

4. Install Luker globally:

   ```bash
   npm install -g @funnycups/luker
   ```

5. Start the Luker server:

   ```bash
   luker
   ```

6. Wait until the terminal prints `http://127.0.0.1:8000` (or port `8000`), then open `http://localhost:8000` in your browser.

### Option C: Docker {#quick-option-docker}

1. Install Docker from [docker.com](https://www.docker.com/products/docker-desktop/) and ensure Docker is running.
2. Open PowerShell (Windows: `Win + R` → `powershell` → `Enter`) or Terminal (macOS/Linux), create a data folder, and enter it:

   ```bash
   mkdir luker
   cd luker
   ```

3. Create a file named `docker-compose.yml` inside that folder with the following contents:

   ```yaml
   services:
     luker:
       image: ghcr.io/funnycups/luker:latest
       container_name: luker
       ports:
         - 127.0.0.1:8000:8000
       volumes:
         - ./plugins:/home/node/app/plugins
         - ./config:/home/node/app/config
         - ./data:/home/node/app/data
         - ./extensions:/home/node/app/public/scripts/extensions/third-party
       restart: unless-stopped
   ```

4. Start the container:

   ```bash
   docker compose up -d
   ```

5. Open `http://localhost:8000` in your browser.

## Step 2: Configure API and Save a Connection Profile {#quick-api}

1. Click **API Connections** in the top bar.
2. Set **API** to **Chat Completion**, then select your provider under **Chat Completion Source** (such as **OpenAI**, **Claude**, **Google AI Studio**, **OpenRouter**, or **Custom (OpenAI-compatible)**).
3. Paste your API key. If you use a custom or OpenAI-compatible endpoint, also enter its URL under **API Endpoint → Base URL**.
4. Click **Connect**, wait for the green connected status, and pick a model from the model dropdown.
5. Scroll down to **Connection Profile → Chat** and click **Create a new connection profile**.

![Saving a Connection Profile in API Connections](/images/connections/01-save-profile.png)

6. Enter a clear name such as `Main RP` in the dialog and confirm to save. Background plugins including Memory Graph, Orchestrator, AI Illustration, Search Tools, and TTS Attribution read models exclusively from saved profiles; see [Saving Connection Profiles](/core/connections#saving-connection-profiles).

![Creating a Connection Profile dialog with API, model, secret summary, and profile name](/images/connections/01b-create-profile-dialog.png)

## Step 3: Select or Import a Character Card {#quick-character}

1. Click **Character Management** in the top bar.
2. Click an existing character in the list to open a chat, or click **Import Character from File** and select a `.png` or `.json` character card file from your device.

![Character Management panel with character card fields and import actions](/images/character-cards/01-character-editor.png)

## Step 4: Send Your First Message {#quick-first-message}

1. Type a greeting in the message input box at the bottom of the screen.
2. Click **Send** or press `Enter`.

## Migrating Existing SillyTavern Data {#quick-migration}

- PC, Linux, Docker, or Termux-to-Termux moves: follow [Migrating from SillyTavern](/getting-started/migration/from-sillytavern).
- Termux SillyTavern to Android APK: follow [Migrating from Termux to the Luker APK](/getting-started/migration/from-termux).

## Verify {#quick-verify}

**API Connections** shows connected status, your saved profile name appears under **Connection Profile**, and the selected character replies in the chat window.

:::

::: full

Luker runs locally on a computer, phone, or server. Choose one installation method below and prepare a working LLM API such as OpenAI, Claude, Google Gemini, OpenRouter, or a local inference server.

## Standalone App

Run Luker inside a native app. Full editions bundle the local Luker server inside the app; mobile platforms also provide a Lite edition for connecting to an existing remote server.

| Platform | How to get it | Requirements |
| --- | --- | --- |
| Desktop (macOS, Windows, Linux) | [Desktop App](/getting-started/clients/desktop) | None |
| Android | [Android App](/getting-started/clients/android) | None |
| iOS | [Self-signed IPA](/getting-started/clients/ios) | A computer for the first AltStore or SideStore install |
| HarmonyOS | [Build from source](/getting-started/clients/harmonyos) | Node.js >= 24.0, DevEco Studio |

iPhone and iPad install Luker as a self-signed IPA outside the App Store.

### Full and Lite on Mobile

Android, iOS, and HarmonyOS each provide two editions:

- **Full** — bundles the local Luker server to run standalone on the device and connect to remote Luker servers.
- **Lite** — omits the local server for a smaller package and connects exclusively to an existing remote Luker server. Lite uses a separate app identifier and installs alongside Full on the same device.

Desktop apps always include the local server.

## Docker

Pre-built Docker images provide an isolated server deployment. Requires Docker.

### 1. Create `docker-compose.yml`

Create `docker-compose.yml` in the directory where you want to store data:

```yaml
services:
  luker:
    image: ghcr.io/funnycups/luker:latest
    container_name: luker
    ports:
      - 127.0.0.1:8000:8000
    volumes:
      - ./plugins:/home/node/app/plugins
      - ./config:/home/node/app/config
      - ./data:/home/node/app/data
      - ./extensions:/home/node/app/public/scripts/extensions/third-party
    restart: unless-stopped
```

### 2. Start the Container

```bash
docker compose up -d
```

::: warning Port Binding and Security
The default configuration binds `127.0.0.1:8000` for local-only access. Before changing `127.0.0.1:8000:8000` to `0.0.0.0:8000:8000` for remote access, enable:

- **Reverse Proxy + HTTPS**: place Luker behind a reverse proxy such as Nginx with HTTPS enabled.
- **Authentication**: enable Basic Auth (`basicAuthMode: true`) or multi-user accounts (`enableUserAccounts: true`). See [Configuration](/getting-started/deployment/configuration#authentication-and-multi-user).
:::

### 3. Update the Image

```bash
docker compose pull
docker compose up -d
```

## npm

Install Luker as a global CLI command. Requires Node.js >= 24.0.

### 1. Install

```bash
npm install -g @funnycups/luker
```

To install a pre-release or rolling development build, append a channel tag:

```bash
# Release candidate
npm install -g @funnycups/luker@rc

# Rolling development build from the release branch
npm install -g @funnycups/luker@dev
```

::: tip SQLite Storage Engine
npm 11 skips native addon install scripts by default. To use the SQLite storage engine, pass `--allow-scripts=better-sqlite3` when installing:

```bash
npm install -g --allow-scripts=better-sqlite3 @funnycups/luker
```
:::

### 2. Start the Server

```bash
luker
```

### 3. Data Directory

The `luker` command stores configuration, user data, server plugins, backups, and global third-party extensions under a single application data directory:

| Platform | Location |
| --- | --- |
| macOS | `~/Library/Application Support/Luker` |
| Windows | `%LOCALAPPDATA%\Luker\Data` |
| Linux | `~/.local/share/Luker` |

### 4. Update

When a new release is available, confirm the in-app update prompt to install the target version, then restart the `luker` process. You can also update from the command line:

```bash
npm install -g @funnycups/luker
```

## Git Clone

Manage and update the source repository directly. Requires Node.js >= 24.0 and Git.

### 1. Clone the Repository

```bash
git clone https://github.com/funnycups/Luker.git
cd Luker
```

### 2. Install Dependencies

```bash
npm install
```

### 3. Start the Server

```bash
node server.js
```

You can also run the startup script, which installs dependencies and launches the server:

```bash
bash start.sh
```

::: tip Alternative Runtimes
Luker also launches with Deno or Bun:

```bash
# Deno
npm run start:deno

# Bun
npm run start:bun
```
:::

### 4. Update

```bash
git pull
npm install
```

## Initial Setup

### Access Luker

Once the server starts, open your browser and navigate to:

```text
http://localhost:8000
```

::: tip Standalone App Users
The Desktop app and Full mobile editions open the interface directly on launch. Lite mobile editions prompt for a remote Luker server address on first launch.
:::

### Configure API Connection and Save a Profile

1. Open **API Connections** in the top bar.
2. Select **Chat Completion** or **Text Completion**, then choose your provider.
3. Enter your API key and optional **API Endpoint → Base URL**, click **Connect**, and select a model.
4. Scroll to **Connection Profile → Chat**, click **Create a new connection profile**, enter a name, and save.

Saving a **Connection Profile** makes that model selectable in background plugins including Memory Graph, Orchestrator, AI Illustration, TTS NPC Dialogue Attribution, Search Tools, and Workbench. See [Saving Connection Profiles](/core/connections#saving-connection-profiles).

### Select or Import a Character Card

Open **Character Management** in the top bar:

- Select a character from the character list to open a chat.
- Click **Import Character from File** to import a `.png` or `.json` character card.

See [Character Cards](/core/characters/cards) for card fields, lorebook embedding, and export options.

### Send Your First Message

Type a message in the composer at the bottom of the chat window and press **Send** or `Enter`.

## Migrating from SillyTavern

Luker reads SillyTavern data directly. Copy the `data/` directory into Luker to migrate, and copy it back to switch back to SillyTavern at any time.

::: warning Back Up Before Migrating
Create a backup copy of your SillyTavern `data/` directory before starting migration.
:::

- Server, desktop, Docker, or Termux-to-Termux moves: [Migrating from SillyTavern](/getting-started/migration/from-sillytavern)
- Termux SillyTavern to Android APK: [Migrating from Termux to the Luker APK](/getting-started/migration/from-termux)

## Next Steps

- [API Connections](/core/connections) — configure LLM services and save Connection Profiles
- [Character Cards](/core/characters/cards) — import, edit, and organize character cards
- [Migrating from SillyTavern](/getting-started/migration/from-sillytavern) — bring over existing SillyTavern data
- [User Settings & Interface](/core/settings/user-settings) — customize appearance, backups, sync, and storage tools

:::
