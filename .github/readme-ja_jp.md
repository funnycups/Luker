<a name="readme-top"></a>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/hero-dark.png">
  <img alt="Luker — 次世代ロールプレイチャットプラットフォーム" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/hero-light.png">
</picture>

<div align="center">

[English](readme.md) | [Deutsch](readme-de_de.md) | [简体中文](readme-zh_cn.md) | [繁體中文](readme-zh_tw.md) | **日本語** | [Русский](readme-ru_ru.md) | [한국어](readme-ko_kr.md)

[![GitHub Stars](https://img.shields.io/github/stars/funnycups/Luker.svg?style=flat)](https://github.com/funnycups/Luker/stargazers)
[![GitHub Forks](https://img.shields.io/github/forks/funnycups/Luker.svg?style=flat)](https://github.com/funnycups/Luker/forks)
[![GitHub Issues](https://img.shields.io/github/issues/funnycups/Luker.svg?style=flat)](https://github.com/funnycups/Luker/issues)
[![License](https://img.shields.io/github/license/funnycups/Luker.svg?style=flat)](../LICENSE)
[![Docs](https://img.shields.io/badge/docs-luker.cups.moe-orange?style=flat)](https://luker.cups.moe)
[![Android APK](https://img.shields.io/badge/download-Android%20APK-3ddc84?style=flat&logo=android&logoColor=white)](https://github.com/funnycups/Luker/releases)
[![HarmonyOS HAP](https://img.shields.io/badge/build-HarmonyOS%20HAP-000000?style=flat)](https://luker.cups.moe/getting-started/clients/harmonyos)
[![iOS IPA](https://img.shields.io/badge/download-iOS%20IPA-000000?style=flat&logo=apple&logoColor=white)](https://github.com/funnycups/Luker/releases)
[![Desktop app](https://img.shields.io/badge/download-Windows%2C%20macOS%20%26%20Linux-0078d4?style=flat)](https://luker.cups.moe/getting-started/clients/desktop)

</div>

---

Luker は次世代のロールプレイチャットプラットフォームです。

- **グラフ規模の長期記憶** — ロールプレイを知識グラフへ自動的に蓄積し、LLM・RAG リコールで長編の伏線と人間関係を一貫して維持
- **マルチエージェント演出** — 固定パイプラインからメインライター率いるディレクターチームまで、文脈調査・場面設計・推敲・スキルのオンデマンド読み込みを協調実行
- **AI ネイティブ Workbench と MCP エコシステム** — 内蔵 AI Assistant に加え独立 CLI と MCP サーバーで外部コーディングエージェントと連携し、自然言語による診断・資産編集を行単位の diff とリロード後も有効な Undo で実行
- **インタラクティブ CardApp とマルチモーダル体験** — キャラクターカード内に操作可能なアプリを組み込み、2 層モデルによる自動挿絵、グローバルキャラクターアーカイブでの外見統一、NPC 発話帰属付きマルチボイス TTS を統合
- **ネイティブアプリと柔軟なデプロイ** — サーバー内蔵のデスクトップ・モバイル向けスタンドアロンアプリに加え、npm・Docker・Node.js によるセルフホストにも対応。バックエンドでの継続生成と LAN／暗号化 S3 同期を備え、SillyTavern と完全互換

## Luker とは

Luker は大規模言語モデルとのロールプレイのために専用設計された環境です。アダプティブな **Lens** テーマ、**AI Assistant** を内蔵した統合 **Workbench**（`Alt+W`）、グラフベースの長期記憶、再利用できるスキルライブラリとライブ実行パネルを備えたマルチエージェント編排、**CardApp Studio**、自動挿絵付きの画像スタジオ、LAN 同期および暗号化 S3 同期、そしてバックエンド全体をローカルで動かすネイティブデスクトップ・モバイルアプリを搭載。すべてが 1 回のインストールに収まっており、サードパーティの拡張機能は必要ありません。

Luker は [SillyTavern](https://github.com/SillyTavern/SillyTavern) をベースに構築されており、SillyTavern との **100% のデータ互換性**を保っています。キャラクターカード、ワールド情報、プリセット、チャットは双方向にそのまま移行でき、移行コストはゼロです。

## ハイライト

### Workbench — 1 つのウィンドウで設定・診断・管理まで

`Alt+W`、トップバーのボタン、またはワンドメニューから **Workbench** を開くと、ワンクリックのスターター構成とヘルスチェックを備えた **Easy** モードと、プロンプトのトークン内訳・ローカル診断提案・API とプリセットの一元管理・設定スナップショット・リロードをまたぐ元に戻す履歴・記憶グラフ／オーケストレーター／画像生成の統合ワークスペースを備えた **Expert** モードを自在に切り替えられます。

<img alt="プロンプトトークン内訳・提案・統合ワークスペースを表示した Workbench 概要" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/workbench/01-overview.png" width="720">

→ [Workbench のドキュメント](https://luker.cups.moe/advanced/workbench/)

### AI Assistant — リアルタイム診断と自然言語でのあらゆる設定編集

**Workbench** に組み込まれ、キャラクターカード・ワールド情報・プリセット・実行パネルの **AI** ボタンからも直接起動できる **AI Assistant** は、直近の生リクエスト、フロントエンドおよびサーバーログ、プロンプト組み立てシミュレーション、現在の UI 状態を自在に調査します。そのまま同じ会話でキャラクターカード、ワールド情報、チャット補完プリセット、正規表現スクリプト、記憶グラフ、オーケストレーター設定、スキルを編集し、展開可能な行単位の diff カードとリロード後も有効な **Undo** を表示します。

![AI Assistant のデモ](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/ai-assistant-demo.gif)

→ [AI Assistant のドキュメント](https://luker.cups.moe/advanced/workbench/ai-assistant)

### CLI & MCP — 外部の AI エージェントを稼働中のサーバーに接続

サーバー依存のない軽量な独立パッケージ `@funnycups/luker-cli`（`npm i -g @funnycups/luker-cli` または `npx -y @funnycups/luker-cli`）として利用できます。`luker-cli` と内蔵の stdio MCP サーバー（`luker-cli mcp`）は稼働中の Luker サーバーへ直接接続し、内蔵 **AI Assistant** と共通のサーバー側仮想ファイルシステム、ブラウザーページブリッジ、3 ウェイのトランザクション型 **Undo** 機能を利用します。Claude Code、Codex、OpenCode などの外部 AI エージェントハーネスや任意の MCP クライアントから、現在のアカウント権限のままキャラクターカード・ワールド情報・プリセット・記憶グラフ・チャット状態を読み書きし、サーバー側サンドボックス検索や双方向ファイル同期、リクエストログやパフォーマンス指標の調査を行えます。

ローカルのシングルユーザーモードではループバック CSRF ハンドシェイクを自動で完了します。リモート環境やマルチユーザー運用では標準の RFC 8628 ブラウザーデバイス認可に対応し、`luker-cli auth login` やサードパーティクライアントがブラウザーの確認ページからワンクリック承認で独立したライフサイクルを持つパーソナルアクセストークンを発行できるほか、アカウント設定での手動管理も可能です。サーバーログとバックエンドのパフォーマンス診断は管理者専用に制限されます。`luker-cli skill install` または `npx skills add funnycups/Luker` でハーネス用スキルを導入でき、`luker-cli mcp print-config` を実行するとクライアント向けの `mcpServers` 設定スニペットをそのまま出力できます。

→ [CLI & MCP のドキュメント](https://luker.cups.moe/advanced/workbench/cli-and-mcp)

### Memory Graph — キャラクターが本当に覚えている

知識グラフによる長期記憶です。チャットの内容は、型付きのノード（キャラクター、場所、イベント、プロットライン）とそれらをつなぐリンクに抽出されます。返信の前に LLM または RAG リコールがグラフをたどり、最も関連性の高い記憶を注入します。主人公が以前訪れた場所に戻ると、長く登場していなかった序盤のキャラクターや細部が正確に想起されます。

![Memory Graph のデモ](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/memory-graph-demo.gif)

→ [Memory Graph のドキュメント](https://luker.cups.moe/advanced/memory-graph)

### Multi-Agent Orchestrator — 固定パイプラインからディレクターチームまで

自由に構成できるエージェントチームが先行して探索・計画・執筆を担います。スカウトが設定や伏線を確認し、プランナーが場面を設計し、クリティックが口調と整合性を検品します。進行状況はフローティングの **Run Panel** にリアルタイムで表示され、完全な実行トレースが **Workbench → Orchestration** に残ります。**Pipeline (Spec)**、**Single Assistant**、**Dispatch (Agenda)**、**Research Loop**、**Director Team** の各モードから選べます。

![Orchestrator のデモ](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/orchestrator-demo.gif)

→ [Orchestrator のドキュメント](https://luker.cups.moe/advanced/orchestrator/)

### Skills — 必要なときに読み込む再利用可能な知識パック

エージェントが必要なときに読み込む、再利用可能な知識パックです。執筆ルール、口調の取り決め、決まり文句を避けるためのチェックリストなどを収めます。フォーマットは Anthropic の Claude Skills と互換性があります。デフォルトの Director プロファイルや Workbench AI Assistant にスキルが同梱されており、キャラクターカードやプリセットに添えて配布することもできます。

<img alt="インストール済みスキルと同梱スキルを表示したスキルマネージャー" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/skills/manager-installed-tab.png" width="720">

→ [Skills のドキュメント](https://luker.cups.moe/advanced/skills/)

### CardApp Studio — インタラクティブなキャラクターカードを構築する

通常のキャラクターカードやワールド情報の編集は **Workbench → AI Assistant** で直接行え、カード内に埋め込むインタラクティブな **CardApp** の開発には **CardApp Studio** を利用できます。CodeMirror 6 コードエディター、AI アシスタントパネル、ファイルツリー、ライブプレビュー、Git コミット履歴、項目ごとの diff 承認を備えています。

![CardApp Studio のデモ](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/cardapp-studio-demo.gif)

→ [CardApp 概要](https://luker.cups.moe/advanced/cardapp/) · [CardApp Studio](https://luker.cups.moe/advanced/cardapp/studio)

### 画像生成とスタジオ — 対話型の画像作成とシーン自動挿絵

ロールプレイ中にシーンの挿絵を自動生成できるほか、**Workbench → Image Studio** で参照画像や複数ターンの対話を使って自由に画像を仕上げられます。共有の **Character Archive** により、場面をまたいでもキャラクターの外見を一貫して保てます。

<img alt="Workbench 内の Image Studio" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/image-generation/03-workbench-studio-gallery.png" width="720">

→ [画像生成のドキュメント](https://luker.cups.moe/extensions/image-generation)

### Lens テーマと読書タイポグラフィ — 長時間の読書に最適化

**Night**・**Mist**・**Ink**・**Paper**・**Auto** の各パレットを備えた **Lens** テーマを標準搭載。ロールごとの読書タイポグラフィ調整、ライブプレビュー、端末間で同期されるローカル／オンラインフォントライブラリに対応しています。

<img alt="Lens テーマと読書タイポグラフィ設定" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/themes/01-theme-picker.png" width="720">

→ [テーマのドキュメント](https://luker.cups.moe/core/settings/themes)

### ネイティブ Android APK — プラットフォーム全体をスマートフォンに

Luker のバックエンドは Android アプリの*中*で動きます。APK をインストールして開けば、1 台の端末で完全なサーバーと UI が手に入ります。Termux も、手動での Node インストールも、ポートフォワーディングも不要です。初回起動画面ではバックアップ ZIP をインポートできます。

![Android APK のデモ](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/android-apk-demo.gif)

→ [Android アプリガイド](https://luker.cups.moe/getting-started/clients/android)

### ネイティブ HarmonyOS アプリ — プラットフォーム全体を端末に

Luker のバックエンドは HarmonyOS アプリの*中*でも動きます。DevEco Studio でソースから HAP をビルドし、ご自身の Huawei 開発者アカウントで署名してインストールすれば、1 台の端末で完全なサーバーと UI が動作します。ターミナルツールも、手動での Node インストールも不要です。

![HarmonyOS のデモ](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/harmonyos-demo.gif)

→ [HarmonyOS アプリガイド](https://luker.cups.moe/getting-started/clients/harmonyos)

### ネイティブ iOS アプリ — プラットフォーム全体を iPhone と iPad に

Luker のバックエンドは iOS アプリの*中*でも動きます。署名されていない IPA をインストールし、AltStore または SideStore でご自身の Apple ID を使って署名すれば、1 台の端末で完全なサーバーと UI が動作します。ターミナルも、手動での Node インストールも、ポート転送も不要です。

![iOS のデモ](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/ios-demo.gif)

→ [iOS アプリガイド](https://luker.cups.moe/getting-started/clients/ios)

### ネイティブデスクトップアプリ — Windows、macOS、Linux

Luker のバックエンドはパッケージ化されたデスクトップアプリの*中*でも動きます。Releases からお使いのプラットフォーム向けのインストーラーまたはアーカイブを入手して開けば、完全なサーバーと UI がネイティブウィンドウで動作します。

![デスクトップアプリのデモ](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/desktop-app-demo.gif)

→ [デスクトップアプリガイド](https://luker.cups.moe/getting-started/clients/desktop)

### Search Tools — キャラクターが Web を検索できる

書き手の LLM にリアルタイムの Web 検索ツール（DuckDuckGo、SearXNG、Brave）を持たせるか、生成前に検索エージェントを実行して、返信が始まる前に結果をワールド情報へ書き込ませることができます。本物の検索エンジンによる結果であり、学習データの記憶ではありません。

→ [Search Tools のドキュメント](https://luker.cups.moe/extensions/search-tools)

### LAN 同期と S3 同期

同じネットワーク上にある 2 つの Luker インスタンスをペアリングするか、暗号化された S3 互換オブジェクトストレージ経由で同期できます。チャット、カード、ワールド情報、設定をデスクトップとモバイル間で常に最新に保てます。

→ [同期の概要](https://luker.cups.moe/operations/sync/) · [LAN 同期](https://luker.cups.moe/operations/sync/lan-sync) · [S3 同期](https://luker.cups.moe/operations/sync/s3-sync)

### チャットの結合と分割

長いチャットを任意のターンで分割したり、チャットを結合したりできます。分岐履歴は一貫したまま保たれます。

<img alt="チャットの結合と分割" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/chat-merge-split/07-split-dialog-three-segments.png" width="720">

→ [チャットの結合と分割](https://luker.cups.moe/core/chat/merge-split)

### TTS による NPC セリフの話者割り当て

TTS を有効にすると、返信内の引用されたセリフをそれぞれの話者の声で再生できます。バックグラウンド処理がセリフの話者を割り出し、検出された NPC はボイスマップに自動で追加されます。あらかじめ登録しておいた名前は最初の再生から認識されます。

<img alt="チャットメッセージ内のセリフの再生ボタン" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/tts-npc-attribution/03-inline-buttons-zoom.png" width="678">

→ [TTS による NPC セリフの話者割り当て](https://luker.cups.moe/extensions/tts/npc-attribution)

### モデルを変えても、プロンプト設定はそのまま

SillyTavern では API 接続とチャット補完プリセットが一体で動くため、モデルを切り替えるとプロンプト設定も一緒に引っ張られます。Luker はこの 2 つを分離しました。プロンプト設定を組み直さずにモデルを差し替え、API キーに触れずにプリセットを差し替えられます。

→ [プリセット分離](https://luker.cups.moe/operations/architecture/preset-decoupling)

### タブを閉じても、返信は書き続けられる

生成はバックエンド上で実行され、WebSocket で UI にストリーミングされます。タブを再読み込みしても、ノートパソコンの蓋を閉じても、Wi-Fi が切れても、返信はサーバー上で書き続けられ、戻ってきた瞬間に UI へ再接続します。失われるものも、やり直すものもありません。

→ [バックエンドのストレージとライフサイクル](https://luker.cups.moe/operations/architecture/backend-storage)

---

その仕上げとして、プリセットやプロンプトのグループ化、キャラクターカードに同梱されるペルソナとプリセット、元に戻すトースト、ワールド情報の発火トレース、ライブの Request Inspector、各プロバイダーからリアルタイム取得するモデルリストなど、便利な機能が数多く揃っています。詳細は[ドキュメント](https://luker.cups.moe)を参照してください。

## スクリーンショット

<table>
  <tr>
    <td width="50%"><img alt="行単位の diff と Undo を備えた Workbench AI Assistant" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/workbench/02-ai-assistant.png"></td>
    <td width="50%"><img alt="Memory Graph インスペクター" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/memory-graph/memory-graph-view.png"></td>
  </tr>
  <tr>
    <td width="50%"><img alt="Workbench 内の Orchestrator 実行トレース" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/orchestrator/orch-runtime-trace.png"></td>
    <td width="50%"><img alt="CardApp Studio のワークスペース" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/cardapp-studio/studio-overview.png"></td>
  </tr>
</table>

## はじめに

- **デスクトップ（Node.js）** — `git clone https://github.com/funnycups/Luker.git && cd Luker && npm install && node server.js`。Node.js 24 以降が必要です。→ [クイックスタート](https://luker.cups.moe/getting-started/quick-start)
- **デスクトップアプリ** — [Releases](https://github.com/funnycups/Luker/releases) ページからお使いのプラットフォーム向けのインストーラーまたはアーカイブを入手してインストールしてください。→ [デスクトップアプリガイド](https://luker.cups.moe/getting-started/clients/desktop)
- **Android APK** — [Releases](https://github.com/funnycups/Luker/releases) ページから最新の署名済み APK を入手してインストールしてください。→ [Android アプリガイド](https://luker.cups.moe/getting-started/clients/android)
- **iOS IPA** — [Releases](https://github.com/funnycups/Luker/releases) ページから未署名 IPA を入手し、AltStore または SideStore で署名してインストールしてください。→ [iOS アプリガイド](https://luker.cups.moe/getting-started/clients/ios)
- **HarmonyOS HAP** — ソースから未署名 HAP をビルドし、ご自身の Huawei 開発者アカウントで署名してインストールしてください。→ [HarmonyOS アプリガイド](https://luker.cups.moe/getting-started/clients/harmonyos)
- **Docker** — リポジトリルートにある compose ファイルを使って `docker compose up`。→ [クイックスタート](https://luker.cups.moe/getting-started/quick-start)

## SillyTavern からの移行

Luker は SillyTavern と双方向で 100% のデータ互換性があります。`data/` フォルダーを丸ごとコピーするだけで完了します — カード、ワールド情報、プリセット、チャット、ペルソナ、設定すべてそのままです。グローバルなサードパーティ拡張は `data/` の外にある `public/scripts/extensions/third-party/` に保存されているため、別途コピーしてください。元に戻したくなったら逆方向にコピーするだけです。Luker 独自のデータ（記憶グラフ、オーケストレーター設定）は別の状態ファイルに保存され、SillyTavern 側では無視されます。**移行前には念のため必ずバックアップを取ってください。**

→ [移行ガイド](https://luker.cups.moe/getting-started/migration/from-sillytavern)

## コミュニティとフィードバック

- バグ報告と機能リクエスト：[GitHub Issues](https://github.com/funnycups/Luker/issues)
- Issue を立てる前にドキュメントをご確認ください：[luker.cups.moe](https://luker.cups.moe)

## コントリビューション

プルリクエストを歓迎します。[CONTRIBUTING.md](../CONTRIBUTING.md) を参照し、新しく Issue を立てる前に既存の Issue を検索してください。

## ライセンスとクレジット

**AGPL-3.0** ライセンスの下で公開されています。本プログラムは有用であることを願って配布されますが、無保証です。詳細は [GNU Affero General Public License](../LICENSE) を参照してください。

- **SillyTavern** を基盤に構築（Cohee、RossAscends、Wolfsblvt、および 300 人以上のコントリビューター）：<https://github.com/SillyTavern/SillyTavern>
- [TavernAI](https://github.com/TavernAI/TavernAI-v1) 1.2.8 by Humi（MIT ライセンス）
- CncAnon の TavernAITurbo mod の一部を許諾を得て使用
- Visual Novel Mode は [PepperTaco](https://github.com/peppertaco/Tavern/) に着想を得ています
- Noto Sans フォント by Google（OFL ライセンス）
- Lexer/Parser by [Chevrotain](https://github.com/chevrotain/chevrotain)（Apache-2.0）
- アイコンテーマ by [Font Awesome](https://fontawesome.com)（Icons CC BY 4.0、Fonts SIL OFL 1.1、Code MIT）
- デフォルトキャラクターコンテンツ by @OtisAlejandro（Seraphina）および @kallmeflocc
- Docker ガイド by [@mrguymiah](https://github.com/mrguymiah) および [@Bronya-Rand](https://github.com/Bronya-Rand)
- kokoro-js ライブラリ by [@hexgrad](https://github.com/hexgrad)（Apache-2.0）

## トップコントリビューター

[![Contributors](https://contrib.rocks/image?repo=funnycups/Luker)](https://github.com/funnycups/Luker/graphs/contributors)
