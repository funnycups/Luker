# Preset Decoupling

::: tip Separate Prompt Presets from API Connections
Luker isolates generation parameters from API connection fields so switching chat completion presets updates prompts and sampling without altering your active API endpoint, credentials, or model.
:::

## Problem Background

In SillyTavern, Chat Completion presets bundle two unrelated sets of fields in a single object:

- **Generation parameters** — prompt templates (System Prompt, Jailbreak, prompt order), sampling parameters (Temperature, Top-P), and context limits.
- **Connection fields** — API endpoint, credentials reference, model name, proxy settings, and Chat Completion source.

Bundling both causes preset switches to overwrite active API endpoints, makes sharing presets prone to leaking connection configuration, and prevents character cards from shipping recommended presets safely.

## Field Classification Mechanism

Luker classifies every preset field as either a connection field or a generation parameter field:

- **Connection fields** — API source, custom Base URL, model name, reverse proxy address, proxy credentials, and connection options.
- **Generation parameter fields** — Temperature, Top-P, max tokens, prompt list, and sampling settings.

```d2
direction: right

ST: "SillyTavern: coupled" {
  ST_PRESET: "Chat completion preset"
  ST_GEN: "Generation params\nTemperature / Top-P / ..."
  ST_CONN: "Connection fields\nAPI URL / Key / Model" {
    style.fill: "#ffebee"
    style.stroke: "#c62828"
  }
  SWITCH1: "Switch preset"

  ST_PRESET -> ST_GEN
  ST_PRESET -> ST_CONN
  SWITCH1 -> ST_GEN: {style.stroke-dash: 3}
  SWITCH1 -> ST_CONN: "accidentally overwritten" {style.stroke-dash: 3}
}

LK: "Luker: decoupled" {
  LK_PRESET: "Chat completion preset"
  LK_CONN: "Connection profile"
  LK_GEN: "Generation params only"
  LK_CONN_F: "Connection fields only" {
    style.fill: "#e8f5e9"
    style.stroke: "#2e7d32"
  }
  SWITCH2: "Switch preset"
  SWITCH3: "Switch connection"

  LK_PRESET -> LK_GEN
  LK_CONN -> LK_CONN_F
  SWITCH2 -> LK_GEN: {style.stroke-dash: 3}
  SWITCH3 -> LK_CONN_F: {style.stroke-dash: 3}
  SWITCH2 -- LK_CONN_F: "skips connection fields" {style.stroke-dash: 3}
}
```

## Skipping Connection Fields on Preset Switch

When switching presets, the loader inspects each field's classification and skips all connection fields, applying only generation parameters while keeping the active API connection intact.

::: tip When Connection Fields Apply
Connection fields apply only when explicitly switching profiles in **API Connections → Connection Profile**. Preset switches and card-bound preset loads skip connection fields.
:::

## Affected Modules

### Preset Loading

- Classifies fields into connection fields and generation parameters.
- Filters connection fields out during preset switches and card-bound loads.
- Supports optional inclusion or exclusion of connection fields on export.

### Preset Manager

- Displays decoupling-aware preset selection state.
- Retains compatible JSON structure on save while filtering connection fields on load.
- Renders dedicated markers for [Card-Bound Presets](/core/presets/card-bound).

### Connection Profiles

- Manages API endpoints, models, proxies, caching, and function-calling options independently from prompt presets.
- Applies only connection fields when switching profiles, leaving prompts and sampling intact.
- Persists changes via incremental patches; see [Incremental Sync](/operations/architecture/incremental-sync).

## Relationship with Card-Bound Presets

Preset decoupling enables [Card-Bound Presets](/core/presets/card-bound): character cards embed recommended prompts and sampling presets that activate safely on load while leaving the reader's API connection untouched.

::: info Preset File Compatibility
Preset JSON files keep their standard format compatible with SillyTavern; filtering occurs at load time, requiring zero file migration.
:::

## Related Pages

- [Card-Bound Presets & Personas](/core/presets/card-bound)
- [API Connections](/core/connections)
- [Improvements Overview](/operations/architecture/overview)
