# LAN Sync

::: tip Direct Sync Over Local Networks
Pair two reachable Luker servers on the same Wi-Fi, hotspot, or private network via QR code or pairing words to synchronize selected data directly without external cloud storage.
:::

::: quick

## Prerequisites {#quick-prerequisites}

- Upgrade Luker on both devices before pairing.
- Connect both devices to the same Wi-Fi, mobile hotspot, or mutually reachable private network with router/hotspot client isolation turned off, and allow the Luker server port through each device's firewall.
- Sign in with the same account handle on both installations. On multi-user servers, non-admin accounts require private destinations permitted under [private-address policy](/getting-started/deployment/configuration#sync-private-addresses).

## Step 1: Start a Pairing Session on Device A {#quick-share}

1. On Device A, open **User Settings → Account → Sync → Add** and choose **Let another device connect**.
2. Leave **Other device name (optional)** blank to adopt Device B's label automatically (or type a custom label such as `Tablet`), check the categories under **Sync content**, and click **Start pairing**.

![Pair new device form with Tablet and selected categories](/images/sync/02-pair-new-form-filled.png)

3. Keep the QR code and **Pairing words** visible (valid for **10 minutes**), or click **Copy words** to send them privately. If your machine uses a VPN or multiple adapters, expand **Advanced: switch network address or copy full link** and select the LAN IP reachable from Device B.

![Generated link with address selection and credential-storage guidance](/images/sync/03-pair-link-generated.png)

## Step 2: Join From Device B {#quick-join}

1. On Device B, open **User Settings → Account → Sync → Add** and choose **Connect to another device**.
2. Choose one pairing method:
   - Click **Scan QR code** and point the camera at Device A's screen (starts pairing automatically).
   - Click **Import QR image** to select a screenshot of the QR code (starts pairing automatically).
   - Enter the **Pairing words** or paste the full link into **Pairing code or link**, then click **Pair and sync**.
3. If Device A requires Basic Auth, expand **Advanced: optional name, manual entry, or login password** first and fill in **Login account on the other device** and **Password**.

![Pasted pairing link with peer fields, optional credentials and Pair and sync](/images/sync/04-pair-existing-pasted.png)

## Verify {#quick-verify}

Both devices display a green sync success banner naming the paired peer, and the connection remains under **Sync backends** for automatic syncing and manual **Sync now** triggers.

![Successful sync with Desk after pairing](/images/sync/05-pair-success-banner.png)

:::

::: full

Pair reachable Luker servers for direct synchronization. For automatic sync, categories, version decisions, chat branches, and Undo, see the [Sync overview](/operations/sync/). For a storage hub shared across networks, see [S3 Sync](/operations/sync/s3-sync).

## Prerequisites

- Upgrade **both ends** before syncing. Valid existing pairs migrate on upgrade.
- Connect both devices to the same Wi-Fi network, mobile hotspot, or mutually reachable private network. Disable router or hotspot client isolation so devices can reach each other.
- Allow the Luker server port through the host firewall on both devices.
- Use the same account handle on both installations. Display names are separate from account handles.
- On a multi-user server, ask the administrator to permit private destinations for non-admin accounts through the [private-address policy](/getting-started/deployment/configuration#sync-private-addresses).

Without TLS, transferred data is unencrypted on the network; use a trusted network or an HTTPS connection.

## Automatic LAN protocol listener

Luker starts a temporary protocol-only LAN listener on demand during pairing, ongoing LAN sync, and one-time LAN migration transfers under **User Settings → Account → Migrate**. This listener serves only the sync protocol and single-use migration transfer endpoints, leaving the web interface bound to loopback.

When full LAN web access is configured on a loopback address, Luker activates this same managed protocol listener for LAN sync and migration. When full LAN web access listens on non-loopback addresses, Luker serves sync and migration traffic directly through the main server and admits authenticated direct private-LAN sync protocol requests past IP and host whitelists.

When active, the Sync panel and link screens display a banner with the bound `IP:port` and interface name. Luker closes the listener automatically once no paired LAN backend, active pairing session, or migration transfer remains.

### Interface selection and addresses

Luker ranks available IPv4 interfaces automatically:

- Physical LAN and hotspot interfaces sort ahead of generic private interfaces, with non-`10.0.0.0/8` private ranges preferred over `10.0.0.0/8`.
- Virtual tunnel, VPN, and carrier-grade NAT overlay addresses in `100.64.0.0/10` rank lower. When only virtual or VPN interfaces are available, choose the reachable address before scanning the QR code or entering pairing words.
- Cellular WAN and synthetic proxy ranges in `198.18.0.0/15` are excluded from automatic LAN listening.

When multiple reachable LAN addresses exist, the pairing flow embeds fallback candidates and probes them in parallel to select the first reachable server.

## Start pairing on the sharing device

On the device sharing the pairing session, open **User Settings → Account → Sync → Add**, then choose **Let another device connect**.

Leave **Other device name (optional)** blank to adopt the peer device's name automatically, or enter a custom name. Select **Sync content**, then choose **Start pairing**. The [category reference](/operations/sync/#categories-and-sensitive-data) explains defaults and sensitive selections.

![Pair new device form with Tablet and selected categories](/images/sync/02-pair-new-form-filled.png)

When a reachable LAN address is detected, Luker displays a QR code and **Pairing words**. Choose **Copy words** to share the words privately, or expand **Advanced: switch network address or copy full link** to change **Address the other device uses to reach this one** or copy the full link. Switching the address keeps the same pairing session active.

When Luker is opened through a public domain, it displays the QR code and full pairing link. When no LAN or hotspot network is detected, expand **Same-machine local testing** for the local link. When outbound LAN sync is disabled for the account or a configured LAN listen address is unavailable on the device, Luker displays an error banner and **Check network again**.

![Generated link with address selection and credential-storage guidance](/images/sync/03-pair-link-generated.png)

Each pairing session contains a one-time code valid for **10 minutes**. Repeated invalid pairing word attempts lock the code. Choose **Start a new pairing session** to replace an expired, locked, or leaked code. Retryable connection failures keep the same unexpired session usable.

## Join on the receiving device

On the receiving device, open **User Settings → Account → Sync → Add**, then choose **Connect to another device**. Choose one of the following methods:

- Choose **Scan QR code** to scan the QR code with the camera. Use **Switch camera** or **Close camera** while scanning. Desktop and mobile Luker apps grant camera access for the active Luker origin.
- Choose **Import QR image** to select a screenshot or image containing the QR code.
- Enter the pairing words or paste a full pairing link into **Pairing code or link**.

Scanning a QR code or importing a QR image parses the payload and starts pairing automatically. When entering pairing words, choose **Pair and sync**.

![Pasted pairing link with peer fields, optional credentials and Pair and sync](/images/sync/04-pair-existing-pasted.png)

Expand **Advanced: optional name, manual entry, or login password** to set **Other device name (optional)**, enter the address and device ID manually, customize **Sync content**, or provide **Login account on the other device** and **Password** when the peer requires Basic authentication. Leave **Other device name (optional)** blank to use the peer device's name. Entered credentials are stored on the accepting device's Luker server for future syncs and can be removed later with **Clear saved account** in the backend menu.

The devices exchange the selected data. The success banner names the paired backend; a warning indicates pending decisions to review under [Pending decisions](/operations/sync/#pending-decisions).

![Successful sync with Desk after pairing](/images/sync/05-pair-success-banner.png)

The saved connection appears under **Sync**. Automatic triggers continue afterward; use **Sync now** when needed.

## Pairing and connection problems

| Result | Action |
| --- | --- |
| Outbound LAN sync is disabled for this account | Ask an administrator to permit private destinations through the [private-address policy](/getting-started/deployment/configuration#sync-private-addresses), then choose **Check network again**. |
| The configured LAN address is unavailable on this device | Connect to that network or update the server listen address in [Configuration](/getting-started/deployment/configuration), then choose **Check network again**. |
| No LAN or hotspot network was detected | Connect both devices to the same Wi-Fi or hotspot, then choose **Check network again**. |
| Only virtual or VPN network interfaces were detected | Select the address the other device can reach from the list shown on the pairing screen. |
| Too many invalid pairing code attempts | Choose **Start a new pairing session** on the sharing device and use the new words or QR code. |
| Unknown pairing word, checksum mismatch, or incomplete words | Compare each word with **Pairing words** on the sharing device and fix any typo or missing word. |
| The other device cannot connect back | Check the host firewall and Wi-Fi or hotspot client isolation on both devices, then submit the same pairing code or link again. |
| Rejected with HTTP 403 | For proxied or non-private access under an IP whitelist, add the peer IP or subnet to the whitelist on the rejecting device, then retry with the same session. |
| Link points to this device's own local address | Connect both devices to the same Wi-Fi or hotspot, start a new pairing session on the other device, and confirm a LAN address is selected. |
| Pairing code expired or was already used | Choose **Start a new pairing session** on the sharing device, then scan or enter the new code. |
| Listener startup error banner | Another program is using the server port on that interface. Stop the conflicting process or change the server port in [Configuration](/getting-started/deployment/configuration) and restart. |
| **Paired, but the first sync failed: …** | The connection was saved. Resolve the reported cause and choose **Sync now** on that backend. |
| This device does not know the other device's address yet | Start a sync from the other device so it supplies its reachable address. |
| The other Luker server version is outdated | Upgrade the other Luker server, then sync again. |
| Connection was forgotten or an old backend ID is invalid | Remove the affected local backend and pair again. |
| Authentication failure | Check **Login account on the other device** and **Password** when pairing. For a saved connection whose credentials changed, remove and pair again. |
| Account-handle mismatch | Sign in with matching account handles on both installations before pairing. |
| Private-address rejection | Ask an administrator to permit private destinations through the [private-address policy](/getting-started/deployment/configuration#sync-private-addresses). |
| The other device is updating sync settings | Allow it to finish, then choose **Sync now**. |
| Connection failed or unreachable | Check both servers, the selected address, port, routing, and firewall, then retry with the same pairing session or choose **Sync now**. |

:::
