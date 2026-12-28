# 區域網路存取

::: tip 區域網路存取的作用
開啟主機網路監聽並放行內網白名單，使同一區域網路下的手機、平板或其他電腦透過瀏覽器直接存取主機上的 Luker 服務。
:::

::: quick

## 第一步：開啟外部監聽並放行區域網路網段 {#quick-config}

- **管理面板修改**：開啟**使用者設定 → 管理面板 → 後端 → 設定**，詳見[管理面板](/zh-TW/getting-started/deployment/admin-panel#visual-config-center)，在**網路與代理 → 服務監聽**中開啟**監聽外部網路介面**並儲存，再進入**安全與存取 → IP 白名單**，在**允許的 IP 規則**中貼上 `10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16` 點擊**新增**並儲存。
- **直接編輯 `config.yaml`**：無介面部署可修改主機 `config.yaml` 中的 `listen` 與 `whitelist` 後儲存：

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

若透過 Docker 部署，同時將 `docker-compose.yml` 中的連接埠對應從 `127.0.0.1:8000:8000` 修改為監聽全部網卡：

```yaml
ports:
  - 0.0.0.0:8000:8000
```

## 第二步：重新啟動 Luker {#quick-restart}

重新啟動服務使新設定生效：
- **終端機執行**：按 `Ctrl + C` 停止服務，再執行 `luker` 或 `npm start`。
- **Docker 部署**：在 compose 目錄執行 `docker compose up -d`。
- **桌面端 App**：完全結束應用後重新啟動。

確認啟動日誌輸出 `Luker is listening on IPv4: 0.0.0.0:8000`。

## 第三步：查詢主機的區域網路 IP {#quick-find-ip}

在執行 Luker 的電腦上開啟終端機，依系統執行對應命令：

**Windows：按 `Win + R`，輸入 `powershell` 後按 Enter，執行：**

```powershell
ipconfig
```

在目前連線的無線區域網路介面卡或乙太網路介面卡下方找到 **IPv4 位址**，形如 `192.168.1.23`。

**macOS 終端機：**

```bash
ipconfig getifaddr en0
```

**Linux 終端機：**

```bash
hostname -I
```

## 第四步：在另一台裝置上連線並驗證 {#quick-verify}

1. 確認手機、平板或另一台電腦與主機連在同一個 Wi-Fi 或路由器下。
2. 在該裝置的瀏覽器網址列輸入 `http://<主機區域網路IP>:8000`，例如 `http://192.168.1.23:8000`，注意通訊協定使用 `http://`。
3. 若主機防火牆彈出連接埠 `8000` 放行詢問，點擊**允許存取**。
4. 確認瀏覽器正常載入 Luker 介面。在公共或共享 Wi-Fi 環境下，請同步依[驗證與安全](/zh-TW/getting-started/deployment/authentication)啟用登入密碼。

:::

::: full

Luker 以 Web 服務的形式執行，預設僅接受本機連線，同一網路中的手機、平板或另一台電腦無法存取。開啟區域網路存取後，這些裝置即可透過瀏覽器使用同一套 Luker 資料。

常見用途：

- 電腦執行服務，手機或平板隨時使用
- 家中多台裝置共享同一套角色卡與聊天記錄
- 在 iPhone 或 iPad 上使用 Luker，可安裝自簽名應用或透過瀏覽器存取

如果目標是在兩台 Luker 之間同步資料，請見[區域網路同步](/zh-TW/operations/sync/lan-sync)，那是另一項功能。

## 預設設定為何無法存取

以下設定會阻止區域網路存取：

- `listen: false` —— Luker 僅綁定回環地址，其他裝置根本無法建立連線。
- `whitelistMode: true` —— Luker 拒絕所有不在 `whitelist` 列表中的地址。

在預設設定下，區域網路裝置要麼連線失敗，要麼在開啟監聽後收到 HTTP `403 Forbidden` 頁面，伺服器端主控台同時輸出 `Blocked connection from <ip>`。

要允許區域網路存取，需要同時修改監聽設定與白名單。

## 開啟監聽

開啟**使用者設定 → 管理面板 → 後端 → 設定 → 網路與代理 → 服務監聽**，詳見[管理面板](/zh-TW/getting-started/deployment/admin-panel#visual-config-center)，開啟**監聽外部網路介面**並點擊**儲存**；也可在 `config.yaml` 中設定：

```yaml
listen: true
```

`listenAddress` 與 `protocol` 保持預設即可：

```yaml
listenAddress:
  ipv4: 0.0.0.0
  ipv6: "[::]"
protocol:
  ipv4: true
  ipv6: false
```

啟動後，主控台會輸出 `Luker is listening on IPv4: 0.0.0.0:8000`，而不再是回環地址。修改檔案後需重新啟動服務。

## 允許區域網路裝置存取

### 方式一：將區域網路加入白名單

在**管理面板 → 後端 → 設定 → 安全與存取 → IP 白名單**中保持**啟用 IP 白名單**開啟，向**允許的 IP 規則**批次新增裝置所在網段並儲存；也可在 `config.yaml` 中設定：

```yaml
whitelistMode: true
whitelist:
  - ::1
  - 127.0.0.1
  - 192.168.0.0/16
```

支援單一地址、CIDR 網段以及 `192.168.1.*` 這類萬用字元。請保留 `127.0.0.1` 與 `::1`，否則本機也無法存取。若不確定網段，可一次加入全部私有位址範圍：

```yaml
whitelist:
  - ::1
  - 127.0.0.1
  - 10.0.0.0/8
  - 172.16.0.0/12
  - 192.168.0.0/16
```

### 方式二：關閉白名單

將 `whitelistMode` 設為 `false` 後，Luker 會接受任意地址。此設定被視為不安全，Luker 要求至少還有一層防護，否則在啟動時結束：

- 啟用 Basic Auth，見[驗證與安全](/zh-TW/getting-started/deployment/authentication)
- 啟用多使用者帳號，並為每個管理員使用者設定密碼
- 設定 `securityOverride: true`，僅用於除錯

## 查詢主機地址

在執行 Luker 的機器上查詢其區域網路地址：

```bash
# Windows
ipconfig

# macOS
ipconfig getifaddr en0

# Linux
hostname -I
```

找到形如 `192.168.1.23` 的私有網段 IPv4 地址。

## 從另一台裝置存取

在另一台裝置上開啟瀏覽器，輸入主機地址與連接埠：

```
http://192.168.1.23:8000
```

使用 `http://`，不要用 `https://`。地址必須是主機的區域網路地址，而非 `localhost`。

## Docker

[快速開始](/zh-TW/getting-started/quick-start)中的 Docker compose 檔案將連接埠綁定到 `127.0.0.1:8000`，請求在到達 Luker 之前就會被攔截。將連接埠對應改為在所有網路介面上發布，並在掛載的 `config.yaml` 中設定 `listen: true` 與白名單：

```yaml
ports:
  - 0.0.0.0:8000:8000
```

## 安全

區域網路並不天然可信，公用 Wi-Fi 尤其如此。向其他裝置開放 Luker 之前：

- 啟用 Basic Auth 或多使用者帳號系統。
- 只有少數裝置需要存取時，保持白名單範圍盡量窄。
- 不要在路由器上設定連接埠轉送。若需從區域網路外存取 Luker，請改用 VPN 或隧道服務。

## iOS

iPhone 與 iPad 可安裝自簽名應用在本機執行，也可透過瀏覽器存取另一台裝置上的 Luker。兩種方式見 [iOS](/zh-TW/getting-started/clients/ios)。

## 疑難排解

- **出現 403 Forbidden 頁面** —— 裝置地址不在白名單中，將其加入或放寬網段。
- **連線逾時或被拒絕，且主控台沒有任何輸出** —— 服務不可達。檢查 `listen` 是否為 `true`，以及主機防火牆是否允許該連接埠：
  - Windows：在防火牆中允許 Node.js，並將網路設定檔設為「私人」。
  - Linux：`sudo ufw allow 8000`
  - macOS：在「系統設定」中允許 Node 行程的傳入連線。
- **只有主機能連線** —— 另一台裝置使用的仍是 `localhost`，請改用主機的區域網路地址。

## 相關頁面

- [管理面板](/zh-TW/getting-started/deployment/admin-panel) —— 視覺化設定中心與原始 YAML 編輯器
- [基礎設定](/zh-TW/getting-started/deployment/configuration) —— 完整的設定項說明
- [驗證與安全](/zh-TW/getting-started/deployment/authentication) —— Basic Auth、帳號與白名單
- [區域網路同步](/zh-TW/operations/sync/lan-sync) —— 在兩台 Luker 之間同步資料

:::
