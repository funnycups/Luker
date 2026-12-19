import { CHAT_COMPLETION_SOURCES } from '../constants.js';

/**
 * Flattens and simplifies a JSON schema to be compatible with the strict requirements
 * of Google's Generative AI API.
 * @param {object} schema The JSON schema to process.
 * @param {string} api The API source.
 * @returns {object} The flattened and simplified schema.
 */
export function flattenSchema(schema, api) {
    if (!schema || typeof schema !== 'object') {
        return schema;
    }

    const isGoogleApi = [CHAT_COMPLETION_SOURCES.VERTEXAI, CHAT_COMPLETION_SOURCES.MAKERSUITE].includes(api);
    const flattenedSchema = resolveSchemaReferences(
        schema,
        isGoogleApi ? { dropKeys: ['default', 'additionalProperties', 'exclusiveMinimum', 'propertyNames'] } : {},
    );
    delete flattenedSchema.$schema;
    return flattenedSchema;
}

const GEMINI_FUNCTION_SCHEMA_ALLOWED_FIELDS = new Set([
    'anyOf',
    'default',
    'description',
    'enum',
    'example',
    'format',
    'items',
    'maxItems',
    'maxLength',
    'maxProperties',
    'maximum',
    'minItems',
    'minLength',
    'minProperties',
    'minimum',
    'nullable',
    'pattern',
    'properties',
    'propertyOrdering',
    'required',
    'title',
    'type',
]);

const GEMINI_FUNCTION_SCHEMA_MAX_DEPTH = 64;

function resolveSchemaReferences(schema, { dropKeys = [] } = {}) {
    if (!schema || typeof schema !== 'object') {
        return schema;
    }

    const schemaCopy = structuredClone(schema);
    const droppedKeys = new Set(dropKeys);

    function resolve(obj, definitions = {}, parents = []) {
        if (!obj || typeof obj !== 'object') {
            return obj;
        }
        if (Array.isArray(obj)) {
            return obj.map(item => resolve(item, definitions, parents));
        }

        const localDefinitions = obj.$defs && typeof obj.$defs === 'object' && !Array.isArray(obj.$defs)
            ? { ...definitions, ...obj.$defs }
            : definitions;

        if (obj.$ref?.startsWith('#/$defs/')) {
            const defName = obj.$ref.split('/').pop();
            if (parents.includes(defName)) {
                return {};
            }
            if (localDefinitions[defName]) {
                return resolve(structuredClone(localDefinitions[defName]), localDefinitions, [...parents, defName]);
            }
            return {};
        }

        const result = {};
        for (const key of Object.keys(obj)) {
            if (key === '$defs' || droppedKeys.has(key)) {
                continue;
            }
            result[key] = resolve(obj[key], localDefinitions, parents);
        }

        return result;
    }

    return resolve(schemaCopy);
}

function normalizeGeminiSchemaTypeAndNullable(schema) {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
        return;
    }

    const normalizeType = (value) => {
        switch (String(value || '').trim().toLowerCase()) {
            case 'object':
                return { type: 'OBJECT', nullable: false };
            case 'array':
                return { type: 'ARRAY', nullable: false };
            case 'string':
                return { type: 'STRING', nullable: false };
            case 'integer':
                return { type: 'INTEGER', nullable: false };
            case 'number':
                return { type: 'NUMBER', nullable: false };
            case 'boolean':
                return { type: 'BOOLEAN', nullable: false };
            case 'null':
                return { type: '', nullable: true };
            default:
                return { type: String(value || '').trim(), nullable: false };
        }
    };

    if (typeof schema.type === 'string') {
        const normalized = normalizeType(schema.type);
        if (normalized.nullable) {
            schema.nullable = true;
            delete schema.type;
        } else if (normalized.type) {
            schema.type = normalized.type;
        }
    } else if (Array.isArray(schema.type)) {
        let chosenType = '';
        let nullable = false;

        for (const item of schema.type) {
            const normalized = normalizeType(item);
            if (normalized.nullable) {
                nullable = true;
                continue;
            }
            if (!chosenType && normalized.type) {
                chosenType = normalized.type;
            }
        }

        if (nullable) {
            schema.nullable = true;
        }
        if (chosenType) {
            schema.type = chosenType;
        } else {
            delete schema.type;
        }
    }

    const properties = schema.properties;
    if (!schema.type && properties && typeof properties === 'object' && !Array.isArray(properties) && Object.keys(properties).length > 0) {
        schema.type = 'OBJECT';
    }

    if (!schema.type && schema.items !== undefined) {
        schema.type = 'ARRAY';
    }
}

function cleanGeminiFunctionParametersWithDepth(params, depth = 0) {
    if (params === null || params === undefined) {
        return null;
    }

    if (depth >= GEMINI_FUNCTION_SCHEMA_MAX_DEPTH) {
        return Array.isArray(params) ? [] : {};
    }

    if (Array.isArray(params)) {
        return params.map(item => cleanGeminiFunctionParametersWithDepth(item, depth + 1));
    }

    if (typeof params !== 'object') {
        return params;
    }

    const cleaned = {};
    for (const [key, value] of Object.entries(params)) {
        if (!GEMINI_FUNCTION_SCHEMA_ALLOWED_FIELDS.has(key)) {
            continue;
        }
        cleaned[key] = value;
    }

    normalizeGeminiSchemaTypeAndNullable(cleaned);

    if (cleaned.properties && typeof cleaned.properties === 'object' && !Array.isArray(cleaned.properties)) {
        const properties = {};
        for (const [key, value] of Object.entries(cleaned.properties)) {
            properties[key] = cleanGeminiFunctionParametersWithDepth(value, depth + 1);
        }
        cleaned.properties = properties;
    }

    if (cleaned.items && typeof cleaned.items === 'object' && !Array.isArray(cleaned.items)) {
        cleaned.items = cleanGeminiFunctionParametersWithDepth(cleaned.items, depth + 1);
    } else if (Array.isArray(cleaned.items)) {
        cleaned.items = cleaned.items.length > 0
            ? cleanGeminiFunctionParametersWithDepth(cleaned.items[0], depth + 1)
            : undefined;
    }

    if (Array.isArray(cleaned.anyOf)) {
        cleaned.anyOf = cleaned.anyOf.map(item => cleanGeminiFunctionParametersWithDepth(item, depth + 1));
    }

    normalizeGeminiSchemaTypeAndNullable(cleaned);

    if (Array.isArray(cleaned.required) && cleaned.required.length === 0) {
        delete cleaned.required;
    }

    if (cleaned.items === undefined) {
        delete cleaned.items;
    }

    return cleaned;
}

function hasGeminiParameterProperties(schema) {
    const properties = schema?.properties;
    return Boolean(properties && typeof properties === 'object' && !Array.isArray(properties) && Object.keys(properties).length > 0);
}

/**
 * Converts an OpenAI-style function definition into a Gemini function declaration.
 * @param {object} fn Function definition.
 * @returns {object|null} Gemini-compatible function declaration.
 */
export function buildGeminiFunctionDeclaration(fn) {
    const name = String(fn?.name || '').trim();
    if (!name) {
        return null;
    }

    const declaration = { name };
    const description = String(fn?.description || '').trim();
    if (description) {
        declaration.description = description;
    }

    const resolvedParameters = resolveSchemaReferences(fn?.parameters ?? null);
    const cleanedParameters = cleanGeminiFunctionParametersWithDepth(resolvedParameters, 0);
    if (cleanedParameters && typeof cleanedParameters === 'object' && hasGeminiParameterProperties(cleanedParameters)) {
        declaration.parameters = cleanedParameters;
    }

    return declaration;
}

/**
 * Converts OpenAI tool choice to Gemini functionCallingConfig.
 * @param {any} toolChoice OpenAI-style tool choice.
 * @returns {object|null} Gemini-compatible functionCallingConfig.
 */
export function convertGeminiToolChoice(toolChoice) {
    if (toolChoice === null || toolChoice === undefined) {
        return null;
    }

    if (typeof toolChoice === 'string') {
        switch (toolChoice) {
            case 'none':
                return { mode: 'NONE' };
            case 'required':
                return { mode: 'ANY' };
            case 'auto':
                return { mode: 'AUTO' };
            default:
                return null;
        }
    }

    if (typeof toolChoice === 'object') {
        const selectedName = String(toolChoice?.function?.name || toolChoice?.name || '').trim();
        if (selectedName) {
            return {
                mode: 'ANY',
                allowedFunctionNames: [selectedName],
            };
        }
    }

    return null;
}

function buildClaudeInputSchema(parameters) {
    const resolvedSchema = resolveSchemaReferences(parameters ?? { type: 'object', properties: {} });
    const schema = resolvedSchema && typeof resolvedSchema === 'object' && !Array.isArray(resolvedSchema)
        ? resolvedSchema
        : { type: 'object', properties: {} };

    delete schema.$schema;
    normalizeClaudeSchemaTypes(schema);

    if (!schema.type && schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)) {
        schema.type = 'object';
    }

    if (!schema.properties || typeof schema.properties !== 'object' || Array.isArray(schema.properties)) {
        schema.properties = {};
    }

    if (!Array.isArray(schema.required) || schema.required.length === 0) {
        delete schema.required;
    }

    return schema;
}

function normalizeClaudeSchemaTypes(schema) {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
        return;
    }

    if (!schema.type && schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)) {
        schema.type = 'object';
    }

    if (!schema.type && schema.items !== undefined) {
        schema.type = 'array';
    }

    if (schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)) {
        for (const value of Object.values(schema.properties)) {
            normalizeClaudeSchemaTypes(value);
        }
    }

    if (schema.items && typeof schema.items === 'object') {
        if (Array.isArray(schema.items)) {
            for (const item of schema.items) {
                normalizeClaudeSchemaTypes(item);
            }
        } else {
            normalizeClaudeSchemaTypes(schema.items);
        }
    }

    for (const key of ['anyOf', 'allOf', 'oneOf']) {
        if (Array.isArray(schema[key])) {
            for (const item of schema[key]) {
                normalizeClaudeSchemaTypes(item);
            }
        }
    }

    if (Array.isArray(schema.required) && schema.required.length === 0) {
        delete schema.required;
    }
}

/**
 * Converts an OpenAI-style function definition into a Claude tool definition.
 * @param {object} fnOrTool Function or tool definition.
 * @returns {object|null} Claude-compatible tool definition.
 */
export function buildClaudeTool(fnOrTool) {
    const fn = fnOrTool?.function && typeof fnOrTool.function === 'object' ? fnOrTool.function : fnOrTool;
    const name = String(fn?.name || '').trim();
    if (!name) {
        return null;
    }

    const tool = {
        name,
        input_schema: buildClaudeInputSchema(fn?.parameters),
    };

    const description = String(fn?.description || '').trim();
    if (description) {
        tool.description = description;
    }

    return tool;
}

/**
 * Converts OpenAI tool choice to Anthropic Claude tool_choice.
 * @param {any} toolChoice OpenAI-style tool choice.
 * @param {boolean|null|undefined} parallelToolCalls Whether parallel tool calls are allowed.
 * @returns {object|null} Claude-compatible tool choice.
 */
export function convertClaudeToolChoice(toolChoice, parallelToolCalls = undefined) {
    let claudeToolChoice = null;

    if (typeof toolChoice === 'string') {
        switch (toolChoice) {
            case 'auto':
                claudeToolChoice = { type: 'auto' };
                break;
            case 'required':
                claudeToolChoice = { type: 'any' };
                break;
            case 'none':
                claudeToolChoice = { type: 'none' };
                break;
        }
    } else if (toolChoice && typeof toolChoice === 'object') {
        const selectedName = String(toolChoice?.function?.name || toolChoice?.name || '').trim();
        if (selectedName) {
            claudeToolChoice = {
                type: 'tool',
                name: selectedName,
            };
        }
    }

    if (parallelToolCalls !== undefined && parallelToolCalls !== null) {
        if (!claudeToolChoice) {
            claudeToolChoice = { type: 'auto' };
        }

        if (claudeToolChoice.type !== 'none') {
            claudeToolChoice.disable_parallel_tool_use = !parallelToolCalls;
        }
    }

    return claudeToolChoice;
}
