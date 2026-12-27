# Themes, Binary Assets & Admin Config Reference

## Themes VFS (`/themes/`)

- `/themes/active.json` [RW]: `{ "name": string, "source": "user" | "builtin", "key": string }`. Writing `{ "name": "MyTheme" }` (optionally with `source: "user" | "builtin"` when both share a name) persists `power_user.theme` and immediately applies the theme in the open browser tab.
- `/themes/builtin/<name>/` [RO]: read-only shipped themes containing:
  - `theme.json`: color tokens, effect scalars, layout baselines, `palettes`, and metadata (without `custom_css`).
  - `custom.css`: resolved built-in stylesheet text (including any external `builtin_stylesheet`).
- `/themes/user/<name>/` [RW]: editable user themes with the same two-file split (`theme.json` + `custom.css`).
  - Derive an editable copy from a built-in theme: `cp -r /themes/builtin/<name> /themes/user/<newName>`.
  - Create from scratch: `mkdir /themes/user/<newName>` or write `theme.json` / `custom.css`.
  - Rename atomically (updating `power_user.theme` and `theme_overrides`): `mv /themes/user/<old> /themes/user/<new>`.
  - Delete: `rm -r /themes/user/<name>`.
- Key theme fields in `theme.json`:
  - Colors: `main_text_color`, `italics_text_color`, `underline_text_color`, `quote_text_color`, `blur_tint_color`, `chat_tint_color`, `user_mes_blur_tint_color`, `bot_mes_blur_tint_color`, `shadow_color`, `border_color`.
  - Effects & layout defaults: `blur_strength`, `shadow_width`, `noShadows`, `chat_display`, `avatar_style`, `palettes`.
  - Per-theme user overrides (`palette`, `ui_font`, `reading_font`, `typography`, `reading_roles`, `chat_display`, `avatar_style`) live under `/settings/power_user.json` -> `theme_overrides[<themeKey>]`.

## Binary Assets VFS (`/assets/`)

Binary files can be copied directly from `/attachments/<name>` using `wb_bash` (`cp /attachments/<file> /assets/...`) with automatic live UI refresh and TurnLedger Undo.

### Fonts (`/assets/fonts/`)
- `/assets/fonts/catalog.json` [RO]: array of installed custom font manifests (`id`, `name`, `family` e.g. `LukerFont_f_xxxxxx`, `source`, `file`, `format`, `url`, `sizeBytes`).
- `/assets/fonts/<file>` [RW binary]:
  - Install a local font: `cp /attachments/MyFont.woff2 /assets/fonts/MyFont.woff2` (supports `.woff2`, `.woff`, `.ttf`, `.otf`; server validates magic bytes and generates a manifest + `LukerFont_<id>` family).
  - Inspect `/assets/fonts/catalog.json` after copying to read the generated `family` name for use in `power_user.theme_overrides` or `custom.css`.
  - Rename display name: `mv /assets/fonts/<file_or_id> /assets/fonts/<NewDisplayName>`.
  - Delete: `rm /assets/fonts/<file_or_id>`.

### Backgrounds, Avatars & Sprites
- `/assets/backgrounds/<relPath>` [RW binary]: supports nested subfolders (`mkdir -p`, `cp`, `mv`, `rm -r`) and invalidates background thumbnails automatically.
- `/assets/avatars/<file>` [RW binary]: flat directory of user/persona avatar images (`User Avatars/`); invalidates persona thumbnails on write/delete.
- `/assets/sprites/<characterFolder>/<file>` [RW binary]: character expression sprites grouped by character folder (`mkdir -p /assets/sprites/<char>`); root character card `.png` files are never exposed here.

### Character Card Avatar Swap
- `/character/by-avatar/<avatar>/avatar.png` [RW binary]: writing an image (`cp /attachments/portrait.png /character/by-avatar/Alice.png/avatar.png`) replaces the character's portrait via `editCharacterAvatar`, preserving all embedded V2/V3 card JSON metadata and invalidating avatar thumbnails.

## Admin Server Config (`/admin/config.yaml`)

- Visible and writable only in single-user mode (`enableUserAccounts: false`) or for admin accounts; returns `EACCES` for non-admin accounts in multi-user mode.
- Writes validate YAML mapping syntax and run server safety checks (`validateConfigSafety`), write atomically under the config write lock, and call `reloadConfigCache()`.
- Runtime-reloadable settings (e.g. proxy, request limits, logging flags) take effect immediately; structural listener settings (`port`, `listen`, `protocol`, `ssl`, `dataRoot`) require a server restart—state clearly when a change needs a restart.
