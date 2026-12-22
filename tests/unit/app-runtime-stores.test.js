import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, test } from '@jest/globals';
import { parse } from 'acorn';

import { SWIPE_DIRECTION, SWIPE_STATE } from '../../public/scripts/constants.js';
import * as characterCatalogStore from '../../public/scripts/state/character-catalog-store.js';
import * as chatSessionStore from '../../public/scripts/state/chat-session-store.js';
import * as generationRuntimeStore from '../../public/scripts/state/generation-runtime-store.js';
import * as runtimeStores from '../../public/scripts/state/index.js';
import * as uiShellStore from '../../public/scripts/state/ui-shell-store.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const STATE_DIR = path.join(REPO_ROOT, 'public/scripts/state');
const SCRIPT_JS_PATH = path.join(REPO_ROOT, 'public/script.js');
const LIB_JS_PATH = path.join(REPO_ROOT, 'public/lib.js');
const CONSTANTS_JS_PATH = path.join(REPO_ROOT, 'public/scripts/constants.js');

const EXPECTED_36_LIVE_BINDINGS = [
    'CLIENT_VERSION',
    'EXTENSIONS_CLIENT_VERSION',
    'abortStatusCheck',
    'active_character',
    'active_group',
    'amount_gen',
    'animation_duration',
    'animation_easing',
    'charDragDropHandler',
    'characters',
    'chat',
    'chatDragDropHandler',
    'chat_metadata',
    'converter',
    'create_save',
    'displayVersion',
    'extension_prompts',
    'isChatSaving',
    'is_send_press',
    'lastSwipeInfo',
    'main_api',
    'max_context',
    'menu_type',
    'mesForShowdownParse',
    'name1',
    'name2',
    'online_status',
    'recentSwipes',
    'selected_button',
    'settings',
    'settingsReady',
    'streamingProcessor',
    'swipeState',
    'swipesHidden',
    'this_chid',
    'token',
];

function parseModule(filePath) {
    return parse(fs.readFileSync(filePath, 'utf8'), {
        ecmaVersion: 'latest',
        sourceType: 'module',
    });
}

function collectLetExports(filePath) {
    const ast = parseModule(filePath);
    const names = [];
    for (const node of ast.body) {
        if (node.type === 'ExportNamedDeclaration'
            && node.declaration?.type === 'VariableDeclaration'
            && node.declaration.kind === 'let') {
            for (const decl of node.declaration.declarations) {
                if (decl.id?.type === 'Identifier') {
                    names.push(decl.id.name);
                }
            }
        }
    }
    return names;
}

describe('application runtime stores', () => {
    afterEach(() => {
        runtimeStores.resetAllRuntimeStores();
    });

    test('state modules remain pure leaf modules with zero cycles and zero script.js or lib.js dependencies', () => {
        const stateFiles = fs.readdirSync(STATE_DIR)
            .filter((name) => name.endsWith('.js'))
            .sort()
            .map((name) => path.join(STATE_DIR, name));

        expect(stateFiles.map((file) => path.basename(file))).toEqual([
            'character-catalog-store.js',
            'chat-session-store.js',
            'generation-runtime-store.js',
            'index.js',
            'ui-shell-store.js',
        ]);

        const leafStores = stateFiles.filter((file) => path.basename(file) !== 'index.js');
        const barrelFile = path.join(STATE_DIR, 'index.js');
        for (const leafFile of leafStores) {
            const ast = parseModule(leafFile);
            for (const node of ast.body) {
                if (!node.source?.value) continue;
                const spec = String(node.source.value);
                expect(spec.startsWith('.')).toBe(true);
                const resolved = path.resolve(path.dirname(leafFile), spec);
                expect(resolved).toBe(CONSTANTS_JS_PATH);
            }
        }

        const barrelAst = parseModule(barrelFile);
        const barrelTargets = [];
        for (const node of barrelAst.body) {
            if (!node.source?.value) continue;
            const spec = String(node.source.value);
            expect(spec.startsWith('.')).toBe(true);
            const resolved = path.resolve(path.dirname(barrelFile), spec);
            expect(resolved).not.toBe(SCRIPT_JS_PATH);
            expect(resolved).not.toBe(LIB_JS_PATH);
            barrelTargets.push(resolved);
        }
        expect([...new Set(barrelTargets)].sort()).toEqual([...leafStores].sort());

        const declaredLetSet = new Set();
        for (const leafFile of leafStores) {
            for (const name of collectLetExports(leafFile)) {
                expect(declaredLetSet.has(name)).toBe(false);
                declaredLetSet.add(name);
            }
        }

        for (const expectedName of EXPECTED_36_LIVE_BINDINGS) {
            expect(declaredLetSet.has(expectedName)).toBe(true);
            expect(expectedName in runtimeStores).toBe(true);
        }
    });

    test('boot defaults match public/script.js initializers across all 36 live bindings', () => {
        expect(runtimeStores.mesForShowdownParse).toBeUndefined();
        expect(runtimeStores.converter).toBeUndefined();
        expect(runtimeStores.name1).toBe('User');
        expect(runtimeStores.name2).toBe('Luker System');
        expect(runtimeStores.chat).toEqual([]);
        expect(runtimeStores.swipeState).toBe(SWIPE_STATE.NONE);
        expect(runtimeStores.isChatSaving).toBe(false);
        expect(runtimeStores.settingsReady).toBe(false);
        expect(runtimeStores.displayVersion).toBe('Luker');
        expect(runtimeStores.characters).toEqual([]);
        expect(runtimeStores.this_chid).toBeUndefined();
        expect(runtimeStores.CLIENT_VERSION).toBe('Luker:UNKNOWN:Cohee#1207');
        expect(runtimeStores.EXTENSIONS_CLIENT_VERSION).toBe('Luker:1.20.1:Cohee#1207');
        expect(runtimeStores.chat_metadata).toEqual({});
        expect(runtimeStores.deliveryClient).toBeNull();
        expect(runtimeStores.streamingProcessor).toBeNull();
        expect(runtimeStores.abortStatusCheck).toBeInstanceOf(AbortController);
        expect(runtimeStores.charDragDropHandler).toBeNull();
        expect(runtimeStores.chatDragDropHandler).toBeNull();
        expect(runtimeStores.menu_type).toBe('');
        expect(runtimeStores.selected_button).toBe('');
        expect(runtimeStores.create_save).toEqual({
            name: '',
            description: '',
            creator_notes: '',
            post_history_instructions: '',
            character_version: '',
            system_prompt: '',
            tags: '',
            creator: '',
            personality: '',
            first_message: '',
            avatar: null,
            scenario: '',
            mes_example: '',
            world: '',
            talkativeness: 0.5,
            alternate_greetings: [],
            depth_prompt_prompt: '',
            depth_prompt_depth: 4,
            depth_prompt_role: 'system',
            extensions: {},
            extra_books: [],
        });
        expect(runtimeStores.animation_duration).toBe(125);
        expect(runtimeStores.animation_easing).toBe('ease-in-out');
        expect(runtimeStores.online_status).toBe('no_connection');
        expect(runtimeStores.is_send_press).toBe(false);
        expect(runtimeStores.settings).toBeUndefined();
        expect(runtimeStores.amount_gen).toBe(80);
        expect(runtimeStores.max_context).toBe(2048);
        expect(runtimeStores.swipesHidden).toBe(false);
        expect(runtimeStores.lastSwipeInfo.direction).toBe(SWIPE_DIRECTION.RIGHT);
        expect(typeof runtimeStores.lastSwipeInfo.now).toBe('number');
        expect(runtimeStores.recentSwipes).toBe(0);
        expect(runtimeStores.extension_prompts).toEqual({});
        expect(runtimeStores.main_api).toBeUndefined();
        expect(runtimeStores.token).toBeUndefined();
        expect(runtimeStores.active_character).toBe('');
        expect(runtimeStores.active_group).toBe('');
    });

    test('all 36 live bindings and shared internal state propagate mutations across leaf stores and barrel index', () => {
        // Chat session store (11 primary + internal state)
        const initialChatRef = runtimeStores.chat;
        const nextChat = [{ mes: 'hello' }];
        const nextMeta = { chat_id_hash: 42 };
        const nextSwipeInfo = { now: 1234, direction: SWIPE_DIRECTION.LEFT };
        const saveCtx = { chatId: 'chat-1', epoch: 3 };

        runtimeStores.setName1('Alice');
        runtimeStores.setName2('Seraphina');
        runtimeStores.replaceChat(nextChat);
        runtimeStores.setChatMetadata(nextMeta);
        runtimeStores.setSwipeState(SWIPE_STATE.SWIPING);
        runtimeStores.setChatSaving(true);
        runtimeStores.setSwipesHidden(true);
        runtimeStores.setLastSwipeInfo(nextSwipeInfo);
        runtimeStores.setRecentSwipes(4);
        runtimeStores.setActiveCharacterValue('avatar.png');
        runtimeStores.setActiveGroupValue('group-7');
        runtimeStores.setActiveChatSaveContext(saveCtx);
        runtimeStores.setIsDeleteMode(true);
        runtimeStores.setScrollLock(true);
        runtimeStores.setLastAutoScrollTop(320);
        runtimeStores.setThisEditMesChname('Seraphina');
        runtimeStores.setThisEditMesId(2);

        expect(chatSessionStore.name1).toBe('Alice');
        expect(runtimeStores.name1).toBe('Alice');
        expect(chatSessionStore.name2).toBe('Seraphina');
        expect(runtimeStores.name2).toBe('Seraphina');
        expect(chatSessionStore.chat).toBe(initialChatRef);
        expect(runtimeStores.chat).toBe(initialChatRef);
        expect(runtimeStores.chat).toEqual(nextChat);
        expect(runtimeStores.clearChatMessages()).toBe(initialChatRef);
        expect(runtimeStores.chat).toEqual([]);
        runtimeStores.replaceChat(nextChat);
        expect(runtimeStores.chat).toBe(initialChatRef);
        expect(runtimeStores.chat).toEqual(nextChat);
        expect(runtimeStores.replaceChat(runtimeStores.chat)).toBe(initialChatRef);
        expect(runtimeStores.chat).toEqual(nextChat);
        expect(chatSessionStore.chat_metadata).toBe(nextMeta);
        expect(runtimeStores.chat_metadata).toBe(nextMeta);
        expect(chatSessionStore.swipeState).toBe(SWIPE_STATE.SWIPING);
        expect(runtimeStores.swipeState).toBe(SWIPE_STATE.SWIPING);
        expect(chatSessionStore.isChatSaving).toBe(true);
        expect(runtimeStores.isChatSaving).toBe(true);
        expect(chatSessionStore.swipesHidden).toBe(true);
        expect(runtimeStores.swipesHidden).toBe(true);
        expect(chatSessionStore.lastSwipeInfo).toBe(nextSwipeInfo);
        expect(runtimeStores.lastSwipeInfo).toBe(nextSwipeInfo);
        expect(chatSessionStore.recentSwipes).toBe(4);
        expect(runtimeStores.recentSwipes).toBe(4);
        expect(chatSessionStore.active_character).toBe('avatar.png');
        expect(runtimeStores.active_character).toBe('avatar.png');
        expect(chatSessionStore.active_group).toBe('group-7');
        expect(runtimeStores.active_group).toBe('group-7');
        expect(runtimeStores.activeChatSaveContext).toBe(saveCtx);
        expect(runtimeStores.appRuntimeState.chatSession.is_delete_mode).toBe(true);
        expect(runtimeStores.scrollLock).toBe(true);
        expect(runtimeStores.lastAutoScrollTop).toBe(320);
        expect(runtimeStores.this_edit_mes_chname).toBe('Seraphina');
        expect(runtimeStores.this_edit_mes_id).toBe(2);

        // Character catalog store (3 primary + internal state)
        const initialCharactersRef = runtimeStores.characters;
        const nextCharacters = [{ name: 'Seraphina', avatar: 'sera.png' }];
        const nextDraft = { ...runtimeStores.createDefaultCharacterSaveDraft(), name: 'DraftHero' };

        runtimeStores.replaceCharacters(nextCharacters);
        runtimeStores.setThisChid(0);
        runtimeStores.setCreateSave(nextDraft);
        runtimeStores.setFavChChecked(true);
        runtimeStores.setIsCharacterDeletionInProgress(true);

        expect(characterCatalogStore.characters).toBe(initialCharactersRef);
        expect(runtimeStores.characters).toBe(initialCharactersRef);
        expect(runtimeStores.characters).toEqual(nextCharacters);
        expect(runtimeStores.replaceCharacters(runtimeStores.characters)).toBe(initialCharactersRef);
        expect(runtimeStores.characters).toEqual(nextCharacters);
        expect(characterCatalogStore.this_chid).toBe('0');
        expect(runtimeStores.this_chid).toBe('0');
        expect(characterCatalogStore.create_save).toBe(nextDraft);
        expect(runtimeStores.create_save).toBe(nextDraft);
        expect(runtimeStores.fav_ch_checked).toBe(true);
        expect(runtimeStores.isCharacterDeletionInProgress).toBe(true);

        runtimeStores.patchCreateSave({ creator: 'Author' });
        expect(runtimeStores.create_save.creator).toBe('Author');
        runtimeStores.setThisChid(undefined);
        expect(runtimeStores.this_chid).toBeUndefined();

        // Generation runtime store (8 primary + internal state)
        const deliveryStub = { deferPersist: () => {} };
        const processorStub = { isStopped: false };
        const nextStatusAbort = new AbortController();
        const nextExtPrompts = { SUMMARY: { value: 'recap' } };
        const quietAbort = new AbortController();

        runtimeStores.setDeliveryClient(deliveryStub);
        runtimeStores.setStreamingProcessor(processorStub);
        runtimeStores.setAbortStatusCheck(nextStatusAbort);
        runtimeStores.setOnlineStatusValue('Idle');
        runtimeStores.setIsSendPress(true);
        runtimeStores.setAmountGen(512);
        runtimeStores.setMaxContext(16384);
        runtimeStores.setExtensionPrompts(nextExtPrompts);
        runtimeStores.setMainApi('openai');
        runtimeStores.setIsGroupGenerating(true);
        runtimeStores.setPendingUserInputText('draft text');
        runtimeStores.setQuietAbortController(quietAbort);
        runtimeStores.setAutoContinueOnTruncatedCount(2);

        expect(generationRuntimeStore.deliveryClient).toBe(deliveryStub);
        expect(runtimeStores.deliveryClient).toBe(deliveryStub);
        expect(generationRuntimeStore.streamingProcessor).toBe(processorStub);
        expect(runtimeStores.streamingProcessor).toBe(processorStub);
        expect(generationRuntimeStore.abortStatusCheck).toBe(nextStatusAbort);
        expect(runtimeStores.abortStatusCheck).toBe(nextStatusAbort);
        expect(generationRuntimeStore.online_status).toBe('Idle');
        expect(runtimeStores.online_status).toBe('Idle');
        expect(generationRuntimeStore.is_send_press).toBe(true);
        expect(runtimeStores.is_send_press).toBe(true);
        expect(runtimeStores.is_group_generating).toBe(true);
        expect(runtimeStores.isGenerationInFlight()).toBe(true);
        expect(generationRuntimeStore.amount_gen).toBe(512);
        expect(runtimeStores.amount_gen).toBe(512);
        expect(generationRuntimeStore.max_context).toBe(16384);
        expect(runtimeStores.max_context).toBe(16384);
        expect(generationRuntimeStore.extension_prompts).toBe(nextExtPrompts);
        expect(runtimeStores.extension_prompts).toBe(nextExtPrompts);
        expect(generationRuntimeStore.main_api).toBe('openai');
        expect(runtimeStores.main_api).toBe('openai');
        expect(runtimeStores.pendingUserInputText).toBe('draft text');
        expect(runtimeStores.quietAbortController).toBe(quietAbort);
        expect(runtimeStores.autoContinueOnTruncatedCount).toBe(2);

        runtimeStores.setExtensionPromptValue('MEMORY', { value: 'note' });
        expect(runtimeStores.extension_prompts.MEMORY).toEqual({ value: 'note' });
        runtimeStores.deleteExtensionPromptValue('MEMORY');
        expect(runtimeStores.extension_prompts.MEMORY).toBeUndefined();

        // UI shell store (14 primary + internal state)
        const converterStub = { makeHtml: (text) => text };
        const charDropStub = { id: 'char-drop' };
        const chatDropStub = { id: 'chat-drop' };
        const settingsObj = { username: 'Alice' };
        const resolveFn = () => {};

        runtimeStores.setMesForShowdownParse('markdown source');
        runtimeStores.setConverter(converterStub);
        runtimeStores.setSettingsReady(true);
        runtimeStores.setDisplayVersion('Luker 2.0.0');
        runtimeStores.setClientVersion('Luker:2.0.0:Agent');
        runtimeStores.setExtensionsClientVersion('Luker:1.20.1:Compat');
        runtimeStores.setCharDragDropHandler(charDropStub);
        runtimeStores.setChatDragDropHandler(chatDropStub);
        runtimeStores.setMenuType('character_edit');
        runtimeStores.setSelectedButton('character_edit');
        runtimeStores.setAnimationDurationValue(0);
        runtimeStores.setAnimationEasing('linear');
        runtimeStores.setSettingsValue(settingsObj);
        runtimeStores.setToken('csrf-token-123');
        runtimeStores.setDialogueResolve(resolveFn);
        runtimeStores.setDialogueCloseStop(true);
        runtimeStores.setPopupType('confirm');

        expect(uiShellStore.mesForShowdownParse).toBe('markdown source');
        expect(runtimeStores.mesForShowdownParse).toBe('markdown source');
        expect(uiShellStore.converter).toBe(converterStub);
        expect(runtimeStores.converter).toBe(converterStub);
        expect(uiShellStore.settingsReady).toBe(true);
        expect(runtimeStores.settingsReady).toBe(true);
        expect(uiShellStore.displayVersion).toBe('Luker 2.0.0');
        expect(runtimeStores.displayVersion).toBe('Luker 2.0.0');
        expect(uiShellStore.CLIENT_VERSION).toBe('Luker:2.0.0:Agent');
        expect(runtimeStores.CLIENT_VERSION).toBe('Luker:2.0.0:Agent');
        expect(uiShellStore.EXTENSIONS_CLIENT_VERSION).toBe('Luker:1.20.1:Compat');
        expect(runtimeStores.EXTENSIONS_CLIENT_VERSION).toBe('Luker:1.20.1:Compat');
        expect(uiShellStore.charDragDropHandler).toBe(charDropStub);
        expect(runtimeStores.charDragDropHandler).toBe(charDropStub);
        expect(uiShellStore.chatDragDropHandler).toBe(chatDropStub);
        expect(runtimeStores.chatDragDropHandler).toBe(chatDropStub);
        expect(uiShellStore.menu_type).toBe('character_edit');
        expect(runtimeStores.menu_type).toBe('character_edit');
        expect(uiShellStore.selected_button).toBe('character_edit');
        expect(runtimeStores.selected_button).toBe('character_edit');
        expect(uiShellStore.animation_duration).toBe(0);
        expect(runtimeStores.animation_duration).toBe(0);
        expect(uiShellStore.animation_easing).toBe('linear');
        expect(runtimeStores.animation_easing).toBe('linear');
        expect(uiShellStore.settings).toBe(settingsObj);
        expect(runtimeStores.settings).toBe(settingsObj);
        expect(uiShellStore.token).toBe('csrf-token-123');
        expect(runtimeStores.token).toBe('csrf-token-123');
        expect(runtimeStores.dialogueResolve).toBe(resolveFn);
        expect(runtimeStores.dialogueCloseStop).toBe(true);
        expect(runtimeStores.popup_type).toBe('confirm');

        // Grouped state proxy mutations also update live bindings directly
        runtimeStores.appRuntimeState.uiShell.menu_type = 'create';
        runtimeStores.appRuntimeState.chatSession.name1 = 'Bob';
        runtimeStores.appRuntimeState.characterCatalog.this_chid = 5;
        runtimeStores.appRuntimeState.generationRuntime.online_status = 'Busy';

        expect(runtimeStores.menu_type).toBe('create');
        expect(runtimeStores.name1).toBe('Bob');
        expect(runtimeStores.this_chid).toBe('5');
        expect(runtimeStores.online_status).toBe('Busy');
    });

    test('public/script.js re-exports all 36 live bindings from public/scripts/state/index.js with zero local export let declarations', () => {
        const scriptAst = parseModule(SCRIPT_JS_PATH);
        expect(collectLetExports(SCRIPT_JS_PATH)).toEqual([]);

        const reexportedFromState = new Set();
        const stateBarrelPath = path.join(STATE_DIR, 'index.js');
        for (const node of scriptAst.body) {
            if (node.type !== 'ExportNamedDeclaration' || !node.source?.value) continue;
            const resolved = path.resolve(path.dirname(SCRIPT_JS_PATH), String(node.source.value));
            if (resolved !== stateBarrelPath) continue;
            for (const spec of node.specifiers || []) {
                reexportedFromState.add(spec.exported.name);
            }
        }

        for (const expectedName of EXPECTED_36_LIVE_BINDINGS) {
            expect(reexportedFromState.has(expectedName)).toBe(true);
        }
    });

    test('resetAllRuntimeStores clears pending chatSaveTimeout, aborts active controllers, and empties live arrays in place', () => {
        const heldChatRef = runtimeStores.chat;
        const heldCharactersRef = runtimeStores.characters;
        runtimeStores.replaceChat([{ mes: 'cached' }]);
        runtimeStores.replaceCharacters([{ name: 'Alice', avatar: 'alice.png' }]);

        let saveTimerFired = false;
        const timerId = setTimeout(() => {
            saveTimerFired = true;
        }, 50);
        runtimeStores.setChatSaveTimeout(timerId);

        const activeStatusCheck = runtimeStores.abortStatusCheck;
        const activeGenAbort = runtimeStores.abortController;
        const activeQuietAbort = new AbortController();
        runtimeStores.setQuietAbortController(activeQuietAbort);

        runtimeStores.resetAllRuntimeStores();

        expect(activeStatusCheck.signal.aborted).toBe(true);
        expect(activeGenAbort.signal.aborted).toBe(true);
        expect(activeQuietAbort.signal.aborted).toBe(true);
        expect(runtimeStores.abortStatusCheck.signal.aborted).toBe(false);
        expect(runtimeStores.abortController.signal.aborted).toBe(false);
        expect(runtimeStores.quietAbortController).toBeNull();

        expect(runtimeStores.chat).toBe(heldChatRef);
        expect(heldChatRef).toEqual([]);
        expect(runtimeStores.characters).toBe(heldCharactersRef);
        expect(heldCharactersRef).toEqual([]);
        expect(runtimeStores.chatSaveTimeout).toBeUndefined();

        return new Promise((resolve) => {
            setTimeout(() => {
                expect(saveTimerFired).toBe(false);
                resolve();
            }, 80);
        });
    });
});
