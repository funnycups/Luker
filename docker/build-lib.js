import path from 'node:path';
import process from 'node:process';
import { runFrontendBuild } from '../src/frontend-bundles/index.js';
import { stagePrebuiltBundlesDir } from '../src/frontend-bundles/prebuilt.js';

console.log();
console.log('Compiling frontend bundles...');
const result = await runFrontendBuild({ forceDist: true, pruneCache: true, minify: true });
stagePrebuiltBundlesDir(result.outputDir, path.resolve(process.cwd(), 'dist', '_prebuilt-bundles'));
