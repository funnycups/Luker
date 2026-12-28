# 存储审查

::: tip 查看服务端与浏览器存储占用
按类别查看当前帐户的服务端磁盘占用明细，并在浏览器端查看或清理 `localStorage`、`sessionStorage`、`IndexedDB` 与 `Cache Storage`。
:::

::: quick

## 第一部分：查看服务端磁盘占用 {#quick-server}

1. 点击顶栏**用户设置 → 帐户 → 存储**，保持顶部切换在**服务器存储**。
2. 查看顶部配额栏与聊天、角色卡、世界书、图片、附件、预设、扩展、向量、备份与其他类别的空间占比。

![服务端存储总览](/images/storage-inspector/01-self-l1.png)

3. 点击占用较大的类别如**聊天**下钻查看单个文件大小；如需清理空间，前往对应管理界面删除不需要的聊天或角色卡。
4. 管理员可在**用户设置 → 管理员面板 → 后端 → 存储管理**查看单个帐户或全站汇总占用，详见[管理员面板](/zh-CN/getting-started/deployment/admin-panel#server-tools)。

![聊天下钻](/images/storage-inspector/02-self-chats-drilldown.png)

## 第二部分：查看并清理浏览器存储 {#quick-browser}

1. 点击**用户设置 → 帐户 → 存储**，将顶部切换至**浏览器存储**。
2. 查看浏览器估算配额，点击 `localStorage`、`sessionStorage`、`IndexedDB` 或 `Cache Storage` 下钻查看具体键、数据库、对象存储或缓存。

![浏览器存储总览](/images/browser-storage-inspector/01-browser-l1.png)

3. 点击目标条目旁的删除按钮并在弹窗中确认；删除不可撤销，清理语言或草稿类 `localStorage` 键后下次加载恢复默认值，语音与离线缓存刷新页面后自动重建。

![删除确认](/images/browser-storage-inspector/03-delete-confirm.png)

## 验证效果 {#quick-verify}

两个界面均正常加载配额条与下钻文件或键列表，确认删除浏览器存储条目后该条目立即从列表消失。

:::

::: full

Luker 在**用户设置 → 帐户**下提供服务端与浏览器两套存储审查工具，均采用配额行、堆叠使用条、图例与可下钻列表布局。

## 服务端存储审查

**入口：** **用户设置 → 帐户 → 存储 → 服务器存储**

按磁盘占用将帐户数据分为聊天、角色卡、世界书、图片、附件、预设、扩展、向量、备份与其他类别，点击任意类别可查看具体文件。

服务端审查为只读视图，删除文件需前往聊天管理或角色列表等对应界面操作。`secrets.json` 等敏感文件仅展示体积。

管理员可在**用户设置 → 管理员面板 → 后端 → 存储管理**查看单个帐户或全部帐户的汇总占用。

![服务端存储总览](/images/storage-inspector/01-self-l1.png)

![聊天下钻](/images/storage-inspector/02-self-chats-drilldown.png)

![管理员聚合视图](/images/storage-inspector/05-admin-aggregate.png)

## 浏览器存储审查

**入口：** **用户设置 → 帐户 → 存储 → 浏览器存储**

按站点来源展示 `localStorage`、`sessionStorage`、`IndexedDB`、`Cache Storage` 与存储配额，点击任意类别可下钻查看单个键、数据库、对象存储或缓存。

支持删除 `localStorage` 或 `sessionStorage` 键、清空对象存储、删除数据库与删除缓存；所有删除操作均需二次确认且不可撤销。配额视图为只读。

浏览器存储仅反映当前设备与当前浏览器的数据。

![浏览器存储总览](/images/browser-storage-inspector/01-browser-l1.png)

![IndexedDB 下钻](/images/browser-storage-inspector/02-indexeddb-l2.png)

![删除确认](/images/browser-storage-inspector/03-delete-confirm.png)

## 常见问题

**配额显示「无限」的含义**
部分浏览器未上报站点配额，Luker 显示「无限」，实际存储限制由浏览器自身决定。

**删除 `localStorage` 键的影响**
界面语言覆盖、未保存草稿与部分连接地址存放在 `localStorage` 中；删除对应键后，该项设置在下次页面加载时恢复默认值。确认弹窗会列出待删除键名。

**IndexedDB 与 Cache Storage 大小显示 `?` 的原因**
浏览器未提供快速查询单个数据库或缓存字节总量的接口，顶部数字展示浏览器上报的整站估算值。

**删除 IndexedDB 数据库后部分功能重置**
语音合成、模型缓存与离线资源将状态存放在 IndexedDB 与 Cache Storage 中，刷新页面即可重新拉取或初始化。

:::
