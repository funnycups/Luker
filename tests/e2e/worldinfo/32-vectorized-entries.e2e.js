// #32 — Vectorized entries — embed → query → inject via real UI toggles
//
// Vectorized WI entries get added to the vectors extension's semantic
// pool: (1) embedded into a per-world collection, (2) queried by the
// recent chat tail, (3) top-K appended back into the prompt context.
// The mock embedder (`tests/e2e/_lib/mockLLM.js`) ships a deterministic
// `/v1/embeddings` endpoint so shared tokens cluster by cosine
// similarity.
//
// All toggles and dropdowns are driven through the real DOM.

import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startMockLLM } from '../_lib/mockLLM.js';
import {
    appendConnectionProfile,
    bootstrapCustomBackend,
    bootstrapVectorsBackend,
    markOnboarded,
    writeWorldBook,
} from '../_lib/fixtures.js';
import {
    awaitMainUI,
    closeExtensionsDrawer,
    openExtensionsDrawer,
    openInlineDrawer,
    selectCharacterByName,
    selectLukerOption,
    sendMessageAndAwaitReply,
} from '../_lib/page.js';
import { openWorldInfoDrawer } from '../_lib/ui-worldinfo.js';
import { writeCharacterWithBinding } from './_helpers.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

test.describe.configure({ mode: 'serial' });

let server, mock, embedProfile;

const VECTOR_ENTRIES = [
    {
        key: [],
        comment: 'coastal-navigation',
        content: 'VECTOR_NAV: Coastal navigation in fog relies on rhythmic bell pings from harbor markers; mariners listen for the 4-second cadence to triangulate position.',
        vectorized: true,
        order: 100,
    },
    {
        key: [],
        comment: 'inland-husbandry',
        content: 'VECTOR_FARM: Inland sheep husbandry in the Bryn highlands follows a 9-month grazing rotation tied to the rainfall pattern.',
        vectorized: true,
        order: 110,
    },
    {
        key: ['kelp', 'south reef'],
        comment: 'vectorized-with-keyword',
        content: 'VECTOR_KEYWORD: This vectorized entry also has a primary key — keyword matching should still activate it even though the vectorized flag is set.',
        vectorized: true,
        order: 120,
    },
    {
        key: ['always'],
        comment: 'baseline-keyword',
        content: 'BASELINE_LORE: This baseline lore activates via the keyword "always" and proves the WI pipeline is reaching the prompt.',
        order: 130,
    },
];

function seedInitialUserFiles(dataRoot) {
    const userDir = resolve(dataRoot, 'default-user');
    const openAiPresetsDir = resolve(userDir, 'OpenAI Settings');
    mkdirSync(openAiPresetsDir, { recursive: true });
    copyFileSync(resolve(REPO_ROOT, 'default/content/settings.json'), resolve(userDir, 'settings.json'));
    copyFileSync(resolve(REPO_ROOT, 'default/content/presets/openai/Default.json'), resolve(openAiPresetsDir, 'Default.json'));
}

function scrubPresetPrompts(dataRoot, handle = 'default-user') {
    const path = resolve(dataRoot, handle, 'settings.json');
    if (!existsSync(path)) return;
    const s = JSON.parse(readFileSync(path, 'utf8'));
    s.oai_settings = s.oai_settings || {};
    s.oai_settings.preset_settings_openai = 'Default';
    s.oai_settings.prompts = [];
    s.oai_settings.prompt_order = [];
    s.oai_settings.main_prompt = '';
    s.oai_settings.nsfw_prompt = '';
    s.oai_settings.jailbreak_prompt = '';
    s.oai_settings.impersonation_prompt = '';
    s.oai_settings.new_chat_prompt = '';
    s.oai_settings.new_group_chat_prompt = '';
    s.oai_settings.new_example_chat_prompt = '';
    s.oai_settings.continue_nudge_prompt = '';
    s.extension_settings = s.extension_settings || {};
    s.extension_settings.orchestrator = { ...(s.extension_settings.orchestrator || {}), enabled: false };
    writeFileSync(path, JSON.stringify(s, null, 4));
}

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mock = await startMockLLM({
        scriptedReplies: Array.from({ length: 10 }, (_, i) =>
            `*A reply tuned to the wind.* Acknowledged (${i + 1}).`,
        ),
    });

    const dataDir = await scope.directory('vectorized-wi-seed');
    seedInitialUserFiles(dataDir.path);
    markOnboarded({ dataRoot: dataDir.path });
    bootstrapCustomBackend({ dataRoot: dataDir.path, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: dataDir.path, baseURL: mock.baseURL });
    embedProfile = bootstrapVectorsBackend({ dataRoot: dataDir.path, baseURL: mock.baseURL });
    scrubPresetPrompts(dataDir.path);

    writeWorldBook({ dataRoot: dataDir.path, name: 'vector-book', entries: VECTOR_ENTRIES });
    writeCharacterWithBinding({
        dataRoot: dataDir.path,
        avatarFile: 'ash-navigator.png',
        name: 'Ash Navigator',
        worldBook: 'vector-book',
    });

    server = await startServer({
        scope,
        batchKey: 'worldinfo',
        scenarioId: 'vectorized',
        data: dataDir,
    });
});

test.afterAll(async () => {
    await mock?.stop();
});

async function sendAndCaptureBody(page, text) {
    const before = mock.requests.length;
    await sendMessageAndAwaitReply(page, text);
    const newReqs = mock.requests.slice(before);
    const chatReq = newReqs.find(r => r.url.includes('chat/completions'));
    expect(chatReq, 'expected a chat-completion request after sending').toBeTruthy();
    return JSON.stringify(chatReq.body.messages);
}

async function openBookInEditor(page, bookName) {
    await openWorldInfoDrawer(page);
    const sel = page.locator('#world_editor_select');
    await sel.waitFor({ state: 'attached', timeout: 5000 });
    await page.waitForFunction((wanted) => {
        const select = document.querySelector('#world_editor_select');
        if (!select) return false;
        return Array.from(select.options).some(o => String(o.textContent || '').trim() === wanted);
    }, bookName, { timeout: 15_000 });

    await selectLukerOption(page, sel, { label: bookName });
    await page.locator('#world_popup_entries_list .world_entry').first().waitFor({ state: 'visible', timeout: 10_000 });
}

async function closeWIDrawerIfOpen(page) {
    const openIcon = page.locator('#WIDrawerIcon.openIcon');
    if (await openIcon.count() > 0) {
        await openIcon.click();
    }
    await expect(page.locator('#world_popup')).toBeHidden({ timeout: 5000 });
}

async function openVectorsSettings(page) {
    await openExtensionsDrawer(page);
    await openInlineDrawer(page, 'vectors_container');
    await expect(page.locator('#vectors_enabled_world_info')).toBeVisible({ timeout: 10_000 });
}

async function enableVectorsWI(page) {
    const embedSelect = page.locator('#vectors_embedding_profile');
    await expect(embedSelect).toBeVisible({ timeout: 10_000 });
    await embedSelect.selectOption(embedProfile.profileId);

    const thresholdInput = page.locator('#vectors_score_threshold');
    await expect(thresholdInput).toBeVisible({ timeout: 10_000 });
    await thresholdInput.fill('0.2');

    const wiToggle = page.locator('#vectors_enabled_world_info');
    await wiToggle.check();
    await expect(wiToggle).toBeChecked();
}

test.describe('#32 — Vectorized WI entries', () => {
    test('vectorized entries expose the flag in the editor and remain keyword-active', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Ash Navigator');
        await page.waitForFunction(() => {
            const ctx = window.Luker?.getContext?.();
            if (!ctx) return false;
            const id = ctx.characterId;
            if (typeof id !== 'number' && typeof id !== 'string') return false;
            return ctx.characters?.[id]?.data?.extensions?.world === 'vector-book';
        }, { timeout: 10_000 });
        await page.waitForFunction(() => {
            const ctx = window.Luker.getContext();
            return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
        }, { timeout: 10_000 }).catch(() => {});

        await openBookInEditor(page, 'vector-book');
        const states = await page.evaluate(() => {
            const rows = Array.from(document.querySelectorAll('#world_popup_entries_list .world_entry'));
            return rows.map(r => {
                const commentEl = r.querySelector('input[name="comment"], textarea[name="comment"]');
                const stateEl = r.querySelector('select[name="entryStateSelector"]');
                return {
                    comment: commentEl?.value || '',
                    state: stateEl?.value || '',
                };
            });
        });
        const byComment = Object.fromEntries(states.map(s => [s.comment, s.state]));
        expect(byComment['coastal-navigation']).toBe('vectorized');
        expect(byComment['inland-husbandry']).toBe('vectorized');
        expect(byComment['vectorized-with-keyword']).toBe('vectorized');
        expect(byComment['baseline-keyword'], 'baseline should be normal, not vectorized').not.toBe('vectorized');

        await closeWIDrawerIfOpen(page);

        const body = await sendAndCaptureBody(page, 'I always think about kelp on the south reef when the bells start ringing.');
        expect(body, 'baseline keyword entry should fire on "always" key').toContain('BASELINE_LORE');
        expect(body, 'vectorized entry with a primary key should activate via keyword path').toContain('VECTOR_KEYWORD');
        expect(body, 'empty-key vectorized entry should NOT inject without vectors extension').not.toContain('VECTOR_NAV');
        expect(body, 'empty-key vectorized entry should NOT inject without vectors extension').not.toContain('VECTOR_FARM');
    });

    test('semantic injection: empty-key vectorized entry near the query injects, distant one does not', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Ash Navigator');
        await page.waitForFunction(() => {
            const ctx = window.Luker?.getContext?.();
            if (!ctx) return false;
            const id = ctx.characterId;
            if (typeof id !== 'number' && typeof id !== 'string') return false;
            return ctx.characters?.[id]?.data?.extensions?.world === 'vector-book';
        }, { timeout: 10_000 });
        await page.waitForFunction(() => {
            const ctx = window.Luker.getContext();
            return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
        }, { timeout: 10_000 }).catch(() => {});

        await openVectorsSettings(page);
        await enableVectorsWI(page);
        await closeExtensionsDrawer(page);

        const navBody = await sendAndCaptureBody(
            page,
            'Mariners cannot see the harbor markers tonight; tell me how to use the rhythmic pings to navigate through this fog.',
        );
        expect(navBody, 'NAV entry should be force-activated by semantic similarity').toContain('VECTOR_NAV');
        expect(navBody, 'FARM entry should NOT inject when query is about coastal navigation').not.toContain('VECTOR_FARM');
        expect(navBody, 'baseline keyword should NOT inject (no "always" in the query)').not.toContain('BASELINE_LORE');
        expect(navBody, 'VECTOR_KEYWORD should NOT inject (no "kelp"/"south reef" in the query)').not.toContain('VECTOR_KEYWORD');

        const embedCalls = mock.requests.filter(r => r.url.includes('/embeddings'));
        expect(embedCalls.length, 'expected the mock to receive embeddings requests').toBeGreaterThan(0);

        const farmBody = await sendAndCaptureBody(
            page,
            'Tell me about inland sheep husbandry — how does the highland grazing rotation align with the rainfall pattern?',
        );
        expect(farmBody, 'FARM entry should inject when query is about inland husbandry').toContain('VECTOR_FARM');
        expect(farmBody, 'NAV entry should NOT inject when query has no coastal-navigation tokens').not.toContain('VECTOR_NAV');
    });

    test('vectorized flag persists on disk through a server restart', async ({ page }) => {
        await server.restart();
        await awaitMainUI(page, server.baseURL);

        await openBookInEditor(page, 'vector-book');
        const states = await page.evaluate(() => {
            const rows = Array.from(document.querySelectorAll('#world_popup_entries_list .world_entry'));
            return rows.map(r => {
                const commentEl = r.querySelector('input[name="comment"], textarea[name="comment"]');
                const stateEl = r.querySelector('select[name="entryStateSelector"]');
                return { comment: commentEl?.value || '', state: stateEl?.value || '' };
            });
        });
        const byComment = Object.fromEntries(states.map(s => [s.comment, s.state]));
        expect(byComment['coastal-navigation']).toBe('vectorized');
        expect(byComment['inland-husbandry']).toBe('vectorized');
        expect(byComment['vectorized-with-keyword']).toBe('vectorized');
        expect(byComment['baseline-keyword']).not.toBe('vectorized');
    });
});
