# Migrating from SillyTavern

::: tip Full Data Compatibility with SillyTavern
Luker reads SillyTavern character cards, chat logs, world info, presets, personas, API secrets, and third-party extensions directly; copy your data directory and migrate custom settings to switch over.
:::

::: info Scope
This guide covers PC, Linux, Docker, and **Termux SillyTavern → Termux Luker** where both installations share a filesystem. For **Termux SillyTavern → Luker APK** on Android, follow [Migrating from Termux to the Luker APK](/getting-started/migration/from-termux).
:::

::: quick

## Step 1: Stop SillyTavern and Back Up Data {#quick-backup}

1. Stop the running SillyTavern server (`Ctrl + C` in its window or stop its Docker container).
2. Make a backup copy of the `SillyTavern/data` folder using either your file manager (copy and paste the folder as `SillyTavern-data-backup`) or the terminal commands in Option B below.

## Step 2: Install Luker {#quick-install}

Install Luker via [Quick Start](/getting-started/quick-start) (Standalone App, npm CLI with Node.js 24+, Git Clone, or Docker) and note Luker's data directory:

- **Desktop App / npm CLI (`luker`)**:
  - Windows: `%LOCALAPPDATA%\Luker\Data\data`
  - macOS: `~/Library/Application Support/Luker/data`
  - Linux: `~/.local/share/Luker/data`
- **Git Clone**: `Luker/data`
- **Docker**: `./data` next to `docker-compose.yml`

## Step 3: Copy Data and Global Extensions {#quick-copy}

Choose **Option A** (graphical file manager, no command line required) or **Option B** (Terminal / PowerShell).

### Option A: Copy Using File Explorer or Finder {#quick-copy-gui}

- **Windows (File Explorer)**:
  1. Open File Explorer and navigate into your old `SillyTavern\data` folder.
  2. Press `Ctrl + A` to select every subfolder inside `data` (such as `default-user`), then press `Ctrl + C`.
  3. Open a second File Explorer window, click the address bar, paste Luker's data path (for example `%LOCALAPPDATA%\Luker\Data\data` or your `Luker\data` folder), and press `Enter`.
  4. Press `Ctrl + V` and choose to merge/replace existing files.
  5. Optional: repeat to copy everything inside `SillyTavern\public\scripts\extensions\third-party` into Luker's `extensions\third-party` (or `public\scripts\extensions\third-party` for Git Clone).
- **macOS (Finder)**:
  1. Open Finder, open your old `SillyTavern/data` folder, press `Cmd + A`, and press `Cmd + C`.
  2. Press `Cmd + Shift + G`, paste `~/Library/Application Support/Luker/data` (or your `Luker/data` path), and press `Enter`.
  3. Press `Cmd + V` to paste the copied folders into Luker's `data` directory.
  4. Optional: repeat for `SillyTavern/public/scripts/extensions/third-party`.

### Option B: Copy Using Terminal or PowerShell {#quick-copy-cli}

1. Open a terminal in the parent directory containing `SillyTavern/`:
   - **Windows**: press `Win + R`, type `powershell`, press `Enter`, then `cd` to the parent folder.
   - **macOS**: press `Cmd + Space`, type `Terminal`, press `Enter`, then `cd` to the parent folder.
   - **Linux / Termux**: open Terminal and `cd` to the parent folder.
2. Back up and copy user data plus global third-party extensions (replace `Luker/data` with your npm or custom `dataRoot` path if applicable):

   **macOS / Linux / Termux:**

   ```bash
   cp -r SillyTavern/data/ SillyTavern-data-backup/
   cp -r SillyTavern/data/* Luker/data/
   cp -r SillyTavern/public/scripts/extensions/third-party/* Luker/public/scripts/extensions/third-party/
   ```

   **Windows PowerShell:**

   ```powershell
   Copy-Item -Recurse -Path .\SillyTavern\data -Destination .\SillyTavern-data-backup
   Copy-Item -Recurse -Force -Path .\SillyTavern\data\* -Destination .\Luker\data\
   Copy-Item -Recurse -Force -Path .\SillyTavern\public\scripts\extensions\third-party\* -Destination .\Luker\public\scripts\extensions\third-party\
   ```

## Step 4: Carry Over Custom `config.yaml` Values {#quick-config}

1. Open `SillyTavern/config.yaml` and Luker's default `config.yaml` in a text editor.
2. Copy only settings you previously customized—such as `port`, `requestProxy`, `basicAuthMode`, `enableUserAccounts`, or `whitelist`—into Luker's `config.yaml` and save. You can also launch Luker first and configure them visually under **User Settings → Admin Panel → Server → Config** (see [Admin Panel](/getting-started/deployment/admin-panel#visual-config-center)).

## Step 5: Launch Luker {#quick-launch}

Open the Luker Desktop App, or start the server from your terminal and open `http://localhost:8000` in your browser:

```bash
# Git Clone install
cd Luker
node server.js

# npm global install
luker
```

## Verify {#quick-verify}

Open **Character Management**, **Worlds/Lorebooks**, the **Presets** drawer, and **API Connections** in Luker to confirm that your characters, chats, world info, presets, personas, and saved API keys appear intact.

:::

::: full

## Migration Steps

### 1. Back Up Your Existing Data

Create a backup of SillyTavern's `data/` directory before copying files:

```bash
cp -r SillyTavern/data/ SillyTavern-data-backup/
```

### 2. Install Luker

Install Luker using one of the methods in [Quick Start](/getting-started/quick-start).

### 3. Copy the Data Directory

Copy the contents of SillyTavern's `data/` directory into Luker's data root (`./data` by default):

```bash
cp -r SillyTavern/data/* Luker/data/
```

When `dataRoot` is customized in `config.yaml`, copy to that path instead.

### 4. Migrate the Configuration File

Start from Luker's default `config.yaml` and transfer your customized values from SillyTavern's `config.yaml` one by one.

### 5. Migrate Third-Party Extensions

Copy SillyTavern's global third-party extensions directory into Luker:

```bash
cp -r SillyTavern/public/scripts/extensions/third-party/* Luker/public/scripts/extensions/third-party/
```

### 6. Copy User Settings in Multi-User Mode

When multi-user mode (`enableUserAccounts: true`) is enabled, each account stores data under `data/<username>/`. The directory layout matches SillyTavern; copy all user subdirectories directly.

### 7. Start Luker

```bash
node server.js
```

On startup, Luker detects and loads the migrated data automatically.

## Data Compatibility

Luker reads SillyTavern data formats directly:

| Data Type | Compatibility | Notes |
| --- | --- | --- |
| Character Cards (PNG/JSON) | Compatible | Supports V1/V2 specifications |
| Chat Logs (.jsonl) | Compatible | Incremental sync endpoints remain compatible |
| World Info | Compatible | Entry format unchanged |
| Presets | Compatible | Connection parameters separated automatically on load |
| Personas | Compatible | — |
| Extension Settings | Compatible | Third-party extensions load via the same mechanism |
| Group Chats | Compatible | — |
| API Keys (secrets) | Compatible | `secrets.json` format unchanged |

## Luker State Files

During operation, Luker creates additional **state files** inside the data directory for Luker-only features:

- `.luker-state.<chat_id>.json` — stores chat state such as incremental sync integrity checksums.
- Character card state files — store card-bound presets, Memory Graph data, and editing sessions.
- Preset state files — store preset-associated world info and extension state.

Original SillyTavern data files stay unmodified. When moving data back to SillyTavern, ignore these state files; SillyTavern skips unrecognized files.

## Notes

1. **Node.js Version**: Luker requires Node.js >= 24.0. Verify your runtime version before migrating.
2. **Third-Party Extensions**: Luker loads global third-party extensions from `public/scripts/extensions/third-party/` using the same loader as SillyTavern.
3. **Configuration File**: SillyTavern's `config.yaml` format is compatible with Luker, while Luker adds configuration sections such as `sso` and `hostWhitelist`. Existing fields like `requestProxy` carry over directly. Start from Luker's default `config.yaml` and copy custom entries over, or adjust them in **Admin Panel → Server → Config** after launch; see [Admin Panel](/getting-started/deployment/admin-panel#visual-config-center) and [Configuration](/getting-started/deployment/configuration).
4. **Preset Decoupling**: Luker separates API connection parameters from chat completion presets during loading; migrated presets load and apply normally.
5. **Switching Back**: Because original SillyTavern data formats remain intact, you can move `data/` back to SillyTavern at any time. Data produced by Luker-exclusive features such as Memory Graph and Orchestrator is specific to Luker.
6. **Docker Deployment**: Mount your migrated `data/`, `config/`, `plugins/`, and `extensions/` directories as volumes following the `docker-compose.yml` template in [Quick Start](/getting-started/quick-start).

:::
