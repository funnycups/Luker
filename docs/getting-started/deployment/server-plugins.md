# Server Plugins

::: tip What Server Plugins Do
Extend the Luker backend with trusted Node.js modules mounted under `/api/plugins/{plugin-id}/`, installable from Git URLs or local folders with automatic npm dependency installation.
:::

::: quick

## Step 1: Enable Server Plugins {#quick-enable}

1. Open **User Settings → Admin Panel → Server → Config → Extensions & Plugins → Server Plugins** (see [Admin Panel](/getting-started/deployment/admin-panel#visual-config-center)), turn on **Enable server plugins**, and click **Save**. When opening **Server Plugins** while disabled, the top warning banner also provides a **Configure** button that jumps straight to this switch.
   Headless or disk alternative: set `enableServerPlugins: true` in `config.yaml` and save:

```yaml
enableServerPlugins: true
```

2. Restart Luker so the backend enables the plugin loader.

## Step 2: Open Server Plugins and Install from Git {#quick-install}

1. Open **User Settings → Admin Panel → Server → Server Plugins**.

![Admin Panel with the Server Plugins tab open](/images/server-plugins/01-server-plugins-tab.png)

2. Paste a trusted plugin repository URL into **Git repository URL** and click **Install**.

![Git repository URL filled in](/images/server-plugins/02-repo-url-entered.png)

## Step 3: Install Plugin Dependencies and Restart {#quick-deps}

1. If the plugin declares npm packages, Luker displays a dependency prompt. Click **Install dependencies** and wait until the plugin row shows **Dependencies installed**.

![Prompt offering to install missing dependencies](/images/server-plugins/03-dependency-prompt.png)

![Plugin row after the dependencies are installed](/images/server-plugins/05-dependencies-installed.png)

2. Restart Luker (`Ctrl + C` then `luker` / `npm start`, `docker compose restart`, or quit and relaunch the Desktop App) so the newly installed plugin loads at startup.

## Step 4: Verify the Plugin Loaded {#quick-verify}

1. Check the server startup console for:

```text
[Plugin Loader] Loaded plugin: <Plugin Name> (<plugin-id>)
```

2. Open a terminal and test a route mounted under `/api/plugins/<plugin-id>/` (replace `<plugin-id>` and `<route>` with your plugin's endpoint):

```bash
curl http://localhost:8000/api/plugins/<plugin-id>/<route>
```

Confirm the server returns the expected plugin response.

:::

::: full

A server plugin is a Node.js module that runs inside the Luker server process. Unlike a frontend extension, which runs in the browser, a server plugin can read and write the server filesystem, use Node.js modules, and proxy external API requests. Its routes mount under `/api/plugins/{plugin-id}/`.

::: warning
Server plugins have no sandbox. A plugin runs with the same privileges as the Luker server, so install only plugins whose source you trust.
:::

## Enabling Server Plugins

Server plugins are off by default. Enable **Enable server plugins** under **User Settings → Admin Panel → Server → Config → Extensions & Plugins → Server Plugins** (see [Admin Panel](/getting-started/deployment/admin-panel#visual-config-center)), or click **Configure** in the disabled banner on the **Server Plugins** page. On headless installs, set it in `config.yaml`:

```yaml
enableServerPlugins: true
```

Restart Luker after changing the setting.

## Opening Server Plugins

This page is located in the Admin Panel and is available to administrators.

1. Open **User Settings**.
2. Select **Admin Panel**.
3. Switch to **Server** and select **Server Plugins**.

![Admin Panel with the Server Plugins tab open](/images/server-plugins/01-server-plugins-tab.png)

The tab lists every installed plugin with its directory, version, package metadata, and Git remote.

## Installing from a Git URL

Paste the repository address into the **Git repository URL** field and select **Install**.

![Git repository URL filled in](/images/server-plugins/02-repo-url-entered.png)

Luker clones the repository into the plugins directory and adds it to the list. New installs are picked up after the backend restarts.

## Installing Dependencies

When a plugin declares npm dependencies, Luker checks for them after the install and offers to install the missing ones.

![Prompt offering to install missing dependencies](/images/server-plugins/03-dependency-prompt.png)

Select **Install dependencies** to install them. Luker prefers the system `npm` on desktop and falls back to the built-in installer when `npm` is unavailable; Android uses the built-in installer, so no terminal is needed. Selecting **Cancel** leaves them uninstalled, and the plugin row then shows the missing count and an **Install dependencies** button.

![Plugin row with missing dependencies and the install button](/images/server-plugins/04-dependencies-missing.png)

A plugin row shows the **Install dependencies** button only when the plugin declares dependencies that are not yet installed. Once the dependencies are present, the row shows **Dependencies installed** and hides the button. A plugin that declares no dependencies shows no dependency status or button.

![Plugin row after the dependencies are installed](/images/server-plugins/05-dependencies-installed.png)

## Restarting the Backend

A plugin loads at startup. After installing or updating one, restart Luker to load it. The console logs each plugin it loads:

```
[Plugin Loader] Loaded plugin: My Plugin (my-plugin)
```

## Verifying the Plugin Route

Server plugin routes mount under `/api/plugins/{plugin-id}/`. Request one of a plugin's routes to confirm it loaded. For a plugin with an id of `hello-world` and a `GET /hello` route:

```bash
curl http://localhost:8000/api/plugins/hello-world/hello
```

A JSON response confirms the plugin is running.

## Manual Installation

You can also drop a plugin file or directory directly into the plugins directory, which defaults to `plugins/` at the project root, then restart Luker. To install dependencies for a manually placed plugin, use its **Install dependencies** button in the Server Plugins tab, or run `npm install` inside the plugin directory on desktop.

## Troubleshooting

### Missing Dependencies

If a plugin fails to load because a dependency is missing, install dependencies from its row in the Server Plugins tab, then restart Luker.

### Native Modules

Some npm packages build native code during installation. On Android, installation runs without build scripts, so packages that compile native code cannot be installed there. Install such packages on desktop before copying the plugin directory to the device.

### Git Unavailable

When the system Git is unavailable, Luker clones HTTP(S) addresses with a bundled implementation; SSH addresses need the system Git. If cloning an SSH address fails, install Git, then install the plugin again.

## Related Pages

- [Admin Panel](/getting-started/deployment/admin-panel) — Visual Server Config Center and Raw YAML editor
- [Server Plugin Development](/development/server-plugin) — Build a server plugin for Luker
- [Configuration](/getting-started/deployment/configuration) — Configuration reference

:::
