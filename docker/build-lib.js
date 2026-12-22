import getWebpackServeMiddleware from '../src/middleware/webpack-serve.js';

const middleware = getWebpackServeMiddleware({ prebuiltBundleDir: null, enableWatcher: false });
await middleware.runWebpackCompiler({ forceDist: true, pruneCache: true, minify: true });
