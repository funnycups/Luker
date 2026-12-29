<a name="readme-top"></a>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/hero-dark.png">
  <img alt="Luker — 차세대 롤플레이 채팅 플랫폼" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/hero-light.png">
</picture>

<div align="center">

[English](readme.md) | [Deutsch](readme-de_de.md) | [简体中文](readme-zh_cn.md) | [繁體中文](readme-zh_tw.md) | [日本語](readme-ja_jp.md) | [Русский](readme-ru_ru.md) | **한국어**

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

Luker는 차세대 롤플레이 채팅 플랫폼입니다.

- **그래프 기반 장기 기억** — 롤플레이를 지식 그래프로 자동 축적하고 LLM·RAG 리콜로 장편 서사의 복선과 인물 관계를 일관되게 유지
- **멀티 에이전트 연출 오케스트레이션** — 고정 파이프라인부터 메인 작가가 이끄는 디렉터 팀까지, 맥락 탐색·장면 기획·초안 검토와 Skills 온디맨드 로딩을 협업 수행
- **AI 네이티브 워크벤치와 MCP 생태계** — 내장 AI Assistant와 독립 CLI·MCP 서버로 외부 코딩 에이전트까지 연결해 자연어로 요청을 진단하고 자산을 편집하며, 줄 단위 diff와 새로고침 이후에도 유지되는 무손실 실행 취소 지원
- **인터랙티브 CardApp과 멀티모달 몰입 경험** — 캐릭터 카드 안에 플레이 가능한 앱을 내장하고, 2단계 모델 자동 삽화·전역 캐릭터 아카이브 외형 일관성 유지·NPC 대사 화자 귀속 기반 다중 음성 TTS를 통합
- **네이티브 앱과 유연한 배포** — 서버를 내장한 데스크톱·모바일 독립 앱과 npm·Docker·Node.js 셀프 호스팅을 모두 지원하며, 백엔드 지속 생성과 LAN·암호화 S3 동기화, SillyTavern 완전 호환 제공

## Luker란 무엇인가

Luker는 대규모 언어 모델과의 롤플레이를 위해 처음부터 설계된 환경입니다. 적응형 **Lens** 테마, **AI Assistant**를 내장한 통합 **Workbench**(`Alt+W`), 그래프 기반 장기 기억, 재사용 가능한 스킬 라이브러리와 실시간 실행 패널을 갖춘 멀티 에이전트 오케스트레이터, **CardApp Studio**, 자동 삽화 기능이 포함된 이미지 스튜디오, LAN 및 암호화 S3 동기화, 그리고 백엔드 전체를 로컬에서 실행하는 네이티브 데스크톱·모바일 앱까지 — 하나의 설치본에 모두 포함되어 서드파티 확장이 필요 없습니다.

Luker는 [SillyTavern](https://github.com/SillyTavern/SillyTavern)을 기반으로 만들어졌으며, SillyTavern과 **100% 데이터 호환**을 유지합니다. 캐릭터 카드, 월드 인포, 프리셋, 채팅이 양방향으로 오가며 마이그레이션 비용이 들지 않습니다.

## 주요 기능

### Workbench — 한 창에서 설정, 진단, 관리까지

`Alt+W`, 상단 바 버튼 또는 요술봉 메뉴로 **Workbench**를 열어 원클릭 시작 프리셋과 상태 점검을 제공하는 **Easy** 모드와 프롬프트 토큰 분석, 로컬 진단 제안, 통합 API·프리셋 관리, 설정 스냅샷 백업, 새로고침 이후에도 유지되는 실행 취소, 그리고 Memory Graph·Orchestration·이미지 생성 내장 워크스페이스를 갖춘 **Expert** 모드를 전환할 수 있습니다.

<img alt="프롬프트 토큰 분포, 제안, 내장 워크스페이스를 보여 주는 Workbench 개요" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/workbench/01-overview.png" width="720">

→ [Workbench 문서](https://luker.cups.moe/advanced/workbench/)

### AI Assistant — 실시간 진단과 대화형 전체 설정 편집

**Workbench**에 내장되어 있으며 캐릭터 카드, 월드 인포, 프리셋, 실행 패널 도구 모음의 **AI** 버튼에서도 바로 열 수 있는 **AI Assistant**는 최근 원본 요청, 프론트엔드·서버 로그, 프롬프트 시뮬레이션, 실시간 UI 상태를 조회합니다. 같은 대화 안에서 캐릭터 카드, 월드 인포, 채팅 완성 프리셋, 정규식 스크립트, Memory Graph, Orchestration 프로필, Skills를 편집하고, 펼칠 수 있는 줄 단위 diff 카드와 새로고침 후에도 동작하는 **Undo**를 제공합니다.

![AI Assistant 데모](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/ai-assistant-demo.gif)

→ [AI Assistant 문서](https://luker.cups.moe/advanced/workbench/ai-assistant)

### CLI & MCP — 외부 AI 에이전트를 실행 중인 서버에 연결

서버 의존성이 없는 경량 독립 패키지 `@funnycups/luker-cli`(`npm i -g @funnycups/luker-cli` 또는 `npx -y @funnycups/luker-cli`)로 설치·실행할 수 있습니다. `luker-cli`와 내장 stdio MCP 서버(`luker-cli mcp`)는 실행 중인 Luker 서버에 직접 연결되어 내장 **AI Assistant**와 동일한 서버 측 가상 파일 시스템, 브라우저 페이지 브리지, 3-way 트랜잭션 **Undo** 기능을 공유합니다. Claude Code, Codex, OpenCode 같은 외부 AI 에이전트 하네스와 모든 MCP 클라이언트가 현재 계정 권한으로 캐릭터 카드, 월드 인포, 프리셋, Memory Graph, 채팅 상태를 직접 읽고 편집하며, 서버 측 샌드박스 검색과 양방향 파일 동기화, 요청 로그 및 성능 지표 진단을 수행할 수 있습니다.

로컬 단일 사용자 모드에서는 루프백 CSRF 핸드셰이크를 자동으로 처리합니다. 원격 및 다중 사용자 배포에서는 표준 RFC 8628 브라우저 디바이스 인가를 지원해 `luker-cli auth login`과 서드파티 클라이언트가 브라우저 확인 페이지에서 원클릭 승인으로 독립적인 수명 주기를 갖는 개인 액세스 토큰을 발급받을 수 있으며, 계정 설정에서 수동 관리도 가능합니다. 서버 로그와 백엔드 성능 진단은 관리자 전용으로 제한됩니다. `luker-cli skill install` 또는 `npx skills add funnycups/Luker`로 하네스 스킬을 설치하고, `luker-cli mcp print-config`로 클라이언트에 바로 붙여 넣을 `mcpServers` 설정 스니펫을 출력할 수 있습니다.

→ [CLI & MCP 문서](https://luker.cups.moe/advanced/workbench/cli-and-mcp)

### Memory Graph — 캐릭터가 진짜로 기억하는 법

지식 그래프 기반의 장기 기억입니다. 채팅 내용은 유형이 지정된 노드(캐릭터, 장소, 사건, 스토리라인)로 정제되고 서로 연결됩니다. 답변 전에 LLM 또는 RAG 리콜이 그래프를 순회하며 가장 관련성 높은 기억을 주입합니다. 주인공이 이전 장소로 돌아가면 오랫동안 등장하지 않았던 초반 캐릭터와 세부 사항이 정확히 떠오릅니다.

![Memory Graph 데모](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/memory-graph-demo.gif)

→ [Memory Graph 문서](https://luker.cups.moe/advanced/memory-graph)

### Multi-Agent Orchestrator — 고정 파이프라인부터 디렉터 팀까지

구성 가능한 에이전트 팀이 먼저 맥락을 탐색하고 장면을 기획하거나 직접 본문을 집필합니다. 스카우트가 설정과 복선을 확인하고, 플래너가 장면을 구성하며, 크리틱이 말투와 일관성을 검토합니다. 진행 상황은 플로팅 **Run Panel**에 실시간 스트리밍되며 전체 실행 트레이스가 **Workbench → Orchestration**에 저장됩니다. **Pipeline (Spec)**, **Single Assistant**, **Dispatch (Agenda)**, **Research Loop**, **Director Team** 모드를 지원합니다.

![Orchestrator 데모](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/orchestrator-demo.gif)

→ [Multi-Agent Orchestrator 문서](https://luker.cups.moe/advanced/orchestrator/)

### Skills — 필요할 때 불러오는 재사용 가능한 지식 팩

에이전트가 필요할 때 읽는 재사용 가능한 지식 팩입니다. 글쓰기 규칙, 말투 규칙, 클리셰 방지 체크리스트 등을 담으며 Anthropic Claude Skills 형식과 호환됩니다. 기본 Director 프로필과 Workbench AI Assistant에 번들 스킬이 포함되어 있으며, 캐릭터 카드나 프리셋과 함께 배포할 수도 있습니다.

<img alt="설치된 스킬과 번들 스킬을 보여주는 스킬 관리자" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/skills/manager-installed-tab.png" width="720">

→ [Skills 문서](https://luker.cups.moe/advanced/skills/)

### CardApp Studio — 인터랙티브 캐릭터 카드 제작

일반 캐릭터 카드와 월드 인포 편집은 **Workbench → AI Assistant**에서 바로 진행하고, 카드 안에 내장되는 인터랙티브 **CardApp**은 **CardApp Studio**에서 개발할 수 있습니다. CodeMirror 6 코드 편집기, AI 어시스턴트 패널, 파일 트리, 라이브 프리뷰, Git 커밋 히스토리, 항목별 diff 승인을 제공합니다.

![CardApp Studio 데모](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/cardapp-studio-demo.gif)

→ [CardApp 개요](https://luker.cups.moe/advanced/cardapp/) · [CardApp Studio](https://luker.cups.moe/advanced/cardapp/studio)

### 이미지 생성과 스튜디오 — 대화형 이미지 제작과 자동 삽화

롤플레이 중 장면 삽화를 자동으로 생성하거나 **Workbench → Image Studio**에서 참조 이미지와 멀티턴 대화로 이미지를 다듬을 수 있습니다. 전역 **Character Archive**로 여러 장면에서도 캐릭터 외형을 일관되게 유지합니다.

<img alt="Workbench 내 Image Studio" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/image-generation/03-workbench-studio-gallery.png" width="720">

→ [이미지 생성 문서](https://luker.cups.moe/extensions/image-generation)

### Lens 테마와 읽기 타이포그래피 — 장시간 읽기를 위한 설계

**Night**, **Mist**, **Ink**, **Paper**, **Auto** 팔레트를 제공하는 기본 **Lens** 테마와 역할별 읽기 타이포그래피 설정, 실시간 미리보기, 기기 간 동기화되는 로컬·온라인 커스텀 폰트 라이브러리를 제공합니다.

<img alt="Lens 테마와 읽기 타이포그래피 설정" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/themes/01-theme-picker.png" width="720">

→ [테마 문서](https://luker.cups.moe/core/settings/themes)

### Native Android APK — 휴대폰에서 실행되는 완전한 플랫폼

Luker 백엔드는 Android 앱 *안에서* 실행됩니다. APK를 설치하고 열면 기기 한 대에서 완전한 서버와 UI를 모두 사용할 수 있습니다 — Termux도, 수동 Node 설치도, 포트 포워딩도 필요 없습니다. 첫 실행 화면에서 백업 ZIP을 가져올 수 있습니다.

![Android APK 데모](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/android-apk-demo.gif)

→ [Android 앱 가이드](https://luker.cups.moe/getting-started/clients/android)

### Native HarmonyOS 앱 — 기기에서 실행되는 완전한 플랫폼

Luker 백엔드는 HarmonyOS 앱 *안에서*도 실행됩니다. DevEco Studio로 소스에서 HAP를 빌드하고 본인의 Huawei 개발자 계정으로 서명해 설치하면 기기 한 대에서 완전한 서버와 UI가 실행됩니다.

![HarmonyOS 데모](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/harmonyos-demo.gif)

→ [HarmonyOS 앱 가이드](https://luker.cups.moe/getting-started/clients/harmonyos)

### Native iOS 앱 — iPhone과 iPad에서 실행되는 완전한 플랫폼

Luker 백엔드는 iOS 앱 *안에서*도 실행됩니다. 서명되지 않은 IPA를 설치하고 AltStore 또는 SideStore에서 본인의 Apple ID로 서명하면 기기 한 대에서 완전한 서버와 UI가 실행됩니다.

![iOS 데모](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/ios-demo.gif)

→ [iOS 앱 가이드](https://luker.cups.moe/getting-started/clients/ios)

### Native 데스크톱 앱 — Windows, macOS, Linux

Luker 백엔드는 패키징된 데스크톱 앱 *안에서*도 실행됩니다. Releases에서 사용하는 플랫폼용 설치 파일이나 압축 파일을 내려받아 열면 네이티브 창에서 완전한 서버와 UI가 실행됩니다.

![데스크톱 앱 데모](https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/branding/desktop-app-demo.gif)

→ [데스크톱 앱 가이드](https://luker.cups.moe/getting-started/clients/desktop)

### Search Tools — 캐릭터도 웹 검색

답변 작성 LLM에 실시간 웹 검색 도구(DuckDuckGo, SearXNG, Brave)를 달아 주거나, 답변이 시작되기 전에 검색 에이전트를 실행해 결과를 월드 인포에 기록하게 할 수 있습니다. 실제 검색 엔진을 기반으로 동작합니다.

→ [Search Tools 문서](https://luker.cups.moe/extensions/search-tools)

### LAN 및 S3 동기화

같은 네트워크에 있는 두 Luker 인스턴스를 페어링하거나 암호화된 S3 호환 오브젝트 스토리지로 동기화하세요. 채팅, 카드, 월드 인포, 설정을 데스크톱과 모바일 사이에서 일치하게 유지할 수 있습니다.

→ [동기화 개요](https://luker.cups.moe/operations/sync/) · [LAN Sync](https://luker.cups.moe/operations/sync/lan-sync) · [S3 Sync](https://luker.cups.moe/operations/sync/s3-sync)

### 채팅 병합과 분할

긴 채팅을 원하는 턴에서 분할하거나 채팅을 병합할 수 있으며, 분기 히스토리도 일관되게 유지됩니다.

<img alt="채팅 병합과 분할" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/chat-merge-split/07-split-dialog-three-segments.png" width="720">

→ [채팅 병합과 분할](https://luker.cups.moe/core/chat/merge-split)

### TTS NPC 대사 화자 배정

TTS를 켜면 답변 속 따옴표로 묶인 대사를 화자별 목소리로 재생할 수 있습니다. 백그라운드에서 화자를 판별해 새 NPC를 음성 맵에 자동 추가하며, 미리 등록한 이름은 첫 재생부터 인식합니다.

<img alt="채팅 메시지의 대사 재생 버튼" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/tts-npc-attribution/03-inline-buttons-zoom.png" width="678">

→ [TTS NPC 대사 화자 배정](https://luker.cups.moe/extensions/tts/npc-attribution)

### 모델을 바꿔도 프롬프트 설정은 그대로

SillyTavern에서는 API 연결과 채팅 완성 프리셋이 함께 움직이므로 모델을 바꾸면 프롬프트 구성까지 바뀝니다. Luker는 둘을 분리해 프롬프트를 유지한 채 모델을 바꾸고, API 키를 건드리지 않고 프리셋을 교체할 수 있습니다.

→ [프리셋 분리](https://luker.cups.moe/operations/architecture/preset-decoupling)

### 탭을 닫아도 답변은 계속

생성은 백엔드에서 실행되고 WebSocket을 통해 UI로 스트리밍됩니다. 탭을 새로고침하거나 노트북 덮개를 닫거나 Wi-Fi가 끊겨도 답변은 서버에서 계속 작성되며, 돌아오면 자동으로 UI에 다시 연결됩니다.

→ [백엔드 스토리지와 수명 주기](https://luker.cups.moe/operations/architecture/backend-storage)

---

그 밖에도 프리셋·프롬프트 그룹화, 캐릭터 카드에 포함된 페르소나와 프리셋, 실행 취소 토스트, 월드 인포 발동 트레이스, 실시간 Request Inspector, 제공자별 라이브 모델 목록 등 다양한 편의 기능을 제공합니다. 자세한 내용은 [문서](https://luker.cups.moe)에서 확인하세요.

## 스크린샷

<table>
  <tr>
    <td width="50%"><img alt="줄 단위 diff와 Undo가 포함된 Workbench AI Assistant" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/workbench/02-ai-assistant.png"></td>
    <td width="50%"><img alt="Memory Graph 인스펙터" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/memory-graph/memory-graph-view.png"></td>
  </tr>
  <tr>
    <td width="50%"><img alt="Workbench 내 Orchestrator 실행 트레이스" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/orchestrator/orch-runtime-trace.png"></td>
    <td width="50%"><img alt="CardApp Studio 워크스페이스" src="https://raw.githubusercontent.com/funnycups/Luker/release/docs/public/images/cardapp-studio/studio-overview.png"></td>
  </tr>
</table>

## 시작하기

- **데스크톱(Node.js)** — `git clone https://github.com/funnycups/Luker.git && cd Luker && npm install && node server.js`. Node.js 24 이상이 필요합니다. → [빠른 시작](https://luker.cups.moe/getting-started/quick-start)
- **데스크톱 앱** — [Releases](https://github.com/funnycups/Luker/releases) 페이지에서 플랫폼에 맞는 설치 파일이나 압축 파일을 내려받아 설치하세요. → [데스크톱 앱 가이드](https://luker.cups.moe/getting-started/clients/desktop)
- **Android APK** — [Releases](https://github.com/funnycups/Luker/releases) 페이지에서 최신 서명 APK를 내려받아 설치하세요. → [Android 앱 가이드](https://luker.cups.moe/getting-started/clients/android)
- **iOS IPA** — [Releases](https://github.com/funnycups/Luker/releases) 페이지에서 미서명 IPA를 내려받아 AltStore 또는 SideStore로 서명해 설치하세요. → [iOS 앱 가이드](https://luker.cups.moe/getting-started/clients/ios)
- **HarmonyOS HAP** — 소스에서 미서명 HAP를 빌드하고 본인의 Huawei 개발자 계정으로 서명한 뒤 설치하세요. → [HarmonyOS 앱 가이드](https://luker.cups.moe/getting-started/clients/harmonyos)
- **Docker** — 저장소 루트에 있는 compose 파일로 `docker compose up`을 실행하세요. → [빠른 시작](https://luker.cups.moe/getting-started/quick-start)

## SillyTavern에서 오셨나요?

Luker는 SillyTavern과 양방향 100% 데이터 호환을 유지합니다. `data/` 폴더를 통째로 복사하면 끝입니다 — 카드, 월드 인포, 프리셋, 채팅, 페르소나, 설정이 모두 그대로 이어집니다. 전역 서드파티 확장은 `data/` 바깥의 `public/scripts/extensions/third-party/`에 저장되므로 따로 복사해 주세요. 되돌아가고 싶을 때는 반대로 복사하면 됩니다. Luker 전용 데이터(메모리 그래프, 오케스트레이터 설정)는 SillyTavern이 무시하는 별도 상태 파일에 저장됩니다. **그래도 마이그레이션 전에 반드시 백업하세요.**

→ [마이그레이션 가이드](https://luker.cups.moe/getting-started/migration/from-sillytavern)

## 커뮤니티와 피드백

- 버그 제보 및 기능 요청: [GitHub Issues](https://github.com/funnycups/Luker/issues)
- 이슈를 등록하기 전에 문서를 먼저 읽어 주세요: [luker.cups.moe](https://luker.cups.moe)

## 기여하기

Pull Request를 환영합니다. [CONTRIBUTING.md](../CONTRIBUTING.md)를 참고하시고, 새 이슈를 올리기 전에 기존 이슈를 먼저 검색해 주세요.

## 라이선스와 크레딧

**AGPL-3.0** 라이선스로 배포됩니다. 이 프로그램은 유용하기를 바라며 배포되지만 어떠한 보증도 제공하지 않습니다. 자세한 내용은 [GNU Affero General Public License](../LICENSE)를 참고하세요.

- Cohee, RossAscends, Wolfsblvt 및 300명 이상의 기여자가 만든 **SillyTavern** 기반: <https://github.com/SillyTavern/SillyTavern>
- [TavernAI](https://github.com/TavernAI/TavernAI-v1) 1.2.8 by Humi(MIT 라이선스)
- CncAnon의 TavernAITurbo 모드 일부를 허가받아 사용
- Visual Novel 모드는 [PepperTaco](https://github.com/peppertaco/Tavern/)에서 영감을 받음
- Google의 Noto Sans 글꼴(OFL 라이선스)
- [Chevrotain](https://github.com/chevrotain/chevrotain)의 Lexer/Parser(Apache-2.0)
- [Font Awesome](https://fontawesome.com) 아이콘 테마(아이콘 CC BY 4.0, 글꼴 SIL OFL 1.1, 코드 MIT)
- @OtisAlejandro(Seraphina)와 @kallmeflocc의 기본 캐릭터 콘텐츠
- [@mrguymiah](https://github.com/mrguymiah)와 [@Bronya-Rand](https://github.com/Bronya-Rand)의 Docker 가이드
- [@hexgrad](https://github.com/hexgrad)의 kokoro-js 라이브러리(Apache-2.0)

## 주요 기여자

[![Contributors](https://contrib.rocks/image?repo=funnycups/Luker)](https://github.com/funnycups/Luker/graphs/contributors)
