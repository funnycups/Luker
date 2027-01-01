import _ from 'lodash';

/**
 * Strip the chat record fields whose values are engine-internal and not part
 * of the user payload, so two chat records compared after a save can still be
 * equal under deep-equality even when one engine auto-minted an initial
 * integrity UUID for an empty header or stamped a fresh timestamp.
 *
 * Stripped fields:
 *   - `integrity` (auto-minted once if absent on first save)
 *   - `updatedAt` / `createdAt` (FS reflects filesystem mtime/birthtime which
 *     don't survive a write; DB engines stamp on insert)
 *   - `key` (engine fills this from the lookup key)
 *   - `header.chat_metadata.integrity` (stored in chat_metadata on save and
 *     read back out on get)
 *
 * What remains — `header` (minus the embedded integrity) and `body` — is what
 * must round-trip identically.
 *
 * Shared between `round-trip.test.js` and `MigrationRunner._copyAll`'s inline
 * verify. MigrationRunner additionally asserts integrity equality outside this
 * helper, since it uses ChatRepo.saveRaw to keep the source's integrity.
 */
export function stripChatEngineMeta(record) {
    if (record == null) return record;
    const { integrity: _i, updatedAt: _u, createdAt: _c, key: _k, header, ...rest } = record;
    const headerOut = { ...(header || {}) };
    if (headerOut.chat_metadata && typeof headerOut.chat_metadata === 'object' && !Array.isArray(headerOut.chat_metadata)) {
        const { integrity: _hi, ...cm } = headerOut.chat_metadata;
        if (Object.keys(cm).length > 0) {
            headerOut.chat_metadata = cm;
        } else {
            delete headerOut.chat_metadata;
        }
    }
    return { ...rest, header: headerOut };
}

/**
 * Deep-equal check that ignores engine metadata for chat records and is exact
 * for everything else. The `kind` discriminator lets callers be explicit about
 * what shape they're comparing, which keeps the per-kind tolerance localized.
 */
export function recordsEqual(kind, a, b) {
    if (kind === 'chat') return _.isEqual(stripChatEngineMeta(a), stripChatEngineMeta(b));
    return _.isEqual(a, b);
}
