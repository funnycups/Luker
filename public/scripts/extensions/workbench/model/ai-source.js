// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 解析工作台 AI 字段实际生效的值及其来源层级。
// 优先级与实际请求链路一致：单目标覆写 -> 工作台共用配置 -> 全局后台辅助模型 -> 默认值。

const SCOPES = new Set(['target', 'shared', 'auxiliary', 'builtin', 'current']);

/**
 * @param {{ own?: string, shared?: string, auxiliary?: string,
 *   fallback?: { scope: 'target'|'shared'|'auxiliary'|'builtin'|'current', value?: string, implicit?: boolean } | null }} opts
 * @returns {{ scope: 'target'|'shared'|'auxiliary'|'builtin'|'current', value: string, implicit?: boolean } | null}
 */
export function resolveAiField({ own = '', shared = '', auxiliary = '', fallback = null } = {}) {
    const value = (raw) => String(raw || '').trim();
    if (value(own)) return { scope: 'target', value: value(own) };
    if (value(shared)) return { scope: 'shared', value: value(shared) };
    if (value(auxiliary)) return { scope: 'auxiliary', value: value(auxiliary) };
    if (fallback && SCOPES.has(fallback.scope)) {
        return {
            scope: fallback.scope,
            value: value(fallback.value),
            ...(fallback.implicit ? { implicit: true } : {}),
        };
    }
    return null;
}

/** 解析单个目标行（连接配置 + 生成预设）的生效来源。 */
export function resolveAiRow({
    own = {},
    shared = {},
    auxiliary = {},
    fallbackConnection = null,
    fallbackPreset = null,
} = {}) {
    return {
        connection: resolveAiField({
            own: own.connection,
            shared: shared.connection,
            auxiliary: auxiliary.connection,
            fallback: fallbackConnection,
        }),
        preset: resolveAiField({
            own: own.preset,
            shared: shared.preset,
            auxiliary: auxiliary.preset,
            fallback: fallbackPreset,
        }),
    };
}
