# iOS

Luker 可以在 iPhone 与 iPad 上以自签名应用的方式运行，提供两个版本：**Full 完整版**内置本地后端，同时支持连接远程服务器；**Lite 轻量版**移除内置后端，专门用于连接已部署的远程 Luker 服务器。

## 为什么不在 App Store 上架

Luker 以 AGPL-3.0 授权。App Store 的条款与该许可要求的自由复制、修改、再分发冲突，构成[应用商店的法律障碍](https://en.wikipedia.org/wiki/GNU_General_Public_License#Legal_barrier_to_application_stores)，因此 Luker 在 App Store 之外以未签名 IPA 发布，由你使用自己的 Apple ID 签名。

## 准备

- iPhone 或 iPad，iOS 16.2 或更高版本。
- 一台电脑，用于首次安装 AltStore 或 SideStore。
- 一个 Apple ID。免费账号即可，付费开发者账号可将签名有效期从 7 天延长到 1 年。
- 从 GitHub Releases 下载的未签名 IPA。

## 下载

从 [GitHub Releases](https://github.com/funnycups/Luker/releases/latest) 下载最新的 iOS 安装包：

| 版本 | 文件名 | 说明 |
| --- | --- | --- |
| Full 完整版 | `Luker-<version>-ios-unsigned.ipa` | 内置本地服务，可在设备上独立运行，也可切换到远程服务器 |
| Lite 轻量版 | `Luker-<version>-ios-lite-unsigned.ipa` | 移除本地服务，安装包更小，专门连接已部署的远程 Luker 服务器 |

Lite 使用独立的应用标识，可与完整版同时安装在同一台设备上。

## 安装

1. 在 iPhone 或 iPad 上安装 AltStore 或 SideStore，按 [altstore.io](https://altstore.io/) 或 [sidestore.io](https://sidestore.io/) 的引导完成首次设置。AltStore Classic 需要电脑运行 AltServer；SideStore 在设置时生成配对文件。
2. 把 IPA 保存到设备。
3. 在 AltStore 或 SideStore 中打开 IPA，登录 Apple ID，开始签名。
4. 打开「设置」→「通用」→「VPN 与设备管理」，信任开发者证书。
5. 如果 iOS 提示，打开「设置」→「隐私与安全性」→「开发者模式」，开启后重启设备。
6. 打开 **Luker** 或 **Luker Lite**。

::: warning
免费 Apple ID 的签名有效期为 7 天，设备上最多同时保留 3 个自签名应用。安装时保留小组件扩展可启用实时活动，占用 2 个 App ID 配额；移除扩展则只安装主应用，占用 1 个 App ID。到期前重新签名即可，付费开发者账号的签名为 1 年。
:::

## 首次启动与服务器地址

- **Full 完整版**：启动本地 Luker 服务并打开界面，首次启动需要一点时间准备本地环境。API 连接与角色卡导入等操作与桌面版相同。
- **Lite 轻量版**：首次启动显示引导页并弹出配置窗口，填入远程或局域网 `http://` 或 `https://` Luker 服务器地址后即可进入界面，后续启动直接连接已保存的服务器。

需要切换服务器或修改已保存地址时，可打开**用户设置** → **通知与运行** → **应用与后台运行** → **服务器地址**、点击**用户设置**顶行的**端点**按钮、长按主屏幕应用图标，或在外接键盘按下 `Cmd+Shift+E` 与 `Cmd+,`。

## 数据目录

在 **Full 完整版** 中使用内置本地服务时，Luker 将聊天、备份、服务端配置、插件与扩展等本地数据保存在系统**文件**应用中公开的文件夹中：

- **iPhone**：**文件** → **我的 iPhone** → **Luker**
- **iPad**：**文件** → **我的 iPad** → **Luker**

打开**用户设置** → **帐户** → **存储**，可以查看**数据目录**路径，并点击**在文件 App 中打开**直接跳转到**文件**应用中的该文件夹。

你可以直接在**文件**应用中浏览、复制、备份或编辑 **Luker** 文件夹内的内容，也可以通过 USB 数据线将 iPhone 或 iPad 连接到电脑，在 macOS 的 **Finder** 或 Windows 的 **Apple Devices** 中通过文件共享访问同一个 **Luker** 文件夹。

使用 **Lite 轻量版** 或连接远程服务器地址时，界面隐藏本地数据目录条目。使用同一个 Apple ID 覆盖安装更新会保留目录中的数据；从设备上删除应用会一并移除其 **Luker** 文件夹，卸载前请先备份重要数据。

## iPad 与多尺寸屏幕

Luker 同时支持 iPhone 与 iPad 的四个方向旋转，以及 iPad 分屏和侧拉等多任务窗口。调整窗口大小或旋转屏幕时，浮动面板会自动适配可见区域。

## 后台生成、实时活动与通知

在**用户设置** → **通知与运行** → **应用与后台运行**中开启**移动端后台保活**后，进入后台期间可维持生成运行：

- 后台使用静音音频与其他音频播放同时混音以维持请求存活，实际运行受 iOS 系统资源调度约束。
- 生成期间，锁屏与灵动岛显示实时活动卡片，包含角色名称、耗时、字数与实时预览。
- 生成完成、停止或失败时，实时活动短暂显示最终状态后自动收起。

在**用户设置** → **通知与运行** → **通知与提示音**中开启**回复完成通知**后，应用在后台完成回复时会发送本地通知，并可通过**通知内容**选择**仅状态**或**包含消息内容**。开启开关时系统会请求通知权限，应用保持运行时即可发送通知。

启动失败或应用异常退出时，Luker 会提示导出诊断包，内含原生日志、崩溃报告、性能指标、网页控制台记录，Full 完整版还会附带本地服务日志。

## 限制

- 后台执行受 iOS 系统资源调度约束。
- 更新从 GitHub Releases 下载并重新签名，使用同一个 Apple ID 签名并覆盖安装即可。
- 如需更换签名用的 Apple ID，请先[备份数据](/zh-CN/features/user-settings-additions#备份、迁移与存储)，再卸载旧版应用并安装新版本。

这里指的是给应用签名用的 Apple ID，设备上登录的 iCloud 或 App Store 账号与更新签名相互独立。

## 用浏览器访问 Luker

也可以不安装应用，直接在浏览器中使用 Luker。在一台电脑上运行 Luker，然后在 Safari 中打开：

1. 在电脑上开启网络访问：
   - 同一网络内 —— 见[局域网访问](/zh-CN/guide/lan-access)。
   - 从网络之外 —— 见[远程访问](/zh-CN/guide/remote-access)。
2. 在 iPhone 或 iPad 上打开 Safari，输入主机地址。局域网内形如 `http://192.168.1.23:8000`；经代理或隧道访问时，输入你的域名。
3. 若启用了鉴权，需先登录。

## 添加到主屏幕

Luker 可以作为主屏幕图标安装，打开时在自己的窗口中运行，而不是浏览器标签页。

1. 在 Safari 中打开 Luker。
2. 轻点**分享**按钮。
3. 轻点**添加到主屏幕**。
4. 命名后轻点**添加**。

图标会在独立窗口中打开 Luker，不显示 Safari 地址栏，并使用 Luker 图标。

## 相关页面

- [局域网访问](/zh-CN/guide/lan-access) —— 让同一网络内的设备访问 Luker
- [远程访问](/zh-CN/guide/remote-access) —— 从网络之外访问 Luker
- [Android App](/zh-CN/guide/android) —— Android 平台的应用
- [HarmonyOS App](/zh-CN/guide/harmonyos) —— HarmonyOS 平台的应用
- [桌面端 App](/zh-CN/guide/desktop) —— 桌面平台的应用
