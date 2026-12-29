#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_SRC_DIR = path.join(ROOT_DIR, 'src', 'cli');
const SKILL_SRC_FILE = path.join(ROOT_DIR, 'skills', 'luker-cli', 'SKILL.md');
const LICENSE_SRC_FILE = path.join(ROOT_DIR, 'LICENSE');
const PKG_DIR = path.join(ROOT_DIR, 'packages', 'luker-cli');
const PKG_JSON_PATH = path.join(PKG_DIR, 'package.json');
const ROOT_PKG_JSON_PATH = path.join(ROOT_DIR, 'package.json');

function parseVersionArg(argv) {
    for (let i = 0; i < argv.length; i += 1) {
        if (argv[i] === '--version' && argv[i + 1]) {
            return String(argv[i + 1]).trim();
        }
    }
    return '';
}

function copyDirClean(srcDir, destDir) {
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.mkdirSync(destDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
        const src = path.join(srcDir, entry.name);
        const dest = path.join(destDir, entry.name);
        if (entry.isDirectory()) {
            copyDirClean(src, dest);
        } else if (entry.isFile()) {
            fs.copyFileSync(src, dest);
        }
    }
}

const rootPkg = JSON.parse(fs.readFileSync(ROOT_PKG_JSON_PATH, 'utf8'));
const cliPkg = JSON.parse(fs.readFileSync(PKG_JSON_PATH, 'utf8'));
const overrideVersion = parseVersionArg(process.argv.slice(2)) || String(process.env.PUBLISH_VERSION || '').trim();
const targetVersion = overrideVersion || rootPkg.version;

cliPkg.version = targetVersion;
cliPkg.dependencies = {
    '@modelcontextprotocol/sdk': rootPkg.dependencies['@modelcontextprotocol/sdk'],
    yargs: rootPkg.dependencies.yargs,
};
fs.writeFileSync(PKG_JSON_PATH, `${JSON.stringify(cliPkg, null, 4)}\n`, 'utf8');

copyDirClean(CLI_SRC_DIR, path.join(PKG_DIR, 'src'));

const destSkillDir = path.join(PKG_DIR, 'skills', 'luker-cli');
fs.rmSync(path.join(PKG_DIR, 'skills'), { recursive: true, force: true });
fs.mkdirSync(destSkillDir, { recursive: true });
fs.copyFileSync(SKILL_SRC_FILE, path.join(destSkillDir, 'SKILL.md'));

if (fs.existsSync(LICENSE_SRC_FILE)) {
    fs.copyFileSync(LICENSE_SRC_FILE, path.join(PKG_DIR, 'LICENSE'));
}

process.stdout.write(`Staged @funnycups/luker-cli@${targetVersion} in ${PKG_DIR}\n`);
