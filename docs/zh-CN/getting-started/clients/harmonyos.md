---
description: Luker 提供鸿蒙应用 Full 完整版与 Lite 轻量版两个变体。指南介绍两版差异、从源码构建 HAP、设置包名、签名并安装到设备的完整步骤。
---

# HarmonyOS App

::: tip HarmonyOS App 的作用
通过 DevEco Studio 与鸿蒙 SDK 从源码构建原生鸿蒙应用，提供内置本地服务的 **Full 完整版**与仅连远程的 **Lite 轻量版**，支持后台保活与服务器地址切换。
:::

> **为什么必须自行构建？** 鸿蒙开发者工具必须登录华为账号才能下载，且许可协议禁止再分发。公开 CI 服务无法发布预构建 HAP，因此需使用华为官方工具在本地完成源码构建、签名与安装。

## Full 完整版与 Lite 轻量版区别

两个版本使用独立包名，可在同一台鸿蒙设备上共存安装：

| 版本 | 应用名称 | 内置本地服务 | 构建依赖 | 适用场景 |
| --- | --- | --- | --- | --- |
| **Full 完整版** | `Luker` | 包含内置本地 Luker 服务，可手机独立运行，也支持连接远程服务器 | Node.js 24+、Git、DevEco Studio | 在鸿蒙手机或平板上独立运行 |
| **Lite 轻量版** | `Luker Lite` | 移除内置服务与前端打包资源，体积更小，构建时跳过 Node.js 依赖安装与运行时打包 | Git、DevEco Studio | 仅连接已部署的局域网或远程 Luker 服务器 |

## 第一步：安装所需工具

1. 前往 [Node.js 官网](https://nodejs.org/) 下载并安装 **Node.js 24 及以上** LTS 版本，保持默认安装选项；构建 **Full 完整版**或同时构建两个版本时需要。
2. 前往 [Git 官网](https://git-scm.com/downloads) 安装 **Git**；macOS 首次在终端执行 `git` 时也会自动提示安装命令行工具。
3. 前往 [华为开发者联盟 — DevEco Studio](https://developer.huawei.com/consumer/cn/deveco-studio/) 下载并安装 **DevEco Studio**，首次打开完成 SDK 初始化并使用华为开发者账号登录。
4. 打开终端窗口验证安装结果：
   - **Windows**：按 `Win + R`，输入 `powershell` 后按回车。
   - **macOS**：按 `Cmd + Space`，输入 `终端` 或 `Terminal` 后按回车。
   - **Linux**：打开系统终端或按 `Ctrl + Alt + T`。

```bash
node -v
git --version
```

确认第一条命令输出 `v24.x.x` 及以上版本号，第二条命令正常输出 Git 版本号。

## 第二步：下载 Luker 源码

在刚打开的 PowerShell 或终端窗口中执行以下命令克隆仓库并进入目录：

```bash
git clone https://github.com/funnycups/Luker.git
cd Luker
```

确认当前路径已进入新生成的 `Luker` 目录。

## 第三步：修改唯一包名

AppGallery Connect 要求鸿蒙应用包名在全部鸿蒙与 Android 应用中全局唯一，且至少包含三段以点分隔的标识符，仅允许字母、数字与下划线。独立分段禁止使用 `oh`、`ohos`、`harmony`、`harmonyos`、`openharmony`、`system`——例如 `com.yourname.luker` 合法，而 `com.yourname.harmony` 会被拒绝。

在 AppGallery Connect 创建 APP ID 后包名无法修改，构建前请将示例中的 `yourname` 替换为个人唯一标识：

- **构建 Full 完整版**：打开 `harmony-app/AppScope/app.json5`，修改默认值为 `com.luker.hmos` 的 `"bundleName"` 这一行：

```json5
// 修改前
"bundleName": "com.luker.hmos",

// 修改后（将 yourname 替换为个人唯一标识）
"bundleName": "com.yourname.luker",
```

- **构建 Lite 轻量版**：打开 `harmony-app/build-profile.json5`，找到 `"name": "lite"` 产品块，修改默认值为 `com.luker.hmos.lite` 的 `"bundleName"` 这一行：

```json5
// 修改前
"bundleName": "com.luker.hmos.lite",

// 修改后（将 yourname 替换为个人唯一标识）
"bundleName": "com.yourname.luker.lite",
```

保存文件。

## 第四步：构建未签名 HAP 安装包

确保终端位于 `Luker` 根目录，按操作系统执行对应命令；如需构建 Lite 版将 `full` 改为 `lite`，同时构建两版则改为 `both`。

**macOS 与 Linux 终端：**

```bash
bash harmony-app/scripts/build.sh --flavor full
# 或构建 Lite 版 / 同时构建两个版本：
# bash harmony-app/scripts/build.sh --flavor lite
# bash harmony-app/scripts/build.sh --flavor both
```

**Windows PowerShell：**

```powershell
powershell -ExecutionPolicy Bypass -File harmony-app\scripts\build.ps1 -Flavor full
# 或构建 Lite 版 / 同时构建两个版本：
# powershell -ExecutionPolicy Bypass -File harmony-app\scripts\build.ps1 -Flavor lite
# powershell -ExecutionPolicy Bypass -File harmony-app\scripts\build.ps1 -Flavor both
```

等待脚本执行完毕，检查 `harmony-app/dist/` 目录下已生成对应未签名文件：

- Full 完整版：`harmony-app/dist/Luker-<version>-harmonyos-full-unsigned.hap`
- Lite 轻量版：`harmony-app/dist/Luker-<version>-harmonyos-lite-unsigned.hap`

## 第五步：连接设备并获取 UDID

1. 在鸿蒙手机上打开**设置 → 关于本机**，连续点击版本号 7 次开启**开发者选项**。
2. 打开**设置 → 系统 → 开发者选项**，开启 **USB 调试**。
3. 使用数据线连接手机与电脑，在手机弹出的授权窗口点击**允许**。
4. 在 PowerShell 或终端执行以下命令确认连接并读取设备 UDID：

```bash
hdc list targets
hdc shell bm get --udid
```

复制第二条命令输出的 UDID 字符串，供手动签名登记设备时使用。

## 第六步：签名并安装到设备

### 方案 A：使用 DevEco Studio 自动签名与安装

1. 打开 DevEco Studio，点击 **Open**，选择 `Luker/harmony-app` 目录。
2. 在顶部工具栏选择目标产物：`default` 对应 **Full 完整版**，`lite` 对应 **Lite 轻量版**，并确认已选中已连接的鸿蒙手机。
3. 点击 **File → Project Structure → Signing Configs**，勾选 **Automatically generate signature**，按提示登录华为开发者账号完成自动签名。
4. 点击 **Apply** 与 **OK** 保存配置，点击工具栏绿色 **Run** 按钮即可自动签名并安装到设备。

### 方案 B：通过 AppGallery Connect 手动签名与安装

1. 登录 [AppGallery Connect](https://developer.huawei.com/consumer/cn/service/josp/agc/index.html)，进入**证书、APP ID 和 Profile**，选择 **HarmonyOS** 创建应用，填写与第三步完全一致的 `bundleName`。
2. 在 DevEco Studio 点击 **Build → Generate Key and CSR** 生成 `.p12` 密钥库与 `.csr` 证书请求文件，记下密钥库密码、密钥别名与密钥密码。
3. 返回 AppGallery Connect 完成三项配置：
   - 在**证书**页面创建**调试**证书，上传 `.csr` 后下载 `.cer` 文件。
   - 在**设备**页面录入第五步复制的手机 UDID。
   - 在 **Profile** 页面为该 `bundleName` 创建**调试** Profile，勾选上述证书与设备并下载 `.p7b` 文件。
4. 在 `Luker` 根目录使用鸿蒙 SDK 内的 `hap-sign-tool.jar` 执行签名，将尖括号参数替换为实际文件路径与密码：

```bash
java -jar hap-sign-tool.jar sign-app \
  -keyAlias <key-alias> \
  -signAlg SHA256withECDSA \
  -mode localSign \
  -appCertFile <certificate>.cer \
  -profileFile <profile>.p7b \
  -inFile harmony-app/dist/Luker-<version>-harmonyos-full-unsigned.hap \
  -keystoreFile <keystore>.p12 \
  -outFile luker-signed.hap \
  -keyPwd <key-password> \
  -keystorePwd <keystore-password>
```

5. 执行安装命令将已签名 HAP 推送到设备：

```bash
hdc install -r luker-signed.hap
```

确认终端输出 `install bundle successfully`。

::: warning
调试 Profile 仅允许安装到已录入 UDID 的设备。安装到其他设备前，需先在 AppGallery Connect 将新设备加入 Profile 并重新下载 `.p7b` 文件。
:::

## 第七步：启动、切换端点与后台保活

- **Full 完整版**：应用自动启动内置 Luker 服务并加载完整界面，前往[保存连接配置](/zh-CN/core/connections#保存连接配置)填写 API 密钥后即可开始对话。
- **Lite 轻量版**：首次启动显示欢迎界面并弹出服务器地址配置窗口，填写局域网或远程 `http://` 或 `https://` 地址如 `http://192.168.1.23:8000` 并保存，后续启动自动直连已保存地址。

两个版本均可随时在**用户设置 → 通知与运行 → 应用与后台运行 → 服务器地址**、**用户设置**顶行的**端点**或通知栏的**端点**操作中切换服务器。

在**用户设置 → 通知与运行 → 应用与后台运行**中开启**移动端后台保活**，可在切入后台时维持本地或远程服务器的进行中请求。

## 与桌面版的功能对比

鸿蒙版与桌面版功能保持一致，涵盖多 API 连接、角色卡管理、世界书、预设与各类扩展，并针对移动端屏幕尺寸与触控交互优化了界面布局。

## 相关页面

- [快速开始](/zh-CN/getting-started/quick-start) —— 完整安装与首次对话指南
- [基础配置](/zh-CN/getting-started/deployment/configuration) —— 服务端配置项说明
