import * as Diff from 'diff';
import diff3Merge from 'diff3';
import YAML from 'yaml';

import { InvalidArgumentError } from '../storage/errors.js';

const VALID_KINDS = new Set(['json', 'text']);

function assertValidKind(kind, caller) {
    if (!VALID_KINDS.has(kind)) {
        throw new InvalidArgumentError(`${caller}: unsupported resource kind "${kind}" (expected "json" or "text")`);
    }
}

function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function cloneJson(value) {
    if (value === undefined) {
        throw new InvalidArgumentError('diff-revert: JSON snapshot value must not be undefined');
    }
    return JSON.parse(JSON.stringify(value));
}

function cloneValue(kind, value) {
    if (kind === 'text') {
        return String(value ?? '');
    }
    return cloneJson(value);
}

/**
 * Project a resource value into its canonical multi-line text representation
 * for diffing and three-way merging.
 *
 * - `'json'`: `YAML.stringify(Diff.canonicalize(value), { lineWidth: 0 })`
 * - `'text'`: CRLF-to-LF normalized string
 *
 * @param {'json' | 'text'} kind
 * @param {any} value
 * @returns {string}
 */
export function canonicalizeForDiff(kind, value) {
    assertValidKind(kind, 'canonicalizeForDiff');
    if (kind === 'text') {
        return String(value ?? '').replace(/\r\n/g, '\n');
    }
    if (value === undefined) {
        throw new InvalidArgumentError('canonicalizeForDiff: json value must not be undefined');
    }
    return YAML.stringify(Diff.canonicalize(value), { lineWidth: 0 });
}

/**
 * Build a unified diff patch between two resource snapshots using their
 * canonical multi-line projections.
 *
 * @param {{
 *   path: string,
 *   beforeSnapshot: { existed: boolean, kind: 'json' | 'text', value: any },
 *   afterSnapshot: { existed: boolean, kind: 'json' | 'text', value: any },
 *   contextLines?: number,
 * }} options
 * @returns {string}
 */
export function buildResourceUnifiedDiff({ path, beforeSnapshot, afterSnapshot, contextLines = 3 }) {
    const displayPath = String(path || 'resource');
    const beforeExisted = Boolean(beforeSnapshot?.existed);
    const afterExisted = Boolean(afterSnapshot?.existed);
    const beforeKind = beforeSnapshot?.kind ?? afterSnapshot?.kind;
    const afterKind = afterSnapshot?.kind ?? beforeSnapshot?.kind;

    const beforeText = beforeExisted ? canonicalizeForDiff(beforeKind, beforeSnapshot.value) : '';
    const afterText = afterExisted ? canonicalizeForDiff(afterKind, afterSnapshot.value) : '';

    if (beforeExisted === afterExisted && beforeText === afterText) {
        return '';
    }

    return Diff.createTwoFilesPatch(
        displayPath,
        displayPath,
        beforeText,
        afterText,
        '',
        '',
        { context: contextLines },
    );
}

/**
 * Run line-level three-way merge (`ours = current`, `base = expected/after`,
 * `theirs = target/before`).
 *
 * @param {string} currentText
 * @param {string} expectedText
 * @param {string} targetText
 * @returns {{ ok: true, text: string } | { ok: false, conflicts: Array<{ line: number, current: string[], expected: string[], target: string[] }> }}
 */
function mergeTextThreeWay(currentText, expectedText, targetText) {
    const regions = diff3Merge(
        currentText.split('\n'),
        expectedText.split('\n'),
        targetText.split('\n'),
    );

    const conflicts = [];
    const mergedLines = [];

    for (const region of regions) {
        if (region.conflict) {
            conflicts.push({
                line: region.conflict.oIndex + 1,
                current: region.conflict.a,
                expected: region.conflict.o,
                target: region.conflict.b,
            });
        } else if (region.ok) {
            for (const line of region.ok) {
                mergedLines.push(line);
            }
        }
    }

    if (conflicts.length > 0) {
        return { ok: false, conflicts };
    }

    return { ok: true, text: mergedLines.join('\n') };
}

const ARRAY_PRIMARY_KEYS = Object.freeze(['id', 'identifier', 'uid', 'name', 'character_id']);

function canonicalJsonEqual(a, b) {
    return canonicalizeForDiff('json', a) === canonicalizeForDiff('json', b);
}

function detectUniqueArrayKey(arrays) {
    const nonEmpty = arrays.filter(arr => arr.length > 0);
    if (nonEmpty.length === 0) return null;
    for (const arr of nonEmpty) {
        for (const item of arr) {
            if (!isPlainObject(item)) return null;
        }
    }
    for (const candidateKey of ARRAY_PRIMARY_KEYS) {
        let valid = true;
        for (const arr of arrays) {
            const seen = new Set();
            for (const item of arr) {
                if (!Object.prototype.hasOwnProperty.call(item, candidateKey)) {
                    valid = false;
                    break;
                }
                const rawVal = item[candidateKey];
                const isScalarKey = (typeof rawVal === 'string' && rawVal.length > 0)
                    || (typeof rawVal === 'number' && Number.isFinite(rawVal));
                if (!isScalarKey) {
                    valid = false;
                    break;
                }
                const normKey = `${typeof rawVal}:${String(rawVal)}`;
                if (seen.has(normKey)) {
                    valid = false;
                    break;
                }
                seen.add(normKey);
            }
            if (!valid) break;
        }
        if (valid) return candidateKey;
    }
    return null;
}

function keyToken(item, pk) {
    const val = item[pk];
    return `${typeof val}:${String(val)}`;
}

function mergeKeyedObjectArrays(current, base, target, pk) {
    const currMap = new Map(current.map(item => [keyToken(item, pk), item]));
    const baseMap = new Map(base.map(item => [keyToken(item, pk), item]));
    const targMap = new Map(target.map(item => [keyToken(item, pk), item]));

    const allKeys = new Set([
        ...currMap.keys(),
        ...baseMap.keys(),
        ...targMap.keys(),
    ]);

    const surviving = new Map();
    for (const k of allKeys) {
        const inCurr = currMap.has(k);
        const inBase = baseMap.has(k);
        const inTarg = targMap.has(k);

        const baseMatchesTarg = inBase === inTarg
            && (!inBase || canonicalJsonEqual(baseMap.get(k), targMap.get(k)));
        if (baseMatchesTarg) {
            if (inCurr) {
                surviving.set(k, cloneJson(currMap.get(k)));
            }
            continue;
        }

        const baseMatchesCurr = inBase === inCurr
            && (!inBase || canonicalJsonEqual(baseMap.get(k), currMap.get(k)));
        if (baseMatchesCurr) {
            if (inTarg) {
                surviving.set(k, cloneJson(targMap.get(k)));
            }
            continue;
        }

        const currMatchesTarg = inCurr === inTarg
            && (!inCurr || canonicalJsonEqual(currMap.get(k), targMap.get(k)));
        if (currMatchesTarg) {
            if (inTarg) {
                surviving.set(k, cloneJson(targMap.get(k)));
            }
            continue;
        }

        if (inCurr && inBase && inTarg) {
            const mergedItem = mergeJsonStructurally(currMap.get(k), baseMap.get(k), targMap.get(k));
            if (!mergedItem.ok) {
                return { ok: false, reason: mergedItem.reason || `Concurrent edits conflict on array item (${pk}).` };
            }
            surviving.set(k, mergedItem.value);
            continue;
        }

        return { ok: false, reason: `Array item keyed by "${pk}" was concurrently modified or deleted.` };
    }

    const currOrder = current.map(item => keyToken(item, pk)).filter(k => surviving.has(k));
    const baseOrder = base.map(item => keyToken(item, pk)).filter(k => surviving.has(k));
    const targOrder = target.map(item => keyToken(item, pk)).filter(k => surviving.has(k));
    const regions = diff3Merge(currOrder, baseOrder, targOrder);

    const mergedOrder = [];
    for (const region of regions) {
        if (region.conflict) {
            return { ok: false, reason: `Concurrent array ordering conflict on "${pk}"-keyed list.` };
        }
        if (region.ok) {
            for (const k of region.ok) {
                mergedOrder.push(k);
            }
        }
    }

    const seenMerged = new Set();
    const out = [];
    for (const k of mergedOrder) {
        if (seenMerged.has(k) || !surviving.has(k)) {
            return { ok: false, reason: `Array order merge diverged from surviving "${pk}" items.` };
        }
        seenMerged.add(k);
        out.push(surviving.get(k));
    }
    if (seenMerged.size !== surviving.size) {
        return { ok: false, reason: `Array order merge missed surviving "${pk}" items.` };
    }
    return { ok: true, value: out };
}

/**
 * Structural JSON three-way merge.
 * - Plain objects merge recursively by key.
 * - Multiline strings delegate line-level merging to `diff3Merge`.
 * - Keyed object arrays (`id` / `identifier` / `uid` / `name` with unique values)
 *   align elements by primary key and merge each element structurally, reporting a
 *   conflict whenever a modified element was deleted or ordering conflicts.
 * - Unkeyed / scalar arrays only merge when one side matches `base` or both sides
 *   match each other; concurrent edits report a conflict.
 *
 * @param {any} current
 * @param {any} base
 * @param {any} target
 * @returns {{ ok: true, value: any } | { ok: false, reason?: string }}
 */
function mergeJsonStructurally(current, base, target) {
    if (canonicalJsonEqual(base, target)) {
        return { ok: true, value: cloneJson(current) };
    }
    if (canonicalJsonEqual(base, current)) {
        return { ok: true, value: cloneJson(target) };
    }
    if (canonicalJsonEqual(current, target)) {
        return { ok: true, value: cloneJson(target) };
    }

    if (isPlainObject(current) && isPlainObject(base) && isPlainObject(target)) {
        const keySet = new Set([
            ...Object.keys(current),
            ...Object.keys(base),
            ...Object.keys(target),
        ]);
        const sortedKeys = [...keySet].sort();
        const merged = {};

        for (const key of sortedKeys) {
            const hasCurrent = Object.prototype.hasOwnProperty.call(current, key);
            const hasBase = Object.prototype.hasOwnProperty.call(base, key);
            const hasTarget = Object.prototype.hasOwnProperty.call(target, key);

            const baseMatchesTarget = hasBase === hasTarget
                && (!hasBase || canonicalJsonEqual(base[key], target[key]));
            if (baseMatchesTarget) {
                if (hasCurrent) {
                    merged[key] = cloneJson(current[key]);
                }
                continue;
            }

            const baseMatchesCurrent = hasBase === hasCurrent
                && (!hasBase || canonicalJsonEqual(base[key], current[key]));
            if (baseMatchesCurrent) {
                if (hasTarget) {
                    merged[key] = cloneJson(target[key]);
                }
                continue;
            }

            const currentMatchesTarget = hasCurrent === hasTarget
                && (!hasCurrent || canonicalJsonEqual(current[key], target[key]));
            if (currentMatchesTarget) {
                if (hasTarget) {
                    merged[key] = cloneJson(target[key]);
                }
                continue;
            }

            if (hasCurrent && hasBase && hasTarget) {
                const sub = mergeJsonStructurally(current[key], base[key], target[key]);
                if (!sub.ok) {
                    return sub;
                }
                merged[key] = sub.value;
                continue;
            }

            return { ok: false, reason: `Concurrent edits conflict on property "${key}".` };
        }

        return { ok: true, value: merged };
    }

    if (typeof current === 'string' && typeof base === 'string' && typeof target === 'string') {
        const hasCrlf = current.includes('\r\n') || base.includes('\r\n') || target.includes('\r\n');
        const normalize = (str) => (hasCrlf ? str.replace(/\r\n/g, '\n') : str);
        const merged = mergeTextThreeWay(normalize(current), normalize(base), normalize(target));
        if (!merged.ok) {
            return { ok: false, reason: 'Concurrent text edits conflict.' };
        }
        const restored = (hasCrlf && current.includes('\r\n'))
            ? merged.text.replace(/\n/g, '\r\n')
            : merged.text;
        return { ok: true, value: restored };
    }

    if (Array.isArray(current) && Array.isArray(base) && Array.isArray(target)) {
        const pk = detectUniqueArrayKey([current, base, target]);
        if (pk) {
            return mergeKeyedObjectArrays(current, base, target, pk);
        }
        return { ok: false, reason: 'Concurrent edits conflict in unkeyed JSON array.' };
    }

    return { ok: false, reason: 'Concurrent edits conflict on value.' };
}

/**
 * Compute a non-destructive three-way revert decision for a single resource.
 *
 * @param {{
 *   currentSnapshot: { existed: boolean, kind: 'json' | 'text', value: any },
 *   turnBeforeSnapshot: { existed: boolean, kind: 'json' | 'text', value: any },
 *   turnAfterSnapshot: { existed: boolean, kind: 'json' | 'text', value: any },
 * }} options
 * @returns {{
 *   status: 'noop' | 'delete' | 'write' | 'conflict',
 *   nextValue?: any,
 *   conflicts?: Array<{ line: number, current: string[], expected: string[], target: string[] }>,
 *   reason?: string,
 * }}
 */
export function computeThreeWayRevert({ currentSnapshot, turnBeforeSnapshot, turnAfterSnapshot }) {
    const t0Kind = turnBeforeSnapshot?.kind ?? turnAfterSnapshot?.kind ?? currentSnapshot?.kind;
    const t1Kind = turnAfterSnapshot?.kind ?? turnBeforeSnapshot?.kind ?? currentSnapshot?.kind;
    const nowKind = currentSnapshot?.kind ?? t1Kind ?? t0Kind;
    assertValidKind(t0Kind, 'computeThreeWayRevert');
    assertValidKind(t1Kind, 'computeThreeWayRevert');
    assertValidKind(nowKind, 'computeThreeWayRevert');

    const t0Existed = Boolean(turnBeforeSnapshot?.existed);
    const t1Existed = Boolean(turnAfterSnapshot?.existed);
    const nowExisted = Boolean(currentSnapshot?.existed);

    if (!t0Existed && !t1Existed) {
        return { status: 'noop', reason: 'Turn did not create or modify this resource.' };
    }

    // 1. Resource created by turn (!T0.existed && T1.existed)
    if (!t0Existed && t1Existed) {
        if (!nowExisted) {
            return { status: 'noop', reason: 'Resource was already deleted.' };
        }
        const nowText = canonicalizeForDiff(nowKind, currentSnapshot.value);
        const t1Text = canonicalizeForDiff(t1Kind, turnAfterSnapshot.value);
        if (nowKind === t1Kind && nowText === t1Text) {
            return { status: 'delete' };
        }
        return {
            status: 'conflict',
            reason: 'Resource was modified after creation; refusing to delete newer edits.',
        };
    }

    // 2. Resource deleted by turn (T0.existed && !T1.existed)
    if (t0Existed && !t1Existed) {
        if (!nowExisted) {
            return {
                status: 'write',
                nextValue: cloneValue(t0Kind, turnBeforeSnapshot.value),
            };
        }
        return {
            status: 'conflict',
            reason: 'Resource was recreated afterward; refusing to overwrite.',
        };
    }

    // 3. Resource modified by turn (T0.existed && T1.existed)
    if (!nowExisted) {
        return {
            status: 'conflict',
            reason: 'Resource was deleted afterward.',
        };
    }

    const t0Text = canonicalizeForDiff(t0Kind, turnBeforeSnapshot.value);
    const t1Text = canonicalizeForDiff(t1Kind, turnAfterSnapshot.value);
    const nowText = canonicalizeForDiff(nowKind, currentSnapshot.value);

    if (t0Kind === t1Kind && t0Text === t1Text) {
        return { status: 'noop', reason: 'Turn produced no canonical change.' };
    }

    if (nowKind === t0Kind && nowText === t0Text) {
        return { status: 'noop', reason: 'Resource already matches pre-turn state.' };
    }

    if (nowKind === t1Kind && nowText === t1Text) {
        return {
            status: 'write',
            nextValue: cloneValue(t0Kind, turnBeforeSnapshot.value),
        };
    }

    if (t0Kind !== t1Kind || nowKind !== t1Kind) {
        return {
            status: 'conflict',
            reason: 'Resource format changed concurrently; refusing to overwrite.',
        };
    }

    const kind = t0Kind;

    if (kind === 'text') {
        const lineMerge = mergeTextThreeWay(nowText, t1Text, t0Text);
        if (!lineMerge.ok) {
            return {
                status: 'conflict',
                reason: 'Concurrent edits conflict with turn revert.',
                conflicts: lineMerge.conflicts,
            };
        }
        if (lineMerge.text === nowText) {
            return { status: 'noop', reason: 'Merged result matches current state.' };
        }
        return {
            status: 'write',
            nextValue: lineMerge.text,
        };
    }

    // JSON resource: strictly merge structurally (never run root-level YAML line
    // diff3 which can graft fields across distinct array items).
    const structural = mergeJsonStructurally(
        currentSnapshot.value,
        turnAfterSnapshot.value,
        turnBeforeSnapshot.value,
    );

    if (structural.ok) {
        if (canonicalizeForDiff('json', structural.value) === nowText) {
            return { status: 'noop', reason: 'Merged result matches current state.' };
        }
        return {
            status: 'write',
            nextValue: structural.value,
        };
    }

    // Compute read-only line-level diagnostics for conflict reporting only.
    const diagnosticLineMerge = mergeTextThreeWay(nowText, t1Text, t0Text);
    return {
        status: 'conflict',
        reason: structural.reason || 'Concurrent edits conflict with turn revert.',
        ...(!diagnosticLineMerge.ok && diagnosticLineMerge.conflicts.length > 0
            ? { conflicts: diagnosticLineMerge.conflicts }
            : {}),
    };
}
