import { test, expect } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const S3_CLIENT_URL = pathToFileURL(resolve(REPO_ROOT, 'src/sync/backends/s3/client.js')).href;
const UTIL_URL = pathToFileURL(resolve(REPO_ROOT, 'src/util.js')).href;
const DEFAULT_CONFIG_PATH = resolve(REPO_ROOT, 'default/config.yaml');

test('importing src/sync/backends/s3/client.js and closing an unused client does not load @aws-sdk/client-s3', () => {
    const script = `
        import { registerHooks } from 'node:module';
        const resolved = [];
        registerHooks({
            resolve(specifier, context, nextResolve) {
                resolved.push(specifier);
                return nextResolve(specifier, context);
            },
        });
        const { setConfigFilePath } = await import(${JSON.stringify(UTIL_URL)});
        setConfigFilePath(${JSON.stringify(DEFAULT_CONFIG_PATH)});
        const { createS3Client } = await import(${JSON.stringify(S3_CLIENT_URL)});
        const client = createS3Client({
            owner: 'test-owner',
            settings: {
                endpoint: 'https://s3.example.com',
                region: 'us-east-1',
                bucket: 'test-bucket',
                prefix: '',
                forcePathStyle: true,
                accessKeyId: 'test-key',
                secretAccessKey: 'test-secret',
            },
        });
        await client.close();
        console.log(JSON.stringify({ resolved }));
    `;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
    });
    const result = JSON.parse(out.trim().split('\n').pop());
    expect(result.resolved).not.toContain('@aws-sdk/client-s3');
});
