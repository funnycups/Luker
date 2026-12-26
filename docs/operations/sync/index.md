# Sync

::: tip Multi-Device Data Sync
Keep character cards, chats, world info, presets, and assets synchronized across devices through paired LAN connections or encrypted S3 storage, with unified scheduling, conflict review, and undo.
:::

::: quick

## Prerequisites {#quick-prerequisites}

- Upgrade Luker to a matching release on every participating device before setting up sync.
- **For LAN Sync**: connect both devices to the same Wi-Fi, hotspot, or private network using the same account handle.
- **For S3 Sync**: create an S3-compatible bucket supporting conditional writes, copy its endpoint, region, bucket name, and access keys, and save a strong **Encryption passphrase** offline.

## Step 1: Open Sync and Name This Device {#quick-open}

1. Click **User Settings → Account → Backup & Restore → Sync → Open Sync**.
2. In **Sync backends**, enter a recognizable name in **This device's label** (such as `Laptop` or `Phone`) and click **Save device label** so future conflict cards show where edits came from.

![Empty Sync backends tab with device label and schedule controls](/images/sync/01-panel-empty.png)

## Step 2: Connect One Sync Backend {#quick-backend}

Choose **Option A** for direct local-network sync or **Option B** for encrypted cross-network cloud sync.

### Option A: Pair Two Devices Over LAN {#quick-option-lan}

1. On Device A, click **Add → Let another device connect**, check the categories under **Sync content**, and click **Start pairing** to generate a QR code and 10-minute **Pairing words**.

![Pair new device form with Tablet and selected categories](/images/sync/02-pair-new-form-filled.png)

2. On Device B, open **User Settings → Account → Backup & Restore → Sync → Open Sync**, click **Add → Connect to another device**, and choose **Scan QR code** (or type the **Pairing words** into **Pairing code or link** and click **Pair and sync**). See [LAN Sync](/operations/sync/lan-sync) for VPN/firewall options.

### Option B: Connect an Encrypted S3 Bucket {#quick-option-s3}

1. On Device A, click **Add S3 backend** and fill in **Backend label**, **S3 endpoint** (prefer `https://`), **Region**, **Bucket**, optional **Prefix** (for example `luker/`), **Access key ID**, **Secret access key**, and **Encryption passphrase**, then select **Categories to sync** and click **Save**.

![Add S3 backend form with connection fields, categories and masked secrets](/images/sync/s3-form.png)

2. On Device B, open **Add S3 backend** and enter the exact same endpoint, region, bucket, prefix, credentials, and **Encryption passphrase**, select categories, and click **Save**. See [S3 Sync](/operations/sync/s3-sync) for ETag or unlock options.

## Step 3: Set Schedule and Trigger Sync {#quick-schedule}

1. Under **Sync schedule**, keep defaults (`60` seconds after the last edit, `300` seconds between polls) or enter your preferred positive numbers, then click **Save schedule**.
2. Click **Sync now** on the new row under **Sync backends** whenever you want an immediate sync, **Review sync issues** if a conflict banner appears, or **Undo last sync** to roll back the latest pull.

![Paired LAN backend with last-sync information and actions](/images/sync/06-backends-after-pair.png)

## Verify {#quick-verify}

The new backend appears under **Sync backends** with a current last-sync timestamp, and clicking **Sync now** completes with zero errors.

:::

::: full

Keep Luker data synchronized through paired LAN devices or encrypted S3 storage. Select the data categories per backend; both transports share the same conflict review, recovery, and scheduling controls.

## Open Sync and choose a backend

Open **User Settings → Account → Backup & Restore → Sync → Open Sync**. Choose **Sync backends** to view connections, the device label, and the schedule.

![Empty Sync backends tab with device label and schedule controls](/images/sync/01-panel-empty.png)

| Connection | Setup |
| --- | --- |
| Direct connection between reachable Luker servers | [LAN Sync](/operations/sync/lan-sync). Upgrade both ends before syncing. |
| Shared encrypted storage accessible from different networks | [S3 Sync](/operations/sync/s3-sync). Devices use the same bucket, prefix, and passphrase. |

For a one-time move to a new installation, see [Migration](/getting-started/migration/from-sillytavern).

**Sync backends** lists the backend label, LAN or S3 type, last sync, and errors. Use **Sync now**, **Undo last sync**, **Edit**, or **Remove** on the relevant row. S3 rows also provide **Unlock** for stored-key repair.

![Paired LAN backend with last-sync information and actions](/images/sync/06-backends-after-pair.png)

![LAN and S3 backends together in the Sync panel](/images/sync/backend-list.png)

A backend label names a connection in this installation. **This device's label** identifies the origin of future edits in version cards and chat notices. Choose **Save device label** after changing it; leave it blank to use the host or profile name. Existing version records keep their original origin label; historical or generic versions display **Luker Sync**.

## Automatic sync and schedule

The Luker server starts sync:

- At server startup.
- After local writes have been idle for the configured period.
- At the configured polling interval, to receive changes from other devices.
- When a paired LAN device notifies it of changes.
- When you choose **Sync now**.

Under **Sync schedule**, set **Sync this long after the last edit, in seconds** and **Check other devices for changes every, in seconds**, then choose **Save schedule**. The defaults are **60 seconds** after the last edit and **300 seconds** between backend polls. Enter positive values.

Sync continues with the browser closed while the Luker server stays running. Closing an app that stops its server also stops synchronization. An offline device or unavailable storage service retries on the next normal trigger once connectivity and servers return.

Visible browser tabs check the local Luker server status on load and periodically to refresh the interface.

### Activity and review

The sync indicator names the active backend and shows an indeterminate loading strip. Choose it to open **Sync**. It retracts after a successful sync with no outstanding issue; failures, unknown status, and unresolved items keep an entry available for action.

![Sync activity indicator naming Shared archive above the conversation and composer](/images/sync/sync-activity.png)

Use **Review sync issues** in the Sync panel to reopen pending decisions and notices. The automatic conflict reminder opens for pending items on page load and for newly detected items during use.

## Pending decisions

When incompatible changes require a decision, sync keeps a provisional version available and lists the file under **Sync issues**. That provisional data remains usable while the decision stays pending. The same path reported by several backends groups together, and an applied decision propagates through the reporting backends.

![Sync warning that files need a decision](/images/sync/07-conflict-banner.png)

Read the change tree and the **Version from …** labels to identify origins. The file lists its changed sections; expand a section to see entries or fields, and open a field to load its old and new values. Presets group into parameters, prompts, prompt order, and extensions. World books list entries by comment or first content line. Character cards separate the profile, embedded world book, and extensions. Chats separate metadata and messages. Reordered entries appear as moves. Values load on demand and continue with **Load more** past the first page. Secret files show entry labels and masked values with the last four characters. Versions identical to another display **Same as …**. A parent version receives **In use** only when it exactly matches the provisionally kept content; a merged version can differ from both parents, and **Current version** carries no **In use** badge.

![Sync issues page with origin-labelled versions, a change tree and Current version](/images/sync/08-conflict-popup.png)

Choose **Use this version** or **Keep the current version**, then **Apply choices**. Decisions apply to the whole file where a choice is required. A missing side reports as a deletion; selecting it deletes that file. Pending items reopen on page load until resolved or dismissed.

![Successful sync after resolving the pending lore decision](/images/sync/09-resolved-success.png)

### Changes made after a conflict

If the file changed again after the conflict, the Sync issues page compares current data with the version in use and shows an overwrite warning. **Keep the current version** preserves the newer data. Choosing another version requires **Overwrite** confirmation; **Cancel** leaves current data and the pending decision intact. Overwritten versions remain in sync history.

![Stale conflict with newer current content and an overwrite warning](/images/sync/conflict-stale.png)

![Overwrite confirmation with Overwrite and Cancel actions](/images/sync/conflict-stale-confirm.png)

**Resolved on another device.** confirms via a readable result that the decision is closed. An unreadable backend leaves its choice unknown. If **Some pending sync records could not be read.** appears, restore connectivity or valid data on the affected backend and check again.

Files listed under **Files not updated** require inspection of the reported paths, storage access, and destination layout; fix the reported issue and choose **Sync now**.

### Automatic merges

Luker automatically combines character statistics, compatible last-opened-chat and date bookkeeping in groups and character cards, and compatible image-folder metadata. Incompatible content or folder changes require a decision. Concurrent chat edits produce branches as described below.

**Settings** is enabled by default and resolves as a whole-file choice. Apply configuration edits sequentially and sync before editing another device to avoid conflicts.

## Chat branches and restored chats

When concurrent chat edits produce an alternative version, Luker saves it as a branch and shows its originating device. Choose **Open branch** to inspect it, then use [chat management](/core/chat/management) to keep, merge, or delete content. **Dismiss** clears the notice while keeping the saved branch.

![Character chat notice with Open branch and Dismiss](/images/sync/chat-fork-notice.png)

![Group chat branch notice with its originating device](/images/sync/group-chat-fork-notice.png)

When one device deletes a chat while another keeps editing it, sync restores the retained character or group chat, including its owning group when required. Choose **Open chat** to inspect the retained content. To complete deletion, stop competing edits on other devices, delete through chat or group management, and sync again.

![Restored character chat notice naming the deleting and keeping devices](/images/sync/chat-restored-notice.png)

![Restored group chat notice with Open chat and Dismiss](/images/sync/group-chat-restored-notice.png)

Opening requires the target character or group and chat to exist; missing targets disable opening or report an error. Dismissing a restoration notice keeps the restored content in place.

## Categories and sensitive data

Choose categories when adding a backend and adjust them with **Edit**. Category labels below match the English interface.

| Selection | Categories |
| --- | --- |
| Enabled by default | **Characters**, **Chats**, **Worlds**, **Card Apps**, **Skills** |
| Enabled by default | **Openai Presets**, **Novelai Presets**, **Koboldai Presets**, **Textgen Presets**, **Instruct**, **Context**, **Sysprompt**, **Reasoning** |
| Enabled by default | **Themes**, **MovingUI**, **Quickreplies**, **Assets**, **Backgrounds**, **Avatars**, **User Files**, **Comfy Workflows** |
| Enabled by default | **User Images**, **Image Metadata**, **Vectors**, **Stats**, **Settings** |
| Opt-in | **Secrets**, **Extensions** |

**Chats** includes character chats, group chats, and groups. Select **User Images** together with **Image Metadata** to keep image folder assignments. **Settings** resolves at the whole-file level. Review **Extensions** before enabling it when installed extension code or versions differ across devices.

**Secrets** contains API credentials and is disabled by default. LAN traffic without TLS sends transferred data—including selected secrets—unencrypted over the network. S3 encrypts synchronized contents before upload, while HTTP exposes endpoint credentials in transit. Use trusted networks and prefer HTTPS.

Thumbnails, device-local image caches, automatic chat backups, storage-migration archives, runtime logs, server cookie secrets, and sync's local state stay outside synchronized categories.

## Undo and recovery

Choose **Undo last sync** on a backend to revert changes introduced by its latest sync. Undo records a new synchronized change that propagates to other devices while keeping history intact. Files edited after that sync preserve their newer contents and appear in the result summary.

A local Undo failure reports an error, and a propagation failure leaves other devices unchanged until you restore backend availability and choose **Sync now**. Each committed Undo consumes its undo point.

Create a [full ZIP backup](/core/settings/user-settings#backup-migration-and-storage) before major data changes for an independent recovery copy.

### Read and storage errors

**Could not refresh sync backends. The last loaded configuration is still displayed.** preserves the last loaded rows. **Could not read sync status. Check the connection and retry.** keeps known pending entries visible with uncertain status. Restore connectivity and reload Sync before acting on those rows.

If an error reports unreadable or malformed private sync configuration, restore read access or a valid backup copy of the reported file before editing sync settings.

If destination filenames collide or a category path traverses a symbolic link, correct the filenames or storage layout while keeping original data intact, then retry sync.

## Storage modes and administrator policy

Sync supports **file storage, SQLite, MySQL, and PostgreSQL**, including mixed storage modes across peers. Database-backed data synchronizes per resource or record; each Luker instance connects to its own database independently.

LAN servers must reach each other directly. S3 devices connect to the shared storage bucket across separate networks.

On multi-user installations, non-admin accounts are restricted from outbound LAN and S3 connections to private, loopback, and link-local addresses by default. Administrators and single-user installations with accounts disabled are exempt. See [private-address policy](/getting-started/deployment/configuration#sync-private-addresses) to allow private endpoints for non-admin accounts.

:::
