# 快速开始

本指南将帮助你在几分钟内启动并运行 Luker。

Luker 可以运行在你自己的电脑或手机上。选择适合你的方式即可，只需准备所选方式对应的依赖。所有方式都需要一个可用的 LLM API（OpenAI、Claude、Google Gemini、本地模型等）。

## 独立 App

在原生应用中运行 Luker 界面。Full 完整版在应用内打包本地 Luker 服务，移动端还提供用于连接已有远程服务器的 Lite 轻量版。

| 平台 | 获取方式 | 所需依赖 |
| --- | --- | --- |
| 桌面端（macOS、Windows、Linux） | [桌面端 App](/zh-CN/guide/desktop) | 无 |
| Android | [Android App](/zh-CN/guide/android) | 无 |
| iOS | [自签名 IPA](/zh-CN/guide/ios) | 一台电脑，用于首次安装 AltStore 或 SideStore |
| HarmonyOS | [从源码构建](/zh-CN/guide/harmonyos) | Node.js >= 24.0、DevEco Studio |

iPhone 与 iPad 通过自签名 IPA 安装，不经过 App Store。

### 移动端 Full 与 Lite 版本

Android、iOS 与 HarmonyOS 均提供两个版本：

- **Full 完整版**：内置本地 Luker 服务，可在设备上独立运行，也可连接远程 Luker 服务器。
- **Lite 轻量版**：移除内置本地服务，安装包更小，专门用于连接已部署的远程 Luker 服务器。Lite 使用独立的应用标识，可与完整版同时安装在同一台设备上。

桌面端应用始终内置本地服务。

## Docker

适合服务器部署或希望开箱即用的用户。Luker 提供了预构建的 Docker 镜像，需要安装 Docker。

### 1. 创建 `docker-compose.yml`

在你希望存放数据的目录下创建 `docker-compose.yml`：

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
默认配置将端口绑定到 `127.0.0.1:8000`，仅允许本机访问。如需远程访问，请将 `127.0.0.1:8000:8000` 改为 `0.0.0.0:8000:8000`，并确保做好以下安全防护：

- **反向代理 + HTTPS**：通过 Nginx 等反向代理提供 HTTPS 加密
- **启用登录机制**：开启 Basic Auth（`basicAuthMode: true`）或多用户登录（`enableUserAccounts: true`），防止未授权访问。详见 [基础配置](/zh-CN/guide/configuration#认证与多用户)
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

如需安装预发布版或开发快照，可在包名后指定频道标签：

```bash
# 预发布版
npm install -g @funnycups/luker@rc

# release 分支最新开发快照
npm install -g @funnycups/luker@dev
```

::: tip SQLite 存储引擎
npm 11 默认跳过原生扩展的安装脚本。如需使用 SQLite 存储引擎，安装时附带 `--allow-scripts=better-sqlite3`：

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

适合希望自行管理和更新的用户，需要 Node.js >= 24.0 和 Git。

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

你也可以使用仓库提供的启动脚本，它会自动安装依赖并启动：

```bash
bash start.sh
```

::: tip 其他运行时
Luker 也支持通过 Deno 或 Bun 启动：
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

启动成功后，在浏览器中访问：

```
http://localhost:8000
```

::: tip 独立 App 用户
桌面端与移动端 Full 版本在打开后直接显示完整界面。移动端 Lite 版本首次启动时提示输入远程 Luker 服务器地址。
:::

### 配置 API 连接

首次进入 Luker 后，你需要配置至少一个 LLM API 才能开始对话：

1. 点击顶部的 **API 连接** 图标
2. 选择你的 API 类型（如 OpenAI、Claude 等）
3. 填入 API 地址和密钥
4. 测试连接是否成功

详细说明请参阅 [API 连接配置](/zh-CN/basics/connections)。

### 选择或导入角色卡

配置好 API 后，你可以：

- 从角色卡列表中选择一个角色开始对话
- 点击 **导入** 按钮，导入 `.png` 或 `.json` 格式的角色卡文件

了解更多请参阅 [角色卡基础](/zh-CN/basics/character-cards)。

## 从 SillyTavern 迁移

Luker 完全兼容 SillyTavern 的数据。如果你是 SillyTavern 用户，可以直接将 `data` 目录复制到 Luker 中使用。如果之后不想用 Luker 了，也可以随时降级回 SillyTavern，数据不会被破坏。

::: warning 备份提醒
虽然 Luker 兼容 SillyTavern 数据，但在迁移前仍建议做好备份。
:::

详细迁移指南请参阅 [从 SillyTavern 迁移](/zh-CN/guide/migration)。

## 下一步

- [配置 API 连接](/zh-CN/basics/connections) —— 连接你的 LLM 服务
- [了解角色卡](/zh-CN/basics/character-cards) —— 开始你的第一次角色扮演
- [从 SillyTavern 迁移](/zh-CN/guide/migration) —— 如果你是 SillyTavern 用户
- [了解用户设置新增功能](/zh-CN/features/user-settings-additions) —— 数据目录、备份、同步与存储工具
