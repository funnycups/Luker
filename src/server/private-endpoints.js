// Express routers
import { router as userDataRouter } from '../users.js';
import { router as usersPrivateRouter } from '../endpoints/users-private.js';
import { router as usersAdminRouter } from '../endpoints/users-admin.js';
import { router as movingUIRouter } from '../endpoints/moving-ui.js';
import { router as imagesRouter } from '../endpoints/images.js';
import { guardTransientMediaRead, router as transientSessionsRouter } from '../endpoints/transient-sessions.js';
import { router as mediaCleanupRouter } from '../endpoints/media-cleanup.js';
import { router as quickRepliesRouter } from '../endpoints/quick-replies.js';
import { router as resourcesRouter } from '../endpoints/resources.js';
import { router as avatarsRouter } from '../endpoints/avatars.js';
import { router as themesRouter } from '../endpoints/themes.js';
import { router as openAiRouter } from '../endpoints/openai.js';
import { router as googleRouter } from '../endpoints/google.js';
import { router as anthropicRouter } from '../endpoints/anthropic.js';
import { router as tokenizersRouter } from '../endpoints/tokenizers.js';
import { router as presetsRouter } from '../endpoints/presets.js';
import { router as secretsRouter } from '../endpoints/secrets.js';
import { router as thumbnailRouter } from '../endpoints/thumbnails.js';
import { router as novelAiRouter } from '../endpoints/novelai.js';
import { router as extensionsRouter } from '../endpoints/extensions.js';
import { router as assetsRouter } from '../endpoints/assets.js';
import { router as filesRouter } from '../endpoints/files.js';
import { router as charactersRouter } from '../endpoints/characters.js';
import { router as chatsRouter } from '../endpoints/chats.js';
import { router as stateRouter } from '../endpoints/state.js';
import { router as groupsRouter } from '../endpoints/groups.js';
import { router as worldInfoRouter } from '../endpoints/worldinfo.js';
import { router as statsRouter } from '../endpoints/stats.js';
import { router as contentManagerRouter } from '../endpoints/content-manager.js';
import { router as bootstrapRouter } from '../endpoints/bootstrap.js';
import { router as settingsRouter } from '../endpoints/settings.js';
import { router as backgroundsRouter } from '../endpoints/backgrounds.js';
import { router as spritesRouter } from '../endpoints/sprites.js';
import { router as stableDiffusionRouter } from '../endpoints/stable-diffusion.js';
import { router as sdCharacterSourcesRouter } from '../endpoints/sd-character-sources.js';
import { router as hordeRouter } from '../endpoints/horde.js';
import { router as vectorsRouter } from '../endpoints/vectors.js';
import { router as translateRouter } from '../endpoints/translate.js';
import { router as classifyRouter } from '../endpoints/classify.js';
import { router as captionRouter } from '../endpoints/caption.js';
import { router as searchRouter } from '../endpoints/search.js';
import { router as openRouterRouter } from '../endpoints/openrouter.js';
import { router as nanogptRouter } from '../endpoints/nanogpt.js';
import { router as chatCompletionsRouter } from '../endpoints/backends/chat-completions.js';
import { router as koboldRouter } from '../endpoints/backends/kobold.js';
import { router as textCompletionsRouter } from '../endpoints/backends/text-completions.js';
import { router as speechRouter } from '../endpoints/speech.js';
import { router as providerRequestRouter } from '../endpoints/provider-request.js';
import { router as azureRouter } from '../endpoints/azure.js';
import { router as minimaxRouter } from '../endpoints/minimax.js';
import { router as dataMaidRouter } from '../endpoints/data-maid.js';
import { router as backupsRouter } from '../endpoints/backups.js';
import { router as imageMetadataRouter } from '../endpoints/image-metadata.js';
import { router as volcengineRouter } from '../endpoints/volcengine.js';
import { router as requestInspectorRouter } from '../request-inspector.js';
import { router as cardAppRouter } from '../endpoints/card-app.js';
import { router as aiRouter } from '../endpoints/ai.js';
import { router as docsRouter } from '../endpoints/docs.js';
import { createSkillsRouter } from '../endpoints/skills.js';
import { createSkillRepository } from '../skills/repository.js';
import { createMemoryIndex } from '../skills/memory-index.js';
import { ensureFreshInstallPopulate } from '../skills/bundled.js';
import { runGatedWrite } from '../sync/in-progress-gate.js';
import { wsTicketRouter } from '../ws-ticket-router.js';
import { generationControlRouter } from '../endpoints/generation-control.js';
import { router as trashRouter } from '../endpoints/trash.js';
import { setSkillMemoryIndexInvalidator, setSkillUserResourceEvictor } from '../skills/index-invalidation.js';
import { isReadOnly } from '../storage/read-only-mode.js';

/**
 * The skillResourcesByUser cache stores one { repository, memoryIndex }
 * pair per user-handle for the lifetime of the server process.
 * @type {Map<string, { repository: ReturnType<typeof createSkillRepository>, memoryIndex: ReturnType<typeof createMemoryIndex> }>}
 */
const skillResourcesByUser = new Map();

/**
 * Tracks user handles that have already run `ensureFreshInstallPopulate` in
 * this server process so bundled skills are only seeded once per user unless
 * their runtime resources are evicted (e.g. account delete/reset/overwrite).
 * @type {Set<string>}
 */
const populatedUsers = new Set();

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
    populatedUsers.delete(handle);
});

/**
 * Setup the routers for the endpoints.
 * @param {import('express').Express} app The Express app to use
 */
export function setupPrivateEndpoints(app) {
    app.use('/user/images/*', guardTransientMediaRead);
    app.use('/', userDataRouter);
    app.use('/api/users', usersPrivateRouter);
    app.use('/api/users', usersAdminRouter);
    app.use('/api/moving-ui', movingUIRouter);
    app.use('/api/images', imagesRouter);
    app.use('/api/transient-sessions', transientSessionsRouter);
    app.use('/api/media', mediaCleanupRouter);
    app.use('/api/quick-replies', quickRepliesRouter);
    app.use('/api/resources', resourcesRouter);
    app.use('/api/avatars', avatarsRouter);
    app.use('/api/themes', themesRouter);
    app.use('/api/openai', openAiRouter);
    app.use('/api/google', googleRouter);
    app.use('/api/anthropic', anthropicRouter);
    app.use('/api/tokenizers', tokenizersRouter);
    app.use('/api/presets', presetsRouter);
    app.use('/api/secrets', secretsRouter);
    app.use('/thumbnail', thumbnailRouter);
    app.use('/api/novelai', novelAiRouter);
    app.use('/api/extensions', extensionsRouter);
    app.use('/api/assets', assetsRouter);
    app.use('/api/files', filesRouter);
    app.use('/api/characters', charactersRouter);
    app.use('/api/chats', chatsRouter);
    app.use('/api/state', stateRouter);
    app.use('/api/groups', groupsRouter);
    app.use('/api/worldinfo', worldInfoRouter);
    app.use('/api/stats', statsRouter);
    app.use('/api/backgrounds', backgroundsRouter);
    app.use('/api/sprites', spritesRouter);
    app.use('/api/content', contentManagerRouter);
    app.use('/api', bootstrapRouter);
    app.use('/api/settings', settingsRouter);
    app.use('/api/sd/character-sources', sdCharacterSourcesRouter);
    app.use('/api/sd', stableDiffusionRouter);
    app.use('/api/horde', hordeRouter);
    app.use('/api/vector', vectorsRouter);
    app.use('/api/translate', translateRouter);
    app.use('/api/extra/classify', classifyRouter);
    app.use('/api/extra/caption', captionRouter);
    app.use('/api/search', searchRouter);
    app.use('/api/backends/text-completions', textCompletionsRouter);
    app.use('/api/openrouter', openRouterRouter);
    app.use('/api/nanogpt', nanogptRouter);
    app.use('/api/backends/kobold', koboldRouter);
    app.use('/api/backends/chat-completions', chatCompletionsRouter);
    app.use('/api/speech', speechRouter);
    app.use('/api/provider-request', providerRequestRouter);
    app.use('/api/azure', azureRouter);
    app.use('/api/volcengine', volcengineRouter);
    app.use('/api/minimax', minimaxRouter);
    app.use('/api/data-maid', dataMaidRouter);
    app.use('/api/backups', backupsRouter);
    app.use('/api/image-metadata', imageMetadataRouter);
    app.use('/api/request-inspector', requestInspectorRouter);
    app.use('/api/card-app', cardAppRouter);
    app.use('/api/docs', docsRouter);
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

    app.use('/api/skills', async (req, res, next) => {
        try {
            const handle = req.user?.profile?.handle;
            if (!isReadOnly() && handle && !populatedUsers.has(handle)) {
                populatedUsers.add(handle);
                const defaultRoot = app.get('lukerDefaultRoot');
                if (defaultRoot && req.user?.directories?.root) {
                    const userRoot = req.user.directories.root;
                    await runGatedWrite({ handle, userRoot }, () => ensureFreshInstallPopulate({
                        defaultRoot,
                        userRoot,
                    }));
                }
            }
        } catch (e) {
            // Don't block the request on populate failure; bundled skills are
            // a convenience, not a correctness requirement.
            console.warn('[skills] ensureFreshInstallPopulate failed:', e?.message ?? e);
        }
        next();
    }, createSkillsRouter({
        getRepository: (req) => getSkillResources(req).repository,
        getMemoryIndex: (req) => getSkillResources(req).memoryIndex,
    }));
    app.use('/api/ws-ticket', wsTicketRouter);
    app.use('/api/ai', aiRouter);
    app.use('/api/generation', generationControlRouter);
    app.use('/api/trash', trashRouter);
}
