// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Internal symbol attached to Luker-managed HTTP/HTTPS agents so `lukerFetch`
 * can extract their routing and SSRF policy directly for ALPN HTTP/2 + HTTP/1.1
 * dialing without routing sockets through legacy HTTP/1.1-only `http.Agent` wrappers,
 * while preserving full `http.Agent` compatibility for native `http.request` callers.
 */
export const NET_AGENT_DESCRIPTOR = Symbol.for('luker.net.agentDescriptor');

/**
 * Attach an outbound policy descriptor to an Agent instance.
 *
 * @template {object} T
 * @param {T} agent
 * @param {{
 *   kind: 'policy' | 'guarded',
 *   trustPolicy?: 'default' | 'untrusted',
 *   proxyUrl?: string,
 *   shouldBypassProxyForTarget?: ((targetUrl: string) => boolean) | null,
 *   guardedAgent?: any,
 * }} descriptor
 * @returns {T}
 */
export function attachNetAgentDescriptor(agent, descriptor) {
    if (agent && typeof agent === 'object') {
        Object.defineProperty(agent, NET_AGENT_DESCRIPTOR, {
            value: Object.freeze({ ...descriptor }),
            enumerable: false,
            configurable: true,
        });
    }
    return agent;
}

/**
 * Read the outbound policy descriptor attached to `agent`, if any.
 *
 * @param {unknown} agent
 * @returns {{
 *   kind: 'policy' | 'guarded',
 *   trustPolicy?: 'default' | 'untrusted',
 *   proxyUrl?: string,
 *   shouldBypassProxyForTarget?: ((targetUrl: string) => boolean) | null,
 *   guardedAgent?: any,
 * } | null}
 */
export function getNetAgentDescriptor(agent) {
    if (!agent || typeof agent !== 'object') {
        return null;
    }
    return /** @type {any} */ (agent)[NET_AGENT_DESCRIPTOR] || null;
}
