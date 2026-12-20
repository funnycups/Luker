export { color, removeColorFormatting, getSeparator, setWindowTitle } from './util/terminal.js';

export {
    delay,
    createDrainingThrottle,
    getHexString,
    formatBytes,
    normalizeLookupText,
    findNameMatch,
    readAllChunks,
    getArrayBufferSlice,
    deepMerge,
    uuidv4,
    humanizedDateTime,
    tryParse,
    getUniqueName,
    sanitizeSafeCharacterReplacements,
    removeFileExtension,
    generateTimestamp,
    trimV1,
    modelIdMatchesFamily,
    normalizeOpenAIBaseUrl,
    trimTrailingSlash,
    toBoolean,
    stringToBool,
    mutateJsonString,
} from './util/primitives.js';

export {
    clientRelativePath,
    isPathUnderParent,
    isGitMetadataSegment,
    hasGitMetadataSegment,
    resolvePathWithinParent,
    isFileURL,
    getRequestURL,
} from './util/paths.js';

export {
    extractFileFromZipBuffer,
    normalizeZipEntryPath,
    extractFilesFromZipBuffer,
    getImageBuffers,
} from './util/zip.js';

export { mergeObjectWithYaml, mergeNestedObjectWithYaml, excludeKeysByYaml } from './util/yaml.js';

export {
    isValidUrl,
    urlHostnameToIPv6,
    canResolve,
    getHasIP,
    getLanAddressCandidates,
    isManagedLanAddress,
    isLoopbackBaseUrl,
    isMainServerLoopbackOnly,
    isPublicOrDomainBaseUrl,
    getUnavailablePinnedIPv4,
    buildLanUrlCandidateDetails,
    buildLanBaseUrlCandidates,
} from './util/lan-network.js';

export {
    flattenSchema,
    buildGeminiFunctionDeclaration,
    convertGeminiToolChoice,
    buildClaudeTool,
    convertClaudeToolChoice,
} from './util/tool-schemas.js';

export { Cache, MemoryLimitedMap } from './util/cache.js';

export {
    keyToEnv,
    keyToLukerEnv,
    getConfigEnvKeys,
    setConfigFilePath,
    getConfigFilePath,
    getConfig,
    getConfigValue,
    getBasicAuthHeader,
    isUpdateCheckDisabled,
    reloadConfigCache,
    setupLogLevel,
} from './util/config.js';

export {
    ensureDirectory,
    removeOldBackups,
    getImages,
    safeReadFileSync,
    setPermissionsSync,
    tryWriteFileSync,
    tryReadFileSync,
    tryDeleteFile,
    readFirstLine,
    hasSymbolicLinks,
    resolveExtensionFile,
} from './util/fs.js';

export { forwardFetchResponse, makeHttp2Request, invalidateFirefoxCache } from './util/http.js';

export { resolveEnvGitMetadata, resolveBuildMetadata, getVersion } from './util/version.js';

export { checkRemoteVersion } from './util/update-check.js';
