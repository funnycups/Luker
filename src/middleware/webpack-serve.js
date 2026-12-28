import fs from 'node:fs';
import path from 'node:path';
import isDocker from 'is-docker';
import { serverDirectory } from '../server-directory.js';
import { getConfigValue } from '../util.js';
import { LEGACY_VENDOR_FILES, validateBundleOutputDir } from '../frontend-bundles/prebuilt.js';
import { isExcludedPublicRelativePath, toPosixPath } from '../frontend-bundles/scanner.js';
import { synthesizeFacadeSource } from '../frontend-bundles/facades.js';
import { renderBundledIndexHtml } from '../frontend-bundles/index-html-renderer.js';

/** @type {Promise<typeof import('../frontend-bundles/index.js')> | null} */
let frontendBuilderModulePromise = null;

async function loadRunFrontendBuild() {
    if (!frontendBuilderModulePromise) {
        frontendBuilderModulePromise = import('../frontend-bundles/index.js').catch((error) => {
            frontendBuilderModulePromise = null;
            throw error;
        });
    }
    const mod = await frontendBuilderModulePromise;
    return mod.runFrontendBuild;
}

const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const REVALIDATE_CACHE_CONTROL = 'public, no-cache';
const INDEX_CACHE_CONTROL = 'private, no-cache';
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';
const LEGACY_VENDOR_FILE_SET = new Set(LEGACY_VENDOR_FILES);

/**
 * Checks whether a candidate filename is a safe flat basename with no path separators.
 * @param {string} name
 * @returns {boolean}
 */
function isFlatBasename(name) {
    return typeof name === 'string'
        && name.length > 0
        && !name.includes('/')
        && !name.includes('\\')
        && !CONTROL_CHAR_RE.test(name)
        && name !== '.'
        && name !== '..'
        && path.basename(name) === name;
}

/**
 * Decodes a percent-encoded URL segment sequence once and rejects control characters,
 * backslashes, empty segments, `.`, and `..`.
 * @param {string} rawRelative
 * @returns {string | null}
 */
function decodeSafeRelativePath(rawRelative) {
    if (typeof rawRelative !== 'string' || rawRelative.length === 0) {
        return null;
    }
    let decoded;
    try {
        decoded = decodeURIComponent(rawRelative);
    } catch {
        return null;
    }
    if (!decoded || decoded.includes('\\') || CONTROL_CHAR_RE.test(decoded)) {
        return null;
    }
    const segments = decoded.split('/');
    if (segments.some(seg => seg === '' || seg === '.' || seg === '..')) {
        return null;
    }
    return decoded;
}

/**
 * Decodes a request pathname once and normalizes POSIX slashes and dot segments
 * to match downstream static-file resolution. Returns `null` on malformed
 * percent-encoding, backslashes, or control characters (including NUL).
 * @param {string} rawPath
 * @returns {string | null}
 */
function normalizeRequestPathname(rawPath) {
    if (typeof rawPath !== 'string' || rawPath.length === 0) {
        return null;
    }
    let decoded;
    try {
        decoded = decodeURIComponent(rawPath);
    } catch {
        return null;
    }
    if (decoded.includes('\\') || CONTROL_CHAR_RE.test(decoded)) {
        return null;
    }
    const prefixed = decoded.startsWith('/') ? decoded : `/${decoded}`;
    return path.posix.normalize(prefixed.replace(/\/{2,}/g, '/'));
}

/**
 * Returns true if a canonical POSIX relative path under `public/` is strictly excluded
 * from immutable `/_v/<treeHash>/` serving.
 * @param {string} relPath
 * @returns {boolean}
 */
function isForbiddenImmutableStaticPath(relPath) {
    const lower = relPath.toLowerCase();
    return isExcludedPublicRelativePath(lower);
}

/**
 * Evaluates an HTTP `If-None-Match` header against a strong or weak ETag per RFC 9110.
 * @param {import('express').Request} req
 * @param {string} etag
 * @returns {boolean}
 */
function matchesIfNoneMatch(req, etag) {
    const header = req.headers?.['if-none-match'];
    if (typeof header !== 'string' || header.trim().length === 0) {
        return false;
    }
    const stripWeak = (value) => value.trim().replace(/^W\//i, '');
    const target = stripWeak(etag);
    return header.split(',').some((candidate) => {
        const trimmed = candidate.trim();
        return trimmed === '*' || stripWeak(trimmed) === target;
    });
}

/**
 * Sends a text/javascript ESM module response with ETag revalidation support.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {string} source
 * @param {string} cacheControl
 * @param {string | null} etag
 */
function sendModuleResponse(req, res, source, cacheControl, etag = null) {
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    res.setHeader('Cache-Control', cacheControl);
    if (etag) {
        res.setHeader('ETag', etag);
        if (matchesIfNoneMatch(req, etag)) {
            res.status(304).end();
            return;
        }
    }
    if (req.method === 'HEAD') {
        res.status(200).end();
        return;
    }
    res.status(200).send(source);
}

/**
 * Validates an explicitly configured pre-built frontend bundle directory using the shared
 * manifest validator. Throws immediately when an explicit directory is missing or invalid.
 * @param {string | null | undefined} rawDir
 * @returns {{ outputDir: string, manifest: object, isPrebuilt: true } | null}
 */
function resolvePrebuiltBundleState(rawDir) {
    if (rawDir === undefined || rawDir === null) {
        return null;
    }
    if (typeof rawDir !== 'string') {
        throw new TypeError(`Expected prebuiltBundleDir to be a string, received ${typeof rawDir}.`);
    }
    const trimmed = rawDir.trim();
    if (!trimmed) {
        return null;
    }
    const validation = validateBundleOutputDir(trimmed);
    if (!validation.valid) {
        throw new Error(`Invalid pre-built frontend bundles directory "${trimmed}": ${validation.error}`);
    }
    return {
        outputDir: path.resolve(trimmed),
        manifest: validation.manifest,
        isPrebuilt: true,
    };
}

/**
 * Creates the frontend bundle serving middleware, virtual thin ESM facade routes,
 * immutable static tree prefix `/_v/:treeHash/*`, `index.html` renderer, and dev watcher.
 * @param {object} [options]
 * @param {string} [options.publicDir]
 * @param {string | null} [options.prebuiltBundleDir]
 * @param {() => boolean} [options.isBundlingEnabled]
 * @param {typeof import('../frontend-bundles/index.js').runFrontendBuild} [options.buildFrontend]
 * @param {boolean} [options.enableWatcher=true]
 * @param {() => boolean} [options.isDockerRuntime]
 */
export default function getWebpackServeMiddleware(options = {}) {
    const resolvedPublicDir = path.resolve(options.publicDir ?? path.join(serverDirectory, 'public'));
    // Latch config-backed bundling mode at middleware creation so toggling
    // performance.bundleFrontend at runtime cannot flip GET / into an
    // uninitialized bundled branch (HTTP 503) before a restart.
    let isBundlingEnabled;
    if (typeof options.isBundlingEnabled === 'function') {
        isBundlingEnabled = options.isBundlingEnabled;
    } else {
        const latchedBundlingEnabled = Boolean(getConfigValue('performance.bundleFrontend', true, 'boolean'));
        isBundlingEnabled = () => latchedBundlingEnabled;
    }
    const buildFrontend = options.buildFrontend
        ?? (async (buildOptions) => {
            const runFrontendBuild = await loadRunFrontendBuild();
            return runFrontendBuild(buildOptions);
        });
    const enableWatcher = options.enableWatcher ?? true;
    const isDockerRuntime = typeof options.isDockerRuntime === 'function' ? options.isDockerRuntime : isDocker;

    const initialPrebuiltDir = options.prebuiltBundleDir === undefined
        ? process.env.LUKER_PREBUILT_BUNDLES_DIR
        : options.prebuiltBundleDir;

    /** @type {{ outputDir: string, manifest: object, isPrebuilt: boolean } | null} */
    let activeState = null;
    /** @type {Set<string>} */
    let allowedAssetFiles = new Set();
    /** @type {Map<string, object>} */
    let lowercaseFacadeMap = new Map();
    /** @type {string | null} */
    let legacyVendorOutputDir = null;
    /** @type {any} */
    let rollupCache = null;
    /** @type {import('node:fs').FSWatcher | null} */
    let watcher = null;
    let isDirty = false;
    let dirtyGeneration = 0;
    /** @type {Promise<void> | null} */
    let rebuildPromise = null;
    /** @type {{ manifest: object, mtimeMs: number, size: number, html: string, etag: string } | null} */
    let cachedRenderedIndex = null;

    /**
     * Updates the active bundle state and refreshes its flat asset allowlist.
     * @param {{ outputDir: string, manifest: object, isPrebuilt: boolean }} nextState
     */
    function setActiveState(nextState) {
        activeState = nextState;
        allowedAssetFiles = new Set(Array.isArray(nextState.manifest.files) ? nextState.manifest.files : []);
        lowercaseFacadeMap = new Map();
        if (CASE_INSENSITIVE_FS && nextState.manifest.facades && typeof nextState.manifest.facades === 'object') {
            for (const [origPath, facadeEntry] of Object.entries(nextState.manifest.facades)) {
                lowercaseFacadeMap.set(origPath.toLowerCase(), facadeEntry);
            }
        }
        cachedRenderedIndex = null;
    }

    /**
     * Looks up a manifest facade entry for an already-normalized POSIX pathname.
     * Matches case-insensitively on darwin and win32 to align with host filesystem semantics.
     * @param {string} normalizedPath
     * @returns {object | null}
     */
    function resolveFacadeEntry(normalizedPath) {
        const facades = activeState?.manifest.facades;
        if (!facades) {
            return null;
        }
        if (Object.hasOwn(facades, normalizedPath)) {
            return facades[normalizedPath];
        }
        if (CASE_INSENSITIVE_FS) {
            return lowercaseFacadeMap.get(normalizedPath.toLowerCase()) ?? null;
        }
        return null;
    }

    const prebuiltState = resolvePrebuiltBundleState(initialPrebuiltDir);
    if (prebuiltState) {
        setActiveState(prebuiltState);
    }

    /**
     * Runs an incremental Rollup rebuild (coalesced across concurrent requests).
     * Preserves `isDirty` on failure so subsequent requests retry or surface the error.
     * @returns {Promise<void>}
     */
    async function rebuildIncremental() {
        if (rebuildPromise) {
            return rebuildPromise;
        }
        rebuildPromise = (async () => {
            const buildGeneration = dirtyGeneration;
            const result = await buildFrontend({
                forceDist: false,
                pruneCache: false,
                minify: false,
                cache: rollupCache,
                publicDir: resolvedPublicDir,
                forceRebuild: true,
            });
            rollupCache = result.rollupCache ?? null;
            setActiveState({
                outputDir: path.resolve(result.outputDir),
                manifest: result.manifest,
                isPrebuilt: false,
            });
            if (dirtyGeneration === buildGeneration) {
                isDirty = false;
            }
        })();
        try {
            await rebuildPromise;
        } finally {
            rebuildPromise = null;
        }
    }

    /**
     * Starts a non-persistent recursive watcher on `publicDir` in non-prebuilt dev mode.
     * Ignores `css/user.css`, `scripts/extensions/third-party/**`, and dotfiles/temp files.
     */
    function startWatcher() {
        if (watcher) {
            return;
        }
        watcher = fs.watch(resolvedPublicDir, { recursive: true, persistent: false }, (_eventType, filename) => {
            if (!filename) {
                dirtyGeneration += 1;
                isDirty = true;
                return;
            }
            const relPath = toPosixPath(String(filename));
            if (isExcludedPublicRelativePath(relPath)) {
                return;
            }
            dirtyGeneration += 1;
            isDirty = true;
        });
        watcher.on('error', (error) => {
            console.error('Frontend bundle watcher error:', error);
        });
    }

    /**
     * Serves `GET /_assets/f/:hash/*` synthesized thin ESM facades.
     * @param {import('express').Request} req
     * @param {import('express').Response} res
     */
    function handleFacadeAsset(req, res) {
        if (!activeState) {
            res.status(404).end();
            return;
        }
        const rest = req.path.slice('/_assets/f/'.length);
        const slashIdx = rest.indexOf('/');
        if (slashIdx <= 0 || slashIdx === rest.length - 1) {
            res.status(404).end();
            return;
        }
        const hash = rest.slice(0, slashIdx);
        const relPath = decodeSafeRelativePath(rest.slice(slashIdx + 1));
        if (!relPath || !hash || CONTROL_CHAR_RE.test(hash) || hash.includes('..') || hash.includes('\\')) {
            res.status(404).end();
            return;
        }
        const origPath = `/${relPath}`;
        const facades = activeState.manifest.facades;
        if (!facades || !Object.hasOwn(facades, origPath)) {
            res.status(404).end();
            return;
        }
        const facadeEntry = facades[origPath];
        if (!facadeEntry || facadeEntry.hash !== hash) {
            res.status(404).end();
            return;
        }
        const source = synthesizeFacadeSource(facadeEntry);
        sendModuleResponse(req, res, source, IMMUTABLE_CACHE_CONTROL, `W/"${facadeEntry.hash}"`);
    }

    /**
     * Serves `GET /_assets/:filename` flat immutable bundle files strictly from `manifest.files`.
     * @param {import('express').Request} req
     * @param {import('express').Response} res
     */
    function handleFlatAsset(req, res) {
        if (!activeState) {
            res.status(404).end();
            return;
        }
        const rawFilename = req.path.slice('/_assets/'.length);
        let filename;
        try {
            filename = decodeURIComponent(rawFilename);
        } catch {
            res.status(404).end();
            return;
        }
        if (!isFlatBasename(filename) || !allowedAssetFiles.has(filename)) {
            res.status(404).end();
            return;
        }
        const headers = { 'Cache-Control': IMMUTABLE_CACHE_CONTROL };
        if (filename.endsWith('.js') || filename.endsWith('.mjs')) {
            headers['Content-Type'] = 'text/javascript; charset=utf-8';
        } else if (filename.endsWith('.css')) {
            headers['Content-Type'] = 'text/css; charset=utf-8';
        }
        res.sendFile(filename, {
            root: activeState.outputDir,
            dotfiles: 'deny',
            cacheControl: false,
            headers,
        }, (error) => {
            if (error && !res.headersSent) {
                res.status(404).end();
            }
        });
    }

    /**
     * Serves `GET /_v/:treeHash/*` immutable built-in static files from `public/`.
     * Strictly rejects mismatched tree hashes, traversal, symlinks escaping `public/`,
     * `/css/user.css`, and `/scripts/extensions/third-party/**`.
     * @param {import('express').Request} req
     * @param {import('express').Response} res
     */
    function handleVersionedStatic(req, res) {
        if (!activeState) {
            res.status(404).end();
            return;
        }
        const rest = req.path.slice('/_v/'.length);
        const slashIdx = rest.indexOf('/');
        if (slashIdx <= 0 || slashIdx === rest.length - 1) {
            res.status(404).end();
            return;
        }
        const treeHash = rest.slice(0, slashIdx);
        if (treeHash !== activeState.manifest.staticTreeHash) {
            res.status(404).end();
            return;
        }
        const relPath = decodeSafeRelativePath(rest.slice(slashIdx + 1));
        if (!relPath || isForbiddenImmutableStaticPath(relPath)) {
            res.status(404).end();
            return;
        }

        let realPublicDir;
        let realTarget;
        try {
            realPublicDir = fs.realpathSync(resolvedPublicDir);
            const candidatePath = path.resolve(realPublicDir, relPath);
            const publicPrefix = realPublicDir.endsWith(path.sep) ? realPublicDir : `${realPublicDir}${path.sep}`;
            if (!candidatePath.startsWith(publicPrefix)) {
                res.status(404).end();
                return;
            }
            realTarget = fs.realpathSync(candidatePath);
            if (!realTarget.startsWith(publicPrefix)) {
                res.status(404).end();
                return;
            }
            if (!fs.statSync(realTarget).isFile()) {
                res.status(404).end();
                return;
            }
        } catch {
            res.status(404).end();
            return;
        }

        const canonicalRel = toPosixPath(path.relative(realPublicDir, realTarget));
        if (isForbiddenImmutableStaticPath(canonicalRel)) {
            res.status(404).end();
            return;
        }
        res.sendFile(canonicalRel, {
            root: realPublicDir,
            dotfiles: 'deny',
            cacheControl: false,
            headers: { 'Cache-Control': IMMUTABLE_CACHE_CONTROL },
        }, (error) => {
            if (error && !res.headersSent) {
                res.status(404).end();
            }
        });
    }

    /**
     * Serves `GET /codemirror.bundle.js`, `GET /lib.core.bundle.js`, and `GET /lib.optional.bundle.js`.
     * Propagates strictly validated positive integer `?retry=N` queries on `/codemirror.bundle.js`.
     * @param {import('express').Request} req
     * @param {import('express').Response} res
     * @param {string} requestedFile
     * @returns {boolean} True if handled.
     */
    function handleLegacyVendorFile(req, res, requestedFile) {
        if (activeState) {
            if (requestedFile === 'codemirror.bundle.js') {
                const rawRetry = req.query?.retry;
                const hasRetryParam = rawRetry !== undefined;
                const validRetry = typeof rawRetry === 'string' && POSITIVE_INT_RE.test(rawRetry) ? rawRetry : null;
                const targetUrl = activeState.manifest.bundles.codemirror;
                const source = validRetry
                    ? `export * from '${targetUrl}?retry=${validRetry}';\n`
                    : `export * from '${targetUrl}';\n`;
                sendModuleResponse(
                    req,
                    res,
                    source,
                    hasRetryParam ? 'no-store' : REVALIDATE_CACHE_CONTROL,
                );
                return true;
            }
            res.sendFile(requestedFile, {
                root: activeState.outputDir,
                dotfiles: 'deny',
                cacheControl: false,
                headers: {
                    'Content-Type': 'text/javascript; charset=utf-8',
                    'Cache-Control': REVALIDATE_CACHE_CONTROL,
                },
            }, (error) => {
                if (error && !res.headersSent) {
                    res.status(404).end();
                }
            });
            return true;
        }

        if (legacyVendorOutputDir && fs.existsSync(path.join(legacyVendorOutputDir, requestedFile))) {
            res.sendFile(requestedFile, {
                root: legacyVendorOutputDir,
                dotfiles: 'deny',
            }, (error) => {
                if (error && !res.headersSent) {
                    res.status(404).end();
                }
            });
            return true;
        }

        return false;
    }

    /**
     * Returns true if a request in non-prebuilt watcher dev mode targets bundle assets,
     * virtual ESM facades, versioned static assets, or `/login` while sources are dirty.
     * @param {import('express').Request} req
     * @param {boolean} bundlingActive
     * @param {string | null} normalizedPath
     * @param {path.ParsedPath | null} parsedPath
     * @returns {boolean}
     */
    function shouldRefreshDirtyDevState(req, bundlingActive, normalizedPath, parsedPath) {
        if (!activeState || activeState.isPrebuilt || !isDirty) {
            return false;
        }
        if (req.path.startsWith('/_assets/f/')) {
            return bundlingActive;
        }
        if (req.path.startsWith('/_assets/')) {
            return true;
        }
        if (req.path.startsWith('/_v/')) {
            return bundlingActive;
        }
        if (normalizedPath === null || parsedPath === null) {
            return false;
        }
        if (parsedPath.dir === '/' && LEGACY_VENDOR_FILE_SET.has(parsedPath.base)) {
            return true;
        }
        if (!bundlingActive) {
            return false;
        }
        if (normalizedPath === '/login' || normalizedPath === '/login.html') {
            return true;
        }
        if (resolveFacadeEntry(normalizedPath) !== null) {
            return true;
        }
        if ((normalizedPath.endsWith('.js') || normalizedPath.endsWith('.mjs'))
            && !isExcludedPublicRelativePath(normalizedPath.slice(1))) {
            return true;
        }
        return false;
    }

    /**
     * Dispatches bundle, virtual facade, versioned static, and legacy vendor requests
     * against the current `activeState`.
     * @param {import('express').Request} req
     * @param {import('express').Response} res
     * @param {import('express').NextFunction} next
     * @param {boolean} bundlingActive
     * @param {string | null} normalizedPath
     * @param {path.ParsedPath | null} parsedPath
     */
    function dispatchBundleRequest(req, res, next, bundlingActive, normalizedPath, parsedPath) {
        if (req.path.startsWith('/_assets/f/')) {
            if (!bundlingActive) {
                res.status(404).end();
                return;
            }
            handleFacadeAsset(req, res);
            return;
        }

        if (req.path.startsWith('/_assets/')) {
            handleFlatAsset(req, res);
            return;
        }

        if (req.path.startsWith('/_v/')) {
            if (!bundlingActive) {
                res.status(404).end();
                return;
            }
            handleVersionedStatic(req, res);
            return;
        }

        if (normalizedPath === null || parsedPath === null) {
            res.status(404).end();
            return;
        }

        if (
            parsedPath.dir === '/'
            && (
                LEGACY_VENDOR_FILE_SET.has(parsedPath.base)
                || (!activeState && legacyVendorOutputDir && /^lib\.[a-z0-9._-]+\.js$/i.test(parsedPath.base))
            )
        ) {
            if (handleLegacyVendorFile(req, res, parsedPath.base)) {
                return;
            }
        }

        if (bundlingActive) {
            const facadeEntry = resolveFacadeEntry(normalizedPath);
            if (facadeEntry) {
                const source = synthesizeFacadeSource(facadeEntry);
                sendModuleResponse(req, res, source, REVALIDATE_CACHE_CONTROL, `W/"${facadeEntry.hash}"`);
                return;
            }
        }

        next();
    }

    /**
     * Express middleware serving immutable frontend bundles, virtual thin ESM facades,
     * `/_v/:treeHash/*` built-in static assets, and legacy vendor compatibility wrappers.
     * @type {import('express').RequestHandler}
     */
    function devMiddleware(req, res, next) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            next();
            return;
        }

        const bundlingActive = isBundlingEnabled();
        const isPrefixedAssetRoute = req.path.startsWith('/_assets/') || req.path.startsWith('/_v/');
        const normalizedPath = isPrefixedAssetRoute ? null : normalizeRequestPathname(req.path);
        const parsedPath = normalizedPath !== null ? path.posix.parse(normalizedPath) : null;

        if (!isPrefixedAssetRoute && normalizedPath === null) {
            res.status(404).end();
            return;
        }

        if (shouldRefreshDirtyDevState(req, bundlingActive, normalizedPath, parsedPath)) {
            rebuildIncremental().then(() => {
                dispatchBundleRequest(req, res, next, bundlingActive, normalizedPath, parsedPath);
            }).catch((error) => {
                console.error('Failed to rebuild frontend bundles:', error);
                if (!res.headersSent) {
                    res.status(500).type('text/plain').send(`Failed to rebuild frontend bundles: ${error?.message || String(error)}`);
                }
            });
            return;
        }

        dispatchBundleRequest(req, res, next, bundlingActive, normalizedPath, parsedPath);
    }

    /**
     * Renders and sends `GET /` (`index.html`), respecting `performance.bundleFrontend`
     * and running a coalesced incremental rebuild when the dev watcher marked sources dirty.
     * @param {import('express').Request} req
     * @param {import('express').Response} res
     * @returns {Promise<void>}
     */
    devMiddleware.renderIndexHtml = async (req, res) => {
        if (!isBundlingEnabled()) {
            res.sendFile('index.html', {
                root: resolvedPublicDir,
                cacheControl: false,
                headers: { 'Cache-Control': INDEX_CACHE_CONTROL },
            }, (error) => {
                if (error && !res.headersSent) {
                    res.status(error.statusCode || 500).end();
                }
            });
            return;
        }

        try {
            if (!activeState) {
                res.status(503).type('text/plain').send('Frontend bundles are not initialized.');
                return;
            }

            if (isDirty && !activeState.isPrebuilt) {
                await rebuildIncremental();
            }

            const indexPath = path.join(resolvedPublicDir, 'index.html');
            const stat = fs.statSync(indexPath);
            if (!cachedRenderedIndex
                || cachedRenderedIndex.manifest !== activeState.manifest
                || cachedRenderedIndex.mtimeMs !== stat.mtimeMs
                || cachedRenderedIndex.size !== stat.size) {
                const rawHtml = fs.readFileSync(indexPath, 'utf8');
                const rendered = renderBundledIndexHtml({ rawHtml, manifest: activeState.manifest });
                cachedRenderedIndex = {
                    manifest: activeState.manifest,
                    mtimeMs: stat.mtimeMs,
                    size: stat.size,
                    html: rendered.html,
                    etag: rendered.etag,
                };
            }

            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.setHeader('Cache-Control', INDEX_CACHE_CONTROL);
            res.setHeader('ETag', cachedRenderedIndex.etag);
            if (matchesIfNoneMatch(req, cachedRenderedIndex.etag)) {
                res.status(304).end();
                return;
            }
            if (req.method === 'HEAD') {
                res.status(200).end();
                return;
            }
            res.status(200).send(cachedRenderedIndex.html);
        } catch (error) {
            console.error('Failed to render bundled index.html:', error);
            if (!res.headersSent) {
                res.status(500).type('text/plain').send(`Failed to render bundled index.html: ${error?.message || String(error)}`);
            }
        }
    };

    /**
     * Compiles frontend bundles (or validates pre-built bundles) before accepting HTTP traffic.
     * In non-prebuilt bundled dev mode, installs a non-persistent `fs.watch` watcher to flag
     * edits for incremental rebuilds on the next `GET /`.
     * @param {object} [param]
     * @param {boolean} [param.forceDist]
     * @param {boolean} [param.pruneCache=false]
     * @param {boolean} [param.minify]
     * @returns {Promise<void>}
     */
    devMiddleware.runWebpackCompiler = async ({ forceDist, pruneCache = false, minify } = {}) => {
        if (activeState?.isPrebuilt) {
            console.log();
            console.log(`Using pre-built frontend bundles from ${activeState.outputDir}`);
            return;
        }

        const resolvedForceDist = typeof forceDist === 'boolean' ? forceDist : Boolean(isDockerRuntime());
        const resolvedMinify = typeof minify === 'boolean' ? minify : resolvedForceDist;

        if (resolvedForceDist || isBundlingEnabled()) {
            console.log();
            console.log('Compiling frontend bundles...');
            const result = await buildFrontend({
                forceDist: resolvedForceDist,
                pruneCache,
                minify: resolvedMinify,
                cache: rollupCache,
                publicDir: resolvedPublicDir,
            });
            rollupCache = result.rollupCache ?? null;
            setActiveState({
                outputDir: path.resolve(result.outputDir),
                manifest: result.manifest,
                isPrebuilt: false,
            });
            isDirty = false;
            if (!resolvedForceDist && enableWatcher && isBundlingEnabled()) {
                startWatcher();
            }
            return;
        }

        console.log();
        console.log('Compiling frontend libraries...');
        const [{ default: webpack }, { default: getPublicLibConfig }] = await Promise.all([
            import('webpack'),
            import('../../webpack.config.js'),
        ]);
        const publicLibConfig = getPublicLibConfig({
            forceDist: resolvedForceDist,
            pruneCache,
            publicDir: resolvedPublicDir,
        });
        const compiler = webpack(publicLibConfig);

        return new Promise((resolve, reject) => {
            compiler.run((error, stats) => {
                const output = stats?.toString(publicLibConfig.stats);
                if (output) {
                    console.log(output);
                    console.log();
                }
                const hasStatsErrors = Boolean(stats?.hasErrors());
                const statsErrors = hasStatsErrors
                    ? (stats.toJson({ errors: true }).errors || []).map(entry => entry?.message || String(entry)).join('\n')
                    : '';
                compiler.close((closeError) => {
                    if (error) {
                        reject(error);
                        return;
                    }
                    if (closeError) {
                        reject(closeError);
                        return;
                    }
                    if (hasStatsErrors) {
                        reject(new Error(`Webpack library build failed:\n${statsErrors}`));
                        return;
                    }
                    legacyVendorOutputDir = publicLibConfig.output?.path || null;
                    resolve();
                });
            });
        });
    };

    /**
     * Closes any active dev `fs.watch` watcher cleanly on shutdown.
     */
    devMiddleware.dispose = () => {
        if (watcher) {
            watcher.close();
            watcher = null;
        }
    };

    return devMiddleware;
}
