# S3 Sync

::: tip Encrypted Cross-Network Storage Sync
Encrypt and synchronize Luker data through an S3-compatible bucket with conditional-write support so devices on separate networks stay aligned from a single encrypted store.
:::

::: quick

## Prerequisites {#quick-prerequisites}

- Upgrade Luker on every participating device.
- Create an empty bucket (or dedicated prefix) on an S3-compatible provider that supports conditional writes (such as AWS S3, Cloudflare R2, or MinIO), and prepare its HTTPS endpoint, region, path-style setting, and read/write/delete access key pair.
- Choose a strong **Encryption passphrase** and store a copy offline; a lost passphrase cannot be recovered.

## Step 1: Connect the First Device {#quick-first-device}

1. Open **User Settings → Account → Backup & Restore → Sync → Open Sync** and click **Add S3 backend**.
2. Fill in each field on the form:
   - **Backend label**: display name such as `Shared archive`
   - **Categories to sync**: keep defaults or adjust selections
   - **S3 endpoint**: provider `https://` endpoint URL (no credentials in URL)
   - **Region** and **Bucket**: your bucket's region and name
   - **Prefix**: optional folder prefix such as `seraphina/`, or blank for bucket root
   - **Use path-style requests**: enable if required by your provider
   - **Access key ID** and **Secret access key**: your storage credentials
   - **Encryption passphrase**: your chosen encryption passphrase
3. Click **Save**. Luker tests conditional-write support and begins the initial encrypted upload. If the provider rejects only quoted ETags, check **Send ETag without quotes** and click **Save** again.

![Add S3 backend form with connection fields, categories and masked secrets](/images/sync/s3-form.png)

## Step 2: Join From Additional Devices {#quick-second-device}

1. On the second device, open **User Settings → Account → Backup & Restore → Sync → Open Sync** and click **Add S3 backend**.
2. Enter the exact same **S3 endpoint**, **Region**, **Bucket**, **Prefix**, access credentials, and **Encryption passphrase** used in Step 1.
3. Select **Categories to sync** and click **Save** to decrypt and pull synchronized data.

![Joining device's Add S3 form with the existing location and passphrase field](/images/sync/s3-second-device-passphrase.png)

## Verify {#quick-verify}

Both devices list the S3 backend under **Sync backends** with an updated last-sync timestamp and zero errors; clicking **Sync now** completes cleanly.

:::

::: full

S3 Sync stores Luker data in a shared encrypted bucket so devices on different networks work from the same copy. All synchronized data is encrypted before upload.

Read the [Sync overview](/operations/sync/) for scheduling, categories, conflict decisions, chat branches, and Undo.

## Prerequisites

- Upgrade every Luker installation that will share data.
- Create a bucket with your storage provider and record its endpoint, region, and path-style requirement.
- Grant the credentials read, write, and delete access for temporary setup objects at the selected location. The provider must support conditional writes so concurrent changes cannot overwrite each other.
- Use the same bucket and normalized prefix on every device. Keep unrelated data in a separate location.
- Prefer HTTPS for both the browser-to-Luker connection and the Luker-to-storage connection. On a multi-user installation, a private endpoint requires the administrator's [private-address policy](/getting-started/deployment/configuration#sync-private-addresses).

## Add storage

Open **User Settings → Account → Backup & Restore → Sync → Open Sync**, then choose **Add S3 backend**.

| Field | What to enter |
| --- | --- |
| **Backend label** | A name for this connection, such as Shared archive. |
| **Categories to sync** | The data to share; see [categories and sensitive data](/operations/sync/#categories-and-sensitive-data). |
| **S3 endpoint** | The provider's HTTP or HTTPS endpoint. Use HTTPS when available and keep credentials out of the URL. |
| **Region** | The region required by the provider. |
| **Bucket** | The existing bucket name. |
| **Prefix** | A location within the bucket, such as `seraphina/`, or blank for the bucket root. |
| **Use path-style requests** | Set according to the provider's addressing requirements. |
| **Send ETag without quotes** | Turn on when the provider accepts conditional writes and rejects a quoted ETag in If-Match. |
| **Access key ID**, **Secret access key** | The credential pair with access to this location. |
| **Encryption passphrase** | A phrase for a new sync location, or the existing phrase when joining one. |

Leading and trailing slashes in **Prefix** are ignored: `/seraphina/` and `seraphina` select the same location. Empty prefixes are valid. Empty inner segments, `.` or `..` segments, backslashes, and control characters are rejected.

![Add S3 backend form with connection fields, categories and masked secrets](/images/sync/s3-form.png)

Choose **Save**. Setup verifies conditional-write support with temporary objects and checks whether the current ETag is accepted in If-Match. When a provider rejects only the quoted ETag, the error directs you to enable **Send ETag without quotes**. Authentication failures, missing buckets, and connection failures are reported separately.

The backend then appears under **Sync backends** and synchronization starts. See [activity and review](/operations/sync/#activity-and-review).

## Join from another device

On the joining device, choose **Add S3 backend** and enter the existing endpoint, region, bucket, normalized prefix, credentials, and the **same encryption passphrase**. Select the categories to share and choose **Save**. An incorrect phrase is rejected so you can correct it and save again.

![Joining device's Add S3 form with the existing location and passphrase field](/images/sync/s3-second-device-passphrase.png)

Store the passphrase safely. Without it, a new installation cannot recover the encrypted data in the bucket. If recovery is impossible, start from data that still exists on a device using a fresh, empty bucket or prefix, keeping the existing encrypted data intact.

## Encryption and credentials

During setup, the browser sends credentials and passphrase to your Luker server. The server encrypts synchronized data before uploading it; the bucket holds encrypted content and a public metadata record omitting the passphrase.

The server retains the derived key material required for automatic sync while discarding the raw passphrase. Backend lists and status responses omit credentials and key material.

Bucket encryption leaves HTTP endpoint credentials exposed in transit. Protect both browser-to-Luker and Luker-to-storage connections with HTTPS whenever available.

## Edit, remove and unlock

### Edit connection settings

Choose **Edit** on the backend row. Leave both credential fields and **Encryption passphrase** blank to retain stored credentials and key material. To replace credentials, provide both fields; partial replacements are rejected.

When changing the endpoint, region, path-style option, ETag quote option, or credentials, Luker confirms that the updated settings reach the existing encrypted location before saving. Entering a passphrase verifies that location's phrase without changing it.

**Bucket** and **Prefix** are read-only. To switch locations, **Remove** the backend and add a new one with its own sync history. **Remove** leaves bucket data and other devices intact.

### Repair a stored key

Use **Unlock** when an error requests the backend passphrase. **Unlock** repairs the stored key when the local key record is valid and matches the remote data.

If the local record is missing or damaged, or the remote data uses a different encryption identity, **Remove** and re-add the backend as instructed. Restore missing or damaged encryption metadata from a valid copy rather than deleting or overwriting it.

## Troubleshooting

| Reported problem | Action |
| --- | --- |
| The passphrase does not match this bucket and prefix | Check the location and use its original phrase. |
| Authentication failed | Check the credential pair and bucket permissions. |
| Bucket could not be found | Verify that it exists at the configured endpoint. |
| Endpoint could not be reached | Restore network or provider access, then check the endpoint and region. |
| Provider does not support conditional writes | Use a compatible storage service. |
| Provider rejects a quoted ETag in If-Match | Turn on **Send ETag without quotes** and save again. |
| Private-address connection is disabled | Ask an administrator to check the [private-address policy](/getting-started/deployment/configuration#sync-private-addresses). |
| Encryption format is unsupported | Update Luker, then sync again. |
| Sync data is missing or invalid | Restore the bucket's sync data from a valid copy, then sync again; see [recovery](/operations/sync/#undo-and-recovery). |

S3 Sync runs on desktop, Android, and HarmonyOS while the Luker server stays running and connected to the storage service. Automatic retries follow the [normal sync triggers](/operations/sync/#automatic-sync-and-schedule).

Passphrase changes, key rotation, and automatic history compaction are unsupported. Initial sync downloads stored history, and bucket storage grows as history accumulates.

:::
