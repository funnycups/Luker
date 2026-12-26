# Custom Tools

::: tip What Custom Tools Do
Custom tools expose extension capabilities, bridged function-calling tools, and user-written JavaScript operations to orchestration agents across Loop, Spec, Agenda, and Director modes.
:::

::: quick
## Step 1: Toggle Built-in Extension or Bridged Tools {#quick-toggle}

1. Press `Alt+W` (or open wand menu → **Workbench**) and open **Orchestration → Setup**.
2. Confirm **Enable orchestration** is on and your active mode supports tools (such as **Research loop**, **Dispatch**, or **Director team**).
3. Scroll to **Custom tools** to check or uncheck tools registered by installed extensions (such as Memory Graph or Web Search) or bridge function-calling tools with read-only or writable access.
4. Click **Save**.

## Step 2: Add a Custom JavaScript Tool (Pick One Path) {#quick-add}

### Path A: Have AI Assistant Draft and Inspect a Read-Only Tool (Recommended) {#quick-path-a}

1. Open **Workbench → AI Assistant**.
2. Paste a concrete request describing the exact check and click **Send**:

```text
Add a read-only custom tool to this orchestration that checks whether the current draft ends with a <status> block and returns missing: true or false, and instruct the lead writer to call it before submitting.
```

3. Expand the inline unified diff card beneath the reply and inspect the generated JavaScript code to confirm it performs only read-only checks with no side effects. Click **Undo** immediately if anything looks unexpected.

![Inspecting generated custom tool code inside the AI Assistant unified diff](/images/recipes-card-customization/12-tool-diff.png)

### Path B: Add a Tool Manually in Setup {#quick-path-b}

1. Open **Workbench → Orchestration → Setup → Custom tools** and click add.
2. Fill in **Name** (letters, digits, and underscores only, e.g. `check_status_tag`), **Display name**, **Description**, **Mode** (`Read-only` or `Write`), **Arguments**, and **Implementation**.
3. Click **Save**. Optional: click any agent in **Flow** to override tool toggles per agent.

## Step 3: Verify Installation and Live Invocation {#quick-verify}

1. Open **Workbench → Orchestration → Setup → Custom tools** and confirm your tool appears enabled in the list.

![Enabled custom tool listed under Orchestration Setup](/images/recipes-card-customization/13-tool-installed.png)

2. Return to chat, send a message, and expand the agent row in the **Run panel** to confirm the tool was invoked and returned structured output.
:::

::: full
Custom tools extend orchestration agents beyond built-in operations—allowing them to query external services, invoke installed extensions, or read custom data sources. Loop, Spec, Agenda, and Director share one set of tool definitions across mode switches.

## Tool sources

- **Extension-registered tools**: Memory Graph, Web Search, and similar extensions register tools at startup. They appear under **Custom tools** in **Workbench → Orchestration → Setup** and start enabled for new orchestrations.
- **Bridged function-calling tools**: Tools exposed by installed extensions through Luker's function-calling system can be bridged under **Orchestration → Setup**, configured as read-only or writable, and managed in their own group.
- **Orchestration-defined tools**: Add user-written tools directly under **Orchestration → Setup → Custom tools**. Tools saved globally apply across chats; tools saved in a character card override export with that card.

## Adding a tool

Fill in the tool form fields:

- **Name**: identifier called by the agent using letters, digits, and underscores only, unique across active tools.
- **Display name**: human-readable label shown in **Setup**.
- **Description**: explains what the tool does and when the agent should invoke it.
- **Mode**: read-only tools inspect state; write tools modify state and are skipped during dry-run review unless a simulated result is supplied.
- **Arguments**: input fields required from the agent, configured directly via the form.
- **Implementation**: JavaScript logic executed at runtime; see [Orchestrator Tools API](/development/extension-api/orchestrator-tools).
- **Simulated result**: optional mock return payload for write tools during simulated review.

Read-only tools run live during simulated review. Write tools run their simulated result when supplied, or return an unverified placeholder otherwise.

## Enabling and disabling

**Workbench → Orchestration → Setup → Custom tools** controls default tool visibility for the orchestration. Unchecking a tool disables it while keeping its definition saved.

Individual nodes, workers, and sub-agents can override tool toggles in **Flow** or **Setup**; per-agent overrides take precedence over the orchestration default.

## Security

Tool code executes in the browser page context with the same privileges as Luker's own modules, including network access, global state access, and chat reading. Run only code you trust.

When importing a character card containing custom tools, Luker displays each tool's name, description, mode, and complete source code before import so you can accept all, import the card with tools disabled, or inspect each tool individually.

## Editing tools with AI

[Workbench AI Assistant](/advanced/workbench/ai-assistant) reads existing tools, inspects runtime context, and writes or updates custom tools with inline diff cards and **Undo** support.

Definitions registered by other extensions are toggle-only here; edit their implementation in the extension that registers them.

## Related pages

- [Orchestration overview](/advanced/orchestrator/) — shared settings and triggers
- [Workbench AI Assistant](/advanced/workbench/ai-assistant) — inspect and edit tools in natural language
- [Loop mode](/advanced/orchestrator/loop) — primary single-agent tool workflow
- [Director mode](/advanced/orchestrator/director) — lead writer and sub-agents invoking custom tools
- [Orchestrator Tools API](/development/extension-api/orchestrator-tools) — developer interface for registering tools
:::
