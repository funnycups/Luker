# Themes

Luker extends **User Settings → Appearance & Reading** with read-only built-in theme hosting, declarative multi-palette switching, per-theme font and reading typography overrides, and explicit Custom CSS draft management.

## Built-in themes and editable copies

Built-in themes such as `Lens` are hosted as read-only themes and update together with Luker. Selecting a built-in theme loads its stylesheet on demand.

To customize a built-in theme's styles, open **User Settings → Appearance & Reading → Custom Colors, CSS & Panel Layout → Custom CSS** and click **Create editable copy**. Luker creates an independent user theme copy that supports full editing, saving, exporting, and deletion.

User themes and built-in themes can share the same name. Both entries appear separately in the theme selector, with built-in entries marked as **Built-in**.

## Theme palettes

When the active theme defines multiple palettes, the **Theme palette** selector appears under **User Settings → Appearance & Reading → Theme & Typography**. The header displays the active palette name, and each swatch button switches palettes immediately.

The built-in `Lens` theme includes the following palettes:

- **Night** — dark frosted glass palette.
- **Mist** — light frosted glass palette.
- **Ink** — solid dark palette.
- **Paper** — warm light reading palette.
- **Auto** — follows the system dark or light color scheme and switches between **Night** and **Mist**.

Third-party themes can declare their own palette set and automatic day/night mapping. Switching palettes updates the interface immediately and synchronizes native status bar and bottom bar colors in the mobile apps. Each theme stores its selected palette independently and synchronizes it across devices with your settings.

## Fonts and reading typography

Open **User Settings → Appearance & Reading → Theme & Typography → Reading & Appearance** to adjust fonts and chat reading layout for the active theme. A dot next to the drawer title indicates active overrides for the current theme.

### Fonts

- **Interface Font** — defaults to **Follow Theme**. Choose from **System Fonts**, **Built-in Fonts**, or **Custom Local Font** to type the name of an installed font on your device.
- **Reading Font** — defaults to **Follow UI Font**. Select an independent font applied specifically to chat message bodies and reasoning blocks, keeping interface chrome and code blocks on their own fonts.

Available font options include **System Sans**, **System Serif**, **System Kai**, **System Mono**, **Noto Sans (Built-in)**, **Noto Sans Mono (Built-in)**, and **Custom Local Font**.

### Reading typography

- **Font Weight** — choose **Default**, **Light**, **Regular**, or **Medium** for chat body text.
- **Reading Font Size** — adjust chat text size relative to the active theme's interface font scale.
- **Line Height** — adjust line spacing for chat message paragraphs.
- **Paragraph Spacing** — adjust spacing between chat message paragraphs while keeping code blocks and custom HTML status cards intact.

Every slider provides an individual clear button to return that parameter to the theme default. Click **Reset to theme defaults** to clear all font and reading typography overrides for the current theme at once.

All font and reading typography overrides are stored per theme and synchronize across devices with your settings. When you create an editable copy of a theme, the new copy inherits its current overrides.

## Custom CSS editing and drafts

User themes use a code editor under **User Settings → Appearance & Reading → Custom Colors, CSS & Panel Layout → Custom CSS** with syntax highlighting, code folding, search and replace, and an **Expand the editor** button for full-screen editing.

Edits to a user theme's Custom CSS preview immediately in the active session and are saved locally as a draft until you explicitly write them back to the theme file:

- **Save update** — writes the current Custom CSS draft into the theme file.
- **Discard draft** — reverts the editor and page preview back to the saved theme file.

When a theme file is updated on another device while an older local draft exists, the notice banner displays the following options:

- **Keep remote version** — clears the older local draft and keeps the synced theme file.
- **Load local draft** — restores the local draft into the editor for review before saving.

::: tip Related pages
[Theme Authoring Guide](/development/themes) · [User Settings Additions](/features/user-settings-additions) · [Sync](/improvements/sync)
:::
