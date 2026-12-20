import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from '@jest/globals';
import { parse } from 'acorn';

import { createCharacterCatalogController } from '../../public/scripts/character/catalog-controller.js';
import { createCharacterEditorController } from '../../public/scripts/character/editor-controller.js';
import { createChatSessionController } from '../../public/scripts/chats/session-controller.js';
import { createSwipeController } from '../../public/scripts/chats/swipe-controller.js';
import { createGenerationOrchestrator } from '../../public/scripts/generation/orchestrator.js';
import { createGenerationRecoveryController } from '../../public/scripts/generation/recovery-client.js';
import { createResponseExtractor } from '../../public/scripts/generation/response-extractor.js';
import {
    createStreamingProcessorClass,
    createTempResponseLengthController,
} from '../../public/scripts/generation/streaming-processor.js';
import { createMessageMediaPipeline } from '../../public/scripts/messages/media-pipeline.js';
import { createMessageEditorController } from '../../public/scripts/messages/editor.js';
import { createMessageRenderer } from '../../public/scripts/messages/renderer.js';
import { createNativeMobileShellController } from '../../public/scripts/shell/native-mobile-shell.js';
import { createCharacterDomBindings } from '../../public/scripts/ui/character-dom-bindings.js';
import { createChatDomBindings } from '../../public/scripts/ui/chat-dom-bindings.js';
import { createCurrentChatToolsController } from '../../public/scripts/ui/current-chat-tools.js';
import { createShellDomBindings } from '../../public/scripts/ui/shell-dom-bindings.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT_JS_PATH = path.join(REPO_ROOT, 'public/script.js');
const LIB_JS_PATH = path.join(REPO_ROOT, 'public/lib.js');

const D1_MODULES = [
    'public/scripts/character/api-client.js',
    'public/scripts/lib/object-patch-worker.js',
    'public/scripts/chats/state-client.js',
    'public/scripts/chats/persistence.js',
    'public/scripts/presets/batch-delete-client.js',
    'public/scripts/settings/bootstrap-hydration.js',
];

const D2A_MODULES = [
    'public/scripts/generation/recovery-client.js',
    'public/scripts/shell/native-mobile-shell.js',
    'public/scripts/generation/streaming-processor.js',
    'public/scripts/generation/response-extractor.js',
    'public/scripts/messages/media-pipeline.js',
    'public/scripts/messages/renderer.js',
    'public/scripts/chats/swipe-controller.js',
];

const D2B_MODULES = [
    'public/scripts/ui/current-chat-tools.js',
    'public/scripts/messages/editor.js',
    'public/scripts/character/catalog-controller.js',
    'public/scripts/character/editor-controller.js',
    'public/scripts/chats/session-controller.js',
    'public/scripts/ui/chat-dom-bindings.js',
    'public/scripts/ui/character-dom-bindings.js',
    'public/scripts/ui/shell-dom-bindings.js',
    'public/scripts/generation/orchestrator.js',
];

const GUARDED_MODULES = [...D1_MODULES, ...D2A_MODULES, ...D2B_MODULES];

const GUARDED_FACTORY_NAMES = new Set([
    'createGenerationRecoveryController',
    'createNativeMobileShellController',
    'createMessageMediaPipeline',
    'createMessageRenderer',
    'createStreamingProcessorClass',
    'createTempResponseLengthController',
    'createResponseExtractor',
    'createChatStateClient',
    'createChatPersistenceController',
    'createSettingsBootstrapController',
    'createSwipeController',
    'createCurrentChatToolsController',
    'createMessageEditorController',
    'createCharacterCatalogController',
    'createCharacterEditorController',
    'createChatSessionController',
    'createChatDomBindings',
    'createCharacterDomBindings',
    'createShellDomBindings',
    'createGenerationOrchestrator',
]);

const D2A_FACTORIES = [
    ['createGenerationRecoveryController', createGenerationRecoveryController],
    ['createNativeMobileShellController', createNativeMobileShellController],
    ['createTempResponseLengthController', createTempResponseLengthController],
    ['createStreamingProcessorClass', createStreamingProcessorClass],
    ['createResponseExtractor', createResponseExtractor],
    ['createMessageMediaPipeline', createMessageMediaPipeline],
    ['createMessageRenderer', createMessageRenderer],
    ['createSwipeController', createSwipeController],
];

const D2B_FACTORIES = [
    ['createCurrentChatToolsController', createCurrentChatToolsController],
    ['createMessageEditorController', createMessageEditorController],
    ['createCharacterCatalogController', createCharacterCatalogController],
    ['createCharacterEditorController', createCharacterEditorController],
    ['createChatSessionController', createChatSessionController],
    ['createChatDomBindings', createChatDomBindings],
    ['createCharacterDomBindings', createCharacterDomBindings],
    ['createShellDomBindings', createShellDomBindings],
    ['createGenerationOrchestrator', createGenerationOrchestrator],
];

const TDZ_GUARDED_FACTORIES = [...D2A_FACTORIES, ...D2B_FACTORIES];

const EXPECTED_SCRIPT_JS_EXPORTS = [
    'ANIMATION_DURATION_DEFAULT', 'CLIENT_VERSION', 'CONNECT_API_MAP', 'DEFAULT_PRINT_TIMEOUT',
    'DEFAULT_SAVE_EDIT_TIMEOUT', 'EXTENSIONS_CLIENT_VERSION', 'Generate', 'MAX_INJECTION_DEPTH',
    'UNIQUE_APIS', 'abortStatusCheck', 'activateSendButtons', 'active_character', 'active_group',
    'addCopyToCodeBlocks', 'addOneMessage', 'amount_gen', 'animation_duration', 'animation_easing',
    'appendChatMessages', 'appendImageToMessage', 'appendMediaToMessage',
    'applyIntegrityFromWritePayloadToTarget', 'applyServerSettingsDeltaToMemory', 'baseChatReplace',
    'buildAvatarList', 'buildChatMessagePatchOperations', 'buildChatMetadataPatchOperations',
    'buildChatMetadataPatchOperationsAsync', 'buildObjectPatchOperations',
    'buildObjectPatchOperationsAsync', 'buildWorldInfoChatInput', 'buildWorldInfoGlobalScanData',
    'bumpChatTransitionEpoch', 'callPopup', 'cancelDebouncedChatSave', 'cancelStatusCheck',
    'cancelTtsPlay', 'changeMainAPI', 'charDragDropHandler', 'characterGroupOverlay',
    'characterToEntity', 'characters', 'chat', 'chatDragDropHandler', 'chatElement',
    'chat_metadata', 'cleanUpMessage', 'clearChat', 'clearItemizedPrompts', 'cloneAsJsonWire',
    'closeCurrentChat', 'closeMessageEditor', 'comment_avatar', 'completeOnboardingPrompt',
    'confirmChatSwitchGuard', 'consumePendingForceOverwrite', 'converter', 'countOccurrences',
    'createLazyFields', 'createModelIcon', 'createOrEditCharacter', 'createRawPrompt',
    'create_save', 'deactivateSendButtons', 'default_avatar', 'default_user_avatar',
    'deleteAllPresetState', 'deleteCharacter', 'deleteCharacterChatByName', 'deleteChatState',
    'deleteItemizedPrompts', 'deleteLastMessage', 'deleteMessage', 'deletePresetState',
    'deleteSwipe', 'depth_prompt_depth_default', 'depth_prompt_role_default', 'displayOnlineStatus',
    'displayPastChats', 'displayVersion', 'doNavbarIconClick', 'doNewChat',
    'drainPendingReplayPersistedRecovery', 'duplicateCharacter', 'endChatTransition',
    'ensureChatTransition', 'ensureFullSettingsLoaded', 'ensureMessageMediaIsArray', 'ensureSwipes',
    'entitiesFilter', 'eventSource', 'event_types', 'extension_prompt_roles',
    'extension_prompt_types', 'extension_prompts', 'extractJsonFromData', 'extractMessageBias',
    'extractMessageFromData', 'findItemizedPromptSet', 'flushPendingSettingsSave',
    'formatCharacterAvatar', 'generateQuietPrompt', 'generateRaw', 'generateRawData',
    'getActiveWorldInfoPromptFields', 'getBiasStrings', 'getCharacterAlternateGreetings',
    'getCharacterAvatar', 'getCharacterCardFields', 'getCharacterCardFieldsLazy',
    'getCharacterCreator', 'getCharacterCreatorNotes', 'getCharacterDepthPromptDepth',
    'getCharacterDepthPromptPrompt', 'getCharacterDepthPromptRole', 'getCharacterDescription',
    'getCharacterFirstMessage', 'getCharacterMesExample', 'getCharacterName',
    'getCharacterPersonality', 'getCharacterPostHistoryInstructions', 'getCharacterScenario',
    'getCharacterSource', 'getCharacterSystemPrompt', 'getCharacterTags',
    'getCharacterTalkativeness', 'getCharacterVersion', 'getCharacterWorld', 'getCharacters',
    'getChat', 'getChatMessageMutationMeta', 'getChatMessageSnapshot', 'getChatMetadataSnapshot',
    'getChatState', 'getChatStateBatch', 'getChatTransitionEpoch', 'getChatsFromFiles',
    'getCurrentChatDetails', 'getCurrentChatId', 'getEntitiesList', 'getExtensionPrompt',
    'getExtensionPromptByName', 'getExtensionPromptMaxDepth', 'getExtensionPromptRoleByName',
    'getFirstDisplayedMessageId', 'getGenerateUrl', 'getGeneratingApi', 'getGeneratingModel',
    'getLastLukerGenerationIdForApi', 'getMaxContextSize', 'getMaxContextTokens',
    'getMaxPromptTokens', 'getMaxResponseTokens', 'getMediaDisplay', 'getMediaIndex',
    'getNextMessageId', 'getOneCharacter', 'getOverswipeBehavior', 'getPastCharacterChats',
    'getPresetState', 'getPresetStateBatch', 'getRequestHeaders', 'getSettings',
    'getSlideToggleOptions', 'getStoppingStrings', 'getSystemMessageByType', 'getThumbnailUrl',
    'getUserAvatar', 'getUserAvatars', 'groupToEntity', 'handleBeforeUnload',
    'handleDeleteCharacter', 'hideSwipeButtons', 'importCharacterChat',
    'invalidateChatWriteSnapshot', 'isCharacterFavorite', 'isChatSaving',
    'isChatTransitionInProgress', 'isGenerating', 'isMessageSwipeable', 'isOdd',
    'isRunningInLukerAndroidApp', 'isRunningInLukerHarmonyApp', 'isStreamingEnabled',
    'isSwipingAllowed', 'is_send_press', 'itemizedParams', 'itemizedPrompts',
    'koboldai_setting_names', 'koboldai_settings', 'lastSwipeInfo', 'listPresetDocuments',
    'loadItemizedPrompts', 'main_api', 'markTargetForForceOverwriteOnNextSave', 'max_context',
    'maybeApplyCharacterBoundPreset', 'menu_type', 'mesForShowdownParse', 'messageEdit',
    'messageFormatting', 'nai_settings', 'name1', 'name2', 'neutralCharacterName',
    'newAssistantChat', 'noteNormalFinishForAutoContinueOnTruncated', 'novelai_setting_names',
    'novelai_settings', 'online_status', 'openCharacterChat', 'parseMesExamples',
    'patchChatMessages', 'patchChatState', 'patchPresetState', 'persistCharacterData',
    'persistCharacterDataDebounced', 'pingServer', 'printCharacters', 'printCharactersDebounced',
    'printMessages', 'processCommands', 'processDroppedFiles', 'promptItemize',
    'readPresetDocument', 'recentSwipes', 'reconcileServerSettingsDelta', 'redisplayChat',
    'refreshChatWriteSnapshotsFromServer', 'refreshFirstMessageOnEmptyCharacterChat',
    'refreshSnapshotIntegrityFromActiveLive', 'refreshSwipeButtons',
    'registerStartupOnboardingPrompt', 'reloadChatMutex', 'reloadCurrentChat',
    'reloadCurrentChatUnsafe', 'reloadMarkdownProcessor', 'removeDepthPrompts', 'removeMacros',
    'renameCharacter', 'renameChat', 'renameGroupOrCharacterChat', 'renamePresetStateTarget',
    'renderTemplate', 'replaceCurrentChat', 'replaceItemizedPromptText',
    'requestAsyncDiffForNextSettingsSave', 'resetAutoContinueOnTruncatedCounter', 'resetChatState',
    'resolveChatStateTarget', 'resolveChatWriteConflictForTarget', 'resultCheckStatus',
    'runSerializedChatWrite', 'saveCharacterDebounced', 'saveChat', 'saveChatConditional',
    'saveChatDebounced', 'saveChatMetadata', 'saveItemizedPrompts', 'saveMetadata', 'saveReply',
    'saveSettings', 'saveSettingsDebounced', 'scrollChatToBottom', 'scrollOnMediaLoad',
    'seedChatMessageSnapshot', 'seedChatMetadataSnapshot', 'selectCharacterById',
    'selectRightMenuWithAnimation', 'select_rm_info', 'select_selected_character',
    'selected_button', 'sendGenerationRequest', 'sendMessageAsUser', 'sendStreamingRequest',
    'sendSystemMessage', 'sendTextareaMessage', 'setActiveCharacter', 'setActiveGroup',
    'setAnimationDuration', 'setCharacterId', 'setCharacterName', 'setCharacterSettingsOverrides',
    'setEditedMessageId', 'setExtensionPrompt', 'setExternalAbortController',
    'setGenerationParamsFromPreset', 'setGenerationProgress', 'setImmersiveMode', 'setMenuType',
    'setOnlineStatus', 'setScenarioOverride', 'setSendButtonState', 'setUserAvatar', 'setUserName',
    'setVariable', 'settings', 'settingsReady', 'shouldAutoContinue',
    'shouldAutoContinueOnTruncated', 'shouldBlockChatSwitchWhileSaving', 'shouldWarnBeforeUnload',
    'showMoreMessages', 'showSwipeButtons', 'simulateWorldInfoActivation', 'startStatusLoading',
    'stopGeneration', 'stopStatusLoading', 'streamingProcessor', 'substituteParams',
    'substituteParamsExtended', 'substituteParamsLegacy', 'swipe', 'swipeState', 'swipe_left',
    'swipe_right', 'swipesHidden', 'syncAfterBatchLorebooksMutated', 'syncMesToSwipe',
    'syncSwipeToMes', 'systemUserName', 'system_avatar', 'system_message_types', 'system_messages',
    'tagToEntity', 'talkativeness_default', 'this_chid', 'token', 'triggerAutoContinue',
    'unshallowCharacter', 'updateCharacterData', 'updateChatMetadata', 'updateChatState',
    'updateEditArrowClasses', 'updateMessageBlock', 'updateMessageElement', 'updatePresetState',
    'updateRemoteChatName', 'updateSwipeCounter', 'updateViewMessageIds', 'uploadWithProgress',
    'user_avatar', 'waitForChatSwitchAvailability', 'wasFirstRunAtBoot',
    'whenFirstRunOnboardingDone',
];

const EXPECTED_SCRIPT_JS_LET_EXPORTS = [
    'CLIENT_VERSION', 'EXTENSIONS_CLIENT_VERSION', 'abortStatusCheck', 'active_character',
    'active_group', 'amount_gen', 'animation_duration', 'animation_easing', 'charDragDropHandler',
    'characters', 'chat', 'chatDragDropHandler', 'chat_metadata', 'converter', 'create_save',
    'displayVersion', 'extension_prompts', 'isChatSaving', 'is_send_press', 'lastSwipeInfo',
    'main_api', 'max_context', 'menu_type', 'mesForShowdownParse', 'name1', 'name2',
    'online_status', 'recentSwipes', 'selected_button', 'settings', 'settingsReady',
    'streamingProcessor', 'swipeState', 'swipesHidden', 'this_chid', 'token',
];

function collectPatternNames(id, out) {
    if (!id) return;
    if (id.type === 'Identifier') {
        out.push(id.name);
    } else if (id.type === 'ObjectPattern') {
        for (const prop of id.properties) {
            collectPatternNames(prop.value || prop.argument, out);
        }
    } else if (id.type === 'ArrayPattern') {
        for (const elem of id.elements) {
            collectPatternNames(elem, out);
        }
    } else if (id.type === 'AssignmentPattern') {
        collectPatternNames(id.left, out);
    } else if (id.type === 'RestElement') {
        collectPatternNames(id.argument, out);
    }
}

function parseModule(filePath) {
    const code = fs.readFileSync(filePath, 'utf8');
    return parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
}

function collectModuleImports(filePath, ast) {
    const importsByLocal = new Map();
    for (const node of ast.body) {
        if (node.type !== 'ImportDeclaration' || !node.source?.value) continue;
        const resolved = resolveRelativeModule(filePath, String(node.source.value));
        if (!resolved) continue;
        for (const spec of node.specifiers || []) {
            if (spec.type === 'ImportSpecifier') {
                importsByLocal.set(spec.local.name, { sourcePath: resolved, importedName: spec.imported.name });
            } else if (spec.type === 'ImportDefaultSpecifier') {
                importsByLocal.set(spec.local.name, { sourcePath: resolved, importedName: 'default' });
            } else if (spec.type === 'ImportNamespaceSpecifier') {
                importsByLocal.set(spec.local.name, { sourcePath: resolved, importedName: '*' });
            }
        }
    }
    return importsByLocal;
}

function fileReachesTarget(entryFile, targetFile, astCache) {
    const visited = new Set();
    const queue = [entryFile];
    while (queue.length > 0) {
        const file = queue.shift();
        if (visited.has(file)) continue;
        visited.add(file);
        if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;

        let ast = astCache.get(file);
        if (!ast) {
            ast = parseModule(file);
            astCache.set(file, ast);
        }
        for (const spec of collectStaticImportSpecifiers(ast)) {
            const resolved = resolveRelativeModule(file, spec);
            if (!resolved) continue;
            if (resolved === targetFile) return true;
            if ((resolved.endsWith('.js') || resolved.endsWith('.mjs')) && !visited.has(resolved)) {
                queue.push(resolved);
            }
        }
    }
    return false;
}

function classifyLocalDeclaration(ast, localName) {
    for (const node of ast.body) {
        if (node.type === 'FunctionDeclaration' && node.id?.name === localName) {
            return 'function';
        }
        if (node.type === 'ClassDeclaration' && node.id?.name === localName) {
            return 'class';
        }
        if (node.type === 'VariableDeclaration') {
            for (const decl of node.declarations) {
                const names = [];
                collectPatternNames(decl.id, names);
                if (names.includes(localName)) {
                    return node.kind;
                }
            }
        }
        if (node.type === 'ExportNamedDeclaration' && node.declaration) {
            const decl = node.declaration;
            if (decl.type === 'FunctionDeclaration' && decl.id?.name === localName) {
                return 'function';
            }
            if (decl.type === 'ClassDeclaration' && decl.id?.name === localName) {
                return 'class';
            }
            if (decl.type === 'VariableDeclaration') {
                for (const item of decl.declarations) {
                    const names = [];
                    collectPatternNames(item.id, names);
                    if (names.includes(localName)) {
                        return decl.kind;
                    }
                }
            }
        }
    }
    return null;
}

function resolveExportKind(filePath, importedName, astCache, visited = new Set()) {
    const key = `${filePath}::${importedName}`;
    if (visited.has(key)) return 'cycle';
    visited.add(key);
    if (importedName === '*') return 'namespace';
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return 'missing';

    let ast = astCache.get(filePath);
    if (!ast) {
        ast = parseModule(filePath);
        astCache.set(filePath, ast);
    }

    const importsByLocal = collectModuleImports(filePath, ast);

    for (const node of ast.body) {
        if (node.type === 'ExportDefaultDeclaration' && importedName === 'default') {
            if (node.declaration?.type === 'FunctionDeclaration') return 'function';
            if (node.declaration?.type === 'ClassDeclaration') return 'class';
            if (node.declaration?.type === 'Identifier') {
                const localKind = classifyLocalDeclaration(ast, node.declaration.name);
                if (localKind) return localKind;
                const imp = importsByLocal.get(node.declaration.name);
                if (imp) return resolveExportKind(imp.sourcePath, imp.importedName, astCache, visited);
            }
            return node.declaration?.type ?? 'unknown';
        }
        if (node.type !== 'ExportNamedDeclaration') continue;

        if (node.declaration) {
            const decl = node.declaration;
            if (decl.type === 'FunctionDeclaration' && decl.id?.name === importedName) {
                return 'function';
            }
            if (decl.type === 'ClassDeclaration' && decl.id?.name === importedName) {
                return 'class';
            }
            if (decl.type === 'VariableDeclaration') {
                for (const item of decl.declarations) {
                    const names = [];
                    collectPatternNames(item.id, names);
                    if (names.includes(importedName)) {
                        return decl.kind;
                    }
                }
            }
        }

        for (const spec of node.specifiers || []) {
            if (spec.exported.name !== importedName) continue;
            if (node.source?.value) {
                const reexportTarget = resolveRelativeModule(filePath, String(node.source.value));
                if (reexportTarget) {
                    return resolveExportKind(reexportTarget, spec.local.name, astCache, visited);
                }
                return 'unknown';
            }
            const localKind = classifyLocalDeclaration(ast, spec.local.name);
            if (localKind) return localKind;
            const imp = importsByLocal.get(spec.local.name);
            if (imp) return resolveExportKind(imp.sourcePath, imp.importedName, astCache, visited);
            return 'unknown';
        }
    }

    for (const node of ast.body) {
        if (node.type === 'ExportAllDeclaration' && node.source?.value) {
            const reexportTarget = resolveRelativeModule(filePath, String(node.source.value));
            if (!reexportTarget) continue;
            const nestedKind = resolveExportKind(reexportTarget, importedName, astCache, visited);
            if (nestedKind !== 'unknown') return nestedKind;
        }
    }

    return 'unknown';
}

function collectModuleExports(filePath) {
    const ast = parseModule(filePath);
    const allExports = [];
    const letExports = [];

    for (const node of ast.body) {
        if (node.type === 'ExportNamedDeclaration') {
            if (node.declaration) {
                if (node.declaration.type === 'VariableDeclaration') {
                    for (const decl of node.declaration.declarations) {
                        const names = [];
                        collectPatternNames(decl.id, names);
                        allExports.push(...names);
                        if (node.declaration.kind === 'let') {
                            letExports.push(...names);
                        }
                    }
                } else if (node.declaration.id?.name) {
                    allExports.push(node.declaration.id.name);
                }
            }
            if (node.specifiers) {
                for (const spec of node.specifiers) {
                    allExports.push(spec.exported.name);
                }
            }
        }
    }

    return {
        allExports: [...new Set(allExports)].sort(),
        letExports: [...new Set(letExports)].sort(),
        totalCount: allExports.length,
    };
}

function walkAst(node, visitor) {
    if (!node || typeof node !== 'object') return;
    visitor(node);
    for (const value of Object.values(node)) {
        if (Array.isArray(value)) {
            for (const item of value) {
                if (item && typeof item === 'object' && typeof item.type === 'string') {
                    walkAst(item, visitor);
                }
            }
        } else if (value && typeof value === 'object' && typeof value.type === 'string') {
            walkAst(value, visitor);
        }
    }
}

function collectStaticImportSpecifiers(ast) {
    const specifiers = [];
    for (const node of ast.body) {
        if ((node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') && node.source?.value) {
            specifiers.push(String(node.source.value));
        }
    }
    return specifiers;
}

function collectDirectImportSpecifiers(ast) {
    const specifiers = collectStaticImportSpecifiers(ast);
    walkAst(ast, (node) => {
        if (node.type === 'ImportExpression' && node.source?.type === 'Literal' && typeof node.source.value === 'string') {
            specifiers.push(node.source.value);
        }
    });
    return specifiers;
}

function hasNewUrlImportMetaUrl(ast) {
    let found = false;
    walkAst(ast, (node) => {
        if (found) return;
        if (node.type === 'NewExpression'
            && node.callee?.type === 'Identifier'
            && node.callee.name === 'URL'
            && node.arguments?.length >= 2) {
            const secondArg = node.arguments[1];
            if (secondArg?.type === 'MemberExpression'
                && secondArg.object?.type === 'MetaProperty'
                && secondArg.object.meta?.name === 'import'
                && secondArg.object.property?.name === 'meta'
                && secondArg.property?.type === 'Identifier'
                && secondArg.property.name === 'url') {
                found = true;
            }
        }
    });
    return found;
}

function findCycles(edgesByFile) {
    const visiting = new Set();
    const visited = new Set();
    const cycles = [];

    function visit(node, stack) {
        if (visiting.has(node)) {
            const start = stack.indexOf(node);
            cycles.push([...stack.slice(start), node]);
            return;
        }
        if (visited.has(node)) return;
        visiting.add(node);
        stack.push(node);
        for (const next of edgesByFile.get(node) || []) {
            visit(next, stack);
        }
        stack.pop();
        visiting.delete(node);
        visited.add(node);
    }

    for (const node of edgesByFile.keys()) {
        visit(node, []);
    }
    return cycles;
}

function resolveRelativeModule(fromFile, spec) {
    if (!spec.startsWith('.')) return null;
    const cleanSpec = spec.split(/[?#]/, 1)[0];
    return path.resolve(path.dirname(fromFile), cleanSpec);
}

function collectTransitiveForbiddenImports(entryFile) {
    const visited = new Set();
    const violations = [];
    const queue = [{ file: entryFile, chain: [path.relative(REPO_ROOT, entryFile)] }];

    while (queue.length > 0) {
        const { file, chain } = queue.shift();
        if (visited.has(file)) continue;
        visited.add(file);

        const ast = parseModule(file);
        for (const spec of collectStaticImportSpecifiers(ast)) {
            const resolved = resolveRelativeModule(file, spec);
            if (!resolved) continue;

            if (resolved === SCRIPT_JS_PATH || resolved === LIB_JS_PATH) {
                violations.push([...chain, path.relative(REPO_ROOT, resolved)].join(' -> '));
                continue;
            }

            if ((resolved.endsWith('.js') || resolved.endsWith('.mjs'))
                && !visited.has(resolved)
                && fs.existsSync(resolved)
                && fs.statSync(resolved).isFile()) {
                queue.push({
                    file: resolved,
                    chain: [...chain, path.relative(REPO_ROOT, resolved)],
                });
            }
        }
    }

    return violations;
}

describe('frontend architecture invariants', () => {
    test('public/script.js keeps all 345 unique named exports and all 36 export let bindings', () => {
        const { allExports, letExports, totalCount } = collectModuleExports(SCRIPT_JS_PATH);

        expect(totalCount).toBe(345);
        expect(allExports).toEqual(EXPECTED_SCRIPT_JS_EXPORTS);
        expect(letExports).toHaveLength(36);
        expect(letExports).toEqual(EXPECTED_SCRIPT_JS_LET_EXPORTS);
    });

    test('extracted modules exist, avoid static-transitive public/script.js and public/lib.js imports, avoid new URL(..., import.meta.url), and have zero internal cycles', () => {
        const moduleSet = new Set(GUARDED_MODULES.map((rel) => path.resolve(REPO_ROOT, rel)));
        const edgesByFile = new Map();

        for (const rel of GUARDED_MODULES) {
            const absPath = path.resolve(REPO_ROOT, rel);
            expect(fs.existsSync(absPath)).toBe(true);

            const ast = parseModule(absPath);
            const specifiers = collectDirectImportSpecifiers(ast);
            const resolvedEdges = [];

            for (const spec of specifiers) {
                const resolved = resolveRelativeModule(absPath, spec);
                if (!resolved) continue;
                expect(resolved).not.toBe(SCRIPT_JS_PATH);
                expect(resolved).not.toBe(LIB_JS_PATH);
                if (moduleSet.has(resolved)) {
                    resolvedEdges.push(resolved);
                }
            }

            expect(collectTransitiveForbiddenImports(absPath)).toEqual([]);
            expect(hasNewUrlImportMetaUrl(ast)).toBe(false);
            edgesByFile.set(absPath, resolvedEdges);
        }

        expect(findCycles(edgesByFile)).toEqual([]);
    });

    test('public/script.js stays strictly below 7,800 lines', () => {
        const content = fs.readFileSync(SCRIPT_JS_PATH, 'utf8');
        const lineCount = (content.match(/\n/g) || []).length;
        expect(lineCount).toBeLessThan(7800);
    });

    test('D1 + D2a + D2b factory calls in public/script.js do not eagerly pass non-function cyclic imports', () => {
        const astCache = new Map();
        const scriptAst = parseModule(SCRIPT_JS_PATH);
        astCache.set(SCRIPT_JS_PATH, scriptAst);
        const importsByLocal = collectModuleImports(SCRIPT_JS_PATH, scriptAst);
        const cyclicCache = new Map();
        const violations = [];

        walkAst(scriptAst, (node) => {
            if (node.type !== 'CallExpression'
                || node.callee?.type !== 'Identifier'
                || !GUARDED_FACTORY_NAMES.has(node.callee.name)) {
                return;
            }
            const firstArg = node.arguments?.[0];
            if (!firstArg || firstArg.type !== 'ObjectExpression') {
                return;
            }
            for (const prop of firstArg.properties) {
                if (prop.type !== 'Property' || prop.kind !== 'init' || prop.value?.type !== 'Identifier') {
                    continue;
                }
                const localName = prop.value.name;
                const importInfo = importsByLocal.get(localName);
                if (!importInfo) continue;

                let isCyclic = cyclicCache.get(importInfo.sourcePath);
                if (isCyclic === undefined) {
                    isCyclic = fileReachesTarget(importInfo.sourcePath, SCRIPT_JS_PATH, astCache);
                    cyclicCache.set(importInfo.sourcePath, isCyclic);
                }
                if (!isCyclic) continue;

                const exportKind = resolveExportKind(importInfo.sourcePath, importInfo.importedName, astCache);
                if (exportKind !== 'function') {
                    const propName = prop.key?.name ?? prop.key?.value ?? localName;
                    violations.push(
                        `${node.callee.name}:${prop.loc.start.line} ${propName} -> ${localName} (${exportKind} from ${path.relative(REPO_ROOT, importInfo.sourcePath)})`,
                    );
                }
            }
        });

        expect(violations).toEqual([]);
    });

    test('all D2a + D2b factories construct without eagerly reading any host property', () => {
        const tdzHost = new Proxy({}, {
            get(_target, prop) {
                throw new ReferenceError(`Cannot access '${String(prop)}' before initialization`);
            },
        });

        for (const [name, factory] of TDZ_GUARDED_FACTORIES) {
            expect(() => factory(tdzHost)).not.toThrow();
            expect(name).toBeTruthy();
        }
    });
});
