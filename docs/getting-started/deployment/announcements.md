# Announcements

::: tip What Announcements Do
Allows administrators on multi-user instances to broadcast Markdown notices to all local accounts with three delivery levels: inbox-only **Info**, top-banner **Warning**, and login-modal **Critical**.
:::

## Step 1: Enable Multi-User Mode

Announcements require the multi-user account system. Enable **Enable multi-user accounts** under **User Settings → Admin Panel → Server → Config → Security & Access → Accounts & Sessions** (see [Admin Panel](/getting-started/deployment/admin-panel#visual-config-center)), or set it in `config.yaml`:

```yaml
enableUserAccounts: true
```

Restart Luker if you changed this setting, then sign in with an administrator account. Only admin accounts can create, edit, or delete announcements; every authenticated user receives them.

## Step 2: Create and Publish an Announcement

1. Open **User Settings → Admin Panel → Server → Announcements**.
2. Click **New announcement**.
3. Fill in the form fields:
   - **Level**: select `Info`, `Warning`, or `Critical` (see [Levels](#levels)).
   - **Announcement title**: short headline (1–200 characters).
   - **Body (Markdown)**: full notice supporting Markdown formatting (1–10 000 characters), for example:

```markdown
Scheduled maintenance starts **Sunday at 02:00 UTC** and lasts about 15 minutes.
Save any active edits beforehand.
```

   - **Preview**: check the live rendered Markdown output.
4. Click **Create** to publish immediately to every local account.

## Levels

| Level | User-Side Delivery While Unread |
| --- | --- |
| **Critical** | Blocking modal at login until the user clicks **Mark all as read**. Multiple unread critical notices merge into a single modal. |
| **Warning** | Dismissible banner above the chat area. Clicking `×` marks it read and reveals the next unread warning. |
| **Info** | Inbox only; visible when opening **Announcements** on the welcome screen. |

All three levels count toward the red unread badge (`9+` past nine) on the welcome-screen **Announcements** button.

## Step 3: Verify and Manage Announcements

1. Close any open chat (click the **×** button above the chat) to return to the welcome screen and confirm the **Announcements** shortcut displays the unread badge. Clicking it opens the inbox newest first; clicking a row expands the body and marks it read.
2. Sign in with a test account or reload to verify **Critical** opens a login modal and **Warning** appears as a top banner.
3. In **Admin Panel → Server → Announcements**:
   - Click the pencil icon to edit an announcement (edits preserve existing users' read state).
   - Click the trash icon and confirm to permanently delete an announcement from every account's inbox.

Read state is stored per account and survives logouts and server restarts. Announcement text is stored in the language authored while surrounding UI controls follow each account's display language.
