---
description: Luker 提供桌面版应用，让 macOS、Windows 与 Linux 用户以独立应用的形式运行完整的 Luker 服务与界面。指南介绍下载、安装、首次启动的系统安全提示放行、数据目录位置与卸载。
---

# 桌面端 App

::: tip 桌面端 App 的作用
在 macOS、Windows 与 Linux 上以独立桌面应用运行完整的 Luker 服务与界面，内置数据目录管理与应用内更新。
:::

## 第一步：下载对应系统的安装包

打开 [GitHub Releases](https://github.com/funnycups/Luker/releases/latest)，展开页面底部的 **Assets** 列表，按自己的电脑系统与处理器下载单个安装包或免安装压缩包：

| 操作系统 | 安装包 | 免安装包 | 处理器判断方式 |
| --- | --- | --- | --- |
| **macOS Apple 芯片** | `Luker-<version>-mac-arm64.dmg` | `Luker-<version>-mac-arm64.zip` | 左上角苹果菜单 → **关于本机**显示 Apple M 系列 |
| **macOS Intel 芯片** | `Luker-<version>-mac-x64.dmg` | `Luker-<version>-mac-x64.zip` | 左上角苹果菜单 → **关于本机**显示 Intel |
| **Windows 64 位** | `Luker-<version>-win-x64.exe` | `Luker-<version>-win-x64.zip` | 常规 Intel 或 AMD 处理器电脑 |
| **Windows ARM** | `Luker-<version>-win-arm64.exe` | `Luker-<version>-win-arm64.zip` | 骁龙等 ARM 架构电脑 |
| **Linux 通用版** | `Luker-<version>-linux-x86_64.AppImage` | — | ARM64 设备选择 `arm64.AppImage` |
| **Debian / Ubuntu** | `Luker-<version>-linux-amd64.deb` | — | ARM64 设备选择 `arm64.deb` |
| **Fedora / openSUSE** | `Luker-<version>-linux-x86_64.rpm` | — | ARM64 设备选择 `aarch64.rpm` |

## 第二步：安装并放行首次启动提示

桌面端未购买付费代码签名证书，macOS 与 Windows 首次启动时会弹出一次性安全提示，按系统放行即可正常运行。

### macOS

1. 双击 `.dmg` 文件并将 **Luker** 拖入**应用程序**，或解压 `.zip` 后将 `Luker.app` 移入**应用程序**。
2. 打开**应用程序**并双击启动 **Luker**。
3. 若弹出无法验证开发者的提示，关闭弹窗后打开**系统设置 → 隐私与安全性**，找到关于 **Luker** 的条目点击**仍要打开**并在二次确认弹窗中点击**打开**。

### Windows

1. 双击 `.exe` 按安装向导完成安装，或解压 `.zip` 后直接运行 `Luker.exe`。
2. 若弹出 SmartScreen 安全提示窗口，点击**更多信息**，再点击**仍要运行**；如被安全软件拦截，添加信任后重新启动。

### Linux

在下载目录打开终端，按所选格式执行对应命令。

**AppImage：**

```bash
chmod +x Luker-*-linux-*.AppImage
./Luker-*-linux-*.AppImage
```

在 Ubuntu 24.04 及以上版本若因沙盒权限无法启动，附加 `--no-sandbox` 启动；`.deb` 与 `.rpm` 包可直接运行：

```bash
./Luker-*-linux-*.AppImage --no-sandbox
```

**Debian / Ubuntu `.deb`：**

```bash
sudo apt install ./Luker-*-linux-*.deb
luker
```

**Fedora / openSUSE `.rpm`：**

```bash
sudo dnf install ./Luker-*-linux-*.rpm
luker
```

## 第三步：完成首次启动并验证

1. 在首次启动的数据目录引导页中，保留默认路径，或选择任意空目录及已有 Luker 数据目录，所选目录不可与安装目录重叠。
2. 确认后内置本地服务启动，窗口自动载入完整 Luker 界面。
3. 前往[保存连接配置](/zh-CN/core/connections#保存连接配置)配置模型接口即可开始对话。

## 数据目录

各平台默认数据目录路径如下：

| 平台 | 路径 |
| --- | --- |
| macOS | `~/Library/Application Support/Luker` |
| Windows | `%APPDATA%\Luker` |
| Linux | `~/.config/Luker` |

目录内包含 `config.yaml`、`data/` 用户数据与各用户自动备份 `backups/`、服务端迁移备份 `backups/`、`plugins/` 与 `extensions/third-party/`。

### 更改数据目录

打开**用户设置 → 账户 → 存储**，找到**数据目录**并点击**更改**，选择空间充足的空目录或已有 Luker 数据目录。应用会自动迁移聊天、备份、插件、扩展与 `config.yaml`，重启并清理旧数据；若开启了多用户模式，迁移后重新登录即可。若启动时所选目录不可用，应用提供重试、更换目录与退出选项。

## 后台运行、更新与卸载

- **关闭窗口行为**：Windows 与 macOS 关闭窗口后服务与进行中的回复继续在后台运行。Windows 可通过系统托盘图标重新打开窗口、打开数据目录或退出，Windows 11 可在托盘折叠面板中查看图标；macOS 点击程序坞图标恢复窗口，通过顶部菜单 **Luker → 打开数据目录**查看文件，按 `Cmd + Q` 彻底退出。Linux 关闭窗口时应用与服务同步退出。
- **应用内更新**：检测到新版本时点击界面提示中的**下载更新**，系统自动拉取安装包并交由系统安装程序处理，Linux AppImage 直接原地替换并提示重启。
- **存储后端**：桌面端支持 `fs`、`mysql` 与 `postgres`，本地存储请使用 `fs`。
- **源码启动**：在代码仓根目录运行 `npm run start:electron` 会与已安装桌面端共用同一数据目录。
- **卸载应用**：卸载程序仅移除应用本身并保留数据目录，后续重装自动沿用既有数据；如需彻底清除全部数据，卸载后手动删除上述数据目录。

## 相关页面

- [快速开始](/zh-CN/getting-started/quick-start) —— 安装 Luker 并配置首个 API 连接
- [基础配置](/zh-CN/getting-started/deployment/configuration) —— 服务端配置项说明
- [存储后端](/zh-CN/getting-started/deployment/configuration#存储后端) —— 支持的存储引擎说明
