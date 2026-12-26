# Image Generation & AI Illustration

::: tip What Image Generation & AI Illustration Do
Luker's **Image Generation** extension separates drawing from scene direction across two distinct models: an **Image Generation Backend** (such as ComfyUI, NovelAI, Google AI Gemini Image, or OpenAI Image) draws the pixels from a visual prompt, while an **Illustration Language Model (LLM)** in **AI Illustration** and **Image Studio** reads the roleplay chat, chooses the composition, profiles unfamiliar characters into the global **Character Archive**, and writes the visual prompt sent to that backend.
:::

::: quick
## Step 1: Understand the Two Models and Save Connection Profiles {#quick-connections}

Image generation uses two separate roles:

- **Image Generation Backend / Model** (ComfyUI, NovelAI, Gemini Image, OpenAI Image, etc.): draws the final image from a prompt.
- **Illustration Language Model (LLM)** (used by **AI Illustration** and **Image Studio**): reads the roleplay story, designs the scene, writes the visual prompt, and profiles characters before handing the prompt to the image backend.

1. Open **API Connections** in the top bar.
2. Connect the API you want for the **Illustration LLM** (and, if using a cloud image backend, a profile for that cloud API), click **Create** in the **Connection Profile** toolbar, give it a clear name such as `Gemini Flash — Background Plugins`, and click **Save** (see [Saving Connection Profiles](/core/connections#saving-connection-profiles)).
3. If you draw images locally with ComfyUI or Stable Diffusion Web UI, you only need a saved chat LLM profile for **AI Illustration** and **Image Studio**.

## Step 2: Configure the Image Generation Backend (Draws the Image) {#quick-backend}

1. Open **Extensions** → **Image Generation**.
2. Choose your **Source** (for example **Google AI**, **OpenAI**, **OpenAI-compatible Chat Multimodal**, **NovelAI Diffusion**, or **ComfyUI**).
3. Select the saved profile in **Connection profile** (or enter a direct **API Key** / local server URL such as `http://127.0.0.1:8188` for ComfyUI) and select your target **Model** or **ComfyUI Workflow**.
4. Pick a **Default aspect ratio** and **Image size budget** (such as `1 MP`) or **Resolution tier**.

![Image Generation settings panel with preset, source, sizing, and reference switches](/images/image-generation/01-image-gen-panel.png)

## Step 3: Bind the Illustration Language Model in AI Illustration (Writes the Prompt) {#quick-ai-illustration}

1. Scroll down to **AI Illustration** (or open **Workbench** → **Extensions** → **AI Illustration**) and switch **Enable AI illustration** on.
2. Under **Model**, select your saved **chat LLM** profile in **Connection profile** (this LLM reads chat history and writes prompts for the Step 2 image backend) and keep **Completion preset** set to **Default (Built-in plugin-only)** (switch to **Follow active main preset** or click **Derive from an existing preset** only when main-chat prompt rules are required).
3. Turn on **Illustrate assistant messages automatically** to generate illustrations on every new reply, or keep it off to illustrate on demand.

![AI Illustration settings showing Connection Profile, built-in plugin-only preset, and character profiling](/images/image-generation/02-ai-illustration-settings.png)

## Step 4: Sync `Alter Outgoing Prompt` Cleanup Regex Rules to Plugin Requests {#quick-regex-sync}

If your status-bar or thinking-tag cleanup regex leaves **Ephemerality** unchecked, it already rewrites the saved chat message permanently—leave **Plugin Requests** unchecked on that rule. Only when your rule checks **Alter Outgoing Prompt** (keeping saved chat messages intact while hiding tags from the main model) do you also enable **Plugin Requests** so **AI Illustration** reads cleaned scenes:

1. Open **Extensions** → **Regex**.
2. Click the edit button on your **Alter Outgoing Prompt** cleanup rule.
3. Under **Affects** check **AI Output**, under **Plugin Messages** check **Plugin Requests**, and confirm **Alter Outgoing Prompt** is checked under **Ephemerality**.
4. Click **Save** (see [Regex Rule Scope](/extensions/regex/scope) for all combinations).

![Regex Editor scope and ephemerality checkboxes](/images/regex/03-regex-scope-options.png)

## Step 5: Generate Your First Image and Verify {#quick-verify}

- **Inline chat illustration**: Open the wand menu next to the chat input box and click **Illustrate the last message** (or click **AI Illustration** in any message's action menu). The finished illustration renders inline inside the message.
- **Free generation in Image Studio**: Click **Open in Workbench** in **Extensions** → **Image Generation** (or wand menu → **Image Studio**), type a scene description such as `Twilight over Eldoria Forest glade, glowing lantern light on stone ruins`, and send; the generated image appears in the Studio gallery.

![Workbench Image Studio and Character Archive workspace](/images/image-generation/03-workbench-studio-gallery.png)
:::

::: full
## How the Two AI Roles Work Together

Image generation separates **drawing** from **scene direction** into two independent model layers:

- **Image Generation Backend / Model** (configured at the top of **Extensions** → **Image Generation**): draws the pixels from a visual prompt and optional reference images—for example ComfyUI, NovelAI Diffusion, Google AI Gemini Image, OpenAI Image, or Stable Diffusion Web UI.
- **Illustration Language Model (LLM)** (configured in **AI Illustration** and **Image Studio**): a text or vision-capable chat LLM that reads the roleplay conversation, chooses composition and framing, profiles unfamiliar characters into the **Character Archive**, and writes the tailored visual prompt passed to the image backend.

## Connection Profiles and Backends

Open **Extensions** → **Image Generation** to select a **Generation preset** and **Source**.

![Image Generation settings panel with preset, source, sizing, and reference switches](/images/image-generation/01-image-gen-panel.png)

- **Connection profile binding** — **Google AI**, **OpenAI**, **OpenRouter**, **xAI (Grok)**, **Z.AI**, **NanoGPT**, **Chutes**, **Electron Hub**, **AI/ML API**, **Pollinations**, **MiniMax**, **Workers AI**, **Custom OpenAI-compatible**, and **OpenAI-compatible Chat Multimodal** can bind a saved **Connection profile** created in [Saving Connection Profiles](/core/connections#saving-connection-profiles) to reuse its endpoint URL, API key, and proxy configuration, or use a dedicated **API Key** entered directly in the panel.
- **Explicit binding validation** — When a bound **Connection profile** is deleted, generation requests report an actionable error until a valid profile is selected or switched to a direct key.
- **Generation presets** — Each **Generation preset** stores its backend source, model, resolution, sampling parameters, connection binding, reference and img2img switches, and style references for one-click switching.

## Image Sizing and Backend Controls

Image dimensions and generation parameters adapt to the active **Source** and **Model**:

- **Pixel-budget backends** — Local WebUI, ComfyUI, NovelAI Diffusion, BFL, FAL.AI, TogetherAI, Stable Horde, Z.AI, Electron Hub, Chutes, NanoGPT, Pollinations, AI/ML API, Workers AI, and Custom OpenAI-compatible endpoints expose **Image size budget** with `0.5 MP`, `1 MP`, `1.5 MP`, `2 MP`, and **Custom W×H** options alongside **Default aspect ratio**. **AI Illustration** and **Image Studio** adjust output aspect ratios automatically while targeting the selected pixel area, scaling down proportionally when a backend enforces per-side or total-pixel caps.
- **Resolution-tier and aspect-ratio backends** — Cloud models with discrete resolution tiers such as Google AI Gemini 3 image models, Imagen 4, OpenRouter, and xAI Grok Imagine expose **Resolution tier** and **Default aspect ratio**. Aspect-only backends such as Stability AI, MiniMax, OpenAI GPT Image, DALL·E 3, Imagen 3, and Veo expose **Default aspect ratio**, while fixed-size models expose their supported square resolutions.
- **Capability-filtered controls and live summaries** — Model dropdowns, sampling steps, CFG scale, seed, negative prompt inputs, and backend-specific toggles display only when supported by the active backend. A live summary card below the sizing controls previews concrete output dimensions for representative ratios and flags active caps such as **Avoid spending Anlas** or per-side limits. A compact notice below **Common prompt prefix** indicates when a shared prefix is prepended on a natural-language backend.
- **Classic Commands & Triggers** — Legacy slash-command, function-tool, interactive-mode, and chat-visibility switches live inside the collapsed **Classic Commands & Triggers** drawer at the bottom of the panel.

## References & Img2Img

Under **References & Img2Img**, each **Generation preset** stores explicit switches controlling how character profiles, style references, and source image editing are used by AI agents and UI actions:

![References & Img2Img switches and delivery mode controls](/images/image-generation/01b-size-and-references.png)

- **Enable character references** — Enables the global **Character Archive** for **AI Illustration** and **Image Studio**. When enabled, **Delivery mode** selects how archived character entries are supplied:
  - **Text description only** — Incorporates archived plain-text visual descriptions and Danbooru character tags into prompts without attaching character reference images.
  - **Reference images only** — Attaches archived reference images without expanding archived appearance descriptions into prompts.
  - **Text description and reference images** — Supplies both archived plain-text descriptions and labeled reference images.
- **Allow img2img editing (edit based on an existing image)** — Enables **Edit from this image** on inline chat illustrations and **Edit source** in **Image Studio**.
- **Enable style & vibe references** — Controls whether attached style reference images or `.naiv4vibe` files are merged into generation requests. Click **Add style reference** to attach a file and enable the toggle automatically; turning the toggle off retains the saved list in a dimmed state.

A live warning area below **References & Img2Img** reports configuration conflicts immediately whenever active switches contradict the selected **Source**, **Model**, or **ComfyUI Workflow**, such as enabling reference images or img2img on a ComfyUI workflow without `%ref_image%` slots, selecting a backend or model without image inputs, exceeding NovelAI's style reference limit, or filling all shared reference slots with style references. When regenerating an inline illustration, editing its prompt, or regenerating a gallery image in **Image Studio**, previously saved reference images whose role is turned off on the active preset are skipped with a notice.

Explicit reference inputs passed through `/imagine` or the developer API validate directly against the active backend protocol and workflow capabilities:

| Backend | Supported Reference Protocol |
| --- | --- |
| **Google AI** Gemini image models | Character references, style references, source image editing, and dynamic aspect ratios |
| **OpenAI-compatible Chat Multimodal** & **OpenRouter** | Multimodal character, style, and source image inputs |
| **OpenAI** & **xAI (Grok)** | Multipart image editing with reference images on edit-capable models |
| **NovelAI Diffusion** | V5 multi-image Precise Reference for character, style, and outfit references, V4.5 character references with fidelity control, V3 and V4 vibe transfer with `.naiv4vibe` import, and V4/V5 multi-character prompt partitions |
| **ComfyUI** | Automatic image upload into `%ref_image%` and numbered `%ref_image_1%` workflow placeholders, with unused reference branches pruned automatically |
| **Stable Diffusion Web UI** & **SD.Next** | Source image editing through image-to-image |

## AI Illustration

Expand **AI Illustration** inside **Extensions** → **Image Generation** and enable **Enable AI illustration**. Check **Illustrate assistant messages automatically** to illustrate new replies automatically, or trigger illustration manually via **Illustrate the last message** in the wand menu or **AI Illustration** in a message's action menu.

![AI Illustration settings showing Connection Profile, built-in plugin-only preset, and character profiling](/images/image-generation/02-ai-illustration-settings.png)

Each illustration preset binds its **Connection profile** and **Completion preset**, defaulting **Completion preset** to **Default (Built-in plugin-only)** alongside **View built-in plugin-only** and **Derive from an existing preset** actions. **Character profile agent completion preset** defaults to **(Inherit illustration preset)**, inheriting the illustration preset when paired with **(Inherit illustration connection)** or resolving to built-in `plugin-only` when the connection is overridden, and also provides **Built-in · plugin-only**, **Follow active main preset**, and saved preset options.

![AI Illustration model binding, character profile agent overrides, and queue shortcuts](/images/image-generation/02b-illustration-models-and-profiler.png)

### Linkage with Connection Profiles, Presets, and Regex

- **API Connection Profile**: Save profiles in [API Connections](/core/connections#saving-connection-profiles) before picking them in **Connection profile** dropdowns for **AI Illustration**, **Character profile agent**, or **Image Studio**.
- **Completion Preset**: Keep **Default (Built-in plugin-only)** for clean structured tool calls; switch to **Follow active main preset** or click **Derive from an existing preset** only when specific main-chat prompt rules are required.
- **Regex Scope**: Regex rules without **Ephemerality** checked already rewrite the saved chat file permanently and require no **Plugin Requests** tick. When a cleanup rule checks **Alter Outgoing Prompt** to preserve saved chat history while hiding status panels or thinking tags from the main model, also check **Plugin Requests** alongside **AI Output** in [Regex Rule Scope](/extensions/regex/scope) so **AI Illustration** receives cleaned chat context.

### Character Consistency and Exploration

When **Enable character references** is turned on, the illustration agent coordinates character visuals according to character familiarity and archive state:

- **Well-known fanwork characters** — When a character is already recognized natively by the active image generation model, the illustration agent writes the prompt directly without launching web exploration.
- **Unarchived fanwork characters** — When the scene introduces a public-work character whose appearance is unfamiliar to the active image model, the illustration agent invokes the **Character profile agent** to read public character databases, [Search Tools](/extensions/search-tools) image results, and any supplied source material, then archives a structured plain-text description, a Danbooru character name tag when one exists, and labeled reference images into the global **Character Archive**. Enable **Allow the profile agent to visually inspect candidate reference images** inside **Character profile agent** when the profile agent model supports vision.
- **Archived characters** — Characters already present in the **Character Archive** supply their stored plain-text description and/or labeled reference images according to the active **Delivery mode**.

When **Enable character references** is turned off, **AI Illustration** writes prompts from the conversation, character card, and world book context directly.

Inline illustrations are stripped from outgoing main chat prompts automatically while remaining visible in plugin floor context for visual continuity across consecutive scenes.

### Inline Illustration Actions

Click any inline illustration in chat to open its action bar:

- **Regenerate** or **Edit prompt** to create a new version in the illustration's history tree.
- **Edit from this image** to enter an **Edit instruction** and pass the current image as a source reference when **Allow img2img editing (edit based on an existing image)** is enabled on supported backends.
- **Lock illustration** / **Unlock illustration** to protect specific inline images when re-illustrating the entire message.
- **Use this version** in the version history list to switch the displayed inline image to any previous version in one click.

## Workbench Workspace

Click **Open in Workbench** in **Extensions** → **Image Generation**, select **Image Studio** in the wand menu, or switch to the **Image Generation** tab inside [Workbench](/advanced/workbench/):

![Workbench Image Studio and Character Archive workspace](/images/image-generation/03-workbench-studio-gallery.png)

- **Image Studio** — Conversational workspace for free image generation and source image editing, with visual review, session branching with **Branch from here**, single-image gallery regeneration, and **Edit source** when img2img editing is enabled. The top bar displays a compact status pill showing the active generation preset, backend source, and sizing policy; click it to jump directly to the sizing controls in **Extensions** → **Image Generation**. Attach images directly in the composer via **Attach images**, clipboard paste, or drag-and-drop so Studio AI can inspect them, derive prompts, or pass them as reference or source images; branching copies attachments independently and deleting a session cleans them up.
- **Character Archive** — Global library of plain-text character descriptions and labeled local reference images, where each profile stores **Canonical display name**, **Aliases**, **Source work or franchise**, **Character visual description**, and a **Reference images** grid with optional **Reference label** notes:

  ![Workbench Character Archive showing visual profiles, reference images, and AI Profile Builder](/images/image-generation/03b-workbench-character-archive.png)
  - **AI Profile Builder** / **Refine with AI** — Opens a two-pane conversational dialog to create or update a character profile across multiple turns. Choose an explicit **Source material** option when the builder should read a specific character card or your user persona, or keep **Do not read a character card** selected. Attach character images directly in the chat composer via **Attach images**, clipboard paste, or drag-and-drop so the builder AI can inspect them visually, reverse-engineer appearance descriptions, or add them directly into **Reference images**; the builder AI can also inspect uploaded draft or existing archive reference images on demand. The builder can search public art databases, look up a Danbooru character name tag, download candidate portraits, generate candidate reference sheets, and stage partial updates to **Character visual description** and labeled **Reference images** in the live editable draft on the right while preserving concurrent manual edits. Click **Confirm & save to archive** to promote retained candidate images into formal archive references with **Change history** undo support; cancelling discards temporary images cleanly.
  - **Manual editing** — Click **New character profile** to author plain-text **Character visual description** entries and attach labeled local images via **Upload local reference image**.
- **Run Traces** — Inspect live and recent illustration and exploration runs, export run JSON, or click **Diagnose with AI** to troubleshoot failed runs in Workbench **AI Assistant**.

## Editing ComfyUI Workflows and Illustration Settings with AI

When **Source** is set to **ComfyUI**, click **Iterate workflow with AI** next to the **ComfyUI Workflow** selector, or open [AI Assistant](/advanced/workbench/ai-assistant) directly:

- **Workflow and preset editing** — Ask **AI Assistant** to inspect or update API-format ComfyUI workflows, wire `%lora_name%`, `%ref_image%`, or custom `%placeholder%` bindings, and tune illustration prompt presets, exploration prompts, or Character Archive profiles.
- **Inline diffs and rollback** — Every saved change displays a collapsible line-by-line diff with an **Undo** button beneath the reply and remains undoable in **Change history**.

## Related Pages

- [API Connections](/core/connections#saving-connection-profiles) — Save connection profiles for cloud backends, AI Illustration, and Image Studio
- [Regex Rule Scope](/extensions/regex/scope) — Sync status-bar and markup cleanup rules to **Plugin Requests**
- [Workbench](/advanced/workbench/) — Unified workspace, Quick Setup, and Change history
- [AI Assistant](/advanced/workbench/ai-assistant) — Diagnose runs and edit ComfyUI workflows or presets with AI
- [Search Tools](/extensions/search-tools) — Web and image search backends used during fanwork character exploration
- [Image Generation API](/development/extension-api/image-generation) — Three-layer developer API for plugins and CardApps
:::