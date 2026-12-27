// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Lazy-loading registry for built-in and dynamically registered TTS providers.
 * Built-in provider modules are loaded on demand via their loader functions and
 * cached upon resolution; failed loads are not cached so retries stay possible.
 *
 * @param {Record<string, () => Promise<Function>>} [builtinLoaders={}]
 */
export function createTtsProviderRegistry(builtinLoaders = {}) {
    /** @type {Map<string, () => Promise<Function>>} */
    const loaders = new Map(Object.entries(builtinLoaders));
    /** @type {Map<string, Function>} */
    const loaded = new Map();
    /** @type {Map<string, Promise<Function | null>>} */
    const pending = new Map();

    function has(name) {
        return loaded.has(name) || loaders.has(name);
    }

    function listNames() {
        const names = [];
        for (const name of loaders.keys()) {
            names.push(name);
        }
        for (const name of loaded.keys()) {
            if (!loaders.has(name)) {
                names.push(name);
            }
        }
        return names;
    }

    function register(name, provider) {
        if (!name || typeof name !== 'string') {
            throw new Error(`TTS provider name ${name} is not a valid string.`);
        }
        if (!provider || typeof provider !== 'function') {
            throw new Error(`TTS provider ${name} is not a valid provider class.`);
        }
        if (has(name)) {
            throw new Error(`TTS provider ${name} is already registered.`);
        }
        loaded.set(name, provider);
    }

    function unregister(name) {
        if (!has(name)) {
            return false;
        }
        loaded.delete(name);
        loaders.delete(name);
        pending.delete(name);
        return true;
    }

    async function resolve(name) {
        if (loaded.has(name)) {
            return loaded.get(name);
        }
        if (pending.has(name)) {
            return pending.get(name);
        }
        const loader = loaders.get(name);
        if (!loader) {
            return null;
        }
        const loadPromise = (async () => {
            const providerClass = await loader();
            if (typeof providerClass !== 'function') {
                throw new Error(`TTS provider "${name}" module did not export a valid provider class.`);
            }
            if (!loaders.has(name)) {
                return null;
            }
            loaded.set(name, providerClass);
            return providerClass;
        })();
        pending.set(name, loadPromise);
        try {
            return await loadPromise;
        } finally {
            if (pending.get(name) === loadPromise) {
                pending.delete(name);
            }
        }
    }

    return Object.freeze({
        has,
        listNames,
        register,
        unregister,
        resolve,
    });
}
