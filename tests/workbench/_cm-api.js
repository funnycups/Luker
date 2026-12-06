// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Test helper: the Workbench reaches connection profiles only through the connection-manager
// extension API (`getExtensionApi('connection-manager')`) and the host's `connectionProfiles.list()`.
// The real connection-manager module needs the whole app, so this stands in for it with the same
// contract (connection-manager/index.js: getState / listProfiles / selectMainProfile /
// setAuxiliaryConfig) over `extensionSettings.connectionManager`.

const modeOf = (p) => String(p?.mode || 'cc');

export function createConnectionManagerApi(ctx) {
    const cm = () => {
        const ext = ctx.extensionSettings ||= {};
        return (ext.connectionManager ||= { profiles: [] });
    };
    const listProfiles = ({ mode = 'cc' } = {}) => (cm().profiles || [])
        .filter(p => modeOf(p) === mode)
        .map(p => ({ id: String(p.id || ''), name: String(p.name || ''), mode: modeOf(p), api: String(p.api || ''), model: String(p.model || ''), hasSecret: Boolean(p['secret-id'] || p['proxy-password']) }));
    return {
        listProfiles,
        getState: () => ({
            selectedProfileId: String(cm().selectedProfile || ''),
            auxiliaryProfile: String(cm().auxiliaryProfile || '').trim(),
            auxiliaryPreset: String(cm().auxiliaryPreset || '').trim(),
            profiles: listProfiles({ mode: 'cc' }),
            embedProfiles: listProfiles({ mode: 'embed' }),
            rerankProfiles: listProfiles({ mode: 'rerank' }),
        }),
        async selectMainProfile(idOrName = '') {
            const target = String(idOrName ?? '').trim();
            if (!target) { cm().selectedProfile = ''; return { ok: true, profile: null }; }
            const hit = (cm().profiles || []).find(p => modeOf(p) === 'cc' && (p.id === target || String(p.name || '').trim() === target));
            if (!hit) return { ok: false, error: 'Profile not found.' };
            cm().selectedProfile = hit.id;
            return { ok: true, profile: hit };
        },
        async setAuxiliaryConfig(options = {}) {
            if (Object.hasOwn(options, 'profileName') && options.profileName !== undefined) cm().auxiliaryProfile = String(options.profileName ?? '').trim();
            if (Object.hasOwn(options, 'presetName') && options.presetName !== undefined) {
                const raw = String(options.presetName ?? '').trim();
                cm().auxiliaryPreset = raw.startsWith('luker:builtin:') ? '' : raw;
            }
            ctx.saveSettingsDebounced?.();
            return { ok: true, auxiliaryProfile: cm().auxiliaryProfile, auxiliaryPreset: cm().auxiliaryPreset };
        },
    };
}

/** Serves the stand-in through `ctx.getExtensionApi('connection-manager')` and `ctx.connectionProfiles.list()`. */
export function serveConnectionManager(ctx) {
    const api = createConnectionManagerApi(ctx);
    const inner = ctx.getExtensionApi;
    ctx.getExtensionApi = (name, ...rest) => (name === 'connection-manager' ? api : (typeof inner === 'function' ? inner(name, ...rest) : null));
    if (!ctx.connectionProfiles) ctx.connectionProfiles = { list: () => api.listProfiles({ mode: 'cc' }) };
    return ctx;
}
