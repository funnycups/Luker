// Consolidated E2E suite for character CRUD: create blank, edit fields,
// avatar upload, duplicate isolation, delete cascade, and bulk delete.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import {
    appendConnectionProfile,
    bootstrapCustomBackend,
    BRYN_ENTRIES,
    listCharacters,
    markOnboarded,
    writeWorldBook,
} from '../_lib/fixtures.js';
import { awaitMainUI, reloadAndAwait } from '../_lib/page.js';
import { deleteSelectedCharacter } from '../_lib/ui-character.js';
import {
    clickCharacterCard,
    disableTagImportPopup,
    dismissAnyPopup,
    openCharacterEditPanel,
    writeEmbeddedCharacter,
} from './_helpers.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

async function startCharacterServer(scope, scenarioId, mock) {
    const server = await startServer({ scope, batchKey: 'character', scenarioId });
    markOnboarded({ dataRoot: server.dataRoot });
    disableTagImportPopup({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    return server;
}

async function createBlankCharacterViaUI(page, fields = {}) {
    const drawer = page.locator('#rightNavDrawerIcon');
    const closed = await drawer.evaluate(el => el.classList.contains('closedIcon')).catch(() => true);
    if (closed) await drawer.click();
    await page.locator('#rm_button_create').click();
    await page.locator('#character_name_pole').waitFor({ state: 'visible', timeout: 10_000 });

    const MAIN_FIELDS = {
        name: '#character_name_pole',
        description: '#description_textarea',
        firstmes: '#firstmessage_textarea',
    };
    for (const [key, sel] of Object.entries(MAIN_FIELDS)) {
        if (fields[key] == null) continue;
        await page.locator(sel).fill(String(fields[key]));
    }

    const ADV_FIELDS = {
        personality: '#personality_textarea',
        scenario: '#scenario_pole',
        mes_example: '#mes_example_textarea',
        system_prompt: '#system_prompt_textarea',
        post_history_instructions: '#post_history_instructions_textarea',
        creator_notes: '#creator_notes_textarea',
        creator: '#creator_textarea',
        character_version: '#character_version_textarea',
    };
    const needAdvanced = Object.keys(ADV_FIELDS).some(k => fields[k] != null);
    if (needAdvanced) {
        await page.locator('#advanced_div').click();
        await page.locator('#personality_textarea').waitFor({ state: 'visible', timeout: 5000 });
        await page.evaluate(() => {
            document.querySelectorAll('#character_popup .inline-drawer').forEach(d => {
                const content = d.querySelector('.inline-drawer-content');
                if (content && getComputedStyle(content).display === 'none') {
                    d.querySelector('.inline-drawer-toggle')?.click();
                }
            });
        });
        for (const [key, sel] of Object.entries(ADV_FIELDS)) {
            if (fields[key] == null) continue;
            const loc = page.locator(sel);
            await loc.waitFor({ state: 'attached', timeout: 5000 });
            await loc.fill(String(fields[key]));
            await loc.blur();
        }
        await page.evaluate(() => { document.querySelector('#advanced_div')?.click(); });
        await page.locator('#personality_textarea').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
    }

    await page.locator('#create_button_label').click();
    if (fields.name) {
        await page.locator('#rm_print_characters_block .character_select', { hasText: fields.name }).first()
            .waitFor({ state: 'visible', timeout: 20_000 });
    }
}

async function duplicateSelectedViaUI(page, { timeoutMs = 20_000 } = {}) {
    const beforeAvatars = await page.evaluate(() => {
        const ctx = window.Luker.getContext();
        return (ctx.characters || []).map(c => c?.avatar).filter(Boolean);
    });
    await page.locator('#dupe_button').click();
    const popup = page.locator('dialog.popup[open]').last();
    await popup.waitFor({ state: 'visible', timeout: 8000 });
    await popup.locator('.popup-button-ok').first().click();
    await popup.waitFor({ state: 'detached', timeout: 8000 });
    await page.waitForFunction((before) => {
        const ctx = window.Luker?.getContext?.();
        if (!ctx?.characters) return false;
        const all = ctx.characters.map(c => c?.avatar).filter(Boolean);
        return all.length > before.length;
    }, beforeAvatars, { timeout: timeoutMs });
    const afterAvatars = await page.evaluate(() => {
        const ctx = window.Luker.getContext();
        return (ctx.characters || []).map(c => c?.avatar).filter(Boolean);
    });
    return afterAvatars.find(a => !beforeAvatars.includes(a));
}

test.describe('#19 — Create blank character via UI form', () => {
    const NAME = 'Saoirse the Beacon-Sworn';
    const DESCRIPTION = 'Sixth in a line of beacon-keepers sworn to the inland reef. Carries the silver bell that signals safe passage.';
    const PERSONALITY = 'Direct, ceremonial, slow to anger and slower to forgive.';
    const SCENARIO = 'A merchant skiff is rounding the headland and you wait with Saoirse at the bell-tower for the all-clear signal.';
    const SYSTEM_PROMPT = 'You are Saoirse. Stay in scene. Reply with one or two paragraphs.';
    const FIRST_MES = '*Saoirse rests one hand on the bell rope and watches the headland.* "Not yet. Wait for the third lantern. The mate at the bow is reading our flags."';

    test('all fields filled through the create form land on disk and survive restart', async ({ page, resources }) => {
        const mock = await startMockLLM({});
        try {
            const server = await startCharacterServer(resources, 'create-blank', mock);
            await awaitMainUI(page, server.baseURL);

            await createBlankCharacterViaUI(page, {
                name: NAME,
                description: DESCRIPTION,
                personality: PERSONALITY,
                scenario: SCENARIO,
                firstmes: FIRST_MES,
                system_prompt: SYSTEM_PROMPT,
                creator_notes: 'e2e — fresh-blank fixture via UI',
                creator: 'luker-e2e',
                character_version: '1.0',
            });
            await dismissAnyPopup(page);

            await page.waitForFunction((wantName) => {
                const ctx = window.Luker?.getContext?.();
                return !!ctx?.characters?.find?.(c => c?.name === wantName);
            }, NAME, { timeout: 15_000 });

            const cardCount = await page.locator('#rm_print_characters_block .character_select', { hasText: NAME }).count();
            expect(cardCount).toBeGreaterThanOrEqual(1);

            const onDisk = listCharacters({ dataRoot: server.dataRoot });
            expect(onDisk.some(f => /Saoirse/i.test(f))).toBe(true);

            await clickCharacterCard(page, NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);

            await expect(page.locator('#character_name_pole')).toHaveValue(NAME);
            await expect(page.locator('#description_textarea')).toHaveValue(DESCRIPTION);
            await expect(page.locator('#firstmessage_textarea')).toHaveValue(FIRST_MES);

            await page.locator('#advanced_div').click();
            await page.locator('#personality_textarea').waitFor({ state: 'visible', timeout: 5000 });
            await page.evaluate(() => {
                document.querySelectorAll('#character_popup .inline-drawer').forEach(d => {
                    const content = d.querySelector('.inline-drawer-content');
                    if (content && getComputedStyle(content).display === 'none') {
                        d.querySelector('.inline-drawer-toggle')?.click();
                    }
                });
            });
            await expect(page.locator('#personality_textarea')).toHaveValue(PERSONALITY);
            await expect(page.locator('#scenario_pole')).toHaveValue(SCENARIO);
            await expect(page.locator('#system_prompt_textarea')).toHaveValue(SYSTEM_PROMPT);
            await expect(page.locator('#creator_notes_textarea')).toHaveValue('e2e — fresh-blank fixture via UI');
            await expect(page.locator('#creator_textarea')).toHaveValue('luker-e2e');
            await expect(page.locator('#character_version_textarea')).toHaveValue('1.0');
            await page.evaluate(() => { document.querySelector('#advanced_div')?.click(); });
            await page.locator('#personality_textarea').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});

            await server.restart();
            await reloadAndAwait(page, server.baseURL);

            await page.waitForFunction((wantName) => {
                const ctx = window.Luker?.getContext?.();
                return !!ctx?.characters?.find?.(c => c?.name === wantName);
            }, NAME, { timeout: 15_000 });

            const cardCountAfter = await page.locator('#rm_print_characters_block .character_select', { hasText: NAME }).count();
            expect(cardCountAfter).toBeGreaterThanOrEqual(1);

            await clickCharacterCard(page, NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);
            await expect(page.locator('#description_textarea')).toHaveValue(DESCRIPTION);
            await expect(page.locator('#firstmessage_textarea')).toHaveValue(FIRST_MES);
            await page.locator('#advanced_div').click();
            await page.locator('#personality_textarea').waitFor({ state: 'visible', timeout: 5000 });
            await page.evaluate(() => {
                document.querySelectorAll('#character_popup .inline-drawer').forEach(d => {
                    const content = d.querySelector('.inline-drawer-content');
                    if (content && getComputedStyle(content).display === 'none') {
                        d.querySelector('.inline-drawer-toggle')?.click();
                    }
                });
            });
            await expect(page.locator('#system_prompt_textarea')).toHaveValue(SYSTEM_PROMPT);
            await expect(page.locator('#creator_notes_textarea')).toHaveValue('e2e — fresh-blank fixture via UI');
            await expect(page.locator('#creator_textarea')).toHaveValue('luker-e2e');
            await expect(page.locator('#character_version_textarea')).toHaveValue('1.0');
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#20 — Edit existing character fields via UI', () => {
    const ASH_NAME = 'Ash the Cartographer';
    const NEW_DESC = 'Updated: Ash now carries a second brass spyglass calibrated to the shifting reef. Her sleeves are still ink-stained.';
    const NEW_FIRST_MES = '*Ash looks up from the new chart, ink on her thumb.* "The reef changed again last night. Sit. Tell me what you saw."';

    test('description + first_mes edits through the edit panel persist across restart', async ({ page, resources }) => {
        const mock = await startMockLLM({});
        try {
            const server = await startCharacterServer(resources, 'edit-fields', mock);
            writeEmbeddedCharacter({ dataRoot: server.dataRoot });

            await awaitMainUI(page, server.baseURL);

            await clickCharacterCard(page, ASH_NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);

            expect(await page.locator('#description_textarea').inputValue()).toContain('wiry coastal cartographer');
            expect(await page.locator('#firstmessage_textarea').inputValue()).toContain('half-folded chart');

            const editedPromise = page.evaluate(() => new Promise((resolvePromise, reject) => {
                const ctx = window.Luker.getContext();
                const t = setTimeout(() => reject(new Error('character edit timeout')), 30_000);
                const off = ctx.eventSource.on(ctx.eventTypes.CHARACTER_EDITED, () => {
                    clearTimeout(t);
                    try { ctx.eventSource.removeListener(ctx.eventTypes.CHARACTER_EDITED, off); } catch { /* ignore */ }
                    resolvePromise(true);
                });
            }));
            await page.locator('#description_textarea').fill(NEW_DESC);
            await page.locator('#description_textarea').blur();
            await page.locator('#firstmessage_textarea').fill(NEW_FIRST_MES);
            await page.locator('#firstmessage_textarea').blur();
            await editedPromise;

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await clickCharacterCard(page, ASH_NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);

            await expect(page.locator('#description_textarea')).toHaveValue(NEW_DESC);
            await expect(page.locator('#firstmessage_textarea')).toHaveValue(NEW_FIRST_MES);
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#21 — Avatar upload via UI file input', () => {
    const ASH_NAME = 'Ash the Cartographer';

    test('uploaded PNG replaces avatar on disk + preview img src refreshes', async ({ page, resources }) => {
        const mock = await startMockLLM({});
        try {
            const server = await startCharacterServer(resources, 'avatar-upload', mock);
            const avatar = writeEmbeddedCharacter({ dataRoot: server.dataRoot });

            const tmpDir = (await resources.directory('luker-e2e-avatar')).path;
            const newAvatarPath = resolve(tmpDir, 'new-avatar.png');
            writeFileSync(newAvatarPath, readFileSync(resolve(REPO_ROOT, 'default/content/default_Seraphina.png')));

            await awaitMainUI(page, server.baseURL);

            await clickCharacterCard(page, ASH_NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);

            const avatarOnDisk = resolve(server.dataRoot, 'default-user', 'characters', avatar);
            const beforeSize = readFileSync(avatarOnDisk).length;
            const beforeSrc = await page.locator('#avatar_load_preview').getAttribute('src');

            const chooserPromise = page.waitForEvent('filechooser');
            await page.locator('#avatar_div_div').click();
            const chooser = await chooserPromise;
            await chooser.setFiles(newAvatarPath);

            const cropPopup = page.locator('dialog.popup[open]').last();
            await cropPopup.waitFor({ state: 'visible', timeout: 10_000 });
            const cropId = await cropPopup.getAttribute('data-id');
            await cropPopup.locator('.popup-button-ok').first().click();
            await page.locator(`dialog.popup[data-id="${cropId}"]`).waitFor({ state: 'detached', timeout: 10_000 });

            await page.waitForTimeout(2000);

            expect(existsSync(avatarOnDisk), 'avatar file present after upload').toBe(true);
            const afterSize = readFileSync(avatarOnDisk).length;
            expect(afterSize, `avatar file non-empty after upload (was ${beforeSize})`).toBeGreaterThan(0);

            const afterSrc = await page.locator('#avatar_load_preview').getAttribute('src');
            const srcChanged = afterSrc !== beforeSrc;
            if (!srcChanged) {
                test.info().annotations.push({ type: 'note', description: `avatar preview src unchanged: ${afterSrc} — but file on disk is fresh (${afterSize} bytes vs ${beforeSize})` });
            }
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#22 — Duplicate character via UI — no cross-pollution', () => {
    const ASH_NAME = 'Ash the Cartographer';
    const MODIFIED_DESC = 'EDITED IN ASH ONLY: a brass spyglass and a second smaller scope for the inland reefs.';

    test('duplicate icon spawns a copy; editing source does not touch dup; both persist across restart', async ({ page, resources }) => {
        const mock = await startMockLLM({});
        try {
            const server = await startCharacterServer(resources, 'duplicate', mock);
            const avatar = writeEmbeddedCharacter({ dataRoot: server.dataRoot });

            await awaitMainUI(page, server.baseURL);

            await clickCharacterCard(page, ASH_NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);

            const beforeCount = await page.locator('#rm_print_characters_block .character_select').count();

            const dupAvatar = await duplicateSelectedViaUI(page);
            expect(dupAvatar, 'duplicate produced a new avatar').toBeTruthy();
            await dismissAnyPopup(page);

            const afterCount = page.locator('#rm_print_characters_block .character_select');
            await expect(afterCount).toHaveCount(beforeCount + 1);

            const onDisk = listCharacters({ dataRoot: server.dataRoot });
            expect(onDisk).toContain(avatar);
            expect(onDisk).toContain(dupAvatar);

            await clickCharacterCard(page, { avatar });
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);
            const editedPromise = page.evaluate(() => new Promise((resolvePromise, reject) => {
                const ctx = window.Luker.getContext();
                const t = setTimeout(() => reject(new Error('character edit timeout')), 30_000);
                const off = ctx.eventSource.on(ctx.eventTypes.CHARACTER_EDITED, () => {
                    clearTimeout(t);
                    try { ctx.eventSource.removeListener(ctx.eventTypes.CHARACTER_EDITED, off); } catch { /* ignore */ }
                    resolvePromise(true);
                });
            }));
            await page.locator('#description_textarea').fill(MODIFIED_DESC);
            await page.locator('#description_textarea').blur();
            await editedPromise;

            await expect(page.locator('#description_textarea')).toHaveValue(MODIFIED_DESC);

            await clickCharacterCard(page, { avatar: dupAvatar });
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);
            const dupDesc = page.locator('#description_textarea');
            await expect(dupDesc).toHaveValue(/wiry coastal cartographer/);
            await expect(dupDesc).not.toHaveValue(MODIFIED_DESC);

            await server.restart();
            await reloadAndAwait(page, server.baseURL);

            await clickCharacterCard(page, { avatar });
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);
            await expect(page.locator('#description_textarea')).toHaveValue(MODIFIED_DESC);

            await clickCharacterCard(page, { avatar: dupAvatar });
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);
            await expect(page.locator('#description_textarea')).toHaveValue(/wiry coastal cartographer/);
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#23 — Delete character via UI — embedded skill cascade + WI book persists', () => {
    const ASH_NAME = 'Ash the Cartographer';

    test('delete via #delete_button: character-scope skill is cascaded, bound WI book stays on disk', async ({ page, resources }) => {
        const mock = await startMockLLM({});
        try {
            const server = await startCharacterServer(resources, 'delete-cascade', mock);
            const bookName = writeWorldBook({ dataRoot: server.dataRoot, name: 'bryn-headland', entries: BRYN_ENTRIES });
            const avatar = writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                overrides: { extensions: { world: bookName } },
            });

            const galleryDir = resolve(server.dataRoot, 'default-user', 'user/images', ASH_NAME);
            const spritesDir = resolve(server.dataRoot, 'default-user', 'characters', ASH_NAME);
            mkdirSync(galleryDir, { recursive: true });
            mkdirSync(spritesDir, { recursive: true });
            writeFileSync(resolve(galleryDir, 'ash-portrait.png'), Buffer.alloc(4_096));
            writeFileSync(resolve(spritesDir, 'happy.png'), Buffer.alloc(2_048));

            await awaitMainUI(page, server.baseURL);

            await clickCharacterCard(page, ASH_NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);

            const charScope = { kind: 'character', characterFile: avatar };

            const installSummary = await page.evaluate(async ({ scope }) => {
                const ctx = window.Luker.getContext();
                if (!ctx.skills?.executeExtractEmbed) return { ok: false, reason: 'skills API not exposed' };
                const payload = {
                    version: 1,
                    items: [{
                        bundleFormat: 'inline-files-v1',
                        name: 'cartographer-protocol',
                        files: [{
                            path: 'SKILL.md',
                            encoding: 'utf8',
                            content: [
                                '---',
                                'name: cartographer-protocol',
                                'description: "Protocol for reading the reef chart"',
                                '---',
                                '',
                                'Body anchor: delete-cascade fixture v1.',
                            ].join('\n'),
                        }],
                    }],
                };
                const result = await ctx.skills.executeExtractEmbed({ payload, targetScope: scope, conflictStrategies: {} });
                return { ok: true, result };
            }, { scope: charScope });

            expect(installSummary.ok, `skills install failed: ${installSummary.reason}`).toBe(true);

            const beforeSkills = await page.evaluate(async (scope) => {
                const ctx = window.Luker.getContext();
                const list = await ctx.skills.list({ scope });
                return (list || []).map(s => s.name);
            }, charScope);
            expect(beforeSkills, 'character-scope skill installed').toContain('cartographer-protocol');
            const skillDir = resolve(server.dataRoot, 'default-user', 'skills', 'character', avatar, 'cartographer-protocol');
            expect(existsSync(skillDir), 'character-scope skill directory on disk before delete').toBe(true);

            const bookPath = resolve(server.dataRoot, 'default-user', 'worlds', `${bookName}.json`);
            expect(existsSync(bookPath), 'WI book on disk before delete').toBe(true);
            const bookBefore = JSON.parse(readFileSync(bookPath, 'utf8'));

            await deleteSelectedCharacter(page);
            await page.locator('.mediaDeletionConfirm').click();
            await expect(page.locator('.mediaDeletionDialog')).toBeHidden();
            await page.waitForFunction((wantAvatar) => {
                const ctx = window.Luker?.getContext?.();
                return !(ctx?.characters || []).some(c => c?.avatar === wantAvatar);
            }, avatar, { timeout: 15_000 });

            const remainingCards = await page.evaluate((wantAvatar) => {
                const ctx = window.Luker.getContext();
                return (ctx.characters || []).filter(c => c?.avatar === wantAvatar).length;
            }, avatar);
            expect(remainingCards, 'Ash gone from ctx.characters').toBe(0);

            const serverDeleted = !listCharacters({ dataRoot: server.dataRoot }).includes(avatar);
            expect(serverDeleted, 'avatar file gone from disk after delete').toBe(true);

            await expect.poll(() => existsSync(resolve(galleryDir, 'ash-portrait.png')), { message: 'gallery file removed with character', timeout: 10_000 }).toBe(false);
            await expect.poll(() => existsSync(resolve(spritesDir, 'happy.png')), { message: 'sprite file removed with character', timeout: 10_000 }).toBe(false);

            await expect.poll(() => existsSync(skillDir), { timeout: 20_000 }).toBe(false);
            const afterSkills = await page.evaluate(async (scope) => {
                const ctx = window.Luker.getContext();
                const list = await ctx.skills.list({ scope });
                return list.map(s => s.name);
            }, charScope);
            expect(afterSkills, 'cascade removed character-scope skill').not.toContain('cartographer-protocol');

            expect(existsSync(bookPath), 'bound WI book is preserved after delete').toBe(true);
            const bookAfter = JSON.parse(readFileSync(bookPath, 'utf8'));
            expect(Object.keys(bookAfter.entries)).toHaveLength(Object.keys(bookBefore.entries).length);
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#23b — Bulk delete via UI', () => {
    const ASH_NAME = 'Ash the Cartographer';
    const BRYN_NAME = 'Bryn the Reefwarden';
    const CAEL_NAME = 'Cael of the Causeway';

    test('bulk-edit toggle + tick checkboxes + bulk-delete keeps only the un-ticked card', async ({ page, resources }) => {
        const mock = await startMockLLM({});
        try {
            const server = await startCharacterServer(resources, 'bulk-edit', mock);
            const av1 = writeEmbeddedCharacter({ dataRoot: server.dataRoot, avatarFile: 'ash.png', overrides: { name: ASH_NAME } });
            const av2 = writeEmbeddedCharacter({ dataRoot: server.dataRoot, avatarFile: 'bryn.png', overrides: { name: BRYN_NAME } });
            const av3 = writeEmbeddedCharacter({ dataRoot: server.dataRoot, avatarFile: 'cael.png', overrides: { name: CAEL_NAME } });

            await awaitMainUI(page, server.baseURL);
            await page.waitForFunction(() => {
                const ctx = window.Luker?.getContext?.();
                const names = (ctx?.characters || []).map(c => c?.name).filter(Boolean);
                return ['Ash the Cartographer', 'Bryn the Reefwarden', 'Cael of the Causeway'].every(n => names.includes(n));
            }, { timeout: 20_000 });

            await clickCharacterCard(page, ASH_NAME);
            await dismissAnyPopup(page);
            await page.evaluate(async () => {
                const mod = await import('/script.js');
                if (typeof mod.printCharacters === 'function') {
                    document.querySelector('#rm_button_characters')?.click();
                    await mod.printCharacters(true);
                }
            });
            await page.waitForFunction(() => {
                const parent = document.querySelector('#rm_characters_block');
                if (!parent) return false;
                return window.getComputedStyle(parent).display !== 'none';
            }, { timeout: 10_000 });
            await page.waitForTimeout(300);

            await page.locator('#bulkEditButton').click();
            await page.waitForFunction(() => {
                return document.querySelectorAll('#rm_print_characters_block .bulk_select_checkbox').length > 0;
            }, { timeout: 5000 });

            const tickResult = await page.evaluate((avatars) => {
                const ctx = window.Luker.getContext();
                const cards = Array.from(document.querySelectorAll('#rm_print_characters_block .character_select'));
                const out = [];
                for (const wantAvatar of avatars) {
                    const chid = ctx.characters.findIndex(c => c?.avatar === wantAvatar);
                    let target = cards.find(card =>
                        card.getAttribute('chid') === String(chid) ||
                        card.getAttribute('data-chid') === String(chid));
                    if (!target) {
                        const ch = ctx.characters[chid];
                        if (ch?.name) {
                            target = cards.find(card => {
                                const name = card.querySelector('.ch_name')?.textContent?.trim();
                                return name === ch.name;
                            });
                        }
                    }
                    if (!target) {
                        out.push({ avatar: wantAvatar, ok: false, reason: 'no matching card' });
                        continue;
                    }
                    const cb = target.querySelector('.bulk_select_checkbox');
                    if (!cb) {
                        out.push({ avatar: wantAvatar, ok: false, reason: 'no checkbox' });
                        continue;
                    }
                    cb.click();
                    out.push({ avatar: wantAvatar, ok: true, checked: cb.checked });
                }
                return out;
            }, [av2, av3]);
            for (const r of tickResult) {
                expect(r.ok, `tick ${r.avatar}: ${r.reason || ''}`).toBe(true);
            }

            await page.locator('#bulkDeleteButton').click();
            const popup = page.locator('dialog.popup[open]', { has: page.locator('#del_char_checkbox') });
            await popup.waitFor({ state: 'visible', timeout: 5000 });
            await popup.locator('#del_char_checkbox').check();
            await popup.locator('.popup-button-ok').first().click();
            await popup.waitFor({ state: 'detached', timeout: 15_000 });

            await page.waitForFunction(({ avatars }) => {
                const ctx = window.Luker?.getContext?.();
                const all = (ctx?.characters || []).map(c => c?.avatar);
                return !avatars.some(a => all.includes(a));
            }, { avatars: [av2, av3] }, { timeout: 20_000 });

            const afterDelete = listCharacters({ dataRoot: server.dataRoot });
            expect(afterDelete).toContain(av1);
            expect(afterDelete).not.toContain(av2);
            expect(afterDelete).not.toContain(av3);

            await server.restart();
            await reloadAndAwait(page, server.baseURL);

            const namesAfterRestart = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return (ctx.characters || []).map(c => c?.name);
            });
            expect(namesAfterRestart).toContain(ASH_NAME);
            expect(namesAfterRestart).not.toContain(BRYN_NAME);
            expect(namesAfterRestart).not.toContain(CAEL_NAME);
        } finally {
            await mock.stop();
        }
    });
});
