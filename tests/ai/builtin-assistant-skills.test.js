import { describe, test, expect, jest } from '@jest/globals';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    ensureBundledSkillsPopulatedForUser,
    getBundledSkillsDefaultRoot,
    resetBundledSkillPopulateState,
    setBundledSkillsDefaultRoot,
} from '../../src/skills/bundled.js';
import { parseSkillFrontmatter } from '../../src/skills/frontmatter-parser.js';
import { setReadOnly } from '../../src/storage/index.js';
import { createLukerVfs } from '../../src/ai/vfs/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');
const SKILLS_ROOT = join(REPO_ROOT, 'default', 'skills', 'workbench');

const EXPECTED_SKILLS = [
    'luker-authoring-playbooks',
    'luker-troubleshooting',
    'luker-ui-and-code-map',
    'luker-vfs-and-schemas',
];

const EXPECTED_VFS_REFERENCES = [
    'character-and-worldbook.md',
    'first-party-subsystems.md',
    'preset-and-connections.md',
    'regex-and-skills.md',
    'state-and-variables.md',
];

const ALLOWED_SETTINGS_EXTENSION_KEYS = new Set([
    'memory_graph',
    'memory_lens',
    'orchestrator',
    'sd',
    'workbench',
]);

const ALLOWED_CARD_DATA_EXTENSION_KEYS = new Set([
    'world',
    'regex_scripts',
    'card_app',
    'luker',
]);

function walkMarkdownFiles(dir) {
    if (!existsSync(dir)) return [];
    const results = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
            results.push(...walkMarkdownFiles(full));
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
            results.push(full);
        }
    }
    return results.sort();
}

describe('Bundled Workbench Assistant Skills (default/skills/workbench/)', () => {
    test('contains exactly the four expected skill directories', () => {
        expect(existsSync(SKILLS_ROOT)).toBe(true);
        const dirs = readdirSync(SKILLS_ROOT, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name)
            .sort();
        expect(dirs).toEqual(EXPECTED_SKILLS);
    });

    test.each(EXPECTED_SKILLS)('%s has a valid SKILL.md with matching frontmatter name and description', (skillDir) => {
        const skillPath = join(SKILLS_ROOT, skillDir, 'SKILL.md');
        expect(existsSync(skillPath)).toBe(true);

        const content = readFileSync(skillPath, 'utf8');
        const parsed = parseSkillFrontmatter(content);

        expect(parsed.name).toBe(skillDir);
        expect(parsed.description.length).toBeGreaterThan(0);
        expect(parsed.metadata.version).toBeNull();

        const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
        expect(body.length).toBeGreaterThan(0);
    });

    test('luker-vfs-and-schemas provides all five non-empty schema reference files', () => {
        const refDir = join(SKILLS_ROOT, 'luker-vfs-and-schemas', 'references');
        expect(existsSync(refDir)).toBe(true);

        const files = readdirSync(refDir, { withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => entry.name)
            .sort();
        expect(files).toEqual(EXPECTED_VFS_REFERENCES);

        for (const file of EXPECTED_VFS_REFERENCES) {
            const fullPath = join(refDir, file);
            const text = readFileSync(fullPath, 'utf8').trim();
            expect(text.length).toBeGreaterThan(0);
        }
    });

    test('every relative reference path mentioned in each SKILL.md resolves to an existing non-empty file', () => {
        for (const skillDir of EXPECTED_SKILLS) {
            const skillRoot = join(SKILLS_ROOT, skillDir);
            const skillPath = join(skillRoot, 'SKILL.md');
            const content = readFileSync(skillPath, 'utf8');

            const refs = new Set();
            const inlineRefPattern = /\b(references\/[a-z0-9._/-]+\.md)\b/g;
            for (const match of content.matchAll(inlineRefPattern)) {
                refs.add(match[1]);
            }
            const mdLinkPattern = /\[[^\]]+\]\((?!https?:\/\/|#|\/)([^)#\s]+\.md)\)/g;
            for (const match of content.matchAll(mdLinkPattern)) {
                refs.add(match[1]);
            }

            const expectedRefs = skillDir === 'luker-vfs-and-schemas' ? EXPECTED_VFS_REFERENCES.length : 0;
            expect(refs.size).toBe(expectedRefs);

            for (const relRef of refs) {
                const resolved = resolve(skillRoot, relRef);
                expect(resolved.startsWith(skillRoot)).toBe(true);
                expect(existsSync(resolved)).toBe(true);
                expect(statSync(resolved).size).toBeGreaterThan(0);
            }
        }
    });

    test('keeps user-extensions paths abstract and allows only first-party or placeholder extension keys', () => {
        const allFiles = walkMarkdownFiles(SKILLS_ROOT);
        expect(allFiles.length).toBe(EXPECTED_SKILLS.length + EXPECTED_VFS_REFERENCES.length);

        const concreteUserExtPath = /\/runtime\/code\/user-extensions\/(?!<|\*|\s|$|`|'|")[^\s`'")>]+/g;
        const settingsExtPath = /\/settings\/extensions\/([a-z0-9_-]+)\.json\b/gi;
        const cardDataExtKey = /\bdata\.extensions\.([a-z0-9_-]+)\b/gi;

        for (const filePath of allFiles) {
            const rel = relative(REPO_ROOT, filePath);
            const content = readFileSync(filePath, 'utf8');

            const concretePaths = [...content.matchAll(concreteUserExtPath)].map((m) => m[0]);
            expect({ file: rel, concretePaths }).toEqual({ file: rel, concretePaths: [] });

            const unknownSettingsKeys = [...content.matchAll(settingsExtPath)]
                .map((m) => m[1])
                .filter((key) => !ALLOWED_SETTINGS_EXTENSION_KEYS.has(key));
            expect({ file: rel, unknownSettingsKeys }).toEqual({ file: rel, unknownSettingsKeys: [] });

            const unknownCardExtKeys = [...content.matchAll(cardDataExtKey)]
                .map((m) => m[1])
                .filter((key) => !ALLOWED_CARD_DATA_EXTENSION_KEYS.has(key));
            expect({ file: rel, unknownCardExtKeys }).toEqual({ file: rel, unknownCardExtKeys: [] });

            expect({ file: rel, legacyPaths: content.match(/\/skills\/(?:system|user)\b/g) || [] })
                .toEqual({ file: rel, legacyPaths: [] });
        }
    });

    test('lazy bundled-skill populate deduplicates concurrent calls, retries after failure, skips read-only mode, and seeds VFS /skills', async () => {
        const defaultRoot = join(REPO_ROOT, 'default');
        const tempRoot = mkdtempSync(join(os.tmpdir(), 'luker-bundled-lazy-'));
        const handle = `lazy-user-${Date.now()}`;
        const userRoot = join(tempRoot, handle);

        try {
            resetBundledSkillPopulateState(handle);
            setReadOnly(false);

            // 1. Failure does not poison populatedUsers; subsequent attempt retries and succeeds
            let attempts = 0;
            const flakyPopulate = jest.fn(async () => {
                attempts += 1;
                if (attempts === 1) {
                    throw new Error('transient disk error');
                }
                return { populated: true, installed: 4, replaced: 0, alreadyInstalled: 0 };
            });

            await expect(ensureBundledSkillsPopulatedForUser({
                handle,
                userRoot,
                defaultRoot,
                runGated: false,
                populateFn: flakyPopulate,
            })).rejects.toThrow('transient disk error');

            // 2. Concurrent calls share a single in-flight promise
            let releaseSecond;
            const gate = new Promise((r) => { releaseSecond = r; });
            const dedupPopulate = jest.fn(async () => {
                await gate;
                return { populated: true, installed: 4, replaced: 0, alreadyInstalled: 0 };
            });
            const p1 = ensureBundledSkillsPopulatedForUser({ handle, userRoot, defaultRoot, runGated: false, populateFn: dedupPopulate });
            const p2 = ensureBundledSkillsPopulatedForUser({ handle, userRoot, defaultRoot, runGated: false, populateFn: dedupPopulate });
            releaseSecond();
            const [r1, r2] = await Promise.all([p1, p2]);
            expect(dedupPopulate).toHaveBeenCalledTimes(1);
            expect(r1.populated).toBe(true);
            expect(r2.populated).toBe(true);

            // Subsequent call hits memoized cache
            const r3 = await ensureBundledSkillsPopulatedForUser({ handle, userRoot, defaultRoot, runGated: false, populateFn: dedupPopulate });
            expect(r3.cached).toBe(true);
            expect(dedupPopulate).toHaveBeenCalledTimes(1);

            // 3. Read-only mode skips without poisoning cache
            const roHandle = `${handle}-ro`;
            const roRoot = join(tempRoot, roHandle);
            resetBundledSkillPopulateState(roHandle);
            setReadOnly(true);
            const roRes = await ensureBundledSkillsPopulatedForUser({ handle: roHandle, userRoot: roRoot, defaultRoot, runGated: false });
            expect(roRes.skipped).toBe(true);
            setReadOnly(false);

            // 4. VFS /skills mount populates bundled workbench skills on first read
            const vfs = createLukerVfs({
                owner: { handle: roHandle, directories: { root: roRoot } },
                defaultRoot,
            });
            const wbSkills = await vfs.readdir('/skills/workbench');
            expect(wbSkills).toEqual(EXPECTED_SKILLS);

            // 5. Default bundled root is null unless explicitly injected via setBundledSkillsDefaultRoot
            expect(getBundledSkillsDefaultRoot()).toBeNull();
            setBundledSkillsDefaultRoot(defaultRoot);
            expect(getBundledSkillsDefaultRoot()).toBe(defaultRoot);
            setBundledSkillsDefaultRoot(null);
            expect(getBundledSkillsDefaultRoot()).toBeNull();
        } finally {
            setBundledSkillsDefaultRoot(null);
            setReadOnly(false);
            resetBundledSkillPopulateState();
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });
});
