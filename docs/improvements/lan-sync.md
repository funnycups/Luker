# LAN Sync

Pair reachable Luker servers for direct synchronization. For automatic sync, categories, version decisions, chat branches and Undo, see the [Sync overview](./sync). For a storage hub shared across networks, see [S3 Sync](./s3-sync).

## Prerequisites

- Upgrade **both ends** before syncing. Valid existing pairs migrate on upgrade.
- Connect both devices to the same Wi-Fi network, mobile hotspot, or mutually reachable private network. Disable router or hotspot client isolation so devices can reach each other.
- Allow the Luker server port through the host firewall on both devices. When full LAN web access is enabled in [Configuration](/guide/configuration), configure the IP whitelist to allow the other device's network.
- Use the same account handle on both installations. Display names are separate from account handles.
- On a multi-user server, ask the administrator to permit private destinations for non-admin accounts through the [private-address policy](/guide/configuration#sync-private-addresses).

Without TLS, transferred data is unencrypted on the network; use a trusted network or an HTTPS connection.

## Automatic LAN protocol listener

By default, Luker starts a temporary protocol-only LAN listener on demand during pairing, ongoing LAN sync, and one-time LAN migration transfers under **User Settings → Account → Migrate**. This listener serves only the sync protocol and single-use migration transfer endpoints, leaving the web interface bound to loopback.

When active, the Sync panel and link screens show a banner with the bound `IP:port` and interface name. Luker closes the listener automatically once no paired LAN backend, active pairing link, or migration transfer remains.

### Interface selection and addresses

Luker ranks available IPv4 interfaces automatically:

- Physical LAN and hotspot interfaces sort ahead of generic private interfaces, with non-`10.0.0.0/8` private ranges preferred over `10.0.0.0/8`.
- Virtual tunnel, VPN, and carrier-grade NAT overlay addresses (`100.64.0.0/10`) rank lower and require manual selection in **Address the other device uses to reach this one** when pairing or **Address the new device uses to reach this one** when migrating across a mesh VPN.
- Cellular WAN and synthetic proxy ranges (`198.18.0.0/15`) are excluded from automatic LAN listening.

Select an address reachable from the other device, such as a private LAN IPv4 address. When full LAN web access is enabled in [Configuration](/guide/configuration), Luker serves sync and migration traffic directly through that listener.

## Generate a pairing link

On the device sharing the link, open **User Settings → Account → Sync → Add**, then choose **Let another device connect**.

Enter **Other device name**, select **Sync content**, and choose **Generate pairing link**. The [category reference](./sync#categories-and-sensitive-data) explains defaults and sensitive selections.

![Pair new device form with Tablet and selected categories](/images/sync/02-pair-new-form-filled.png)

Under **Address the other device uses to reach this one**, confirm or change the reachable address. Changing the selection switches the protocol listener to that interface while keeping the same link valid. Choose **Copy** and send the link privately to the other device.

![Generated link with address selection and credential-storage guidance](/images/sync/03-pair-link-generated.png)

The link contains a one-time pairing code valid for **10 minutes**. To replace an expired or leaked link, click the regenerate icon next to the link field. Retryable failures keep the same unexpired link usable once the connection issue is fixed.

## Accept the link

On the receiving device, open **User Settings → Account → Sync → Add**, then choose **Connect to another device**. Paste the **Pairing link**, which fills **Other device address**, **Other device ID**, **Other device name**, and **Sync content**. Expand **Enter manually / the other device has a login password** to adjust **Other device name** if needed, such as `Desk`.

If the other device requires Basic authentication, enter **Login account on the other device** and **Password** in that expandable section; otherwise leave them blank. Entered credentials are stored on the accepting device's Luker server for future syncs and can be removed later with **Clear saved account** in the backend menu.

![Pasted pairing link with peer fields, optional credentials and Pair and sync](/images/sync/04-pair-existing-pasted.png)

Choose **Pair and sync**. The devices exchange the selected data. The success banner names the paired backend; a warning indicates pending decisions to review under [Pending decisions](./sync#pending-decisions).

![Successful sync with Desk after pairing](/images/sync/05-pair-success-banner.png)

The saved connection appears under **Sync**. Automatic triggers continue afterward; use **Sync now** when needed.

## Pairing and connection problems

| Result | Action |
| --- | --- |
| `PEER_CALLBACK_UNREACHABLE`: the other device cannot connect back | Check the host firewall and Wi-Fi or hotspot client isolation on both devices, then submit the same pairing link again. |
| `PEER_FORBIDDEN` or `PEER_CALLBACK_FORBIDDEN` (HTTP 403) | When full LAN web access is enabled with an IP whitelist, add the other device's IP or subnet to the whitelist on the rejecting device, then retry with the same link. |
| `SELF_LOOPBACK_LINK`: link points to this device's own local address | Connect both devices to the same Wi-Fi or hotspot, generate a fresh link on the other device, and confirm a LAN address is selected. |
| `PAIR_CODE_EXPIRED`: pairing code expired or was already used | Click the regenerate button on the sharing device to create a new link, then paste the new link. |
| `LAN_LISTENER_FAILED` or listener startup error banner | Another program is using the server port on that interface. Stop the conflicting process or change the server port in [Configuration](/guide/configuration) and restart. |
| **Paired, but the first sync failed: …** | The connection was saved. Resolve the reported cause and choose **Sync now** on that backend. |
| `NO_BASE_URL`: this device does not know the other device's address yet | Start a sync from the other device so it supplies its reachable address. |
| `PEER_PROTOCOL_OUTDATED` | Upgrade the other Luker server, then sync again. |
| `PEER_FORGOTTEN`, or an invalid old backend ID | Remove the affected local backend and pair again. |
| Authentication failure | Check **Login account on the other device** and **Password** when pairing. For a saved connection whose credentials changed, remove and pair again. |
| Account-handle mismatch | Sign in with matching account handles on both installations before accepting the link. |
| `SYNC_PRIVATE_ADDRESS`: private-address rejection | Ask an administrator to permit private destinations through the [private-address policy](/guide/configuration#sync-private-addresses). |
| `SYNC_BACKEND_MAINTENANCE` | The other device is updating sync settings. Allow it to finish, then choose **Sync now**. |
| `PEER_UNREACHABLE` or other reachability error | Check both servers, the selected address, port, routing, and firewall, then retry with the same pairing link or choose **Sync now**. |
