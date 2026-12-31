import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import { getConfigFilePath, reloadConfigCache, setConfigFilePath } from '../src/util/config.js';
import {
    setBackupsDirectory,
    setGlobalExtensionsDirectory,
    setServerPluginsDirectory,
} from '../src/constants.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Always bootstrap Jest workers from the committed `default/config.yaml` so
// local developer settings in the gitignored repo-root `config.yaml` (such as
// hostWhitelist or thumbnail format overrides) never drift test results from CI.
const configPath = path.resolve(__dirname, '../default/config.yaml');

if (!getConfigFilePath()) {
    setConfigFilePath(configPath);
    reloadConfigCache();
}

// Mirror what server.js sets so middleware that reads files under
// `globalThis.DATA_ROOT` (e.g. basicAuth's unauthorized.html lookup) does not
// blow up under jest.
//
// IMPORTANT: point DATA_ROOT at an out-of-tree scratch dir, NOT the repo's
// public/ folder. Several code paths under src/endpoints/{characters,
// tokenizers}.js and src/transformers.js create `${DATA_ROOT}/_cache/...`
// on module load or first cache lookup. Aiming DATA_ROOT at `public/` used
// to leak a runtime `public/_cache/` tree into the working directory
// during every jest run (untracked but visible in `git status`). Using a
// per-process scratch dir keeps the repo clean and matches server.js
// convention of DATA_ROOT being disjoint from the source tree. The
// scratch dir is also seeded with the small default assets those
// endpoints look for (currently just an empty structure — tests that
// need real seed data build their own dataRoot with startServer /
// makeEndpointHarness / makeTempFsEngineHarness).
// Bootstrap only. The harness setup replaces this path with a managed run
// directory before the test module evaluates and removes this bootstrap root.
// Redirect global mutable host directories (DATA_ROOT, globalExtensions,
// serverPlugins, backups) into the same per-worker scratch tree so no test
// ever mutates files under the repository working tree.
if (!globalThis.DATA_ROOT) {
    const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-jest-bootstrap-'));
    const dataRoot = path.join(scratchRoot, 'data');
    const globalExtensionsDir = path.join(scratchRoot, 'global-extensions');
    const serverPluginsDir = path.join(scratchRoot, 'plugins');
    const backupsDir = path.join(scratchRoot, 'backups');
    fs.mkdirSync(dataRoot, { recursive: true });
    fs.mkdirSync(globalExtensionsDir, { recursive: true });
    fs.mkdirSync(serverPluginsDir, { recursive: true });
    fs.mkdirSync(backupsDir, { recursive: true });
    globalThis.__lukerJestBootstrapRoot = scratchRoot;
    globalThis.DATA_ROOT = dataRoot;
    setGlobalExtensionsDirectory(globalExtensionsDir);
    setServerPluginsDirectory(serverPluginsDir);
    setBackupsDirectory(backupsDir);
}

// ---------------------------------------------------------------------------
// public/lib.js — the real module eagerly imports browser-only UMD bundles
// (notably @iconfu/svg-inject which calls document.createElement at load
// time). We don't stub document/window globally because some node libraries
// (e.g. @agnai/web-tokenizers) inspect their presence to pick a runtime
// branch. Instead we redirect `public/lib.js` through moduleNameMapper to
// the source bundle entry — see jest.config.json. That gives tests real
// lodash/Fuse/yaml/etc. without dragging the DOM-touching scripts in.
//
// Browser module globals (`Luker`, `st`, `SillyTavern`, `jQuery`, `$`) are
// intentionally NOT installed globally here. Tests that load browser modules
// declare their explicit dependencies via `tests/util/browser-module-context.js`
// (or `@jest-environment jsdom`) so missing capabilities stay observable.
// ---------------------------------------------------------------------------

