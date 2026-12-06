// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 测试辅助：从 Luker 上游真实源码加载四个模块的默认设置结构（不手写假字段），
// 供奶人版方案 / 档位 / 撤回 / 自检测试构造与线上一致的 extensionSettings。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

// 与 public/scripts/world-info.js 的 world_info_position、script.js 的 extension_prompt_roles 取值一致；
// memory-graph / search-tools / orchestrator 的 defaults.js 在模块加载时读取这两组常量。
const WI_POSITION = Object.freeze({ before: 0, after: 1, ANTop: 2, ANBottom: 3, atDepth: 4, EMTop: 5, EMBottom: 6, outlet: 7 });
const PROMPT_ROLES = Object.freeze({ SYSTEM: 0, USER: 1, ASSISTANT: 2 });

let cached = null;

function jsonClone(v) {
    return JSON.parse(JSON.stringify(v));
}

/** 从 stable-diffusion/index.js 的 `const defaultSettings = {...}` 源码中读取 4 个开关的真实默认值。 */
function readSdFlagDefaults() {
    const src = fs.readFileSync(path.join(ROOT, 'public/scripts/extensions/stable-diffusion/index.js'), 'utf8');
    const start = src.indexOf('const defaultSettings = {');
    if (start < 0) throw new Error('stable-diffusion defaultSettings not found');
    const block = src.slice(start, src.indexOf('\n};', start));
    const out = {};
    for (const key of ['interactive_mode', 'function_tool', 'wand_visible', 'command_visible']) {
        const m = block.match(new RegExp(`\\n\\s+${key}:\\s*(true|false),`));
        if (!m) throw new Error(`stable-diffusion default "${key}" not found`);
        out[key] = m[1] === 'true';
    }
    return out;
}

export async function loadUpstreamSettingDefaults() {
    if (cached) return cached;
    const prevLuker = globalThis.Luker;
    globalThis.Luker = {
        getContext: () => ({
            constants: { promptRoles: PROMPT_ROLES, wiPosition: WI_POSITION },
            worldInfoEntry: { template: {} },
        }),
    };
    try {
        const [mg, st, orch, ill] = await Promise.all([
            import('../../public/scripts/extensions/memory-graph/defaults.js'),
            import('../../public/scripts/extensions/search-tools/defaults.js'),
            import('../../public/scripts/extensions/orchestrator/defaults.js'),
            import('../../public/scripts/extensions/stable-diffusion/illustration/settings.js'),
        ]);
        cached = {
            memory_graph: jsonClone(mg.defaultSettings),
            search_tools: jsonClone(st.DEFAULT_SETTINGS),
            orchestrator: jsonClone(orch.defaultSettings),
            sd: { ...readSdFlagDefaults(), illustration: jsonClone(ill.DEFAULT_ILLUSTRATION_SETTINGS) },
        };
        return cached;
    } finally {
        if (prevLuker === undefined) delete globalThis.Luker;
        else globalThis.Luker = prevLuker;
    }
}

/** 一份与线上初始化后一致的 4 模块设置（每次调用返回新的深拷贝）。 */
export async function upstreamModuleSettings() {
    return jsonClone(await loadUpstreamSettingDefaults());
}
