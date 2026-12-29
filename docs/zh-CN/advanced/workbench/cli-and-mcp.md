# CLI 与 MCP 服务

::: tip CLI 与 MCP 服务的作用
通过 `luker-cli` 与内置 MCP 服务，可将 Claude Code、Codex、OpenCode、Cursor、Claude Desktop 等外部 AI 工具直接连接到运行中的 Luker，用于编写或修改角色卡与世界书、排查提示词与正则问题、检查聊天记录与页面状态，所有修改均支持随时撤销。
:::

::: quick
## 第一步：确认前置条件与接入方式 {#quick-choose}

本机需已安装 Node.js 24 或更新版本，且目标 Luker 处于运行状态。按你使用的 AI 工具选择对应路径：

- **终端 AI 编程工具**：使用 Claude Code、Codex、OpenCode 等可运行命令的工具，按下方**方式 A** 配置。
- **桌面或编辑器 MCP 客户端**：使用 Claude Desktop、Cursor、Windsurf 等不支持直接运行命令的工具，按下方**方式 B** 配置。

## 第二步：方式 A —— 接入 Claude Code、Codex 或 OpenCode {#quick-harness}

1. 在终端安装 `luker-cli` 与内置技能文件，让 AI 自动了解连接与操作方法：

```bash
npm install -g @funnycups/luker-cli
luker-cli skill install --target all
```

2. 打开你的 AI 工具，直接用自然语言告诉它你的 Luker 地址与任务，例如复制以下任意一句：

```text
连接 http://127.0.0.1:8000 上的 Luker，检查当前打开的角色卡和绑定世界书，列出存在关键词冲突的条目。
```

```text
连接 https://luker.example.com 上的 Luker，新建名为「星港档案员」的角色卡与配套绑定世界书，开启事务记录本次修改并展示差异摘要。
```

3. 完成首次授权：
   - 本机单用户 Luker 自动连通，无需额外登录。
   - 远程服务器或多用户 Luker 下，AI 会在对话中发来授权链接与核对码；在浏览器打开链接，核对页面代码一致后点击**批准**，再回复 AI 已批准即可继续。

![浏览器设备授权确认页面，展示核对码、客户端名称、当前帐户角色、令牌名称与有效期输入以及拒绝和批准按钮](/images/cli-and-mcp/01-device-auth-approve.png)

## 第三步：方式 B —— 接入 Claude Desktop、Cursor 或 Windsurf {#quick-mcp}

1. 连接远程或多用户 Luker 时，先在终端执行一次登录并在浏览器点击**批准**；本机单用户模式可跳过这一步：

```bash
npx -y @funnycups/luker-cli auth login --url https://luker.example.com
```

2. 打开客户端的 MCP 设置并写入以下配置：
   - **Claude Desktop**：在设置中打开 **Developer → Edit Config**，编辑 `claude_desktop_config.json`。
   - **Cursor**：在 **Settings → MCP** 中新增服务端配置。
   - **Windsurf**：在 MCP 配置面板中粘贴下方配置。

```json
{
  "mcpServers": {
    "luker": {
      "command": "npx",
      "args": ["-y", "@funnycups/luker-cli", "mcp"]
    }
  }
}
```

3. 重启客户端后，直接在对话框向 AI 下达指令，例如：

```text
查看我当前 Luker 的环境状态与最近一次提示词记录，查明「沉没哨塔」世界书条目为何没有触发。
```

## 第四步：查看变动、撤销与管理授权 {#quick-undo}

1. AI 保存改动后，已打开的 Luker 界面立即刷新显示最新内容。
2. 需要回退时，可直接让 AI 撤销刚完成的事务，或在 Luker 中打开**工作台 → 改动记录**逐条撤销。
3. 需要取消某个外部工具的访问权限时，打开**用户设置 → 帐户 → API 令牌**点击**吊销**即可。

![帐户 API 令牌管理面板，展示现有令牌的名称、前缀、创建时间、过期时间以及创建 API 令牌与吊销按钮](/images/cli-and-mcp/03-account-api-tokens.png)
:::

::: full
`luker-cli` 与内置 MCP 服务 `luker-cli mcp` 将 [AI 问问](/zh-CN/advanced/workbench/ai-assistant) 所用的数据读写、浏览器页面操作与事务撤销能力开放给外部 AI 工具。经由 CLI 或 MCP 保存的改动会实时刷新已打开的 Luker 界面，并可在**工作台 → 改动记录**中按轮次独立撤销。

## 安装

`luker-cli` 需要 Node.js 24 或更新版本：

- **独立轻量包**，适合连接远程、Docker、桌面端或移动端 Luker：
  ```bash
  npm install -g @funnycups/luker-cli
  luker-cli --help
  # 或免全局安装直接运行：
  npx -y @funnycups/luker-cli --help
  ```
- **随主包附带**：全局安装 `@funnycups/luker` 或在源码仓库执行 `npm link` 后，可直接调用 `luker-cli`。

## 接入外部 AI 工具

### 接入 Claude Code、Codex 与 OpenCode

对于具备终端命令能力的 AI 编程工具，推荐直接安装 `luker-cli` 及其配套技能文件。技能文件安装完成后，AI 会自动掌握登录授权流程、Luker 各类数据路径与事务撤销规范。

1. 安装命令行工具与技能文件：

```bash
npm install -g @funnycups/luker-cli

# 安装到 ~/.agents/skills/ 及本机已存在的 Claude Code、Codex、OpenCode 技能目录
luker-cli skill install --target all

# 也可只安装到指定目录：agents、claude、codex、opencode、project 或自定义 --dir
luker-cli skill install --target claude

# 也可通过开放 Agent Skills 工具直接从仓库安装
npx skills add funnycups/Luker
```

2. 在 AI 工具中直接下达自然语言任务。连接本机单用户 Luker 时会自动连通；连接远程或多用户 Luker 时，AI 会先发起浏览器授权并将授权链接与核对码发到对话里，你在浏览器核对代码后点击**批准**并回复 AI 已完成，即可开始执行任务。

以下指令示例可直接复制并替换为你的实际地址与素材名称：

- **排查世界书条目未触发与提示词构成**：

```text
连接 https://luker.example.com 上的 Luker，检查最近一次对话的提示词构成并做一次提示词组装模拟，查明「沉没哨塔」世界书条目为何没有触发。
```

- **创建角色卡、绑定世界书并附带可撤销事务**：

```text
在 Luker 中为新角色「星港档案员」创建角色卡和配套绑定世界书，把本次修改放进同一事务，完成后向我汇报差异摘要。
```

- **抓取页面截图与前端性能报告排查卡顿**：

```text
检查我当前打开的 Luker 浏览器页面，抓取一张当前画面截图和前端性能快照，定位造成输入卡顿的正则脚本或扩展并给出修复方案。
```

- **同步本地 CardApp 目录并核对界面效果**：

```text
把我当前目录下的 ./my-cardapp 同步到角色 Seraphina.png 的 CardApp 目录，然后截图确认页面渲染正常。
```

### 接入 Claude Desktop、Cursor、Windsurf 等 MCP 客户端

不具备终端执行能力的桌面端或编辑器客户端可通过内置 MCP 服务 `luker-cli mcp` 接入：

1. 若连接远程或多用户 Luker，先在本机终端登录一次并在浏览器点击**批准**；连接本机单用户 Luker 可跳过此步：

```bash
npx -y @funnycups/luker-cli auth login --url https://luker.example.com
```

2. 将以下配置写入目标客户端的 MCP 配置文件并重启客户端：
   - **Claude Desktop**：在设置中进入 **Developer → Edit Config** 编辑 `claude_desktop_config.json`。
   - **Cursor**：在 **Settings → MCP** 中添加配置。
   - **Windsurf**：在 MCP 设置中添加配置。

```json
{
  "mcpServers": {
    "luker": {
      "command": "npx",
      "args": ["-y", "@funnycups/luker-cli", "mcp"]
    }
  }
}
```

若已全局安装 `luker-cli`，可用命令直接打印配置片段；在无交互环境或需要为指定客户端固定账户时，可通过 `--include-env` 显式填入 `LUKER_URL` 与 `LUKER_TOKEN`：

```bash
luker-cli mcp print-config
luker-cli mcp print-config --npx
luker-cli mcp print-config --url https://luker.example.com --include-env
```

```json
{
  "mcpServers": {
    "luker": {
      "command": "luker-cli",
      "args": ["mcp"],
      "env": {
        "LUKER_URL": "https://luker.example.com",
        "LUKER_TOKEN": "<your-lkr-token>"
      }
    }
  }
}
```

重启客户端后，即可在对话中直接向客户端暴露 Luker 工具与内置技能文档，通过自然语言读写角色卡、世界书、预设、记忆图与聊天记录。

## 登录与凭据管理

### 本机单用户模式

Luker 运行在本机地址 `127.0.0.1`、`::1` 或 `localhost` 且处于单用户模式时，`luker-cli` 自动完成握手连接，无需创建令牌：

```bash
luker-cli env --url http://127.0.0.1:8000
```

未登录或未提供令牌时连接远程地址，客户端会立即拒绝请求。

### 浏览器授权

远程服务器与多用户部署推荐使用浏览器设备授权。在浏览器点击**批准**后，服务端为当前登录帐户签发个人访问令牌并直接保存至本机配置，终端输出与 AI 对话记录均不出现明文令牌：

```bash
# 终端交互登录：打印授权链接与核对码，等待浏览器批准后自动保存
luker-cli auth login --url https://luker.example.com

# 非阻塞流程：供外部 AI 工具先向用户发出授权链接，待批准后再领取凭据
luker-cli auth login start --url https://luker.example.com --json
luker-cli auth login finish --json
```

![浏览器设备授权确认页面，展示核对码、客户端名称、当前帐户角色、令牌名称与有效期输入以及拒绝和批准按钮](/images/cli-and-mcp/01-device-auth-approve.png)

![浏览器设备授权完成页面，提示客户端授权成功并可关闭当前标签页](/images/cli-and-mcp/02-device-auth-approved.png)

如需在自有外部程序、脚本或第三方客户端中接入该授权协议，完整接口规范见[设备授权与个人访问令牌](/zh-CN/development/device-auth)。

### 手动创建 API 令牌

CI、定时脚本或无浏览器环境可直接创建并传入 `lkr_` 个人访问令牌：

1. 在 Luker 中打开**用户设置 → 帐户 → API 令牌**，点击**创建 API 令牌**。
2. 填写便于辨识的令牌名称与可选有效天数，创建后立即复制完整令牌。
3. 保存到本机凭据文件：

```bash
luker-cli auth login --url https://luker.example.com --token lkr_...
```

![帐户 API 令牌管理面板，展示现有令牌的名称、前缀、创建时间、过期时间以及创建 API 令牌与吊销按钮](/images/cli-and-mcp/03-account-api-tokens.png)

凭据默认写入 `~/.config/luker/config.json`，也可通过 `LUKER_URL`、`LUKER_TOKEN`、`LUKER_HEADERS` 环境变量或单次参数 `--url`、`--token`、`-H` / `--header` 覆盖。修改浏览器登录密码或注销其他设备会话后，已签发的令牌保持有效；仅在**用户设置 → 帐户 → API 令牌**中点击**吊销**、令牌到期、重置数据或帐户停用删除时失效。

### 反向代理与 Cloudflare Access 自定义请求头

若 Luker 部署在 Cloudflare Access Service Token 或其他需要额外鉴权头的反向代理之后，可在登录时通过可重复的 `-H` / `--header` 参数传入代理请求头：

```bash
luker-cli auth login --url https://luker.example.com \
  -H "CF-Access-Client-Id: <client-id>" \
  -H "CF-Access-Client-Secret: <client-secret>"
```

通过 `-H` / `--header` 传入的自定义请求头与个人访问令牌会以 `0600` 权限写入 `~/.config/luker/config.json`，自动附带至所有 CLI 与 MCP 请求，包含 RFC 8628 设备码发现与轮询阶段，并严格按源隔离；通过 `--url` 切换服务器或遭遇跨源重定向时均不转发其他源的令牌与代理头。若需清空或替换已保存的代理头而保留登录状态，可在 `auth login` 中附带 `--clear-headers`。无交互与 MCP 客户端场景可设置 JSON 格式的 `LUKER_HEADERS` 环境变量，其仅在当次运行生效且不落盘，生效优先级依次为 `--header`、`LUKER_HEADERS` 与已保存配置。自定义请求头不会覆盖 Luker 自身的 `Authorization: Bearer <token>` 与 CSRF 请求头，`auth status` 与 `mcp print-config` 仅展示请求头名称而不输出明文密钥。

常用令牌管理命令：

```bash
luker-cli auth status
luker-cli auth token list
luker-cli auth token create --label "codex-workstation" --expires-in-days 90
luker-cli auth token revoke <tokenId>
luker-cli auth logout
```

## 常用命令参考

除交由 AI 自动调用外，也可在终端直接使用 `luker-cli` 进行排查与脚本自动化。所有子命令均支持 `--url`、`--token`、`-H` / `--header`、`--tab <tabId>`、`--session <sessionId>` 与 `--json` 参数。

### 环境检查与技能查阅

查看服务器连通性、客户端与服务端版本、本地过期技能状态、已连接浏览器标签页、已启用扩展与管理员状态：

```bash
luker-cli env --json
```

当本地 `luker-cli` 的语义化版本号低于所连接的 Luker 服务端，或本地已安装的 `luker-cli` `SKILL.md` 内容与当前 CLI 内置版本不一致时，`luker-cli` 在命令成功与失败时均会向标准错误输出升级提示，且不干扰标准输出与 `--json` 结果；设置环境变量 `LUKER_NO_UPDATE_NOTICE=1` 可关闭提示。

列出、阅读或检索工作台内置技能、用户技能与已启用扩展声明的技能：

```bash
luker-cli skill list
luker-cli skill read luker-vfs-and-schemas
luker-cli skill read orchestrator
luker-cli skill search "floor_state"
luker-cli skill export-harness
```

### 数据读写命令

Luker 运行期间，应通过 `luker-cli` 读写角色卡、世界书、预设、聊天与扩展配置，切勿直接修改磁盘上的 `data/` 目录或数据库。经由 `luker-cli` 写入的数据会自动校验格式、同步刷新已打开的浏览器标签页，并支持事务撤销。

| 命令 | 用途 |
|------|------|
| `luker-cli ls [path] [-r]` | 列出目录条目，默认路径为 `/` |
| `luker-cli stat <path>` | 查看路径元信息 |
| `luker-cli read <path>` | 带行号分页读取文本，支持 `--offset`、`--limit` 与 `--raw` |
| `luker-cli cat <path>` | 原样输出文件字节流，适合管道传给 `jq` 或重定向保存 |
| `luker-cli write <path> [content]` | 通过参数、`--file` 或标准输入创建与覆盖 UTF-8 文件，或加 `--delete` 删除 |
| `luker-cli edit <path>` | 精确锚点文本替换，支持 `--old`、`--new`、`--replace-all` 与 `--edits-file` |
| `luker-cli rm <path> [-r] [-f]` | 删除文件或目录 |
| `luker-cli mv <src> <dest>` | 移动或原子重命名资源 |
| `luker-cli mkdir <path> [-p]` | 创建目录 |
| `luker-cli cp <src> <dest> [-r]` | 在本地路径、`vfs:/...` 与 `-` 标准流之间双向复制二进制文件或整个目录树 |
| `luker-cli bash [command]` | 在服务端沙箱中直接执行 `rg`、`grep`、`jq`、`sed`、`awk`、`find`、`diff` 管道检索 |

常用示例：

```bash
# 上传本地 CardApp 目录或角色头像图片
luker-cli cp -r ./my-cardapp vfs:/character/by-avatar/hero.png/card-app
luker-cli cp ./portrait.png vfs:/character/by-avatar/hero.png/avatar.png

# 通过标准输入执行服务端检索，避免多层引号转义
luker-cli bash <<'EOF'
rg -n "银桦林" /worldbooks/all/*/entries /character/by-avatar
EOF
```

### 改动历史与撤销

所有持久化写入（`edit`、`write`、`cp`、`rm`、`mv`、`mkdir` 以及包含写入操作的 `bash`）都会自动记录一条可撤销事务并在输出中返回 `turnId`。单次 `luker-cli bash` 内的多次写入以及 `luker-cli cp -r` 目录上传会自动合并为同一条原子事务，并实时出现在**工作台 → 改动记录**中支持按 `CLI` / `MCP` 来源筛选：

```bash
# 查看已记录的改动事务列表
luker-cli tx list

# 查看指定事务的统一差异
luker-cli tx diff <turnId>

# 按三路合并回退整轮改动，或通过 --resource 指定部分资源回退
luker-cli undo <turnId>
```

### 实时页面操作与 REST 接口

当浏览器已打开 Luker 标签页时，可通过 `luker-cli page <action>` 直接调用实时页面动作，执行 `luker-cli page --help` 查看完整动作与参数列表：

```bash
# 免上游请求的提示词组装与世界书触发模拟
luker-cli page prompt_simulate

# 截取当前页面画面并保存到本地文件
luker-cli page app_capture --out ./shot.jpg

# 在活跃标签页中调用扩展注册的运行时接口
luker-cli page app_evaluate --file ./inspect-graph.js
```

对于聊天导出、合并拆分、分词计数、回收站恢复、备份与中止生成等操作，可通过 `luker-cli api` 以当前帐户权限直接调用对应 `/api/*` 接口：

```bash
luker-cli api POST /api/stats/get
luker-cli api POST /api/chats/export -d '{"avatar_url":"Seraphina.png","file":"chat.jsonl","format":"jsonl"}' -o ./chat.jsonl
```

### 诊断快捷命令

| 命令 | 说明 |
|------|------|
| `luker-cli logs [frontend\|server] [-n N]` | 读取前端控制台日志或管理员专属服务端日志 |
| `luker-cli inspect [list\|show\|messages\|tools\|reply] [requestId]` | 查看已捕获的模型请求记录，`requestId` 默认为 `latest` |
| `luker-cli perf frontend [--profile <ms>]` | 读取浏览器实时性能快照或执行前端性能采样 |
| `luker-cli perf backend` | 读取管理员专属服务端进程与内存诊断指标 |
| `luker-cli perf heap [-o file.heapsnapshot]` | 采集管理员专属服务端堆快照并下载到本地 |

## MCP 工具与资源一览

`luker-cli mcp` 对外提供以下工具：

| 工具 | 能力 |
|------|------|
| `luker_vfs_read` | 按行读取文本、列举目录与查询路径元信息 |
| `luker_vfs_edit` | 执行单条或批量精确锚点替换，返回差异块或锚点诊断 |
| `luker_vfs_write` | 写入文本或 Base64 二进制内容、删除、移动与新建目录 |
| `luker_vfs_bash` | 在服务端沙箱中执行检索与过滤管道 |
| `luker_page_action` | 调用实时浏览器页面动作，其中 `app_capture` 直接返回图像内容块 |
| `luker_api` | 以当前帐户权限调用 `/api/*` 接口 |
| `luker_turn` | 查看改动历史与差异摘要，并按 `turn_id` 执行三路无损撤销 |

同时提供以下只读 MCP 资源：

- `luker://env` —— 运行环境、活跃浏览器标签页状态、已启用扩展与管理员标识
- `luker://skills/index` —— 用户技能、工作台技能与已启用扩展技能的目录索引
- `luker://skills/{path}` —— 读取指定技能正文或参考文档

## 帐户权限

`luker-cli` 与 `luker-cli mcp` 使用当前授权帐户的身份访问 Luker，可见数据与可操作范围与网页端保持一致。多用户模式下，普通帐户仅可读写自己的角色卡、世界书、聊天记录、预设、设置与前端日志；服务端日志、后端性能、堆快照与服务器配置仅对管理员开放。单用户模式下本地唯一帐户拥有管理员权限。

## 相关页面

- [AI 问问](/zh-CN/advanced/workbench/ai-assistant) —— 工作台内置的实时排障与全能创作 agent
- [工作台概览与配置](/zh-CN/advanced/workbench/) —— 改动记录、跨刷新撤销与工作台配置
- [技能](/zh-CN/advanced/skills/) —— 跨作用域创作与管理可复用技能
- [前端插件开发](/zh-CN/development/frontend-plugin) —— 在 `manifest.json` 中声明扩展 `skills` 并监听 `VFS_MUTATED`
- [后端插件开发](/zh-CN/development/server-plugin) —— 在服务端插件中调用 `context.ai` 服务
- [设备授权与个人访问令牌](/zh-CN/development/device-auth) —— 供第三方客户端与外部脚本接入的完整认证与接口文档
:::
