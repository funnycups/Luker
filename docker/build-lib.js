import getWebpackServeMiddleware from '../src/middleware/webpack-serve.js';

const middleware = getWebpackServeMiddleware();
await middleware.runWebpackCompiler({ forceDist: true, pruneCache: true, minify: true });
