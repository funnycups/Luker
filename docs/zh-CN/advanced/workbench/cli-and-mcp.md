# CLI 与 MCP 服务

::: tip CLI 与 MCP 服务的作用
`luker-cli` 与内置 stdio MCP 服务 `luker-cli mcp` 将 [AI 问问](/zh-CN/advanced/workbench/ai-assistant) 所依赖的服务端虚拟文件系统、浏览器页面桥接与三路无损撤销事务能力开放给 Claude Code、Codex、OpenCode 等外部 AI 编程 harness 及支持 MCP 的桌面客户端，全程遵循当前认证账户的完整权限边界。
:::

## 前置条件与安装

`luker-cli` 需要 Node.js 24 或更新版本，同时提供独立轻量包与主包内置两种方式：

- **独立 CLI 包**，适合连接远程、Docker、桌面端应用或移动端运行的 Luker 实例：
  ```bash
  npm install -g @funnycups/luker-cli
  luker-cli --help
  # 或免全局安装直接运行：
  npx -y @funnycups/luker-cli --help
  ```
- **随主包附带**：全局安装 `@funnycups/luker` 或在克隆仓库中执行 `npm link` 后，可直接调用 `luker-cli`，也可在源码目录执行 `node src/cli/index.js --help`。

## 认证与安全模型

`luker-cli` 通过 HTTP 连接运行中的 Luker 服务器，并依据部署模式提供以下认证方式：

### 本地单用户模式

当服务器处于单用户模式且目标地址为本机回环地址 `127.0.0.1`、`::1` 或 `localhost` 时，`luker-cli` 无需创建个人访问令牌，自动执行标准的 `GET /csrf-token` 握手并在请求中携带会话 Cookie 与 `x-csrf-token` 请求头。

```bash
luker-cli env --url http://127.0.0.1:8000
```

在未提供令牌的情况下连接任意非回环地址时，客户端会立即拒绝请求。

### 浏览器设备授权

Luker 实现了遵循 RFC 8628 标准的 **OAuth 2.0 Device Authorization Grant** 与 RFC 8414 元数据发现接口 `/.well-known/oauth-authorization-server`。在浏览器中点击批准后，服务端为当前登录帐户签发标准个人访问令牌并静默保存至本机，全程不会在终端输出或对话上下文中暴露明文令牌：

- **终端交互登录**：执行一条命令输出授权链接与核对码，等待浏览器批准后自动保存凭据：
  ```bash
  luker-cli auth login --url https://luker.example.com
  ```
- **非阻塞两步登录**：供外部 AI agent harness 使用，避免命令行等待期间无法向用户发送链接：
  ```bash
  # 第一步：立即返回授权链接与核对码，并将设备码以 0600 权限暂存本机
  luker-cli auth login start --url https://luker.example.com --json

  # 在浏览器打开链接、核对页面显示代码一致并点击批准

  # 第二步：静默领取令牌并写入 ~/.config/luker/config.json，不打印明文令牌
  luker-cli auth login finish --json
  ```

![浏览器设备授权确认页面，展示核对码、客户端标识、当前帐户角色、令牌名称与有效期输入以及拒绝和批准按钮](/images/cli-and-mcp/01-device-auth-approve.png)

![浏览器设备授权完成页面，提示客户端授权成功并可关闭当前标签页](/images/cli-and-mcp/02-device-auth-approved.png)

- **第三方外部程序接入**：任意语言的外部工具、脚本或标准 OAuth 2.0 Device Flow 客户端库均可免预注册直连 Luker，完整端点字段、错误码与代码示例详见[设备授权与个人访问令牌](/zh-CN/development/device-auth)。

### 手动个人访问令牌

CI 或无浏览器自动化场景可直接传入 `lkr_` 前缀个人访问令牌：

1. 在 Luker 界面中打开**帐户 → API 令牌**，点击**创建 API 令牌**。
2. 填写便于辨识的令牌名称与可选的有效天数，生成后立即复制完整令牌。
3. 使用 `luker-cli` 登录并保存凭据：
   ```bash
   luker-cli auth login --url https://luker.example.com --token lkr_...
   ```

![帐户 API 令牌管理面板，展示现有令牌的名称、前缀、创建时间、过期时间以及创建与吊销按钮](/images/cli-and-mcp/03-account-api-tokens.png)

凭据默认写入 `~/.config/luker/config.json` 并设置为仅当前系统用户可读写。也可通过 `LUKER_URL` 与 `LUKER_TOKEN` 环境变量，或在单次命令中传入 `--url` 与 `--token` 覆盖。

- **独立生命周期**：无论经由浏览器设备授权还是手动创建的个人访问令牌，均与浏览器会话解耦；修改登录密码或注销其他浏览器会话后令牌持续有效，仅在**帐户 → API 令牌**中显式吊销、到期、禁用账户或删除账户时失效。
- **令牌管理命令**：
  ```bash
  luker-cli auth status
  luker-cli auth token list
  luker-cli auth token create --label "codex-workstation" --expires-in-days 90
  luker-cli auth token revoke <tokenId>
  luker-cli auth logout
  ```

## 命令行参考

所有子命令均支持 `--url`、`--token`、`--turn <turnId>`、`--tab <tabId>`、`--session <sessionId>` 与 `--json` 选项。

### 环境检查与技能发现

先检查服务器连通性、当前活跃浏览器标签页状态、已启用扩展与管理员身份：

```bash
luker-cli env --json
```

列出、查阅或检索工作台内置技能、用户技能以及已启用扩展声明的技能：

```bash
luker-cli skill list
luker-cli skill read luker-vfs-and-schemas
luker-cli skill read orchestrator
luker-cli skill search "floor_state"
```

将内置的 harness 技能文档安装到本机 AI 编程工具目录，供外部 agent 自动学习设备授权与虚拟文件系统操作规范：

```bash
# 默认安装到 ~/.agents/skills/luker-cli/SKILL.md
luker-cli skill install

# 指定目标（agents | claude | codex | opencode | project | all）或自定义 --dir
luker-cli skill install --target all

# 也可通过开放 Agent Skills 工具直接从仓库安装：
npx skills add funnycups/Luker

# 或仅将原始 SKILL.md 输出到标准输出：
luker-cli skill export-harness
```

### 虚拟文件系统原语

服务器运行期间，应通过虚拟文件系统命令读写持久化数据，切勿直接修改磁盘上的 `data/` 文件或数据库。经由虚拟文件系统的写入会自动完成跨存储引擎校验、触发已打开浏览器页面的实时热刷新，并接入三路撤销事务账本。

| 命令 | 用途 |
|------|------|
| `luker-cli ls [path] [-r]` | 列出虚拟文件系统目录条目，默认路径为 `/` |
| `luker-cli stat <path>` | 查看路径元信息 |
| `luker-cli read <path>` / `cat` | 按行读取文本内容，支持 `--offset` 与 `--limit`，或加 `--raw` 输出原始字节流 |
| `luker-cli write <path> [content]` | 通过参数、`--file` 或标准输入创建与覆盖 UTF-8 文件，或加 `--delete` 删除 |
| `luker-cli edit <path>` | 精确锚点文本替换，支持 `--old`、`--new`、`--replace-all` 与 `--edits-file` |
| `luker-cli rm <path> [-r] [-f]` | 删除文件或目录 |
| `luker-cli mv <src> <dest>` | 移动或原子重命名虚拟文件系统资源 |
| `luker-cli mkdir <path> [-p]` | 创建目录 |
| `luker-cli cp <src> <dest> [-r]` | 在本地宿主机路径、`vfs:/...` 与 `-` 标准流之间双向复制二进制文件或整个目录树 |
| `luker-cli bash [command]` | 在服务端沙箱中直接对虚拟文件系统执行 `rg`、`grep`、`jq`、`sed`、`awk`、`find`、`diff` 管道检索 |

常用示例：

```bash
# 上传本地 CardApp 目录或角色头像图片
luker-cli cp -r ./my-cardapp vfs:/characters/by-avatar/hero.png/cardapp
luker-cli cp ./portrait.png vfs:/characters/by-avatar/hero.png/avatar.png

# 通过标准输入传入服务端沙箱检索脚本，避免多层引号转义
luker-cli bash <<'EOF'
rg -n "银桦林" /worldbooks/all /character/by-avatar
EOF
```

### 事务管理与三路无损撤销

对多文件或高影响改动启用事务，可在提交后审阅统一差异，并在需要时按轮次或指定资源执行三路无损撤销，同时保留之后在其他位置做的独立修改：

```bash
export LUKER_TURN_ID="$(luker-cli tx begin --json | jq -r .turnId)"

luker-cli edit /settings/global_variables.json \
  --old '"chapter": "1"' \
  --new '"chapter": "2"'

luker-cli tx commit "$LUKER_TURN_ID"
luker-cli tx diff "$LUKER_TURN_ID"

# 回退整轮改动，或通过 --resource 指定部分资源回退：
luker-cli undo "$LUKER_TURN_ID"
```

执行 `luker-cli tx list` 可查看历史事务记录。

### 浏览器页面桥接与 REST 透传

当 `luker-cli env` 显示 `pageConnected: true` 时，可直接调用已连接浏览器标签页的实时动作：

```bash
# 免上游请求的提示词组装与世界书触发模拟
luker-cli page prompt_simulate

# 截取当前页面画面并保存到本地文件
luker-cli page app_capture --out ./shot.jpg

# 在活跃标签页中调用扩展通过 registerExtensionApi 注册的运行时接口
luker-cli page app_evaluate --file ./inspect-graph.js
```

对于未映射为虚拟文件的服务端操作，例如聊天分支拆分合并、分词计数、数据清理、回收站恢复、备份导出、中止生成或管理员堆快照，通过 `luker-cli api` 以当前账户权限直接调用任意 `/api/*` 接口：

```bash
luker-cli api GET /api/stats/get
luker-cli api POST /api/chats/export -d '{"avatar_url":"Seraphina.png","file":"chat.jsonl"}' -o ./chat.jsonl
```

### 诊断快捷命令

| 命令 | 说明 |
|------|------|
| `luker-cli logs [frontend\|server] [-n N]` | 读取前端控制台日志或管理员专属服务端日志 |
| `luker-cli inspect [list\|show\|messages\|tools\|reply] [requestId]` | 检查已捕获的模型请求记录，`requestId` 默认为 `latest` |
| `luker-cli perf frontend [--profile <ms>]` | 读取浏览器实时性能快照或执行前端性能采样 |
| `luker-cli perf backend` | 读取管理员专属服务端进程、存储引擎与内存诊断指标 |
| `luker-cli perf heap [-o file.heapsnapshot]` | 触发管理员专属 Node.js 堆快照采集并下载到本地 |

## MCP 服务

不具备本地命令行能力的客户端可通过 `luker-cli mcp` 以 stdio 协议接入 Luker。

### 生成客户端配置

执行 `print-config` 直接输出可粘贴的 `mcpServers` 配置片段：

```bash
# 本地单用户模式，或已通过 luker-cli auth login 保存凭据
luker-cli mcp print-config

# 输出免全局安装的 npx 轻量包配置片段
luker-cli mcp print-config --npx

# 远程或多用户实例，显式附带环境变量占位项
luker-cli mcp print-config --url https://luker.example.com --include-env
```

输出示例：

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

将上述片段写入目标 MCP 客户端的配置即可启用。

### 暴露的工具与只读资源

stdio MCP 服务与 `luker-cli` 共用同一套客户端 SDK，对外提供以下核心工具：

| 工具 | 能力 |
|------|------|
| `luker_vfs_read` | 执行 `read` 按行读取、`list` 目录枚举与 `stat` 路径元信息查询 |
| `luker_vfs_edit` | 执行单条或有序批量精确锚点替换，返回差异块或结构化锚点诊断 |
| `luker_vfs_write` | 执行 `write` 文本写入、`write_base64` 二进制写入、`delete`、`mv` 与 `mkdir` |
| `luker_vfs_bash` | 在服务端沙箱中对虚拟文件系统与 `/scratch` 执行 Bash 管道检索 |
| `luker_page_action` | 调用实时浏览器页面桥接动作，其中 `app_capture` 会直接返回 MCP 图像内容块 |
| `luker_api` | 以当前账户权限透传调用任意 `/api/*` HTTP 接口 |
| `luker_turn` | 管理事务生命周期，涵盖 `begin`、`list`、`summary`、`finalize` 与 `revert` |

同时暴露以下只读 MCP 资源：

- `luker://env` —— 运行环境、活跃浏览器标签页指针、已启用扩展与管理员状态
- `luker://skills/index` —— 用户技能、工作台技能与已启用扩展技能的紧凑索引
- `luker://skills/{path}` —— 读取 `/skills/` 下的任意技能正文或参考文档

## 多用户权限与管理员边界

`luker-cli` 与 `luker-cli mcp` 执行与浏览器会话完全一致的服务端访问控制：

- **按账户严格隔离**：所有虚拟文件系统读写、已捕获请求记录、活跃生成列表与前端日志均限定在当前认证账户作用域内。
- **服务端内部信息仅对管理员开放**：多用户模式下，普通账户访问 `/runtime/perf/server.json`、`/runtime/logs/server.log`、`/runtime/code/server/`、`/admin/config.yaml` 与 `/api/debug/capture/*` 时均返回权限拒绝，对应目录项在列目录时自动隐藏，且 `/env.json` 不输出 `storageEngine`。单用户模式下本机唯一账户拥有管理员权限。

## 相关页面

- [AI 问问](/zh-CN/advanced/workbench/ai-assistant) —— 工作台内置的实时排障与全能创作 agent
- [工作台概览与配置](/zh-CN/advanced/workbench/) —— 改动记录、跨刷新撤销与工作台配置
- [技能](/zh-CN/advanced/skills/) —— 跨作用域创作与管理可复用技能
- [前端插件开发](/zh-CN/development/frontend-plugin) —— 在 `manifest.json` 中声明扩展 `skills` 并监听 `VFS_MUTATED`
- [后端插件开发](/zh-CN/development/server-plugin) —— 在服务端插件中调用 `context.ai` 虚拟文件系统服务
- [设备授权与个人访问令牌](/zh-CN/development/device-auth) —— 供外部客户端接入的 RFC 8628 与 RFC 8414 完整协议规范
