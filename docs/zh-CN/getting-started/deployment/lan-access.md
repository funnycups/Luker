# 局域网访问

::: tip 局域网访问的作用
开启宿主机网络监听并放行内网白名单，使同一局域网下的手机、平板或其他电脑通过浏览器直接访问宿主机上的 Luker 服务。
:::

::: quick

## 第一步：开启外部监听并放行局域网网段 {#quick-config}

- **管理员面板修改**：打开**用户设置 → 管理员面板 → 后端 → 配置**，详见[管理员面板](/zh-CN/getting-started/deployment/admin-panel#visual-config-center)，在**网络与代理 → 服务监听**中开启**监听外部网络接口**并保存，再进入**安全与访问 → IP 白名单**，在**允许的 IP 规则**中粘贴 `10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16` 点击**添加**并保存。
- **直接编辑 `config.yaml`**：无界面部署可修改宿主机 `config.yaml` 中的 `listen` 与 `whitelist` 后保存：

```yaml
listen: true
whitelistMode: true
whitelist:
  - ::1
  - 127.0.0.1
  - 10.0.0.0/8
  - 172.16.0.0/12
  - 192.168.0.0/16
```

若通过 Docker 部署，同时将 `docker-compose.yml` 中的端口映射从 `127.0.0.1:8000:8000` 修改为监听全部网卡：

```yaml
ports:
  - 0.0.0.0:8000:8000
```

## 第二步：重启 Luker {#quick-restart}

重启服务使新配置生效：
- **终端运行**：按 `Ctrl + C` 停止服务，再执行 `luker` 或 `npm start`。
- **Docker 部署**：在 compose 目录执行 `docker compose up -d`。
- **桌面端 App**：完全退出应用后重新启动。

确认启动日志输出 `Luker is listening on IPv4: 0.0.0.0:8000`。

## 第三步：查询宿主机的局域网 IP {#quick-find-ip}

在运行 Luker 的电脑上打开终端，按系统执行对应命令：

**Windows：按 `Win + R`，输入 `powershell` 后按回车，执行：**

```powershell
ipconfig
```

在当前连接的无线局域网适配器或以太网适配器下方找到 **IPv4 地址**，形如 `192.168.1.23`。

**macOS 终端：**

```bash
ipconfig getifaddr en0
```

**Linux 终端：**

```bash
hostname -I
```

## 第四步：在另一台设备上连接并验证 {#quick-verify}

1. 确认手机、平板或另一台电脑与宿主机连在同一个 Wi-Fi 或路由器下。
2. 在该设备的浏览器地址栏输入 `http://<宿主机局域网IP>:8000`，例如 `http://192.168.1.23:8000`，注意协议使用 `http://`。
3. 若宿主机防火墙弹出端口 `8000` 放行询问，点击**允许访问**。
4. 确认浏览器正常载入 Luker 界面。在公共或共享 Wi-Fi 环境下，请同步按[鉴权与安全](/zh-CN/getting-started/deployment/authentication)启用登录密码。

:::

::: full

Luker 以 Web 服务的形式运行，默认仅接受本机连接，同一网络中的手机、平板或另一台电脑无法访问。开启局域网访问后，这些设备即可通过浏览器使用同一套 Luker 数据。

常见用途：

- 电脑运行服务，手机或平板随时使用
- 家中多台设备共享同一套角色卡与聊天记录
- 在 iPhone 或 iPad 上使用 Luker，可安装自签名应用或通过浏览器访问

如果目标是在两台 Luker 之间同步数据，请见[局域网同步](/zh-CN/operations/sync/lan-sync)，那是另一项功能。

## 默认配置为何无法访问

以下设置会阻止局域网访问：

- `listen: false` —— Luker 仅绑定回环地址，其他设备根本无法建立连接。
- `whitelistMode: true` —— Luker 拒绝所有不在 `whitelist` 列表中的地址。

在默认配置下，局域网设备要么连接失败，要么在开启监听后收到 HTTP `403 Forbidden` 页面，服务端控制台同时打印 `Blocked connection from <ip>`。

要允许局域网访问，需要同时修改监听设置与白名单。

## 开启监听

打开**用户设置 → 管理员面板 → 后端 → 配置 → 网络与代理 → 服务监听**，详见[管理员面板](/zh-CN/getting-started/deployment/admin-panel#visual-config-center)，开启**监听外部网络接口**并点击**保存**；也可在 `config.yaml` 中设置：

```yaml
listen: true
```

`listenAddress` 与 `protocol` 保持默认即可：

```yaml
listenAddress:
  ipv4: 0.0.0.0
  ipv6: "[::]"
protocol:
  ipv4: true
  ipv6: false
```

启动后，控制台会打印 `Luker is listening on IPv4: 0.0.0.0:8000`，而不再是回环地址。修改文件后需重启服务。

## 允许局域网设备访问

### 方式一：将局域网加入白名单

在**管理员面板 → 后端 → 配置 → 安全与访问 → IP 白名单**中保持**启用 IP 白名单**开启，向**允许的 IP 规则**批量添加设备所在网段并保存；也可在 `config.yaml` 中设置：

```yaml
whitelistMode: true
whitelist:
  - ::1
  - 127.0.0.1
  - 192.168.0.0/16
```

支持单个地址、CIDR 网段以及 `192.168.1.*` 这类通配符。请保留 `127.0.0.1` 与 `::1`，否则本机也无法访问。若不确定网段，可一次加入全部私有地址范围：

```yaml
whitelist:
  - ::1
  - 127.0.0.1
  - 10.0.0.0/8
  - 172.16.0.0/12
  - 192.168.0.0/16
```

### 方式二：关闭白名单

将 `whitelistMode` 设为 `false` 后，Luker 会接受任意地址。此配置被视为不安全，Luker 要求至少还有一层防护，否则在启动时退出：

- 启用 Basic Auth，见[鉴权与安全](/zh-CN/getting-started/deployment/authentication)
- 启用多用户账户，并为每个管理员用户设置密码
- 设置 `securityOverride: true`，仅用于调试

## 查询主机地址

在运行 Luker 的机器上查询其局域网地址：

```bash
# Windows
ipconfig

# macOS
ipconfig getifaddr en0

# Linux
hostname -I
```

找到形如 `192.168.1.23` 的私有网段 IPv4 地址。

## 从另一台设备访问

在另一台设备上打开浏览器，输入主机地址与端口：

```
http://192.168.1.23:8000
```

使用 `http://`，不要用 `https://`。地址必须是主机的局域网地址，而非 `localhost`。

## Docker

[快速开始](/zh-CN/getting-started/quick-start)中的 Docker compose 文件将端口绑定到 `127.0.0.1:8000`，请求在到达 Luker 之前就会被拦截。将端口映射改为在所有网卡上发布，并在挂载的 `config.yaml` 中设置 `listen: true` 与白名单：

```yaml
ports:
  - 0.0.0.0:8000:8000
```

## 安全

局域网并不天然可信，公共 Wi-Fi 尤其如此。向其他设备开放 Luker 之前：

- 启用 Basic Auth 或多用户账户系统。
- 只有少数设备需要访问时，保持白名单范围尽量窄。
- 不要在路由器上配置端口转发。若需从局域网外访问 Luker，请改用 VPN 或隧道服务。

## iOS

iPhone 与 iPad 可安装自签名应用在本机运行，也可通过浏览器访问另一台设备上的 Luker。两种方式见 [iOS](/zh-CN/getting-started/clients/ios)。

## 排查

- **出现 403 Forbidden 页面** —— 设备地址不在白名单中，将其加入或放宽网段。
- **连接超时或被拒绝，且控制台没有任何输出** —— 服务不可达。检查 `listen` 是否为 `true`，以及主机防火墙是否放行该端口：
  - Windows：在防火墙中放行 Node.js，并将网络配置文件设为「专用」。
  - Linux：`sudo ufw allow 8000`
  - macOS：在「系统设置」中允许 Node 进程的传入连接。
- **只有主机能连接** —— 另一台设备使用的仍是 `localhost`，请改用主机的局域网地址。

## 相关页面

- [管理员面板](/zh-CN/getting-started/deployment/admin-panel) —— 可视化配置中心与原始 YAML 编辑器
- [基础配置](/zh-CN/getting-started/deployment/configuration) —— 完整的配置项说明
- [鉴权与安全](/zh-CN/getting-started/deployment/authentication) —— Basic Auth、账户与白名单
- [局域网同步](/zh-CN/operations/sync/lan-sync) —— 在两台 Luker 之间同步数据

:::
