import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const CORE_BOOT_CHAIN = Object.freeze([
    'lib/structured-clone/monkey-patch.js',
    'lib/swiped-events.js',
    'lib/eventemitter.js',
    'lib.js',
    'scripts/luker-toast.js',
    'scripts/i18n.js',
    'scripts/request-inspector.js',
    'script.js',
]);

export const VENDOR_BUNDLE_KEYS = Object.freeze({
    'lib.core.bundle.js': 'libCore',
    'lib.optional.bundle.js': 'libOptional',
    'codemirror.bundle.js': 'codemirror',
});

export const VENDOR_SOURCE_FILES = Object.freeze({
    libCore: 'lib-bundle-core.js',
    libOptional: 'lib-bundle-optional.js',
    codemirror: 'lib-bundle-codemirror.js',
});

const WORKER_FILE_SET = new Set([
    'scripts/extensions/tts/kokoro-worker.js',
]);

const EXTERNAL_SCHEME_RE = /^(?:[a-z][a-z0-9+.-]+:|\/\/)/i;
const HTML_SCRIPT_TAG_RE = /<script\b([^>]*)>/gi;
const HTML_MODULE_TYPE_ATTR_RE = /\btype\s*=\s*(?:"module"|'module'|module\b)/i;
const HTML_SRC_ATTR_RE = /\bsrc\s*=\s*(["'])([^"']+)\1/i;

/**
 * Returns true if `specifier` is a protocol-relative URL or has a URI scheme of 2+ characters
 * (excluding single-letter Windows drive prefixes like `D:\...` or `C:/...`).
 * @param {string} specifier
 * @returns {boolean}
 */
export function isExternalImportSpecifier(specifier) {
    return typeof specifier === 'string' && EXTERNAL_SCHEME_RE.test(specifier);
}

/**
 * Normalizes a path to POSIX forward-slash separators.
 * @param {string} filePath
 * @returns {string}
 */
export function toPosixPath(filePath) {
    return filePath.replace(/\\/g, '/');
}

/**
 * Strips query string and hash fragment from an ESM specifier.
 * @param {string} specifier
 * @returns {string}
 */
export function stripSpecifierQueryAndHash(specifier) {
    const queryIdx = specifier.indexOf('?');
    const hashIdx = specifier.indexOf('#');
    let end = specifier.length;
    if (queryIdx !== -1 && queryIdx < end) end = queryIdx;
    if (hashIdx !== -1 && hashIdx < end) end = hashIdx;
    return specifier.slice(0, end);
}

/**
 * Returns true if a POSIX path relative to `public/` should be excluded from bundling and immutable hashing.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isExcludedPublicRelativePath(relPath) {
    const normalized = toPosixPath(relPath).replace(/^\/+/, '');
    if (!normalized) return true;
    if (normalized === 'css/user.css') return true;
    if (normalized === 'scripts/extensions/third-party' || normalized.startsWith('scripts/extensions/third-party/')) {
        return true;
    }
    const segments = normalized.split('/');
    if (segments.some(seg => seg.startsWith('.'))) {
        return true;
    }
    const base = segments[segments.length - 1];
    if (base.endsWith('.tmp') || base.endsWith('.swp') || base.endsWith('~')) {
        return true;
    }
    return false;
}

/**
 * Returns true if a POSIX path relative to `public/` is a Web Worker entry script.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isWorkerRelativePath(relPath) {
    const normalized = toPosixPath(relPath).replace(/^\/+/, '');
    return normalized.startsWith('scripts/workers/') || WORKER_FILE_SET.has(normalized);
}

/**
 * Checks whether an import specifier targets one of the three Webpack vendor bundles.
 * @param {string} fromFile
 * @param {string} specifier
 * @param {string} publicDir
 * @returns {'libCore' | 'libOptional' | 'codemirror' | null}
 */
export function matchVendorBundleKey(fromFile, specifier, publicDir) {
    if (typeof specifier !== 'string' || specifier.length === 0 || isExternalImportSpecifier(specifier)) {
        return null;
    }
    const clean = stripSpecifierQueryAndHash(specifier);
    let candidate = null;
    if (clean.startsWith('/')) {
        candidate = path.resolve(publicDir, clean.slice(1));
    } else if (clean.startsWith('./') || clean.startsWith('../')) {
        candidate = path.resolve(path.dirname(fromFile), clean);
    } else {
        return null;
    }
    const rel = toPosixPath(path.relative(publicDir, candidate));
    return Object.hasOwn(VENDOR_BUNDLE_KEYS, rel) ? VENDOR_BUNDLE_KEYS[rel] : null;
}

/**
 * Resolves a local built-in ESM specifier to an absolute path inside `publicDir`, or `null`
 * if external, vendor, worker, third-party, or missing.
 * @param {string} fromFile
 * @param {string} specifier
 * @param {string} publicDir
 * @returns {string | null}
 */
export function resolveLocalModulePath(fromFile, specifier, publicDir) {
    if (typeof specifier !== 'string' || specifier.length === 0 || isExternalImportSpecifier(specifier)) {
        return null;
    }
    if (matchVendorBundleKey(fromFile, specifier, publicDir)) {
        return null;
    }
    const clean = stripSpecifierQueryAndHash(specifier);
    let candidate = null;
    if (clean.startsWith('/')) {
        candidate = path.resolve(publicDir, clean.slice(1));
    } else if (clean.startsWith('./') || clean.startsWith('../')) {
        candidate = path.resolve(path.dirname(fromFile), clean);
    } else {
        return null;
    }

    const rel = toPosixPath(path.relative(publicDir, candidate));
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
        return null;
    }
    if (!rel.endsWith('.js') && !rel.endsWith('.mjs')) {
        return null;
    }
    if (isExcludedPublicRelativePath(rel) || isWorkerRelativePath(rel)) {
        return null;
    }
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
        return null;
    }
    const realPublicDir = fs.realpathSync(publicDir);
    const realCandidate = fs.realpathSync(candidate);
    const realRel = toPosixPath(path.relative(realPublicDir, realCandidate));
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
        return null;
    }
    return candidate;
}

/**
 * Collects bound identifier names from an ESTree binding pattern.
 * @param {any} pattern
 * @param {Set<string>} target
 */
function collectPatternNames(pattern, target) {
    if (!pattern || typeof pattern !== 'object') {
        return;
    }
    switch (pattern.type) {
        case 'Identifier':
            if (typeof pattern.name === 'string' && pattern.name.length > 0) {
                target.add(pattern.name);
            }
            break;
        case 'AssignmentPattern':
            collectPatternNames(pattern.left, target);
            break;
        case 'RestElement':
            collectPatternNames(pattern.argument, target);
            break;
        case 'ArrayPattern':
            for (const element of pattern.elements || []) {
                collectPatternNames(element, target);
            }
            break;
        case 'ObjectPattern':
            for (const prop of pattern.properties || []) {
                if (prop.type === 'RestElement') {
                    collectPatternNames(prop.argument, target);
                } else {
                    collectPatternNames(prop.value, target);
                }
            }
            break;
        default:
            break;
    }
}

/**
 * Reads the exported identifier name from an ExportSpecifier's `exported` node.
 * @param {any} node
 * @returns {string | null}
 */
function readExportedName(node) {
    if (!node || typeof node !== 'object') {
        return null;
    }
    if (node.type === 'Identifier') {
        return node.name;
    }
    if (node.type === 'Literal' && typeof node.value === 'string') {
        return node.value;
    }
    return null;
}

/**
 * Reads a static string specifier from a Literal or expression-free TemplateLiteral.
 * @param {any} node
 * @returns {string | null}
 */
function readStaticStringNode(node) {
    if (!node || typeof node !== 'object') {
        return null;
    }
    if (node.type === 'Literal' && typeof node.value === 'string') {
        return node.value;
    }
    if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
        return node.quasis[0]?.value?.cooked ?? null;
    }
    return null;
}

/**
 * Returns true if the ESTree subtree contains an `import.meta.url` expression.
 * @param {any} node
 * @returns {boolean}
 */
function subtreeContainsImportMetaUrl(node) {
    if (!node || typeof node !== 'object') {
        return false;
    }
    if (Array.isArray(node)) {
        return node.some(item => subtreeContainsImportMetaUrl(item));
    }
    if (node.type === 'MemberExpression'
        && node.object?.type === 'MetaProperty'
        && node.object.meta?.name === 'import'
        && node.object.property?.name === 'meta') {
        if (!node.computed && node.property?.type === 'Identifier' && node.property.name === 'url') {
            return true;
        }
        if (node.computed && node.property?.type === 'Literal' && node.property.value === 'url') {
            return true;
        }
    }
    for (const [key, value] of Object.entries(node)) {
        if (key === 'loc' || key === 'range' || key === 'start' || key === 'end') {
            continue;
        }
        if (value && typeof value === 'object' && subtreeContainsImportMetaUrl(value)) {
            return true;
        }
    }
    return false;
}

/**
 * Returns true if the ESTree program contains any `new URL(..., import.meta.url)` expression.
 * @param {any} ast
 * @returns {boolean}
 */
export function hasNewUrlImportMetaUrl(ast) {
    let found = false;
    const visit = (node) => {
        if (found || !node || typeof node !== 'object') {
            return;
        }
        if (Array.isArray(node)) {
            for (const item of node) {
                visit(item);
                if (found) return;
            }
            return;
        }
        if (node.type === 'NewExpression'
            && node.callee?.type === 'Identifier'
            && node.callee.name === 'URL'
            && Array.isArray(node.arguments)
            && node.arguments.some(arg => subtreeContainsImportMetaUrl(arg))) {
            found = true;
            return;
        }
        for (const [key, value] of Object.entries(node)) {
            if (key === 'loc' || key === 'range' || key === 'start' || key === 'end') {
                continue;
            }
            if (value && typeof value === 'object') {
                visit(value);
                if (found) return;
            }
        }
    };
    visit(ast);
    return found;
}

/**
 * Scans an ES module using Rollup's `parseAst` to extract its direct exports,
 * re-exports, static/dynamic imports, and `new URL(..., import.meta.url)` usage.
 * @param {string} filePath
 * @param {{ parseAst: (code: string) => any }} options
 * @returns {{
 *   named: string[],
 *   hasDefault: boolean,
 *   starExports: string[],
 *   staticImports: string[],
 *   dynamicImports: string[],
 *   hasImportMetaUrl: boolean,
 * }}
 */
export function scanModuleExports(filePath, { parseAst }) {
    const source = fs.readFileSync(filePath, 'utf8');
    let ast;
    try {
        ast = parseAst(source);
    } catch (error) {
        throw new Error(`Failed to parse module ${filePath}: ${error?.message || String(error)}`, { cause: error });
    }

    const namedSet = new Set();
    const starExportsSet = new Set();
    const staticImportsSet = new Set();
    const dynamicImportsSet = new Set();
    let hasDefault = false;

    const recordExportName = (name) => {
        if (!name) return;
        if (name === 'default') {
            hasDefault = true;
        } else {
            namedSet.add(name);
        }
    };

    for (const stmt of ast.body || []) {
        if (stmt.type === 'ImportDeclaration') {
            if (typeof stmt.source?.value === 'string') {
                staticImportsSet.add(stmt.source.value);
            }
        } else if (stmt.type === 'ExportDefaultDeclaration') {
            hasDefault = true;
        } else if (stmt.type === 'ExportAllDeclaration') {
            const spec = stmt.source?.value;
            if (typeof spec === 'string') {
                staticImportsSet.add(spec);
                if (stmt.exported) {
                    recordExportName(readExportedName(stmt.exported));
                } else {
                    starExportsSet.add(spec);
                }
            }
        } else if (stmt.type === 'ExportNamedDeclaration') {
            if (typeof stmt.source?.value === 'string') {
                staticImportsSet.add(stmt.source.value);
            }
            if (stmt.declaration) {
                const decl = stmt.declaration;
                if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id?.name) {
                    recordExportName(decl.id.name);
                } else if (decl.type === 'VariableDeclaration') {
                    for (const declarator of decl.declarations || []) {
                        const vars = new Set();
                        collectPatternNames(declarator.id, vars);
                        for (const varName of vars) {
                            recordExportName(varName);
                        }
                    }
                }
            }
            for (const specifier of stmt.specifiers || []) {
                recordExportName(readExportedName(specifier.exported));
            }
        }
    }

    const walkDynamicImports = (node) => {
        if (!node || typeof node !== 'object') {
            return;
        }
        if (Array.isArray(node)) {
            for (const item of node) {
                walkDynamicImports(item);
            }
            return;
        }
        if (node.type === 'ImportExpression') {
            const spec = readStaticStringNode(node.source);
            if (spec) {
                dynamicImportsSet.add(spec);
            }
        }
        for (const [key, value] of Object.entries(node)) {
            if (key === 'loc' || key === 'range' || key === 'start' || key === 'end') {
                continue;
            }
            if (value && typeof value === 'object') {
                walkDynamicImports(value);
            }
        }
    };
    walkDynamicImports(ast);

    return {
        named: [...namedSet].sort(),
        hasDefault,
        starExports: [...starExportsSet],
        staticImports: [...staticImportsSet],
        dynamicImports: [...dynamicImportsSet],
        hasImportMetaUrl: hasNewUrlImportMetaUrl(ast),
    };
}

/**
 * Recursively resolves all exported binding names for `filePath` following
 * ECMAScript `GetExportedNames` semantics (excluding `default` from `export *`
 * and omitting names made ambiguous by conflicting `export *` targets).
 * @param {string} filePath
 * @param {Map<string, ReturnType<typeof scanModuleExports>>} exportsByModule
 * @param {{ resolveDependency: (fromFile: string, specifier: string) => string | null }} options
 * @returns {{ named: string[], hasDefault: boolean }}
 */
export function resolveExportedNames(filePath, exportsByModule, { resolveDependency }) {
    const collect = (modPath, visited) => {
        /** @type {Map<string, string | null>} */
        const originByName = new Map();
        const info = exportsByModule.get(modPath);
        if (!info || visited.has(modPath)) {
            return { originByName, hasDefault: Boolean(info?.hasDefault) };
        }
        visited.add(modPath);

        for (const name of info.named) {
            originByName.set(name, modPath);
        }

        /** @type {Map<string, Set<string>>} */
        const starCandidates = new Map();
        for (const spec of info.starExports) {
            const target = resolveDependency(modPath, spec);
            if (!target || visited.has(target)) {
                continue;
            }
            const sub = collect(target, new Set(visited));
            for (const [name, origin] of sub.originByName) {
                if (name === 'default' || originByName.has(name)) {
                    continue;
                }
                let origins = starCandidates.get(name);
                if (!origins) {
                    origins = new Set();
                    starCandidates.set(name, origins);
                }
                origins.add(origin || target);
            }
        }

        for (const [name, origins] of starCandidates) {
            if (origins.size === 1) {
                const [onlyOrigin] = origins;
                originByName.set(name, onlyOrigin);
            }
        }

        return { originByName, hasDefault: info.hasDefault };
    };

    const { originByName, hasDefault } = collect(filePath, new Set());
    return {
        named: [...originByName.keys()].sort(),
        hasDefault,
    };
}

/**
 * Discovers built-in extensions under `publicDir/scripts/extensions/` (excluding `third-party`).
 * @param {string} publicDir
 * @returns {Array<{ name: string, entryPath: string, relEntryPath: string }>}
 */
function discoverBuiltinExtensions(publicDir) {
    const extensionsDir = path.join(publicDir, 'scripts', 'extensions');
    if (!fs.existsSync(extensionsDir)) {
        return [];
    }
    const entries = [];
    for (const dirent of fs.readdirSync(extensionsDir, { withFileTypes: true })) {
        if (!dirent.isDirectory() || dirent.name === 'third-party' || dirent.name.startsWith('.')) {
            continue;
        }
        const manifestPath = path.join(extensionsDir, dirent.name, 'manifest.json');
        if (!fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile()) {
            continue;
        }
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        if (typeof manifest?.js !== 'string' || manifest.js.trim().length === 0) {
            continue;
        }
        const entryPath = path.resolve(extensionsDir, dirent.name, manifest.js.trim());
        const relRaw = path.relative(publicDir, entryPath);
        const relEntryPath = toPosixPath(relRaw);
        if (relEntryPath.startsWith('..') || path.isAbsolute(relRaw) || !fs.existsSync(entryPath) || !fs.statSync(entryPath).isFile()) {
            throw new Error(`Built-in extension "${dirent.name}" references missing JS entry: ${manifest.js}`);
        }
        entries.push({ name: dirent.name, entryPath, relEntryPath });
    }
    return entries.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Discovers built-in login page ESM entry scripts from `publicDir/login.html`
 * (plus `scripts/login.js` when present), excluding `faviconThemePath` which is
 * emitted under its dedicated `bundles.faviconTheme` slot.
 * @param {string} publicDir
 * @param {string | null} faviconThemePath
 * @returns {string[]}
 */
function discoverLoginEntryPaths(publicDir, faviconThemePath) {
    /** @type {Set<string>} */
    const entries = new Set();
    const loginHtmlPath = path.join(publicDir, 'login.html');
    if (fs.existsSync(loginHtmlPath) && fs.statSync(loginHtmlPath).isFile()) {
        const html = fs.readFileSync(loginHtmlPath, 'utf8');
        for (const match of html.matchAll(HTML_SCRIPT_TAG_RE)) {
            const attrs = match[1] || '';
            if (!HTML_MODULE_TYPE_ATTR_RE.test(attrs)) {
                continue;
            }
            const srcMatch = HTML_SRC_ATTR_RE.exec(attrs);
            if (!srcMatch) {
                continue;
            }
            const rawSrc = srcMatch[2].trim();
            if (!rawSrc || isExternalImportSpecifier(rawSrc)) {
                continue;
            }
            const normalizedSpec = (rawSrc.startsWith('/') || rawSrc.startsWith('./') || rawSrc.startsWith('../'))
                ? rawSrc
                : `./${rawSrc}`;
            const resolved = resolveLocalModulePath(loginHtmlPath, normalizedSpec, publicDir);
            if (resolved && resolved !== faviconThemePath) {
                entries.add(resolved);
            }
        }
    }

    const defaultLoginScript = path.resolve(publicDir, 'scripts', 'login.js');
    if (defaultLoginScript !== faviconThemePath && fs.existsSync(defaultLoginScript) && fs.statSync(defaultLoginScript).isFile()) {
        entries.add(defaultLoginScript);
    }

    return [...entries].sort((a, b) => (
        toPosixPath(path.relative(publicDir, a)).localeCompare(toPosixPath(path.relative(publicDir, b)))
    ));
}

/**
 * Recursively collects all non-ignored files relative to `rootDir`.
 * @param {string} rootDir
 * @param {string} currentDir
 * @param {string[]} out
 */
function collectPublicFiles(rootDir, currentDir, out) {
    for (const dirent of fs.readdirSync(currentDir, { withFileTypes: true })) {
        const absPath = path.join(currentDir, dirent.name);
        const relPath = toPosixPath(path.relative(rootDir, absPath));
        if (isExcludedPublicRelativePath(relPath)) {
            continue;
        }
        if (dirent.isDirectory()) {
            collectPublicFiles(rootDir, absPath, out);
        } else if (dirent.isFile()) {
            out.push(relPath);
        }
    }
}

/**
 * Computes a deterministic 12-char SHA-256 hash covering all shippable built-in
 * non-JS static files under `public/` plus any unbundled built-in JS fallback files.
 * @param {{ publicDir: string, bundledModules?: Set<string> }} options
 * @returns {string}
 */
export function computeStaticTreeHash({ publicDir, bundledModules = new Set() }) {
    const resolvedPublicDir = path.resolve(publicDir);
    const bundledRelPaths = new Set(
        [...bundledModules].map(absPath => toPosixPath(path.relative(resolvedPublicDir, absPath))),
    );
    const excludedBundleEntries = new Set([
        'init.js',
        'scripts/favicon-theme.js',
        ...Object.values(VENDOR_SOURCE_FILES),
        ...Object.keys(VENDOR_BUNDLE_KEYS),
    ]);

    const allFiles = [];
    collectPublicFiles(resolvedPublicDir, resolvedPublicDir, allFiles);
    allFiles.sort();

    const hash = crypto.createHash('sha256');
    for (const relPath of allFiles) {
        const isJs = relPath.endsWith('.js') || relPath.endsWith('.mjs');
        if (isJs && (bundledRelPaths.has(relPath) || excludedBundleEntries.has(relPath))) {
            continue;
        }
        const content = fs.readFileSync(path.join(resolvedPublicDir, relPath));
        hash.update(`${relPath}\0${content.length}\0`);
        hash.update(content);
    }

    return hash.digest('hex').slice(0, 12);
}

/**
 * Walks the built-in frontend static and dynamic ESM module graphs starting from the
 * core boot chain and all built-in extensions.
 * @param {{ publicDir: string, parseAst: (code: string) => any }} options
 */
export function buildFrontendGraph({ publicDir, parseAst }) {
    const resolvedPublicDir = path.resolve(publicDir);
    /** @type {Map<string, ReturnType<typeof scanModuleExports>>} */
    const rawExportsByModule = new Map();

    const ensureScanned = (filePath) => {
        let info = rawExportsByModule.get(filePath);
        if (!info) {
            info = scanModuleExports(filePath, { parseAst });
            rawExportsByModule.set(filePath, info);
        }
        return info;
    };

    const resolveDependency = (fromFile, specifier) => resolveLocalModulePath(fromFile, specifier, resolvedPublicDir);

    // 1. Resolve core boot chain and built-in extension entries
    const coreBootPaths = [];
    for (const rel of CORE_BOOT_CHAIN) {
        const abs = path.resolve(resolvedPublicDir, rel);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
            coreBootPaths.push(abs);
        } else {
            throw new Error(`Missing core boot module: ${rel} (expected at ${abs})`);
        }
    }
    const coreBootSet = new Set(coreBootPaths);
    const extensionEntries = discoverBuiltinExtensions(resolvedPublicDir);
    const extensionEntrySet = new Set(extensionEntries.map(ext => ext.entryPath));

    // 2. Standalone favicon-theme and login page static graphs (must never pull in core or extensions)
    const rawFaviconPath = path.resolve(resolvedPublicDir, 'scripts', 'favicon-theme.js');
    const faviconThemePath = (fs.existsSync(rawFaviconPath) && fs.statSync(rawFaviconPath).isFile())
        ? rawFaviconPath
        : null;
    /** @type {Set<string>} */
    const faviconModules = new Set();
    const visitFavicon = (modPath) => {
        if (faviconModules.has(modPath)) return;
        if (coreBootSet.has(modPath) || extensionEntrySet.has(modPath)) {
            const rel = toPosixPath(path.relative(resolvedPublicDir, modPath));
            throw new Error(`scripts/favicon-theme.js dependency chain must not import core or extension entry module ${rel}.`);
        }
        faviconModules.add(modPath);
        const info = ensureScanned(modPath);
        for (const spec of info.staticImports) {
            const dep = resolveDependency(modPath, spec);
            if (dep) visitFavicon(dep);
        }
    };
    if (faviconThemePath) {
        visitFavicon(faviconThemePath);
    }

    const loginEntryPaths = discoverLoginEntryPaths(resolvedPublicDir, faviconThemePath);
    const loginEntrySet = new Set(loginEntryPaths);
    /** @type {Set<string>} */
    const loginStaticModules = new Set();
    const visitLoginStatic = (modPath) => {
        if (loginStaticModules.has(modPath) || faviconModules.has(modPath)) return;
        if (coreBootSet.has(modPath) || extensionEntrySet.has(modPath)) {
            const rel = toPosixPath(path.relative(resolvedPublicDir, modPath));
            throw new Error(`Login page dependency chain must not import core or extension entry module ${rel}.`);
        }
        loginStaticModules.add(modPath);
        const info = ensureScanned(modPath);
        for (const spec of info.staticImports) {
            const dep = resolveDependency(modPath, spec);
            if (dep) visitLoginStatic(dep);
        }
    };
    for (const entryPath of loginEntryPaths) {
        visitLoginStatic(entryPath);
    }

    /** @type {Set<string>} */
    const loginSharedModules = new Set();
    const markLoginShared = (modPath) => {
        if (!loginStaticModules.has(modPath) || loginSharedModules.has(modPath)) {
            return;
        }
        if (loginEntrySet.has(modPath)) {
            const rel = toPosixPath(path.relative(resolvedPublicDir, modPath));
            throw new Error(`${rel} must remain standalone for the login page and not be imported by app.core or extensions.`);
        }
        loginSharedModules.add(modPath);
        const info = ensureScanned(modPath);
        for (const spec of info.staticImports) {
            const dep = resolveDependency(modPath, spec);
            if (dep && loginStaticModules.has(dep)) {
                markLoginShared(dep);
            }
        }
    };

    // 3. Core static graph (exact original boot order, stopping at isolated login/favicon modules)
    /** @type {Set<string>} */
    const coreModules = new Set();
    const visitCore = (modPath) => {
        if (faviconThemePath && modPath === faviconThemePath) {
            throw new Error('scripts/favicon-theme.js must remain standalone and not be statically imported by app.core.');
        }
        if (faviconModules.has(modPath)) {
            const rel = toPosixPath(path.relative(resolvedPublicDir, modPath));
            throw new Error(`Favicon module ${rel} must remain standalone and not be statically imported by app.core.`);
        }
        if (loginStaticModules.has(modPath)) {
            markLoginShared(modPath);
            return;
        }
        if (coreModules.has(modPath)) return;
        coreModules.add(modPath);
        const info = ensureScanned(modPath);
        for (const spec of info.staticImports) {
            const dep = resolveDependency(modPath, spec);
            if (dep) visitCore(dep);
        }
    };
    for (const bootPath of coreBootPaths) {
        visitCore(bootPath);
    }

    // 4. Built-in extension static graphs (stopping at coreModules and isolated login/favicon modules)
    /** @type {Record<string, Set<string>>} */
    const extensionModulesByName = {};
    /** @type {Map<string, Set<string>>} */
    const staticExtensionOwners = new Map();

    for (const ext of extensionEntries) {
        /** @type {Set<string>} */
        const extSet = new Set();
        const visitExt = (modPath) => {
            if (faviconModules.has(modPath)) {
                const rel = toPosixPath(path.relative(resolvedPublicDir, modPath));
                throw new Error(`Favicon module ${rel} must remain standalone and not be imported by extension "${ext.name}".`);
            }
            if (loginStaticModules.has(modPath)) {
                markLoginShared(modPath);
                return;
            }
            if (coreModules.has(modPath) || extSet.has(modPath)) return;
            extSet.add(modPath);
            let owners = staticExtensionOwners.get(modPath);
            if (!owners) {
                owners = new Set();
                staticExtensionOwners.set(modPath, owners);
            }
            owners.add(ext.name);
            const info = ensureScanned(modPath);
            for (const spec of info.staticImports) {
                const dep = resolveDependency(modPath, spec);
                if (dep) visitExt(dep);
            }
        };
        visitExt(ext.entryPath);
        extensionModulesByName[ext.name] = extSet;
    }

    /** @type {Set<string>} */
    const sharedExtensionModules = new Set();
    for (const [modPath, owners] of staticExtensionOwners) {
        if (owners.size > 1) {
            sharedExtensionModules.add(modPath);
        }
    }

    // 5. Dynamic import targets reachable from core, extensions, or login/favicon scripts
    /** @type {Map<string, Set<string>>} */
    const lazyEntryModules = new Map();
    /** @type {Map<string, Set<string>>} */
    const lazyModules = new Map();
    const recordLazyOwner = (map, modPath, ownerTag) => {
        let owners = map.get(modPath);
        if (!owners) {
            owners = new Set();
            map.set(modPath, owners);
        }
        const hadOwner = owners.has(ownerTag);
        owners.add(ownerTag);
        return hadOwner;
    };
    const visitLazy = (modPath, ownerTag, isDirectTarget = false) => {
        if (coreModules.has(modPath) || staticExtensionOwners.has(modPath)) {
            if (ownerTag === 'login') {
                const rel = toPosixPath(path.relative(resolvedPublicDir, modPath));
                throw new Error(`Login page dynamic dependency chain must not import core or extension module ${rel}.`);
            }
            return;
        }
        if (faviconModules.has(modPath)) {
            return;
        }
        if (loginStaticModules.has(modPath)) {
            if (ownerTag !== 'login') {
                markLoginShared(modPath);
            }
            return;
        }
        if (isDirectTarget) {
            recordLazyOwner(lazyEntryModules, modPath, ownerTag);
        }
        const hadOwner = recordLazyOwner(lazyModules, modPath, ownerTag);
        if (hadOwner) {
            return;
        }
        const info = ensureScanned(modPath);
        for (const spec of info.staticImports) {
            const dep = resolveDependency(modPath, spec);
            if (dep) visitLazy(dep, ownerTag, false);
        }
        for (const spec of info.dynamicImports) {
            const dep = resolveDependency(modPath, spec);
            if (dep) visitLazy(dep, ownerTag, true);
        }
    };

    for (const modPath of coreModules) {
        const info = ensureScanned(modPath);
        for (const spec of info.dynamicImports) {
            const dep = resolveDependency(modPath, spec);
            if (dep) visitLazy(dep, 'core', true);
        }
    }
    for (const ext of extensionEntries) {
        for (const modPath of extensionModulesByName[ext.name]) {
            const info = ensureScanned(modPath);
            for (const spec of info.dynamicImports) {
                const dep = resolveDependency(modPath, spec);
                if (dep) visitLazy(dep, ext.name, true);
            }
        }
    }
    for (const modPath of [...faviconModules, ...loginStaticModules]) {
        const info = ensureScanned(modPath);
        for (const spec of info.dynamicImports) {
            const dep = resolveDependency(modPath, spec);
            if (dep) visitLazy(dep, 'login', true);
        }
    }

    /** @type {Set<string>} */
    const loginExclusiveModules = new Set(
        [...loginStaticModules].filter(modPath => !loginSharedModules.has(modPath)),
    );

    // 6. Resolve recursive export lists (ECMAScript GetExportedNames)
    /** @type {Map<string, any>} */
    const exportsByModule = new Map();
    for (const [modPath, rawInfo] of rawExportsByModule) {
        const resolved = resolveExportedNames(modPath, rawExportsByModule, { resolveDependency });
        exportsByModule.set(modPath, {
            ...rawInfo,
            named: resolved.named,
            hasDefault: resolved.hasDefault,
        });
    }

    // 7. Compute staticTreeHash over non-bundled built-in static files
    const bundledModules = new Set([
        ...coreModules,
        ...sharedExtensionModules,
        ...lazyModules.keys(),
        ...faviconModules,
        ...loginSharedModules,
        ...loginExclusiveModules,
    ]);
    for (const extSet of Object.values(extensionModulesByName)) {
        for (const modPath of extSet) {
            bundledModules.add(modPath);
        }
    }

    const staticTreeHash = computeStaticTreeHash({ publicDir: resolvedPublicDir, bundledModules });

    return {
        publicDir: resolvedPublicDir,
        coreBootPaths,
        coreModules,
        extensionEntries,
        extensionModulesByName,
        sharedExtensionModules,
        staticExtensionOwners,
        lazyEntryModules,
        lazyModules,
        exportsByModule,
        faviconThemePath,
        faviconModules,
        loginEntryPaths,
        loginSharedModules,
        loginExclusiveModules,
        staticTreeHash,
    };
}
