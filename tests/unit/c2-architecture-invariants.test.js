import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from '@jest/globals';
import { parse } from 'acorn';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SRC_ROOT = path.join(REPO_ROOT, 'src');

const EXPECTED_UTIL_EXPORTS = [
    'Cache',
    'MemoryLimitedMap',
    'buildClaudeTool',
    'buildGeminiFunctionDeclaration',
    'buildLanBaseUrlCandidates',
    'buildLanUrlCandidateDetails',
    'canResolve',
    'checkRemoteVersion',
    'clientRelativePath',
    'color',
    'convertClaudeToolChoice',
    'convertGeminiToolChoice',
    'createDrainingThrottle',
    'deepMerge',
    'delay',
    'ensureDirectory',
    'excludeKeysByYaml',
    'extractFileFromZipBuffer',
    'extractFilesFromZipBuffer',
    'findNameMatch',
    'flattenSchema',
    'formatBytes',
    'forwardFetchResponse',
    'generateTimestamp',
    'getArrayBufferSlice',
    'getBasicAuthHeader',
    'getConfig',
    'getConfigEnvKeys',
    'getConfigFilePath',
    'getConfigValue',
    'getHasIP',
    'getHexString',
    'getImageBuffers',
    'getImages',
    'getLanAddressCandidates',
    'getRequestURL',
    'getSeparator',
    'getUnavailablePinnedIPv4',
    'getUniqueName',
    'getVersion',
    'hasGitMetadataSegment',
    'hasSymbolicLinks',
    'humanizedDateTime',
    'invalidateFirefoxCache',
    'isFileURL',
    'isGitMetadataSegment',
    'isLoopbackBaseUrl',
    'isMainServerLoopbackOnly',
    'isManagedLanAddress',
    'isPathUnderParent',
    'isPublicOrDomainBaseUrl',
    'isUpdateCheckDisabled',
    'isValidUrl',
    'keyToEnv',
    'keyToLukerEnv',
    'makeHttp2Request',
    'mergeNestedObjectWithYaml',
    'mergeObjectWithYaml',
    'modelIdMatchesFamily',
    'mutateJsonString',
    'normalizeLookupText',
    'normalizeOpenAIBaseUrl',
    'normalizeZipEntryPath',
    'readAllChunks',
    'readFirstLine',
    'reloadConfigCache',
    'removeColorFormatting',
    'removeFileExtension',
    'removeOldBackups',
    'resolveBuildMetadata',
    'resolveEnvGitMetadata',
    'resolveExtensionFile',
    'resolvePathWithinParent',
    'safeReadFileSync',
    'sanitizeSafeCharacterReplacements',
    'setConfigFilePath',
    'setPermissionsSync',
    'setWindowTitle',
    'setupLogLevel',
    'stringToBool',
    'toBoolean',
    'trimTrailingSlash',
    'trimV1',
    'tryDeleteFile',
    'tryParse',
    'tryReadFileSync',
    'tryWriteFileSync',
    'urlHostnameToIPv6',
    'uuidv4',
];

const EXPECTED_USERS_EXPORTS = [
    'ENABLE_ACCOUNTS',
    'KEY_PREFIX',
    'QUOTA_ENFORCED_PATH_PREFIXES',
    'USER_BACKUP_SELECTION_DEFAULTS',
    'cleanUploads',
    'createBackupArchive',
    'enforceUserQuotaMiddleware',
    'ensurePublicDirectoriesExist',
    'getAccountVersion',
    'getAllEnabledUsers',
    'getAllUserHandles',
    'getCookieSecret',
    'getCookieSessionName',
    'getCsrfSecret',
    'getMigrationBackupDirectory',
    'getPasswordHash',
    'getPasswordSalt',
    'getSessionCookieAge',
    'getUserAvatar',
    'getUserBackupTargets',
    'getUserByHandle',
    'getUserDirectories',
    'getUserDirectoriesList',
    'initUserStorage',
    'isQuotaEnforcedRequest',
    'isRequestAdmin',
    'loginPageMiddleware',
    'migratePublicOverrides',
    'migrateSystemPrompts',
    'migrateUserData',
    'normalizeUserBackupSelection',
    'requireAdminMiddleware',
    'requireLoginMiddleware',
    'resolveUserFromBasicAuth',
    'router',
    'setUserDataMiddleware',
    'shouldRedirectToLogin',
    'toAvatarKey',
    'toKey',
    'tryAutoLogin',
    'verifySecuritySettings',
];

const EXPECTED_USERS_SUBMODULES = [
    'auth-middleware.js',
    'backup.js',
    'config.js',
    'crypto.js',
    'directories.js',
    'migrations.js',
    'quota-middleware.js',
    'security-audit.js',
    'static-router.js',
    'storage.js',
];

const EXPECTED_CHATS_EXPORTS = [
    'appendMessages',
    'branchChatAtomic',
    'convertSoloChatToGroup',
    'deleteChat',
    'deleteChatAtomic',
    'deleteChatState',
    'deleteGroupAtomic',
    'exportChat',
    'getChat',
    'getChatState',
    'getChatStateBatch',
    'getChatSummary',
    'getRecentChats',
    'importCharacterChats',
    'importGroupChat',
    'listGroupChats',
    'mergeChats',
    'patchChatState',
    'patchMessages',
    'patchMetadata',
    'renameCharacterChats',
    'renameChat',
    'renameChatAtomic',
    'resolveChatTarget',
    'saveChat',
    'searchChats',
    'setChatState',
    'splitChat',
    'updateMetadata',
];

const CHATS_LEAF_FEATURE_MODULES = [
    'atomic-branch-convert.js',
    'atomic-delete-rename.js',
    'mutations.js',
    'operations.js',
    'read.js',
    'state.js',
];

const EXPECTED_CHATS_SUBMODULES = [
    'atomic-branch-convert.js',
    'atomic-delete-rename.js',
    'backups.js',
    'common.js',
    'errors.js',
    'importers.js',
    'mutations.js',
    'operations.js',
    'read.js',
    'recent-index.js',
    'state.js',
    'transforms.js',
];

const EXPECTED_CHARACTERS_EXPORTS = [
    'batchDuplicateCharacters',
    'bulkMergeCharacterAttributes',
    'createCharacter',
    'deleteCharacter',
    'deleteCharacterState',
    'deleteCharactersBatch',
    'duplicateCharacter',
    'editCharacter',
    'editCharacterAttribute',
    'editCharacterAvatar',
    'exportCharacter',
    'getCharacter',
    'getCharacterResourceView',
    'getCharacterRuntimeMeta',
    'getCharacterSnapshot',
    'getCharacterState',
    'getCharacterStateBatch',
    'getCharactersSnapshot',
    'importCharacter',
    'listCharacterChats',
    'mergeCharacterAttributes',
    'patchCharacter',
    'patchCharacterState',
    'renameCharacter',
    'renameCharacterAtomic',
    'resolveUniqueCharacterName',
    'setCharacterState',
    'writeCharacterCard',
];

const CHARACTERS_NEW_SUBMODULES = [
    'common.js',
    'delete.js',
    'mutations.js',
    'read.js',
    'rename.js',
    'state-service.js',
];

const EXPECTED_CHARACTERS_SUBMODULES = [
    'avatar.js',
    'cache.js',
    'card-app-files.js',
    'chat-pointer.js',
    'common.js',
    'delete.js',
    'errors.js',
    'importers.js',
    'locks.js',
    'mutations.js',
    'read.js',
    'rename.js',
    'state-service.js',
    'state.js',
    'transforms.js',
];

const CHARACTERS_ALLOWED_NEW_MODULE_DEPS = {
    'common.js': [],
    'read.js': ['common.js'],
    'state-service.js': ['common.js'],
    'delete.js': ['common.js'],
    'mutations.js': ['common.js', 'read.js'],
    'rename.js': ['common.js', 'read.js'],
};

function collectJsFiles(dir) {
    const files = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            files.push(...collectJsFiles(fullPath));
        } else if (entry.isFile() && entry.name.endsWith('.js')) {
            files.push(fullPath);
        }
    }
    return files.sort();
}

function walkAst(node, visit) {
    if (!node || typeof node !== 'object') {
        return;
    }
    visit(node);
    for (const value of Object.values(node)) {
        if (Array.isArray(value)) {
            for (const item of value) {
                if (item && typeof item === 'object' && typeof item.type === 'string') {
                    walkAst(item, visit);
                }
            }
        } else if (value && typeof value === 'object' && typeof value.type === 'string') {
            walkAst(value, visit);
        }
    }
}

function resolveRelativeTarget(fromFile, specifier) {
    if (!specifier.startsWith('.')) {
        return null;
    }
    const cleanSpec = specifier.split('?')[0].split('#')[0];
    const resolved = path.resolve(path.dirname(fromFile), cleanSpec);
    const candidates = [
        resolved,
        `${resolved}.js`,
        path.join(resolved, 'index.js'),
    ];
    for (const candidate of candidates) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return candidate;
        }
    }
    return null;
}

function buildImportGraphs(rootDir) {
    const files = collectJsFiles(rootDir);
    const fileSet = new Set(files);
    const staticGraph = new Map();
    const allGraph = new Map();

    for (const file of files) {
        const source = fs.readFileSync(file, 'utf8');
        const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
        const staticEdges = new Set();
        const allEdges = new Set();

        walkAst(ast, (node) => {
            if (
                node.type === 'ImportDeclaration'
                || node.type === 'ExportAllDeclaration'
                || (node.type === 'ExportNamedDeclaration' && node.source)
            ) {
                const target = resolveRelativeTarget(file, node.source.value);
                if (target && fileSet.has(target)) {
                    staticEdges.add(target);
                    allEdges.add(target);
                }
            } else if (
                node.type === 'ImportExpression'
                && node.source?.type === 'Literal'
                && typeof node.source.value === 'string'
            ) {
                const target = resolveRelativeTarget(file, node.source.value);
                if (target && fileSet.has(target)) {
                    allEdges.add(target);
                }
            }
        });

        staticGraph.set(file, [...staticEdges].sort());
        allGraph.set(file, [...allEdges].sort());
    }

    return { staticGraph, allGraph };
}

function findSccs(graph) {
    let nextIndex = 0;
    const indices = new Map();
    const lowlinks = new Map();
    const onStack = new Set();
    const stack = [];
    const sccs = [];

    function strongConnect(node) {
        indices.set(node, nextIndex);
        lowlinks.set(node, nextIndex);
        nextIndex += 1;
        stack.push(node);
        onStack.add(node);

        for (const neighbor of graph.get(node) ?? []) {
            if (!indices.has(neighbor)) {
                strongConnect(neighbor);
                lowlinks.set(node, Math.min(lowlinks.get(node), lowlinks.get(neighbor)));
            } else if (onStack.has(neighbor)) {
                lowlinks.set(node, Math.min(lowlinks.get(node), indices.get(neighbor)));
            }
        }

        if (lowlinks.get(node) === indices.get(node)) {
            const component = [];
            while (true) {
                const member = stack.pop();
                onStack.delete(member);
                component.push(member);
                if (member === node) {
                    break;
                }
            }
            const hasSelfLoop = component.length === 1 && (graph.get(node) ?? []).includes(node);
            if (component.length > 1 || hasSelfLoop) {
                sccs.push(component.map(file => path.relative(REPO_ROOT, file)).sort());
            }
        }
    }

    for (const node of [...graph.keys()].sort()) {
        if (!indices.has(node)) {
            strongConnect(node);
        }
    }

    return sccs.sort((a, b) => a[0].localeCompare(b[0]));
}

describe('backend architecture invariants', () => {
    const { staticGraph, allGraph } = buildImportGraphs(SRC_ROOT);

    test('src/ has zero static circular dependencies', () => {
        expect(findSccs(staticGraph)).toEqual([]);
    });

    test('src/ has zero static or dynamic circular dependencies', () => {
        expect(findSccs(allGraph)).toEqual([]);
    });

    test('src/util.js preserves exact 89-export surface as a pure barrel', async () => {
        const utilModule = await import('../../src/util.js');
        expect(Object.keys(utilModule).sort()).toEqual(EXPECTED_UTIL_EXPORTS);

        const utilSource = fs.readFileSync(path.join(SRC_ROOT, 'util.js'), 'utf8');
        const lineCount = utilSource.trimEnd().split(/\r?\n/).length;
        expect(lineCount).toBeLessThanOrEqual(120);
    });

    test('extracted util and google submodules expose expected symbols and re-export identity', async () => {
        const configMod = await import('../../src/util/config.js');
        const versionDetectMod = await import('../../src/util/version-detect.js');
        const versionMod = await import('../../src/util/version.js');
        const updateCheckMod = await import('../../src/util/update-check.js');
        const updaterMod = await import('../../src/updater.js');
        const vertexHostMod = await import('../../src/google/vertex-host.js');
        const vertexEndpointMod = await import('../../src/endpoints/vertex-host.js');
        const googleApiConfigMod = await import('../../src/google/api-config.js');
        const googleEndpointMod = await import('../../src/endpoints/google.js');

        expect(Object.keys(configMod).sort()).toEqual([
            'getBasicAuthHeader',
            'getConfig',
            'getConfigEnvKeys',
            'getConfigFilePath',
            'getConfigValue',
            'isUpdateCheckDisabled',
            'keyToEnv',
            'keyToLukerEnv',
            'reloadConfigCache',
            'setConfigFilePath',
            'setupLogLevel',
        ]);

        expect(Object.keys(versionMod).sort()).toEqual([
            'getVersion',
            'resolveBuildMetadata',
            'resolveEnvGitMetadata',
        ]);

        expect(Object.keys(updateCheckMod).sort()).toEqual([
            'checkRemoteVersion',
        ]);

        expect(updaterMod.getGitHubRepository).toBe(versionDetectMod.getGitHubRepository);
        expect(updaterMod.detectNpmGlobalPrefix).toBe(versionDetectMod.detectNpmGlobalPrefix);
        expect(updaterMod.resolveGitRemoteAndDefaultBranch).toBe(versionDetectMod.resolveGitRemoteAndDefaultBranch);

        expect(Object.keys(vertexHostMod).sort()).toEqual([
            'getVertexApiHost',
            'normalizeVertexRegion',
        ]);
        expect(vertexEndpointMod.normalizeVertexRegion).toBe(vertexHostMod.normalizeVertexRegion);
        expect(vertexEndpointMod.getVertexApiHost).toBe(vertexHostMod.getVertexApiHost);

        expect(Object.keys(googleApiConfigMod).sort()).toEqual([
            'generateJWTToken',
            'getAccessToken',
            'getGoogleApiConfig',
            'getProjectIdFromServiceAccount',
            'getVertexAIAuth',
        ]);
        expect(googleEndpointMod.getVertexAIAuth).toBe(googleApiConfigMod.getVertexAIAuth);
        expect(googleEndpointMod.generateJWTToken).toBe(googleApiConfigMod.generateJWTToken);
        expect(googleEndpointMod.getAccessToken).toBe(googleApiConfigMod.getAccessToken);
        expect(googleEndpointMod.getProjectIdFromServiceAccount).toBe(googleApiConfigMod.getProjectIdFromServiceAccount);
        expect(googleEndpointMod.getGoogleApiConfig).toBe(googleApiConfigMod.getGoogleApiConfig);
    });

    test('src/users.js preserves exact 41-export surface as a thin barrel', async () => {
        const usersModule = await import('../../src/users.js');
        expect(Object.keys(usersModule).sort()).toEqual(EXPECTED_USERS_EXPORTS);

        const usersSource = fs.readFileSync(path.join(SRC_ROOT, 'users.js'), 'utf8');
        const lineCount = usersSource.trimEnd().split(/\r?\n/).length;
        expect(lineCount).toBeLessThanOrEqual(150);
    });

    test('src/users/ contains the 10 submodules and isolates endpoints imports to static-router.js', () => {
        const usersDir = path.join(SRC_ROOT, 'users');
        expect(fs.existsSync(usersDir)).toBe(true);

        const actualFiles = fs.readdirSync(usersDir)
            .filter(name => name.endsWith('.js'))
            .sort();
        expect(actualFiles).toEqual(EXPECTED_USERS_SUBMODULES);

        const endpointsImporters = [];
        for (const name of actualFiles) {
            const fullPath = path.join(usersDir, name);
            const source = fs.readFileSync(fullPath, 'utf8');
            const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
            walkAst(ast, (node) => {
                if (
                    node.type === 'ImportDeclaration'
                    || node.type === 'ExportAllDeclaration'
                    || (node.type === 'ExportNamedDeclaration' && node.source)
                    || (node.type === 'ImportExpression' && node.source?.type === 'Literal' && typeof node.source.value === 'string')
                ) {
                    const spec = node.source.value;
                    if (typeof spec === 'string' && spec.startsWith('../endpoints/')) {
                        endpointsImporters.push(name);
                    }
                }
            });
        }
        expect([...new Set(endpointsImporters)].sort()).toEqual(['static-router.js']);
    });

    test('src/server-startup.js preserves exact 3-export surface as a thin barrel and src/server-main.js is slim', async () => {
        const serverStartupModule = await import('../../src/server-startup.js');
        expect(Object.keys(serverStartupModule).sort()).toEqual([
            'ServerStartup',
            'invalidateSkillMemoryIndex',
            'setupPrivateEndpoints',
        ]);

        const serverStartupSource = fs.readFileSync(path.join(SRC_ROOT, 'server-startup.js'), 'utf8');
        const serverStartupLines = serverStartupSource.trimEnd().split(/\r?\n/).length;
        expect(serverStartupLines).toBeLessThanOrEqual(30);

        const serverMainSource = fs.readFileSync(path.join(SRC_ROOT, 'server-main.js'), 'utf8');
        const serverMainLines = serverMainSource.trimEnd().split(/\r?\n/).length;
        expect(serverMainLines).toBeLessThanOrEqual(90);
    });

    test('src/chats/service.js preserves exact 29-export surface as a pure barrel with acyclic star-DAG submodules', async () => {
        const chatsServiceModule = await import('../../src/chats/service.js');
        expect(Object.keys(chatsServiceModule).sort()).toEqual(EXPECTED_CHATS_EXPORTS);

        const serviceSource = fs.readFileSync(path.join(SRC_ROOT, 'chats', 'service.js'), 'utf8');
        const serviceLines = serviceSource.trimEnd().split(/\r?\n/).length;
        expect(serviceLines).toBeLessThanOrEqual(90);

        const chatsDir = path.join(SRC_ROOT, 'chats');
        const actualSubmodules = fs.readdirSync(chatsDir)
            .filter(name => name.endsWith('.js') && name !== 'service.js')
            .sort();
        expect(actualSubmodules).toEqual(EXPECTED_CHATS_SUBMODULES);

        for (const name of actualSubmodules) {
            const source = fs.readFileSync(path.join(chatsDir, name), 'utf8');
            const lines = source.trimEnd().split(/\r?\n/).length;
            expect({ file: name, overLimit: lines > 900 ? lines : false }).toEqual({
                file: name,
                overLimit: false,
            });
        }

        const leafSet = new Set(CHATS_LEAF_FEATURE_MODULES.map(name => path.join(chatsDir, name)));
        const crossEdges = [];
        for (const name of CHATS_LEAF_FEATURE_MODULES) {
            const fullPath = path.join(chatsDir, name);
            for (const dep of allGraph.get(fullPath) ?? []) {
                if (leafSet.has(dep)) {
                    crossEdges.push(`${name} -> ${path.basename(dep)}`);
                }
            }
        }
        expect(crossEdges).toEqual([]);
    });

    test('src/characters/service.js preserves exact 28-export surface as a pure barrel with acyclic layered-DAG submodules', async () => {
        const charactersServiceModule = await import('../../src/characters/service.js');
        expect(Object.keys(charactersServiceModule).sort()).toEqual(EXPECTED_CHARACTERS_EXPORTS);

        const serviceSource = fs.readFileSync(path.join(SRC_ROOT, 'characters', 'service.js'), 'utf8');
        const serviceLines = serviceSource.trimEnd().split(/\r?\n/).length;
        expect(serviceLines).toBeLessThanOrEqual(90);

        const charactersDir = path.join(SRC_ROOT, 'characters');
        const actualSubmodules = fs.readdirSync(charactersDir)
            .filter(name => name.endsWith('.js') && name !== 'service.js')
            .sort();
        expect(actualSubmodules).toEqual(EXPECTED_CHARACTERS_SUBMODULES);

        for (const name of CHARACTERS_NEW_SUBMODULES) {
            const source = fs.readFileSync(path.join(charactersDir, name), 'utf8');
            const lines = source.trimEnd().split(/\r?\n/).length;
            expect({ file: name, overLimit: lines > 900 ? lines : false }).toEqual({
                file: name,
                overLimit: false,
            });
        }

        const serviceFile = path.join(charactersDir, 'service.js');
        const newModuleSet = new Set(CHARACTERS_NEW_SUBMODULES.map(name => path.join(charactersDir, name)));
        const disallowedEdges = [];
        for (const name of actualSubmodules) {
            const fullPath = path.join(charactersDir, name);
            const allowedDeps = new Set(CHARACTERS_ALLOWED_NEW_MODULE_DEPS[name] ?? []);
            for (const dep of allGraph.get(fullPath) ?? []) {
                if (dep === serviceFile) {
                    disallowedEdges.push(`${name} -> service.js`);
                } else if (newModuleSet.has(fullPath) && newModuleSet.has(dep) && !allowedDeps.has(path.basename(dep))) {
                    disallowedEdges.push(`${name} -> ${path.basename(dep)}`);
                }
            }
        }
        expect(disallowedEdges).toEqual([]);
    });
});
