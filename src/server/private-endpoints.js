// Express routers (eagerly mounted core routers)
import { router as userDataRouter } from '../users.js';
import { router as usersPrivateRouter } from '../endpoints/users-private.js';
import { guardTransientMediaRead, router as transientSessionsRouter } from '../endpoints/transient-sessions.js';
import { router as openAiRouter } from '../endpoints/openai.js';
import { router as anthropicRouter } from '../endpoints/anthropic.js';
import { router as tokenizersRouter } from '../endpoints/tokenizers.js';
import { router as presetsRouter } from '../endpoints/presets.js';
import { router as secretsRouter } from '../endpoints/secrets.js';
import { router as charactersRouter } from '../endpoints/characters.js';
import { router as chatsRouter } from '../endpoints/chats.js';
import { router as stateRouter } from '../endpoints/state.js';
import { router as groupsRouter } from '../endpoints/groups.js';
import { router as worldInfoRouter } from '../endpoints/worldinfo.js';
import { router as statsRouter } from '../endpoints/stats.js';
import { router as contentManagerRouter } from '../endpoints/content-manager.js';
import { router as bootstrapRouter } from '../endpoints/bootstrap.js';
import { router as settingsRouter } from '../endpoints/settings.js';
import { router as chatCompletionsRouter } from '../endpoints/backends/chat-completions.js';
import { router as requestInspectorRouter } from '../request-inspector.js';
import { createSkillsRouter } from '../endpoints/skills.js';
import { createSkillRepository } from '../skills/repository.js';
import { createMemoryIndex } from '../skills/memory-index.js';
import {
    resetBundledSkillPopulateState,
    setBundledSkillsDefaultRoot,
    tryEnsureBundledSkillsPopulated,
} from '../skills/bundled.js';
import { wsTicketRouter } from '../ws-ticket-router.js';
import { generationControlRouter } from '../endpoints/generation-control.js';
import { router as trashRouter } from '../endpoints/trash.js';
import { setSkillMemoryIndexInvalidator, setSkillUserResourceEvictor } from '../skills/index-invalidation.js';
import { createLazyRouter } from './lazy-router.js';

/**
 * The skillResourcesByUser cache stores one { repository, memoryIndex }
 * pair per user-handle for the lifetime of the server process.
 * @type {Map<string, { repository: ReturnType<typeof createSkillRepository>, memoryIndex: ReturnType<typeof createMemoryIndex> }>}
 */
const skillResourcesByUser = new Map();

setSkillMemoryIndexInvalidator((handle) => {
    const pending = skillResourcesByUser.get(handle)?.memoryIndex?.invalidate?.();
    if (pending && typeof pending.catch === 'function') {
        pending.catch((e) => {
            console.warn(`[skills] memoryIndex invalidate failed for ${handle}:`, e?.message ?? e);
        });
    }
});

setSkillUserResourceEvictor((handle) => {
    skillResourcesByUser.delete(handle);
    resetBundledSkillPopulateState(handle);
});

/**
 * Setup the routers for the endpoints.
 * @param {import('express').Express} app The Express app to use
 */
export function setupPrivateEndpoints(app) {
    app.use('/user/images/*', guardTransientMediaRead);
    app.use('/', userDataRouter);
    app.use('/api/users', usersPrivateRouter);
    app.use('/api/users', createLazyRouter(() => import('../endpoints/users-admin.js')));
    app.use('/api/moving-ui', createLazyRouter(() => import('../endpoints/moving-ui.js')));
    app.use('/api/images', createLazyRouter(() => import('../endpoints/images.js')));
    app.use('/api/transient-sessions', transientSessionsRouter);
    app.use('/api/media', createLazyRouter(() => import('../endpoints/media-cleanup.js')));
    app.use('/api/quick-replies', createLazyRouter(() => import('../endpoints/quick-replies.js')));
    app.use('/api/resources', createLazyRouter(() => import('../endpoints/resources.js')));
    app.use('/api/avatars', createLazyRouter(() => import('../endpoints/avatars.js')));
    app.use('/api/themes', createLazyRouter(() => import('../endpoints/themes.js')));
    app.use('/api/fonts', createLazyRouter(() => import('../endpoints/fonts.js')));
    app.use('/api/openai', openAiRouter);
    app.use('/api/google', createLazyRouter(() => import('../endpoints/google.js')));
    app.use('/api/anthropic', anthropicRouter);
    app.use('/api/tokenizers', tokenizersRouter);
    app.use('/api/presets', presetsRouter);
    app.use('/api/secrets', secretsRouter);
    app.use('/thumbnail', createLazyRouter(() => import('../endpoints/thumbnails.js')));
    app.use('/api/novelai', createLazyRouter(() => import('../endpoints/novelai.js')));
    app.use('/api/extensions', createLazyRouter(() => import('../endpoints/extensions.js')));
    app.use('/api/assets', createLazyRouter(() => import('../endpoints/assets.js')));
    app.use('/api/files', createLazyRouter(() => import('../endpoints/files.js')));
    app.use('/api/characters', charactersRouter);
    app.use('/api/chats', chatsRouter);
    app.use('/api/state', stateRouter);
    app.use('/api/groups', groupsRouter);
    app.use('/api/worldinfo', worldInfoRouter);
    app.use('/api/stats', statsRouter);
    app.use('/api/backgrounds', createLazyRouter(() => import('../endpoints/backgrounds.js')));
    app.use('/api/sprites', createLazyRouter(() => import('../endpoints/sprites.js')));
    app.use('/api/content', contentManagerRouter);
    app.use('/api', bootstrapRouter);
    app.use('/api/settings', settingsRouter);
    app.use('/api/sd/character-sources', createLazyRouter(() => import('../endpoints/sd-character-sources.js')));
    app.use('/api/sd', createLazyRouter(() => import('../endpoints/stable-diffusion.js')));
    app.use('/api/horde', createLazyRouter(() => import('../endpoints/horde.js')));
    app.use('/api/vector', createLazyRouter(() => import('../endpoints/vectors.js')));
    app.use('/api/translate', createLazyRouter(() => import('../endpoints/translate.js')));
    app.use('/api/extra/classify', createLazyRouter(() => import('../endpoints/classify.js')));
    app.use('/api/extra/caption', createLazyRouter(() => import('../endpoints/caption.js')));
    app.use('/api/search', createLazyRouter(() => import('../endpoints/search.js')));
    app.use('/api/backends/text-completions', createLazyRouter(() => import('../endpoints/backends/text-completions.js')));
    app.use('/api/openrouter', createLazyRouter(() => import('../endpoints/openrouter.js')));
    app.use('/api/nanogpt', createLazyRouter(() => import('../endpoints/nanogpt.js')));
    app.use('/api/backends/kobold', createLazyRouter(() => import('../endpoints/backends/kobold.js')));
    app.use('/api/backends/chat-completions', chatCompletionsRouter);
    app.use('/api/luker-chatgpt', createLazyRouter(() => import('../luker-chatgpt/routes.js')));
    app.use('/api/speech', createLazyRouter(() => import('../endpoints/speech.js')));
    app.use('/api/provider-request', createLazyRouter(() => import('../endpoints/provider-request.js')));
    app.use('/api/azure', createLazyRouter(() => import('../endpoints/azure.js')));
    app.use('/api/volcengine', createLazyRouter(() => import('../endpoints/volcengine.js')));
    app.use('/api/minimax', createLazyRouter(() => import('../endpoints/minimax.js')));
    app.use('/api/data-maid', createLazyRouter(() => import('../endpoints/data-maid.js')));
    app.use('/api/backups', createLazyRouter(() => import('../endpoints/backups.js')));
    app.use('/api/image-metadata', createLazyRouter(() => import('../endpoints/image-metadata.js')));
    app.use('/api/request-inspector', requestInspectorRouter);
    app.use('/api/card-app', createLazyRouter(() => import('../endpoints/card-app.js')));
    app.use('/api/docs', createLazyRouter(() => import('../endpoints/docs.js')));
    // Skills are scoped to the authenticated user's data root, mirroring the
    // card-app pattern. Each request resolves a fresh SkillRepository because
    // request.user.directories.root depends on the authenticated session.
    //
    // The skillResourcesByUser cache stores one { repository, memoryIndex }
    // pair per user-handle for the lifetime of the server process. The memory
    // index is lazily rebuilt on first lookup so cold starts don't pay the
    // walk-the-filesystem cost up front; a failure during rebuild is logged
    // and swallowed (the index becomes empty, getVisible returns []) so a
    // broken filesystem state never blocks REST traffic. Writes go through
    // `getMemoryIndex(req).invalidate()` in skills.js, which only touches the
    // active user's index — other users' caches are unaffected.
    //
    // The populate middleware (mounted before the router) lazily mirrors
    // default/skills/global/ → <userRoot>/skills/global/ on the first
    // /api/skills request per user per server-process lifetime. Cache key is
    // request.user.profile.handle — the per-user identifier used elsewhere
    // in the server. ensureFreshInstallPopulate is itself a no-op if the
    // user already has any skills in their global scope, so a corrupted
    // populatedUsers cache (e.g. across server restarts) does not duplicate.
    // Populate failures are logged and swallowed: a broken default/skills
    // tree should never block the user from listing their existing skills.

    function getSkillResources(req) {
        const handle = req.user?.profile?.handle;
        const root = req.user?.directories?.root;
        // Anonymous / pre-auth requests: build a one-shot repo with no index.
        // These should be rare (the auth middleware normally runs before this
        // router), but a missing handle must not blow up.
        if (!handle || !root) {
            return { repository: createSkillRepository(root || '/'), memoryIndex: null };
        }
        let entry = skillResourcesByUser.get(handle);
        if (!entry) {
            const repository = createSkillRepository(root);
            const memoryIndex = createMemoryIndex(repository);
            // Kick off the initial rebuild lazily; subsequent invalidate()s
            // come from the REST write handlers. Failures don't block the
            // request — they just leave the index empty until the next write.
            memoryIndex.rebuild().catch((e) => {
                console.warn(`[skills] memoryIndex rebuild failed for ${handle}:`, e?.message ?? e);
            });
            entry = { repository, memoryIndex };
            skillResourcesByUser.set(handle, entry);
        }
        return entry;
    }

    const configuredDefaultRoot = app.get('lukerDefaultRoot');
    if (configuredDefaultRoot) {
        setBundledSkillsDefaultRoot(configuredDefaultRoot);
    }

    app.use('/api/skills', async (req, res, next) => {
        const handle = req.user?.profile?.handle;
        const userRoot = req.user?.directories?.root;
        const defaultRoot = app.get('lukerDefaultRoot');
        if (handle && userRoot && defaultRoot) {
            await tryEnsureBundledSkillsPopulated({
                handle,
                userRoot,
                defaultRoot,
            });
        }
        next();
    }, createSkillsRouter({
        getRepository: (req) => getSkillResources(req).repository,
        getMemoryIndex: (req) => getSkillResources(req).memoryIndex,
    }));
    app.use('/api/ws-ticket', wsTicketRouter);
    app.use('/api/ai', createLazyRouter(() => import('../endpoints/ai.js')));
    app.use('/api/generation', generationControlRouter);
    app.use('/api/trash', trashRouter);
}
