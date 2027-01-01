# 管理员面板

::: tip 管理员面板的作用
在浏览器中修改服务端配置、编辑 `config.yaml`、管理自动备份与空间清理、切换存储后端、安装服务端插件，以及管理多用户账户、第三方登录、存储配额与全站公告。
:::

::: quick

## 第一步：打开管理员面板 {#quick-open}

1. 点击顶栏**用户设置**，再点击**管理员面板**。
2. 在面板顶部点击**后端**。

单用户模式直接可用，无需额外设置；多用户模式需使用管理员账号登录。

![管理员面板中的后端管理列表，展示认证与限额、公告、存储管理、备份设置、服务端插件、配置与存储后端](/images/admin-panel/01-admin-server-menu.png)

## 第二步：搜索并修改配置项 {#quick-config}

1. 点击**配置**进入可视化配置页。
2. 在顶部搜索框中输入关键词，例如 `代理`、`局域网`、`端口` 或 `白名单`，点击搜索结果跳转至对应配置项，或直接点击下方分类卡片浏览。
3. 完成修改后，点击右下角**保存**。

![可视化配置中心总览，展示搜索栏、原始 YAML 入口与配置分类卡片](/images/admin-panel/02-config-center-hub.png)

## 第三步：根据标识判断是否重启 {#quick-restart}

- 无特殊标识的配置项在保存后立即生效。
- 标题旁标注**需要重启**的配置项在保存后会于页面顶部显示待重启提示条。退出并重新启动 Luker，或在终端与 Docker 中重启服务即可生效。

![网络与代理配置页，展示展开的待重启横幅、需要重启徽章与可视化开关](/images/admin-panel/03-config-section-pending.png)

## 后端菜单常用入口 {#quick-other}

- **管理自动备份与清理旧备份**：点击**备份设置**。
- **切换为 SQLite、MySQL 或 PostgreSQL 存储**：点击**存储后端**。
- **通过 Git 链接安装服务端插件**：点击**服务端插件**。
- **直接编辑完整 `config.yaml` 原文**：进入**配置**后点击右上角**原始 YAML**。

## 验证效果 {#quick-verify}

点击**保存**后页面底部显示保存成功提示。涉及重启的配置项在重启 Luker 后，顶部待重启提示条消失。

:::

::: full

管理员面板位于统一**帐户**窗口的**用户管理**侧栏下，可通过**用户设置 → 管理员面板**或**用户设置 → 帐户 → 用户管理**进入。

单用户模式下本机用户默认具备管理员权限，可直接打开管理员面板；多用户模式下仅管理员账户可见。顶部分段标签用于在**用户**与**后端**两个视图间切换。

![管理员面板中的后端管理列表，展示认证与限额、公告、存储管理、备份设置、服务端插件、配置与存储后端](/images/admin-panel/01-admin-server-menu.png)

## 可视化配置中心 {#visual-config-center}

打开**用户设置 → 管理员面板 → 后端 → 配置**，通过带输入校验的可视化表单管理常用 `config.yaml` 配置项。

![可视化配置中心总览，展示搜索栏、原始 YAML 入口与配置分类卡片](/images/admin-panel/02-config-center-hub.png)

### 跨分类搜索与隐藏项引导

在 <strong>搜索设置或 config.yaml 键名……</strong> 输入框中键入中文名称、关键词或 `config.yaml` 点分键名，点击命中项即可直达对应控件。

若目标配置项因上级开关关闭而处于隐藏状态，例如**启用出站代理**处于关闭状态时搜索 `requestProxy.url`，点击搜索结果会自动滚动并高亮该上级开关，并在下方显示提示条说明开启后即可配置目标项。

### 导入与资源

| 界面名称与键名 | 生效方式 | 说明与默认值 |
| --- | --- | --- |
| **导入域名白名单**<br>`whitelistImportDomains` | 即时 | 允许通过 URL 导入角色卡、预设与资源的域名列表。支持直接粘贴裸域名或完整 `http://`、`https://` 链接并自动提取主机名，拒绝带端口号或账密凭据的输入；支持逗号或换行批量添加。默认 `cdn.discordapp.com`、`files.catbox.moe`、`raw.githubusercontent.com`。 |
| **允许下载分词器**<br>`enableDownloadableTokenizers` | 即时 | 本地计算 Token 时按需下载对应模型的分词器文件。默认 `true`。 |
| **允许暴露 API 密钥**<br>`allowKeysExposure` | 即时 | 允许服务端接口向已认证客户端与扩展返回明文 API 密钥。默认 `false`。 |
| **跳过默认内容检查**<br>`skipContentCheck` | 需重启 | 启动时跳过补齐缺失的默认内容文件。默认 `false`。 |

::: tip 导入外部链接时直接审批域名
管理员通过外部 URL 导入角色卡或资源时，若目标域名或重定向目标不在 `whitelistImportDomains` 中，界面会弹出审批对话框，提供**仅本次允许**与**永久允许**选项。选择**永久允许**会直接将该域名追加到 `config.yaml` 并立即热加载生效。未加密的 `http://` 链接会额外显示传输风险警告；若 `whitelistImportDomains` 正受环境变量控制，**永久允许**会禁用，仅保留**仅本次允许**。
:::

### 网络与代理

| 界面名称与键名 | 生效方式 | 说明与默认值 |
| --- | --- | --- |
| **启用出站代理**<br>`requestProxy.enabled` | 需重启 | 将服务端发出的 HTTP 与 API 请求通过代理转发。默认 `false`。 |
| **代理地址**<br>`requestProxy.url` | 需重启 | 开启出站代理后显示。密码掩码输入，支持 `http`、`https`、`socks`、`socks4`、`socks4a`、`socks5`、`socks5h` 及 `pac+http(s)/file/data/ftp`。默认 `socks5://username:password@example.com:1080`。 |
| **代理绕过列表**<br>`requestProxy.bypass` | 需重启 | 开启出站代理后显示。不经过代理的主机名、IP 或通配符。默认 `localhost`、`127.0.0.1`。 |
| **监听外部网络接口**<br>`listen` | 需重启 | 允许局域网或外部网络访问，关闭时仅监听本机回环地址。默认 `false`。 |
| **服务器端口**<br>`port` | 需重启 | HTTP 服务监听端口，范围 `1` 至 `65535`。默认 `8000`。 |
| **IPv4 协议**<br>`protocol.ipv4` | 需重启 | 可选**已启用**、**已禁用**或**自动**；IPv4 与 IPv6 至少保留一项启用或自动。默认 `true`。 |
| **IPv6 协议**<br>`protocol.ipv6` | 需重启 | 可选**已启用**、**已禁用**或**自动**；IPv4 与 IPv6 至少保留一项启用或自动。默认 `false`。 |
| **IPv4 监听地址**<br>`listenAddress.ipv4` | 需重启 | 开启外部监听且未禁用 IPv4 时显示。默认 `0.0.0.0`。 |
| **IPv6 监听地址**<br>`listenAddress.ipv6` | 需重启 | 开启外部监听且未禁用 IPv6 时显示。默认 `[::]`。 |
| **启动时打开浏览器**<br>`browserLaunch.enabled` | 需重启 | 服务端启动后自动在浏览器打开界面。默认 `true`。 |
| **浏览器选择**<br>`browserLaunch.browser` | 需重启 | 开启自动打开浏览器后显示，可选系统默认、`Chrome`、`Firefox`、`Edge`。默认 `default`。 |
| **浏览器启动主机名**<br>`browserLaunch.hostname` | 需重启 | 开启自动打开浏览器后显示，填 `auto` 自动检测或指定主机名。默认 `auto`。 |
| **浏览器启动端口**<br>`browserLaunch.port` | 需重启 | 开启自动打开浏览器后显示，可选跟随服务器端口 `-1` 或自定义 `1` 至 `65535`。默认 `-1`。 |
| **启动 URL 避免使用 localhost**<br>`browserLaunch.avoidLocalhost` | 需重启 | 开启自动打开浏览器后显示，自动打开时改用 `127.0.0.1`。默认 `false`。 |
| **信任 X-Real-IP 请求头**<br>`forwardedHeaders.xRealIp` | 即时 | 从反向代理的 `X-Real-IP` 请求头读取客户端真实 IP。默认 `true`。 |
| **信任 X-Forwarded-For 请求头**<br>`forwardedHeaders.xForwardedFor` | 即时 | 从 `X-Forwarded-For` 请求头读取客户端真实 IP。默认 `true`。 |
| **信任 CF-Connecting-IP 请求头**<br>`forwardedHeaders.cfConnectingIp` | 即时 | 从 Cloudflare 的 `CF-Connecting-IP` 请求头读取客户端真实 IP。默认 `false`。 |
| **仅信任代理转发请求头**<br>`forwardedHeaders.requireTrustedProxy` | 即时 | 仅当连接来自**受信任代理**时才读取上述转发请求头。默认 `true`。 |
| **受信任代理**<br>`forwardedHeaders.trustedProxies` | 即时 | 允许提供转发请求头的代理 IP、CIDR 网段或通配符 `*`。默认 `::1`、`127.0.0.1`。 |

### 安全与访问

| 界面名称与键名 | 生效方式 | 说明与默认值 |
| --- | --- | --- |
| **启用多用户账户**<br>`enableUserAccounts` | 需重启 | 开启独立登录账号体系，每位用户拥有独立的 `<dataRoot>/<handle>/` 目录与角色。默认 `false`。 |
| **隐秘登录**<br>`enableDiscreetLogin` | 即时 | 开启多用户账户后显示；隐藏登录页账户列表，需手动输入账号标识。默认 `false`。 |
| **会话超时时间**<br>`sessionTimeout` | 需重启 | 可选永不过期 `-1`、关闭浏览器即过期 `0` 或自定义正整数秒数，输入框下方实时换算为小时与分钟。默认 `-1`。 |
| **启用 IP 白名单**<br>`whitelistMode` | 需重启 | 仅放行命中**允许的 IP 规则**的客户端连接。默认 `true`。 |
| **允许的 IP 规则**<br>`whitelist` | 需重启 | 开启 IP 白名单后显示。支持单 IP、CIDR 网段如 `192.168.0.0/16`、区间与通配符，可批量粘贴添加。默认 `::1`、`127.0.0.1`。 |
| **按白名单校验转发 IP**<br>`enableForwardedWhitelist` | 需重启 | 开启 IP 白名单后显示；使用受信任代理转发的客户端 IP 进行白名单比对。默认 `true`。 |
| **允许 Docker 网桥主机**<br>`whitelistDockerHosts` | 需重启 | 开启 IP 白名单后显示；自动放行私有 Docker 网桥宿主机地址。默认 `true`。 |
| **启用 HTTP Basic Auth**<br>`basicAuthMode` | 需重启 | 开启浏览器原生 HTTP 基础认证弹窗。默认 `false`。 |
| **按用户独立 Basic Auth**<br>`perUserBasicAuth` | 需重启 | 同时开启 Basic Auth 与多用户账户后显示；校验各 Luker 用户的账号标识与密码。默认 `false`。 |
| **Basic Auth 用户名**<br>`basicAuthUser.username` | 即时 | 开启 Basic Auth 且未启用按用户模式时显示。默认 `user`。 |
| **Basic Auth 密码**<br>`basicAuthUser.password` | 即时 | 开启 Basic Auth 且未启用按用户模式时显示，支持掩码切换。默认 `password`。 |
| **强制校验 Host 请求头白名单**<br>`hostWhitelist.enabled` | 需重启 | 拒绝 `Host` 请求头不在允许列表中的请求，防御 DNS 重绑定攻击。默认 `false`。 |
| **检测可疑 Host 请求头**<br>`hostWhitelist.scan` | 需重启 | 即使关闭强制拦截，也在日志中记录异常 `Host` 请求头告警。默认 `true`。 |
| **允许的 Host 规则**<br>`hostWhitelist.hosts` | 需重启 | 开启强制校验或检测后显示。填裸域名如 `luker.example.com` 或前导点子域通配如 `.example.com`，不含协议、端口与路径。默认 `[]`。 |
| **拦截私有出站地址**<br>`privateAddressWhitelist.mode` | 需重启 | SSRF 防护开关：可选**自动**、**已启用**或**已禁用**；自动模式在开启外部监听或多用户账户时启用拦截。默认 `auto`。 |
| **允许无法解析的主机名**<br>`privateAddressWhitelist.allowUnresolvedHosts` | 需重启 | 未禁用私有出站防护时显示；DNS 解析失败时是否放行出站请求。默认 `false`。 |
| **允许的私有 IP 范围**<br>`privateAddressWhitelist.allowedRanges` | 需重启 | 未禁用私有出站防护时显示。需连接局域网或内网组网中的本地模型服务时在此放行对应网段。默认 `127.0.0.0/8`、`::1/128`。 |
| **允许非管理员使用私有同步目标**<br>`sync.allowPrivateAddressesForUsers` | 即时 | 放行多用户环境下的非管理员账号向私有网络地址发起局域网或 S3 同步。默认 `false`。 |

### 扩展与插件

| 界面名称与键名 | 生效方式 | 说明与默认值 |
| --- | --- | --- |
| **启用 UI 扩展**<br>`extensions.enabled` | 即时 | 加载浏览器端 UI 扩展，保存后刷新页面生效。默认 `true`。 |
| **自动更新 UI 扩展**<br>`extensions.autoUpdate` | 即时 | 启用 UI 扩展后显示，自动检查并更新已安装的 UI 扩展。默认 `true`。 |
| **自动下载扩展模型**<br>`extensions.models.autoDownload` | 即时 | 允许扩展从 HuggingFace 自动下载所需 ONNX 模型文件。默认 `true`。 |
| **启用服务端插件**<br>`enableServerPlugins` | 需重启 | 启动时加载后端 Node.js 插件；插件拥有服务端完整权限，仅安装可信来源。默认 `false`。 |
| **自动更新服务端插件**<br>`enableServerPluginsAutoUpdate` | 需重启 | 启用服务端插件后显示，启动时自动拉取 Git 插件更新。默认 `true`。 |
| **Git 后端**<br>`git.backend` | 即时 | 可选**自动**、**系统 git** 或**内置 git**；自动模式优先使用系统 Git，不可用时使用内置实现。默认 `auto`。 |
| **禁用更新检查**<br>`disableUpdateCheck` | 即时 | 关闭启动与前端新版本检查，适用于 Nix 或系统包管理器托管环境。默认 `false`。 |

### AI 提供商

此处配置服务端级别的默认参数；当[API 连接](/zh-CN/core/connections)中存在对应单配置选项时，连接配置内的设置优先。

| 界面名称与键名 | 生效方式 | 说明与默认值 |
| --- | --- | --- |
| **Claude 系统提示词缓存**<br>`claude.enableSystemPromptCache` | 即时 | 为受支持的 Claude 请求缓存系统提示词前缀。默认 `false`。 |
| **Claude 延长缓存 TTL**<br>`claude.extendedTTL` | 即时 | 使用 1 小时提示词缓存有效期替代默认 5 分钟。默认 `false`。 |
| **Claude 历史缓存深度**<br>`claude.cachingAtDepth` | 即时 | 开关加非负整数深度，`-1` 为禁用，`0` 及以上表示从历史末尾计数的断点深度。默认 `-1`。 |
| **Claude 自适应思考**<br>`claude.enableAdaptiveThinking` | 即时 | 为受支持的 Claude 模型开启自适应思考模式。默认 `false`。 |
| **Gemini API 版本**<br>`gemini.apiVersion` | 即时 | 可选 `v1beta` 或 `v1alpha`。默认 `v1beta`。 |
| **Gemini 思考签名**<br>`gemini.thoughtSignatures` | 即时 | 转换受支持的 Gemini 请求时附带思考签名令牌。默认 `true`。 |
| **Gemini 系统提示词缓存**<br>`gemini.enableSystemPromptCache` | 即时 | 为经由 OpenRouter 的 Gemini 请求缓存系统提示词前缀。默认 `false`。 |
| **Gemini 历史断点缓存**<br>`gemini.enableHistoryCache` | 即时 | 为经由 OpenRouter 的 Gemini 请求开启历史缓存断点。默认 `false`。 |
| **Gemini 不缓存最近轮次**<br>`gemini.cacheKeepRecentTurns` | 即时 | 开启 Gemini 历史断点缓存后显示，正整数。默认 `2`。 |
| **Gemini 图像人物策略**<br>`gemini.image.personGeneration` | 即时 | 可选 API 默认空值、`allow_adult`、`allow_all` 或 `dont_allow`。默认 `allow_adult`。 |
| **Ollama 模型保活**<br>`ollama.keepAlive` | 即时 | 可选常驻内存 `-1`、请求后立即卸载 `0` 或自定义秒数。默认 `-1`。 |
| **Ollama 批大小**<br>`ollama.batchSize` | 即时 | 可选模型默认 `-1` 或自定义正整数 `num_batch`，通常取 2 的幂次。默认 `-1`。 |
| **随机化 OpenAI 用户 ID**<br>`openai.randomizeUserId` | 即时 | 向 OpenAI 请求发送随机化用户标识。默认 `false`。 |
| **OpenAI 图片描述系统提示词**<br>`openai.captionSystemPrompt` | 即时 | 追加在 OpenAI 图像描述请求开头的系统提示词。默认 `""`。 |
| **Mistral 助手前缀**<br>`mistral.enablePrefix` | 即时 | 为 Mistral 请求末尾的助手消息启用前缀预填。默认 `false`。 |
| **NanoGPT 直连 API 主机**<br>`nanogpt.useDirectApi` | 需重启 | 改用 `api.nano-gpt.com` 以支持更大请求与更长推理；纯 IPv6 环境请保持关闭。默认 `false`。 |
| **DeepL 语气正式度**<br>`deepl.formality` | 即时 | 可选 `default`、`more`、`less`、`prefer_more`、`prefer_less`。默认 `default`。 |
| **提示词占位文本**<br>`promptPlaceholder` | 即时 | 严格提示词后处理要求首条消息为用户身份时插入的占位文本。默认 `[Start a new chat]`。 |

### 媒体、性能与日志

| 界面名称与键名 | 生效方式 | 说明与默认值 |
| --- | --- | --- |
| **单文件上传大小上限**<br>`uploads.maxFileSizeMb` | 需重启 | 单个上传文件体积上限，单位 MB，`0` 表示不限制。默认 `500`。 |
| **启用缩略图**<br>`thumbnails.enabled` | 即时 | 为头像与媒体预览生成缩放缩略图。默认 `true`。 |
| **缩略图格式**<br>`thumbnails.format` | 即时 | 启用缩略图后显示，可选 `WebP`、`JPG` 或 `PNG`，仅影响新生成的缩略图。默认 `webp`。 |
| **缩略图质量**<br>`thumbnails.quality` | 即时 | 启用缩略图且格式为 `WebP` 或 `JPG` 时显示，范围 `1` 至 `100`。默认 `95`。 |
| **延迟加载角色**<br>`performance.lazyLoadCharacters` | 需重启 | 延迟加载角色卡详情以提升大型角色库加载速度。默认 `true`。 |
| **内存缓存容量**<br>`performance.memoryCacheCapacity` | 需重启 | 填 `auto` 随进程内存上限自动缩放、指定字节大小如 `100mb` 或 `0` 禁用。默认 `auto`。 |
| **启用磁盘缓存**<br>`performance.useDiskCache` | 需重启 | 跨重启缓存已解析的角色卡元数据。默认 `true`。 |
| **打包前端资源**<br>`performance.bundleFrontend` | 需重启 | 服务启动时启用带内容哈希的前端打包静态资源。默认 `true`。 |
| **启用请求压缩**<br>`performance.requestCompression.enabled` | 即时 | 客户端向服务端发送大体积请求体时启用 gzip 压缩，保存后立即同步到当前会话。默认 `false`。 |
| **最小载荷大小**<br>`performance.requestCompression.minPayloadSize` | 即时 | 启用请求压缩后显示，如 `256kb` 或 `0` 压缩全部请求。默认 `256kb`。 |
| **最大载荷大小**<br>`performance.requestCompression.maxPayloadSize` | 即时 | 启用请求压缩后显示，如 `8mb` 或 `0` 不限上限。默认 `8mb`。 |
| **压缩超时时间**<br>`performance.requestCompression.timeout` | 即时 | 启用请求压缩后显示，单位毫秒。默认 `4000`。 |
| **启用访问日志**<br>`logging.enableAccessLog` | 需重启 | 将 HTTP 请求写入 `access.log` 与服务端控制台。默认 `true`。 |
| **最低日志级别**<br>`logging.minLogLevel` | 即时 | 可选 `DEBUG` 对应 `0`、`INFO` 对应 `1`、`WARN` 对应 `2`、`ERROR` 对应 `3`。默认 `0`。 |

## 即时生效、重启追踪、安全校验与覆盖优先级 {#live-vs-restart}

![网络与代理配置页，展示展开的待重启横幅、需要重启徽章与可视化开关](/images/admin-panel/03-config-section-pending.png)

### 即时生效与待重启追踪

- **即时生效项**保存后立即完成内存热重载。
- **需要重启项**标题旁带有**需要重启**徽章。保存后，Luker 将磁盘上的 `config.yaml` 与进程启动快照比对：
  - 对应字段下方展示 `运行中: <旧值> → 重启后: <新值>`，敏感字段显示已保存待重启提示而不回显明文。
  - **配置**首页与各分类页顶部展示可展开的待重启横幅，汇总全部待重启条目与各平台重启说明。
  - **后端 → 配置**菜单行与对应分类卡片右上角显示待重启计数徽标，刷新页面后继续保留，直至重启后清零。
  - 将某项改回当前运行值并保存后，对应的待重启提示与计数自动消失。

### 无损写回与未保存提醒

结构化表单提交时仅写入发生改动的键，完整保留 `config.yaml` 原有注释、缩进顺序与未托管区块。离开存在未保存改动的分类页或**原始 YAML** 编辑页时，窗口会弹出确认提示防止误丢编辑内容。

### 启动安全校验规则

可视化表单与**原始 YAML** 保存前均执行启动安全检查，拦截会导致下次启动直接退出的两类危险组合：

1. **外部监听但零防护**：`listen` 为 `true`，同时 `whitelistMode`、`basicAuthMode`、`enableUserAccounts` 与 `securityOverride` 均为 `false`。
2. **同时关闭双协议**：`protocol.ipv4` 与 `protocol.ipv6` 均为 `false`。

::: tip 从 IP 白名单切换到登录认证的操作顺序
当 `listen` 已开启、准备关闭 `whitelistMode` 改用 Basic Auth 或多用户模式时，请先在**安全与访问**中开启**启用 HTTP Basic Auth** 或**启用多用户账户**，再关闭**启用 IP 白名单**，或在同一次保存中同时完成两项调整。
:::

### 环境变量与启动参数覆盖优先级

配置读取优先级由高到低依次为：

1. **命令行启动参数**，例如 `--port=9000`、`--listen`、`--basicAuthMode`
2. **`LUKER_*` 环境变量**，同时接受紧凑拼写与下划线分词，例如 `LUKER_DISABLEUPDATECHECK` 与 `LUKER_DISABLE_UPDATE_CHECK`
3. **`SILLYTAVERN_*` 环境变量**，同样接受紧凑拼写与下划线分词，例如 `SILLYTAVERN_PORT`
4. **磁盘 `config.yaml`**

可视化表单始终编辑磁盘上的 `config.yaml`。若某项正被环境变量或启动参数覆盖，对应字段下方会标明覆盖来源并隐藏敏感值；移除外部覆盖并重启后，磁盘值方会生效。

## 原始 YAML 编辑器 {#raw-yaml}

点击**配置**页面右上角的**原始 YAML**，即可在内置代码编辑器中直接修改完整 `config.yaml`，支持语法高亮、查找替换、代码折叠、`Ctrl/Cmd + S` 快捷保存与界面主题同步。

![原始 YAML 编辑器，展示文件路径、YAML 语法高亮、重新加载与保存按钮](/images/admin-panel/04-config-raw-yaml.png)

### 适合通过原始 YAML 编辑的高级配置

| 配置段或键名 | 用途 | 生效方式 |
| --- | --- | --- |
| `dataRoot`、`serverPluginsPath`、`globalExtensionsPath` | 用户数据根目录、服务端插件目录与全局第三方扩展目录。 | 需重启 |
| `ssl.enabled`、`ssl.certPath`、`ssl.keyPath`、`ssl.keyPassphrase` | 服务端直出 HTTPS 证书与私钥配置。 | 需重启 |
| `enableCorsProxy`、`cors.*` | CORS 代理端点与全局跨域来源、方法及请求头策略。 | 需重启 |
| `sso.autheliaAuth`、`sso.authentikAuth`、`sso.trustedProxies` | Authelia 与 Authentik 反向代理单点登录。 | 需重启 |
| `rateLimiting.*` | `preferRealIpHeader` 以及 Basic Auth、登录、密码恢复与重置的失败限流次数。 | 需重启 |
| `requestInspector.*` | 请求记录保留时长 `ttlMs`、清扫间隔 `cleanupIntervalMs` 与堆内存预算 `byteBudgetBytes`。 | 需重启 |
| `storage.acquireTimeoutMs`、`storage.failFast`、`storage.retries.transient` | MySQL 与 PostgreSQL 连接池获取超时、启动探活快速失败与瞬态重试次数。 | 需重启 |
| `thumbnails.dimensions`、`thumbnails.imageVariants` | 各类缩略图尺寸上限与静态图按需 WebP 缩放参数。 | 需重启 / 即时 |
| `cacheBuster.enabled`、`cacheBuster.userAgentPattern` | 首次加载或上传图片时清理浏览器缓存，需本机或 HTTPS 访问。 | 需重启 |
| `requestOverrides` | 针对 KoboldAI 与文本补全接口的按主机自定义请求头。 | 即时 |
| `dnsPreferIPv6`、`heartbeatInterval`、`enableKeepAlive`、`generationAckGraceMs` | DNS 优先 IPv6、Docker 健康检查心跳间隔、HTTP Keep-Alive 与生成确认宽限期。 | 需重启 |
| `disableCsrfProtection`、`securityOverride` | 仅限本地排障的安全绕过开关，公网环境严禁启用。 | 需重启 |

保存前自动执行 YAML 语法与启动安全校验，保存后热重载配置缓存并同步更新可视化配置中心的字段与待重启状态。点击**重新加载**可放弃未保存修改并重新读取磁盘文件。

## 备份设置 {#backup-settings}

打开**用户设置 → 管理员面板 → 后端 → 备份设置**，或在**用户设置 → 帐户 → 备份**顶部点击**备份设置**进入。

![备份设置页面，展示保留数量、清理旧备份、自动聊天备份与完整数据备份开关](/images/admin-panel/05-backup-settings.png)

| 界面选项与键名 | 默认值 | 说明 |
| --- | --- | --- |
| **每个聊天与设置文件保留的备份数**<br>`backups.common.numberOfBackups` | `50` | 每个聊天与设置文件在磁盘保留的备份上限，非负整数。 |
| **启用自动聊天备份**<br>`backups.chat.enabled` | `true` | 控制自动聊天备份总开关。 |
| **不限聊天备份总数** / **每位用户最多保留的聊天备份总数**<br>`backups.chat.maxTotalBackups` | `-1` | 单用户聊天备份总量上限，`-1` 表示不限制，也可指定非负整数。 |
| **备份节流间隔**<br>`backups.chat.throttleInterval` | `600000` ms | 单用户两次自动聊天备份之间的最小间隔毫秒数。 |
| **保存聊天前校验文件完整性**<br>`backups.chat.checkIntegrity` | `true` | 写入聊天前校验文件完整性以防并发损坏。 |
| **允许用户下载完整数据备份**<br>`backups.allowFullDataBackup` | `true` | 控制普通用户是否可在**帐户 → 备份**下载完整数据 ZIP。 |

保存后无损写回 `config.yaml` 并立即作用于后续备份。

### 立即清理磁盘上的旧备份

调低保留数量默认仅影响后续新备份，如需立刻回收磁盘空间：

1. 修改保留上限并先点击**保存**，未保存改动时禁止直接执行清理。
2. 点击**清理旧备份**。
3. 核对弹窗中的试算结果，包括跨全部用户将被删除的文件总数与预计释放空间，确认后点击**清理**。

## 存储后端 {#storage-backend}

打开**用户设置 → 管理员面板 → 后端 → 存储后端**，可查看**当前模式**、只读状态与上次迁移时间，并在以下存储引擎间一键迁移：

| 后端模式 | 数据存放方式 | 适用场景 |
| --- | --- | --- |
| **文件系统** `fs` | 每个聊天、预设与世界书对应 `<dataRoot>/<handle>/` 下的独立文件 | 默认单用户模式，最便于直接查看文件。 |
| **SQLite** `sqlite` | 每位用户一个 `<dataRoot>/<handle>/luker-storage.sqlite` 文件 | 单文件事务存储，无需单独维护数据库服务。 |
| **MySQL** `mysql` | 全部用户共享一个 MySQL 8.0+ 数据库，按账号标识隔离 | 已部署 MySQL 的多用户实例。 |
| **PostgreSQL** `postgres` | 全部用户共享一个 PostgreSQL 14+ 数据库，按账号标识隔离 | 已部署 PostgreSQL 的多用户实例。 |

无论选用哪种存储后端，二进制媒体与资源文件如头像、角色卡 PNG、背景图、附件、向量索引与扩展均保留在磁盘中；迁入数据库的为聊天记录、设置、预设、世界书、群组、统计与命名文档等结构化数据。

选择 **MySQL** 或 **PostgreSQL** 时填入数据库连接 **URL** 与可选**连接池大小**，留空则沿用 `config.yaml` 中的既有配置。点击**立即迁移**后，服务端进入只读状态并实时展示逐用户阶段与条目计数，同时在 `<dataRoot>/_storage-migrations/` 保留永久迁移前快照，完成后自动切换运行引擎并将新模式写入 `config.yaml`。若中途失败，回到本页可直接重试（会重新复制所有用户），或点击**重置迁移状态**重新开始。

## 后端其余管理页 {#server-tools}

| 页面 | 能力与操作说明 |
| --- | --- |
| **系统概览** | 查看 Node.js 版本、操作系统平台、运行时长、服务器时间，汇总用户数、启用数、管理员数、设密用户数、总存储占用、超配额用户数与默认配额，并展示可点击跳转的逐用户存储配额进度条。 |
| **安全状态** | 集中巡检**无密码管理员**、**已禁用的管理员**与**已禁用用户**，点击任意账号标签直接进入该用户详情页。 |
| **认证与限额** | 配置新用户默认存储配额、登录页自助注册开关、GitHub OAuth 与 Discord OAuth 凭据及服务器身份组校验，详见[认证与配额](/zh-CN/getting-started/deployment/auth-and-quota)。 |
| **公告** | 新建、编辑、实时预览 Markdown 正文与删除**信息**、**警告**、**严重**级别的全站公告，详见[公告](/zh-CN/getting-started/deployment/announcements)。 |
| **存储管理** | 按单个用户或**全部用户**聚合审查服务端磁盘占用，详见[存储审查](/zh-CN/operations/sync/storage-inspector)。 |
| **服务端插件** | 查看插件安装路径与目录数，通过 Git 地址安装、更新、移除插件并一键安装缺失 npm 依赖。当插件功能关闭时，顶部警告横幅自带**配置**按钮直达**配置**页中的 `enableServerPlugins` 开关，详见[服务端插件](/zh-CN/getting-started/deployment/server-plugins)。 |

## 用户管理 {#user-management}

在**用户设置 → 管理员面板**顶部切换至**用户**页签：

- **检索与筛选**：按显示名称或账号标识搜索，按**全部**、**已启用**、**已禁用**、**管理员**筛选列表。
- **新建用户**：点击**新用户**创建账号；账号标识仅允许小写字母、数字与连字符 `a-z`、`0-9`、`-`，输入显示名称时自动生成建议标识。
- **单用户详情维护**：
  - 上传裁切或移除自定义头像。
  - 切换**已启用**与**管理员**开关，禁用或降级前弹出二次确认。
  - 修改显示名称、重设或清空密码、将**存储配额**设为跟随**默认**或自定义 MB 上限。
  - 点击**备份、恢复与迁移**打开仅针对该用户数据的数据窗口。
  - 点击**删除用户**后输入完整账号标识确认删除，支持勾选同时擦除磁盘上的 `<dataRoot>/<handle>/` 目录；禁止删除当前登录的管理员自身账号。

## 相关页面

- [基础配置](/zh-CN/getting-started/deployment/configuration) —— 磁盘路径、环境变量、启动参数与完整 `config.yaml` 参考
- [鉴权与安全](/zh-CN/getting-started/deployment/authentication) —— Basic Auth、多用户账户、密码重置与 SSO
- [认证与配额](/zh-CN/getting-started/deployment/auth-and-quota) —— 自助注册、GitHub / Discord OAuth 与存储配额
- [公告](/zh-CN/getting-started/deployment/announcements) —— 向多用户账号广播通知
- [服务端插件](/zh-CN/getting-started/deployment/server-plugins) —— 安装与维护后端插件
- [存储审查](/zh-CN/operations/sync/storage-inspector) —— 审查服务端与浏览器存储占用

:::
