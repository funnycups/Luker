# Themes

::: tip What the Theme System Does
Luker's theme system hosts read-only built-in themes with multi-palette switching, stores layout and reading typography overrides per theme, and manages color, effect, and Custom CSS edits through unified local drafts.
:::

::: quick

## Step 1: Pick a Built-In Theme and Palette {#quick-theme}

1. Open **User Settings** in the top bar and select **Appearance & Reading**.
2. Under **Theme & Typography → UI Theme**, select `Lens` (built-in themes display **Built-in · Read-only** and update automatically with Luker).
3. Under **Theme palette**, click a palette swatch to switch immediately:
   - **Night** (dark frosted glass)
   - **Mist** (light frosted glass)
   - **Ink** (solid dark)
   - **Paper** (warm light reading)
   - **Auto** (follows system dark/light mode)

![Appearance & Reading showing built-in themes, palettes, and typography controls](/images/themes/01-theme-picker.png)

## Step 2: Tune Fonts and Reading Typography {#quick-typography}

1. Still under **Theme & Typography**, expand **Reading & Appearance**.
2. Set **Interface Font** (for menus and buttons) and **Reading Font** (for chat messages and reasoning blocks), choosing from system fonts, built-in `Noto Sans` / `Noto Sans Mono`, or **Custom Local Font**.
3. Adjust **Font Weight**, **Reading Font Size**, **Line Height**, and **Paragraph Spacing**; click the clear button beside any slider or click **Reset to theme defaults** to revert.
4. Under **Layout & Display**, select your preferred **Chat Style** (**Flat**, **Bubbles**, or **Document**) and **Avatar Style** (**Circle**, **Square**, **Rounded**, or **Rectangle**).

## Step 3: Customize Colors or Custom CSS (Optional) {#quick-custom}

1. Scroll down and expand **Theme Colors, Effects & CSS**.
2. Because built-in themes are read-only, click **Create editable copy** at the top of the section to duplicate the theme into an editable user theme.
3. Adjust **Theme Colors**, **Effects & Shadows**, or enter rules in **Custom CSS** (changes preview live in your session).
4. Click **Save update** in the draft banner to write changes to your theme file, or click **Discard draft** to revert.

## Verify {#quick-verify}

Your selected palette, fonts, spacing, and custom colors apply immediately across the chat window and synchronize across devices with your settings.

:::

::: full
## Built-In Themes and Editable Copies

Open **User Settings** → **Appearance & Reading** to choose themes, switch palettes, adjust per-theme typography, and edit custom styles.

![Appearance & Reading showing built-in themes, palettes, and typography controls](/images/themes/01-theme-picker.png)

Built-in themes such as `Lens` are hosted as read-only themes and update together with Luker. Selecting a built-in theme loads its stylesheet on demand and displays the **Built-in · Read-only** badge on the **UI Theme** row while hiding file-mutation buttons.

While a built-in theme is active, color pickers, blur and shadow controls, and the Custom CSS editor under **User Settings** → **Appearance & Reading** → **Theme Colors, Effects & CSS** stay locked to read-only inspection. Click **Create editable copy** at the top of **Theme Colors, Effects & CSS** or **Save as a new theme** on the **UI Theme** row to generate an independent user theme copy supporting full editing, renaming, saving, exporting, and deletion.

User themes and built-in themes can share the same name. Both entries appear separately in the theme selector, with built-in entries marked **Built-in**.

## Theme Palettes

When the active theme defines multiple palettes, the **Theme palette** selector appears under **User Settings** → **Appearance & Reading** → **Theme & Typography**. The header displays the active palette name, and each swatch button switches palettes immediately.

The built-in `Lens` theme includes the following palettes:

- **Night** — dark frosted glass palette.
- **Mist** — light frosted glass palette.
- **Ink** — solid dark palette.
- **Paper** — warm light reading palette.
- **Auto** — follows the system dark or light color scheme and switches between **Night** and **Mist**.

Third-party themes can declare their own palette sets and automatic day/night mapping. Switching palettes updates the interface immediately and synchronizes native status bar and bottom bar colors in the mobile apps. Each theme stores its selected palette independently and synchronizes it across devices with your settings.

## Per-Theme Layout, Fonts, and Reading Typography

Layout, font, and reading typography adjustments apply immediately and save automatically for the active theme, including read-only built-in themes, while global preferences such as **Font Scale**, **Chat Width**, and **Reduced Motion** stay consistent across theme switches.

### Chat and Avatar Styles

Under **User Settings** → **Appearance & Reading** → **Layout & Display**:

- **Chat Style** — sets the message layout for the active theme. When overridden away from the theme's baseline default, a **Reset to theme defaults** button appears next to the selector.
- **Avatar Style** — sets the avatar shape and proportions for the active theme, with an individual **Reset to theme defaults** button whenever overridden.
- **Font Scale** — scales global interface and base chat text size across all themes; per-theme **Reading Font Size** adjusts on top of this global base.

Creating an editable copy or exporting a theme bakes the active **Chat Style** and **Avatar Style** into the new theme file as its baseline defaults.

### Fonts

Open **User Settings** → **Appearance & Reading** → **Theme & Typography** → **Reading & Appearance** to adjust fonts and chat reading layout for the active theme. A dot next to the drawer title indicates active overrides for the current theme.

- **Interface Font** — defaults to **Follow Theme**. Choose from **Custom Fonts**, **System Fonts**, **Built-in Fonts**, or **Custom Local Font** to type the name of an installed font on your device.
- **Reading Font** — defaults to **Follow UI Font**. Select an independent font applied specifically to chat message bodies and reasoning blocks, keeping interface chrome and code blocks on their own fonts.
- **Manage Fonts** — click **Manage Fonts** in the **Fonts** header to upload local `.woff2`, `.woff`, `.ttf`, or `.otf` font files, or import an online font from a Google Fonts, webfont CSS, or direct font file link. Uploaded files and sanitized online font manifests synchronize across devices under the `fonts` sync category and appear under **Custom Fonts** in both font selectors.

Available font options include your synced **Custom Fonts**, **System Sans**, **System Serif**, **System Kai**, **System Mono**, **Noto Sans (Built-in)**, **Noto Sans Mono (Built-in)**, and **Custom Local Font**.

### Reading Typography

A live dual-message preview at the top of **Reading Typography** reflects the active theme palette alongside user and assistant reading overrides in real time. Clicking either sample message switches directly to its tab. Use the **All**, **Assistant**, and **User** tabs inside **Reading & Appearance** to adjust chat body text globally or independently for assistant replies and user messages. A dot on a tab indicates active overrides for that scope.

- **Reading Font** — defaults to **Follow UI Font** on **All** and inherits **All** on **Assistant** and **User**; when **All** overrides the reading font, **Assistant** and **User** also provide **Follow UI Font** to opt back out.
- **Font Weight** — choose **Default**, **Light**, **Regular**, or **Medium** for chat body text.
- **Reading Font Size** — adjust chat text size relative to the global **Font Scale** base.
- **Line Height** — adjust line spacing for chat message paragraphs.
- **Paragraph Spacing** — adjust spacing between chat message paragraphs while keeping code blocks and custom HTML status cards intact.

Every slider provides an individual clear button to return that parameter to its inherited default. Click the reset button beside **Reading Typography** to clear only the active tab, or click **Reset to theme defaults** at the top of **Reading & Appearance** to clear all font and reading typography overrides for the current theme at once.

All per-theme overrides synchronize across devices with your settings. When creating an editable copy of a theme, the new copy inherits its current font, reading typography, and palette overrides.

## Theme Colors, Effects, and Custom CSS Drafts

Under **User Settings** → **Appearance & Reading** → **Theme Colors, Effects & CSS**, user themes group **Theme Colors**, **Effects & Shadows**, and the **Custom CSS** code editor with syntax highlighting, code folding, search and replace, and an **Expand the editor** button for full-screen editing.

Edits to a user theme's colors, blur strength, text shadows, or Custom CSS preview live in the current session and stage locally as a unified draft. While unsaved style changes exist, the save button on the **UI Theme** row highlights and a draft banner appears at the top of **Theme Colors, Effects & CSS**:

- **Save update** — writes all staged color, effect, and Custom CSS changes to the theme file and clears the dirty indicator.
- **Discard draft** — reverts colors, effects, the Custom CSS editor, and the page preview back to the saved theme file.

When a theme file is updated on another device while an older local draft exists, the banner displays conflict resolution actions:

- **Keep remote version** — clears the older local draft and keeps the synced theme file.
- **Load local draft** — restores the local style draft for review before saving.

::: tip Related Pages
[Theme Authoring Guide](/development/themes) · [User Settings & Interface](/core/settings/user-settings) · [Sync](/operations/sync/)
:::
:::