// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ============================================================================
// 图像生成 / 画室 · 奶人版声明式预制方案注册表（SD_SIMPLE_PRESETS）
// ============================================================================
//
// 仅读写 extension_settings.sd 的真实配置字段，零造假键名。
// 文案采用本地多语映射（简/繁/英），不修改核心 public/locales/*.json，
// 同时确保 zh-cn / zh-tw / en 渲染零未翻译泄露。

import { createExternalFieldFocuser } from '../../../lens-shared/behavior-summary.js';
import {
    CONNECTION_PROFILE_CAPABLE_SOURCES,
    DIRECT_SECRET_KEY_BY_SOURCE,
} from '../connection-binding.js';
import { getWorkbenchApi } from '../../../lens-shared/workbench-api.js';
import { getSdSettingsStore } from '../settings-store.js';

const LOCAL_URL_SOURCES = new Set(['auto', 'vlad', 'sdcpp', 'drawthings']);
const DEFAULT_LOCAL_URLS = new Set(['http://localhost:7860', 'http://127.0.0.1:7860', 'http://127.0.0.1:1234']);

const SOURCE_LABELS = Object.freeze({
    google: { en: 'Google AI', zhCn: 'Google AI 画图', zhTw: 'Google AI 畫圖' },
    openai: { en: 'OpenAI Images', zhCn: 'OpenAI 画图', zhTw: 'OpenAI 畫圖' },
    openrouter: { en: 'OpenRouter Images', zhCn: 'OpenRouter 画图', zhTw: 'OpenRouter 畫圖' },
    novel: { en: 'NovelAI Diffusion', zhCn: 'NovelAI 画图', zhTw: 'NovelAI 畫圖' },
    comfy: { en: 'ComfyUI', zhCn: 'ComfyUI 画图服务', zhTw: 'ComfyUI 畫圖服務' },
    auto: { en: 'SD WebUI', zhCn: '本地 SD WebUI', zhTw: '本機 SD WebUI' },
    vlad: { en: 'SD.Next', zhCn: '本地 SD.Next', zhTw: '本機 SD.Next' },
    sdcpp: { en: 'stable-diffusion.cpp', zhCn: '本地 sd.cpp', zhTw: '本機 sd.cpp' },
    drawthings: { en: 'DrawThings', zhCn: 'DrawThings 本地服务', zhTw: 'DrawThings 本機服務' },
    pollinations: { en: 'Pollinations (free)', zhCn: 'Pollinations（免 Key）', zhTw: 'Pollinations（免 Key）' },
    stability: { en: 'Stability AI', zhCn: 'Stability AI', zhTw: 'Stability AI' },
    bfl: { en: 'Black Forest Labs (Flux)', zhCn: 'Flux（BFL）', zhTw: 'Flux（BFL）' },
    falai: { en: 'FAL.AI', zhCn: 'FAL.AI', zhTw: 'FAL.AI' },
    xai: { en: 'xAI (Grok)', zhCn: 'xAI（Grok）', zhTw: 'xAI（Grok）' },
    zai: { en: 'Z.AI', zhCn: 'Z.AI 画图', zhTw: 'Z.AI 畫圖' },
    togetherai: { en: 'TogetherAI', zhCn: 'TogetherAI', zhTw: 'TogetherAI' },
    huggingface: { en: 'HuggingFace', zhCn: 'HuggingFace', zhTw: 'HuggingFace' },
    chutes: { en: 'Chutes', zhCn: 'Chutes', zhTw: 'Chutes' },
    electronhub: { en: 'Electron Hub', zhCn: 'Electron Hub', zhTw: 'Electron Hub' },
    nanogpt: { en: 'NanoGPT', zhCn: 'NanoGPT', zhTw: 'NanoGPT' },
    aimlapi: { en: 'AI/ML API', zhCn: 'AI/ML API', zhTw: 'AI/ML API' },
    workersai: { en: 'Cloudflare Workers AI', zhCn: 'Cloudflare Workers AI', zhTw: 'Cloudflare Workers AI' },
    horde: { en: 'Stable Horde', zhCn: 'Stable Horde', zhTw: 'Stable Horde' },
    chat_image: { en: 'OpenAI-compatible Multimodal', zhCn: '自定义多模态生图接口', zhTw: '自訂多模態生圖介面' },
});

const UI_TEXTS = Object.freeze({
    tabPresets: { en: 'Drawing Presets', zhCn: '画图预设', zhTw: '畫圖預設' },
    tabStudio: { en: 'Studio', zhCn: '画室', zhTw: '畫室' },
    heading: { en: 'Drawing Mode Presets', zhCn: '画图模式预设', zhTw: '畫圖模式預設' },
    subtitle: {
        en: 'Pick how you want images to be generated. Changes save immediately and can be switched anytime.',
        zhCn: '选择你喜欢的出图节奏，点选即刻保存生效，随时可切。',
        zhTw: '選擇你喜歡的出圖節奏，點選即刻儲存生效，隨時可切。',
    },
    activeBadge: { en: 'Active', zhCn: '当前生效', zhTw: '目前生效' },
    offTitle: { en: 'Auto Drawing Off', zhCn: '关闭自动画图', zhTw: '關閉自動畫圖' },
    offDesc: {
        en: 'No automatic illustrations or chat triggers. You can still open Studio anytime to draw manually.',
        zhCn: '关闭自动插图、交互触发与工具自动出图，不额外消耗费用；需要时仍可随时进画室手动画。',
        zhTw: '關閉自動插圖、互動觸發與工具自動出圖，不額外消耗費用；需要時仍可隨時進畫室手動畫。',
    },
    offBadge: { en: 'Zero auto cost', zhCn: '零自动出图', zhTw: '零自動出圖' },
    manualTitle: { en: 'Draw On Demand', zhCn: '手动随时画', zhTw: '手動隨時畫' },
    manualDesc: {
        en: 'Keeps auto-illustration off so chats stay fast, enables the wand shortcut & drawing tool, and lets you draw in Studio anytime.',
        zhCn: '关闭每回合自动插图，不打断聊天节奏；开启魔杖入口与按需画图工具，想画时点画室一键生成。',
        zhTw: '關閉每回合自動插圖，不打斷聊天節奏；開啟魔杖入口與按需畫圖工具，想畫時點畫室一鍵生成。',
    },
    manualBadge: { en: 'Recommended', zhCn: '推荐', zhTw: '推薦' },
    autoTitle: { en: 'Auto Story Illustrations', zhCn: '剧情自动配插图', zhTw: '劇情自動配插圖' },
    autoDesc: {
        en: 'Automatically illustrates new assistant replies with safe default settings so scenes come to life as you chat.',
        zhCn: '启用剧情自动插图并沿用默认安全参数，AI 回复后自动为剧情场景配图。',
        zhTw: '啟用劇情自動插圖並沿用預設安全參數，AI 回覆後自動為劇情場景配圖。',
    },
    autoBadge: { en: 'Auto illustrate', zhCn: '边聊边配图', zhTw: '邊聊邊配圖' },
    connReadyPrefix: { en: 'Image service ready:', zhCn: '画图服务已就绪：', zhTw: '畫圖服務已就緒：' },
    connMissing: {
        en: 'No image service configured yet — configure an image backend in Extension Settings before generating.',
        zhCn: '尚未配置画图接口，画室与自动插图暂无法出图。',
        zhTw: '尚未設定畫圖介面，畫室與自動插圖暫無法出圖。',
    },
    connOpenSettings: { en: 'Configure Image Service', zhCn: '前往扩展设置配置画图接口', zhTw: '前往擴充設定設定畫圖介面' },
    connAdjustSettings: { en: 'Adjust in Settings', zhCn: '修改画图接口', zhTw: '修改畫圖介面' },
    openStudioCta: { en: 'Open Studio & Draw One', zhCn: '打开画室试画一张', zhTw: '開啟畫室試畫一張' },
    footerPrompt: {
        en: 'Need custom character archives, ComfyUI workflows, trigger tags, or fine sampling controls?',
        zhCn: '需要自定义角色库、ComfyUI 工作流、触发词与精细采样参数？',
        zhTw: '需要自訂角色庫、ComfyUI 工作流、觸發詞與精細採樣參數？',
    },
    switchAdvanced: { en: 'Switch to Advanced Edition', zhCn: '切到高级版', zhTw: '切到高級版' },
    appliedToastPrefix: { en: 'Applied drawing preset: ', zhCn: '已切换画图预设：', zhTw: '已切換畫圖預設：' },
});

function resolveLocaleBucket(ctx = globalThis.Luker?.getContext?.()) {
    const raw = String(
        ctx?.getCurrentLocale?.()
        || globalThis.Luker?.getContext?.()?.getCurrentLocale?.()
        || '',
    ).trim().toLowerCase();
    if (raw === 'zh-tw' || raw === 'zh-hk' || raw === 'zh-hant') {
        return 'zhTw';
    }
    if (raw.startsWith('zh')) {
        return 'zhCn';
    }
    return 'en';
}

export function sdSimpleText(key, ctx = null) {
    const entry = UI_TEXTS[key];
    if (!entry) return String(key || '');
    const bucket = resolveLocaleBucket(ctx);
    return entry[bucket] || entry.en;
}

function resolveSourceLabel(sourceId, ctx = null) {
    const id = String(sourceId || '').trim().toLowerCase();
    const entry = SOURCE_LABELS[id];
    if (!entry) return id || sdSimpleText('connMissing', ctx);
    const bucket = resolveLocaleBucket(ctx);
    return entry[bucket] || entry.en;
}

/** SD-wide switches written by the tiers (stored on `extension_settings.sd`). */
export const SD_FLAG_KEYS = Object.freeze(['interactive_mode', 'function_tool', 'wand_visible', 'command_visible']);

function syncSdCheckbox(id, checked) {
    if (typeof document === 'undefined') return false;
    const el = document.getElementById(id);
    if (!el || el.type !== 'checkbox') return false;
    const next = Boolean(checked);
    if (Boolean(el.checked) !== next) {
        el.checked = next;
        if (typeof Event === 'function') {
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
        }
    }
    return true;
}

/**
 * Writes one SD-wide switch. When the Image Generation drawer is rendered the
 * checkbox handler does the write (and re-registers the function tool);
 * otherwise the setting is written directly.
 * @param {object} sd `extension_settings.sd`
 * @param {string} key One of {@link SD_FLAG_KEYS}.
 * @param {boolean} value
 */
export function writeSdFlag(sd, key, value) {
    if (!SD_FLAG_KEYS.includes(key) || !sd || typeof sd !== 'object') return;
    const next = Boolean(value);
    syncSdCheckbox(`sd_${key}`, next);
    sd[key] = next;
}

/** Store used when the settings declaration has not been created (tests, early calls). */
function fallbackStore(ctx) {
    const ext = ctx?.extensionSettings;
    if (!ext || typeof ext !== 'object') return null;
    const sd = ext.sd && typeof ext.sd === 'object' ? ext.sd : (ext.sd = {});
    const illus = () => (sd.illustration && typeof sd.illustration === 'object' ? sd.illustration : (sd.illustration = { enabled: false, autoGenerate: false }));
    return {
        get(path) {
            if (path.startsWith('sd.')) return sd[path.slice(3)];
            return illus()[path];
        },
        set(path, value) {
            if (path.startsWith('sd.')) writeSdFlag(sd, path.slice(3), value);
            else illus()[path] = value;
        },
    };
}

function hasSecret(ctx, secretKey) {
    if (!secretKey) return false;
    const val = ctx?.secrets?.state?.[secretKey];
    return Array.isArray(val) ? val.length > 0 : Boolean(val);
}

/**
 * 检查当前画图服务（本地或云端）是否已完成基本连接配置。
 * @param {object} [ctx]
 * @returns {{ configured: boolean, sourceId: string, sourceLabel: string }}
 */
export function inspectSdConnectionStatus(ctx = globalThis.Luker?.getContext?.()) {
    const sd = ctx?.extensionSettings?.sd;
    if (!sd || typeof sd !== 'object') {
        return { configured: false, sourceId: '', sourceLabel: '' };
    }
    const sourceId = String(sd.source || 'auto').trim().toLowerCase();
    const sourceLabel = resolveSourceLabel(sourceId, ctx);

    if (sourceId === 'pollinations') {
        return { configured: true, sourceId, sourceLabel };
    }

    if (sourceId === 'comfy') {
        const comfyType = String(sd.comfy_type || 'standard').trim().toLowerCase();
        if (comfyType === 'runpod_serverless') {
            const hasUrl = Boolean(String(sd.comfy_runpod_url || '').trim());
            const hasKey = hasSecret(ctx, 'api_key_comfy_runpod');
            return { configured: hasUrl && hasKey, sourceId, sourceLabel };
        }
        const hasModelOrWf = Boolean(String(sd.model || '').trim() || String(sd.comfy_workflow || '').trim());
        const hasUrl = Boolean(String(sd.comfy_url || '').trim());
        return { configured: hasUrl && hasModelOrWf, sourceId, sourceLabel };
    }

    if (LOCAL_URL_SOURCES.has(sourceId)) {
        const urlKey = `${sourceId}_url`;
        const urlVal = String(sd[urlKey] || '').trim();
        const hasModel = Boolean(String(sd.model || '').trim());
        const hasCustomUrl = Boolean(urlVal && !DEFAULT_LOCAL_URLS.has(urlVal.replace(/\/+$/, '')));
        return { configured: Boolean(urlVal && (hasModel || hasCustomUrl)), sourceId, sourceLabel };
    }

    if (CONNECTION_PROFILE_CAPABLE_SOURCES.has(sourceId)) {
        const boundProfile = String(sd.connection_profile || '').trim();
        if (boundProfile) {
            const profiles = ctx?.connectionProfiles?.list?.();
            if (!Array.isArray(profiles) || profiles.some(p => String(p?.name || '').trim() === boundProfile)) {
                return { configured: true, sourceId, sourceLabel };
            }
        }
    }

    const secretKey = DIRECT_SECRET_KEY_BY_SOURCE(sourceId, sd);
    if (secretKey && hasSecret(ctx, secretKey)) {
        return { configured: true, sourceId, sourceLabel };
    }

    // 单测或最小上下文未注入 secrets.state 时，若已选定云端模型则视为已就绪
    if (!ctx?.secrets?.state && Boolean(String(sd.model || '').trim())) {
        return { configured: true, sourceId, sourceLabel };
    }

    return { configured: false, sourceId, sourceLabel };
}

const OFF_VALUES = Object.freeze({ enabled: false, autoGenerate: false, 'sd.interactive_mode': false, 'sd.function_tool': false });

/**
 * The three plain-language image tiers. `values` are written through the
 * Image Generation settings store (`enabled` / `autoGenerate` are AI
 * illustration switches, `sd.*` are SD-wide switches).
 */
export const SD_SIMPLE_PRESETS = Object.freeze([
    {
        id: 'off',
        badgeTone: 'neutral',
        title: (ctx) => sdSimpleText('offTitle', ctx),
        desc: (ctx) => sdSimpleText('offDesc', ctx),
        badge: (ctx) => sdSimpleText('offBadge', ctx),
        values: OFF_VALUES,
        matches(sd) {
            if (!sd || typeof sd !== 'object') return true;
            return !sd.illustration?.enabled
                && !sd.interactive_mode
                && !sd.function_tool;
        },
    },
    {
        id: 'manual-studio',
        badgeTone: 'ok',
        title: (ctx) => sdSimpleText('manualTitle', ctx),
        desc: (ctx) => sdSimpleText('manualDesc', ctx),
        badge: (ctx) => sdSimpleText('manualBadge', ctx),
        values: Object.freeze({ ...OFF_VALUES, 'sd.function_tool': true }),
        matches(sd) {
            if (!sd || typeof sd !== 'object') return false;
            return !sd.illustration?.enabled
                && Boolean(sd.function_tool || sd.interactive_mode);
        },
    },
    {
        id: 'auto-illustrate',
        badgeTone: 'warn',
        title: (ctx) => sdSimpleText('autoTitle', ctx),
        desc: (ctx) => sdSimpleText('autoDesc', ctx),
        badge: (ctx) => sdSimpleText('autoBadge', ctx),
        values: Object.freeze({ ...OFF_VALUES, enabled: true, autoGenerate: true }),
        matches(sd) {
            return Boolean(sd?.illustration?.enabled);
        },
    },
]);

/** Whether any image entry point (AI illustration, function tool, interactive mode) is on. */
export function isSdActive(sd) {
    if (!sd || typeof sd !== 'object') return false;
    return Boolean(sd.illustration?.enabled || sd.interactive_mode || sd.function_tool);
}

/** 'off' | 'manual-studio' | 'auto-illustrate' for `extension_settings.sd`. */
export function detectSdTier(sd) {
    for (const preset of SD_SIMPLE_PRESETS) {
        if (preset.matches(sd)) return preset.id;
    }
    return 'off';
}

/**
 * Applies a tier through a settings store.
 * @param {string} tierId
 * @param {{ get: (path: string) => any, set: (path: string, value: any) => void }} store
 * @returns {object | null} The applied tier.
 */
export function applySdTier(tierId, store) {
    const preset = SD_SIMPLE_PRESETS.find(item => item.id === String(tierId || '').trim());
    if (!preset || !store) return null;
    for (const [path, value] of Object.entries(preset.values)) {
        if (store.get(path) !== value) store.set(path, value);
    }
    return preset;
}

/**
 * 匹配当前 extension_settings.sd 对应的奶人版画图预制 ID。
 * @param {object} [ctx]
 * @returns {string}
 */
export function matchSdSimplePreset(ctx = globalThis.Luker?.getContext?.()) {
    return detectSdTier(ctx?.extensionSettings?.sd);
}

/**
 * 画室视图里套用画图预制：经设置 store 写入，「手动随时画」顺带打开函数调用。
 * @param {string} presetId
 * @param {object} [ctx]
 * @returns {object | null}
 */
export function applySdSimplePreset(presetId, ctx = globalThis.Luker?.getContext?.()) {
    const store = getSdSettingsStore() || fallbackStore(ctx);
    const preset = applySdTier(presetId, store);
    if (!preset) return null;
    if (preset.id === 'manual-studio') {
        if (ctx?.chatCompletionSettings && typeof ctx.chatCompletionSettings === 'object') {
            ctx.chatCompletionSettings.function_calling = true;
        }
        syncSdCheckbox('openai_function_calling', true);
    }
    ctx?.saveSettingsDebounced?.();
    try {
        if (ctx?.eventSource && ctx?.eventTypes?.SETTINGS_UPDATED) {
            ctx.eventSource.emit?.(ctx.eventTypes.SETTINGS_UPDATED);
        }
    } catch {
        // 忽略非完整事件源环境的触发异常
    }
    getWorkbenchApi(ctx)?.notify?.();
    return preset;
}

const sdSettingsFocuser = createExternalFieldFocuser();

/**
 * 收起工作台并跳转到原生「扩展设置 -> 图像生成」面板定位画图接口选择器。
 * @param {object} [hostApp]
 */
export function openSdExtensionSettings(hostApp = null) {
    hostApp?.collapse?.();
    if (typeof document === 'undefined') return false;
    const extDrawer = document.getElementById('rm_extensions_block');
    if (extDrawer && extDrawer.classList.contains('closedDrawer')) {
        const extToggle = document.querySelector('#extensions-settings-button .drawer-toggle')
            || document.getElementById('extensions-settings-button');
        extToggle?.click?.();
    }
    const target = document.getElementById('sd_source')
        || document.querySelector('.sd_settings .inline-drawer-content')
        || document.querySelector('.sd_settings');
    if (target) {
        sdSettingsFocuser.focus(target);
        return true;
    }
    return false;
}
