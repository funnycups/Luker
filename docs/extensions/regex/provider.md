# Plugin-Registered Regex

::: tip What Plugin-Registered Regex Does
Installed extensions can dynamically register read-only regex rules into Luker's regex pipeline at runtime so plugin-driven formatting and filtering stay synchronized with chat state without manual rule setup.
:::

## View Active Plugin Scripts

Alongside user-authored **Global Scripts**, **Preset Scripts**, and **Scoped Scripts**, runtime rules registered by extensions run inside the same pipeline and follow the same [Regex Rule Scope](/extensions/regex/scope) rules.

1. Open **Extensions** → **Regex**.
2. Scroll to **Plugin Scripts** at the bottom of the panel and expand it.
3. Click any listed rule to open the read-only viewer displaying its **Find Regex**, **Replace With**, **Affects**, **Plugin Messages**, and **Ephemerality** configuration.
4. To toggle or adjust a plugin rule, open the owning extension's settings panel (for example **Workbench** → **Memory graph** → **Settings**).

![Extensions → Regex panel with active Plugin Scripts expanded](/images/regex/04-plugin-regex-scripts.png)

## Test Execution Order in Debugger

1. Click **Debugger** in the **Extensions** → **Regex** toolbar.
2. Paste a real message sample into **Raw Input** and click **Run Test**.
3. Inspect **Step-by-step Transformation** to verify the exact output produced by each user script and active plugin rule in execution order.

For slow-rule performance monitoring and **AI Optimize** across all regex scopes (including read-only **Plugin Scripts**), see [Regex Basics](/extensions/regex/#slow-rule-performance-diagnostics-and-ai-optimize).

## Common Use Cases

- **Memory Graph**: Registers runtime rules automatically for structured markup and projection handling.
- **Dynamic formatting**: Adapts chat display formatting to active character cards or chat states without copying permanent rules into user settings.
- **Mode-aware filtering**: Adds and removes filtering rules automatically as specific extension modes turn on or off.

## Registering Rules from Plugin Code

Plugin authors registering runtime regex rules can consult full registration signatures, scope parameters, cleanup lifecycles, and examples in [Extension API Reference — Regex Runtime API](/development/extension-api/plugin-integration#regex-runtime-api).

## Related Pages

- [Regex Basics](/extensions/regex/) — Manage Global, Preset, and Scoped regex scripts
- [Regex Rule Scope](/extensions/regex/scope) — Scope combinations and interactive pipeline simulator
- [Memory Graph](/advanced/memory-graph) — Built-in extension using runtime regex registration
- [Extension API Reference](/development/extension-api/) — Complete extension API documentation
- [Frontend Plugin Development](/development/frontend-plugin) — Guide for authoring Luker frontend plugins
