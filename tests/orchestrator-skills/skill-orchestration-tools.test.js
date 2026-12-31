// tests/orchestrator-skills/skill-orchestration-tools.test.js
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import yaml from 'yaml';
import { installBrowserModuleContext } from '../util/browser-module-context.js';

/**
 * Unit tests for `skill-orchestration-tools.js` against the real
 * `register-custom-tool.js` Layer-2 extension tool registry.
 *
 * The execs require `ctx.__visibleSkillsForAgent` to be present — the
 * orchestrator runtimes (director / loop / spec / agenda) populate it
 * before dispatch. Calls without it are rejected so the main chat (which
 * never goes through an orchestrator runtime) cannot reach the skill
 * inventory even if a stray dispatch path ever wires through.
 */

const skillsApi = {
    list: jest.fn(async () => []),
    readFile: jest.fn(async () => ({ content: 'body', totalLines: 1, sha256: 'a'.repeat(64) })),
    listFiles: jest.fn(async () => ({ files: [{ path: 'SKILL.md', size: 4, isBinary: false }] })),
};

let browserEnv;
let getExtensionRegistry;
let listExtensionTools;
let unregisterOrchestrationTool;
let registerSkillOrchestrationTools;
let unregisterSkillOrchestrationTools;

function clearRegistry() {
    if (typeof listExtensionTools !== 'function') return;
    for (const tool of listExtensionTools()) {
        unregisterOrchestrationTool(tool.name);
    }
}

function getRegistered(name) {
    return getExtensionRegistry().get(name);
}

beforeAll(async () => {
    browserEnv = installBrowserModuleContext({
        skills: skillsApi,
        constants: {
            promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
            wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        },
        extensionSettings: { orchestrator: {} },
        lib: { yaml },
    });
    ({
        getExtensionRegistry,
        listExtensionTools,
        unregisterOrchestrationTool,
    } = await import('../../public/scripts/extensions/orchestrator/register-custom-tool.js'));
    ({
        registerSkillOrchestrationTools,
        unregisterSkillOrchestrationTools,
    } = await import('../../public/scripts/extensions/orchestrator/skill-orchestration-tools.js'));
});

afterAll(() => {
    clearRegistry();
    browserEnv?.restore();
});

describe('skill-orchestration-tools', () => {
    beforeEach(() => {
        clearRegistry();
        skillsApi.list.mockClear();
        skillsApi.readFile.mockClear();
        skillsApi.listFiles.mockClear();
        registerSkillOrchestrationTools();
    });

    test('registers skill_list / skill_read / skill_search via registerOrchestrationTool', () => {
        expect([...getExtensionRegistry().keys()].sort()).toEqual(['skill_list', 'skill_read', 'skill_search']);
        for (const t of getExtensionRegistry().values()) {
            expect(t.mode).toBe('read');
            expect(typeof t.exec).toBe('function');
            expect(typeof t.schema?.function?.parameters).toBe('object');
        }
    });

    test('skill_list uses ctx.__visibleSkillsForAgent', async () => {
        const result = await getRegistered('skill_list').exec(
            {},
            { __visibleSkillsForAgent: [{ name: 'only-this', description: 'x', metadata: {} }] },
        );
        expect(result).toHaveLength(1);
        expect(result[0].name).toBe('only-this');
        expect(skillsApi.list).not.toHaveBeenCalled();
    });

    test('skill_list filters by query substring (case-insensitive)', async () => {
        const result = await getRegistered('skill_list').exec(
            { query: 'CHAR' },
            { __visibleSkillsForAgent: [
                { name: 'character-tools', description: 'd', metadata: {} },
                { name: 'foo', description: 'd', metadata: {} },
            ] },
        );
        expect(result).toHaveLength(1);
        expect(result[0].name).toBe('character-tools');
    });

    test('skill_list rejects calls without __visibleSkillsForAgent', async () => {
        await expect(getRegistered('skill_list').exec({})).rejects.toThrow(/__visibleSkillsForAgent/);
        await expect(getRegistered('skill_list').exec({}, {})).rejects.toThrow(/__visibleSkillsForAgent/);
        expect(skillsApi.list).not.toHaveBeenCalled();
    });

    test('skill_read rejects unknown name when visible set is provided', async () => {
        await expect(getRegistered('skill_read').exec(
            { name: 'unknown' },
            { __visibleSkillsForAgent: [] },
        )).rejects.toThrow(/not visible/);
    });

    test('skill_read reads scoped via visible entry', async () => {
        const result = await getRegistered('skill_read').exec(
            { name: 'foo-skill' },
            { __visibleSkillsForAgent: [{ name: 'foo-skill', scope: { kind: 'preset', name: 'rp' } }] },
        );
        expect(result).toEqual({ content: 'body', totalLines: 1 });
        const lastCall = skillsApi.readFile.mock.calls[skillsApi.readFile.mock.calls.length - 1];
        expect(lastCall[0].scope).toEqual({ kind: 'preset', name: 'rp' });
    });

    test('skill_read rejects calls without __visibleSkillsForAgent', async () => {
        await expect(getRegistered('skill_read').exec({ name: 'foo-skill' })).rejects.toThrow(/__visibleSkillsForAgent/);
        expect(skillsApi.readFile).not.toHaveBeenCalled();
    });

    test('skill_search regex scans all files when no path supplied (grep -n shape, multi-file prefix)', async () => {
        skillsApi.listFiles.mockResolvedValueOnce({
            files: [
                { path: 'SKILL.md', size: 20, isBinary: false },
                { path: 'usage.md', size: 20, isBinary: false },
            ],
        });
        skillsApi.readFile
            .mockResolvedValueOnce({ content: '茶杯在窗边\n手里端着茶杯', totalLines: 2, truncated: false })
            .mockResolvedValueOnce({ content: '使用方法\n端着茶杯前进', totalLines: 2, truncated: false });

        const result = await getRegistered('skill_search').exec(
            { name: 'foo-skill', pattern: '茶杯' },
            { __visibleSkillsForAgent: [{ name: 'foo-skill', scope: { kind: 'global' } }] },
        );

        expect(result.ok).toBe(true);
        expect(result.output).toContain('foo-skill/SKILL.md:1: 茶杯在窗边');
        expect(result.output).toContain('foo-skill/SKILL.md:2: 手里端着茶杯');
        expect(result.output).toContain('foo-skill/usage.md:2: 端着茶杯前进');
        expect(skillsApi.listFiles).toHaveBeenCalledWith(expect.objectContaining({
            scope: { kind: 'global' }, name: 'foo-skill',
        }));
    });

    test('skill_search regex scans only supplied path when path argument is set', async () => {
        skillsApi.readFile.mockResolvedValueOnce({
            content: '行一\n行二命中\n行三', totalLines: 3, truncated: false,
        });

        const result = await getRegistered('skill_search').exec(
            { name: 'foo-skill', pattern: '命中', path: 'notes/extra.md' },
            { __visibleSkillsForAgent: [{ name: 'foo-skill', scope: { kind: 'global' } }] },
        );

        expect(result.ok).toBe(true);
        expect(result.output).toContain('foo-skill/notes/extra.md:2: 行二命中');
        expect(skillsApi.listFiles).not.toHaveBeenCalled();
        expect(skillsApi.readFile).toHaveBeenCalledWith(expect.objectContaining({
            scope: { kind: 'global' }, name: 'foo-skill', path: 'notes/extra.md',
        }));
    });

    test('skill_search invalid regex returns ok=false with escape hint', async () => {
        skillsApi.listFiles.mockResolvedValueOnce({
            files: [{ path: 'SKILL.md', size: 4, isBinary: false }],
        });
        skillsApi.readFile.mockResolvedValueOnce({ content: 'body', totalLines: 1, truncated: false });

        const result = await getRegistered('skill_search').exec(
            { name: 'foo-skill', pattern: '[bad' },
            { __visibleSkillsForAgent: [{ name: 'foo-skill', scope: { kind: 'global' } }] },
        );
        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/escape regex metacharacters/);
    });

    test('skill_search throws when pattern is missing', async () => {
        await expect(getRegistered('skill_search').exec(
            { name: 'foo-skill' },
            { __visibleSkillsForAgent: [{ name: 'foo-skill', scope: { kind: 'global' } }] },
        )).rejects.toThrow(/pattern/i);
    });

    test('skill_search throws when pattern is empty string', async () => {
        await expect(getRegistered('skill_search').exec(
            { name: 'foo-skill', pattern: '' },
            { __visibleSkillsForAgent: [{ name: 'foo-skill', scope: { kind: 'global' } }] },
        )).rejects.toThrow(/pattern/i);
    });

    test('skill_search rejects calls without __visibleSkillsForAgent', async () => {
        await expect(getRegistered('skill_search').exec({ name: 'foo-skill', pattern: 'x' }))
            .rejects.toThrow(/__visibleSkillsForAgent/);
        expect(skillsApi.listFiles).not.toHaveBeenCalled();
        expect(skillsApi.readFile).not.toHaveBeenCalled();
    });

    test('unregisterSkillOrchestrationTools removes the three entries', () => {
        unregisterSkillOrchestrationTools();
        expect([...getExtensionRegistry().keys()]).toEqual([]);
    });
});
