# 日志系统

::: tip 查看与导出前后端运行日志
在 Luker 内直接查看服务端内存日志与浏览器前端日志，按来源、时间或关键词筛选，并一键导出打包的调试日志供排障分析。
:::

## 打开日志查看器

1. 点击顶栏**用户设置**，再点击顶部工具行的**日志**。
2. 在日志来源下拉框选择**后端**或**前端**。
3. 通过起止时间、条数上限或搜索框过滤记录，按需点击**刷新**、**复制**或**清空**。

![日志查看器面板，显示后端与前端来源切换、过滤选项与带时间戳的日志列表](/images/diagnostics/02-log-viewer.png)

## 后端日志

服务启动后，Luker 将服务端控制台输出收集至固定大小的内存缓冲区，写满后淘汰最旧条目。每条记录均附带时间戳与日志级别。

将来源切换至**后端**即可查看服务端启动信息、API 连接报错与运行时事件，并按时间范围或条数筛选、搜索、复制与清空；服务端日志面向管理员可见。

缓冲区位于内存并在服务重启后清空。如需长期保留日志，将服务端控制台输出重定向至文件。如需开关访问日志 `logging.enableAccessLog` 或即时调整最低日志级别 `logging.minLogLevel`，打开**用户设置 → 管理员面板 → 后端 → 配置 → 媒体、性能与日志 → 日志**，详见[管理员面板](/zh-CN/getting-started/deployment/admin-panel#visual-config-center)。

## 前端日志

将来源切换至**前端**即可查看浏览器控制台输出、未捕获错误、生成中断记录、未处理的 Promise 拒绝与扩展运行时报错。

日志查看器始终记录全部级别日志；浏览器开发者工具控制台默认仅输出 `error` 级别。打开**用户设置 → 诊断**并勾选**前端调试日志**后，全部级别同步输出至浏览器控制台。

![日志查看器切换至前端来源，展示浏览器运行时日志条目](/images/diagnostics/02b-log-viewer-frontend.png)

## 导出调试日志

打开**用户设置 → 诊断 → 导出调试日志**，下载 `luker-debug-<timestamp>.json`，内含前端日志、服务端日志、性能标记、设备与视口信息及[请求检查器](/zh-CN/operations/diagnostics/request-inspector)记录。

::: warning 分享前先脱敏
日志与请求检查器记录可能包含 API 密钥、接口地址与对话片段，外发前须先检查并移除敏感信息。
:::

## 常见排查位置

- **API 连接失败** —— 查看**后端**日志中的上游错误、接入点地址与密钥状态。
- **生成中断** —— 查看**前端**日志，或打开[请求检查器](/zh-CN/operations/diagnostics/request-inspector)追踪请求生命周期。
- **扩展报错** —— 查看**前端**日志中捕获的扩展运行时异常。

## 相关页面

- [管理员面板](/zh-CN/getting-started/deployment/admin-panel#visual-config-center) —— 可视化调整访问日志与最低日志级别
- [用户设置与界面](/zh-CN/core/settings/user-settings) —— **日志**、**诊断**与**导出调试日志**入口
- [基础配置](/zh-CN/getting-started/deployment/configuration) —— 服务端日志相关配置
- [认证与配额](/zh-CN/getting-started/deployment/auth-and-quota) —— 认证、权限与存储配额
