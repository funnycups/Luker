/**
 * Re-exports CEA's custom edits-lib ops for lorebook entries from the
 * platform-owned module in the workbench extension (card-world target).
 */

export {
    createLorebookEntryAddOp,
    createLorebookEntryUpdateOp,
    createLorebookEntryRemoveOp,
} from '../../lens-shared/targets/card-world.js';
