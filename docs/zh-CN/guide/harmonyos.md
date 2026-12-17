---
description: Luker 提供鸿蒙应用 Full 完整版与 Lite 轻量版两个变体。指南介绍从源码构建 HAP、设置包名、签名并安装到设备的完整步骤。
---

# HarmonyOS App

> **为什么必须自己构建？** 鸿蒙的开发者工具必须登录华为账号才能下载，且其许可禁止再分发。公开 CI 服务因此无法合法构建鸿蒙应用，没有可直接安装的 HAP 提供下载，只能从源码构建。签名与安装同样依赖这些工具，每一步都绕不开华为开发者账号。若鸿蒙生态允许，Luker 会直接发布现成的 HAP。

Luker 提供从源码构建的鸿蒙应用，包含两个使用独立包名、可在同一台设备上同时安装的版本：

- **Full 完整版**：内置本地 Luker 服务与界面，可在设备上独立运行，也支持连接远程 Luker 服务器。
- **Lite 轻量版**：移除内置服务与前端打包资源，体积更小，构建时跳过 Node.js 依赖安装与运行时打包，专门用于连接已部署的远程 Luker 服务器。

## 从源码构建

### 前置条件

- Node.js 24 或更高版本，构建 Full 完整版或同时构建两个版本时需要
- DevEco Studio，安装并登录一次，它提供鸿蒙工具链与 `hvigorw`

### 设置包名

两个版本分别配置包名：

- **Full 完整版**默认包名为 `com.luker.hmos`，在 `harmony-app/AppScope/app.json5` 中配置。
- **Lite 轻量版**默认包名为 `com.luker.hmos.lite`，在 `harmony-app/build-profile.json5` 的 `lite` product 条目中配置。

鸿蒙应用的包名在 AppGallery 内必须全局唯一，且不能与其他 Android 应用重复，因此请在构建前换成你自己的包名。如果 AppGallery 提示名称已被占用，换一个并同步修改对应配置文件。

包名至少包含三段，以点号分隔，每段只能使用字母、数字与下划线。以下保留字不能单独作为一段：`oh`、`ohos`、`harmony`、`harmonyos`、`openharmony`、`system`。例如 `com.yourname.luker` 可用，`com.yourname.harmony` 不可用。

APP ID 创建后包名不能修改，填写时必须与这里设置的包名一致。

### macOS 与 Linux

```bash
git clone https://github.com/funnycups/Luker.git
cd Luker
bash harmony-app/scripts/build.sh --flavor full
# 或构建 Lite 轻量版、同时构建两个版本：
# bash harmony-app/scripts/build.sh --flavor lite
# bash harmony-app/scripts/build.sh --flavor both
```

### Windows

```powershell
git clone https://github.com/funnycups/Luker.git
cd Luker
powershell -ExecutionPolicy Bypass -File harmony-app\scripts\build.ps1 -Flavor full
# 或构建 Lite 轻量版、同时构建两个版本：
# powershell -ExecutionPolicy Bypass -File harmony-app\scripts\build.ps1 -Flavor lite
# powershell -ExecutionPolicy Bypass -File harmony-app\scripts\build.ps1 -Flavor both
```

构建完成后，未签名的 HAP 输出在 `harmony-app/dist/` 目录下：

- Full 完整版：`harmony-app/dist/Luker-<version>-harmonyos-full-unsigned.hap`
- Lite 轻量版：`harmony-app/dist/Luker-<version>-harmonyos-lite-unsigned.hap`

## 签名与安装

### 1. 创建应用

登录 [AppGallery Connect](https://developer.huawei.com/consumer/cn/service/josp/agc/index.html)，进入 **证书、App ID 和 Profile**，选择 **HarmonyOS**，创建应用。填写应用名称、对应版本配置的包名以及其余应用信息；Full 完整版填写 `harmony-app/AppScope/app.json5` 中的包名，Lite 轻量版填写 `harmony-app/build-profile.json5` 中的包名。

### 2. 创建签名证书

在 DevEco Studio 里生成密钥与证书请求文件：依次选择 **Build** → **Generate Key and CSR**，设置密钥库名称与路径、密钥库密码、密钥别名与密钥密码。

然后创建证书与描述文件：

1. 在 **证书** 下创建 **调试** 证书，上传 `.csr` 文件，下载生成的 `.cer` 文件。
2. 连接设备，执行 `hdc shell bm get --udid` 读取设备 UDID。在 **设备** 下用该 UDID 添加设备。
3. 在 **Profile** 下为这个包名创建 **调试** 描述文件，选择证书与设备，下载 `.p7b` 文件。

### 3. 签名 HAP

用鸿蒙 SDK 里的 `hap-sign-tool.jar` 为构建出的 HAP 签名：

```bash
java -jar hap-sign-tool.jar sign-app \
  -keyAlias <密钥别名> \
  -signAlg SHA256withECDSA \
  -mode localSign \
  -appCertFile <证书>.cer \
  -profileFile <描述文件>.p7b \
  -inFile harmony-app/dist/Luker-<version>-harmonyos-full-unsigned.hap \
  -keystoreFile <密钥库>.p12 \
  -outFile luker-signed.hap \
  -keyPwd <密钥密码> \
  -keystorePwd <密钥库密码>
```

### 4. 安装 HAP

在设备上启用 **开发者选项** 与 **USB 调试**，连接设备后安装：

```bash
hdc install -r luker-signed.hap
```

::: tip
也可以用 DevEco Studio 完成签名与安装：打开项目，Full 完整版选择 `default` product、Lite 轻量版选择 `lite` product，在 **File** → **Project Structure** → **Signing Configs** 里配置自动签名，再在已连接的设备上运行应用。
:::

::: warning
调试描述文件只能安装到其中已登记 UDID 的设备。要在另一台设备上安装，需在 AppGallery Connect 里把该设备加入描述文件并重新下载。
:::

## 使用方式

- **Full 完整版**：打开后自动启动内置 Luker 服务并加载完整界面，直接在设备上配置 API 连接、导入角色卡并开始对话。
- **Lite 轻量版**：首次启动显示引导页面并弹出配置窗口，输入远程或局域网 `http://` 或 `https://` Luker 服务器地址后即可进入界面，后续启动直接连接已保存的服务器。

在两个版本中均可通过**用户设置** → **通知与运行** → **应用与后台运行** → **服务器地址**、**用户设置**顶行的**端点**按钮或系统通知上的**端点**操作修改及切换服务器地址。

在**用户设置** → **通知与运行** → **应用与后台运行**中开启**移动端后台保活**后，切到后台时可维持本地与远程服务器连接的请求存活。

## 与桌面版的功能差异

鸿蒙版本与桌面版在功能上基本一致，你可以使用所有核心功能，包括多 API 连接、角色卡管理、世界书、预设等。

由于移动设备的屏幕尺寸和交互方式不同，部分界面布局会自动适配移动端显示。

## 相关页面

- [快速开始](/zh-CN/guide/getting-started) —— 完整的安装指南
- [基础配置](/zh-CN/guide/configuration) —— 配置项说明
