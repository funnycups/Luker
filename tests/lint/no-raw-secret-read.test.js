import { RuleTester } from 'eslint';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const requireCjs = createRequire(import.meta.url);
const rule = requireCjs('../../eslint-rules/no-raw-secret-read.cjs');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const repoPath = (rel) => path.resolve(REPO_ROOT, rel);

const ruleTester = new RuleTester({
    parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
});

ruleTester.run('no-raw-secret-read', rule, {
    valid: [
        {
            code: `import {
                       SECRET_KEYS,
                       parseRequestedSecretId,
                       resolveSecretValue,
                       resolveRequestSecret,
                       requireRequestSecret,
                   } from '../secrets/manager.js';
                   export function handler(req, res) {
                       const id = parseRequestedSecretId(req);
                       const a = resolveRequestSecret(req, SECRET_KEYS.NOVEL);
                       const b = resolveSecretValue({ directories: req.user.directories, key: SECRET_KEYS.NOVEL, secretId: id });
                       return { a, b, mw: requireRequestSecret(SECRET_KEYS.NOVEL) };
                   }`,
            filename: repoPath('src/endpoints/foo.js'),
        },
        {
            code: `import { SecretManager } from './secrets.js';
                   export function state(req) {
                       return new SecretManager(req.user.directories).getSecretState();
                   }`,
            filename: repoPath('src/endpoints/foo.js'),
        },
        {
            code: `import { resolveUpstreamEndpoint } from '../util/upstream-endpoint.js';
                   export function resolve(ctx, key) {
                       return resolveUpstreamEndpoint({
                           readSecret: () => ctx.secrets.read(key),
                       });
                   }`,
            filename: repoPath('src/luker-dispatch/providers/foo.js'),
        },
        {
            code: `import { readSecret } from '../secrets/manager.js';
                   export function read(directories, key) {
                       return readSecret(directories, key);
                   }`,
            filename: repoPath('src/endpoints/secrets.js'),
        },
        {
            code: `export function readSecret(directories, key) {
                       return new SecretManager(directories).readSecret(key);
                   }
                   export function wrapper(directories, key) {
                       return readSecret(directories, key);
                   }`,
            filename: repoPath('src/secrets/manager.js'),
        },
        {
            code: `import { readSecret } from './other-helper.js';
                   export function helper(a) {
                       return readSecretHelper(a);
                   }`,
            filename: repoPath('src/endpoints/foo.js'),
        },
        {
            code: 'export { resolveRequestSecret } from \'../secrets/manager.js\';',
            filename: repoPath('src/endpoints/foo.js'),
        },
    ],
    invalid: [
        {
            code: 'import { readSecret } from \'../secrets/manager.js\';',
            filename: repoPath('src/endpoints/foo.js'),
            errors: [{ messageId: 'rawSecretImport' }],
        },
        {
            code: 'import { readSecret as rs } from \'../secrets/manager.js\';',
            filename: repoPath('src/endpoints/foo.js'),
            errors: [{ messageId: 'rawSecretImport' }],
        },
        {
            code: 'import { readSecret } from \'./secrets.js\';',
            filename: repoPath('src/endpoints/foo.js'),
            errors: [{ messageId: 'rawSecretImport' }],
        },
        {
            code: 'import { readSecret as loadKey } from \'../endpoints/secrets.js\';',
            filename: repoPath('src/google/foo.js'),
            errors: [{ messageId: 'rawSecretImport' }],
        },
        {
            code: `export function h(req, key) {
                       return readSecret(req.user.directories, key);
                   }`,
            filename: repoPath('src/endpoints/foo.js'),
            errors: [{ messageId: 'rawSecretCall' }],
        },
        {
            code: `export function h(manager, key) {
                       return manager.readSecret(key);
                   }`,
            filename: repoPath('src/endpoints/foo.js'),
            errors: [{ messageId: 'rawSecretCall' }],
        },
        {
            code: `export function h(directories, key) {
                       return new SecretManager(directories).readSecret(key);
                   }`,
            filename: repoPath('src/vectors/foo.js'),
            errors: [{ messageId: 'rawSecretCall' }],
        },
        {
            code: `export function h(manager, key) {
                       return manager?.readSecret(key);
                   }`,
            filename: repoPath('src/additional-headers.js'),
            errors: [{ messageId: 'rawSecretCall' }],
        },
        {
            code: `export function h(manager, key) {
                       return manager['readSecret'](key);
                   }`,
            filename: repoPath('src/luker-dispatch/foo.js'),
            errors: [{ messageId: 'rawSecretCall' }],
        },
        {
            code: 'export { readSecret } from \'../secrets/manager.js\';',
            filename: repoPath('src/endpoints/foo.js'),
            errors: [{ messageId: 'rawSecretImport' }],
        },
        {
            code: 'export { readSecret as loadKey } from \'./secrets.js\';',
            filename: repoPath('src/endpoints/foo.js'),
            errors: [{ messageId: 'rawSecretImport' }],
        },
        {
            code: 'export { "readSecret" as loadKey } from \'./secrets.js\';',
            filename: repoPath('src/endpoints/foo.js'),
            errors: [{ messageId: 'rawSecretImport' }],
        },
    ],
});
