// SPDX-License-Identifier: AGPL-3.0-or-later

import { resolveVarPath } from './var-path.js';

function coerceScalarVariableValue(value) {
    if (value === null || value === undefined) {
        return '';
    }
    if (typeof value === 'object') {
        return JSON.stringify(value);
    }
    if (typeof value === 'boolean') {
        return String(value);
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : '';
    }
    const str = String(value);
    const trimmed = str.trim();
    if (trimmed === '' || trimmed !== str) {
        return str;
    }
    if (!/^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed)) {
        return str;
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num)) {
        return str;
    }
    if (/^[+-]?\d+$/.test(trimmed) && !Number.isSafeInteger(num)) {
        return str;
    }
    return num;
}

export function readVariableValue(data, name, args = {}, { dotted = false } = {}) {
    if (!data || typeof data !== 'object') {
        return '';
    }
    let value;
    if (dotted && typeof name === 'string' && name.includes('.') && args.index === undefined && !args.key) {
        value = resolveVarPath(key => Object.hasOwn(data, key) ? data[key] : '', name);
    } else {
        value = data[args.key ?? name];
        if (args.index !== undefined) {
            try {
                value = JSON.parse(value);
                const index = Number(args.index);
                value = value[Number.isNaN(index) ? args.index : index];
            } catch {
                // A non-JSON value retains the ordinary scalar read behavior.
            }
        }
    }
    return coerceScalarVariableValue(value);
}
