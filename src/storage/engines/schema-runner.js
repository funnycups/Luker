import fsAsync from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';

// Migration files live at <migrationsDir>/<kind>/NNNN-<slug>.sql. The leading
// integer is the schema version this migration advances to; ordering and the
// "already applied" check are purely numeric, so file slugs are decorative.
const FILE_PATTERN = /^(\d{4,})-.+\.sql$/;

function listMigrations(entries, jsMigrations = null) {
    const byNumber = new Map();
    for (const name of entries) {
        const m = FILE_PATTERN.exec(name);
        if (m) {
            const number = Number(m[1]);
            byNumber.set(number, { number, name, kind: 'sql' });
        }
    }
    if (jsMigrations) {
        const pairs = jsMigrations instanceof Map
            ? [...jsMigrations.entries()]
            : Object.entries(jsMigrations).map(([k, v]) => [Number(k), v]);
        for (const [number, fn] of pairs) {
            if (!Number.isInteger(number) || number <= 0 || typeof fn !== 'function') {
                throw new Error(`Invalid jsMigration entry for version "${number}"`);
            }
            byNumber.set(number, { number, fn, kind: 'js' });
        }
    }
    return [...byNumber.values()].sort((a, b) => a.number - b.number);
}

function checkVersionFloor(kind, current, steps) {
    const maxKnown = steps.length > 0 ? steps[steps.length - 1].number : 0;
    if (current > maxKnown) {
        throw new Error(`schema version ${current} is newer than max known migration ${maxKnown} for engine "${kind}"`);
    }
}

/**
 * Apply pending SQL and/or programmatic JS migrations for the given engine kind.
 */
export async function runMigrations({
    kind,
    executor,
    migrationsDir,
    readVersion,
    writeVersion,
    jsMigrations = null,
    targetVersion = Infinity,
}) {
    const dir = path.join(migrationsDir, kind);
    let entries;
    try {
        entries = await fsAsync.readdir(dir);
    } catch (err) {
        if (err && err.code === 'ENOENT') entries = [];
        else throw err;
    }
    const steps = listMigrations(entries, jsMigrations);

    const current = await readVersion();
    checkVersionFloor(kind, current, steps);

    for (const step of steps) {
        if (step.number <= current || step.number > targetVersion) continue;
        if (step.kind === 'js') {
            await step.fn();
        } else {
            const sql = await fsAsync.readFile(path.join(dir, step.name), 'utf8');
            await executor(sql);
        }
        await writeVersion(step.number);
    }
}

/**
 * Synchronous variant of `runMigrations` for callers that cannot tolerate a
 * Promise boundary — currently only `sqlite-schema.js`.
 */
export function runMigrationsSync({
    kind,
    executor,
    migrationsDir,
    readVersion,
    writeVersion,
    jsMigrations = null,
    targetVersion = Infinity,
}) {
    const dir = path.join(migrationsDir, kind);
    let entries;
    try {
        entries = fsSync.readdirSync(dir);
    } catch (err) {
        if (err && err.code === 'ENOENT') entries = [];
        else throw err;
    }
    const steps = listMigrations(entries, jsMigrations);

    const current = readVersion();
    checkVersionFloor(kind, current, steps);

    for (const step of steps) {
        if (step.number <= current || step.number > targetVersion) continue;
        if (step.kind === 'js') {
            step.fn();
        } else {
            const sql = fsSync.readFileSync(path.join(dir, step.name), 'utf8');
            executor(sql);
        }
        writeVersion(step.number);
    }
}
