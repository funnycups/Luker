# 远程访问

::: tip 远程访问的作用
通过反向代理或加密隧道在公网环境下安全地以 HTTPS 与 WebSocket 访问自部署 Luker 实例，避免裸露明文端口。
:::

::: quick

## 第一步：配置监听、登录认证与主机白名单 {#quick-config}

- **管理员面板修改**：打开**用户设置 → 管理员面板 → 后端 → 配置**，详见[管理员面板](/zh-CN/getting-started/deployment/admin-panel#visual-config-center)。在**安全与访问**中关闭**启用 IP 白名单**，开启**启用 HTTP Basic Auth** 或**启用多用户账户**，并开启**强制校验 Host 请求头白名单**同时将对外域名加入**允许的 Host 规则**；在**网络与代理**中开启**监听外部网络接口**，使用 Cloudflare Tunnel 时开启**信任 CF-Connecting-IP 请求头**并可关闭**信任 X-Real-IP 请求头**；随后打开**原始 YAML**，详见[原始 YAML 编辑器](/zh-CN/getting-started/deployment/admin-panel#raw-yaml)，将 `rateLimiting.preferRealIpHeader` 设为 `true`。
- **直接编辑 `config.yaml`**：无界面部署可直接修改以下字段并保存，若采用多用户模式将 Basic Auth 段改为 `enableUserAccounts: true` 并为管理员设置密码：

```yaml
listen: true
whitelistMode: false

basicAuthMode: true
basicAuthUser:
  username: admin
  password: replace-with-a-strong-password

rateLimiting:
  preferRealIpHeader: true

hostWhitelist:
  enabled: true
  hosts:
    - luker.example.com
```

将 `luker.example.com` 替换为你的实际域名或 Tailscale 主机名。

## 第二步：在 `http://127.0.0.1:8000` 前方接入加密转发 {#quick-expose}

### 方案 A：无公网 IP，使用 Tailscale 私有组网 {#quick-tailscale}

1. 前往 [tailscale.com/download](https://tailscale.com/download)，在运行 Luker 的电脑与你的手机或笔记本上分别安装 **Tailscale** 并登录同一个账号。
2. 在运行 Luker 的电脑终端执行以下命令查看 Tailscale IP：

```bash
tailscale ip -4
```

3. 在手机或远程电脑浏览器输入 `http://100.x.y.z:8000` 直接访问，或在宿主机运行 `tailscale serve https / http://127.0.0.1:8000` 自动启用 HTTPS。

### 方案 B：有公网 IP 与域名，配置 nginx 反向代理 {#quick-nginx}

创建并保存以下站点配置，将域名与 TLS 证书路径替换为自己的证书路径：

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name luker.example.com;

    ssl_certificate     /etc/letsencrypt/live/luker.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/luker.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
    }
}
```

检查配置并重载 nginx：

```bash
sudo nginx -t && sudo systemctl reload nginx
```

### 方案 C：有 Cloudflare 域名但无公网 IP，配置 `cloudflared` {#quick-cloudflared}

1. 前往 [Cloudflare Tunnel 下载文档](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) 安装 `cloudflared`。
2. 在 Cloudflare Zero Trust 控制台新建隧道，将公网域名如 `luker.example.com` 转发指向 `http://127.0.0.1:8000`。
3. 在 Luker 中启用 `forwardedHeaders.cfConnectingIp: true`，并可将 `forwardedHeaders.xRealIp` 设为 `false`。启用 `cfConnectingIp` 后，`CF-Connecting-IP` 优先于 `X-Real-IP`。

## 第三步：重启 Luker 并验证 {#quick-verify}

1. 重启 Luker，终端运行先按 `Ctrl + C` 再执行 `luker` 或 `npm start`，Docker 运行执行 `docker compose restart`。
2. 断开手机 Wi-Fi 切换至蜂窝网络，访问 `https://luker.example.com` 或你的 Tailscale 地址。
3. 确认页面弹出登录校验，登录后发送一条测试消息，验证流式回复经 WebSocket 稳定输出。

:::

::: full

[局域网访问](/zh-CN/getting-started/deployment/lan-access)覆盖同一网络内的设备。从该网络之外访问 Luker 需要公网可达地址，并在 Luker 前方配置终止 HTTPS 并透传 WebSocket 的反向代理或隧道。

本指南覆盖以下场景：

- **反向代理** —— 适用于运行 Luker 的机器拥有公网 IP 和域名的场景。
- **隧道** —— 适用于没有公网 IP 的场景。

## 开始之前

- **监听网络。** 在 `config.yaml` 中设置 `listen: true`，让 Luker 接受来自代理或隧道的连接。监听设置见[局域网访问](/zh-CN/getting-started/deployment/lan-access)。
- **要求身份验证。** 启用基本认证或多用户账户系统。暴露在公网且没有身份验证的 Luker 会被扫描并滥用。参见[鉴权与安全](/zh-CN/getting-started/deployment/authentication)。
- **确定外部如何访问。** 有公网 IP 和域名时使用路径 A，否则使用路径 B。

::: warning
绝不把路由器端口直接转发到 Luker。这会暴露未经 TLS 加密的原始 HTTP 服务，且 Luker 无法区分合法请求与攻击请求。使用下面任一路径。
:::

## 路径 A：反向代理

适用于运行 Luker 的机器通过公网 IP 和域名可从互联网访问的场景。反向代理在 443 端口接收 HTTPS，并转发到同一机器上 Luker 的明文 HTTP 端口。

任何 Web 服务器上的配置方式一致：把每个路径转发到 Luker 的端口，透传原始请求头，并允许 WebSocket 升级。Luker 通过持久的 WebSocket 连接发送生成请求，丢弃升级的代理会禁用这条传输方式。

### nginx

```nginx
# 透传 Upgrade 请求头，让 WebSocket 连接抵达 Luker。
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name luker.example.com;

    ssl_certificate     /etc/letsencrypt/live/luker.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/luker.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
    }
}
```

`proxy_http_version 1.1` 与 `Upgrade`、`Connection` 请求头负责承载 WebSocket 连接。`X-Real-IP`、`X-Forwarded-For`、`X-Forwarded-Proto` 与 `X-Forwarded-Host` 向 Luker 传递真实客户端地址、原始协议与原始主机。

### Apache

启用 `mod_proxy`、`mod_proxy_http`、`mod_proxy_wstunnel`、`mod_rewrite`、`mod_headers`、`mod_ssl`，然后：

```apache
<VirtualHost *:443>
    ServerName luker.example.com

    SSLEngine on
    SSLCertificateFile    /etc/letsencrypt/live/luker.example.com/fullchain.pem
    SSLCertificateKeyFile /etc/letsencrypt/live/luker.example.com/privkey.pem

    ProxyPreserveHost On
    RequestHeader unset X-Real-IP
    RequestHeader set X-Forwarded-Proto "https"
    RequestHeader set X-Forwarded-Host "luker.example.com"

    # 把 WebSocket 升级发往 ws://，其余请求发往 http://。
    RewriteEngine On
    RewriteCond %{HTTP:Upgrade} websocket [NC]
    RewriteCond %{HTTP:Connection} upgrade [NC]
    RewriteRule ^/?(.*) "ws://127.0.0.1:8000/$1" [P,L]

    ProxyPass        / http://127.0.0.1:8000/
    ProxyPassReverse / http://127.0.0.1:8000/
</VirtualHost>
```

`mod_proxy_wstunnel` 与 `RewriteCond` 条件负责承载 WebSocket 连接。`RequestHeader unset X-Real-IP` 清除客户端附带的 `X-Real-IP`，使 Luker 依据 Apache 写入的 `X-Forwarded-For` 识别客户端地址。`ProxyPreserveHost`、`X-Forwarded-Proto` 与 `X-Forwarded-Host` 向 Luker 传递原始主机与协议。

### 让 Luker 指向代理

设置 `listen: true`，然后按下面的 [Luker 设置](#luker-设置) 放行代理。

## 路径 B：隧道

适用于没有公网 IP 或域名的情况。隧道从你的机器向一个公网可达的中继建立出站连接，中继再把请求转发回 Luker。路由器上不需要开放任何端口。

完成此事的工具不少，按愿意投入的配置量选择一个：

- **Tailscale** —— 私有 VPN。只有加入你的 tailnet 的设备才能访问 Luker，完全不对外暴露，是个人设备数量不多时最安全也最省事的选择。
- **Cloudflare Tunnel** —— `cloudflared` 让 Luker 获得由 Cloudflare 托管的域名主机名，适合已在 Cloudflare 上管理域名的用户。在 Luker 中启用 `forwardedHeaders.cfConnectingIp: true`，并可关闭 `forwardedHeaders.xRealIp`；启用后 `CF-Connecting-IP` 优先于 `X-Real-IP`。
- **ngrok** —— 一条命令即可获得临时公网 URL。适合快速测试，免费版的 URL 每次运行都会变化。
- **frp** —— 自建中继。需要一台有公网 IP 的独立服务器，但对中继拥有完全控制。

每个工具都有自己的配置步骤，按其文档把隧道指向 Luker 的地址 `http://127.0.0.1:8000`，然后应用下面的 [Luker 设置](#luker-设置)。

::: tip
替你解密 HTTPS 的隧道，例如 Cloudflare Tunnel，仍然需要转发 WebSocket 升级。Cloudflare 默认会转发。
:::

## Luker 设置

无论代理或隧道是否运行在同一台机器上，以下设置均适用。监听、访问控制、转发 IP 请求头与主机白名单可在**用户设置 → 管理员面板 → 后端 → 配置**中可视化调整，详见[管理员面板](/zh-CN/getting-started/deployment/admin-panel#visual-config-center)；`rateLimiting.preferRealIpHeader` 在**配置 → 原始 YAML**或磁盘 `config.yaml` 中修改。

### 监听

```yaml
listen: true
```

### 访问控制

在代理或隧道后面，每个请求都从代理的地址到达 Luker，因此 IP 白名单不再能区分客户端。关闭白名单，改用身份验证保护 Luker：

```yaml
whitelistMode: false
basicAuthMode: true
basicAuthUser:
  username: user
  password: password
```

多用户账户系统的用法相同，参见[鉴权与安全](/zh-CN/getting-started/deployment/authentication)。由于 `whitelistMode` 已关闭，Luker 要求存在一层身份验证，否则启动时会退出。

Luker 默认读取 `X-Forwarded-For` 和 `X-Real-IP`，并且在 `enableForwardedWhitelist: true` 时会把这两个转发地址拿去比对白名单。关闭白名单可以完全避开这一冲突。

### 限流与主机头

```yaml
rateLimiting:
  preferRealIpHeader: true

hostWhitelist:
  enabled: true
  hosts:
    - luker.example.com
```

`preferRealIpHeader` 让限流器按真实客户端地址而非代理地址统计请求。`hostWhitelist` 限制 Luker 响应哪些主机名，从而阻断针对公网可达部署的 DNS 重绑定攻击，把对外提供 Luker 服务的域名加进去。

### 代理后面生成正确的 URL

Luker 会根据 `X-Forwarded-Proto` 和 `X-Forwarded-Host` 构造部分绝对 URL，包括 OAuth 回调链接与局域网同步配对链接。上述 nginx 与 Apache 示例均已设置这两个请求头，使登录和同步链接指向公网地址。

## 安全

- **使用 HTTPS。** 在代理或隧道处解密 HTTPS。Luker 自带的 `ssl` 设置可用于直接提供 HTTPS，但反向代理是更常见的选择。
- **要求身份验证。** 按上面的方式启用基本认证或用户账户。绝不在没有其中任一项的情况下暴露 Luker。
- **设置主机白名单。** 它能在公网部署上封堵主机头伪造。
- **不要端口转发。** 隧道，或部署在已有公网 IP 的机器上的反向代理，已经足够，直接端口转发不行。
- **保持 Luker 更新。** 定期更新以获得最新的安全修复。

## 相关页面

- [管理员面板](/zh-CN/getting-started/deployment/admin-panel) —— 可视化配置中心与原始 YAML 编辑器
- [局域网访问](/zh-CN/getting-started/deployment/lan-access) —— 让同一网络内的设备访问 Luker
- [鉴权与安全](/zh-CN/getting-started/deployment/authentication) —— 基本认证、账户与白名单
- [基础配置](/zh-CN/getting-started/deployment/configuration) —— 完整配置参考
- [WebSocket 代理](/zh-CN/operations/architecture/ws-proxy) —— 为什么必须透传 WebSocket 升级
- [局域网同步](/zh-CN/operations/sync/lan-sync) —— 在两套 Luker 之间同步数据

:::
