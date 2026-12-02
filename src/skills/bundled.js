import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createSkillRepository } from './repository.js';
import { parseSkillFrontmatter } from './frontmatter-parser.js';

/**
 * Bundled-skill mirror logic.
 *
 * Luker ships a set of default global skills under default/skills/global/.
 * On fresh install we copy them into the user's data root; users can also
 * trigger a re-import explicitly (which overwrites same-named skills).
 */

/**
 * 启动时增量补装内置全局 Skills（来自 `defaultRoot/skills/global/`）。
 *
 * 即使 `userRoot/skills/global/` 已经非空（例如老版本用户升级或用户已自建 Skill），
 * 也会逐个检查出厂目录：仅补装缺失的内置 Skill，绝不覆盖用户已有的同名 Skill。
 *
 * 始终返回统一的 `{ populated, installed, replaced, alreadyInstalled }` 结构，
 * 避免调用方按条件分支解包。
 *
 * @param {object} opts
 * @param {string} opts.defaultRoot - 包含 `skills/global/` 的默认资源根目录。
 * @param {string} opts.userRoot - 用户数据根目录。
 * @returns {Promise<{populated:boolean, installed:number, replaced:number, alreadyInstalled:number}>}
 */
export async function ensureFreshInstallPopulate({ defaultRoot, userRoot }) {
    const repository = createSkillRepository(userRoot);
    // 使用 skip 策略实现增量补装：缺失则安装，同名同内容或用户自定义修改均跳过不覆盖
    const result = await importBundledSkills({
        defaultRoot,
        repository,
        conflictStrategy: 'skip',
    });
    return {
        populated: result.installed > 0,
        installed: result.installed,
        replaced: result.replaced,
        alreadyInstalled: result.alreadyInstalled,
    };
}

/**
 * 显式导入内置 Skills 后端实现。
 * 默认使用 `replace`（覆盖同名全局 Skill，供「重新导入内置」按钮使用）；
 * 启动增量补装传入 `skip`（仅补装缺失项，绝不覆盖用户已有 Skill）。
 *
 * @param {object} opts
 * @param {string} opts.defaultRoot - 包含 `skills/global/` 的默认资源根目录。
 * @param {object} opts.repository - SkillRepository 实例。
 * @param {'replace'|'skip'} [opts.conflictStrategy='replace'] - 同名冲突策略。
 * @returns {Promise<{installed:number, replaced:number, alreadyInstalled:number}>}
 */
export async function importBundledSkills({ defaultRoot, repository, conflictStrategy = 'replace' }) {
    const defaultGlobal = join(defaultRoot, 'skills/global');
    const items = (await fs.readdir(defaultGlobal).catch(() => [])).sort();
    let installed = 0;
    let replaced = 0;
    let alreadyInstalled = 0;
    for (const name of items) {
        const skillDir = join(defaultGlobal, name);
        const stat = await fs.stat(skillDir).catch(() => null);
        if (!stat || !stat.isDirectory()) continue;
        const files = await collectFilesAsPayload(skillDir);
        const result = await repository.install({
            scope: { kind: 'global' },
            payload: { files },
            conflictStrategy,
        });
        if (result.action === 'replaced') replaced++;
        else if (result.action === 'installed') installed++;
        else if (result.action === 'already_installed' || result.action === 'skipped') alreadyInstalled++;
    }
    return { installed, replaced, alreadyInstalled };
}

async function collectFilesAsPayload(rootDir) {
    const out = [];
    async function recurse(rel) {
        const abs = rel ? join(rootDir, rel) : rootDir;
        const entries = await fs.readdir(abs, { withFileTypes: true });
        for (const e of entries) {
            const relPath = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) {
                await recurse(relPath);
            } else if (e.isFile()) {
                const buf = await fs.readFile(join(abs, e.name));
                const isText = !buf.includes(0);
                out.push(isText
                    ? { path: relPath, encoding: 'utf8', content: buf.toString('utf8') }
                    : { path: relPath, encoding: 'base64', content: buf.toString('base64') });
            }
        }
    }
    await recurse('');
    return out;
}

/**
 * Build a manifest describing every skill under `defaultRoot/skills/global/`.
 *
 * Each entry's `installedHash` is computed using the same algorithm as
 * `repository.install` (sha256 over sorted `<path>\0<sha256(buffer)>\0`) so
 * the client can compare it directly against the `installedHash` field on a
 * skill returned by `context.skills.list({scope:'global'})`:
 *   - hashes match    → installed_match (bundled version already on disk)
 *   - hashes differ   → installed_differ (local copy was edited or older)
 *   - no installed    → not_installed
 *
 * Returns `[]` (not an error) when the directory is missing — the user-facing
 * Browse bundled tab should render an empty state rather than a 5xx toast.
 *
 * Each entry also surfaces `description` (parsed from SKILL.md frontmatter,
 * empty string when missing) and `fileCount` + `totalBytes` so the bundled-
 * browser row can render a meta line matching the installed-skill rows.
 *
 * @param {object} opts
 * @param {string} opts.defaultRoot - root containing skills/global/.
 * @returns {Promise<Array<{name:string, installedHash:string, fileCount:number, totalBytes:number, description:string}>>}
 */
export async function buildBundledManifest({ defaultRoot }) {
    const defaultGlobal = join(defaultRoot, 'skills/global');
    const items = (await fs.readdir(defaultGlobal).catch(() => [])).sort();
    const out = [];
    for (const name of items) {
        const skillDir = join(defaultGlobal, name);
        const stat = await fs.stat(skillDir).catch(() => null);
        if (!stat || !stat.isDirectory()) continue;
        const files = await walkSkillFiles(skillDir);
        if (files.length === 0) continue;
        // Description is best-effort: a malformed SKILL.md should not crash the
        // whole manifest. We surface "" and let the manager UI explain.
        let description = '';
        const skillMd = files.find(f => f.relPath === 'SKILL.md');
        if (skillMd) {
            try {
                const text = await fs.readFile(join(skillDir, 'SKILL.md'), 'utf8');
                description = String(parseSkillFrontmatter(text).description || '');
            } catch {
                description = '';
            }
        }
        out.push({
            name,
            installedHash: hashFiles(files),
            fileCount: files.length,
            totalBytes: files.reduce((sum, f) => sum + f.sizeBytes, 0),
            description,
        });
    }
    return out;
}

async function walkSkillFiles(skillDir) {
    const out = [];
    async function recurse(rel) {
        const abs = rel ? join(skillDir, rel) : skillDir;
        const entries = await fs.readdir(abs, { withFileTypes: true });
        for (const e of entries) {
            const relPath = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) await recurse(relPath);
            else if (e.isFile()) {
                const buf = await fs.readFile(join(abs, e.name));
                out.push({
                    relPath,
                    sizeBytes: buf.length,
                    sha256: createHash('sha256').update(buf).digest('hex'),
                });
            }
        }
    }
    await recurse('');
    out.sort((a, b) => a.relPath.localeCompare(b.relPath));
    return out;
}

import { hashFiles } from './file-hash.js';
