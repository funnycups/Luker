# Performance Optimization

::: tip Faster Startup and Large-Library Responsiveness
Luker parallelizes startup resource fetches, preloads recent chat snapshots, builds full chat indexes lazily, defers non-critical modules, and batches token counts automatically with zero configuration.
:::

## Parallelized Resource Loading

Startup resource fetches—including localization bundles, UI assets, and user settings—execute in parallel instead of sequentially, shortening time from page open to interactive readiness.

## Preloading Recent Chat Snapshots

On launch, Luker loads snapshot metadata for recently opened chats first so frequently accessed conversations appear immediately without waiting for the entire library to scan. Indexed metadata such as last-message timestamps and counts speeds up list sorting and rendering.

## Lazy-Loading Chat Index

Instead of scanning every chat file on startup, Luker builds the complete chat index on first demand and keeps it fresh via incremental updates, keeping startup times steady across hundreds of chats.

## Deferred Initialization of Non-Critical Modules

Non-critical modules initialize on demand while core UI elements come up first:

- Welcome content renders early while background modules finish loading.
- Lightweight layout state such as panel collapse state and sidebar positions restores immediately.
- Preset initialization completes prior to chat restoration so active presets are ready when a chat opens.

## Batch Token Counting

Multiple token-counting queries batch together to avoid repeated tokenization overhead while editing prompts or adjusting presets.

## Platform and Data-Layer Optimizations

### Android Startup Optimization

On Android devices, Luker trims character-card snapshot loading overhead during startup to fit mobile memory and CPU budgets.

### Data Layer Cache Improvements

Write operations invalidate stale data-layer caches immediately, serving fresh data while eliminating redundant disk reads.

### Incremental Data Sync

[Incremental Sync](/operations/architecture/incremental-sync) transmits only modified lines and fields on save, reducing both network payload size and disk write pressure.

## Related Pages

- [Incremental Sync](/operations/architecture/incremental-sync)
- [Backend Real-Time Storage](/operations/architecture/backend-storage)
- [WebSocket Proxy](/operations/architecture/ws-proxy)
