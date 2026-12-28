# Storage Inspector

::: tip Inspect Server and Browser Storage Usage
View a categorized breakdown of your account's server storage and inspect or clear keys, databases, and caches stored in the current browser.
:::

::: quick

## Part 1: Check Account Disk Usage on the Server {#quick-server}

1. Click **User Settings → Account → Storage** and keep the top toggle on **Server storage**.
2. Read the quota bar and category breakdown (Chats, Characters, Worldbooks, Images, Attachments, Presets, Extensions, Vectors, Backups, and Other).

![Server storage overview](/images/storage-inspector/01-self-l1.png)

3. Click any large category such as **Chats** to drill down into individual files and sizes. To free space, delete unneeded items inside their matching panels (chats in Chat History, characters in Character Management).
4. Administrators inspecting all users can open **User Settings → Admin Panel → Server → Storage Management** (see [Admin Panel](/getting-started/deployment/admin-panel#server-tools)).

![Chats drill-down](/images/storage-inspector/02-self-chats-drilldown.png)

## Part 2: Inspect or Clean Browser Storage {#quick-browser}

1. Click **User Settings → Account → Storage** and switch the top toggle to **Browser Storage**.
2. Inspect the browser quota estimate and click `localStorage`, `sessionStorage`, `IndexedDB`, or `Cache Storage` to drill down into individual keys, databases, object stores, or caches.

![Browser storage overview](/images/browser-storage-inspector/01-browser-l1.png)

3. Click the delete button beside a specific entry and confirm in the dialog (permanent; deleting Luker `localStorage` preferences resets them on next reload, while voice/model caches rebuild on reload).

![Delete confirmation](/images/browser-storage-inspector/03-delete-confirm.png)

## Verify {#quick-verify}

Both views display the quota summary bar and drill-down file/key lists, and deleted browser entries disappear immediately after confirmation.

:::

::: full

Luker provides two storage inspectors under **User Settings → Account**: one for the server-side account data directory and one for the current browser's local storage. Both share the same layout with a quota row, stacked usage bar, legend, and drill-down list.

## Server-Side Storage Inspector

**Entry:** **User Settings → Account → Storage → Server storage**

Groups an account's disk usage into Chats, Characters, Worldbooks, Images, Attachments, Presets, Extensions, Vectors, Backups, and Other. Click a category to inspect individual files.

This view is read-only. Delete items through their corresponding UI panels such as chat management or the character list. Sensitive files such as `secrets.json` display size only.

Administrators can inspect any individual account or an aggregate across all accounts under **User Settings → Admin Panel → Server → Storage Management**.

![Server storage overview](/images/storage-inspector/01-self-l1.png)

![Chats drill-down](/images/storage-inspector/02-self-chats-drilldown.png)

![Admin aggregate](/images/storage-inspector/05-admin-aggregate.png)

## Browser Storage Inspector

**Entry:** **User Settings → Account → Storage → Browser Storage**

Displays storage allocated to the current origin across `localStorage`, `sessionStorage`, `IndexedDB`, `Cache Storage`, and browser storage quota. Click a category to view keys, databases, object stores, or caches.

You can delete a `localStorage` or `sessionStorage` key, clear an object store, delete a database, or delete a cache. Each deletion requires confirmation and is permanent. The quota row is read-only.

Browser storage applies to the current device and browser only.

![Browser storage overview](/images/browser-storage-inspector/01-browser-l1.png)

![IndexedDB drill-down](/images/browser-storage-inspector/02-indexeddb-l2.png)

![Delete confirmation](/images/browser-storage-inspector/03-delete-confirm.png)

## FAQ

**Why does Storage Quota show "unlimited"?**
Some browsers omit origin quota reporting. Luker displays "unlimited" while the browser enforces its internal limit.

**What happens when deleting a `localStorage` key?**
Luker stores the UI language override, unsaved drafts, and certain connection URLs in `localStorage`. Removing one of those keys resets that setting on the next page load. The confirmation dialog names the target key.

**Why does IndexedDB or Cache Storage show `?` for size?**
Browsers lack a fast per-database or per-cache byte-size API without scanning every record or cached response. The top summary shows the browser's origin-wide estimate from `navigator.storage.estimate()`.

**What happens after deleting an IndexedDB database or cache?**
Voice synthesis, model caches, and offline assets store state in IndexedDB and Cache Storage. Reload the page to re-fetch or re-initialize them.

:::
