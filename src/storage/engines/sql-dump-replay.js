import { StringDecoder } from 'node:string_decoder';
import { RestoreDumpInvalidError } from '../errors.js';
import { normalizeEngineCategories } from '../migration/selection-mapping.js';
import { isTableSelected } from './user-tables.js';

function parseDumpRecord(line) {
    let record;
    try {
        record = JSON.parse(line);
    } catch (err) {
        throw new RestoreDumpInvalidError(err.message);
    }
    if (!record || typeof record.sql !== 'string' || !Array.isArray(record.params)) {
        throw new RestoreDumpInvalidError('record is not a {sql, params} object');
    }
    return record;
}

/**
 * Yields the `{sql, params}` records of a mysql/postgres engine dump:
 * newline-separated JSON, in stream order.
 *
 * @param {AsyncIterable<Buffer|string>} stream
 * @returns {AsyncGenerator<{sql: string, params: unknown[]}>}
 */
export async function* readDumpRecords(stream) {
    const decoder = new StringDecoder('utf8');
    let buf = '';
    for await (const chunk of stream) {
        buf += decoder.write(chunk);
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            yield parseDumpRecord(line);
        }
    }
    buf += decoder.end();
    const tail = buf.trim();
    if (tail) yield parseDumpRecord(tail);
}

/**
 * The INSERT statement an engine dump writes for one table.
 * @param {{name: string, cols: string[]}} table
 * @param {(index: number) => string} placeholder Bind placeholder for the 0-based column index.
 */
export function dumpInsertSql(table, placeholder) {
    const placeholders = table.cols.map((_, i) => placeholder(i)).join(', ');
    return `INSERT INTO ${table.name} (${table.cols.join(', ')}) VALUES (${placeholders})`;
}

function isScalarParam(value) {
    return value === null || ['string', 'number', 'boolean'].includes(typeof value);
}

/**
 * Replays a mysql/postgres engine dump through `execute`.
 *
 * Supports both current-schema table definitions (`dialect.tables`) and
 * optional legacy v1/v2 table adapters (`dialect.legacyAdapters`) that expand
 * single-`doc` dump rows into normalized parent + child rows inside the same
 * restore transaction while preserving the strict SQL allowlist contract.
 *
 * @param {AsyncIterable<Buffer|string>} stream
 * @param {{
 *   tables: readonly {name: string, cols: string[], pkCols?: readonly string[]}[],
 *   placeholder: (index: number) => string,
 *   isInvalidRow: (err: unknown) => boolean,
 *   buildUpsertSql?: (table: {name: string, cols: string[], pkCols?: readonly string[]}) => string,
 *   legacyAdapters?: readonly {
 *     table: { name: string, cols: string[] },
 *     categoryTable: string,
 *     expand: (params: unknown[], handle: string, mode: 'overwrite' | 'merge') => Array<{ sql: string, params: unknown[] }>,
 *   }[],
 * }} dialect
 * @param {string} handle
 * @param {(sql: string, params: unknown[]) => Promise<unknown>} execute
 * @param {{categories?: Record<string, unknown>|null, mode?: 'overwrite'|'merge'}} [options]
 */
export async function replaySqlDump(stream, dialect, handle, execute, { categories = null, mode = 'overwrite' } = {}) {
    if (mode !== 'overwrite' && mode !== 'merge') {
        throw new Error(`replaySqlDump: unsupported restore mode "${mode}"`);
    }
    if (mode === 'merge' && typeof dialect.buildUpsertSql !== 'function') {
        throw new Error('replaySqlDump: merge mode requires dialect.buildUpsertSql');
    }
    const normalizedCategories = categories == null ? null : normalizeEngineCategories(categories);
    const statements = new Map();
    for (const table of dialect.tables) {
        if (table.cols[0] !== 'handle') {
            throw new Error(`dump table ${table.name} must start with the handle column`);
        }
        const sql = dumpInsertSql(table, dialect.placeholder);
        const upsertSql = mode === 'merge' ? dialect.buildUpsertSql(table) : null;
        statements.set(sql, {
            kind: 'direct',
            tableName: table.name,
            sql,
            upsertSql,
            columnCount: table.cols.length,
            bucketIndex: table.name === 'named_docs' ? table.cols.indexOf('bucket') : -1,
        });
    }
    if (Array.isArray(dialect.legacyAdapters)) {
        for (const adapter of dialect.legacyAdapters) {
            if (adapter.table.cols[0] !== 'handle') {
                throw new Error(`legacy dump table ${adapter.table.name} must start with the handle column`);
            }
            const sql = dumpInsertSql(adapter.table, dialect.placeholder);
            statements.set(sql, {
                kind: 'legacy',
                tableName: adapter.categoryTable ?? adapter.table.name,
                columnCount: adapter.table.cols.length,
                expand: adapter.expand,
            });
        }
    }

    // Track parent keys already reset during merge-mode replay of normalized
    // parent rows so stale child rows from the live target do not linger after
    // merging an incoming chat/settings/world row.
    const preResetParent = mode === 'merge' && typeof dialect.buildMergeParentReset === 'function'
        ? dialect.buildMergeParentReset
        : null;

    for await (const record of readDumpRecords(stream)) {
        const statement = statements.get(record.sql);
        if (!statement) {
            throw new RestoreDumpInvalidError('record is not an INSERT written by the engine dump');
        }
        if (record.params.length !== statement.columnCount) {
            throw new RestoreDumpInvalidError(`record has ${record.params.length} params, expected ${statement.columnCount}`);
        }
        if (!record.params.every(isScalarParam)) {
            throw new RestoreDumpInvalidError('record params must be strings, numbers, booleans or null');
        }
        if (statement.kind === 'legacy') {
            if (normalizedCategories && !isTableSelected(statement.tableName, normalizedCategories)) {
                continue;
            }
            let expanded;
            try {
                expanded = statement.expand(record.params, handle, mode);
            } catch (err) {
                throw new RestoreDumpInvalidError(err?.message || 'Invalid legacy dump row');
            }
            for (const step of expanded) {
                try {
                    await execute(step.sql, step.params);
                } catch (err) {
                    if (dialect.isInvalidRow(err)) throw new RestoreDumpInvalidError(err.message);
                    throw err;
                }
            }
            continue;
        }
        if (statement.tableName === 'named_docs') {
            const bucket = record.params[statement.bucketIndex];
            if (typeof bucket !== 'string') {
                throw new RestoreDumpInvalidError('named_docs bucket param must be a string');
            }
            if (normalizedCategories) {
                const selected = bucket === 'globalStates'
                    ? normalizedCategories.globalStates
                    : normalizedCategories.namedDocs;
                if (!selected) continue;
            }
        } else if (normalizedCategories && !isTableSelected(statement.tableName, normalizedCategories)) {
            continue;
        }
        const boundParams = [handle, ...record.params.slice(1)];
        const targetSql = mode === 'merge' ? statement.upsertSql : statement.sql;
        try {
            if (preResetParent) {
                const resetSteps = preResetParent(statement.tableName, boundParams);
                for (const reset of resetSteps) {
                    await execute(reset.sql, reset.params);
                }
            }
            await execute(targetSql, boundParams);
        } catch (err) {
            if (dialect.isInvalidRow(err)) throw new RestoreDumpInvalidError(err.message);
            throw err;
        }
    }
}
