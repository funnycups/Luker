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
 * Chunks arrive at arbitrary byte boundaries, including mid multi-byte
 * UTF-8 sequence, so text goes through `StringDecoder` and lines are
 * buffered across chunks; `chunk.toString('utf8')` would corrupt CJK and
 * emoji split across a boundary.
 *
 * Throws `RestoreDumpInvalidError` on a record that is not valid JSON or
 * lacks `sql`/`params`.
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
 * The dump is data, not SQL: a record is accepted only when its `sql` is the
 * exact INSERT the engine's own dump writer emits for one of `tables` and its
 * params are scalars matching that table's columns. The statement executed is
 * the one rebuilt from `tables`, never the uploaded text. Anything else throws
 * `RestoreDumpInvalidError` before it runs. The caller runs this inside the
 * restore transaction so any throw rolls the whole restore back.
 *
 * Every table's first column is `handle`, and the dump carries the source
 * account's handle there; it is replaced with `handle` so the rows land on
 * the account being restored. Rows the database refuses for their values make
 * the dump invalid: a value that does not fit its column type, or a row that
 * breaks a constraint, such as two rows of different accounts sharing a key.
 * `dialect.isInvalidRow` tells those errors apart from the others.
 * @param {AsyncIterable<Buffer|string>} stream
 * @param {{tables: readonly {name: string, cols: string[], pkCols?: readonly string[]}[], placeholder: (index: number) => string, isInvalidRow: (err: unknown) => boolean, buildUpsertSql?: (table: {name: string, cols: string[], pkCols?: readonly string[]}) => string}} dialect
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
            tableName: table.name,
            sql,
            upsertSql,
            columnCount: table.cols.length,
            bucketIndex: table.name === 'named_docs' ? table.cols.indexOf('bucket') : -1,
        });
    }
    for await (const record of readDumpRecords(stream)) {
        // Validate every line before category filtering so malformed or
        // injected records on unselected tables still reject the entire dump.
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
        const targetSql = mode === 'merge' ? statement.upsertSql : statement.sql;
        try {
            await execute(targetSql, [handle, ...record.params.slice(1)]);
        } catch (err) {
            if (dialect.isInvalidRow(err)) throw new RestoreDumpInvalidError(err.message);
            throw err;
        }
    }
}
