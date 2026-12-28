# 从 SillyTavern 迁移

::: tip 完整兼容 SillyTavern 数据
Luker 直接读取 SillyTavern 的角色卡、聊天记录、世界书、预设、人设、API 密钥与第三方扩展；复制数据目录并迁移自定义配置即可完成切换。
:::

::: info 适用范围
本指南适用于 PC、Linux、Docker 及 Termux 上的 SillyTavern 迁至同环境 Luker，两端共享文件系统。Android 上从 Termux 上的 SillyTavern 迁至 Luker APK，按[从 Termux 迁移到 APK](/zh-CN/getting-started/migration/from-termux)操作。
:::

::: quick

## 第一步：停止 SillyTavern 并备份数据 {#quick-backup}

1. 停止正在运行的 SillyTavern 服务，在原窗口按 `Ctrl + C` 或停止对应 Docker 容器。
2. 先将原 `SillyTavern/data` 文件夹复制一份备份为 `SillyTavern-data-backup`，可通过下方方式一图形界面直接复制粘贴，或通过方式二终端命令备份。

## 第二步：安装 Luker 并确认数据目录 {#quick-install}

按[快速开始](/zh-CN/getting-started/quick-start)安装 Luker（支持独立 App、npm 命令行、Git Clone 或 Docker），记录 Luker 的数据目录路径：

- **桌面端 App / npm 全局命令 `luker`**：
  - Windows：`%LOCALAPPDATA%\Luker\Data\data`
  - macOS：`~/Library/Application Support/Luker/data`
  - Linux：`~/.local/share/Luker/data`
- **Git Clone**：仓库内的 `Luker/data`
- **Docker**：`docker-compose.yml` 同级目录下的 `./data`

## 第三步：复制数据目录与全局扩展 {#quick-copy}

任选**方式一**图形界面文件管理器操作，或**方式二**终端命令复制。

### 方式一：通过文件资源管理器或访达直接复制粘贴 {#quick-copy-gui}

- **Windows 文件资源管理器**：
  1. 打开文件资源管理器，进入原 `SillyTavern\data` 文件夹。
  2. 按 `Ctrl + A` 全选里面的子文件夹如 `default-user`，按 `Ctrl + C` 复制。
  3. 再打开一个文件资源管理器窗口，点击顶部路径栏，粘贴 Luker 的数据路径如 `%LOCALAPPDATA%\Luker\Data\data` 或 `Luker\data` 后按 `Enter`。
  4. 按 `Ctrl + V` 粘贴，出现同名提示时选择合并与替换。
  5. 如安装了全局第三方扩展，同样将 `SillyTavern\public\scripts\extensions\third-party` 内文件夹复制到 Luker 对应扩展目录。
- **macOS 访达**：
  1. 在访达中打开原 `SillyTavern/data` 文件夹，按 `Cmd + A` 全选并按 `Cmd + C` 复制。
  2. 按 `Cmd + Shift + G`，粘贴 `~/Library/Application Support/Luker/data` 或你的 `Luker/data` 路径后按 `Enter`。
  3. 按 `Cmd + V` 粘贴进 Luker 的 `data` 目录。
  4. 如安装了全局第三方扩展，按同样方式复制 `SillyTavern/public/scripts/extensions/third-party` 内容。

### 方式二：通过终端或 PowerShell 复制 {#quick-copy-cli}

1. 打开终端并切换至包含 `SillyTavern/` 的上级目录：
   - **Windows**：按 `Win + R`，输入 `powershell` 后按 `Enter`，使用 `cd` 进入上级目录。
   - **macOS**：按 `Cmd + Space`，搜索并打开「终端」，使用 `cd` 进入上级目录。
   - **Linux / Termux**：打开系统终端并 `cd` 至上级目录。
2. 执行备份与复制命令；若使用 npm 安装或自定义了 `dataRoot`，将命令中的 `Luker/data` 替换为实际路径：

   **macOS / Linux / Termux：**

   ```bash
   cp -r SillyTavern/data/ SillyTavern-data-backup/
   cp -r SillyTavern/data/* Luker/data/
   cp -r SillyTavern/public/scripts/extensions/third-party/* Luker/public/scripts/extensions/third-party/
   ```

   **Windows PowerShell：**

   ```powershell
   Copy-Item -Recurse -Path .\SillyTavern\data -Destination .\SillyTavern-data-backup
   Copy-Item -Recurse -Force -Path .\SillyTavern\data\* -Destination .\Luker\data\
   Copy-Item -Recurse -Force -Path .\SillyTavern\public\scripts\extensions\third-party\* -Destination .\Luker\public\scripts\extensions\third-party\
   ```

## 第四步：迁入 `config.yaml` 自定义配置 {#quick-config}

1. 用文本编辑器并排打开原 `SillyTavern/config.yaml` 与 Luker 默认 `config.yaml`。
2. 仅将先前修改过的字段如 `port`、`requestProxy`、`basicAuthMode`、`enableUserAccounts` 或 `whitelist` 填入 Luker 的 `config.yaml` 并保存；也可先启动 Luker，在**用户设置 → 管理员面板 → 后端 → 配置**中可视化调整，详见[管理员面板](/zh-CN/getting-started/deployment/admin-panel#visual-config-center)。

## 第五步：启动 Luker {#quick-launch}

直接打开 Luker 桌面端 App，或在终端启动服务并在浏览器访问 `http://localhost:8000`：

```bash
# Git Clone 安装
cd Luker
node server.js

# npm 全局安装
luker
```

## 验证效果 {#quick-verify}

打开 Luker 的**角色管理**、**世界信息**、**预设面板**与**API连接**，确认角色卡、聊天记录、世界书、预设、人设与 API 密钥均已正常加载。

:::

::: full

## 迁移步骤

### 1. 备份现有数据

迁移前先备份 SillyTavern 的 `data/` 目录：

```bash
cp -r SillyTavern/data/ SillyTavern-data-backup/
```

### 2. 安装 Luker

按照[快速开始](/zh-CN/getting-started/quick-start)中的步骤安装 Luker。

### 3. 复制数据目录

将 SillyTavern 的 `data/` 目录内容复制到 Luker 的数据根目录，默认为 `./data`：

```bash
cp -r SillyTavern/data/* Luker/data/
```

如果在 `config.yaml` 中自定义了 `dataRoot`，复制到对应路径。

### 4. 迁移配置文件

以 Luker 默认 `config.yaml` 为基础，将原 SillyTavern `config.yaml` 中的自定义项逐项迁入。

### 5. 迁移第三方扩展

若已安装全局第三方扩展，复制扩展目录至 Luker：

```bash
cp -r SillyTavern/public/scripts/extensions/third-party/* Luker/public/scripts/extensions/third-party/
```

### 6. 复制多用户数据

启用多用户模式（`enableUserAccounts: true`）时，每个帐户的数据存放在 `data/<用户名>/` 子目录中，目录结构与 SillyTavern 一致，直接复制即可。

### 7. 启动 Luker

```bash
node server.js
```

首次启动时，Luker 自动识别并加载原有数据。

## 数据兼容性

Luker 直接兼容 SillyTavern 数据格式，以下数据类型均可直接使用：

| 数据类型 | 兼容性 | 说明 |
| --- | --- | --- |
| 角色卡（PNG/JSON） | 完全兼容 | 支持 V1/V2 规范 |
| 聊天记录（.jsonl） | 完全兼容 | 增量同步端点向下兼容 |
| 世界书（World Info） | 完全兼容 | 条目格式不变 |
| 预设 | 完全兼容 | 加载时自动分离连接参数 |
| 用户人设（Persona） | 完全兼容 | —— |
| 扩展设置 | 完全兼容 | 第三方扩展沿用相同加载机制 |
| 群聊 | 完全兼容 | —— |
| API 密钥（secrets） | 完全兼容 | `secrets.json` 格式不变 |

## Luker 状态文件

运行期间，Luker 在数据目录中生成额外的**状态文件**用于存放独有功能数据：

- `.luker-state.<chat_id>.json` —— 聊天状态文件，存放增量同步的完整性校验值等。
- 角色卡状态文件 —— 存放角色绑定预设、记忆图数据与编辑会话。
- 预设状态文件 —— 存放预设关联的世界书与扩展状态。

原有 SillyTavern 数据文件保持原格式不变；迁回 SillyTavern 时忽略这些状态文件即可。

## 注意事项

1. **Node.js 版本**：Luker 要求 Node.js >= 24.0，迁移前先确认运行环境版本。
2. **第三方扩展**：Luker 从 `public/scripts/extensions/third-party/` 加载全局第三方扩展，加载机制与 SillyTavern 一致。
3. **配置文件**：SillyTavern 的 `config.yaml` 与 Luker 格式兼容，Luker 新增了 `sso`、`hostWhitelist` 等配置段，`requestProxy` 等原有字段直接沿用。建议基于 Luker 默认 `config.yaml` 迁入自定义项，或启动后在**管理员面板 → 后端 → 配置**中调整，详见[管理员面板](/zh-CN/getting-started/deployment/admin-panel#visual-config-center)与[基础配置](/zh-CN/getting-started/deployment/configuration)。
4. **预设解耦**：Luker 将 API 连接参数与聊天补全预设分离，迁移后的预设在加载时自动分类并照常生效。
5. **迁回 SillyTavern**：原 SillyTavern 数据格式未被改写，随时可将 `data/` 迁回 SillyTavern；记忆图与多 Agent 编排等 Luker 独有功能产生的数据仅在 Luker 中可用。
6. **Docker 部署**：参照[快速开始](/zh-CN/getting-started/quick-start)中的 `docker-compose.yml` 模板，将迁移后的 `data/`、`config/`、`plugins/` 与 `extensions/` 挂载为数据卷。

:::
