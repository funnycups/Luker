import { readFileSync } from 'node:fs'
import { defineConfig } from 'vitepress'
import { createBuildTimeDiagramsPlugin, SUPPORTED_DIAGRAM_TYPES } from 'vitepress-plugin-diagrams'
import { emitRedirectFiles } from './redirects.mjs'
import { registerDocModeContainers, stripQuickBlocksForSearch } from './doc-mode-markdown.mjs'

const READING_MODE_INIT_SCRIPT = `(function(){var L='luker-docs-reading-mode',S='luker-docs-session-mode',m=null;try{var p=new URLSearchParams(location.search),u=p.get('mode');if(u==='quick'||u==='full'){m=u;try{if(p.get('persist')==='1'){localStorage.setItem(L,u);sessionStorage.removeItem(S)}else{sessionStorage.setItem(S,u)}}catch(e){}}}catch(e){}if(!m){try{var s=sessionStorage.getItem(S);if(s==='quick'||s==='full')m=s}catch(e){}}if(!m){try{var l=localStorage.getItem(L);if(l==='quick'||l==='full')m=l}catch(e){}}document.documentElement.dataset.readingMode=m||'full'})();`

const redirectMap: Record<string, string> = JSON.parse(
  readFileSync(new URL('./redirects.json', import.meta.url), 'utf-8'),
)

const diagrams = createBuildTimeDiagramsPlugin({
  diagramsDir: 'public/diagrams',
  publicPath: '/diagrams',
  diagramsDistDir: 'diagrams',
  krokiServerUrl: 'https://kroki.io',
})

type DocLocale = 'en' | 'zh-CN' | 'zh-TW'

const localeMeta: Record<DocLocale, { tagline: string }> = {
  en: { tagline: 'Next-gen Roleplay Chat Platform' },
  'zh-CN': { tagline: '下一代角色扮演聊天平台' },
  'zh-TW': { tagline: '下一代角色扮演聊天平台' },
}

function detectLocale(relativePath: string): DocLocale {
  if (relativePath.startsWith('zh-CN/')) return 'zh-CN'
  if (relativePath.startsWith('zh-TW/')) return 'zh-TW'
  return 'en'
}

function extractExcerpt(filePath: string): string | undefined {
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf-8')
  } catch {
    return undefined
  }
  const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
  const lines = body.split(/\r?\n/)
  let fenced = false
  const para: string[] = []
  for (const r of lines) {
    const line = r.trim()
    if (/^```/.test(line)) { fenced = !fenced; continue }
    if (fenced) continue
    if (line === '') {
      if (para.length > 0) break
      continue
    }
    if (/^#{1,6}\s/.test(line)) continue
    if (/^[<:]/.test(line)) continue
    if (/^!\[/.test(line)) continue
    if (/^[-*+]\s/.test(line) || /^\d+\.\s/.test(line)) continue
    para.push(line)
  }
  if (para.length === 0) return undefined
  let text = para.join(' ')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return undefined
  if (text.length > 180) {
    const cut = text.slice(0, 180)
    text = cut.replace(/\s+\S*$/, '') + '…'
  }
  return text
}

const zhCNSidebar = [
  {
    text: '开始使用',
    items: [
      { text: 'Luker 简介', link: '/zh-CN/getting-started/what-is-luker' },
      { text: '快速开始', link: '/zh-CN/getting-started/quick-start' },
      {
        text: '客户端安装',
        collapsed: true,
        items: [
          { text: '桌面端 App', link: '/zh-CN/getting-started/clients/desktop' },
          { text: 'Android App', link: '/zh-CN/getting-started/clients/android' },
          { text: 'iOS', link: '/zh-CN/getting-started/clients/ios' },
          { text: 'HarmonyOS App', link: '/zh-CN/getting-started/clients/harmonyos' },
        ],
      },
      {
        text: '迁移指南',
        collapsed: true,
        items: [
          { text: '从 SillyTavern 迁移', link: '/zh-CN/getting-started/migration/from-sillytavern' },
          { text: '从 Termux 迁移到 APK', link: '/zh-CN/getting-started/migration/from-termux' },
        ],
      },
      {
        text: '部署、访问与安全',
        collapsed: true,
        items: [
          { text: '管理员面板', link: '/zh-CN/getting-started/deployment/admin-panel' },
          { text: '基础配置', link: '/zh-CN/getting-started/deployment/configuration' },
          { text: '鉴权与安全', link: '/zh-CN/getting-started/deployment/authentication' },
          { text: '局域网访问', link: '/zh-CN/getting-started/deployment/lan-access' },
          { text: '远程访问', link: '/zh-CN/getting-started/deployment/remote-access' },
          { text: '认证与配额', link: '/zh-CN/getting-started/deployment/auth-and-quota' },
          { text: '公告', link: '/zh-CN/getting-started/deployment/announcements' },
          { text: '服务端插件', link: '/zh-CN/getting-started/deployment/server-plugins' },
        ],
      },
    ],
  },
  {
    text: '核心使用',
    items: [
      { text: 'API 连接', link: '/zh-CN/core/connections' },
      {
        text: '预设与提示词',
        collapsed: false,
        items: [
          { text: '预设基础', link: '/zh-CN/core/presets/' },
          { text: '提示词分组', link: '/zh-CN/core/presets/prompt-groups' },
          { text: '预设分组', link: '/zh-CN/core/presets/preset-groups' },
          { text: '预设关联世界书', link: '/zh-CN/core/presets/world-info' },
          { text: '角色卡绑定预设与人设', link: '/zh-CN/core/presets/card-bound' },
        ],
      },
      {
        text: '角色卡与人设',
        collapsed: false,
        items: [
          { text: '角色卡基础', link: '/zh-CN/core/characters/cards' },
          { text: '人设管理', link: '/zh-CN/core/characters/personas' },
        ],
      },
      {
        text: '世界书',
        collapsed: true,
        items: [
          { text: '世界书基础', link: '/zh-CN/core/world-info/' },
          { text: '世界书激活链路追踪', link: '/zh-CN/core/world-info/trace' },
        ],
      },
      {
        text: '聊天与消息',
        collapsed: true,
        items: [
          { text: '聊天管理', link: '/zh-CN/core/chat/management' },
          { text: '聊天合并与拆分', link: '/zh-CN/core/chat/merge-split' },
          { text: 'AI 帮答', link: '/zh-CN/core/chat/impersonate' },
          { text: '作者注释', link: '/zh-CN/core/chat/authors-note' },
          { text: '推理内容格式化', link: '/zh-CN/core/chat/reasoning-formatting' },
        ],
      },
      {
        text: '宏与变量',
        collapsed: true,
        items: [
          { text: '宏', link: '/zh-CN/core/macros/' },
          { text: '逐楼层变量', link: '/zh-CN/core/macros/variable-op-log' },
          { text: '状态系统', link: '/zh-CN/core/macros/state-system' },
        ],
      },
      {
        text: '界面与用户设置',
        collapsed: true,
        items: [
          { text: '用户设置与界面', link: '/zh-CN/core/settings/user-settings' },
          { text: '主题系统', link: '/zh-CN/core/settings/themes' },
        ],
      },
    ],
  },
  {
    text: '实用扩展',
    items: [
      {
        text: '语音朗读（TTS）',
        collapsed: false,
        items: [
          { text: 'TTS 基础配置与语音映射', link: '/zh-CN/extensions/tts/' },
          { text: 'TTS NPC 对白归属', link: '/zh-CN/extensions/tts/npc-attribution' },
        ],
      },
      {
        text: '正则脚本',
        collapsed: false,
        items: [
          { text: '正则基础教程', link: '/zh-CN/extensions/regex/' },
          { text: '正则规则作用范围', link: '/zh-CN/extensions/regex/scope' },
          { text: '插件注册正则', link: '/zh-CN/extensions/regex/provider' },
        ],
      },
      { text: '图像生成与 AI 插图', link: '/zh-CN/extensions/image-generation' },
      { text: '联网搜索', link: '/zh-CN/extensions/search-tools' },
      { text: '快捷回复', link: '/zh-CN/extensions/quick-reply' },
    ],
  },
  {
    text: '进阶创作与自动化',
    items: [
      {
        text: '工作台',
        collapsed: false,
        items: [
          { text: '概览与配置', link: '/zh-CN/advanced/workbench/' },
          { text: 'AI 问问', link: '/zh-CN/advanced/workbench/ai-assistant' },
          { text: 'CLI 与 MCP 服务', link: '/zh-CN/advanced/workbench/cli-and-mcp' },
        ],
      },
      { text: '记忆图', link: '/zh-CN/advanced/memory-graph' },
      {
        text: '多 Agent 编排',
        collapsed: true,
        items: [
          { text: '概览', link: '/zh-CN/advanced/orchestrator/' },
          { text: 'Spec 模式', link: '/zh-CN/advanced/orchestrator/spec' },
          { text: '单 Agent 模式', link: '/zh-CN/advanced/orchestrator/single' },
          { text: 'Agenda 模式', link: '/zh-CN/advanced/orchestrator/agenda' },
          { text: 'Loop 模式', link: '/zh-CN/advanced/orchestrator/loop' },
          { text: '导演模式', link: '/zh-CN/advanced/orchestrator/director' },
          { text: '预设', link: '/zh-CN/advanced/orchestrator/presets' },
          { text: 'Skills 集成', link: '/zh-CN/advanced/orchestrator/skills' },
          { text: '笔记', link: '/zh-CN/advanced/orchestrator/notes' },
          { text: '自定义工具', link: '/zh-CN/advanced/orchestrator/custom-tools' },
        ],
      },
      {
        text: '技能（Skills）',
        collapsed: true,
        items: [
          { text: '概览', link: '/zh-CN/advanced/skills/' },
          { text: '创作', link: '/zh-CN/advanced/skills/authoring' },
          { text: '管理', link: '/zh-CN/advanced/skills/management' },
          { text: '编排器集成', link: '/zh-CN/advanced/skills/orchestrator-integration' },
        ],
      },
      {
        text: 'CardApp',
        collapsed: true,
        items: [
          { text: '概览', link: '/zh-CN/advanced/cardapp/' },
          { text: 'CardApp Studio', link: '/zh-CN/advanced/cardapp/studio' },
          {
            text: '从零写一个 CardApp',
            collapsed: true,
            items: [
              { text: '概览', link: '/zh-CN/advanced/cardapp/walkthrough/' },
              { text: '异世界生存日志', link: '/zh-CN/advanced/cardapp/walkthrough/isekai' },
              { text: '维多利亚案宗', link: '/zh-CN/advanced/cardapp/walkthrough/victorian' },
            ],
          },
        ],
      },
      {
        text: '实战指南',
        collapsed: true,
        items: [
          { text: '多 Agent 上手：预设、记忆图、网络搜索', link: '/zh-CN/advanced/recipes/agent-onboarding' },
          { text: '用 skills 调教 RP 输出', link: '/zh-CN/advanced/recipes/rp-skills-walkthrough' },
          { text: '给一张角色卡做专属编排', link: '/zh-CN/advanced/recipes/card-customization-walkthrough' },
        ],
      },
    ],
  },
  {
    text: '同步、排查与原理',
    items: [
      {
        text: '同步与备份',
        collapsed: true,
        items: [
          { text: '同步总览', link: '/zh-CN/operations/sync/' },
          { text: '局域网同步', link: '/zh-CN/operations/sync/lan-sync' },
          { text: 'S3 同步', link: '/zh-CN/operations/sync/s3-sync' },
          { text: '存储审查', link: '/zh-CN/operations/sync/storage-inspector' },
        ],
      },
      {
        text: '诊断与调试',
        collapsed: true,
        items: [
          { text: '请求检查器', link: '/zh-CN/operations/diagnostics/request-inspector' },
          { text: '日志系统', link: '/zh-CN/operations/diagnostics/logging' },
          { text: '钩子执行排序', link: '/zh-CN/operations/diagnostics/hook-order' },
        ],
      },
      {
        text: '架构与原理',
        collapsed: true,
        items: [
          { text: '改进总览', link: '/zh-CN/operations/architecture/overview' },
          { text: '增量同步', link: '/zh-CN/operations/architecture/incremental-sync' },
          { text: '后端实时存储', link: '/zh-CN/operations/architecture/backend-storage' },
          { text: '统一生成层', link: '/zh-CN/operations/architecture/generation-layer' },
          { text: '函数调用运行时', link: '/zh-CN/operations/architecture/function-call-runtime' },
          { text: '预设解耦', link: '/zh-CN/operations/architecture/preset-decoupling' },
          { text: 'WebSocket 代理', link: '/zh-CN/operations/architecture/ws-proxy' },
          { text: '性能优化', link: '/zh-CN/operations/architecture/performance' },
        ],
      },
    ],
  },
  {
    text: '开发文档',
    items: [
      { text: '前端插件开发', link: '/zh-CN/development/frontend-plugin' },
      { text: '后端插件开发', link: '/zh-CN/development/server-plugin' },
      { text: '设备授权与个人访问令牌', link: '/zh-CN/development/device-auth' },
      {
        text: 'Extension API 参考',
        collapsed: true,
        items: [
          { text: '概览', link: '/zh-CN/development/extension-api/' },
          { text: '聊天与状态', link: '/zh-CN/development/extension-api/chat-and-state' },
          { text: '角色卡', link: '/zh-CN/development/extension-api/characters' },
          { text: '世界书', link: '/zh-CN/development/extension-api/world-info' },
          { text: '预设与提示词', link: '/zh-CN/development/extension-api/presets-and-prompts' },
          { text: '生成请求', link: '/zh-CN/development/extension-api/generation' },
          { text: '图像生成 API', link: '/zh-CN/development/extension-api/image-generation' },
          { text: '消息接管', link: '/zh-CN/development/extension-api/message-takeover' },
          { text: '斜杠命令', link: '/zh-CN/development/extension-api/slash-commands' },
          { text: '宏与变量', link: '/zh-CN/development/extension-api/macros-and-variables' },
          { text: 'UI 与弹窗', link: '/zh-CN/development/extension-api/ui-and-popups' },
          { text: '插件集成', link: '/zh-CN/development/extension-api/plugin-integration' },
          { text: '底层端点', link: '/zh-CN/development/extension-api/low-level-endpoints' },
          { text: '记忆图 API', link: '/zh-CN/development/extension-api/memory-graph' },
          { text: 'Edits 库', link: '/zh-CN/development/extension-api/edits-lib' },
          { text: '工作台 API', link: '/zh-CN/development/extension-api/workbench' },
          { text: '预设包协议规范', link: '/zh-CN/development/extension-api/preset-pack-spec' },
          { text: '迭代工具库', link: '/zh-CN/development/extension-api/iteration-studio' },
          { text: '运行面板', link: '/zh-CN/development/extension-api/run-panel' },
          { text: '编排器工具 API', link: '/zh-CN/development/extension-api/orchestrator-tools' },
          { text: '技能', link: '/zh-CN/development/extension-api/skills' },
          { text: '角色卡替换流程', link: '/zh-CN/development/extension-api/character-replace-flow' },
        ],
      },
      { text: '角色卡开发者指南', link: '/zh-CN/development/card-developers' },
      { text: '主题开发指南', link: '/zh-CN/development/themes' },
      { text: '测试指南', link: '/zh-CN/development/testing' },
      { text: '贡献指南', link: '/zh-CN/development/contributing' },
    ],
  },
]

const zhTWSidebar = [
  {
    text: '開始使用',
    items: [
      { text: 'Luker 簡介', link: '/zh-TW/getting-started/what-is-luker' },
      { text: '快速開始', link: '/zh-TW/getting-started/quick-start' },
      {
        text: '用戶端安裝',
        collapsed: true,
        items: [
          { text: '桌面端 App', link: '/zh-TW/getting-started/clients/desktop' },
          { text: 'Android App', link: '/zh-TW/getting-started/clients/android' },
          { text: 'iOS', link: '/zh-TW/getting-started/clients/ios' },
          { text: 'HarmonyOS App', link: '/zh-TW/getting-started/clients/harmonyos' },
        ],
      },
      {
        text: '遷移指南',
        collapsed: true,
        items: [
          { text: '從 SillyTavern 遷移', link: '/zh-TW/getting-started/migration/from-sillytavern' },
          { text: '從 Termux 遷移到 APK', link: '/zh-TW/getting-started/migration/from-termux' },
        ],
      },
      {
        text: '部署、存取與安全',
        collapsed: true,
        items: [
          { text: '管理面板', link: '/zh-TW/getting-started/deployment/admin-panel' },
          { text: '基礎配置', link: '/zh-TW/getting-started/deployment/configuration' },
          { text: '驗證與安全', link: '/zh-TW/getting-started/deployment/authentication' },
          { text: '區域網路存取', link: '/zh-TW/getting-started/deployment/lan-access' },
          { text: '遠端存取', link: '/zh-TW/getting-started/deployment/remote-access' },
          { text: '認證與配額', link: '/zh-TW/getting-started/deployment/auth-and-quota' },
          { text: '公告', link: '/zh-TW/getting-started/deployment/announcements' },
          { text: '伺服端外掛', link: '/zh-TW/getting-started/deployment/server-plugins' },
        ],
      },
    ],
  },
  {
    text: '核心使用',
    items: [
      { text: 'API 連接', link: '/zh-TW/core/connections' },
      {
        text: '預設與提示詞',
        collapsed: false,
        items: [
          { text: '預設基礎', link: '/zh-TW/core/presets/' },
          { text: '提示詞分組', link: '/zh-TW/core/presets/prompt-groups' },
          { text: '預設分組', link: '/zh-TW/core/presets/preset-groups' },
          { text: '預設關聯世界書', link: '/zh-TW/core/presets/world-info' },
          { text: '角色卡綁定預設與人設', link: '/zh-TW/core/presets/card-bound' },
        ],
      },
      {
        text: '角色卡與人設',
        collapsed: false,
        items: [
          { text: '角色卡基礎', link: '/zh-TW/core/characters/cards' },
          { text: '人設管理', link: '/zh-TW/core/characters/personas' },
        ],
      },
      {
        text: '世界書',
        collapsed: true,
        items: [
          { text: '世界書基礎', link: '/zh-TW/core/world-info/' },
          { text: '世界書啟動鏈路追蹤', link: '/zh-TW/core/world-info/trace' },
        ],
      },
      {
        text: '聊天與訊息',
        collapsed: true,
        items: [
          { text: '聊天管理', link: '/zh-TW/core/chat/management' },
          { text: '聊天合併與拆分', link: '/zh-TW/core/chat/merge-split' },
          { text: 'AI 扮演', link: '/zh-TW/core/chat/impersonate' },
          { text: '作者備註', link: '/zh-TW/core/chat/authors-note' },
          { text: '推理內容格式化', link: '/zh-TW/core/chat/reasoning-formatting' },
        ],
      },
      {
        text: '巨集與變數',
        collapsed: true,
        items: [
          { text: '巨集', link: '/zh-TW/core/macros/' },
          { text: '逐樓層變數', link: '/zh-TW/core/macros/variable-op-log' },
          { text: '狀態系統', link: '/zh-TW/core/macros/state-system' },
        ],
      },
      {
        text: '介面與使用者設定',
        collapsed: true,
        items: [
          { text: '使用者設定與介面', link: '/zh-TW/core/settings/user-settings' },
          { text: '主題系統', link: '/zh-TW/core/settings/themes' },
        ],
      },
    ],
  },
  {
    text: '實用擴充',
    items: [
      {
        text: '語音朗讀（TTS）',
        collapsed: false,
        items: [
          { text: 'TTS 基礎設定與語音對應', link: '/zh-TW/extensions/tts/' },
          { text: 'TTS NPC 對白歸屬', link: '/zh-TW/extensions/tts/npc-attribution' },
        ],
      },
      {
        text: '正則腳本',
        collapsed: false,
        items: [
          { text: '正則基礎教學', link: '/zh-TW/extensions/regex/' },
          { text: '正則規則作用範圍', link: '/zh-TW/extensions/regex/scope' },
          { text: '外掛註冊正則', link: '/zh-TW/extensions/regex/provider' },
        ],
      },
      { text: '圖像生成與 AI 插圖', link: '/zh-TW/extensions/image-generation' },
      { text: '聯網搜尋', link: '/zh-TW/extensions/search-tools' },
      { text: '快捷回覆', link: '/zh-TW/extensions/quick-reply' },
    ],
  },
  {
    text: '進階創作與自動化',
    items: [
      {
        text: '工作台',
        collapsed: false,
        items: [
          { text: '概覽與設定', link: '/zh-TW/advanced/workbench/' },
          { text: 'AI 問問', link: '/zh-TW/advanced/workbench/ai-assistant' },
          { text: 'CLI 與 MCP 服務', link: '/zh-TW/advanced/workbench/cli-and-mcp' },
        ],
      },
      { text: '記憶圖', link: '/zh-TW/advanced/memory-graph' },
      {
        text: '多 Agent 編排',
        collapsed: true,
        items: [
          { text: '概覽', link: '/zh-TW/advanced/orchestrator/' },
          { text: 'Spec 模式', link: '/zh-TW/advanced/orchestrator/spec' },
          { text: '單 Agent 模式', link: '/zh-TW/advanced/orchestrator/single' },
          { text: 'Agenda 模式', link: '/zh-TW/advanced/orchestrator/agenda' },
          { text: 'Loop 模式', link: '/zh-TW/advanced/orchestrator/loop' },
          { text: '導演模式', link: '/zh-TW/advanced/orchestrator/director' },
          { text: '預設', link: '/zh-TW/advanced/orchestrator/presets' },
          { text: 'Skills 整合', link: '/zh-TW/advanced/orchestrator/skills' },
          { text: '便箋', link: '/zh-TW/advanced/orchestrator/notes' },
          { text: '自訂工具', link: '/zh-TW/advanced/orchestrator/custom-tools' },
        ],
      },
      {
        text: '技能（Skills）',
        collapsed: true,
        items: [
          { text: '概覽', link: '/zh-TW/advanced/skills/' },
          { text: '創作', link: '/zh-TW/advanced/skills/authoring' },
          { text: '管理', link: '/zh-TW/advanced/skills/management' },
          { text: '編排器整合', link: '/zh-TW/advanced/skills/orchestrator-integration' },
        ],
      },
      {
        text: 'CardApp',
        collapsed: true,
        items: [
          { text: '概覽', link: '/zh-TW/advanced/cardapp/' },
          { text: 'CardApp Studio', link: '/zh-TW/advanced/cardapp/studio' },
          {
            text: '從零寫一個 CardApp',
            collapsed: true,
            items: [
              { text: '概覽', link: '/zh-TW/advanced/cardapp/walkthrough/' },
              { text: '異世界生存日誌', link: '/zh-TW/advanced/cardapp/walkthrough/isekai' },
              { text: '維多利亞案宗', link: '/zh-TW/advanced/cardapp/walkthrough/victorian' },
            ],
          },
        ],
      },
      {
        text: '實戰指南',
        collapsed: true,
        items: [
          { text: '多 Agent 上手：預設、記憶圖、網路搜尋', link: '/zh-TW/advanced/recipes/agent-onboarding' },
          { text: '用 skills 調教 RP 輸出', link: '/zh-TW/advanced/recipes/rp-skills-walkthrough' },
          { text: '給一張角色卡做專屬編排', link: '/zh-TW/advanced/recipes/card-customization-walkthrough' },
        ],
      },
    ],
  },
  {
    text: '同步、排查與原理',
    items: [
      {
        text: '同步與備份',
        collapsed: true,
        items: [
          { text: '同步總覽', link: '/zh-TW/operations/sync/' },
          { text: '區域網路同步', link: '/zh-TW/operations/sync/lan-sync' },
          { text: 'S3 同步', link: '/zh-TW/operations/sync/s3-sync' },
          { text: '儲存審查', link: '/zh-TW/operations/sync/storage-inspector' },
        ],
      },
      {
        text: '診斷與除錯',
        collapsed: true,
        items: [
          { text: '請求檢查器', link: '/zh-TW/operations/diagnostics/request-inspector' },
          { text: '日誌系統', link: '/zh-TW/operations/diagnostics/logging' },
          { text: '鉤子執行排序', link: '/zh-TW/operations/diagnostics/hook-order' },
        ],
      },
      {
        text: '架構與原理',
        collapsed: true,
        items: [
          { text: '改進總覽', link: '/zh-TW/operations/architecture/overview' },
          { text: '增量同步', link: '/zh-TW/operations/architecture/incremental-sync' },
          { text: '後端即時儲存', link: '/zh-TW/operations/architecture/backend-storage' },
          { text: '統一生成層', link: '/zh-TW/operations/architecture/generation-layer' },
          { text: '函數調用運行時', link: '/zh-TW/operations/architecture/function-call-runtime' },
          { text: '預設解耦', link: '/zh-TW/operations/architecture/preset-decoupling' },
          { text: 'WebSocket 代理', link: '/zh-TW/operations/architecture/ws-proxy' },
          { text: '效能最佳化', link: '/zh-TW/operations/architecture/performance' },
        ],
      },
    ],
  },
  {
    text: '開發文檔',
    items: [
      { text: '前端外掛開發', link: '/zh-TW/development/frontend-plugin' },
      { text: '後端外掛開發', link: '/zh-TW/development/server-plugin' },
      { text: '裝置授權與個人存取權杖', link: '/zh-TW/development/device-auth' },
      {
        text: 'Extension API 參考',
        collapsed: true,
        items: [
          { text: '概覽', link: '/zh-TW/development/extension-api/' },
          { text: '聊天與狀態', link: '/zh-TW/development/extension-api/chat-and-state' },
          { text: '角色卡', link: '/zh-TW/development/extension-api/characters' },
          { text: '世界書', link: '/zh-TW/development/extension-api/world-info' },
          { text: '預設與提示詞', link: '/zh-TW/development/extension-api/presets-and-prompts' },
          { text: '生成請求', link: '/zh-TW/development/extension-api/generation' },
          { text: '圖像生成 API', link: '/zh-TW/development/extension-api/image-generation' },
          { text: '訊息接管', link: '/zh-TW/development/extension-api/message-takeover' },
          { text: '斜線指令', link: '/zh-TW/development/extension-api/slash-commands' },
          { text: '巨集與變數', link: '/zh-TW/development/extension-api/macros-and-variables' },
          { text: 'UI 與彈窗', link: '/zh-TW/development/extension-api/ui-and-popups' },
          { text: '外掛整合', link: '/zh-TW/development/extension-api/plugin-integration' },
          { text: '底層端點', link: '/zh-TW/development/extension-api/low-level-endpoints' },
          { text: '記憶圖 API', link: '/zh-TW/development/extension-api/memory-graph' },
          { text: 'Edits 函式庫', link: '/zh-TW/development/extension-api/edits-lib' },
          { text: '工作台 API', link: '/zh-TW/development/extension-api/workbench' },
          { text: '預設包協定規範', link: '/zh-TW/development/extension-api/preset-pack-spec' },
          { text: '迭代工具函式庫', link: '/zh-TW/development/extension-api/iteration-studio' },
          { text: '執行面板', link: '/zh-TW/development/extension-api/run-panel' },
          { text: '編排器工具 API', link: '/zh-TW/development/extension-api/orchestrator-tools' },
          { text: '技能', link: '/zh-TW/development/extension-api/skills' },
          { text: '角色卡取代流程', link: '/zh-TW/development/extension-api/character-replace-flow' },
        ],
      },
      { text: '角色卡開發者指南', link: '/zh-TW/development/card-developers' },
      { text: '主題開發指南', link: '/zh-TW/development/themes' },
      { text: '測試指南', link: '/zh-TW/development/testing' },
      { text: '貢獻指南', link: '/zh-TW/development/contributing' },
    ],
  },
]

const enSidebar = [
  {
    text: 'Getting Started',
    items: [
      { text: 'What is Luker', link: '/getting-started/what-is-luker' },
      { text: 'Quick Start', link: '/getting-started/quick-start' },
      {
        text: 'Clients',
        collapsed: true,
        items: [
          { text: 'Desktop App', link: '/getting-started/clients/desktop' },
          { text: 'Android App', link: '/getting-started/clients/android' },
          { text: 'iOS', link: '/getting-started/clients/ios' },
          { text: 'HarmonyOS App', link: '/getting-started/clients/harmonyos' },
        ],
      },
      {
        text: 'Migration',
        collapsed: true,
        items: [
          { text: 'Migrating from SillyTavern', link: '/getting-started/migration/from-sillytavern' },
          { text: 'Migrating from Termux to the APK', link: '/getting-started/migration/from-termux' },
        ],
      },
      {
        text: 'Deployment, Access & Security',
        collapsed: true,
        items: [
          { text: 'Admin Panel', link: '/getting-started/deployment/admin-panel' },
          { text: 'Configuration', link: '/getting-started/deployment/configuration' },
          { text: 'Authentication & Security', link: '/getting-started/deployment/authentication' },
          { text: 'LAN Access', link: '/getting-started/deployment/lan-access' },
          { text: 'Remote Access', link: '/getting-started/deployment/remote-access' },
          { text: 'Auth & Quotas', link: '/getting-started/deployment/auth-and-quota' },
          { text: 'Announcements', link: '/getting-started/deployment/announcements' },
          { text: 'Server Plugins', link: '/getting-started/deployment/server-plugins' },
        ],
      },
    ],
  },
  {
    text: 'Core Usage',
    items: [
      { text: 'API Connections', link: '/core/connections' },
      {
        text: 'Presets & Prompts',
        collapsed: false,
        items: [
          { text: 'Presets', link: '/core/presets/' },
          { text: 'Prompt Groups', link: '/core/presets/prompt-groups' },
          { text: 'Preset Groups', link: '/core/presets/preset-groups' },
          { text: 'Preset-Associated World Info', link: '/core/presets/world-info' },
          { text: 'Card-Bound Presets & Personas', link: '/core/presets/card-bound' },
        ],
      },
      {
        text: 'Characters & Personas',
        collapsed: false,
        items: [
          { text: 'Character Cards', link: '/core/characters/cards' },
          { text: 'Persona Management', link: '/core/characters/personas' },
        ],
      },
      {
        text: 'World Info',
        collapsed: true,
        items: [
          { text: 'World Info', link: '/core/world-info/' },
          { text: 'World Info Activation Trace', link: '/core/world-info/trace' },
        ],
      },
      {
        text: 'Chat & Messages',
        collapsed: true,
        items: [
          { text: 'Chat Management', link: '/core/chat/management' },
          { text: 'Chat Merge and Split', link: '/core/chat/merge-split' },
          { text: 'Impersonate', link: '/core/chat/impersonate' },
          { text: "Author's Note", link: '/core/chat/authors-note' },
          { text: 'Reasoning Formatting', link: '/core/chat/reasoning-formatting' },
        ],
      },
      {
        text: 'Macros & Variables',
        collapsed: true,
        items: [
          { text: 'Macros', link: '/core/macros/' },
          { text: 'Per-Message Variables', link: '/core/macros/variable-op-log' },
          { text: 'State System', link: '/core/macros/state-system' },
        ],
      },
      {
        text: 'Interface & User Settings',
        collapsed: true,
        items: [
          { text: 'User Settings & Interface', link: '/core/settings/user-settings' },
          { text: 'Themes', link: '/core/settings/themes' },
        ],
      },
    ],
  },
  {
    text: 'Extensions',
    items: [
      {
        text: 'Text-to-Speech (TTS)',
        collapsed: false,
        items: [
          { text: 'TTS Setup & Voice Mapping', link: '/extensions/tts/' },
          { text: 'TTS NPC Dialogue Attribution', link: '/extensions/tts/npc-attribution' },
        ],
      },
      {
        text: 'Regex Scripts',
        collapsed: false,
        items: [
          { text: 'Regex Basics', link: '/extensions/regex/' },
          { text: 'Regex Rule Scope', link: '/extensions/regex/scope' },
          { text: 'Plugin-Registered Regex', link: '/extensions/regex/provider' },
        ],
      },
      { text: 'Image Generation & AI Illustration', link: '/extensions/image-generation' },
      { text: 'Search Tools', link: '/extensions/search-tools' },
      { text: 'Quick Reply', link: '/extensions/quick-reply' },
    ],
  },
  {
    text: 'Advanced Creation & Automation',
    items: [
      {
        text: 'Workbench',
        collapsed: false,
        items: [
          { text: 'Overview & Setup', link: '/advanced/workbench/' },
          { text: 'AI Assistant', link: '/advanced/workbench/ai-assistant' },
          { text: 'CLI & MCP Server', link: '/advanced/workbench/cli-and-mcp' },
        ],
      },
      { text: 'Memory Graph', link: '/advanced/memory-graph' },
      {
        text: 'Multi-Agent Orchestrator',
        collapsed: true,
        items: [
          { text: 'Overview', link: '/advanced/orchestrator/' },
          { text: 'Spec Mode', link: '/advanced/orchestrator/spec' },
          { text: 'Single Agent Mode', link: '/advanced/orchestrator/single' },
          { text: 'Agenda Mode', link: '/advanced/orchestrator/agenda' },
          { text: 'Loop Mode', link: '/advanced/orchestrator/loop' },
          { text: 'Director Mode', link: '/advanced/orchestrator/director' },
          { text: 'Presets', link: '/advanced/orchestrator/presets' },
          { text: 'Skills', link: '/advanced/orchestrator/skills' },
          { text: 'Notes', link: '/advanced/orchestrator/notes' },
          { text: 'Custom Tools', link: '/advanced/orchestrator/custom-tools' },
        ],
      },
      {
        text: 'Skills',
        collapsed: true,
        items: [
          { text: 'Overview', link: '/advanced/skills/' },
          { text: 'Authoring', link: '/advanced/skills/authoring' },
          { text: 'Management', link: '/advanced/skills/management' },
          { text: 'Orchestrator integration', link: '/advanced/skills/orchestrator-integration' },
        ],
      },
      {
        text: 'CardApp',
        collapsed: true,
        items: [
          { text: 'Overview', link: '/advanced/cardapp/' },
          { text: 'CardApp Studio', link: '/advanced/cardapp/studio' },
          {
            text: 'Build a CardApp from Scratch',
            collapsed: true,
            items: [
              { text: 'Overview', link: '/advanced/cardapp/walkthrough/' },
              { text: 'Isekai Survival Log', link: '/advanced/cardapp/walkthrough/isekai' },
              { text: 'Victorian Case File', link: '/advanced/cardapp/walkthrough/victorian' },
            ],
          },
        ],
      },
      {
        text: 'Recipes',
        collapsed: true,
        items: [
          { text: 'Multi-agent setup: presets, memory graph, web search', link: '/advanced/recipes/agent-onboarding' },
          { text: 'Shaping RP output with skills', link: '/advanced/recipes/rp-skills-walkthrough' },
          { text: 'Building a card-specific orchestration', link: '/advanced/recipes/card-customization-walkthrough' },
        ],
      },
    ],
  },
  {
    text: 'Sync, Troubleshooting & Architecture',
    items: [
      {
        text: 'Sync & Backup',
        collapsed: true,
        items: [
          { text: 'Sync Overview', link: '/operations/sync/' },
          { text: 'LAN Sync', link: '/operations/sync/lan-sync' },
          { text: 'S3 Sync', link: '/operations/sync/s3-sync' },
          { text: 'Storage Inspector', link: '/operations/sync/storage-inspector' },
        ],
      },
      {
        text: 'Diagnostics & Debugging',
        collapsed: true,
        items: [
          { text: 'Request Inspector', link: '/operations/diagnostics/request-inspector' },
          { text: 'Logging', link: '/operations/diagnostics/logging' },
          { text: 'Hook Order', link: '/operations/diagnostics/hook-order' },
        ],
      },
      {
        text: 'Architecture & Internals',
        collapsed: true,
        items: [
          { text: 'Improvements Overview', link: '/operations/architecture/overview' },
          { text: 'Incremental Sync', link: '/operations/architecture/incremental-sync' },
          { text: 'Backend Storage', link: '/operations/architecture/backend-storage' },
          { text: 'Unified Generation Layer', link: '/operations/architecture/generation-layer' },
          { text: 'Function Call Runtime', link: '/operations/architecture/function-call-runtime' },
          { text: 'Preset Decoupling', link: '/operations/architecture/preset-decoupling' },
          { text: 'WebSocket Proxy', link: '/operations/architecture/ws-proxy' },
          { text: 'Performance', link: '/operations/architecture/performance' },
        ],
      },
    ],
  },
  {
    text: 'Development',
    items: [
      { text: 'Frontend Plugin Development', link: '/development/frontend-plugin' },
      { text: 'Server Plugin Development', link: '/development/server-plugin' },
      { text: 'Device Authorization & PAT API', link: '/development/device-auth' },
      {
        text: 'Extension API Reference',
        collapsed: true,
        items: [
          { text: 'Overview', link: '/development/extension-api/' },
          { text: 'Chat & State', link: '/development/extension-api/chat-and-state' },
          { text: 'Characters', link: '/development/extension-api/characters' },
          { text: 'World Info', link: '/development/extension-api/world-info' },
          { text: 'Presets & Prompts', link: '/development/extension-api/presets-and-prompts' },
          { text: 'Generation', link: '/development/extension-api/generation' },
          { text: 'Image Generation', link: '/development/extension-api/image-generation' },
          { text: 'Message Takeover', link: '/development/extension-api/message-takeover' },
          { text: 'Slash Commands', link: '/development/extension-api/slash-commands' },
          { text: 'Macros & Variables', link: '/development/extension-api/macros-and-variables' },
          { text: 'UI & Popups', link: '/development/extension-api/ui-and-popups' },
          { text: 'Plugin Integration', link: '/development/extension-api/plugin-integration' },
          { text: 'Low-Level Endpoints', link: '/development/extension-api/low-level-endpoints' },
          { text: 'Memory Graph API', link: '/development/extension-api/memory-graph' },
          { text: 'Edits Library', link: '/development/extension-api/edits-lib' },
          { text: 'Workbench API', link: '/development/extension-api/workbench' },
          { text: 'Preset Pack Spec (v1)', link: '/development/extension-api/preset-pack-spec' },
          { text: 'Iteration Library', link: '/development/extension-api/iteration-studio' },
          { text: 'Run Panel', link: '/development/extension-api/run-panel' },
          { text: 'Orchestrator Tools', link: '/development/extension-api/orchestrator-tools' },
          { text: 'Skills', link: '/development/extension-api/skills' },
          { text: 'Character Card Replace Flow', link: '/development/extension-api/character-replace-flow' },
        ],
      },
      { text: 'Card Developer Guide', link: '/development/card-developers' },
      { text: 'Theme Authoring Guide', link: '/development/themes' },
      { text: 'Testing Guide', link: '/development/testing' },
      { text: 'Contributing', link: '/development/contributing' },
    ],
  },
]

export default defineConfig({
  title: 'Luker',
  description: 'Next-gen Roleplay Chat Platform',
  base: '/',

  // superpowers/ holds working specs and plans that aren't published docs.
  srcExclude: ['superpowers/**', '**/README.md'],

  head: [
    ['meta', { name: 'theme-color', content: '#4F46E5' }],
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:site_name', content: 'Luker' }],
    ['script', {}, READING_MODE_INIT_SCRIPT],
  ],

  transformPageData(pageData) {
    const locale = detectLocale(pageData.relativePath)
    const fb = localeMeta[locale]
    const isHome = pageData.frontmatter.layout === 'home'
    const baseTitle = pageData.title || pageData.frontmatter.title || 'Luker'

    const ogTitle = (isHome || baseTitle === 'Luker')
      ? `Luker — ${fb.tagline}`
      : `${baseTitle} | Luker`

    let description: string | undefined = pageData.frontmatter.description
    if (!description && isHome && pageData.frontmatter.hero?.tagline) {
      description = String(pageData.frontmatter.hero.tagline).replace(/\s+/g, ' ').trim()
    }
    if (!description && !isHome) {
      description = extractExcerpt(pageData.filePath)
    }
    if (!description) {
      description = fb.tagline
    }

    pageData.description = description

    pageData.frontmatter.head ??= []
    pageData.frontmatter.head.push(
      ['meta', { property: 'og:title', content: ogTitle }],
      ['meta', { property: 'og:description', content: description }],
      ['meta', { property: 'og:locale', content: locale.replace('-', '_') }],
      ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
      ['meta', { name: 'twitter:title', content: ogTitle }],
      ['meta', { name: 'twitter:description', content: description }],
    )
  },

  locales: {
    root: {
      label: 'English',
      lang: 'en',
      themeConfig: {
        nav: [
          { text: 'Getting Started', link: '/getting-started/what-is-luker' },
          { text: 'Extensions', link: '/extensions/tts/' },
          { text: 'Advanced', link: '/advanced/workbench/' },
          { text: 'Development', link: '/development/frontend-plugin' },
          { text: 'Changelog', link: '/changelog' },
        ],
        sidebar: { '/': enSidebar },
        outline: { label: 'On this page', level: [2, 3] },
        docFooter: { prev: 'Previous', next: 'Next' },
        lastUpdated: { text: 'Last updated' },
        returnToTopLabel: 'Back to top',
        sidebarMenuLabel: 'Menu',
        darkModeSwitchLabel: 'Theme',
        langMenuLabel: 'Change language',
        footer: {
          message: 'Built upon SillyTavern',
          copyright: '© 2026-present funnycups',
        },
      },
    },
    'zh-CN': {
      label: '简体中文',
      lang: 'zh-CN',
      link: '/zh-CN/',
      themeConfig: {
        nav: [
          { text: '开始使用', link: '/zh-CN/getting-started/what-is-luker' },
          { text: '实用扩展', link: '/zh-CN/extensions/tts/' },
          { text: '进阶创作', link: '/zh-CN/advanced/workbench/' },
          { text: '开发', link: '/zh-CN/development/frontend-plugin' },
          { text: '更新日志', link: '/zh-CN/changelog' },
        ],
        sidebar: { '/zh-CN/': zhCNSidebar },
        outline: { label: '本页目录', level: [2, 3] },
        docFooter: { prev: '上一页', next: '下一页' },
        lastUpdated: { text: '最后更新' },
        returnToTopLabel: '回到顶部',
        sidebarMenuLabel: '菜单',
        darkModeSwitchLabel: '主题',
        langMenuLabel: '切换语言',
        footer: {
          message: '基于 SillyTavern 构建',
          copyright: '© 2026-present funnycups',
        },
      },
    },
    'zh-TW': {
      label: '繁體中文',
      lang: 'zh-TW',
      link: '/zh-TW/',
      themeConfig: {
        nav: [
          { text: '開始使用', link: '/zh-TW/getting-started/what-is-luker' },
          { text: '實用擴充', link: '/zh-TW/extensions/tts/' },
          { text: '進階創作', link: '/zh-TW/advanced/workbench/' },
          { text: '開發', link: '/zh-TW/development/frontend-plugin' },
          { text: '更新日誌', link: '/zh-TW/changelog' },
        ],
        sidebar: { '/zh-TW/': zhTWSidebar },
        outline: { label: '本頁目錄', level: [2, 3] },
        docFooter: { prev: '上一頁', next: '下一頁' },
        lastUpdated: { text: '最後更新' },
        returnToTopLabel: '回到頂部',
        sidebarMenuLabel: '選單',
        darkModeSwitchLabel: '主題',
        langMenuLabel: '切換語言',
        footer: {
          message: '基於 SillyTavern 建構',
          copyright: '© 2026-present funnycups',
        },
      },
    },
  },

  themeConfig: {
    logo: undefined,
    siteTitle: 'Luker',

    socialLinks: [
      { icon: 'github', link: 'https://github.com/funnycups/Luker' },
    ],

    search: {
      provider: 'local',
      options: {
        _render(src, env, md) {
          const stripped = stripQuickBlocksForSearch(src)
          const searchEnv = env as Record<string, unknown>
          searchEnv.__lukerSearchIndex = true
          try {
            const html = md.render(stripped, env)
            return env.frontmatter?.search === false ? '' : html
          } finally {
            delete searchEnv.__lukerSearchIndex
          }
        },
        locales: {
          'zh-CN': {
            translations: {
              button: {
                buttonText: '搜索文档',
                buttonAriaLabel: '搜索文档',
              },
              modal: {
                noResultsText: '无法找到相关结果',
                resetButtonTitle: '清除查询条件',
                footer: {
                  selectText: '选择',
                  navigateText: '切换',
                  closeText: '关闭',
                },
              },
            },
          },
          'zh-TW': {
            translations: {
              button: {
                buttonText: '搜尋文件',
                buttonAriaLabel: '搜尋文件',
              },
              modal: {
                noResultsText: '無法找到相關結果',
                resetButtonTitle: '清除查詢條件',
                footer: {
                  selectText: '選擇',
                  navigateText: '切換',
                  closeText: '關閉',
                },
              },
            },
          },
        },
      },
    },
  },

  markdown: {
    config: (md) => {
      registerDocModeContainers(md)
      let tableDepth = 0
      const defaultTableOpen = md.renderer.rules.table_open
      const defaultTableClose = md.renderer.rules.table_close
      const defaultCodeInline = md.renderer.rules.code_inline
      md.renderer.rules.table_open = (tokens, idx, options, env, self) => {
        tableDepth++
        return (
          '<div class="luker-table-wrap">' +
          (defaultTableOpen
            ? defaultTableOpen(tokens, idx, options, env, self)
            : self.renderToken(tokens, idx, options))
        )
      }
      md.renderer.rules.table_close = (tokens, idx, options, env, self) => {
        tableDepth = Math.max(0, tableDepth - 1)
        return (
          (defaultTableClose
            ? defaultTableClose(tokens, idx, options, env, self)
            : self.renderToken(tokens, idx, options)) + '</div>'
        )
      }
      md.renderer.rules.code_inline = (tokens, idx, options, env, self) => {
        const rendered = defaultCodeInline
          ? defaultCodeInline(tokens, idx, options, env, self)
          : self.renderToken(tokens, idx, options)
        if (tableDepth <= 0) return rendered
        return rendered.replace(
          /(<code[^>]*>)([\s\S]*?)(<\/code>)/,
          (_, open, inner, close) =>
            open + inner.replace(/([./=])(?=[A-Za-z0-9_[\]])/g, '$1<wbr>') + close,
        )
      }
      const defaultFence = md.renderer.rules.fence
      diagrams.configureMarkdown(md)
      const diagramFence = md.renderer.rules.fence
      md.renderer.rules.fence = (tokens, idx, options, env, self) => {
        if ((env as Record<string, unknown> | undefined)?.__lukerSearchIndex) {
          const lang = tokens[idx]?.info?.trim().toLowerCase() ?? ''
          if (SUPPORTED_DIAGRAM_TYPES.includes(lang)) {
            return ''
          }
          return defaultFence
            ? defaultFence(tokens, idx, options, env, self)
            : self.renderToken(tokens, idx, options)
        }
        return diagramFence
          ? diagramFence(tokens, idx, options, env, self)
          : self.renderToken(tokens, idx, options)
      }
    },
  },

  vite: {
    plugins: [diagrams.vitePlugin()],
  },

  buildEnd(siteConfig) {
    emitRedirectFiles(siteConfig.outDir, redirectMap)
  },
})
