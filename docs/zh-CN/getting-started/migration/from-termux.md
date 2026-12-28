# 从 Termux 原版酒馆迁移到 Luker APK

::: tip 将 Termux 数据导入 Luker APK
在 Termux 中将 SillyTavern 数据打包为 ZIP，通过 Luker APK 首次启动引导或**帐户 → 恢复**直接导入，无需手动访问 `Android/data` 私有目录。
:::

::: info 适用范围
本指南面向 Android 设备上的 **Termux SillyTavern → Luker APK**。PC、Linux、Docker 或 Termux 之间互迁，参阅[从 SillyTavern 迁移](/zh-CN/getting-started/migration/from-sillytavern)。
:::

## 首次启动导入向导

此流程经系统文件选择器导入数据，无需文件管理器进入 `Android/data/`。在 Termux 中粘贴命令时，长按终端画面并点击**粘贴**即可。

### 1. 在 Termux 中打包数据

1. 打开 **Termux**，安装 `zip` 并授予共享存储权限，弹出系统权限询问时点击允许：

   ```bash
   pkg install zip
   termux-setup-storage
   ```

2. 将 SillyTavern 用户数据打包至共享存储的 `Download/` 目录：

   ```bash
   cd ~/SillyTavern/data
   zip -r ~/storage/shared/Download/sillytavern-data.zip default-user
   ```

   多用户模式下打包全部用户子目录：

   ```bash
   cd ~/SillyTavern/data
   zip -r ~/storage/shared/Download/sillytavern-data.zip *
   ```

3. 如需迁移全局第三方扩展，单独打包至 `Download/`：

   ```bash
   cd ~/SillyTavern/public/scripts/extensions
   zip -r ~/storage/shared/Download/sillytavern-extensions.zip third-party
   ```

4. 曾自定义端口或代理等服务端设置时，将 `config.yaml` 复制至 `Download/`：

   ```bash
   cp ~/SillyTavern/config.yaml ~/storage/shared/Download/sillytavern-config.yaml
   ```

5. 核验 `Download/` 目录中已生成目标文件：

   ```bash
   ls -lh ~/storage/shared/Download/sillytavern-*
   ```

::: tip ZIP 路径前缀兼容
导入器自动识别 `characters/`、`chats/`、`worlds/` 等子目录，无论归档内层级为 `data/default-user/...`、`default-user/...` 或直接位于根目录，均能正确还原至目标位置。
:::

### 2. 安装 Luker APK 并执行导入

1. 前往 [Luker GitHub Releases](https://github.com/funnycups/Luker/releases/latest) 下载最新的 Android `Full` 版 `.apk`。
2. 点击 `.apk` 完成安装，若系统提示限制安装未知应用，按提示授权后打开 **Luker**。
3. 首次启动弹出<strong>欢迎来到 Luker！</strong>引导窗口。顶部可先将界面语言切换为「简体中文」，中间**从 SillyTavern 迁移**区域提供以下入口：

| 按钮 | 用途 | 在 `Download/` 中选取的文件 |
| --- | --- | --- |
| **导入 Data ZIP** | 导入角色卡、聊天记录、世界书、预设、人设与 API 密钥 | `sillytavern-data.zip` |
| **导入 config.yaml** | 导入原 SillyTavern 服务端配置 | `sillytavern-config.yaml` |
| **导入全局扩展 ZIP** | 导入全局第三方扩展 | `sillytavern-extensions.zip` |

4. 按需点击对应按钮并在系统选择器进入 `Download` 目录选中文件，等待右上角提示导入完成。各按钮彼此独立，点击顺序不限。

### 3. 完成引导进入主界面

按提示填写默认人设用户名后确认进入主界面，角色卡、聊天记录、世界书、预设与 API 密钥随之载入。

## 错过首次启动向导后的导入方式

若已关闭引导窗口或已开始使用 Luker，可在**帐户**窗口重新导入：

1. 打开**用户设置 → 帐户 → 恢复**。
2. 点击**选择备份 ZIP，或拖到这里**并选中 `Download/sillytavern-data.zip`。
3. 选择恢复模式：**增量恢复**按文件路径覆盖并保留其余文件，**覆盖恢复**先清空所选类别再恢复。
4. 点击**全选**，或仅勾选需要恢复的数据类别。
5. 点击**开始恢复**或**覆盖并恢复**。

## 局域网迁移

当源端运行另一台 Luker APK 或 Termux 中的 Luker 服务端时，可通过局域网直接传输，无需打包 ZIP：

1. 在源端打开**用户设置 → 帐户 → 迁移 → 迁出这台的数据**，勾选类别并点击**生成迁移链接**。
2. 在目标端打开**用户设置 → 帐户 → 迁移 → 迁入数据到这台**，粘贴一次性链接并点击**开始迁移**。

原版 SillyTavern 缺少该传输端点，首次从原版迁入需使用上述 ZIP 流程，后续 Luker 设备间迁移均可使用局域网迁移。

## 备选方案：手动复制到应用专属目录

当 ZIP 导入报错、系统选择器无法选取文件、需保留非标准目录文件或仅需替换单个文件时，可采用手动复制。

Luker APK 的数据目录位于 `/storage/emulated/0/Android/data/com.luker.app/files/luker-data/`，内部结构与 SillyTavern 的 `data/` 一致。

1. 在 Termux 中将数据与第三方扩展导出至共享存储：

   ```bash
   mkdir -p ~/storage/shared/Luker-migration
   cp -r ~/SillyTavern/data ~/storage/shared/Luker-migration/
   cp -r ~/SillyTavern/public/scripts/extensions/third-party ~/storage/shared/Luker-migration/
   ```

2. 先启动一次 Luker APK，使系统初始化 `luker-data/` 目标目录。
3. 进入系统**设置 → 应用 → Luker → 强制停止**，确保后台服务完全退出。
4. 使用文件管理器进入 `/storage/emulated/0/Android/data/com.luker.app/files/luker-data/`，将 `data/` **内部**的全部文件与子目录复制到 `luker-data/` 中，使 `default-user/` 或多用户模式下的各用户目录直接位于 `luker-data/` 下一级；全局第三方扩展复制至 `luker-data/extensions/third-party/`。

::: warning 切勿覆盖 `_runtime-persist`
Luker APK 在 `luker-data/_runtime-persist/` 中维护运行时持久化文件，复制时保留该目录，切勿覆盖或删除。
:::

5. 重新启动 Luker APK，确认角色卡、聊天记录、世界书、预设与 API 连接已恢复。

### Android 11 及以上版本访问 `Android/data`

Android 11 及以上版本尤其是 Android 13、Android 14 及后续系统对 `Android/data` 实施严格的分区存储限制，多数系统自带文件管理器均无法直接读写该目录。优先使用上文的**首次启动导入向导**或**帐户 → 恢复** ZIP 导入。

确需手动复制时，可采用以下方式：

- 通过电脑连接 USB 使用设备开放的 MTP 传输，或执行 ADB 推送命令：

  ```bash
  adb push ./data/. /sdcard/Android/data/com.luker.app/files/luker-data/
  ```

- 使用支持系统原生 DocumentsUI 选择器或 Shizuku 授权的第三方文件管理器访问 `Android/data`。

## 数据目录速查

| 内容 | Termux 原路径 | Luker APK 目标路径 |
| --- | --- | --- |
| 数据根目录 | `~/SillyTavern/data/` | `…/com.luker.app/files/luker-data/` |
| 角色卡 | `data/<user>/characters/` | `luker-data/<user>/characters/` |
| 聊天记录 | `data/<user>/chats/` | `luker-data/<user>/chats/` |
| 世界书 | `data/<user>/worlds/` | `luker-data/<user>/worlds/` |
| 预设 | `data/<user>/OpenAI Settings/` 等 | 同名子目录 |
| API 密钥 | `data/<user>/secrets.json` | 同名文件 |
| 第三方扩展 | `public/scripts/extensions/third-party/` | `luker-data/extensions/third-party/` |
| 服务端插件 | `plugins/` | `luker-data/plugins/` |

单用户模式下 `<user>` 为 `default-user`；多用户模式下每个帐户对应同名子目录。

## 常见问题

**首次启动未出现欢迎引导窗口**

引导窗口仅在全新数据目录首次启动时弹出。打开**用户设置 → 帐户 → 恢复**，选中 `Download/sillytavern-data.zip`、选择**增量恢复**、点击**全选**后点击**开始恢复**即可完成导入。

**恢复备份提示归档不匹配选定的恢复类别**

归档内未能识别到 `characters/`、`chats/`、`worlds/` 等子目录。在 `~/SillyTavern/data` 内执行 `zip -r ... default-user`，或在 `~/SillyTavern` 内执行 `zip -r ... data`，切勿在 `~/` 目录打包整个源码目录。

**手动复制后角色卡列表为空**

检查目录层级：`luker-data/` 下应直接放置 `default-user/`，避免嵌套为 `luker-data/data/default-user/`。存在多余 `data/` 目录时将内部文件上移一级。

**手动复制后白屏或启动报错**

`_runtime-persist/` 受损会引发启动异常。删除 `luker-data/_runtime-persist/` 后重启 Luker 令其重建；若故障持续，在系统应用信息中清除存储数据后重新迁移。

**第三方扩展未加载**

确认扩展位于 `luker-data/extensions/third-party/<extension-name>/`，且目录内包含 `manifest.json`。

## 与 SillyTavern 双向兼容

Luker 保持 SillyTavern 原有数据格式不变，仅在 `data/` 中追加 `.luker-state.<chat_id>.json` 等自身状态文件。迁回 Termux 上的 SillyTavern 时直接复制 `luker-data/` 内容即可，SillyTavern 会忽略未识别的状态文件。

完整兼容清单参阅[数据兼容性](/zh-CN/getting-started/migration/from-sillytavern#数据兼容性)。

## 相关页面

- [Android App](/zh-CN/getting-started/clients/android)
- [快速开始](/zh-CN/getting-started/quick-start)
- [从 SillyTavern 迁移](/zh-CN/getting-started/migration/from-sillytavern)
