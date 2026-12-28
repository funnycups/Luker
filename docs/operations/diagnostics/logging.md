# Logging

::: tip View and Export Server and Browser Logs
Inspect in-memory server logs and browser runtime logs directly inside Luker, filter by source or time range, and export a unified diagnostic bundle when troubleshooting issues.
:::

## Opening the Log Viewer

1. Click **User Settings** in the top bar and click **Logs** in the header row.
2. Choose **Server** or **Frontend** from the log source dropdown.
3. Narrow entries with the time range pickers, max-entry count, or search input, and use **Refresh**, **Copy**, or **Clear** as needed.

![Log Viewer displaying Server and Frontend source toggles, filters, and timestamped entries](/images/diagnostics/02-log-viewer.png)

## Server Logs

On startup, Luker collects server console output into a fixed-size in-memory buffer, dropping the oldest entries when full. Each entry carries a timestamp and log level.

Switch the source to **Server** to inspect backend startup output, API connection errors, and runtime events. Server logs are available to administrators.

Because the buffer resides in memory, entries clear on server restart. Redirect console output to a file when long-term log retention is needed. To toggle the access log (`logging.enableAccessLog`) or adjust the minimum log level (`logging.minLogLevel`, applies immediately), open **User Settings → Admin Panel → Server → Config → Media, Performance & Logs → Logging** (see [Admin Panel](/getting-started/deployment/admin-panel#visual-config-center)).

## Browser Logs

Switch the source to **Frontend** to inspect browser console output, unhandled errors, interrupted generations, unhandled Promise rejections, and extension runtime exceptions.

By default, the log viewer captures every level while only `error` entries forward to the browser DevTools console. Open **User Settings → Diagnostics** and check **Frontend debug logs** to forward all log levels to browser DevTools as well.

![Log Viewer switched to the Frontend source displaying browser runtime entries](/images/diagnostics/02b-log-viewer-frontend.png)

## Exporting a Debug Bundle

Open **User Settings → Diagnostics → Export Debug Logs** to download `luker-debug-<timestamp>.json` containing frontend logs, server logs, performance marks, device and viewport metadata, and [Request Inspector](/operations/diagnostics/request-inspector) history.

::: warning Review Before Sharing
Logs and Request Inspector records can contain API keys, URLs, and chat excerpts. Inspect and redact sensitive values before sharing exported bundles.
:::

## Where to Look

- **API connection failures** — inspect **Server** logs for upstream HTTP errors, endpoint addresses, and credential issues.
- **Interrupted generation** — inspect **Frontend** logs and the [Request Inspector](/operations/diagnostics/request-inspector) request lifecycle.
- **Extension errors** — inspect **Frontend** logs for browser runtime exceptions from extensions.

## Related Pages

- [Admin Panel](/getting-started/deployment/admin-panel#visual-config-center) — visual settings for access log and minimum log level
- [User Settings & Interface](/core/settings/user-settings) — entry points for **Logs**, **Diagnostics**, and **Export Debug Logs**
- [Configuration](/getting-started/deployment/configuration) — server logging configuration
- [Auth & Quota](/getting-started/deployment/auth-and-quota) — authentication, permissions, and storage quotas
