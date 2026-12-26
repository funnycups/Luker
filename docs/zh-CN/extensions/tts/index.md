# TTS 基础配置与语音映射

::: tip 文本转语音的作用
文本转语音可将角色回复合成为语音并自动朗读，支持本地免费引擎、云端语音接口与自托管服务，并通过语音映射为不同说话人指定独立声线。
:::

::: quick
## 步骤 1：打开并开启文本转语音 {#quick-enable}

1. 打开**扩展** → **文本转语音**，或打开**工作台** → **扩展设置** → **文本转语音**。
2. 开启**启用文本转语音**开关。

![TTS 服务商与常用设置](/images/tts/01-tts-providers.png)

## 步骤 2：选择语音服务商 {#quick-provider}

### 方案 A：零密钥免费语音 {#quick-path-free}

1. 在**选择 文本转语音 的服务提供商**下拉框中选择 **Kokoro** 本地神经语音或 **System** 操作系统内置语音。
2. 点击服务商配置区下方的**刷新**按钮拉取可用语音列表。

### 方案 B：使用 OpenAI 云端语音 {#quick-path-cloud}

1. 先在**API连接**面板中填写并保存 OpenAI 的 API 密钥。
2. 回到**扩展** → **文本转语音**，将**选择 文本转语音 的服务提供商**切换为 **OpenAI**。
3. 选择模型如 `tts-1` 或 `gpt-4o-mini-tts`，点击**刷新**验证密钥并加载音色列表。

## 步骤 3：在语音映射中分配音色 {#quick-voicemap}

1. 在**语音映射**区块点击**管理语音**。
2. 将 `[Default Voice]` 行或当前角色行的下拉框从 `disabled` 改为任意已加载音色。
3. 点击**完成**保存。

![TTS 语音映射管理弹窗](/images/tts/02-tts-voice-map.png)

## 步骤 4：配置朗读筛选 {#quick-filters}

1. 展开**朗读内容**分组。
2. 开启**跳过代码块**与**跳过标签块里的内容（`<标签>跳过这里</标签>`）**，避免读出格式标记。
3. 若仅希望朗读引号内的角色台词，开启**只朗读引号内文本**。

![TTS 全局朗读筛选开关](/images/tts/03-tts-narration-filters.png)

## 步骤 5：验证语音播放 {#quick-verify}

1. 保持**自动生成**开启即可在收到新回复后自动朗读。
2. 对聊天中任意已有角色回复点击**消息操作** → **朗读**，页面立即按步骤 3 指定的音色开始播放。
:::

::: full
## 开启 TTS 与选择服务商

打开**扩展** → **文本转语音**并开启**启用文本转语音**。启用工作台后，同一套配置面板同步挂载在**工作台** → **扩展设置** → **文本转语音**。

![TTS 服务商与常用设置](/images/tts/01-tts-providers.png)

在**选择 文本转语音 的服务提供商**下拉框中选定引擎并填写对应参数，点击**刷新**保存配置并拉取音色列表。点击**可用语音**可浏览并试听当前服务商返回的全部音色。

### 内置服务商分类

#### 免费与本地引擎

| 服务商 | 运行条件 | 说明 |
|---|---|---|
| **System** | 浏览器与操作系统内置语音 | 离线可用且零配置，语速随系统语音设置控制。 |
| **Kokoro** | 浏览器 Web Worker | 首次下载后在浏览器本地通过 WASM 或 WebGPU 运行 Kokoro-82M ONNX 模型。 |
| **SpeechT5** | 本地服务端 Transformers | 在 Luker 宿主机本地合成语音，支持上传自定义说话人向量。 |
| **Edge** | Edge TTS 服务端插件 | 通过 Edge TTS 服务端插件调用 Microsoft Edge 神经语音。 |
| **Google Translate** | 网络连接 | 免费接口，无需填写 API 密钥。 |
| **Pollinations** | 网络连接 | 免费接口，无需填写 API 密钥。 |

#### 云端语音 API

| 服务商 | 凭据来源 | 说明 |
|---|---|---|
| **OpenAI** | 已保存的 OpenAI API 密钥 | 支持 `tts-1`、`tts-1-hd` 与 `gpt-4o-mini-tts`。 |
| **Google Gemini TTS** | 已保存的 Google AI Studio 或 Vertex AI 密钥 | 调用原生 Gemini 语音合成模型。 |
| **ElevenLabs** | ElevenLabs API 密钥 | 支持多语种模型、语音库与自定义克隆音色。 |
| **MiniMax** | MiniMax API 密钥 | 支持国际站与国内站接口及音色参数配置。 |
| **Fish Audio** | Fish Audio API 密钥 | 支持社区语音模型与自定义参考音色。 |
| **Volcengine** | 火山引擎 App ID 与 Access Token | 支持豆包语音合成模型与自定义音色 ID。 |
| **Azure** | Azure 语音密钥与区域 | 支持 Azure 神经语音目录与风格参数。 |
| **Novel** | 已保存的 NovelAI API 密钥 | 使用 NovelAI 语音种子合成朗读。 |
| **Electron Hub** | Electron Hub API 密钥 | 统一云端 TTS 聚合接口。 |
| **Chutes** | Chutes API 密钥 | 托管云端语音接口。 |
| **OpenAI Compatible** | 自定义端点与可选密钥 | 接入任意兼容 `/v1/audio/speech` 的云端代理或自建网关。 |

#### 自托管语音引擎

| 服务商 | 对应本地或远程服务 |
|---|---|
| **GPT-SoVITS-V2 (Unofficial)**、**GPT-SoVITS-Adapter**、**GSVI** | 本地 GPT-SoVITS 推理服务 |
| **CosyVoice (Unofficial)** | 本地 CosyVoice 服务 |
| **AllTalk** | 本地 AllTalk TTS 服务 |
| **XTTSv2** | 本地 XTTS v2 接口服务 |
| **Chatterbox** | 本地 Chatterbox TTS 服务 |
| **TTS WebUI** | 本地统一 TTS WebUI 服务 |
| **SBVits2** | 本地 Style-Bert-VITS2 服务 |
| **VITS** | 本地 `vits-simple-api` 服务 |
| **Silero** | 本地 Silero 接口服务 |
| **VoxSherpa** | 本地 VoxSherpa 服务 |

### 常用播放选项

| 选项 | 作用 |
|---|---|
| **自动生成** | 收到新的 AI 回复时自动排队朗读。 |
| **朗读用户消息** | 自动朗读用户发出的消息。 |
| **音频播放速度** | 调整播放倍速，范围 `0` 至 `3.0`，适用于非 System 服务商。 |

## 语音映射管理

在**语音映射**区块点击**管理语音**打开说话人分配弹窗。语音映射按 TTS 服务商分别保存，切换服务商时保留各自独立的音色配置。

![TTS 语音映射管理弹窗](/images/tts/02-tts-voice-map.png)

- **`[Default Voice]`**：未单独指定音色的说话人均遵循此默认音色。初始值为 `disabled`，需为默认行或对应角色指定有效音色后才能发声。
- **聊天参与者**：当前角色卡、群聊成员与当前用户人设自动列出。
- **手动添加说话人**：在弹窗顶部输入框填入名称并点击**添加**，可提前录入额外说话人；自定义条目可通过行尾 `✕` 按钮移除。
- 点击**完成**应用并保存全部改动。

## TTS 朗读流程

```d2
direction: down

MSG: "角色回复" {
  style.fill: "#e1f5ff"
  style.font-size: 20
}

FILTER: "朗读内容筛选" {
  style.fill: "#fff3e0"
  style.font-size: 20
}

NPC: "NPC 对白归属 · 可选" {
  style.fill: "#f3e5f5"
  style.font-size: 20
}

MAP: "语音映射" {
  style.fill: "#e8f5e9"
  style.font-size: 20
}

PLAY: "TTS 服务商 → 语音播放" {
  style.fill: "#fce4ec"
  style.font-size: 20
}

MSG -> FILTER
FILTER -> NPC: "引号对白"
FILTER -> MAP: "作者声线"
NPC -> MAP: "说话人名称"
MAP -> PLAY: "音色 ID 与文本"
```

## 全局朗读筛选

展开**朗读内容**分组，可精细控制送往语音引擎的文本范围：

![TTS 全局朗读筛选开关](/images/tts/03-tts-narration-filters.png)

| 选项 | 作用 |
|---|---|
| **按段朗读（流式播放时）** | 流式输出期间生成完段落即送入朗读队列，需同时开启**自动生成**。 |
| **按段朗读（非流式播放时）** | 回复完成后按段落切分并依次排队合成。 |
| **只朗读引号内文本** | 仅提取引号对白并跳过旁白，支持 `"…"`、`“…”`、`「…」`、`『…』` 与 `«…»`。 |
| **不朗读所有\*星号内文本\*，即使其被引号包裹** | 合成前移除全部 `*星号*` 包裹内容。 |
| **只朗读翻译后文本** | 启用翻译扩展时朗读翻译后的显示文本。 |
| **跳过代码块** | 过滤三反引号与三波浪线包裹的代码块。 |
| **跳过标签块里的内容（`<标签>跳过这里</标签>`）** | 过滤成对尖括号标签及内部文本。 |
| **将星号传递给文本转语音服务** | 保留文本中的 `*` 符号，供后续分段或引擎解析。 |
| **为引号、星号内文本和其他文本使用不同语音** | 在**语音映射**中将说话人拆分为 `("Quotes")`、`(*Text inside asterisks*)` 与 `(Other text)` 独立槽位。建议同时开启**将星号传递给文本转语音服务**，并关闭**只朗读引号内文本**与**不朗读所有\*星号内文本\*，即使其被引号包裹**。 |
| **应用正则过滤** | 开启后按<strong>正则匹配规则（删除匹配文本）</strong>填入的表达式移除匹配片段。 |

## 单条消息多角色分声线朗读

基础语音映射按消息作者分配单一音色。若单条回复内出现多名 NPC 的引号对白，请前往 [TTS NPC 对白归属](/zh-CN/extensions/tts/npc-attribution)开启后台 AI 说话人识别，使各句对白按各自角色声线朗读。

## 相关页面

- [TTS NPC 对白归属](/zh-CN/extensions/tts/npc-attribution)——自动识别单条消息内的多角色对白并分声线朗读
- [API 连接](/zh-CN/core/connections#保存连接配置)——保存供后台 AI 功能选用的 API 连接配置
- [正则规则作用范围](/zh-CN/extensions/regex/scope)——配置文本清洗规则的作用通道
:::
