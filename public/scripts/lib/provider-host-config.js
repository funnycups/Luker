// SPDX-License-Identifier: AGPL-3.0-or-later

const DEFAULT_NANOGPT_HOST = 'https://nano-gpt.com';

let configuredNanoGptHost = DEFAULT_NANOGPT_HOST;

/**
 * Updates the NanoGPT API origin reported by the server's bootstrap metadata.
 * @param {unknown} host
 */
export function setConfiguredNanoGptHost(host) {
    const trimmed = typeof host === 'string' ? host.trim().replace(/\/+$/, '') : '';
    configuredNanoGptHost = /^https?:\/\//i.test(trimmed) ? trimmed : DEFAULT_NANOGPT_HOST;
}

/**
 * Resets the cached NanoGPT API origin to its canonical default.
 */
export function resetConfiguredNanoGptHost() {
    configuredNanoGptHost = DEFAULT_NANOGPT_HOST;
}

/**
 * Returns the configured NanoGPT API origin (`https://nano-gpt.com` or `https://api.nano-gpt.com`).
 * @returns {string}
 */
export function getConfiguredNanoGptHost() {
    return configuredNanoGptHost;
}

/**
 * Returns the configured NanoGPT v1 API base URL (`<NANOGPT_HOST>/api/v1`).
 * @returns {string}
 */
export function getNanoGptDefaultApiUrl() {
    return `${configuredNanoGptHost}/api/v1`;
}
