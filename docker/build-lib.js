import { runFrontendBuild } from '../src/frontend-bundles/index.js';

console.log();
console.log('Compiling frontend bundles...');
await runFrontendBuild({ forceDist: true, pruneCache: true, minify: true });
