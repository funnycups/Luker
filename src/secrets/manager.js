import fs from 'node:fs';
import path from 'node:path';

import { sync as writeFileAtomicSync } from 'write-file-atomic';

import { StorageReadOnlyError } from '../storage/errors.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { color, getConfigValue, uuidv4 } from '../util.js';

export const SECRETS_FILE = 'secrets.json';
export const SECRET_KEYS = {
    _MIGRATED: '_migrated',
    HORDE: 'api_key_horde',
    MANCER: 'api_key_mancer',
    VLLM: 'api_key_vllm',
    APHRODITE: 'api_key_aphrodite',
    TABBY: 'api_key_tabby',
    OPENAI: 'api_key_openai',
    NOVEL: 'api_key_novel',
    CLAUDE: 'api_key_claude',
    DEEPL: 'deepl',
    LIBRE: 'libre',
    LIBRE_URL: 'libre_url',
    LINGVA_URL: 'lingva_url',
    OPENROUTER: 'api_key_openrouter',
    AI21: 'api_key_ai21',
    ONERING_URL: 'oneringtranslator_url',
    DEEPLX_URL: 'deeplx_url',
    MAKERSUITE: 'api_key_makersuite',
    VERTEXAI: 'api_key_vertexai',
    SERPAPI: 'api_key_serpapi',
    TOGETHERAI: 'api_key_togetherai',
    MISTRALAI: 'api_key_mistralai',
    CUSTOM: 'api_key_custom',
    OPENAI_RESPONSES: 'api_key_openai_responses',
    OOBA: 'api_key_ooba',
    INFERMATICAI: 'api_key_infermaticai',
    DREAMGEN: 'api_key_dreamgen',
    NOMICAI: 'api_key_nomicai',
    KOBOLDCPP: 'api_key_koboldcpp',
    LLAMACPP: 'api_key_llamacpp',
    COHERE: 'api_key_cohere',
    JINA: 'api_key_jina',
    PERPLEXITY: 'api_key_perplexity',
    GROQ: 'api_key_groq',
    AZURE_TTS: 'api_key_azure_tts',
    FEATHERLESS: 'api_key_featherless',
    HUGGINGFACE: 'api_key_huggingface',
    STABILITY: 'api_key_stability',
    CUSTOM_OPENAI_TTS: 'api_key_custom_openai_tts',
    CUSTOM_OPENAI_SD: 'api_key_custom_openai_sd',
    TAVILY: 'api_key_tavily',
    CHUTES: 'api_key_chutes',
    ELECTRONHUB: 'api_key_electronhub',
    NANOGPT: 'api_key_nanogpt',
    BFL: 'api_key_bfl',
    COMFY_RUNPOD: 'api_key_comfy_runpod',
    FALAI: 'api_key_falai',
    GENERIC: 'api_key_generic',
    DEEPSEEK: 'api_key_deepseek',
    DEEPSEEK_SEARCH: 'api_key_deepseek_search',
    SERPER: 'api_key_serper',
    BRAVE_SEARCH: 'api_key_brave_search',
    EXA: 'api_key_exa',
    AIMLAPI: 'api_key_aimlapi',
    XAI: 'api_key_xai',
    FIREWORKS: 'api_key_fireworks',
    VERTEXAI_SERVICE_ACCOUNT: 'vertexai_service_account_json',
    MINIMAX: 'api_key_minimax',
    MINIMAX_GROUP_ID: 'minimax_group_id',
    MOONSHOT: 'api_key_moonshot',
    AZURE_OPENAI: 'api_key_azure_openai',
    ZAI: 'api_key_zai',
    ZAI_SEARCH: 'api_key_zai_search',
    SILICONFLOW: 'api_key_siliconflow',
    ELEVENLABS: 'api_key_elevenlabs',
    FISH_AUDIO: 'api_key_fish_audio',
    POLLINATIONS: 'api_key_pollinations',
    VOLCENGINE_APP_ID: 'volcengine_app_id',
    VOLCENGINE_ACCESS_KEY: 'volcengine_access_key',
    WORKERS_AI: 'api_key_workers_ai',
    VOXSHERPA: 'api_key_voxsherpa',
};

const BUILTIN_SECRET_KEYS = Object.freeze(
    Object.values(SECRET_KEYS).filter(k => k !== SECRET_KEYS._MIGRATED),
);
const BUILTIN_SECRET_KEY_SET = new Set(BUILTIN_SECRET_KEYS);
const FORBIDDEN_SECRET_KEYS = new Set(['__proto__', 'constructor', 'prototype', SECRET_KEYS._MIGRATED]);
const SAFE_CUSTOM_SECRET_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const SAFE_HOST_AUTHORITY_RE = /^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9._-]+)(?::\d+)?$/;

function isValidHostSecretSuffix(hostPart) {
    if (!hostPart || hostPart.startsWith('.') || hostPart.includes('..') || !SAFE_HOST_AUTHORITY_RE.test(hostPart)) {
        return false;
    }
    try {
        const parsed = new URL(`http://${hostPart}`);
        return parsed.pathname === '/'
            && !parsed.username
            && !parsed.password
            && !parsed.search
            && !parsed.hash;
    } catch {
        return false;
    }
}

export function isAllowedSecretKey(key) {
    if (typeof key !== 'string' || !key) {
        return false;
    }
    if (key.startsWith('_') || key.includes('..') || FORBIDDEN_SECRET_KEYS.has(key) || key in Object.prototype) {
        return false;
    }
    if (key.startsWith(HOST_SECRET_PREFIX)) {
        return isValidHostSecretSuffix(key.slice(HOST_SECRET_PREFIX.length));
    }
    return BUILTIN_SECRET_KEY_SET.has(key) || SAFE_CUSTOM_SECRET_KEY_RE.test(key);
}

function assertAllowedSecretKey(key) {
    if (!isAllowedSecretKey(key)) {
        throw new Error(`Invalid secret key: ${String(key)}`);
    }
}

export function parseStrictSecretId(source) {
    const raw = source?.body ? source.body.strict_secret_id : source;
    return raw === true || raw === 'true';
}

/**
 * @typedef {object} SecretValue
 * @property {string} id The unique identifier for the secret
 * @property {string} value The secret value
 * @property {string} label The label for the secret
 * @property {boolean} active Whether the secret is currently active
 */

/**
 * @typedef {object} SecretState
 * @property {string} id The unique identifier for the secret
 * @property {string} value The secret value, masked for security
 * @property {string} label The label for the secret
 * @property {boolean} active Whether the secret is currently active
 */

/**
 * @typedef {Record<string, SecretState[]|null>} SecretStateMap
 */

/**
 * @typedef {{[key: string]: SecretValue[]}} SecretKeys
 * @typedef {{[key: string]: string}} FlatSecretKeys
 */

/**
 * Prefix of the keys that are saved for one host. The rest of the name is the host.
 * Such a key is only ever sent to that host (see provider-request.js).
 */
export const HOST_SECRET_PREFIX = 'api_key_host_';

/**
 * Gets the name of the secret that holds the key for a host.
 * @param {string} host Host name, with the port if there is one
 * @returns {string} Secret key name
 */
export function getHostSecretKey(host) {
    return HOST_SECRET_PREFIX + String(host).toLowerCase();
}

// Keys that are safe to expose even when allowKeysExposure is false.
export const EXPORTABLE_KEYS = [
    SECRET_KEYS.LIBRE_URL,
    SECRET_KEYS.LINGVA_URL,
    SECRET_KEYS.ONERING_URL,
    SECRET_KEYS.DEEPLX_URL,
];

export const allowKeysExposure = !!getConfigValue('allowKeysExposure', false, 'boolean');

/**
 * Returns whether non-exportable secret values may be exposed via API responses.
 * Read dynamically so config reloads take effect without restarting.
 * @returns {boolean}
 */
export function isKeysExposureAllowed() {
    return !!getConfigValue('allowKeysExposure', false, 'boolean');
}

function assertSecretsWritable() {
    assertWritable();
}

/**
 * Manages per-user secret storage in `secrets.json`.
 */
export class SecretManager {
    /**
     * @param {import('../users.js').UserDirectoryList} directories
     */
    constructor(directories) {
        this.directories = directories;
        this.filePath = path.join(directories.root, SECRETS_FILE);
        this.defaultSecrets = {};
    }

    /**
     * Ensures the secrets file exists, creating an empty one if necessary.
     * @private
     */
    _ensureSecretsFile() {
        if (!fs.existsSync(this.filePath)) {
            writeFileAtomicSync(this.filePath, JSON.stringify(this.defaultSecrets), 'utf-8');
        }
    }

    /**
     * Reads and parses the secrets file.
     * @private
     * @returns {SecretKeys}
     */
    _readSecretsFile() {
        this._ensureSecretsFile();
        const fileContents = fs.readFileSync(this.filePath, 'utf-8');
        return /** @type {SecretKeys} */ (JSON.parse(fileContents));
    }

    /**
     * Writes secrets to the file atomically.
     * @private
     * @param {SecretKeys} secrets
     */
    _writeSecretsFile(secrets) {
        writeFileAtomicSync(this.filePath, JSON.stringify(secrets, null, 4), 'utf-8');
    }

    /**
     * Deactivates all secrets for a given key.
     * @private
     * @param {SecretValue[]} secretArray
     */
    _deactivateAllSecrets(secretArray) {
        secretArray.forEach(secret => {
            secret.active = false;
        });
    }

    /**
     * Validates that the secret key exists and has valid structure.
     * @private
     * @param {SecretKeys} secrets
     * @param {string} key
     * @returns {boolean}
     */
    _validateSecretKey(secrets, key) {
        return Object.hasOwn(secrets, key) && Array.isArray(secrets[key]);
    }

    /**
     * Masks a secret value with asterisks in the middle.
     * @param {string} value The secret value to mask
     * @param {string} key The secret key
     * @returns {string} A masked version of the value for peeking
     */
    getMaskedValue(value, key) {
        if (isKeysExposureAllowed() || EXPORTABLE_KEYS.includes(key)) {
            return value;
        }
        const threshold = 10;
        const exposedChars = 3;
        const placeholder = '*';
        if (value.length <= threshold) {
            return placeholder.repeat(threshold);
        }
        const visibleEnd = value.slice(-exposedChars);
        const maskedMiddle = placeholder.repeat(threshold - exposedChars);
        return `${maskedMiddle}${visibleEnd}`;
    }

    /**
     * Writes a secret to the secrets file.
     * @param {string} key Secret key
     * @param {string} value Secret value
     * @param {string} [label='Unlabeled'] Label for the secret
     * @param {object} [options] Write options
     * @param {boolean} [options.activate=true] Whether to mark the newly created secret as active
     * @returns {string} The ID of the newly created secret
     */
    writeSecret(key, value, label = 'Unlabeled', { activate = true } = {}) {
        assertAllowedSecretKey(key);
        assertSecretsWritable();
        const secrets = this._readSecretsFile();

        if (!Object.hasOwn(secrets, key) || !Array.isArray(secrets[key])) {
            secrets[key] = [];
        }

        const shouldActivate = activate !== false;
        if (shouldActivate) {
            this._deactivateAllSecrets(secrets[key]);
        }

        const secret = {
            id: uuidv4(),
            value: value,
            label: label,
            active: shouldActivate,
        };
        secrets[key].push(secret);

        this._writeSecretsFile(secrets);
        return secret.id;
    }

    /**
     * Deletes a secret from the secrets file by its ID.
     * @param {string} key Secret key
     * @param {string?} id Secret ID to delete
     */
    deleteSecret(key, id) {
        assertAllowedSecretKey(key);
        assertSecretsWritable();
        if (!fs.existsSync(this.filePath)) {
            return;
        }

        const secrets = this._readSecretsFile();

        if (!this._validateSecretKey(secrets, key)) {
            return;
        }

        const secretArray = secrets[key];
        const targetIndex = secretArray.findIndex(s => id ? s.id === id : s.active);

        if (targetIndex !== -1) {
            secretArray.splice(targetIndex, 1);
        }

        if (secretArray.length && !secretArray.some(s => s.active)) {
            secretArray[0].active = true;
        }

        if (secretArray.length === 0) {
            delete secrets[key];
        }

        this._writeSecretsFile(secrets);
    }

    /**
     * Reads the active secret value for a given key.
     * @param {string} key Secret key
     * @param {string?} id ID of the secret to read (optional)
     * @returns {string} Secret value or empty string if not found
     */
    readSecret(key, id) {
        if (!isAllowedSecretKey(key) || !fs.existsSync(this.filePath)) {
            return '';
        }

        const secrets = this._readSecretsFile();
        if (!Object.hasOwn(secrets, key)) {
            return '';
        }
        const secretArray = secrets[key];

        if (Array.isArray(secretArray) && secretArray.length > 0) {
            const activeSecret = secretArray.find(s => id ? s.id === id : s.active);
            return activeSecret?.value || '';
        }

        return '';
    }

    /**
     * Activates a specific secret by ID for a given key.
     * @param {string} key Secret key to rotate
     * @param {string} id ID of the secret to activate
     */
    rotateSecret(key, id) {
        assertAllowedSecretKey(key);
        assertSecretsWritable();
        if (!fs.existsSync(this.filePath)) {
            return;
        }

        const secrets = this._readSecretsFile();

        if (!this._validateSecretKey(secrets, key)) {
            return;
        }

        const secretArray = secrets[key];
        const targetIndex = secretArray.findIndex(s => s.id === id);

        if (targetIndex === -1) {
            console.warn(`Secret with ID ${id} not found for key ${key}`);
            return;
        }

        this._deactivateAllSecrets(secretArray);
        secretArray[targetIndex].active = true;

        this._writeSecretsFile(secrets);
    }

    /**
     * Renames a secret by its ID.
     * @param {string} key Secret key to rename
     * @param {string} id ID of the secret to rename
     * @param {string} label New label for the secret
     */
    renameSecret(key, id, label) {
        assertAllowedSecretKey(key);
        assertSecretsWritable();
        const secrets = this._readSecretsFile();

        if (!this._validateSecretKey(secrets, key)) {
            return;
        }

        const secretArray = secrets[key];
        const targetIndex = secretArray.findIndex(s => s.id === id);

        if (targetIndex === -1) {
            console.warn(`Secret with ID ${id} not found for key ${key}`);
            return;
        }

        secretArray[targetIndex].label = label;
        this._writeSecretsFile(secrets);
    }

    /**
     * Gets the state of all secrets (masked values and active flags).
     * @returns {SecretStateMap} Secret state
     */
    getSecretState() {
        const secrets = fs.existsSync(this.filePath) ? this._readSecretsFile() : {};
        /** @type {SecretStateMap} */
        const state = {};
        const extraKeys = Object.keys(secrets)
            .filter(key => !BUILTIN_SECRET_KEY_SET.has(key) && isAllowedSecretKey(key))
            .sort();

        for (const key of [...BUILTIN_SECRET_KEYS, ...extraKeys]) {
            const value = Object.hasOwn(secrets, key) ? secrets[key] : undefined;
            if (Array.isArray(value) && value.length > 0) {
                state[key] = value.map(secret => ({
                    id: secret.id,
                    value: this.getMaskedValue(secret.value, key),
                    label: secret.label,
                    active: secret.active,
                }));
            } else {
                state[key] = null;
            }
        }

        return state;
    }

    /**
     * Gets all secrets (for admin viewing).
     * @returns {SecretKeys} All secrets
     */
    getAllSecrets() {
        if (!fs.existsSync(this.filePath)) {
            return {};
        }
        return this._readSecretsFile();
    }

    /**
     * Migrates legacy flat secrets format to array-per-key format.
     */
    migrateFlatSecrets() {
        assertSecretsWritable();
        if (!fs.existsSync(this.filePath)) {
            return;
        }

        const fileContents = fs.readFileSync(this.filePath, 'utf8');
        const secrets = /** @type {FlatSecretKeys} */ (JSON.parse(fileContents));
        const values = Object.values(secrets);

        if ((Object.hasOwn(secrets, SECRET_KEYS._MIGRATED) && secrets[SECRET_KEYS._MIGRATED]) || values.length === 0 || values.some(v => Array.isArray(v))) {
            return;
        }

        /** @type {SecretKeys} */
        const migratedSecrets = {};

        for (const [key, value] of Object.entries(secrets)) {
            if (!isAllowedSecretKey(key)) {
                continue;
            }
            if (typeof value === 'string' && value.trim()) {
                migratedSecrets[key] = [{
                    id: uuidv4(),
                    value: value,
                    label: key,
                    active: true,
                }];
            }
        }

        migratedSecrets[SECRET_KEYS._MIGRATED] = [];

        const backupFilePath = path.join(this.directories.backups, `secrets_migration_${Date.now()}.json`);
        fs.cpSync(this.filePath, backupFilePath);

        this._writeSecretsFile(migratedSecrets);
        console.info(color.green('Secrets migrated successfully, old secrets backed up to:'), backupFilePath);
    }
}

/**
 * Writes a secret to the secrets file.
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @param {string} key Secret key
 * @param {string} value Secret value
 */
export function writeSecret(directories, key, value) {
    return new SecretManager(directories).writeSecret(key, value);
}

/**
 * Deletes a secret from the secrets file.
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @param {string} key Secret key
 */
export function deleteSecret(directories, key) {
    return new SecretManager(directories).deleteSecret(key, null);
}

/**
 * Reads a secret from the secrets file.
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @param {string} key Secret key
 * @param {string?} [id] Secret ID
 * @returns {string} Secret value
 */
export function readSecret(directories, key, id = null) {
    return new SecretManager(directories).readSecret(key, id);
}

/**
 * Reads boolean presence state per secret key.
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @returns {Record<string, boolean>} Secret state
 */
export function readSecretState(directories) {
    const state = new SecretManager(directories).getSecretState();
    const result = /** @type {Record<string, boolean>} */ ({});
    for (const [key, entries] of Object.entries(state)) {
        result[key] = Array.isArray(entries) && entries.length > 0;
    }
    return result;
}

/**
 * Reads all active secrets as a flat key-to-value map.
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @returns {Record<string, string>} Secrets
 */
export function getAllSecrets(directories) {
    const secrets = new SecretManager(directories).getAllSecrets();
    const result = /** @type {Record<string, string>} */ ({});
    for (const [key, values] of Object.entries(secrets)) {
        if (!isAllowedSecretKey(key)) {
            continue;
        }
        if (Array.isArray(values) && values.length > 0) {
            const activeSecret = values.find(secret => secret.active);
            if (activeSecret) {
                result[key] = activeSecret.value;
            }
        }
    }
    return result;
}

/**
 * Error thrown when a request or store-level secret lookup fails strict validation or lookup.
 */
export class SecretResolutionError extends Error {
    /**
     * @param {number} [status=400] HTTP status code
     * @param {'invalid_secret_id' | 'secret_not_found' | 'secret_missing'} [code='invalid_secret_id'] Machine-readable error code
     * @param {string} [message='Failed to resolve secret.'] Actionable error message without secret values
     */
    constructor(status = 400, code = 'invalid_secret_id', message = 'Failed to resolve secret.') {
        super(message);
        this.name = 'SecretResolutionError';
        this.status = status;
        this.code = code;
    }
}

/**
 * Validates an explicit secret id value without coercing non-strings or blank strings.
 * @param {unknown} raw
 * @returns {string} Trimmed secret id, or empty string when absent (`undefined`, `null`, `''`).
 */
function validateExplicitSecretId(raw) {
    if (raw === undefined || raw === null || raw === '') {
        return '';
    }
    if (typeof raw !== 'string') {
        throw new SecretResolutionError(400, 'invalid_secret_id', 'secret_id must be a string.');
    }
    const trimmed = raw.trim();
    if (!trimmed) {
        throw new SecretResolutionError(400, 'invalid_secret_id', 'secret_id must not be blank.');
    }
    return trimmed;
}

/**
 * Extracts and validates the requested secret id from an incoming request body.
 * Prefers `secret_id` over `secretId` when defined as an own property.
 * @param {import('express').Request | undefined} request
 * @returns {string} Trimmed secret id, or empty string when omitted, null, or empty.
 */
export function parseRequestedSecretId(request) {
    const body = request?.body;
    if (!body || typeof body !== 'object') {
        return '';
    }
    if (Object.hasOwn(body, 'secret_id') && body.secret_id !== undefined) {
        return validateExplicitSecretId(body.secret_id);
    }
    if (Object.hasOwn(body, 'secretId') && body.secretId !== undefined) {
        return validateExplicitSecretId(body.secretId);
    }
    return '';
}

/**
 * Strictly resolves a secret value from user storage without falling back to the active
 * secret when an explicit `secretId` is supplied.
 * @param {object} params
 * @param {import('../users.js').UserDirectoryList} params.directories User directories
 * @param {string} params.key Primary SECRET_KEYS entry
 * @param {string | null} [params.secretId=''] Optional explicit secret id
 * @param {string[]} [params.fallbackKeys=[]] Additional SECRET_KEYS entries to check in order
 * @param {boolean} [params.required=false] Throw `secret_missing` when active lookup finds nothing
 * @param {boolean} [params.strictSecretId=false] Forbid fallback to active global secret when `secretId` is empty
 * @returns {string} Resolved secret value, or empty string when not required and absent
 */
export function resolveSecretValue({ directories, key, secretId = '', fallbackKeys = [], required = false, strictSecretId = false }) {
    const normalizedSecretId = validateExplicitSecretId(secretId);
    const keys = [...new Set([key, ...fallbackKeys].filter(Boolean))];

    if (normalizedSecretId) {
        for (const candidateKey of keys) {
            const value = readSecret(directories, candidateKey, normalizedSecretId);
            if (value) {
                return value;
            }
        }
        throw new SecretResolutionError(
            400,
            'secret_not_found',
            `Secret "${normalizedSecretId}" was not found for ${keys.join(', ')}.`,
        );
    }

    if (strictSecretId) {
        if (required) {
            throw new SecretResolutionError(
                400,
                'secret_missing',
                `No API key bound to profile for ${keys.join(', ')}.`,
            );
        }
        return '';
    }

    for (const candidateKey of keys) {
        const value = readSecret(directories, candidateKey);
        if (value) {
            return value;
        }
    }

    if (required) {
        throw new SecretResolutionError(
            400,
            'secret_missing',
            `No API key configured for ${keys.join(', ')}.`,
        );
    }

    return '';
}

/**
 * Resolves a secret for an Express request using strict `secret_id` semantics.
 * @param {import('express').Request} request
 * @param {string} key Primary SECRET_KEYS entry
 * @param {object} [options]
 * @param {boolean} [options.required=false] Throw `secret_missing` when active lookup finds nothing
 * @param {string[]} [options.fallbackKeys=[]] Additional SECRET_KEYS entries to check in order
 * @param {string | null} [options.secretId] Explicit override; passing `null`, `undefined`, or `''` reads the active secret
 * @param {boolean} [options.strictSecretId] Explicit override forbidding active global fallback when `secretId` is empty
 * @returns {string} Resolved secret value, or empty string when not required and absent
 */
export function resolveRequestSecret(request, key, options = {}) {
    const { required = false, fallbackKeys = [] } = options;
    const directories = request.user.directories;
    const secretId = Object.hasOwn(options, 'secretId')
        ? validateExplicitSecretId(options.secretId)
        : parseRequestedSecretId(request);
    const strictSecretId = Object.hasOwn(options, 'strictSecretId')
        ? Boolean(options.strictSecretId)
        : parseStrictSecretId(request);

    return resolveSecretValue({ directories, key, secretId, fallbackKeys, required, strictSecretId });
}

/**
 * Express middleware that requires and attaches a strictly resolved secret to `req.resolvedSecret`.
 * @param {string} key Primary SECRET_KEYS entry
 * @param {object} [options]
 * @param {string[]} [options.fallbackKeys=[]] Additional SECRET_KEYS entries to check in order
 * @param {number} [options.missingStatus] Optional HTTP status override applied only for `secret_missing`
 * @returns {import('express').RequestHandler}
 */
export function requireRequestSecret(key, options = {}) {
    const { fallbackKeys = [], missingStatus } = options;
    return (req, res, next) => {
        try {
            req.resolvedSecret = resolveRequestSecret(req, key, { required: true, fallbackKeys });
            return next();
        } catch (error) {
            if (error instanceof SecretResolutionError) {
                const status = error.code === 'secret_missing' && missingStatus !== undefined
                    ? missingStatus
                    : error.status;
                console.warn(`Secret resolution rejected for ${key}: ${error.message}`);
                return res.status(status).json({ error: error.message });
            }
            throw error;
        }
    };
}

/**
 * Migrates legacy flat secrets format to array-per-key format for all user directories.
 * @param {import('../users.js').UserDirectoryList[]} directoriesList User directories
 */
export function migrateFlatSecrets(directoriesList) {
    for (const directories of directoriesList) {
        try {
            const manager = new SecretManager(directories);
            manager.migrateFlatSecrets();
        } catch (error) {
            if (error instanceof StorageReadOnlyError) {
                throw error;
            }
            console.warn(color.red(`Failed to migrate secrets for ${directories.root}:`), error);
        }
    }
}
