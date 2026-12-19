/**
 * Pure helpers for the settings field directory and field assembly.
 *
 * The directory is derived from one source object. Values are leaf JSON
 * values addressed by RFC 6901 pointers. Every root property is a leaf,
 * except `extension_settings`, whose immediate namespaces are each one leaf.
 */

const EXTENSION_SETTINGS = 'extension_settings';
const OAI_SETTINGS = 'oai_settings';
const OAI_EXTENSIONS = 'extensions';

export const SETTINGS_STATIC_GROUPS = Object.freeze({
    session: Object.freeze([
        '/active_character',
        '/active_group',
        '/user_avatar',
        '/accountStorage',
    ]),
    core: Object.freeze([
        '/firstRun',
        '/currentVersion',
        '/username',
        '/amount_gen',
        '/max_context',
        '/main_api',
        '/swipes',
        '/background',
        '/selected_proxy',
        '/proxies',
        '/textgenerationwebui_settings',
        '/horde_settings',
        '/nai_settings',
        '/kai_settings',
        '/selected_button',
        '/preset_settings',
        '/preset_settings_novel',
        '/preset_settings_openai',
    ]),
    organization: Object.freeze([
        '/tags',
        '/tag_map',
        '/world_info_settings',
        '/world_info',
    ]),
    'ext-core': Object.freeze([
        '/extension_settings/notifyUpdates',
        '/extension_settings/disabledExtensions',
        '/extension_settings/caption',
        '/extension_settings/cfg',
        '/extension_settings/randomizer',
        '/extension_settings/translate',
        '/extension_settings/rvc',
        '/extension_settings/vrm',
        '/extension_settings/regex_perf_detection',
        '/extension_settings/disabled_attachments',
        '/extension_settings/gallery',
        '/extension_settings/chromadb',
        '/extension_settings/memory',
        '/extension_settings/dice',
        '/extension_settings/objective',
        '/extension_settings/speech_recognition',
        '/extension_settings/hypebot',
        '/extension_settings/quickReply',
        '/extension_settings/quickReplyV2',
        '/extension_settings/regex_section_collapsed',
        '/extension_settings/search_tools',
        '/extension_settings/memory_lens',
        '/extension_settings/hook_order',
        '/extension_settings/workbench',
        '/extension_settings/luker_workbench',
    ]),
});

export const SETTINGS_GROUP_IDS = Object.freeze([
    'session',
    'core',
    'organization',
    'ext-core',
    'oai-core',
]);

const STATIC_GROUP_BY_POINTER = new Map();
for (const [groupId, pointers] of Object.entries(SETTINGS_STATIC_GROUPS)) {
    for (const pointer of pointers) {
        STATIC_GROUP_BY_POINTER.set(pointer, groupId);
    }
}

const VALID_SETTINGS_GROUP_IDS = new Set(SETTINGS_GROUP_IDS);

export function escapeResourcePointerSegment(segment) {
    return String(segment).replace(/~/g, '~0').replace(/\//g, '~1');
}

export function decodeResourcePointer(pointer) {
    const raw = String(pointer ?? '');
    if (raw === '') {
        return [];
    }
    if (!raw.startsWith('/')) {
        throw new Error(`Invalid JSON Pointer: ${raw}`);
    }
    return raw.slice(1).split('/').map((segment) => {
        if (/~(?![01])/.test(segment)) {
            throw new Error(`Invalid JSON Pointer escape: ${raw}`);
        }
        return segment.replace(/~1/g, '/').replace(/~0/g, '~');
    });
}

function pointerFor(segments) {
    return segments.map((segment) => `/${escapeResourcePointerSegment(segment)}`).join('');
}

function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

/**
 * @param {unknown} document
 * @returns {{containers: {path: string, keys: string[]}[], values: Map<string, unknown>}}
 */
export function buildSettingsFieldStructure(document) {
    if (!isPlainObject(document)) {
        throw new Error('Settings document root must be an object.');
    }

    const containers = [];
    const values = new Map();

    if (!isPlainObject(document[EXTENSION_SETTINGS])) {
        containers.push({ path: '', keys: Object.keys(document) });
        for (const key of Object.keys(document)) {
            values.set(pointerFor([key]), document[key]);
        }
        return { containers, values };
    }

    containers.push({ path: '', keys: Object.keys(document) });
    containers.push({ path: `/${EXTENSION_SETTINGS}`, keys: Object.keys(document[EXTENSION_SETTINGS]) });

    for (const key of Object.keys(document)) {
        if (key === EXTENSION_SETTINGS) {
            continue;
        }
        values.set(pointerFor([key]), document[key]);
    }

    const extensions = document[EXTENSION_SETTINGS];
    for (const namespace of Object.keys(extensions)) {
        values.set(pointerFor([EXTENSION_SETTINGS, namespace]), extensions[namespace]);
    }

    return { containers, values };
}

function addStaticGroupFields(target, document, groupId) {
    const pointers = SETTINGS_STATIC_GROUPS[groupId];
    const hasExtObj = isPlainObject(document[EXTENSION_SETTINGS]);
    for (const pointer of pointers) {
        const segments = decodeResourcePointer(pointer);
        if (segments.length === 1) {
            const key = segments[0];
            if (Object.prototype.hasOwnProperty.call(document, key)) {
                defineOwn(target, pointer, document[key]);
            }
        } else if (segments.length === 2 && segments[0] === EXTENSION_SETTINGS && hasExtObj) {
            const key = segments[1];
            if (Object.prototype.hasOwnProperty.call(document[EXTENSION_SETTINGS], key)) {
                defineOwn(target, pointer, document[EXTENSION_SETTINGS][key]);
            }
        }
    }
}

function populateOaiCoreFields(target, oaiSettings) {
    const splitOaiExt = isPlainObject(oaiSettings[OAI_EXTENSIONS]);
    for (const key of Object.keys(oaiSettings)) {
        if (key === OAI_EXTENSIONS && splitOaiExt) {
            continue;
        }
        defineOwn(target, pointerFor([OAI_SETTINGS, key]), oaiSettings[key]);
    }
}

/**
 * Partitions a settings document into ordered containers, bounded static groups,
 * dynamic `oai-core` (excluding plain-object `oai_settings.extensions`), and
 * independent leaf fields (heavy built-ins, `/oai_settings/extensions/<ns>`, and
 * all unrecognized/third-party keys).
 *
 * Empty groups are omitted from `groups`.
 *
 * @param {unknown} document
 * @returns {{containers: {path: string, keys: string[]}[], groups: Map<string, Record<string, unknown>>, fields: Map<string, unknown>}}
 */
export function buildGroupedSettingsStructure(document) {
    if (!isPlainObject(document)) {
        throw new Error('Settings document root must be an object.');
    }

    const containers = [{ path: '', keys: Object.keys(document) }];
    const hasExtObj = isPlainObject(document[EXTENSION_SETTINGS]);
    const hasOaiObj = isPlainObject(document[OAI_SETTINGS]);
    const splitOaiExt = hasOaiObj && isPlainObject(document[OAI_SETTINGS][OAI_EXTENSIONS]);

    if (hasExtObj) {
        containers.push({ path: `/${EXTENSION_SETTINGS}`, keys: Object.keys(document[EXTENSION_SETTINGS]) });
    }
    if (hasOaiObj) {
        containers.push({ path: `/${OAI_SETTINGS}`, keys: Object.keys(document[OAI_SETTINGS]) });
        if (splitOaiExt) {
            containers.push({
                path: `/${OAI_SETTINGS}/${OAI_EXTENSIONS}`,
                keys: Object.keys(document[OAI_SETTINGS][OAI_EXTENSIONS]),
            });
        }
    }

    const groups = new Map();
    for (const groupId of SETTINGS_GROUP_IDS) {
        const groupFields = {};
        if (groupId === 'oai-core') {
            if (hasOaiObj) {
                populateOaiCoreFields(groupFields, document[OAI_SETTINGS]);
            }
        } else {
            addStaticGroupFields(groupFields, document, groupId);
        }
        if (Object.keys(groupFields).length > 0) {
            groups.set(groupId, groupFields);
        }
    }

    const fields = new Map();
    for (const key of Object.keys(document)) {
        if (key === EXTENSION_SETTINGS && hasExtObj) {
            const extensions = document[EXTENSION_SETTINGS];
            for (const namespace of Object.keys(extensions)) {
                const pointer = pointerFor([EXTENSION_SETTINGS, namespace]);
                if (!STATIC_GROUP_BY_POINTER.has(pointer)) {
                    fields.set(pointer, extensions[namespace]);
                }
            }
            continue;
        }
        if (key === OAI_SETTINGS && hasOaiObj) {
            if (splitOaiExt) {
                const oaiExtensions = document[OAI_SETTINGS][OAI_EXTENSIONS];
                for (const namespace of Object.keys(oaiExtensions)) {
                    fields.set(pointerFor([OAI_SETTINGS, OAI_EXTENSIONS, namespace]), oaiExtensions[namespace]);
                }
            }
            continue;
        }
        const pointer = pointerFor([key]);
        if (!STATIC_GROUP_BY_POINTER.has(pointer)) {
            fields.set(pointer, document[key]);
        }
    }

    return { containers, groups, fields };
}

/**
 * Extracts one group payload `{ group, fields }` from a settings document using
 * the exact same membership and key ordering as `buildGroupedSettingsStructure`.
 *
 * @param {unknown} document
 * @param {string} groupId
 * @returns {{ exists: boolean, payload?: { group: string, fields: Record<string, unknown> } }}
 */
export function extractSettingsGroupPayload(document, groupId) {
    if (!isPlainObject(document)) {
        throw new Error('Settings document root must be an object.');
    }
    if (!VALID_SETTINGS_GROUP_IDS.has(groupId)) {
        throw new Error(`Unknown settings group: ${groupId}`);
    }

    const groupFields = {};
    if (groupId === 'oai-core') {
        if (isPlainObject(document[OAI_SETTINGS])) {
            populateOaiCoreFields(groupFields, document[OAI_SETTINGS]);
        }
    } else {
        addStaticGroupFields(groupFields, document, groupId);
    }

    if (Object.keys(groupFields).length === 0) {
        return { exists: false };
    }
    return {
        exists: true,
        payload: { group: groupId, fields: groupFields },
    };
}

function defineOwn(target, key, value) {
    Object.defineProperty(target, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
    });
}

function objectAt(root, segments) {
    let current = root;
    for (const segment of segments) {
        if (!isPlainObject(current[segment])) {
            defineOwn(current, segment, {});
        }
        current = current[segment];
    }
    return current;
}

/**
 * Reconstructs an object from a legacy or grouped directory and its pointer
 * values. The old working object is never used as a fallback, so deleted fields
 * stay deleted.
 */
export function assembleJsonFields(directory, values) {
    const containers = Array.isArray(directory?.containers) ? directory.containers : [];
    const fields = Array.isArray(directory?.fields) ? directory.fields : [];
    const isGrouped = Array.isArray(directory?.groups);
    const root = {};

    const containerPaths = new Set();
    for (const container of containers) {
        const path = container?.path;
        containerPaths.add(path);
        const segments = decodeResourcePointer(path);
        const target = segments.length === 0 ? root : objectAt(root, segments);
        const keys = Array.isArray(container?.keys) ? container.keys : [];
        for (const key of keys) {
            if (!Object.prototype.hasOwnProperty.call(target, key)) {
                defineOwn(target, key, {});
            }
        }
    }

    for (const field of fields) {
        const segments = decodeResourcePointer(field?.path);
        if (segments.length === 0) {
            throw new Error('A field cannot replace the document root.');
        }
        if (!values?.has(field.path)) {
            throw new Error(`Missing field value: ${field.path}`);
        }
        const parent = objectAt(root, segments.slice(0, -1));
        defineOwn(parent, segments[segments.length - 1], values.get(field.path));
    }

    if (isGrouped) {
        for (const container of containers) {
            const parentSegments = decodeResourcePointer(container?.path);
            const keys = Array.isArray(container?.keys) ? container.keys : [];
            for (const key of keys) {
                const pointer = pointerFor([...parentSegments, key]);
                if (!containerPaths.has(pointer) && !values?.has(pointer)) {
                    throw new Error(`Missing field value: ${pointer}`);
                }
            }
        }
        if (values) {
            for (const [pointer, value] of values.entries()) {
                const segments = decodeResourcePointer(pointer);
                if (segments.length === 0) {
                    throw new Error('A field cannot replace the document root.');
                }
                const parent = objectAt(root, segments.slice(0, -1));
                defineOwn(parent, segments[segments.length - 1], value);
            }
        }
    }

    return root;
}
