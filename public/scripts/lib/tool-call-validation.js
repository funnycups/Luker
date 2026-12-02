// SPDX-License-Identifier: AGPL-3.0-or-later

function normalizeToolName(name) {
    return String(name || '').trim();
}

function normalizeSchemaFromTool(tool) {
    const schema = tool?.function?.parameters;
    return schema && typeof schema === 'object' ? schema : { type: 'object', additionalProperties: true };
}

function normalizeAllowedNameSet(allowedNames = null) {
    if (allowedNames instanceof Set) {
        return allowedNames.size > 0 ? allowedNames : null;
    }
    if (Array.isArray(allowedNames)) {
        const set = new Set(allowedNames.map(name => String(name || '').trim()).filter(Boolean));
        return set.size > 0 ? set : null;
    }
    if (allowedNames && typeof allowedNames[Symbol.iterator] === 'function') {
        const set = new Set();
        for (const item of allowedNames) {
            const name = String(item || '').trim();
            if (name) set.add(name);
        }
        return set.size > 0 ? set : null;
    }
    return null;
}

function schemaTypeName(value) {
    if (value === null) return 'null';
    if (typeof value === 'boolean') return 'boolean';
    if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
    if (typeof value === 'string') return 'string';
    if (Array.isArray(value)) return 'array';
    if (typeof value === 'object') return 'object';
    return typeof value;
}

/**
 * Validate a value recursively against a JSON Schema subset.
 *
 * @param {any} value
 * @param {object} schema
 * @param {string} [path='args']
 * @param {number} [depth=0]
 * @returns {string[]}
 */
export function validateValueAgainstSchema(value, schema, path = 'args', depth = 0) {
    const safeSchema = schema && typeof schema === 'object' ? schema : {};
    const errors = [];
    // Structural recursion guard against cyclic or pathological schemas.
    if (depth > 8) {
        return errors;
    }

    if (Array.isArray(safeSchema.allOf)) {
        for (let index = 0; index < safeSchema.allOf.length; index += 1) {
            errors.push(...validateValueAgainstSchema(value, safeSchema.allOf[index], `${path}.allOf[${index}]`, depth + 1));
        }
    }

    if (Array.isArray(safeSchema.anyOf)) {
        const result = safeSchema.anyOf.map(item => validateValueAgainstSchema(value, item, path, depth + 1));
        if (!result.some(item => item.length === 0)) {
            errors.push(`${path}: value does not satisfy anyOf options`);
        }
    }

    if (Array.isArray(safeSchema.oneOf)) {
        const result = safeSchema.oneOf.map(item => validateValueAgainstSchema(value, item, path, depth + 1));
        const matchCount = result.filter(item => item.length === 0).length;
        if (matchCount !== 1) {
            errors.push(`${path}: value must satisfy exactly one oneOf option (matched ${matchCount})`);
        }
    }

    if (Object.hasOwn(safeSchema, 'const') && value !== safeSchema.const) {
        errors.push(`${path}: expected const=${JSON.stringify(safeSchema.const)}, got ${JSON.stringify(value)}`);
        return errors;
    }

    if (Array.isArray(safeSchema.enum) && !safeSchema.enum.includes(value)) {
        errors.push(`${path}: expected one of ${JSON.stringify(safeSchema.enum)}, got ${JSON.stringify(value)}`);
        return errors;
    }

    let expectedType = safeSchema.type;
    if (!expectedType && (safeSchema.properties || safeSchema.required || Object.hasOwn(safeSchema, 'additionalProperties'))) {
        expectedType = 'object';
    }

    const typeCheck = (typeName) => {
        if (typeName === 'object') return value && typeof value === 'object' && !Array.isArray(value);
        if (typeName === 'array') return Array.isArray(value);
        if (typeName === 'string') return typeof value === 'string';
        if (typeName === 'boolean') return typeof value === 'boolean';
        if (typeName === 'integer') return Number.isInteger(value);
        if (typeName === 'number') return typeof value === 'number';
        if (typeName === 'null') return value === null;
        return true;
    };

    if (typeof expectedType === 'string') {
        if (!typeCheck(expectedType)) {
            errors.push(`${path}: expected type '${expectedType}', got '${schemaTypeName(value)}'`);
            return errors;
        }
    } else if (Array.isArray(expectedType)) {
        if (!expectedType.some(typeName => typeCheck(typeName))) {
            errors.push(`${path}: expected type in ${JSON.stringify(expectedType)}, got '${schemaTypeName(value)}'`);
            return errors;
        }
    }

    if (typeof value === 'string') {
        if (Number.isInteger(safeSchema.minLength) && value.length < safeSchema.minLength) {
            errors.push(`${path}: string shorter than minLength=${safeSchema.minLength}`);
        }
        if (Number.isInteger(safeSchema.maxLength) && value.length > safeSchema.maxLength) {
            errors.push(`${path}: string longer than maxLength=${safeSchema.maxLength}`);
        }
        if (typeof safeSchema.pattern === 'string') {
            try {
                if (!new RegExp(safeSchema.pattern).test(value)) {
                    errors.push(`${path}: string does not match pattern ${safeSchema.pattern}`);
                }
            } catch {
                // Ignore invalid schema regex.
            }
        }
    }

    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const properties = safeSchema.properties && typeof safeSchema.properties === 'object'
            ? safeSchema.properties
            : {};
        const required = Array.isArray(safeSchema.required)
            ? safeSchema.required.filter(item => typeof item === 'string')
            : [];
        const additional = Object.hasOwn(safeSchema, 'additionalProperties')
            ? safeSchema.additionalProperties
            : true;

        for (const key of required) {
            if (!Object.hasOwn(value, key)) {
                errors.push(`${path}: missing required property '${key}'`);
            }
        }
        for (const [key, childValue] of Object.entries(value)) {
            if (Object.hasOwn(properties, key)) {
                errors.push(...validateValueAgainstSchema(childValue, properties[key], `${path}.${key}`, depth + 1));
                continue;
            }
            if (additional === false) {
                errors.push(`${path}: unexpected property '${key}'`);
                continue;
            }
            if (additional && typeof additional === 'object') {
                errors.push(...validateValueAgainstSchema(childValue, additional, `${path}.${key}`, depth + 1));
            }
        }
    }

    if (Array.isArray(value)) {
        if (Number.isInteger(safeSchema.minItems) && value.length < safeSchema.minItems) {
            errors.push(`${path}: array shorter than minItems=${safeSchema.minItems}`);
        }
        if (Number.isInteger(safeSchema.maxItems) && value.length > safeSchema.maxItems) {
            errors.push(`${path}: array longer than maxItems=${safeSchema.maxItems}`);
        }
        if (safeSchema.uniqueItems === true) {
            const seen = new Set(value.map(item => JSON.stringify(item)));
            if (seen.size !== value.length) {
                errors.push(`${path}: array contains duplicate items but uniqueItems=true`);
            }
        }
        if (safeSchema.items && typeof safeSchema.items === 'object') {
            for (let index = 0; index < value.length; index += 1) {
                errors.push(...validateValueAgainstSchema(value[index], safeSchema.items, `${path}[${index}]`, depth + 1));
            }
        }
    }

    return errors;
}

/**
 * Build a Map<toolName, parametersSchema> from OpenAI-style function tool definitions.
 *
 * @param {Array<object>} [tools=[]]
 * @returns {Map<string, object>}
 */
export function buildToolSchemaMap(tools = []) {
    const schemaByName = new Map();
    if (!Array.isArray(tools)) {
        return schemaByName;
    }
    for (const tool of tools) {
        const name = normalizeToolName(tool?.function?.name ?? tool?.name);
        if (!name) {
            continue;
        }
        schemaByName.set(name, normalizeSchemaFromTool(tool));
    }
    return schemaByName;
}

function inspectSingleToolCall(call, schemaMap, allowSet) {
    const safeCall = call && typeof call === 'object' ? call : {};
    const name = normalizeToolName(safeCall.name);
    const args = safeCall.args;

    if (!name) {
        return { kind: 'missing_name', name: '' };
    }
    if (allowSet && !allowSet.has(name)) {
        return { kind: 'not_allowed', name };
    }
    if (schemaMap.size > 0 && !schemaMap.has(name)) {
        return { kind: 'unknown_tool', name };
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return { kind: 'non_object_args', name };
    }
    if (schemaMap.size === 0) {
        return null;
    }
    const schema = schemaMap.get(name) || {};
    const errors = validateValueAgainstSchema(args, schema, name);
    if (errors.length > 0) {
        return { kind: 'schema_error', name, errors };
    }
    return null;
}

/**
 * Validate a single tool call against tool schemas and optional allow-list.
 *
 * @param {{ name?: string, args?: any }} call
 * @param {Array<object>|Map<string, object>} [toolsOrSchemaMap=[]]
 * @param {{ allowedNames?: Iterable<string>|null }} [options]
 * @returns {string|null} Error message when invalid, or null when valid.
 */
export function validateToolCall(call, toolsOrSchemaMap = [], { allowedNames = null } = {}) {
    const schemaMap = toolsOrSchemaMap instanceof Map
        ? toolsOrSchemaMap
        : buildToolSchemaMap(toolsOrSchemaMap);
    const allowSet = normalizeAllowedNameSet(allowedNames);
    const issue = inspectSingleToolCall(call, schemaMap, allowSet);
    if (!issue) {
        return null;
    }
    switch (issue.kind) {
        case 'missing_name':
            return 'Tool call: missing tool name.';
        case 'not_allowed':
            return `Tool '${issue.name}' is not allowed.`;
        case 'unknown_tool':
            return `Unknown tool '${issue.name}'.`;
        case 'non_object_args':
            return `Tool '${issue.name}': arguments must be a JSON object.`;
        case 'schema_error':
            return `Tool '${issue.name}': schema validation failed: ${issue.errors.join('; ')}`;
        default:
            return null;
    }
}

/**
 * Validate a batch of parsed tool calls, returning the first failure formatted
 * with its 1-based position (retained for deprecated batch callers and tests).
 *
 * @param {Array<{ name?: string, args?: any }>} [parsedCalls=[]]
 * @param {Array<object>} [tools=[]]
 * @returns {string|null}
 */
export function validateParsedToolCalls(parsedCalls = [], tools = []) {
    const schemaMap = buildToolSchemaMap(tools);
    if (schemaMap.size === 0) {
        return null;
    }
    const safeCalls = Array.isArray(parsedCalls) ? parsedCalls : [];
    for (let index = 0; index < safeCalls.length; index += 1) {
        const issue = inspectSingleToolCall(safeCalls[index], schemaMap, null);
        if (!issue) {
            continue;
        }
        switch (issue.kind) {
            case 'missing_name':
                return `Tool call #${index + 1}: missing tool name.`;
            case 'unknown_tool':
                return `Tool call #${index + 1}: unknown tool '${issue.name}'.`;
            case 'non_object_args':
                return `Tool call #${index + 1} '${issue.name}': arguments must be a JSON object.`;
            case 'schema_error':
                return `Tool call #${index + 1} '${issue.name}': schema validation failed: ${issue.errors.join('; ')}`;
            default:
                break;
        }
    }
    return null;
}
