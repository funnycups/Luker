import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { synthesizeFacadeSource } from './facades.js';
import {
    hasNewUrlImportMetaUrl,
    isExternalImportSpecifier,
    matchVendorBundleKey,
    resolveLocalModulePath,
    toPosixPath,
} from './scanner.js';

export { synthesizeFacadeSource };

const VIRTUAL_ENTRY_PREFIX = '\0luker-entry:';
const VENDOR_EXTERNAL_PREFIX = 'luker-vendor:';

/**
 * Resolves a Rollup module specifier against `publicDir`, keeping absolute local paths
 * (including Windows drive-letter paths) internal while marking external URLs and vendor
 * bundles as external.
 * @param {object} options
 * @param {string} options.source
 * @param {string | undefined} options.importer
 * @param {string} options.resolvedPublicDir
 * @param {string} options.publicDirWithSep
 * @param {{ libCore: string, libOptional: string, codemirror: string }} options.vendorExternalIds
 * @param {typeof matchVendorBundleKey} [options.matchVendor]
 * @param {typeof resolveLocalModulePath} [options.resolveLocal]
 * @returns {string | { id: string, external: true } | null}
 */
export function resolvePublicModuleId({
    source,
    importer,
    resolvedPublicDir,
    publicDirWithSep,
    vendorExternalIds,
    matchVendor = matchVendorBundleKey,
    resolveLocal = resolveLocalModulePath,
}) {
    if (source.startsWith(VIRTUAL_ENTRY_PREFIX)) {
        return null;
    }
    if (source.startsWith(VENDOR_EXTERNAL_PREFIX)) {
        return { id: source, external: true };
    }
    if (source.startsWith(publicDirWithSep)) {
        return source;
    }
    if (isExternalImportSpecifier(source)) {
        return { id: source, external: true };
    }
    const vendorKey = matchVendor(importer || resolvedPublicDir, source, resolvedPublicDir);
    if (vendorKey) {
        return { id: vendorExternalIds[vendorKey], external: true };
    }
    if (source.startsWith('/')) {
        const resolvedLocal = resolveLocal(importer || resolvedPublicDir, source, resolvedPublicDir);
        if (resolvedLocal) {
            return resolvedLocal;
        }
        return { id: source, external: true };
    }
    if (source.startsWith('./') || source.startsWith('../')) {
        const resolvedLocal = resolveLocal(importer || resolvedPublicDir, source, resolvedPublicDir);
        if (resolvedLocal) {
            return resolvedLocal;
        }
    }
    return null;
}

/**
 * Generates a flat 1-line compatibility wrapper for a content-hashed vendor bundle.
 * Always uses absolute `/_assets/...` specifiers because wrappers are served at `/`
 * while hashed chunks live under `/_assets/`. Omits `export { default }` when the
 * underlying vendor bundle only provides named exports (e.g. CodeMirror).
 * @param {{ hashedFilename: string, hasDefault: boolean }} options
 * @returns {string}
 */
export function buildVendorWrapperSource({ hashedFilename, hasDefault }) {
    const url = `/_assets/${hashedFilename}`;
    const lines = [`export * from '${url}';`];
    if (hasDefault) {
        lines.push(`export { default } from '${url}';`);
    }
    return `${lines.join('\n')}\n`;
}

/**
 * Computes the 12-char SHA-256 content hash of a synthesized facade source string.
 * @param {string} source
 * @returns {string}
 */
export function computeFacadeHash(source) {
    return crypto.createHash('sha256').update(source).digest('hex').slice(0, 12);
}

/**
 * Sanitizes a chunk slug to lowercase `[a-z0-9_-]` characters so emitted filenames
 * are strictly flat and compatible with stacked extension-frame matching.
 * @param {string} raw
 * @returns {string}
 */
function sanitizeSlug(raw) {
    const cleaned = String(raw || 'chunk')
        .toLowerCase()
        .replace(/\.(?:m?js)$/, '')
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '');
    return cleaned || 'chunk';
}

/**
 * Converts a local module path to a safe identifier fragment for deterministic export aliases.
 * @param {string} name
 * @returns {string}
 */
function sanitizeAliasSegment(name) {
    const cleaned = String(name || 'export').replace(/[^a-zA-Z0-9_$]/g, '_');
    return cleaned || 'export';
}

/**
 * Extracts the synchronous early profiler and perf-mark prefix from `public/init.js`
 * (everything prior to `async function initializeApplication()`).
 * @param {string} initFilePath
 * @param {(code: string) => any} parseAst
 * @returns {string}
 */
function extractEarlyInitPrefix(initFilePath, parseAst) {
    const source = fs.readFileSync(initFilePath, 'utf8');
    const ast = parseAst(source);
    const initDecl = (ast.body || []).find(
        node => node.type === 'FunctionDeclaration' && node.id?.name === 'initializeApplication',
    );
    if (!initDecl || typeof initDecl.start !== 'number') {
        throw new Error(`Expected initializeApplication() declaration in ${initFilePath}`);
    }
    return source.slice(0, initDecl.start).trimEnd();
}

/**
 * Creates a Rollup virtual module descriptor listing all re-export aliases for a set of modules.
 * @param {object} options
 * @param {string[]} options.sideEffectImports Absolute paths imported for side effects in exact order.
 * @param {string[]} options.exportModules Absolute paths whose exports should be re-exported.
 * @param {string | null} [options.unaliasedModule=null] Optional module whose exports keep canonical names directly on this entry chunk.
 * @param {Map<string, { named: string[], hasDefault: boolean }>} options.exportsByModule
 * @param {() => number} options.nextModuleIndex
 * @returns {{ code: string, aliasMapByModule: Map<string, Array<[string, string]>> }}
 */
function buildVirtualEntrySource({ sideEffectImports, exportModules, unaliasedModule = null, exportsByModule, nextModuleIndex }) {
    const lines = [];
    const seenSideEffects = new Set();
    for (const absPath of sideEffectImports) {
        if (seenSideEffects.has(absPath)) continue;
        seenSideEffects.add(absPath);
        lines.push(`import ${JSON.stringify(absPath)};`);
    }

    /** @type {Map<string, Array<[string, string]>>} */
    const aliasMapByModule = new Map();
    const usedAliases = new Set();
    const ownedExportSet = new Set(exportModules);

    const collectExportNames = (absPath) => {
        const info = exportsByModule.get(absPath);
        if (!info) return null;
        const allNames = [];
        if (info.hasDefault) {
            allNames.push('default');
        }
        for (const named of info.named) {
            if (named !== 'default') {
                allNames.push(named);
            }
        }
        return allNames;
    };

    if (unaliasedModule) {
        const allNames = collectExportNames(unaliasedModule);
        if (allNames) {
            if (allNames.length === 0) {
                if (ownedExportSet.has(unaliasedModule)) {
                    aliasMapByModule.set(unaliasedModule, []);
                }
            } else {
                const exportsList = [];
                const specifiers = [];
                for (const exportedName of allNames) {
                    usedAliases.add(exportedName);
                    exportsList.push([exportedName, exportedName]);
                    specifiers.push(exportedName);
                }
                if (ownedExportSet.has(unaliasedModule)) {
                    aliasMapByModule.set(unaliasedModule, exportsList);
                }
                lines.push(`export { ${specifiers.join(', ')} } from ${JSON.stringify(unaliasedModule)};`);
            }
        }
    }

    for (const absPath of exportModules) {
        if (absPath === unaliasedModule) continue;
        const allNames = collectExportNames(absPath);
        if (!allNames) continue;
        if (allNames.length === 0) {
            aliasMapByModule.set(absPath, []);
            continue;
        }

        const modIdx = nextModuleIndex();
        const exportsList = [];
        const specifiers = [];
        for (const exportedName of allNames) {
            let alias = `__m${modIdx}_${sanitizeAliasSegment(exportedName)}`;
            let suffix = 1;
            while (usedAliases.has(alias)) {
                alias = `__m${modIdx}_${sanitizeAliasSegment(exportedName)}_${suffix}`;
                suffix += 1;
            }
            usedAliases.add(alias);
            exportsList.push([alias, exportedName]);
            specifiers.push(`${exportedName} as ${alias}`);
        }
        aliasMapByModule.set(absPath, exportsList);
        lines.push(`export { ${specifiers.join(', ')} } from ${JSON.stringify(absPath)};`);
    }

    return {
        code: `${lines.join('\n')}\n`,
        aliasMapByModule,
    };
}

/**
 * Ensures the emitted chunk actually exposes every aliased export recorded for a facade.
 * @param {string} chunkName
 * @param {string} origPath
 * @param {Array<[string, string]>} exportsList
 * @param {Set<string>} chunkExports
 */
function assertFacadeExportsPresent(chunkName, origPath, exportsList, chunkExports) {
    const missing = exportsList
        .map(([alias]) => alias)
        .filter(alias => !chunkExports.has(alias));
    if (missing.length > 0) {
        throw new Error(`Chunk ${chunkName} is missing re-exported aliases for ${origPath}: ${missing.join(', ')}`);
    }
}

/**
 * Fails fast if an emitted chunk contains any static import or re-export targeting
 * a bare or unexpected specifier outside `/_assets/` and `./` (while permitting
 * runtime-guarded dynamic `import(...)` calls).
 * @param {import('rollup').OutputChunk} chunk
 * @param {(code: string) => any} parseAst
 */
function assertNoStaticBareImports(chunk, parseAst) {
    const ast = parseAst(chunk.code);
    for (const stmt of ast.body || []) {
        if ((stmt.type === 'ImportDeclaration' || stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportAllDeclaration') && stmt.source) {
            const spec = stmt.source.value;
            if (typeof spec !== 'string' || (!spec.startsWith('/_assets/') && !spec.startsWith('./'))) {
                throw new Error(
                    `Emitted chunk ${chunk.fileName} contains forbidden static import specifier "${String(spec)}". `
                    + 'Only flat "./" chunk references and "/_assets/" bundle URLs are allowed.',
                );
            }
        }
    }
}

/**
 * Checks whether an extension name matches the `EventEmitter` stacked extension-frame pattern.
 * @param {string} extName
 * @returns {boolean}
 */
function isValidExtChunkSegment(extName) {
    return /^[a-z0-9_-]+$/.test(extName) && extName !== 'shared';
}

/**
 * Builds Rollup app and extension bundles (`app.core`, `app.init`, `favicon-theme`, `ext.<name>`,
 * optional `ext.shared`, and lazy dynamic chunks) into a flat output directory and
 * synthesizes `asset-manifest.json` metadata.
 *
 * Loads `@rollup/wasm-node` and (when `minify: true`) `terser` lazily on invocation so
 * server boot never imports bundler runtimes.
 * @param {object} options
 * @param {string} options.publicDir
 * @param {string} options.outputDir
 * @param {ReturnType<import('./scanner.js').buildFrontendGraph>} options.graph
 * @param {{ libCore: string, libOptional: string, codemirror: string }} options.vendorBundles
 * @param {boolean} [options.minify=false]
 * @param {any} [options.cache=null]
 */
export async function buildRollupBundles({
    publicDir,
    outputDir,
    graph,
    vendorBundles,
    minify = false,
    cache = null,
}) {
    const [{ rollup }, { parseAst }] = await Promise.all([
        import('@rollup/wasm-node'),
        import('@rollup/wasm-node/parseAst'),
    ]);
    const terserMinify = minify ? (await import('terser')).minify : null;

    const resolvedPublicDir = path.resolve(publicDir);
    const resolvedOutputDir = path.resolve(outputDir);
    fs.mkdirSync(resolvedOutputDir, { recursive: true });

    const toPublicUrl = (absPath) => `/${toPosixPath(path.relative(resolvedPublicDir, absPath))}`;
    const sortByRelPath = (paths) => [...paths].sort((a, b) => toPublicUrl(a).localeCompare(toPublicUrl(b)));

    let moduleCounter = 0;
    const nextModuleIndex = () => {
        const current = moduleCounter;
        moduleCounter += 1;
        return current;
    };

    /** @type {Map<string, string>} */
    const virtualModules = new Map();
    /** @type {Record<string, string>} */
    const inputMap = {};
    /** @type {Map<string, { entryName: string, aliasMapByModule: Map<string, Array<[string, string]>> }>} */
    const entryMetaByName = new Map();

    /** @type {Map<string, string>} */
    const virtualEntryChunkNames = new Map();

    // 1. app.core virtual bridge
    const coreEntryId = `${VIRTUAL_ENTRY_PREFIX}app.core`;
    const coreExportModules = sortByRelPath(graph.coreModules);
    const coreVirtual = buildVirtualEntrySource({
        sideEffectImports: graph.coreBootPaths,
        exportModules: coreExportModules,
        exportsByModule: graph.exportsByModule,
        nextModuleIndex,
    });
    virtualModules.set(coreEntryId, coreVirtual.code);
    virtualEntryChunkNames.set(coreEntryId, 'app.core');
    inputMap['app.core'] = coreEntryId;
    entryMetaByName.set('app.core', {
        entryName: 'app.core',
        aliasMapByModule: coreVirtual.aliasMapByModule,
    });

    // 2. ext.shared virtual bridge (modules shared by 2+ built-in extensions, not in app.core)
    const sharedModulesSorted = sortByRelPath(graph.sharedExtensionModules);
    if (sharedModulesSorted.length > 0) {
        const sharedEntryId = `${VIRTUAL_ENTRY_PREFIX}ext.shared`;
        const sharedSideEffects = sharedModulesSorted.filter((absPath) => {
            const info = graph.exportsByModule.get(absPath);
            return !info || (!info.hasDefault && info.named.length === 0);
        });
        const sharedVirtual = buildVirtualEntrySource({
            sideEffectImports: sharedSideEffects,
            exportModules: sharedModulesSorted,
            exportsByModule: graph.exportsByModule,
            nextModuleIndex,
        });
        virtualModules.set(sharedEntryId, sharedVirtual.code);
        virtualEntryChunkNames.set(sharedEntryId, 'ext.shared');
        inputMap['ext.shared'] = sharedEntryId;
        entryMetaByName.set('ext.shared', {
            entryName: 'ext.shared',
            aliasMapByModule: sharedVirtual.aliasMapByModule,
        });
    }

    // 3. Per-extension virtual bridge entries (ext.<name>)
    /** @type {Map<string, string>} */
    const singleExtOwnerByModule = new Map();
    for (const [modPath, owners] of graph.staticExtensionOwners) {
        if (!graph.coreModules.has(modPath) && owners.size === 1) {
            const [onlyOwner] = owners;
            singleExtOwnerByModule.set(modPath, onlyOwner);
        }
    }

    for (const ext of graph.extensionEntries) {
        if (!isValidExtChunkSegment(ext.name)) {
            throw new Error(`Built-in extension directory name is incompatible with chunk naming: ${ext.name}`);
        }
        const entryName = `ext.${ext.name}`;
        const extEntryId = `${VIRTUAL_ENTRY_PREFIX}${entryName}`;
        const ownedModules = sortByRelPath(
            [...graph.extensionModulesByName[ext.name]].filter(
                modPath => !graph.coreModules.has(modPath) && !graph.sharedExtensionModules.has(modPath)
                    && singleExtOwnerByModule.get(modPath) === ext.name,
            ),
        );
        const extVirtual = buildVirtualEntrySource({
            sideEffectImports: [ext.entryPath],
            exportModules: ownedModules,
            unaliasedModule: ext.entryPath,
            exportsByModule: graph.exportsByModule,
            nextModuleIndex,
        });
        virtualModules.set(extEntryId, extVirtual.code);
        virtualEntryChunkNames.set(extEntryId, entryName);
        inputMap[entryName] = extEntryId;
        entryMetaByName.set(entryName, {
            entryName,
            aliasMapByModule: extVirtual.aliasMapByModule,
        });
    }

    // 4. Standalone favicon-theme and isolated login page entries (zero dependency on app.core)
    const faviconModulesSorted = sortByRelPath(
        graph.faviconModules || (graph.faviconThemePath ? [graph.faviconThemePath] : []),
    );
    if (graph.faviconThemePath && faviconModulesSorted.length > 0) {
        const faviconEntryId = `${VIRTUAL_ENTRY_PREFIX}favicon-theme`;
        const faviconVirtual = buildVirtualEntrySource({
            sideEffectImports: [graph.faviconThemePath],
            exportModules: faviconModulesSorted,
            unaliasedModule: graph.faviconThemePath,
            exportsByModule: graph.exportsByModule,
            nextModuleIndex,
        });
        virtualModules.set(faviconEntryId, faviconVirtual.code);
        virtualEntryChunkNames.set(faviconEntryId, 'favicon-theme');
        inputMap['favicon-theme'] = faviconEntryId;
        entryMetaByName.set('favicon-theme', {
            entryName: 'favicon-theme',
            aliasMapByModule: faviconVirtual.aliasMapByModule,
        });
    }

    const loginSharedSorted = sortByRelPath(graph.loginSharedModules || []);
    if (loginSharedSorted.length > 0) {
        const loginSharedEntryId = `${VIRTUAL_ENTRY_PREFIX}login.shared`;
        const loginSharedSideEffects = loginSharedSorted.filter((absPath) => {
            const info = graph.exportsByModule.get(absPath);
            return !info || (!info.hasDefault && info.named.length === 0);
        });
        const loginSharedVirtual = buildVirtualEntrySource({
            sideEffectImports: loginSharedSideEffects,
            exportModules: loginSharedSorted,
            exportsByModule: graph.exportsByModule,
            nextModuleIndex,
        });
        virtualModules.set(loginSharedEntryId, loginSharedVirtual.code);
        virtualEntryChunkNames.set(loginSharedEntryId, 'login.shared');
        inputMap['login.shared'] = loginSharedEntryId;
        entryMetaByName.set('login.shared', {
            entryName: 'login.shared',
            aliasMapByModule: loginSharedVirtual.aliasMapByModule,
        });
    }

    const loginExclusiveSorted = sortByRelPath(graph.loginExclusiveModules || []);
    if (loginExclusiveSorted.length > 0) {
        const loginEntryId = `${VIRTUAL_ENTRY_PREFIX}login`;
        const exclusiveLoginEntries = (graph.loginEntryPaths || []).filter(
            absPath => graph.loginExclusiveModules.has(absPath),
        );
        const loginSideEffects = [
            ...exclusiveLoginEntries,
            ...loginExclusiveSorted.filter((absPath) => {
                const info = graph.exportsByModule.get(absPath);
                return !info || (!info.hasDefault && info.named.length === 0);
            }),
        ];
        const primaryLoginEntry = exclusiveLoginEntries.length === 1 ? exclusiveLoginEntries[0] : null;
        const loginVirtual = buildVirtualEntrySource({
            sideEffectImports: loginSideEffects,
            exportModules: loginExclusiveSorted,
            unaliasedModule: primaryLoginEntry,
            exportsByModule: graph.exportsByModule,
            nextModuleIndex,
        });
        virtualModules.set(loginEntryId, loginVirtual.code);
        virtualEntryChunkNames.set(loginEntryId, 'login');
        inputMap.login = loginEntryId;
        entryMetaByName.set('login', {
            entryName: 'login',
            aliasMapByModule: loginVirtual.aliasMapByModule,
        });
    }

    // 5. Lazy dynamic-import entries and shared transitive lazy chunks
    const usedEntryNames = new Set(Object.keys(inputMap));
    const uniqueEntryName = (baseName) => {
        if (!usedEntryNames.has(baseName)) {
            usedEntryNames.add(baseName);
            return baseName;
        }
        let suffix = 2;
        while (usedEntryNames.has(`${baseName}-${suffix}`)) {
            suffix += 1;
        }
        const candidate = `${baseName}-${suffix}`;
        usedEntryNames.add(candidate);
        return candidate;
    };

    const resolveLazyBaseChunkName = (rawFilePath, owners) => {
        const rawSlug = sanitizeSlug(path.basename(rawFilePath));
        const extOwners = [...owners].filter(
            owner => owner !== 'core' && owner !== 'login' && isValidExtChunkSegment(owner),
        );
        if (extOwners.length === 1 && !owners.has('core') && !owners.has('login')) {
            return `lazy.ext.${extOwners[0]}.${rawSlug}`;
        }
        const safeNeutralSlug = rawSlug === 'ext' ? 'ext-chunk' : rawSlug;
        return `lazy.${safeNeutralSlug}`;
    };

    /** @type {Set<string>} */
    const lazyEntryModulePaths = new Set(graph.lazyEntryModules.keys());
    /** @type {Map<string, Set<string>>} */
    const directLazyEntriesByMod = new Map();
    for (const entryModPath of sortByRelPath(lazyEntryModulePaths)) {
        const visited = new Set();
        const walkLazySubtree = (modPath, isRoot) => {
            if (!graph.lazyModules.has(modPath) || visited.has(modPath)) {
                return;
            }
            if (!isRoot && lazyEntryModulePaths.has(modPath)) {
                return;
            }
            visited.add(modPath);
            if (!isRoot) {
                let entries = directLazyEntriesByMod.get(modPath);
                if (!entries) {
                    entries = new Set();
                    directLazyEntriesByMod.set(modPath, entries);
                }
                entries.add(entryModPath);
            }
            const info = graph.exportsByModule.get(modPath);
            for (const spec of info?.staticImports || []) {
                const dep = resolveLocalModulePath(modPath, spec, resolvedPublicDir);
                if (dep) {
                    walkLazySubtree(dep, false);
                }
            }
        };
        walkLazySubtree(entryModPath, true);
    }

    /** @type {Map<string, string[]>} */
    const ownedLazySubsByEntry = new Map();
    /** @type {Map<string, string[]>} */
    const sharedLazyGroupByKey = new Map();
    for (const lazyModPath of sortByRelPath(graph.lazyModules.keys())) {
        if (lazyEntryModulePaths.has(lazyModPath)) {
            continue;
        }
        const directEntries = directLazyEntriesByMod.get(lazyModPath);
        if (!directEntries || directEntries.size === 0) {
            throw new Error(`Lazy module ${toPublicUrl(lazyModPath)} is unreachable from any lazy entry module.`);
        }
        if (directEntries.size === 1) {
            const [onlyEntry] = directEntries;
            let list = ownedLazySubsByEntry.get(onlyEntry);
            if (!list) {
                list = [];
                ownedLazySubsByEntry.set(onlyEntry, list);
            }
            list.push(lazyModPath);
        } else {
            const groupKey = sortByRelPath(directEntries).map(toPublicUrl).join('\0');
            let list = sharedLazyGroupByKey.get(groupKey);
            if (!list) {
                list = [];
                sharedLazyGroupByKey.set(groupKey, list);
            }
            list.push(lazyModPath);
        }
    }

    /** @type {Map<string, string>} */
    const lazyChunkNameByModule = new Map();
    for (const lazyEntryModPath of sortByRelPath(lazyEntryModulePaths)) {
        const ownedSubs = sortByRelPath(ownedLazySubsByEntry.get(lazyEntryModPath) || []);
        const groupModules = sortByRelPath([lazyEntryModPath, ...ownedSubs]);
        const mergedOwners = new Set();
        for (const modPath of groupModules) {
            const modOwners = graph.lazyModules.get(modPath) || graph.lazyEntryModules.get(modPath);
            if (modOwners) {
                for (const owner of modOwners) {
                    mergedOwners.add(owner);
                }
            }
        }
        const baseName = resolveLazyBaseChunkName(lazyEntryModPath, mergedOwners);
        const entryName = uniqueEntryName(baseName);
        const virtualEntryId = `${VIRTUAL_ENTRY_PREFIX}${entryName}`;
        const lazyVirtual = buildVirtualEntrySource({
            sideEffectImports: [lazyEntryModPath],
            exportModules: groupModules,
            unaliasedModule: lazyEntryModPath,
            exportsByModule: graph.exportsByModule,
            nextModuleIndex,
        });
        virtualModules.set(virtualEntryId, lazyVirtual.code);
        virtualEntryChunkNames.set(virtualEntryId, entryName);
        inputMap[entryName] = virtualEntryId;
        entryMetaByName.set(entryName, {
            entryName,
            aliasMapByModule: lazyVirtual.aliasMapByModule,
        });
        for (const modPath of groupModules) {
            lazyChunkNameByModule.set(modPath, entryName);
        }
    }

    for (const groupKey of [...sharedLazyGroupByKey.keys()].sort()) {
        const groupModules = sortByRelPath(sharedLazyGroupByKey.get(groupKey));
        const mergedOwners = new Set();
        for (const modPath of groupModules) {
            const modOwners = graph.lazyModules.get(modPath);
            if (modOwners) {
                for (const owner of modOwners) {
                    mergedOwners.add(owner);
                }
            }
        }
        const baseName = resolveLazyBaseChunkName(groupModules[0], mergedOwners);
        const entryName = uniqueEntryName(baseName);
        const virtualEntryId = `${VIRTUAL_ENTRY_PREFIX}${entryName}`;
        const sharedSideEffects = groupModules.filter((absPath) => {
            const info = graph.exportsByModule.get(absPath);
            return !info || (!info.hasDefault && info.named.length === 0);
        });
        const sharedLazyVirtual = buildVirtualEntrySource({
            sideEffectImports: sharedSideEffects,
            exportModules: groupModules,
            exportsByModule: graph.exportsByModule,
            nextModuleIndex,
        });
        virtualModules.set(virtualEntryId, sharedLazyVirtual.code);
        virtualEntryChunkNames.set(virtualEntryId, entryName);
        inputMap[entryName] = virtualEntryId;
        entryMetaByName.set(entryName, {
            entryName,
            aliasMapByModule: sharedLazyVirtual.aliasMapByModule,
        });
        for (const modPath of groupModules) {
            lazyChunkNameByModule.set(modPath, entryName);
        }
    }

    const vendorExternalIds = {
        libCore: `${VENDOR_EXTERNAL_PREFIX}libCore`,
        libOptional: `${VENDOR_EXTERNAL_PREFIX}libOptional`,
        codemirror: `${VENDOR_EXTERNAL_PREFIX}codemirror`,
    };
    const vendorOutputPaths = {
        [vendorExternalIds.libCore]: `/_assets/${vendorBundles.libCore}`,
        [vendorExternalIds.libOptional]: `/_assets/${vendorBundles.libOptional}`,
        [vendorExternalIds.codemirror]: `/_assets/${vendorBundles.codemirror}`,
    };

    const publicDirWithSep = resolvedPublicDir.endsWith(path.sep)
        ? resolvedPublicDir
        : `${resolvedPublicDir}${path.sep}`;

    const warnings = [];
    const plugins = [
        {
            name: 'luker-virtual-entries',
            resolveId(source) {
                if (virtualModules.has(source)) {
                    return source;
                }
                return null;
            },
            load(id) {
                if (virtualModules.has(id)) {
                    return virtualModules.get(id);
                }
                return null;
            },
        },
        {
            name: 'luker-resolve-public',
            resolveId(source, importer) {
                return resolvePublicModuleId({
                    source,
                    importer,
                    resolvedPublicDir,
                    publicDirWithSep,
                    vendorExternalIds,
                });
            },
        },
        {
            name: 'luker-import-meta-url-guard',
            transform(code, id) {
                if (id.startsWith('\0') || (!id.endsWith('.js') && !id.endsWith('.mjs'))) {
                    return null;
                }
                if (!code.includes('import.meta.url')) {
                    return null;
                }
                const ast = this.parse(code);
                if (hasNewUrlImportMetaUrl(ast)) {
                    const relPath = toPosixPath(path.relative(resolvedPublicDir, id));
                    throw new Error(
                        `Unmigrated "new URL(..., import.meta.url)" found in bundled module ${relPath}. `
                        + 'Migrate it to resolvePublicAssetUrl() from public/scripts/util/asset-url.js.',
                    );
                }
                return null;
            },
        },
    ];

    if (terserMinify) {
        plugins.push({
            name: 'luker-terser-minify',
            async renderChunk(code) {
                const minified = await terserMinify(code, {
                    module: true,
                    compress: true,
                    mangle: true,
                });
                if (!minified || typeof minified.code !== 'string') {
                    throw new Error('Terser returned empty output during frontend minification.');
                }
                return { code: minified.code, map: null };
            },
        });
    }

    const bundle = await rollup({
        input: inputMap,
        cache: cache || undefined,
        // Allows Rollup to merge each virtual entry directly into its named manualChunk
        // while keeping every declared entry export intact (aliases are uniquely prefixed).
        preserveEntrySignatures: 'allow-extension',
        plugins,
        onwarn(warning) {
            warnings.push({
                code: warning.code || '',
                message: warning.message || String(warning),
                id: warning.id || null,
            });
        },
    });

    const chunkFileNames = (chunkInfo) => {
        if (entryMetaByName.has(chunkInfo.name)) {
            return '[name].[hash:12].js';
        }
        const rawSlug = chunkInfo.facadeModuleId
            ? path.basename(chunkInfo.facadeModuleId)
            : chunkInfo.name;
        const slug = sanitizeSlug(rawSlug);
        const lazyOwners = chunkInfo.facadeModuleId
            ? (graph.lazyModules.get(chunkInfo.facadeModuleId) || graph.lazyEntryModules.get(chunkInfo.facadeModuleId))
            : null;
        if (lazyOwners) {
            const extOwners = [...lazyOwners].filter(owner => owner !== 'core' && owner !== 'login' && isValidExtChunkSegment(owner));
            if (extOwners.length === 1 && !lazyOwners.has('core') && !lazyOwners.has('login')) {
                return `lazy.ext.${extOwners[0]}.${slug}.[hash:12].js`;
            }
        }
        return `lazy.${slug}.[hash:12].js`;
    };

    const { output } = await bundle.write({
        dir: resolvedOutputDir,
        format: 'es',
        entryFileNames: '[name].[hash:12].js',
        chunkFileNames,
        hashCharacters: 'hex',
        paths: vendorOutputPaths,
        manualChunks(id) {
            const virtualEntryName = virtualEntryChunkNames.get(id);
            if (virtualEntryName) {
                return virtualEntryName;
            }
            if (graph.faviconModules?.has(id) || (graph.faviconThemePath && id === graph.faviconThemePath)) {
                return 'favicon-theme';
            }
            if (graph.loginSharedModules?.has(id)) {
                return 'login.shared';
            }
            if (graph.loginExclusiveModules?.has(id)) {
                return 'login';
            }
            if (graph.coreModules.has(id)) {
                return 'app.core';
            }
            if (graph.sharedExtensionModules.has(id)) {
                return 'ext.shared';
            }
            const extOwner = singleExtOwnerByModule.get(id);
            if (extOwner) {
                return `ext.${extOwner}`;
            }
            const lazyChunkName = lazyChunkNameByModule.get(id);
            if (lazyChunkName) {
                return lazyChunkName;
            }
            return undefined;
        },
    });
    const nextCache = bundle.cache || null;
    await bundle.close();

    /** @type {Map<string, import('rollup').OutputChunk>} */
    const entryChunksByName = new Map();
    const emittedFiles = new Set();

    for (const item of output) {
        if (item.fileName.includes('/') || item.fileName.includes('\\')) {
            throw new Error(`Expected flat bundle output filename, received nested path: ${item.fileName}`);
        }
        emittedFiles.add(item.fileName);
        if (item.type !== 'chunk') continue;
        assertNoStaticBareImports(item, parseAst);
        if (item.isEntry && item.name) {
            entryChunksByName.set(item.name, item);
        }
    }

    const appCoreChunk = entryChunksByName.get('app.core');
    if (!appCoreChunk) {
        throw new Error('Rollup build did not emit app.core entry chunk.');
    }
    const appCoreUrl = `/_assets/${appCoreChunk.fileName}`;

    // Build ultra-thin standalone app.init dynamically importing app.core.<hash>.js
    const initSourcePath = path.join(resolvedPublicDir, 'init.js');
    const earlyInitPrefix = extractEarlyInitPrefix(initSourcePath, parseAst);
    const appInitVirtualId = `${VIRTUAL_ENTRY_PREFIX}app.init`;
    const appInitCode = [
        earlyInitPrefix,
        '',
        'async function initializeApplication() {',
        '    safePerfMark(\'luker:init:start\');',
        '',
        '    try {',
        '        safePerfMark(\'luker:init:import:app:start\');',
        `        await import(${JSON.stringify(appCoreUrl)});`,
        '        safePerfMark(\'luker:init:import:app:end\');',
        '        safePerfMeasure(\'luker:init:import:app\', \'luker:init:import:app:start\', \'luker:init:import:app:end\');',
        '    } catch (error) {',
        '        console.error(\'Failed to initialize Luker application:\', error);',
        '    } finally {',
        '        safePerfMark(\'luker:init:end\');',
        '        safePerfMeasure(\'luker:init:total\', \'luker:init:start\', \'luker:init:end\');',
        '    }',
        '}',
        '',
        'initializeApplication();',
        '',
    ].join('\n');

    const initPlugins = [
        {
            name: 'luker-app-init-entry',
            resolveId(source) {
                if (source === appInitVirtualId) return source;
                if (source === appCoreUrl) return { id: appCoreUrl, external: true };
                return null;
            },
            load(id) {
                if (id === appInitVirtualId) return appInitCode;
                return null;
            },
        },
    ];
    if (terserMinify) {
        initPlugins.push({
            name: 'luker-terser-minify-init',
            async renderChunk(code) {
                const minified = await terserMinify(code, {
                    module: true,
                    compress: true,
                    mangle: true,
                });
                if (!minified || typeof minified.code !== 'string') {
                    throw new Error('Terser returned empty output during app.init minification.');
                }
                return { code: minified.code, map: null };
            },
        });
    }

    const initBundle = await rollup({
        input: { 'app.init': appInitVirtualId },
        plugins: initPlugins,
    });
    const initResult = await initBundle.write({
        dir: resolvedOutputDir,
        format: 'es',
        entryFileNames: '[name].[hash:12].js',
        chunkFileNames: '[name].[hash:12].js',
        hashCharacters: 'hex',
    });
    await initBundle.close();

    const appInitChunk = initResult.output.find(item => item.type === 'chunk' && item.isEntry);
    if (!appInitChunk) {
        throw new Error('Rollup build did not emit app.init entry chunk.');
    }
    assertNoStaticBareImports(appInitChunk, parseAst);
    emittedFiles.add(appInitChunk.fileName);

    const faviconChunk = entryChunksByName.get('favicon-theme');
    if (graph.faviconThemePath && !faviconChunk) {
        throw new Error('Rollup build did not emit favicon-theme entry chunk.');
    }

    // Build manifest.bundles (all URLs rooted at /_assets/)
    /** @type {Record<string, string>} */
    const extensionBundles = {};
    for (const ext of graph.extensionEntries) {
        const entryName = `ext.${ext.name}`;
        const chunk = entryChunksByName.get(entryName);
        if (!chunk) {
            throw new Error(`Rollup build did not emit entry chunk for extension "${ext.name}".`);
        }
        extensionBundles[ext.name] = `/_assets/${chunk.fileName}`;
    }

    // Build manifest.facades
    /** @type {Record<string, { hash: string, chunk: string, exports: Array<[string, string]>, sideEffectOnly?: boolean }>} */
    const facades = {};
    const recordFacade = (absPath, chunkUrl, exportsList) => {
        const origPath = toPublicUrl(absPath);
        const sideEffectOnly = exportsList.length === 0;
        const entry = sideEffectOnly
            ? { chunk: chunkUrl, exports: [], sideEffectOnly: true }
            : { chunk: chunkUrl, exports: exportsList };
        const hash = computeFacadeHash(synthesizeFacadeSource(entry));
        facades[origPath] = { hash, ...entry };
    };

    for (const [entryName, meta] of entryMetaByName) {
        const chunk = entryChunksByName.get(entryName);
        if (!chunk) {
            throw new Error(`Rollup build did not emit entry chunk "${entryName}".`);
        }
        const chunkUrl = `/_assets/${chunk.fileName}`;
        const chunkExportsSet = new Set(chunk.exports);
        for (const [absPath, exportsList] of meta.aliasMapByModule) {
            assertFacadeExportsPresent(chunk.fileName, toPublicUrl(absPath), exportsList, chunkExportsSet);
            recordFacade(absPath, chunkUrl, exportsList);
        }
    }

    const expectedFacadeModules = new Set([
        ...graph.coreModules,
        ...graph.sharedExtensionModules,
        ...graph.lazyModules.keys(),
        ...(graph.faviconModules || (graph.faviconThemePath ? [graph.faviconThemePath] : [])),
        ...(graph.loginSharedModules || []),
        ...(graph.loginExclusiveModules || []),
    ]);
    for (const extSet of Object.values(graph.extensionModulesByName)) {
        for (const modPath of extSet) {
            expectedFacadeModules.add(modPath);
        }
    }
    const missingFacadeUrls = [];
    for (const absPath of sortByRelPath(expectedFacadeModules)) {
        const origPath = toPublicUrl(absPath);
        if (!Object.hasOwn(facades, origPath)) {
            missingFacadeUrls.push(origPath);
        }
    }
    if (missingFacadeUrls.length > 0) {
        throw new Error(`Missing virtual ESM facades for bundled modules: ${missingFacadeUrls.join(', ')}`);
    }

    const sortedFacades = {};
    for (const key of Object.keys(facades).sort()) {
        sortedFacades[key] = facades[key];
    }

    const manifest = {
        schemaVersion: 1,
        staticTreeHash: graph.staticTreeHash,
        bundles: {
            libCore: `/_assets/${vendorBundles.libCore}`,
            libOptional: `/_assets/${vendorBundles.libOptional}`,
            codemirror: `/_assets/${vendorBundles.codemirror}`,
            appInit: `/_assets/${appInitChunk.fileName}`,
            appCore: appCoreUrl,
            faviconTheme: faviconChunk ? `/_assets/${faviconChunk.fileName}` : '',
            extensions: extensionBundles,
        },
        facades: sortedFacades,
        files: [...emittedFiles].sort(),
    };

    return {
        manifest,
        rollupCache: nextCache,
        warnings,
        emittedFiles: [...emittedFiles].sort(),
    };
}
