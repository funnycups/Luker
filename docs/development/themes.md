# Theme Authoring Guide

This guide covers Luker's theme document boundaries, declarative multi-palette themes, stylesheet cascade order, compatibility hooks for per-theme font and reading typography overrides, and theme storage endpoints.

## Theme file format and ownership boundaries

Luker separates visual skin documents, per-theme personal overrides, and global user preferences into orthogonal layers:

- **Theme skin document** — stored in built-in `default/content/themes/*.json` or user `themes/<name>.json`. Owns the color tokens `main_text_color`, `italics_text_color`, `underline_text_color`, `quote_text_color`, `blur_tint_color`, `chat_tint_color`, `user_mes_blur_tint_color`, `bot_mes_blur_tint_color`, `shadow_color`, and `border_color`, the effect scalars `blur_strength`, `shadow_width`, and `noShadows`, the baseline layout defaults `chat_display` and `avatar_style`, `custom_css`, and `palettes`. On `power_user`, these fields are exposed as non-enumerable runtime accessors backed by the active theme document and any unsaved user-theme draft rather than persisted to `settings.json`.
- **Per-theme personal overrides** — stored sparsely under `power_user.theme_overrides[themeKey]` in `settings.json`, covering `palette`, `ui_font`, `reading_font`, `typography`, `chat_display`, and `avatar_style`.
- **Global user preferences** — stored directly on `power_user` in `settings.json`, including `font_scale`, `chat_width`, `reduced_motion`, `fast_ui_mode`, `waifuMode`, `media_display`, `hideChatAvatars_enabled`, `toastr_position`, and message metadata switches. Theme imports, switches, derivations, and exports leave global preferences untouched and strip legacy preference fields from imported theme JSON files.

Built-in themes shipped by Luker are served read-only from the server and may reference a static stylesheet via internal metadata fields `builtin` and `builtin_stylesheet`. When a user imports a theme or creates an editable copy from a built-in theme, Luker strips internal built-in metadata and writes a standalone theme JSON document with `custom_css` inlined and effective `chat_display` and `avatar_style` values baked in.

## Declarative palettes

Any theme JSON can add a top-level `palettes` object to expose a palette switcher under **User Settings → Appearance & Reading → Theme & Typography**.

### Schema example

```json
{
  "name": "My Theme",
  "custom_css": "/* base styles + html[data-theme-palette=\"...\"] rules */",
  "palettes": {
    "default": "auto",
    "auto": {
      "dark": "night",
      "light": "day",
      "swatch": "linear-gradient(90deg, #161d2e 50%, #eef2f7 50%)"
    },
    "items": [
      {
        "id": "night",
        "label": "Night",
        "title": "Night Sky",
        "theme_color": "#07090f",
        "swatch": "linear-gradient(135deg, #25488e 0%, #0b1020 100%)"
      },
      {
        "id": "day",
        "label": "Day",
        "title": "Morning Light",
        "theme_color": "#eef2f7",
        "swatch": "linear-gradient(135deg, #c7dcf8 0%, #f7f9fc 100%)"
      }
    ]
  }
}
```

### Field reference

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `palettes.items` | array | Yes | Declared palettes. Must contain at least 2 valid entries with unique IDs, or the palette switcher remains hidden. |
| `palettes.items[].id` | string | Yes | Palette identifier written to `html[data-theme-palette]`. Must match `^[A-Za-z0-9_-]+$`. |
| `palettes.items[].label` | string | Yes | Short label displayed under the swatch button. Passed through i18n lookup when a translation exists. |
| `palettes.items[].title` | string | No | Descriptive title used for button tooltips and the active palette header. Defaults to `label`. |
| `palettes.items[].theme_color` | string | No | Safe CSS color synchronized to browser chrome and mobile app top/bottom system bars. |
| `palettes.items[].swatch` | string | No | Safe CSS color or gradient rendered in the circular swatch preview. Falls back to `theme_color`. |
| `palettes.default` | string | No | Default palette mode: a declared item `id`, or `"auto"` when `palettes.auto` is valid. Defaults to `items[0].id`. |
| `palettes.auto` | object | No | Enables the **Auto** option that tracks `prefers-color-scheme`. |
| `palettes.auto.dark` | string | Yes (with `auto`) | Valid item `id` selected when the system prefers dark mode. |
| `palettes.auto.light` | string | Yes (with `auto`) | Valid item `id` selected when the system prefers light mode. |
| `palettes.auto.swatch` | string | No | Safe CSS color or gradient rendered for the Auto swatch preview. |

CSS values in `swatch` and `theme_color` are validated before injection: values containing `;`, `{`, `}`, `@`, `\`, `url(...)`, `expression(...)`, `javascript:`, or unbalanced parentheses are discarded.

### DOM hooks and CSS targeting

When a theme with valid `palettes` is active, Luker sets the following on `document.documentElement`:

- Class `theme-palettes-active`
- Attribute `data-theme-palette="<resolvedId>"`

Write palette-specific tokens and color overrides against `html[data-theme-palette="..."]`:

```css
html[data-theme-palette="night"] {
  color-scheme: dark;
  --SmartThemeBodyColor: #eef1f7;
  --SmartThemeBlurTintColor: #1a1f2c;
}

html[data-theme-palette="day"] {
  color-scheme: light;
  --SmartThemeBodyColor: #1c2433;
  --SmartThemeBlurTintColor: #f5f7fb;
}
```

When the user switches to a theme without `palettes`, Luker removes both `theme-palettes-active` and `data-theme-palette` automatically.

### Adaptive card iframe synchronization

Whenever the active palette changes, Luker reads `--SmartThemeBodyColor`, `--SmartThemeQuoteColor`, and `color-scheme` from `document.documentElement` and updates same-origin iframes inside `#chat` that opt in by defining `--st-text` or `--fg`:

- Iframes declaring `--st-text` receive updated `--SmartThemeTextColor` and `--SmartThemeBodyColor` values.
- Iframes declaring `--fg` receive updated `--fg`, `--accent`, and a toggled `dark` class on their root element.
- Opt-in iframes receive a `resize` event after synchronization.

## Stylesheet cascade order

Luker maintains a fixed stylesheet order inside `<head>`:

1. `#builtin-theme-style` — static stylesheet mounted for read-only built-in themes.
2. `#custom-style` — active theme `custom_css` or temporary session overlay.
3. `#theme-overrides-style` — tail-anchored `css/theme-overrides.css` used by **Reading & Appearance** overrides.

## Font and reading typography override contract

**Reading & Appearance** injects zero attributes and zero CSS variables when every control stays at its theme default. When a user overrides an option, Luker activates the corresponding `data-*` attribute and CSS variable on `document.documentElement`, and `css/theme-overrides.css` applies non-`!important` rules:

| Control | Root attribute | Root CSS variable | Target selectors |
|---------|----------------|-------------------|------------------|
| Interface Font | `data-ui-font="custom"` | `--luker-ui-font` | Sets `--mainFontFamily` and `--lt-font` on `html`, and `font-family` on `body` |
| Reading Font (`All`) | `data-reading-font="custom"` | `--luker-reading-font` | `#chat .mes .mes_text`, `#chat .mes .mes_reasoning` |
| Reading Font Size (`All`) | `data-reading-size="custom"` | `--luker-reading-size` | `#chat .mes .mes_text` (`clamp(11px, calc(var(--mainFontSize) ± Npx), 28px)`) |
| Font Weight (`All`) | `data-reading-weight="custom"` | `--luker-reading-weight` | `#chat .mes .mes_text`, `#chat .mes .mes_reasoning` |
| Line Height (`All`) | `data-reading-line-height="custom"` | `--luker-reading-line-height` | `#chat .mes .mes_text`, `#chat .mes .mes_reasoning`, `#chat .mes .mes_text > p`, `#chat .mes .mes_reasoning > p` |
| Paragraph Spacing (`All`) | `data-reading-para-spacing="custom"` | `--luker-reading-para-spacing` | `#chat .mes .mes_text > p:not(:last-child)`, `#chat .mes .mes_reasoning > p:not(:last-child)` |
| Role overrides (`Assistant` / `User`) | `data-<role>-reading-*="custom"` | `--luker-<role>-reading-*` | Same properties scoped to `#chat .mes[is_user="false"]:not(.smallSysMes)` (`assistant`) or `#chat .mes[is_user="true"]` (`user`) |

### Guidelines for theme authors

- Set your theme's interface font through `--mainFontFamily` rather than placing `!important` on `body` or `*`.
- Avoid `!important` on `font-family`, `font-size`, `font-weight`, `line-height`, and paragraph `margin-bottom` rules targeting `.mes_text` and `.mes_reasoning` so user reading overrides work cleanly without breaking your layout.
- Keep monospace code blocks bound to `--monoFontFamily` or explicit `pre code` rules so reading font overrides leave code blocks intact.
- Keep `#bg1` stacked above ambient backdrop pseudo-elements such as `body::before` so custom wallpapers remain visible.

## Theme storage and HTTP endpoints

Per-theme user overrides `palette`, `ui_font`, `reading_font`, `typography`, `reading_roles`, `chat_display`, and `avatar_style` are stored sparsely under `power_user.theme_overrides[themeKey]` in user settings, where `themeKey` is `builtin:<name>` when a built-in theme shares a name with a user theme and `<name>` otherwise. Creating a derived copy or exporting a theme bakes the effective `chat_display` and `avatar_style` values into the exported or derived theme JSON baseline and omits redundant `chat_display` and `avatar_style` keys from the derived copy's inherited `theme_overrides` entry.

Theme documents are managed through the following authenticated server routes; frontend extensions should use [`Luker.getContext().themes`](/development/extension-api/ui-and-popups#themes) to keep client caches, style drafts, overrides, and the selector UI synchronized:

- `GET /api/themes/list` — returns `names`, `builtin`, and `user` theme lists.
- `GET /api/themes/get?name=<name>&source=<builtin|user>` — reads a single theme document, where `source` disambiguates same-name coexistence.
- `POST /api/themes/save` — saves a user theme document.
- `POST /api/themes/patch` — partially updates fields on a user theme document.
- `POST /api/themes/rename` — atomically renames a user theme and cascades `settings.json` theme references and overrides.
- `POST /api/themes/delete` — deletes a single user theme document.
- `POST /api/themes/delete-batch` — atomically deletes one or more user themes with optional trash staging and override cleanup.

Custom uploaded and sanitized online fonts live under `<userRoot>/user/fonts/` (synchronized by default via the `fonts` sync category), serve uploaded binaries at `/user/fonts/*`, and expose `Luker.getContext().fonts` alongside authenticated routes `GET /api/fonts/list`, `POST /api/fonts/upload`, `POST /api/fonts/import-url`, `POST /api/fonts/rename`, and `POST /api/fonts/delete`.

::: tip Related pages
[Themes](/core/settings/themes) · [Card Developer Guide](/development/card-developers) · [Frontend Plugin Development](/development/frontend-plugin)
:::
