// Custom edits-lib op for CardApp's exact / trailing-whitespace patch semantics.
//
// File-op surface — registered at CardApp boot via direct import of
// edits-lib's registerOp. The op wraps applyPatch so patch behavior matches
// Studio execution (exact → trailing whitespace normalization, failing closed
// on ambiguous multi-match anchors).

/**
 * @param {object} deps
 * @param {(content: string, oldText: string, newText: string) => string|null} deps.applyPatch
 *   Exact / trailing-whitespace matcher. Returns the patched content, null when
 *   not found, or throws with code `multiple_matches` when ambiguous.
 */
export function createCardAppPatchFileOp({ applyPatch }) {
    if (typeof applyPatch !== 'function') {
        throw new Error('createCardAppPatchFileOp: deps.applyPatch must be a function');
    }

    return {
        apply(deps, edit, live) {
            const current = live?.files?.[edit.path] ?? '';
            const next = applyPatch(current, edit.old_text, edit.new_text);
            if (next === null) {
                throw new Error(`cardapp_patch_file: patch did not apply (path=${edit.path})`);
            }
            return {
                ...live,
                files: { ...(live.files || {}), [edit.path]: next },
            };
        },

        inverse(edit) {
            return {
                op: 'cardapp_patch_file',
                path: edit.path,
                old_text: edit.new_text,
                new_text: edit.old_text,
            };
        },

        detectConflict(_deps, edit, live) {
            const current = live?.files?.[edit.path];
            if (current === undefined) {
                // File absent. Only OK if old_text is empty (patch-as-create).
                if (!edit.old_text) return null;
                return {
                    reason: 'patch_target_missing',
                    detail: `file ${edit.path} does not exist`,
                    baseline: edit.old_text,
                    current: '',
                };
            }
            // Run the matcher in detect-only mode (it has no side effects).
            let probe;
            try {
                probe = applyPatch(current, edit.old_text, edit.new_text);
            } catch (err) {
                if (err?.code === 'multiple_matches') {
                    return {
                        reason: 'patch_target_ambiguous',
                        detail: err.message,
                        baseline: edit.old_text,
                        current,
                    };
                }
                throw err;
            }
            if (probe === null) {
                return {
                    reason: 'patch_target_missing',
                    detail: `old_text not found in ${edit.path}`,
                    baseline: edit.old_text,
                    current,
                };
            }
            return null;
        },
    };
}
