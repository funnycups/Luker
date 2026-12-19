/**
 * Apply a single-item drag observed inside a filtered (search) prompt list view
 * onto the full prompt_order and prompt_groups without dropping hidden entries
 * or unrelated groups.
 *
 * Moving only the dragged item directly before or after its new visible anchor
 * (based on drag direction) and aligning its direct group membership with that
 * anchor preserves every hidden entry and maintains contiguity for all nested
 * prompt groups.
 *
 * @param {object} params
 * @param {Array<{ identifier: string, enabled?: boolean }>} params.promptOrder
 * @param {Array<{ id: string, parentId?: string | null, identifiers?: string[] }>} params.groups
 * @param {string[]} params.visibleIdsAfterDrag
 * @param {string} params.draggedId
 * @returns {{
 *   changed: boolean,
 *   promptOrder: Array<{ identifier: string, enabled?: boolean }>,
 *   groupIdentifiersById: Map<string, string[]>,
 * }}
 */
export function applyFilteredPromptDrag({ promptOrder, groups, visibleIdsAfterDrag, draggedId }) {
    const currentOrder = Array.isArray(promptOrder) ? promptOrder : [];
    const currentGroups = Array.isArray(groups) ? groups : [];
    const groupIdentifiersById = new Map(
        currentGroups.map(group => [group.id, Array.isArray(group.identifiers) ? [...group.identifiers] : []]),
    );

    const noChange = () => ({
        changed: false,
        promptOrder: [...currentOrder],
        groupIdentifiersById,
    });

    if (!draggedId || !Array.isArray(visibleIdsAfterDrag) || visibleIdsAfterDrag.length < 2) {
        return noChange();
    }

    const orderIdSet = new Set(currentOrder.map(entry => entry?.identifier).filter(Boolean));
    const dedupVisibleIds = [];
    const visibleSet = new Set();
    for (const id of visibleIdsAfterDrag) {
        if (!id || visibleSet.has(id) || !orderIdSet.has(id)) continue;
        visibleSet.add(id);
        dedupVisibleIds.push(id);
    }

    if (dedupVisibleIds.length < 2 || !visibleSet.has(draggedId)) {
        return noChange();
    }

    const oldVisibleIds = [];
    const seenOld = new Set();
    for (const entry of currentOrder) {
        const id = entry?.identifier;
        if (!id || !visibleSet.has(id) || seenOld.has(id)) continue;
        seenOld.add(id);
        oldVisibleIds.push(id);
    }

    const oldVisIdx = oldVisibleIds.indexOf(draggedId);
    const newVisIdx = dedupVisibleIds.indexOf(draggedId);
    if (oldVisIdx === -1 || newVisIdx === -1 || oldVisIdx === newVisIdx) {
        return noChange();
    }

    const movingUp = newVisIdx < oldVisIdx;
    const anchorId = movingUp ? dedupVisibleIds[newVisIdx + 1] : dedupVisibleIds[newVisIdx - 1];
    if (!anchorId || anchorId === draggedId) {
        return noChange();
    }

    const draggedOrderIdx = currentOrder.findIndex(entry => entry?.identifier === draggedId);
    if (draggedOrderIdx === -1) {
        return noChange();
    }

    const nextOrder = [...currentOrder];
    const [draggedEntry] = nextOrder.splice(draggedOrderIdx, 1);
    const anchorOrderIdx = nextOrder.findIndex(entry => entry?.identifier === anchorId);
    if (anchorOrderIdx === -1) {
        return noChange();
    }

    const insertIdx = movingUp ? anchorOrderIdx : anchorOrderIdx + 1;
    nextOrder.splice(insertIdx, 0, draggedEntry);

    const orderIndexById = new Map();
    nextOrder.forEach((entry, index) => {
        if (entry?.identifier && !orderIndexById.has(entry.identifier)) {
            orderIndexById.set(entry.identifier, index);
        }
    });

    const sourceGroup = currentGroups.find(group => Array.isArray(group.identifiers) && group.identifiers.includes(draggedId)) ?? null;
    const targetGroup = currentGroups.find(group => Array.isArray(group.identifiers) && group.identifiers.includes(anchorId)) ?? null;

    if (sourceGroup && sourceGroup !== targetGroup) {
        const remaining = (groupIdentifiersById.get(sourceGroup.id) ?? []).filter(id => id !== draggedId);
        groupIdentifiersById.set(sourceGroup.id, remaining);
    }

    if (targetGroup) {
        const nextMembers = (groupIdentifiersById.get(targetGroup.id) ?? []).filter(id => id !== draggedId);
        nextMembers.push(draggedId);
        nextMembers.sort((a, b) => (orderIndexById.get(a) ?? Infinity) - (orderIndexById.get(b) ?? Infinity));
        groupIdentifiersById.set(targetGroup.id, nextMembers);
    }

    return {
        changed: true,
        promptOrder: nextOrder,
        groupIdentifiersById,
    };
}
