// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 纯内存只读内置虚拟预设注册表（零依赖叶模块）。
// 这些虚拟预设仅驻留在内存中，绝不写入磁盘、绝不进入 openai_setting_names
// 与主界面 #settings_preset_openai 下拉框，避免污染用户的对话预设列表。

export const BUILTIN_TOOL_CLEAN_PRESET_ID = 'luker:builtin-tool-clean';
export const DIRECTOR_PURE_PRESET_ID = 'orchestrator:director-pure';

const KNOWN_BUILTIN_VIRTUAL_PRESET_IDS = new Set([
    BUILTIN_TOOL_CLEAN_PRESET_ID,
    DIRECTOR_PURE_PRESET_ID,
]);

/**
 * 深拷贝预设体，防止调用方意外原地修改内存中的只读预设模板。
 * @param {any} value
 * @returns {any}
 */
function deepClone(value) {
    if (value === null || value === undefined || typeof value !== 'object') {
        return value;
    }
    try {
        return structuredClone(value);
    } catch {
        return JSON.parse(JSON.stringify(value));
    }
}

/**
 * 构造内置干净工具模板体：
 * - 参考 public/presets/plugin-only.json 的干净结构与中性“虚构故事分析与结构化数据处理助手”定位；
 * - 强制启用 stream_openai: true（避免非流式长请求触发反代/网关 504 超时）；
 * - 限制 openai_max_tokens: 4096（避免 20k 上限触发常见模型 400 参数超限）；
 * - 关闭尾部 "Now please begin." 与空标签包裹，避免污染多轮工具调用消息序列。
 */
const BUILTIN_TOOL_CLEAN_PRESET_TEMPLATE = Object.freeze({
    temperature: 1,
    frequency_penalty: 0,
    presence_penalty: 0,
    top_p: 1,
    top_k: 0,
    top_a: 0,
    min_p: 0,
    repetition_penalty: 1,
    max_context_unlocked: true,
    openai_max_context: 2000000,
    openai_max_tokens: 4096,
    names_behavior: 0,
    send_if_empty: '',
    impersonation_prompt: '[Write your next reply from the point of view of {{user}}, using the chat history so far as a guideline for the writing style of {{user}}. Don\'t write as {{char}} or system. Don\'t describe actions of {{char}}.]',
    new_chat_prompt: '[Start a new Chat]',
    new_group_chat_prompt: '[Start a new group chat. Group members: {{group}}]',
    new_example_chat_prompt: '[Example Chat]',
    continue_nudge_prompt: '[Continue your last message without repeating its original content.]',
    bias_preset_selected: 'Default (none)',
    wi_format: '{0}',
    scenario_format: '{{scenario}}',
    personality_format: '{{personality}}',
    group_nudge_prompt: '[Write the next reply only as {{char}}.]',
    stream_openai: true,
    prompts: [
        {
            name: 'Main Prompt',
            system_prompt: true,
            role: 'system',
            content: 'You are a neutral AI assistant specialized in fictional story analysis, editing, and structured data processing. Use any provided character descriptions of {{char}}, world info, and scenario strictly as background context to complete the tasks provided by {{user}} accurately and objectively. Do not roleplay as {{char}} directly.',
            identifier: 'main',
            plugin_extra: false,
            injection_position: 0,
            injection_depth: 4,
            injection_order: 100,
            injection_trigger: [],
            forbid_overrides: false,
        },
        {
            name: 'Auxiliary Prompt',
            system_prompt: true,
            role: 'system',
            content: '',
            identifier: 'nsfw',
            plugin_extra: false,
        },
        {
            identifier: 'dialogueExamples',
            name: 'Chat Examples',
            system_prompt: true,
            marker: true,
            plugin_extra: false,
        },
        {
            name: 'Post-History Instructions',
            system_prompt: true,
            role: 'system',
            content: '',
            identifier: 'jailbreak',
            plugin_extra: false,
        },
        {
            identifier: 'chatHistory',
            name: 'Chat History',
            system_prompt: true,
            marker: true,
            plugin_extra: false,
        },
        {
            identifier: 'worldInfoAfter',
            name: 'World Info (after)',
            system_prompt: true,
            marker: true,
            plugin_extra: false,
        },
        {
            identifier: 'worldInfoBefore',
            name: 'World Info (before)',
            system_prompt: true,
            marker: true,
            plugin_extra: false,
        },
        {
            identifier: 'enhanceDefinitions',
            role: 'system',
            name: 'Enhance Definitions',
            content: 'If you have more knowledge of {{char}}, add to the character\'s lore and personality to enhance them but keep the Character Sheet\'s definitions absolute.',
            system_prompt: true,
            marker: false,
            plugin_extra: false,
        },
        {
            identifier: 'charDescription',
            name: 'Char Description',
            system_prompt: true,
            marker: true,
            plugin_extra: false,
        },
        {
            identifier: 'charPersonality',
            name: 'Char Personality',
            system_prompt: true,
            marker: true,
            plugin_extra: false,
        },
        {
            identifier: 'scenario',
            name: 'Scenario',
            system_prompt: true,
            marker: true,
            plugin_extra: false,
        },
        {
            identifier: 'personaDescription',
            name: 'Persona Description',
            system_prompt: true,
            marker: true,
            plugin_extra: false,
        },
    ],
    prompt_order: [
        {
            character_id: 100000,
            order: [
                { identifier: 'main', enabled: true },
                { identifier: 'worldInfoBefore', enabled: true },
                { identifier: 'charDescription', enabled: true },
                { identifier: 'charPersonality', enabled: true },
                { identifier: 'scenario', enabled: true },
                { identifier: 'enhanceDefinitions', enabled: false },
                { identifier: 'nsfw', enabled: false },
                { identifier: 'worldInfoAfter', enabled: true },
                { identifier: 'dialogueExamples', enabled: true },
                { identifier: 'chatHistory', enabled: true },
                { identifier: 'jailbreak', enabled: false },
            ],
        },
        {
            character_id: 100001,
            order: [
                { identifier: 'main', enabled: true },
                { identifier: 'worldInfoBefore', enabled: true },
                { identifier: 'personaDescription', enabled: true },
                { identifier: 'charDescription', enabled: true },
                { identifier: 'charPersonality', enabled: true },
                { identifier: 'scenario', enabled: true },
                { identifier: 'enhanceDefinitions', enabled: false },
                { identifier: 'nsfw', enabled: false },
                { identifier: 'worldInfoAfter', enabled: true },
                { identifier: 'dialogueExamples', enabled: true },
                { identifier: 'chatHistory', enabled: true },
                { identifier: 'jailbreak', enabled: false },
            ],
        },
    ],
    assistant_prefill: '',
    assistant_impersonation: '',
    use_sysprompt: false,
    squash_system_messages: false,
    media_inlining: true,
    inline_image_quality: 'low',
    continue_prefill: false,
    continue_postfix: ' ',
    function_calling: false,
    show_thoughts: true,
    reasoning_effort: 'auto',
    verbosity: 'auto',
    enable_web_search: false,
    seed: -1,
    n: 1,
    request_images: false,
    request_image_aspect_ratio: '',
    request_image_resolution: '',
    extensions: {
        luker: {
            prompt_layout: [],
        },
    },
});

/** @type {Map<string, object>} */
const virtualPresets = new Map();

/**
 * 返回内置干净工具模板预设体的深拷贝。
 * @returns {object}
 */
export function getBuiltinToolCleanPresetBody() {
    return deepClone(BUILTIN_TOOL_CLEAN_PRESET_TEMPLATE);
}

/**
 * 注册或更新一个纯内存只读虚拟预设（幂等）。
 * @param {string} id 虚拟预设唯一标识（如 'luker:builtin-tool-clean'）
 * @param {object} body 预设 JSON 体
 */
export function registerBuiltinVirtualPreset(id, body) {
    const key = String(id ?? '').trim();
    if (!key) {
        throw new Error('registerBuiltinVirtualPreset: preset id must be a non-empty string.');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new Error(`registerBuiltinVirtualPreset: preset "${key}" body must be a plain object.`);
    }
    virtualPresets.set(key, deepClone(body));
}

/**
 * 获取已注册内置虚拟预设的深拷贝；未注册时返回 null。
 * @param {string} id
 * @returns {object | null}
 */
export function getBuiltinVirtualPreset(id) {
    const key = String(id ?? '').trim();
    if (!key || !virtualPresets.has(key)) {
        return null;
    }
    return deepClone(virtualPresets.get(key));
}

/**
 * 判断给定名称是否为内置只读虚拟预设。
 * @param {string} id
 * @returns {boolean}
 */
export function isBuiltinVirtualPreset(id) {
    const key = String(id ?? '').trim();
    if (!key) {
        return false;
    }
    return virtualPresets.has(key) || KNOWN_BUILTIN_VIRTUAL_PRESET_IDS.has(key);
}

// 模块加载时自动预注册内置干净工具模板，供全局后台任务默认兜底使用
registerBuiltinVirtualPreset(BUILTIN_TOOL_CLEAN_PRESET_ID, BUILTIN_TOOL_CLEAN_PRESET_TEMPLATE);
