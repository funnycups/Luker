import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { Buffer } from 'node:buffer';

import yaml from 'yaml';
import _ from 'lodash';

import { LOG_LEVELS } from '../constants.js';
import { color } from './terminal.js';
import { toBoolean, tryParse } from './primitives.js';

/**
 * Parsed config object.
 */
let CACHED_CONFIG = null;
let CONFIG_PATH = null;

const LOG_LEVEL_GUARD = Symbol.for('luker.logLevel.guard');
const LOG_LEVEL_INNER = Symbol.for('luker.logLevel.inner');
let activeMinLogLevel = LOG_LEVELS.DEBUG;
let logLevelInstalled = false;

function hasLogLevelGuard(fn) {
    const seen = new Set();
    let current = fn;
    while (typeof current === 'function' && !seen.has(current)) {
        seen.add(current);
        if (current[LOG_LEVEL_GUARD] === true) {
            return true;
        }
        current = current[LOG_LEVEL_INNER];
    }
    return false;
}

/**
 * Converts a configuration key to an environment variable key.
 * @param {string} key Configuration key
 * @returns {string} Environment variable key
 * @example keyToEnv('extensions.models.speechToText') // 'SILLYTAVERN_EXTENSIONS_MODELS_SPEECHTOTEXT'
 */
export const keyToEnv = (key) => 'SILLYTAVERN_' + String(key).toUpperCase().replace(/\./g, '_');

/**
 * Converts a configuration key to a Luker-prefixed environment variable key.
 * @param {string} key Configuration key
 * @returns {string} Environment variable key
 * @example keyToLukerEnv('disableUpdateCheck') // 'LUKER_DISABLEUPDATECHECK'
 */
export const keyToLukerEnv = (key) => 'LUKER_' + String(key).toUpperCase().replace(/\./g, '_');

/**
 * Upper-cases a key and splits camelCase word boundaries into underscores.
 * @param {string} key Configuration key
 * @returns {string} Snake-case environment variable suffix
 */
const toSnakeCaseEnv = (key) => String(key).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase().replace(/\./g, '_');

/**
 * Returns every environment variable name accepted for a configuration key,
 * in precedence order. Both the compact spelling and a snake_case spelling
 * that splits camelCase word boundaries are accepted, under the LUKER_ and
 * SILLYTAVERN_ prefixes; the LUKER_ forms win when more than one name is set.
 * @param {string} key Configuration key
 * @returns {string[]} Accepted environment variable names
 * @example getConfigEnvKeys('disableUpdateCheck')
 * // ['LUKER_DISABLEUPDATECHECK', 'LUKER_DISABLE_UPDATE_CHECK', 'SILLYTAVERN_DISABLEUPDATECHECK', 'SILLYTAVERN_DISABLE_UPDATE_CHECK']
 */
export function getConfigEnvKeys(key) {
    return [...new Set([
        keyToLukerEnv(key),
        `LUKER_${toSnakeCaseEnv(key)}`,
        keyToEnv(key),
        `SILLYTAVERN_${toSnakeCaseEnv(key)}`,
    ])];
}

/**
 * Set the config file path.
 * @param {string} configFilePath Path to the config file
 */
export function setConfigFilePath(configFilePath) {
    if (CONFIG_PATH !== null) {
        console.error(color.red('Config file path already set. Please restart the server to change the config file path.'));
    }
    CONFIG_PATH = path.resolve(configFilePath);
}

/**
 * Returns the resolved config file path.
 * @returns {string|null} Absolute config path
 */
export function getConfigFilePath() {
    return CONFIG_PATH;
}

/**
 * Returns the config object from the config.yaml file.
 * @returns {object} Config object
 */
export function getConfig() {
    if (CONFIG_PATH === null) {
        console.trace();
        console.error(color.red('No config file path set. Please set the config file path using setConfigFilePath().'));
        process.exit(1);
    }
    if (CACHED_CONFIG) {
        return CACHED_CONFIG;
    }
    if (!fs.existsSync(CONFIG_PATH)) {
        console.error(color.red('No config file found. Please create a config.yaml file. The default config file can be found in the /default folder.'));
        console.error(color.red('The program will now exit.'));
        process.exit(1);
    }

    try {
        const config = yaml.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
        CACHED_CONFIG = config;
        return config;
    } catch (error) {
        console.error(color.red('FATAL: Failed to read config.yaml. Please check the file for syntax errors.'));
        console.error(error.message);
        process.exit(1);
    }
}

/**
 * Returns the value for the given key from the config object.
 * Environment variables are checked first, under both the SILLYTAVERN_ and
 * LUKER_ prefixes; the LUKER_ forms win when more than one is set. Both the
 * compact spelling and a snake_case spelling that splits camelCase word
 * boundaries are accepted, so `disableUpdateCheck` can be set as
 * LUKER_DISABLEUPDATECHECK or LUKER_DISABLE_UPDATE_CHECK.
 * @param {string} key - Key to get from the config object
 * @param {any} defaultValue - Default value to return if the key is not found
 * @param {'number'|'boolean'|null} typeConverter - Type to convert the value to
 * @returns {any} Value for the given key
 */
export function getConfigValue(key, defaultValue = null, typeConverter = null) {
    function _getValue() {
        for (const envKey of getConfigEnvKeys(key)) {
            if (envKey in process.env) {
                const needsJsonParse = defaultValue && typeof defaultValue === 'object';
                const envValue = process.env[envKey];
                return needsJsonParse ? (tryParse(envValue) ?? defaultValue) : envValue;
            }
        }
        const config = getConfig();
        return _.get(config, key, defaultValue);
    }

    const value = _getValue();
    switch (typeConverter) {
        case 'number':
            return isNaN(parseFloat(value)) ? defaultValue : parseFloat(value);
        case 'boolean':
            return toBoolean(value);
        default:
            return value;
    }
}

/**
 * Encodes the Basic Auth header value for the given user and password.
 * @param {string} auth username:password
 * @returns {string} Basic Auth header value
 */
export function getBasicAuthHeader(auth) {
    const encoded = Buffer.from(`${auth}`).toString('base64');
    return `Basic ${encoded}`;
}

export function isUpdateCheckDisabled() {
    return getConfigValue('disableUpdateCheck', false, 'boolean');
}

/**
 * Clears the config cache and reloads it from disk.
 * Re-applies the active minimum log level when already initialized.
 * @returns {object} Config object
 */
export function reloadConfigCache() {
    if (CONFIG_PATH === null || !fs.existsSync(CONFIG_PATH)) {
        throw new Error('Config file path is not initialized or does not exist.');
    }
    const parsed = yaml.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('config.yaml root must be a YAML mapping object.');
    }
    CACHED_CONFIG = parsed;
    if (logLevelInstalled) {
        setupLogLevel();
    }
    return CACHED_CONFIG;
}

/**
 * Sets up or updates the minimum log level idempotently.
 */
export function setupLogLevel() {
    activeMinLogLevel = getConfigValue('logging.minLogLevel', LOG_LEVELS.DEBUG, 'number');
    logLevelInstalled = true;

    const levels = [
        ['debug', LOG_LEVELS.DEBUG],
        ['info', LOG_LEVELS.INFO],
        ['warn', LOG_LEVELS.WARN],
        ['error', LOG_LEVELS.ERROR],
    ];

    for (const [method, threshold] of levels) {
        const current = globalThis.console[method];
        if (hasLogLevelGuard(current)) {
            continue;
        }
        // Keep the original function reference on LOG_LEVEL_INNER so downstream
        // wrapper markers (e.g. log-capture's WRAPPED_ORIGINAL) survive intact.
        const base = typeof current === 'function' ? current : () => { };
        const wrapped = (...args) => {
            if (activeMinLogLevel <= threshold) {
                Reflect.apply(wrapped[LOG_LEVEL_INNER], globalThis.console, args);
            }
        };
        wrapped[LOG_LEVEL_GUARD] = true;
        wrapped[LOG_LEVEL_INNER] = base;
        globalThis.console[method] = wrapped;
    }
}
