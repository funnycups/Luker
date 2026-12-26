# 快速开始

::: tip 从安装到首次对话
在电脑、手机或服务器上安装并启动 Luker，配置大语言模型服务并保存**API连接配置**，载入角色卡即可发送首条消息。
:::

::: quick

## 前置准备 {#quick-prerequisites}

准备一个可用的大语言模型 API 密钥或已启动的本地推理服务地址：

- **OpenAI**：前往 [platform.openai.com](https://platform.openai.com) 创建 API 密钥
- **Anthropic Claude**：前往 [console.anthropic.com](https://console.anthropic.com) 创建 API 密钥
- **Google AI Studio Gemini**：前往 [aistudio.google.com](https://aistudio.google.com) 获取 API 密钥
- **OpenRouter**：前往 [openrouter.ai](https://openrouter.ai) 创建 API 密钥

## 第一步：安装并启动 Luker {#quick-install}

从以下方式任选其一安装并启动。

### 方式一：独立 App {#quick-option-app}

1. 打开 [Luker GitHub Releases](https://github.com/funnycups/Luker/releases/latest) 下载对应安装包：
   - **Windows**：下载 `.exe` 安装程序
   - **macOS**：下载 `.dmg` 镜像文件
   - **Linux**：下载 `.AppImage` 或 `.deb` 安装包
   - **Android**：下载内置本地服务的 `Full` 版 `.apk`
2. 安装并打开 Luker，桌面端与 Android Full 完整版启动后直接进入主界面。
3. iPhone / iPad 或鸿蒙设备参阅 [iOS 客户端](/zh-CN/getting-started/clients/ios) 或 [HarmonyOS 客户端](/zh-CN/getting-started/clients/harmonyos)。

### 方式二：npm 命令行 {#quick-option-npm}

1. 前往 [nodejs.org](https://nodejs.org/) 下载并安装 **Node.js 24.0 及以上版本**。
2. 打开终端：
   - **Windows**：按 `Win + R`，输入 `powershell` 后按 `Enter`。
   - **macOS**：按 `Cmd + Space`，搜索并打开「终端」。
   - **Linux**：打开系统终端应用。
3. 执行以下命令确认 Node.js 版本不低于 `v24.0.0`：

   ```bash
   node -v
   ```

4. 全局安装 Luker：

   ```bash
   npm install -g @funnycups/luker
   ```

5. 启动服务端：

   ```bash
   luker
   ```

6. 待终端输出监听 `8000` 端口后，在浏览器打开 `http://localhost:8000`。

### 方式三：Docker {#quick-option-docker}

1. 前往 [docker.com](https://www.docker.com/products/docker-desktop/) 安装并启动 Docker。
2. 打开终端：Windows 按 `Win + R` 输入 `powershell` 回车，macOS 与 Linux 打开系统终端；创建并进入数据目录：

   ```bash
   mkdir luker
   cd luker
   ```

3. 在该目录下新建 `docker-compose.yml`，粘贴以下内容并保存：

   ```yaml
   services:
     luker:
       image: ghcr.io/funnycups/luker:latest
       container_name: luker
       ports:
         - 127.0.0.1:8000:8000
       volumes:
         - ./plugins:/home/node/app/plugins
         - ./config:/home/node/app/config
         - ./data:/home/node/app/data
         - ./extensions:/home/node/app/public/scripts/extensions/third-party
       restart: unless-stopped
   ```

4. 启动容器：

   ```bash
   docker compose up -d
   ```

5. 在浏览器打开 `http://localhost:8000`。

## 第二步：配置 API 并保存连接配置 {#quick-api}

1. 点击顶栏的**API连接**。
2. 在 **API** 中选择**聊天补全**，在**聊天补全来源**中选择对应服务商，如 **OpenAI**、**Claude**、**Google AI Studio**、**OpenRouter** 或**自定义**。
3. 填入 API 密钥；若使用自定义接口或兼容接口，同时在**API 接入点 → Base URL** 填入服务地址。
4. 点击**连接**，待状态显示已连接后在模型下拉框中选择模型。
5. 向下滚动至**API连接配置 → 对话**，点击**新建一个API连接配置**。

![在 API 连接面板中保存连接配置](/images/connections/01-save-profile.png)

6. 在弹窗中输入易于辨识的名称如 `主力模型` 并确认保存。记忆图、多 Agent 编排、AI 插图、联网搜索与 TTS 对白归属等后台插件均仅从已保存的连接配置中选用模型，详见[保存连接配置](/zh-CN/core/connections#保存连接配置)。

![新建 API 连接配置弹窗，显示接口、模型、密钥摘要与配置名称](/images/connections/01b-create-profile-dialog.png)

## 第三步：选择或导入角色卡 {#quick-character}

1. 点击顶栏的**角色管理**。
2. 点击列表中的已有角色进入对话，或点击**从文件导入角色**并从本地选取 `.png` 或 `.json` 角色卡文件。

![角色管理面板，展示角色卡字段与导入操作](/images/character-cards/01-character-editor.png)

## 第四步：发送首条消息 {#quick-first-message}

1. 在页面底部的消息输入框中输入开场内容。
2. 点击**发送**或按 `Enter` 键发送。

## 迁移已有 SillyTavern 数据 {#quick-migration}

- 从 PC、Linux、Docker 或 Termux 同端迁移：参阅[从 SillyTavern 迁移](/zh-CN/getting-started/migration/from-sillytavern)。
- 从 Termux 上的 SillyTavern 迁移到 Android APK：参阅[从 Termux 迁移到 APK](/zh-CN/getting-started/migration/from-termux)。

## 验证效果 {#quick-verify}

**API连接**显示已连接，已保存的配置名称出现在**API连接配置**下拉列表中，且所选角色在聊天窗口内正常回复。

:::

::: full

Luker 可运行在电脑、手机或服务器上。按需选用以下安装方式，并准备可用的 LLM API，例如 OpenAI、Claude、Google Gemini、OpenRouter 或本地推理服务。

## 独立 App

在原生应用中运行 Luker 界面。Full 完整版在应用内打包本地 Luker 服务，移动端同时提供用于连接已有远程服务器的 Lite 轻量版。

| 平台 | 获取方式 | 所需依赖 |
| --- | --- | --- |
| 桌面端：macOS、Windows、Linux | [桌面端 App](/zh-CN/getting-started/clients/desktop) | 无 |
| Android | [Android App](/zh-CN/getting-started/clients/android) | 无 |
| iOS | [自签名 IPA](/zh-CN/getting-started/clients/ios) | 一台电脑，用于首次安装 AltStore 或 SideStore |
| HarmonyOS | [从源码构建](/zh-CN/getting-started/clients/harmonyos) | Node.js >= 24.0、DevEco Studio |

iPhone 与 iPad 通过自签名 IPA 安装。

### 移动端 Full 与 Lite 版本

Android、iOS 与 HarmonyOS 均提供两个版本：

- **Full 完整版**：内置本地 Luker 服务，可在设备上独立运行，也可连接远程 Luker 服务器。
- **Lite 轻量版**：移除内置本地服务，安装包更小，专用于连接已部署的远程 Luker 服务器。Lite 使用独立的应用标识，可与完整版同时安装在同一台设备上。

桌面端应用内置本地服务。

## Docker

Luker 提供预构建的 Docker 镜像，适用于服务器或容器化部署，需要安装 Docker。

### 1. 创建 `docker-compose.yml`

在存放数据的目录下创建 `docker-compose.yml`：

```yaml
services:
  luker:
    image: ghcr.io/funnycups/luker:latest
    container_name: luker
    ports:
      - 127.0.0.1:8000:8000
    volumes:
      - ./plugins:/home/node/app/plugins
      - ./config:/home/node/app/config
      - ./data:/home/node/app/data
      - ./extensions:/home/node/app/public/scripts/extensions/third-party
    restart: unless-stopped
```

### 2. 启动容器

```bash
docker compose up -d
```

::: warning 端口绑定与安全防护
默认配置将端口绑定至 `127.0.0.1:8000`，仅允许本机访问。改为 `0.0.0.0:8000:8000` 开放远程访问前，须配置以下安全措施：

- **反向代理与 HTTPS**：通过 Nginx 等反向代理提供 HTTPS 加密。
- **启用登录鉴权**：开启 Basic Auth（`basicAuthMode: true`）或多用户登录（`enableUserAccounts: true`），详见[基础配置](/zh-CN/getting-started/deployment/configuration#认证与多用户)。
:::

### 3. 更新镜像

```bash
docker compose pull
docker compose up -d
```

## npm

通过全局 CLI 命令安装并启动 Luker，需要 Node.js >= 24.0。

### 1. 安装

```bash
npm install -g @funnycups/luker
```

安装预发布版或开发快照时，在包名后指定频道标签：

```bash
# 预发布版
npm install -g @funnycups/luker@rc

# release 分支最新开发快照
npm install -g @funnycups/luker@dev
```

::: tip SQLite 存储引擎
npm 11 默认跳过原生扩展的安装脚本。使用 SQLite 存储引擎时，安装命令附带 `--allow-scripts=better-sqlite3`：

```bash
npm install -g --allow-scripts=better-sqlite3 @funnycups/luker
```
:::

### 2. 启动服务

```bash
luker
```

### 3. 数据目录

`luker` 命令将配置文件、用户数据、服务端插件、备份与全局第三方扩展统一存放在应用数据目录下：

| 平台 | 路径 |
| --- | --- |
| macOS | `~/Library/Application Support/Luker` |
| Windows | `%LOCALAPPDATA%\Luker\Data` |
| Linux | `~/.local/share/Luker` |

### 4. 更新

发现新版本时，确认应用内更新提示即可安装目标版本，完成后重启 `luker` 进程。也可通过命令行直接更新：

```bash
npm install -g @funnycups/luker
```

## Git Clone

直接从源码仓库安装并手动更新，需要 Node.js >= 24.0 与 Git。

### 1. 克隆仓库

```bash
git clone https://github.com/funnycups/Luker.git
cd Luker
```

### 2. 安装依赖

```bash
npm install
```

### 3. 启动服务

```bash
node server.js
```

也可执行仓库提供的启动脚本，自动安装依赖并启动服务：

```bash
bash start.sh
```

::: tip 其他运行时
Luker 支持通过 Deno 或 Bun 启动：

```bash
# Deno
npm run start:deno

# Bun
npm run start:bun
```
:::

### 4. 更新

```bash
git pull
npm install
```

## 首次配置

### 访问 Luker

服务端启动完成后，在浏览器中访问：

```text
http://localhost:8000
```

::: tip 独立 App 用户
桌面端与移动端 Full 完整版启动后直接显示主界面。移动端 Lite 轻量版首次启动时提示输入远程 Luker 服务器地址。
:::

### 配置 API 连接并保存配置

1. 打开顶栏**API连接**面板。
2. 选择**聊天补全**或**文本补全**，并选择提供商。
3. 填入 API 密钥与可选的**API 接入点 → Base URL**，点击**连接**后选择模型。
4. 在下方**API连接配置 → 对话**中点击**新建一个API连接配置**，输入名称并保存。

保存**API连接配置**后，记忆图、多 Agent 编排、图像生成与 AI 插图、TTS NPC 对白归属、联网搜索与工作台均可在下拉框中选用该模型。详见[保存连接配置](/zh-CN/core/connections#保存连接配置)。

### 选择或导入角色卡

打开顶栏**角色管理**面板：

- 在角色列表中点击任意角色打开对话。
- 点击**从文件导入角色**，导入 `.png` 或 `.json` 格式的角色卡。

详见[角色卡基础](/zh-CN/core/characters/cards)。

### 发送首条消息

在底部消息输入框输入内容，点击**发送**或按 `Enter` 键发送。

## 从 SillyTavern 迁移

Luker 完整兼容 SillyTavern 数据格式，直接复制 `data/` 目录即可迁入，随时可迁回 SillyTavern。

::: warning 迁移前先备份
开始迁移前先备份 SillyTavern 的 `data/` 目录。
:::

- 服务端、桌面端、Docker 与 Termux 同端迁移：[从 SillyTavern 迁移](/zh-CN/getting-started/migration/from-sillytavern)
- Termux 上的 SillyTavern 迁移到 Android APK：[从 Termux 迁移到 APK](/zh-CN/getting-started/migration/from-termux)

## 下一步

- [API 连接](/zh-CN/core/connections) —— 配置大语言模型服务并保存连接配置
- [角色卡基础](/zh-CN/core/characters/cards) —— 导入、编辑与管理角色卡
- [从 SillyTavern 迁移](/zh-CN/getting-started/migration/from-sillytavern) —— 导入原有 SillyTavern 数据
- [用户设置与界面](/zh-CN/core/settings/user-settings) —— 调整外观、备份、同步与存储工具

:::
