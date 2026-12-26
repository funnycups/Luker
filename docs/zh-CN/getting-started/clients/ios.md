# iOS

::: tip iOS 客户端的作用
在 iOS 16.2 及以上版本的 iPhone 与 iPad 上以自签名应用运行 **Full 完整版**本地服务或 **Lite 轻量版**远程客户端，支持系统文件目录共享、灵动岛实时活动与后台保活，亦支持通过 Safari 添加至主屏幕使用。
:::

## Full 完整版与 Lite 轻量版区别

两个版本采用独立应用标识，可在同一台 iPhone 或 iPad 上共存安装：

| 版本 | 应用名称 | 文件名 | 内置本地服务 | 适用场景 |
| --- | --- | --- | --- | --- |
| **Full 完整版** | `Luker` | `Luker-<version>-ios-unsigned.ipa` | 包含内置本地 Luker 服务，可本机独立运行，也支持切换连接远程服务器 | 在 iPhone 或 iPad 上独立离线或本地运行 |
| **Lite 轻量版** | `Luker Lite` | `Luker-<version>-ios-lite-unsigned.ipa` | 移除内置服务，体积更小，专门用于连接已部署的局域网或远程 Luker 服务器 | 连接运行在电脑、NAS 或云服务器上的 Luker |

> **为什么不在 App Store 上架？** Luker 采用 AGPL-3.0 协议，其自由复制、修改与再分发要求与 App Store 条款冲突，构成[应用商店的法律障碍](https://en.wikipedia.org/wiki/GNU_General_Public_License#Legal_barrier_to_application_stores)。因此 Luker 在 GitHub Releases 发布未签名 `.ipa`，由用户使用自己的 Apple ID 自签名安装。

## 方案 A：通过 AltStore 或 SideStore 安装自签名应用

### 前置准备

- 运行 iOS 16.2 或更高版本的 iPhone 或 iPad。
- 一台 Windows 或 macOS 电脑，用于首次安装 AltStore 或 SideStore。
- 一个 Apple ID：免费账号即可完成 7 天有效期的签名，付费开发者账号可将签名有效期延长至 1 年。

### 第一步：使用电脑在设备上安装签名工具

1. 在电脑上访问 [altstore.io](https://altstore.io/) 安装 **AltStore Classic**，或访问 [sidestore.io](https://sidestore.io/) 安装 **SideStore**。
2. 用数据线将 iPhone 或 iPad 连接到电脑，在设备上点击**信任**，按桌面端向导使用 Apple ID 将 **AltStore** 或 **SideStore** 安装到设备。

### 第二步：在设备上下载 Luker IPA

1. 使用设备上的 Safari 打开 [GitHub Releases](https://github.com/funnycups/Luker/releases/latest)，展开页面底部的 **Assets** 列表。
2. 点击下载 `Luker-<version>-ios-unsigned.ipa` 完整版或 `Luker-<version>-ios-lite-unsigned.ipa` 轻量版，保存到系统**文件**应用。

### 第三步：签名并安装 IPA

1. 打开设备上的 **AltStore** 或 **SideStore**：使用 AltStore 时保持电脑端 AltServer 运行并处于同一局域网或数据线连接，使用 SideStore 时先开启其内置 VPN。
2. 切换到 **My Apps**，点击左上角 `+` 号，在**文件**中选择刚下载的 `.ipa` 文件。
3. 按提示登录 Apple ID。弹出应用扩展询问时，保留扩展可启用锁屏实时活动并占用 2 个 App ID，移除扩展则仅占用 1 个 App ID。
4. 等待进度结束，确认 **Luker** 或 **Luker Lite** 出现在 **My Apps** 列表中。

::: warning
免费 Apple ID 签名有效期为 7 天，单台设备最多同时保留 3 个自签名应用。到期前在 AltStore 或 SideStore 点击 **Refresh All** 续签；付费 Apple 开发者账号签名有效期为 1 年。
:::

### 第四步：信任开发者证书并开启开发者模式

1. 打开系统**设置 → 通用 → VPN 与设备管理**，点击**开发者 App** 下方的 Apple ID 账号，点击**信任**并确认。
2. 若系统提示需要开发者模式，打开**设置 → 隐私与安全性 → 开发者模式**将其开启，重启设备后在弹窗中点击**打开**。

### 第五步：启动与配置服务器地址

- **Full 完整版**：打开主屏幕上的 **Luker**，应用自动启动内置本地服务，首次启动需稍等初始化，随后载入完整界面。前往[保存连接配置](/zh-CN/core/connections#保存连接配置)配置模型即可开始对话。
- **Lite 轻量版**：打开 **Luker Lite**，在首次启动引导页填入局域网或远程 `http://` 或 `https://` 地址如 `http://192.168.1.23:8000` 并保存，后续启动直接连接已保存的服务器。

两个版本均可随时在**用户设置 → 通知与运行 → 应用与后台运行 → 服务器地址**、**用户设置**顶行的**端点**、长按主屏幕应用图标，或外接键盘按 `Cmd+Shift+E` / `Cmd+,` 切换或修改服务器地址。

## 方案 B：免签名通过 Safari 添加至主屏幕

1. 在电脑或服务器上运行 Luker，并按[局域网访问](/zh-CN/getting-started/deployment/lan-access)或[远程访问](/zh-CN/getting-started/deployment/remote-access)放通网络。
2. 在 iPhone 或 iPad 上打开 Safari，输入服务器地址如 `http://192.168.1.23:8000` 或公网 `https://` 域名。
3. 点击 Safari 底部的**分享**按钮，选择**添加到主屏幕**，确认名称后点击**添加**。
4. 点击主屏幕上的 **Luker** 图标，即可无地址栏全屏独立窗口运行。

## 数据目录

运行 **Full 完整版**内置本地服务时，聊天记录、备份、`config.yaml`、插件与扩展均直接存放在系统**文件**应用中：

- **iPhone**：**文件 → 我的 iPhone → Luker**
- **iPad**：**文件 → 我的 iPad → Luker**

打开**用户设置 → 账户 → 存储**查看**数据目录**，点击**在“文件”中打开**可直达该目录。你可直接在**文件**应用中浏览、复制或编辑文件，也可通过数据线连接电脑在 macOS **访达**或 Windows **Apple 设备**中访问同一 `Luker` 目录。

使用 **Lite 轻量版**或连接自定义远程服务器时，本地数据目录选项自动隐藏。使用同一 Apple ID 覆盖安装更新可完整保留数据；删除应用会同步移除本地 `Luker` 目录，更换签名 Apple ID 前请先[备份数据](/zh-CN/core/settings/user-settings#备份、迁移与存储)。

## 后台生成、实时活动与 iPad 适配

- **后台保活与灵动岛实时活动**：在**用户设置 → 通知与运行 → 应用与后台运行**中开启**移动端后台保活**。系统通过静音混音维持后台请求连接并受 iOS 系统调度约束，锁屏与灵动岛实时活动同步展示角色名、耗时、字数与实时回复预览。
- **生成完成通知**：在**用户设置 → 通知与运行 → 通知与提示音**中开启**生成完成通知**，并在**通知详情**中选择**仅显示状态**或**包含消息内容**。
- **iPad 多窗口适配**：支持四个方向旋转以及分屏浏览与侧拉窗口，悬浮面板随窗口尺寸自动适配。
- **崩溃诊断导出**：若启动失败或异常退出，应用提供诊断包导出功能，包含原生日志、崩溃报告、性能指标、前端控制台记录与 **Full 完整版**本地服务日志。

## 相关页面

- [局域网访问](/zh-CN/getting-started/deployment/lan-access) —— 在同一网络内的其他设备上访问 Luker
- [远程访问](/zh-CN/getting-started/deployment/remote-access) —— 从外网安全访问 Luker
- [Android App](/zh-CN/getting-started/clients/android) —— Android 客户端
- [HarmonyOS App](/zh-CN/getting-started/clients/harmonyos) —— HarmonyOS 客户端
- [桌面端 App](/zh-CN/getting-started/clients/desktop) —— 桌面端应用
