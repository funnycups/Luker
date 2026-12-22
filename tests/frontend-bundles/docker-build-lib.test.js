import { afterEach, describe, expect, jest, test } from '@jest/globals';

const originalPrebuiltDir = process.env.LUKER_PREBUILT_BUNDLES_DIR;

afterEach(() => {
    if (originalPrebuiltDir === undefined) {
        delete process.env.LUKER_PREBUILT_BUNDLES_DIR;
    } else {
        process.env.LUKER_PREBUILT_BUNDLES_DIR = originalPrebuiltDir;
    }
    jest.resetModules();
});

describe('docker/build-lib.js', () => {
    test('disables prebuilt bundle lookup and watcher even when LUKER_PREBUILT_BUNDLES_DIR is set', async () => {
        process.env.LUKER_PREBUILT_BUNDLES_DIR = '/nonexistent-prebuilt-bundles-dir';
        const runWebpackCompiler = jest.fn(async () => {});
        const getWebpackServeMiddleware = jest.fn(() => ({ runWebpackCompiler }));

        jest.unstable_mockModule('../../src/middleware/webpack-serve.js', () => ({
            default: getWebpackServeMiddleware,
        }));

        await import('../../docker/build-lib.js');

        expect(getWebpackServeMiddleware).toHaveBeenCalledTimes(1);
        expect(getWebpackServeMiddleware).toHaveBeenCalledWith({
            prebuiltBundleDir: null,
            enableWatcher: false,
        });
        expect(runWebpackCompiler).toHaveBeenCalledWith({
            forceDist: true,
            pruneCache: true,
            minify: true,
        });
    });
});
