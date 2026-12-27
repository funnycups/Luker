import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import { getSettings, loadOrInitializeSettings, saveSettings } from '../../../settings/service.js';
import {
    getBuiltinTheme,
    isBuiltinThemeName,
    isValidBuiltinStylesheetPath,
    listBuiltinThemeNames,
    stripInternalThemeFields,
} from '../../../themes/builtin-themes.js';
import {
    ThemeConflictError,
    ThemeNotFoundError,
    ThemeReadOnlyError,
    ThemeValidationError,
} from '../../../themes/errors.js';
import {
    deleteThemesBatch,
    getTheme,
    getThemeDirectory,
    renameTheme,
    saveTheme,
} from '../../../themes/service.js';
import {
    cachedVfsRead,
    cloneJson,
    encodeResourceSeg,
    formatJson,
    isPlainObject,
    makeDirStat,
    makeDirent,
    makeFileStat,
    parseJsonWrite,
    recordVfsMutation,
    toUtf8String,
    vfsError,
    withVfsPersistentWrite,
} from '../path-utils.js';

function mapThemeError(err, fallbackPath = '') {
    if (err?.code && ['ENOENT', 'EINVAL', 'EROFS', 'EEXIST', 'EACCES', 'EISDIR', 'ENOTDIR'].includes(err.code)) {
        return err;
    }
    if (err instanceof ThemeReadOnlyError) {
        return vfsError('EROFS', err.message);
    }
    if (err instanceof ThemeNotFoundError) {
        return vfsError('ENOENT', fallbackPath ? `${err.message} (${fallbackPath})` : err.message);
    }
    if (err instanceof ThemeConflictError) {
        return vfsError('EEXIST', err.message);
    }
    if (err instanceof ThemeValidationError) {
        return vfsError('EINVAL', err.message);
    }
    return err;
}

function splitThemeJsonAndCss(rawDoc, fallbackName = '') {
    const clean = stripInternalThemeFields(cloneJson(rawDoc || {}));
    const css = typeof clean.custom_css === 'string' ? clean.custom_css : '';
    delete clean.custom_css;
    if (fallbackName && (!clean.name || typeof clean.name !== 'string')) {
        clean.name = fallbackName;
    }
    return { jsonDoc: clean, css };
}

async function readBuiltinThemeCss(ctx, builtinTheme) {
    if (!builtinTheme || typeof builtinTheme !== 'object') return '';
    if (typeof builtinTheme.builtin_stylesheet === 'string' && isValidBuiltinStylesheetPath(builtinTheme.builtin_stylesheet)) {
        const publicDir = ctx?.publicDir || '';
        if (publicDir) {
            const abs = path.resolve(publicDir, builtinTheme.builtin_stylesheet);
            try {
                return await fsPromises.readFile(abs, 'utf8');
            } catch (err) {
                if (err?.code !== 'ENOENT') throw err;
            }
        }
    }
    return typeof builtinTheme.custom_css === 'string' ? builtinTheme.custom_css : '';
}

async function readRawUserThemeEnvelope(owner, name) {
    try {
        return await getTheme(owner, name, { source: 'user', includeEnvelope: true });
    } catch (err) {
        throw mapThemeError(err, `/themes/user/${name}`);
    }
}

export async function readThemeJsonSnapshot(owner, name) {
    const env = await readRawUserThemeEnvelope(owner, name);
    if (!env.exists) {
        return { existed: false, kind: 'json', value: null };
    }
    if (!env.valid || !isPlainObject(env.value)) {
        throw vfsError('EIO', `Corrupted theme JSON at /themes/user/${name}/theme.json: ${env.detail || 'invalid JSON'}`);
    }
    const { jsonDoc } = splitThemeJsonAndCss(env.value, name);
    return { existed: true, kind: 'json', value: jsonDoc };
}

export async function readThemeCssSnapshot(owner, name) {
    const env = await readRawUserThemeEnvelope(owner, name);
    if (!env.exists) {
        return { existed: false, kind: 'text', value: null };
    }
    if (!env.valid || !isPlainObject(env.value)) {
        throw vfsError('EIO', `Corrupted theme JSON at /themes/user/${name}/custom.css: ${env.detail || 'invalid JSON'}`);
    }
    const { css } = splitThemeJsonAndCss(env.value, name);
    return { existed: true, kind: 'text', value: css };
}

export async function writeThemeJsonDirect(ctx, name, rawDoc, { skipLedger = false, skipGate = false } = {}) {
    if (!isPlainObject(rawDoc)) {
        throw vfsError('EINVAL', `Theme payload must be a JSON object: /themes/user/${name}/theme.json`);
    }
    const beforeEnv = await readRawUserThemeEnvelope(ctx.owner, name);
    const existedBefore = Boolean(beforeEnv.exists && beforeEnv.valid && isPlainObject(beforeEnv.value));
    const prevSplit = existedBefore
        ? splitThemeJsonAndCss(beforeEnv.value, name)
        : { jsonDoc: null, css: '' };

    const hasExplicitCss = Object.prototype.hasOwnProperty.call(rawDoc, 'custom_css')
        && typeof rawDoc.custom_css === 'string';
    const nextCss = hasExplicitCss ? rawDoc.custom_css : prevSplit.css;
    const cleanNext = stripInternalThemeFields(cloneJson(rawDoc));
    cleanNext.name = name;
    cleanNext.custom_css = nextCss;

    try {
        await withVfsPersistentWrite(ctx.owner, async () => {
            await saveTheme(ctx.owner, cleanNext, { syncGate: false });
        }, { skipGate });
    } catch (err) {
        throw mapThemeError(err, `/themes/user/${name}/theme.json`);
    }

    const afterJson = await readThemeJsonSnapshot(ctx.owner, name);
    await recordVfsMutation(ctx, {
        resourceId: `theme:${encodeResourceSeg(name)}`,
        path: `/themes/user/${name}/theme.json`,
        label: `Theme ${name}`,
        kind: 'json',
        beforeSnapshot: existedBefore
            ? { existed: true, kind: 'json', value: prevSplit.jsonDoc }
            : { existed: false, kind: 'json', value: null },
        afterSnapshot: afterJson,
        event: {
            domain: 'theme',
            target: { name, source: 'user' },
            action: existedBefore ? 'write' : 'create',
        },
        skipLedger,
    });

    if (hasExplicitCss && (!existedBefore || nextCss !== prevSplit.css)) {
        await recordVfsMutation(ctx, {
            resourceId: `theme_css:${encodeResourceSeg(name)}`,
            path: `/themes/user/${name}/custom.css`,
            label: `Theme CSS ${name}`,
            kind: 'text',
            beforeSnapshot: existedBefore
                ? { existed: true, kind: 'text', value: prevSplit.css }
                : { existed: false, kind: 'text', value: null },
            afterSnapshot: { existed: true, kind: 'text', value: nextCss },
            skipLedger,
        });
    }
}

export async function writeThemeCssDirect(ctx, name, rawCss, { skipLedger = false, skipGate = false } = {}) {
    const cssText = toUtf8String(rawCss);
    const beforeEnv = await readRawUserThemeEnvelope(ctx.owner, name);
    const existedBefore = Boolean(beforeEnv.exists && beforeEnv.valid && isPlainObject(beforeEnv.value));
    const prevSplit = existedBefore
        ? splitThemeJsonAndCss(beforeEnv.value, name)
        : { jsonDoc: { name }, css: '' };

    const nextFull = {
        ...cloneJson(prevSplit.jsonDoc),
        name,
        custom_css: cssText,
    };

    try {
        await withVfsPersistentWrite(ctx.owner, async () => {
            await saveTheme(ctx.owner, nextFull, { syncGate: false });
        }, { skipGate });
    } catch (err) {
        throw mapThemeError(err, `/themes/user/${name}/custom.css`);
    }

    if (!existedBefore) {
        const afterJson = await readThemeJsonSnapshot(ctx.owner, name);
        await recordVfsMutation(ctx, {
            resourceId: `theme:${encodeResourceSeg(name)}`,
            path: `/themes/user/${name}/theme.json`,
            label: `Theme ${name}`,
            kind: 'json',
            beforeSnapshot: { existed: false, kind: 'json', value: null },
            afterSnapshot: afterJson,
            skipLedger,
        });
    }

    await recordVfsMutation(ctx, {
        resourceId: `theme_css:${encodeResourceSeg(name)}`,
        path: `/themes/user/${name}/custom.css`,
        label: `Theme CSS ${name}`,
        kind: 'text',
        beforeSnapshot: existedBefore
            ? { existed: true, kind: 'text', value: prevSplit.css }
            : { existed: false, kind: 'text', value: null },
        afterSnapshot: { existed: true, kind: 'text', value: cssText },
        event: {
            domain: 'theme',
            target: { name, source: 'user' },
            action: existedBefore ? 'write' : 'create',
        },
        skipLedger,
    });
}

export async function clearThemeCssDirect(ctx, name, { skipLedger = false, skipGate = false } = {}) {
    const beforeEnv = await readRawUserThemeEnvelope(ctx.owner, name);
    if (!beforeEnv.exists || !beforeEnv.valid || !isPlainObject(beforeEnv.value)) {
        return;
    }
    const prevSplit = splitThemeJsonAndCss(beforeEnv.value, name);
    if (prevSplit.css === '') {
        return;
    }
    await writeThemeCssDirect(ctx, name, '', { skipLedger, skipGate });
}

export async function deleteThemeDirect(ctx, name, { skipLedger = false, skipGate = false } = {}) {
    const beforeEnv = await readRawUserThemeEnvelope(ctx.owner, name);
    if (!beforeEnv.exists) {
        if (isBuiltinThemeName(name)) {
            throw vfsError('EROFS', `Built-in theme "${name}" is read-only and cannot be deleted`);
        }
        throw vfsError('ENOENT', `User theme not found: /themes/user/${name}`);
    }
    const prevSplit = beforeEnv.valid && isPlainObject(beforeEnv.value)
        ? splitThemeJsonAndCss(beforeEnv.value, name)
        : { jsonDoc: { name }, css: '' };

    await ctx.beforeSettingsWrite?.();
    const prevSettings = (await getSettings(ctx.owner)) || {};
    const prevPowerUser = isPlainObject(prevSettings.power_user) ? cloneJson(prevSettings.power_user) : {};

    let result;
    try {
        await withVfsPersistentWrite(ctx.owner, async () => {
            result = await deleteThemesBatch(ctx.owner, {
                names: [name],
                source: 'user',
                undoable: false,
                syncGate: false,
            });
        }, { skipGate });
    } catch (err) {
        throw mapThemeError(err, `/themes/user/${name}`);
    }

    const settingsChanged = Array.isArray(result?.settingsDelta?.operations)
        && result.settingsDelta.operations.length > 0;

    if (settingsChanged) {
        const nextSettings = (await getSettings(ctx.owner)) || {};
        const nextPowerUser = isPlainObject(nextSettings.power_user) ? cloneJson(nextSettings.power_user) : {};
        if (JSON.stringify(prevPowerUser) !== JSON.stringify(nextPowerUser)) {
            await recordVfsMutation(ctx, {
                resourceId: 'settings:power_user',
                path: '/settings/power_user.json',
                label: 'Power User Settings',
                kind: 'json',
                beforeSnapshot: { existed: true, kind: 'json', value: prevPowerUser },
                afterSnapshot: { existed: true, kind: 'json', value: nextPowerUser },
                skipLedger,
            });
        }
    }

    // Record child CSS deletion before parent theme deletion so reverse-order revert recreates theme first.
    await recordVfsMutation(ctx, {
        resourceId: `theme_css:${encodeResourceSeg(name)}`,
        path: `/themes/user/${name}/custom.css`,
        label: `Theme CSS ${name}`,
        kind: 'text',
        beforeSnapshot: { existed: true, kind: 'text', value: prevSplit.css },
        afterSnapshot: { existed: false, kind: 'text', value: null },
        skipLedger,
    });

    await recordVfsMutation(ctx, {
        resourceId: `theme:${encodeResourceSeg(name)}`,
        path: `/themes/user/${name}/theme.json`,
        label: `Theme ${name}`,
        kind: 'json',
        beforeSnapshot: { existed: true, kind: 'json', value: prevSplit.jsonDoc },
        afterSnapshot: { existed: false, kind: 'json', value: null },
        event: {
            domain: 'theme',
            target: { name, source: 'user' },
            action: 'delete',
            ...(settingsChanged ? { settingsChanged: true } : {}),
        },
        skipLedger,
    });
}

export async function renameThemeDirect(ctx, oldName, newName, { skipLedger = false, skipGate = false } = {}) {
    if (oldName === newName) return;
    const beforeOldEnv = await readRawUserThemeEnvelope(ctx.owner, oldName);
    if (!beforeOldEnv.exists) {
        throw vfsError('ENOENT', `User theme not found: /themes/user/${oldName}`);
    }
    const oldSplit = splitThemeJsonAndCss(beforeOldEnv.value, oldName);

    await ctx.beforeSettingsWrite?.();
    const prevSettings = (await getSettings(ctx.owner)) || {};
    const prevPowerUser = isPlainObject(prevSettings.power_user) ? cloneJson(prevSettings.power_user) : {};

    let result;
    try {
        await withVfsPersistentWrite(ctx.owner, async () => {
            result = await renameTheme(ctx.owner, {
                oldName,
                newName,
                source: 'user',
                syncGate: false,
            });
        }, { skipGate });
    } catch (err) {
        throw mapThemeError(err, `/themes/user/${oldName}`);
    }

    const settingsChanged = Array.isArray(result?.settingsDelta?.operations)
        && result.settingsDelta.operations.length > 0;
    if (settingsChanged) {
        const nextSettings = (await getSettings(ctx.owner)) || {};
        const nextPowerUser = isPlainObject(nextSettings.power_user) ? cloneJson(nextSettings.power_user) : {};
        if (JSON.stringify(prevPowerUser) !== JSON.stringify(nextPowerUser)) {
            await recordVfsMutation(ctx, {
                resourceId: 'settings:power_user',
                path: '/settings/power_user.json',
                label: 'Power User Settings',
                kind: 'json',
                beforeSnapshot: { existed: true, kind: 'json', value: prevPowerUser },
                afterSnapshot: { existed: true, kind: 'json', value: nextPowerUser },
                skipLedger,
            });
        }
    }

    const afterNewJson = await readThemeJsonSnapshot(ctx.owner, newName);
    const afterNewCss = await readThemeCssSnapshot(ctx.owner, newName);

    await recordVfsMutation(ctx, {
        resourceId: `theme_css:${encodeResourceSeg(oldName)}`,
        path: `/themes/user/${oldName}/custom.css`,
        label: `Theme CSS ${oldName}`,
        kind: 'text',
        beforeSnapshot: { existed: true, kind: 'text', value: oldSplit.css },
        afterSnapshot: { existed: false, kind: 'text', value: null },
        skipLedger,
    });
    await recordVfsMutation(ctx, {
        resourceId: `theme:${encodeResourceSeg(oldName)}`,
        path: `/themes/user/${oldName}/theme.json`,
        label: `Theme ${oldName}`,
        kind: 'json',
        beforeSnapshot: { existed: true, kind: 'json', value: oldSplit.jsonDoc },
        afterSnapshot: { existed: false, kind: 'json', value: null },
        skipLedger,
    });
    await recordVfsMutation(ctx, {
        resourceId: `theme:${encodeResourceSeg(newName)}`,
        path: `/themes/user/${newName}/theme.json`,
        label: `Theme ${newName}`,
        kind: 'json',
        beforeSnapshot: { existed: false, kind: 'json', value: null },
        afterSnapshot: afterNewJson,
        skipLedger,
    });
    await recordVfsMutation(ctx, {
        resourceId: `theme_css:${encodeResourceSeg(newName)}`,
        path: `/themes/user/${newName}/custom.css`,
        label: `Theme CSS ${newName}`,
        kind: 'text',
        beforeSnapshot: { existed: false, kind: 'text', value: null },
        afterSnapshot: afterNewCss,
        event: {
            domain: 'theme',
            target: { name: oldName, newName, source: 'user' },
            action: 'rename',
            ...(settingsChanged ? { settingsChanged: true } : {}),
        },
        skipLedger,
    });
}

async function resolveActiveThemeDoc(ctx) {
    const settings = (await cachedVfsRead(ctx, 'settings', () => getSettings(ctx.owner))) || {};
    const pu = isPlainObject(settings.power_user) ? settings.power_user : {};
    const name = typeof pu.theme === 'string' ? pu.theme.trim() : '';
    const rawSource = pu.theme_source === 'user' || pu.theme_source === 'builtin' ? pu.theme_source : '';
    const dir = await cachedVfsRead(ctx, 'themes:dir', () => getThemeDirectory(ctx.owner));
    const userSet = new Set(dir.user || []);
    const builtinSet = new Set(dir.builtin || []);

    let source = rawSource;
    if (!source && name) {
        if (userSet.has(name)) source = 'user';
        else if (builtinSet.has(name)) source = 'builtin';
    }
    return {
        name,
        source: source || null,
    };
}

async function writeActiveThemeDirect(ctx, payload, { skipLedger = false, skipGate = false } = {}) {
    if (!isPlainObject(payload)) {
        throw vfsError('EINVAL', '/themes/active.json must be a JSON object { name, source? }');
    }
    const name = typeof payload.name === 'string' ? payload.name.trim() : '';
    if (!name) {
        throw vfsError('EINVAL', '/themes/active.json requires a non-empty string "name"');
    }
    const requestedSource = payload.source === undefined || payload.source === null || payload.source === ''
        ? ''
        : String(payload.source).trim();
    if (requestedSource && requestedSource !== 'user' && requestedSource !== 'builtin') {
        throw vfsError('EINVAL', '/themes/active.json "source" must be "user" or "builtin"');
    }

    const dir = await getThemeDirectory(ctx.owner);
    const hasUser = (dir.user || []).includes(name);
    const hasBuiltin = (dir.builtin || []).includes(name);
    let resolvedSource = requestedSource;
    if (resolvedSource === 'user' && !hasUser) {
        throw vfsError('ENOENT', `User theme "${name}" does not exist`);
    }
    if (resolvedSource === 'builtin' && !hasBuiltin) {
        throw vfsError('ENOENT', `Built-in theme "${name}" does not exist`);
    }
    if (!resolvedSource) {
        if (hasUser) resolvedSource = 'user';
        else if (hasBuiltin) resolvedSource = 'builtin';
        else throw vfsError('ENOENT', `Theme "${name}" does not exist`);
    }

    await ctx.beforeSettingsWrite?.();
    const prevSettings = (await getSettings(ctx.owner)) || {};
    const prevPowerUser = isPlainObject(prevSettings.power_user) ? cloneJson(prevSettings.power_user) : {};

    await withVfsPersistentWrite(ctx.owner, async () => {
        const live = cloneJson((await loadOrInitializeSettings(ctx.owner, { syncGate: false })) || {});
        if (!isPlainObject(live.power_user)) live.power_user = {};
        live.power_user.theme = name;
        if (hasUser && hasBuiltin) {
            live.power_user.theme_source = resolvedSource;
        } else if (requestedSource) {
            live.power_user.theme_source = resolvedSource;
        } else {
            delete live.power_user.theme_source;
        }
        await saveSettings(ctx.owner, live, { syncGate: false });
    }, { skipGate });

    const nextSettings = (await getSettings(ctx.owner)) || {};
    const nextPowerUser = isPlainObject(nextSettings.power_user) ? cloneJson(nextSettings.power_user) : {};
    await recordVfsMutation(ctx, {
        resourceId: 'settings:power_user',
        path: '/settings/power_user.json',
        label: 'Active Theme Selection',
        kind: 'json',
        beforeSnapshot: { existed: true, kind: 'json', value: prevPowerUser },
        afterSnapshot: { existed: true, kind: 'json', value: nextPowerUser },
        event: {
            domain: 'theme',
            target: { name, source: resolvedSource },
            action: 'activate',
            settingsChanged: true,
        },
        skipLedger,
    });
}

function listThemeDirCached(ctx) {
    return cachedVfsRead(ctx, 'themes:dir', () => getThemeDirectory(ctx.owner));
}

function readUserThemeCached(ctx, name) {
    return cachedVfsRead(ctx, `themes:user:${name}`, () => readRawUserThemeEnvelope(ctx.owner, name));
}

export function createThemesMount(ctx) {
    return {
        async lstat(segs) {
            if (segs.length === 0) return makeDirStat();
            if (segs.length === 1 && segs[0] === 'active.json') {
                const doc = await resolveActiveThemeDoc(ctx);
                return makeFileStat(Buffer.byteLength(formatJson(doc), 'utf8'));
            }
            if (segs[0] === 'builtin') {
                if (segs.length === 1) return makeDirStat();
                const name = segs[1];
                const builtin = getBuiltinTheme(name);
                if (!builtin) throw vfsError('ENOENT', `Built-in theme not found: /themes/${segs.join('/')}`);
                if (segs.length === 2) return makeDirStat();
                if (segs.length === 3 && segs[2] === 'theme.json') {
                    const { jsonDoc } = splitThemeJsonAndCss(builtin, name);
                    return makeFileStat(Buffer.byteLength(formatJson(jsonDoc), 'utf8'), undefined, 0o444);
                }
                if (segs.length === 3 && segs[2] === 'custom.css') {
                    const css = await readBuiltinThemeCss(ctx, builtin);
                    return makeFileStat(Buffer.byteLength(css, 'utf8'), undefined, 0o444);
                }
                throw vfsError('ENOENT', `Not found: /themes/${segs.join('/')}`);
            }
            if (segs[0] === 'user') {
                if (segs.length === 1) return makeDirStat();
                const name = segs[1];
                const env = await readUserThemeCached(ctx, name);
                if (!env.exists) throw vfsError('ENOENT', `User theme not found: /themes/${segs.join('/')}`);
                if (segs.length === 2) return makeDirStat();
                if (!env.valid || !isPlainObject(env.value)) {
                    throw vfsError('EIO', `Corrupted theme JSON at /themes/${segs.join('/')}`);
                }
                const { jsonDoc, css } = splitThemeJsonAndCss(env.value, name);
                if (segs.length === 3 && segs[2] === 'theme.json') {
                    return makeFileStat(Buffer.byteLength(formatJson(jsonDoc), 'utf8'));
                }
                if (segs.length === 3 && segs[2] === 'custom.css') {
                    return makeFileStat(Buffer.byteLength(css, 'utf8'));
                }
                throw vfsError('ENOENT', `Not found: /themes/${segs.join('/')}`);
            }
            throw vfsError('ENOENT', `Not found: /themes/${segs.join('/')}`);
        },

        async readdir(segs) {
            if (segs.length === 0) {
                return [
                    makeDirent('active.json', 'file'),
                    makeDirent('builtin', 'directory'),
                    makeDirent('user', 'directory'),
                ];
            }
            if (segs[0] === 'builtin') {
                if (segs.length === 1) {
                    return listBuiltinThemeNames().map(name => makeDirent(name, 'directory'));
                }
                if (segs.length === 2) {
                    if (!getBuiltinTheme(segs[1])) {
                        throw vfsError('ENOENT', `Built-in theme not found: /themes/${segs.join('/')}`);
                    }
                    return [
                        makeDirent('custom.css', 'file'),
                        makeDirent('theme.json', 'file'),
                    ];
                }
                throw vfsError('ENOTDIR', `Not a directory: /themes/${segs.join('/')}`);
            }
            if (segs[0] === 'user') {
                if (segs.length === 1) {
                    const dir = await listThemeDirCached(ctx);
                    return (dir.user || []).map(name => makeDirent(name, 'directory'));
                }
                if (segs.length === 2) {
                    const env = await readUserThemeCached(ctx, segs[1]);
                    if (!env.exists) {
                        throw vfsError('ENOENT', `User theme not found: /themes/${segs.join('/')}`);
                    }
                    return [
                        makeDirent('custom.css', 'file'),
                        makeDirent('theme.json', 'file'),
                    ];
                }
                throw vfsError('ENOTDIR', `Not a directory: /themes/${segs.join('/')}`);
            }
            throw vfsError('ENOTDIR', `Not a directory: /themes/${segs.join('/')}`);
        },

        async readFile(segs) {
            const fullPath = `/themes/${segs.join('/')}`;
            if (segs.length === 1 && segs[0] === 'active.json') {
                return formatJson(await resolveActiveThemeDoc(ctx));
            }
            if (segs[0] === 'builtin' && segs.length === 3) {
                const builtin = getBuiltinTheme(segs[1]);
                if (!builtin) throw vfsError('ENOENT', `Built-in theme not found: ${fullPath}`);
                if (segs[2] === 'theme.json') {
                    const { jsonDoc } = splitThemeJsonAndCss(builtin, segs[1]);
                    return formatJson(jsonDoc);
                }
                if (segs[2] === 'custom.css') {
                    return await readBuiltinThemeCss(ctx, builtin);
                }
            }
            if (segs[0] === 'user' && segs.length === 3) {
                const env = await readUserThemeCached(ctx, segs[1]);
                if (!env.exists) throw vfsError('ENOENT', `User theme not found: ${fullPath}`);
                if (!env.valid || !isPlainObject(env.value)) {
                    throw vfsError('EIO', `Corrupted theme JSON at ${fullPath}`);
                }
                const { jsonDoc, css } = splitThemeJsonAndCss(env.value, segs[1]);
                if (segs[2] === 'theme.json') return formatJson(jsonDoc);
                if (segs[2] === 'custom.css') return css;
            }
            throw vfsError('ENOENT', `File not found: ${fullPath}`);
        },

        async writeFile(segs, content) {
            const fullPath = `/themes/${segs.join('/')}`;
            if (segs.length === 1 && segs[0] === 'active.json') {
                const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                await writeActiveThemeDirect(ctx, parsed);
                return;
            }
            if (segs[0] === 'builtin') {
                throw vfsError('EROFS', `Built-in themes are read-only; copy to /themes/user/<name> first (${fullPath})`);
            }
            if (segs[0] === 'user' && segs.length === 3) {
                const name = segs[1];
                if (segs[2] === 'theme.json') {
                    const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                    await writeThemeJsonDirect(ctx, name, parsed);
                    return;
                }
                if (segs[2] === 'custom.css') {
                    await writeThemeCssDirect(ctx, name, content);
                    return;
                }
            }
            throw vfsError('EROFS', `Cannot write to ${fullPath}`);
        },

        async mkdir(segs, options = {}) {
            const fullPath = `/themes/${segs.join('/')}`;
            if (segs.length === 0 || (segs.length === 1 && segs[0] === 'user')) {
                if (options.recursive) return;
                throw vfsError('EEXIST', `Directory already exists: ${fullPath}`);
            }
            if (segs[0] === 'user' && segs.length === 2) {
                const name = segs[1];
                if (!name || name === '.' || name === '..' || /[/\\\x00]/.test(name)) {
                    throw vfsError('EINVAL', `Invalid theme name: ${name}`);
                }
                if (isBuiltinThemeName(name)) {
                    const existing = await readRawUserThemeEnvelope(ctx.owner, name);
                    if (!existing.exists) {
                        throw vfsError('EROFS', `Theme name "${name}" is reserved by a built-in theme`);
                    }
                }
                return;
            }
            throw vfsError('EROFS', `Cannot create directory: ${fullPath}`);
        },

        assertCanRemoveFile(segs) {
            const fullPath = `/themes/${segs.join('/')}`;
            if (segs[0] === 'user' && segs.length === 3 && segs[2] === 'custom.css') {
                return;
            }
            throw vfsError('EROFS', `Cannot remove ${fullPath}`);
        },

        async rm(segs, options = {}) {
            const fullPath = `/themes/${segs.join('/')}`;
            if (segs[0] === 'builtin') {
                throw vfsError('EROFS', `Built-in themes are read-only: ${fullPath}`);
            }
            if (segs[0] === 'user' && segs.length === 3 && segs[2] === 'custom.css') {
                const env = await readRawUserThemeEnvelope(ctx.owner, segs[1]);
                if (!env.exists) {
                    if (options.force) return;
                    throw vfsError('ENOENT', `Not found: ${fullPath}`);
                }
                await clearThemeCssDirect(ctx, segs[1]);
                return;
            }
            if (segs[0] === 'user' && segs.length === 2) {
                if (!options.recursive) {
                    throw vfsError('EISDIR', `Cannot remove theme directory without recursive flag: ${fullPath}`);
                }
                try {
                    await deleteThemeDirect(ctx, segs[1]);
                } catch (err) {
                    if (options.force && err?.code === 'ENOENT') return;
                    throw err;
                }
                return;
            }
            throw vfsError('EROFS', `Cannot remove ${fullPath}`);
        },

        async mv(srcSegs, dstSegs) {
            if (srcSegs.length === 2 && dstSegs.length === 2 && srcSegs[0] === 'user' && dstSegs[0] === 'user') {
                await renameThemeDirect(ctx, srcSegs[1], dstSegs[1]);
                return true;
            }
            return false;
        },
    };
}
