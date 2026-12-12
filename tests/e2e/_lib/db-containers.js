// Spin up ephemeral mysql / postgres containers via testcontainers so the
// LAN Sync mysql / postgres specs can run their full pair-and-sync flow
// against real engines without depending on a long-lived dev database.
//
// Both helpers return `{ url, host, port, stop }`. The URL targets the
// root user against a chosen database; for two-server specs the caller
// invokes the helper TWICE per container (or creates two databases up
// front) so each Luker process has an isolated namespace.
//
// `Wait.forLogMessage` is preferred over `forSuccessfulCommand`: the
// official mysql/postgres images print a distinctive "ready for
// connections" line as the final startup signal. The test harness
// blocks on that and only then opens the first connection — avoiding
// races where the schema bootstrap inside Luker hits the engine
// while it's still finishing crash recovery on a cold start.

import { GenericContainer, Wait } from 'testcontainers';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { manageContainerLifecycle } from './container-lifecycle.js';

const ROOT_PASSWORD = 'luker-test-root';

function validateDatabaseNames(caller, databases) {
    if (!Array.isArray(databases) || databases.length === 0) {
        throw new TypeError(`${caller}: databases must be a non-empty array`);
    }
    for (const db of databases) {
        if (typeof db !== 'string' || !/^[A-Za-z0-9_]+$/.test(db)) {
            throw new Error(`${caller}: unsafe database name "${db}"`);
        }
    }
}

/**
 * @typedef {object} DbContainerHandle
 * @property {string} url        Connection string with root creds + db.
 * @property {string} host       Host the container is bound to.
 * @property {number} port       Random mapped port on the host.
 * @property {() => Promise<void>} stop  Stop the container and free the port.
 */

/**
 * @typedef {object} DbContainerOpts
 * @property {string[]} databases   Names of empty databases to create at
 *   boot. The first one is used in the returned `url`.
 * @property {number} [startupTimeoutMs]  Override the default startup
 *   wait (mysql cold-starts are slower on first pull).
 * @property {object} [scope]  Optional managed ResourceScope for LIFO disposal.
 */

/**
 * Start a one-off mysql:8.0 container with the requested databases.
 *
 * @param {DbContainerOpts} opts
 * @returns {Promise<DbContainerHandle & { urlFor: (db: string) => string }>}
 */
export async function startMysqlContainer({ databases = ['luker'], startupTimeoutMs = 180_000, scope } = {}) {
    validateDatabaseNames('startMysqlContainer', databases);
    const primaryDb = databases[0];
    return manageContainerLifecycle({
        scope,
        label: 'mysql:8.0 container',
        start: () => new GenericContainer('mysql:8.0')
            .withEnvironment({
                MYSQL_ROOT_PASSWORD: ROOT_PASSWORD,
                MYSQL_DATABASE: primaryDb,
            })
            .withExposedPorts(3306)
            // Cover the image's VOLUME /var/lib/mysql with tmpfs so Docker
            // never allocates an anonymous disk volume for ephemeral tests.
            .withTmpFs({ '/var/lib/mysql': 'rw' })
            // The mysql:8.0 entrypoint logs the "ready for connections" line
            // twice — first when init scripts run, then on the second listen.
            // Anchor on the second occurrence so the pool is ready before any
            // test query.
            .withWaitStrategy(Wait.forLogMessage(/ready for connections.*port: 3306/, 2))
            .withStartupTimeout(startupTimeoutMs)
            .start(),
        init: async (container, stop) => {
            const host = container.getHost();
            const port = container.getMappedPort(3306);
            const urlFor = (db) => `mysql://root:${encodeURIComponent(ROOT_PASSWORD)}@${host}:${port}/${encodeURIComponent(db)}`;
            // Create the remaining databases (the first one is created by the
            // MYSQL_DATABASE env var). We open a transient root pool against the
            // server (no db scoped) for the CREATE DATABASE statements.
            if (databases.length > 1) {
                const adminPool = mysql.createPool({
                    uri: `mysql://root:${encodeURIComponent(ROOT_PASSWORD)}@${host}:${port}/`,
                    connectionLimit: 2,
                });
                try {
                    for (const db of databases.slice(1)) {
                        await adminPool.query(`CREATE DATABASE IF NOT EXISTS \`${db}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
                    }
                } finally {
                    await adminPool.end();
                }
            }
            return {
                url: urlFor(primaryDb),
                urlFor,
                host,
                port,
                stop,
            };
        },
    });
}

/**
 * Start a one-off postgres:16 container with the requested databases.
 *
 * @param {DbContainerOpts} opts
 * @returns {Promise<DbContainerHandle & { urlFor: (db: string) => string }>}
 */
export async function startPostgresContainer({ databases = ['luker'], startupTimeoutMs = 120_000, scope } = {}) {
    validateDatabaseNames('startPostgresContainer', databases);
    const primaryDb = databases[0];
    return manageContainerLifecycle({
        scope,
        label: 'postgres:16 container',
        start: () => new GenericContainer('postgres:16')
            .withEnvironment({
                POSTGRES_PASSWORD: ROOT_PASSWORD,
                POSTGRES_DB: primaryDb,
            })
            .withExposedPorts(5432)
            // Cover the image's VOLUME /var/lib/postgresql/data with tmpfs so
            // Docker never allocates an anonymous disk volume for ephemeral tests.
            .withTmpFs({ '/var/lib/postgresql/data': 'rw' })
            // The postgres image prints "database system is ready to accept
            // connections" twice (initdb then the actual server bind); anchor
            // on the second so the pool query in `urlFor` doesn't race the
            // first-boot init.
            .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
            .withStartupTimeout(startupTimeoutMs)
            .start(),
        init: async (container, stop) => {
            const host = container.getHost();
            const port = container.getMappedPort(5432);
            const urlFor = (db) => `postgresql://postgres:${encodeURIComponent(ROOT_PASSWORD)}@${host}:${port}/${encodeURIComponent(db)}`;
            if (databases.length > 1) {
                const adminClient = new pg.Client({ connectionString: urlFor(primaryDb) });
                await adminClient.connect();
                try {
                    for (const db of databases.slice(1)) {
                        // CREATE DATABASE is non-transactional; emit it raw and
                        // swallow "already exists" so the helper is idempotent
                        // across test re-runs on a reused container.
                        try {
                            await adminClient.query(`CREATE DATABASE "${db}"`);
                        } catch (err) {
                            if (!/already exists/i.test(String(err?.message || ''))) throw err;
                        }
                    }
                } finally {
                    await adminClient.end();
                }
            }
            return {
                url: urlFor(primaryDb),
                urlFor,
                host,
                port,
                stop,
            };
        },
    });
}
