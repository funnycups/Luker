// SPDX-License-Identifier: AGPL-3.0-or-later

const KIND_PRIORITY = {
    shared: 0,
    main: 1,
    checkpoint: 2,
    branch: 3,
    regen: 4,
    truncated: 5,
    deleted: 6,
};

function compareNodes(a, b) {
    if (Boolean(a.isCurrent) !== Boolean(b.isCurrent)) {
        return a.isCurrent ? -1 : 1;
    }
    const pa = KIND_PRIORITY[a.kind] ?? 4;
    const pb = KIND_PRIORITY[b.kind] ?? 4;
    if (pa !== pb) return pa - pb;
    const fa = Number(a.startFloor ?? 0);
    const fb = Number(b.startFloor ?? 0);
    if (fa !== fb) return fa - fb;
    return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
}

function evalCubicPoint(p0, p1, p2, p3, t) {
    const u = 1 - t;
    const tt = t * t;
    const uu = u * u;
    return (uu * u * p0) + (3 * uu * t * p1) + (3 * u * tt * p2) + (tt * t * p3);
}

/**
 * 计算连续段压缩思维导图的横/纵向树布局坐标与 SVG 三次贝塞尔连线（纯函数，无 DOM 依赖）。
 * 采用后序叶子区间分配，从数学上保证同层/跨层卡片绝不重叠，支持多开场白自动生成虚拟根节点。
 *
 * @param {{ roots?: string[], nodes?: Array<object>, edges?: Array<object>, stats?: object }|null|undefined} mindmap
 * @param {{
 *   direction?: 'lr'|'tb',
 *   rootTitle?: string,
 *   hideDeleted?: boolean,
 *   cardWidth?: number,
 *   singleCardWidth?: number,
 *   cardHeight?: number,
 *   virtualWidth?: number,
 *   virtualHeight?: number,
 *   gapX?: number,
 *   gapY?: number,
 *   padding?: number,
 * }} [options={}]
 * @returns {{
 *   direction: 'lr'|'tb',
 *   isSingleLinear: boolean,
 *   virtualRoot: object|null,
 *   nodes: Array<object>,
 *   edges: Array<object>,
 *   outDegreeMap: Map<string, number>,
 *   width: number,
 *   height: number,
 * }}
 */
export function computeMindmapLayout(mindmap, options = {}) {
    const direction = options.direction === 'tb' ? 'tb' : 'lr';
    const padding = Number(options.padding) || 64;
    const cardWidth = Number(options.cardWidth) || 224;
    const singleCardWidth = Number(options.singleCardWidth) || 280;
    const cardHeight = Number(options.cardHeight) || 112;
    const virtualWidth = Number(options.virtualWidth) || 148;
    const virtualHeight = Number(options.virtualHeight) || 48;
    const gapX = Number(options.gapX) || (direction === 'lr' ? 88 : 32);
    const gapY = Number(options.gapY) || (direction === 'lr' ? 28 : 66);

    const rawNodes = Array.isArray(mindmap?.nodes) ? mindmap.nodes : [];
    const rawMap = new Map(rawNodes.map(n => [String(n.id), { ...n, id: String(n.id) }]));
    const hideDeleted = Boolean(options.hideDeleted);

    const isHiddenNode = (n) => hideDeleted && (n.isDeleted || n.kind === 'deleted' || n.kind === 'truncated');
    const visibleMap = new Map();
    for (const [id, n] of rawMap.entries()) {
        if (!isHiddenNode(n)) visibleMap.set(id, n);
    }

    if (visibleMap.size === 0) {
        return {
            direction,
            isSingleLinear: false,
            virtualRoot: null,
            nodes: [],
            edges: [],
            outDegreeMap: new Map(),
            width: 0,
            height: 0,
        };
    }

    // 重建父子关系（若中间父节点被隐藏则向可见祖先安全桥接）
    const findVisibleParentId = (startParentId, selfId) => {
        let cur = startParentId ? String(startParentId) : null;
        const guard = new Set([selfId]);
        while (cur && !guard.has(cur)) {
            guard.add(cur);
            if (visibleMap.has(cur)) return cur;
            cur = rawMap.get(cur)?.parentId ? String(rawMap.get(cur).parentId) : null;
        }
        return null;
    };

    const effectiveParent = new Map();
    const childrenMap = new Map();
    for (const node of visibleMap.values()) {
        const pid = findVisibleParentId(node.parentId, node.id);
        effectiveParent.set(node.id, pid);
        if (pid) {
            if (!childrenMap.has(pid)) childrenMap.set(pid, []);
            childrenMap.get(pid).push(node);
        }
    }

    const rootOrder = Array.isArray(mindmap?.roots) ? mindmap.roots.map(String) : [];
    const topRoots = [...visibleMap.values()]
        .filter(n => !effectiveParent.get(n.id))
        .sort((a, b) => {
            const ia = rootOrder.indexOf(a.id);
            const ib = rootOrder.indexOf(b.id);
            if (ia !== -1 && ib !== -1) return ia - ib;
            if (ia !== -1) return -1;
            if (ib !== -1) return 1;
            return compareNodes(a, b);
        });

    for (const list of childrenMap.values()) {
        list.sort(compareNodes);
    }

    const isSingleLinear = visibleMap.size === 1 && topRoots.length === 1;
    let virtualRoot = null;
    let layoutRootIds = topRoots.map(r => r.id);

    if (topRoots.length > 1) {
        virtualRoot = {
            id: '__virtual_root__',
            isVirtual: true,
            kind: 'shared',
            label: String(options.rootTitle || 'Story'),
            width: virtualWidth,
            height: virtualHeight,
            depth: 0,
        };
        visibleMap.set(virtualRoot.id, virtualRoot);
        childrenMap.set(virtualRoot.id, topRoots);
        for (const r of topRoots) {
            effectiveParent.set(r.id, virtualRoot.id);
        }
        layoutRootIds = [virtualRoot.id];
    }

    // 确定每个节点的宽/高与树深度
    const depthOf = new Map();
    const sizeOf = new Map();
    const maxPrimaryAtDepth = new Map();

    const measureDepth = (id, depth, visited) => {
        if (visited.has(id)) return;
        visited.add(id);
        const n = visibleMap.get(id);
        if (!n) return;
        depthOf.set(id, depth);
        const w = n.isVirtual ? virtualWidth : (isSingleLinear ? singleCardWidth : cardWidth);
        const h = n.isVirtual ? virtualHeight : cardHeight;
        sizeOf.set(id, { width: w, height: h });

        const primarySize = direction === 'lr' ? w : h;
        maxPrimaryAtDepth.set(depth, Math.max(maxPrimaryAtDepth.get(depth) || 0, primarySize));

        for (const child of (childrenMap.get(id) || [])) {
            measureDepth(child.id, depth + 1, visited);
        }
    };

    const depthVisited = new Set();
    for (const rid of layoutRootIds) {
        measureDepth(rid, 0, depthVisited);
    }

    // 按深度累计主轴坐标
    const maxDepth = Math.max(0, ...depthOf.values());
    const depthOffset = new Map();
    let primaryCursor = padding;
    const primaryGap = direction === 'lr' ? gapX : gapY;
    for (let d = 0; d <= maxDepth; d++) {
        depthOffset.set(d, primaryCursor);
        primaryCursor += (maxPrimaryAtDepth.get(d) || 0) + primaryGap;
    }

    // 后序分配次轴坐标（保证任何两个分支区间严格不相交）
    const secondaryCenter = new Map();
    const secondaryGap = direction === 'lr' ? gapY : gapX;
    let secondaryCursor = padding;
    const posVisited = new Set();

    const assignSecondary = (id) => {
        if (posVisited.has(id)) return secondaryCenter.get(id) ?? padding;
        posVisited.add(id);

        const dims = sizeOf.get(id) || { width: cardWidth, height: cardHeight };
        const secondarySize = direction === 'lr' ? dims.height : dims.width;
        const children = (childrenMap.get(id) || []).filter(ch => !posVisited.has(ch.id));

        if (children.length === 0) {
            const center = secondaryCursor + secondarySize / 2;
            secondaryCursor += secondarySize + secondaryGap;
            secondaryCenter.set(id, center);
            return center;
        }

        const childCenters = children.map(ch => assignSecondary(ch.id));
        const first = childCenters[0];
        const last = childCenters[childCenters.length - 1];
        const mid = (first + last) / 2;
        secondaryCenter.set(id, mid);
        return mid;
    };

    for (const rid of layoutRootIds) {
        assignSecondary(rid);
    }

    // 生成最终节点坐标并计算包围盒
    const placedMap = new Map();
    const placedNodes = [];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = 0;
    let maxY = 0;

    for (const [id, node] of visibleMap.entries()) {
        if (!depthOf.has(id)) continue;
        const depth = depthOf.get(id);
        const dims = sizeOf.get(id);
        const center = secondaryCenter.get(id) ?? padding;

        const x = direction === 'lr'
            ? depthOffset.get(depth)
            : center - dims.width / 2;
        const y = direction === 'lr'
            ? center - dims.height / 2
            : depthOffset.get(depth);

        const placed = {
            ...node,
            parentId: effectiveParent.get(id) ?? null,
            depth,
            x: Math.round(x),
            y: Math.round(y),
            width: dims.width,
            height: dims.height,
        };
        placedMap.set(id, placed);
        if (placed.isVirtual) {
            virtualRoot = placed;
        } else {
            placedNodes.push(placed);
        }
        minX = Math.min(minX, placed.x);
        minY = Math.min(minY, placed.y);
        maxX = Math.max(maxX, placed.x + placed.width);
        maxY = Math.max(maxY, placed.y + placed.height);
    }

    // 确保所有坐标 >= padding（防止节点中心对齐后出现小于 padding 的偏移）
    const shiftX = minX < padding ? padding - minX : 0;
    const shiftY = minY < padding ? padding - minY : 0;
    if (shiftX !== 0 || shiftY !== 0) {
        for (const n of placedMap.values()) {
            n.x += shiftX;
            n.y += shiftY;
        }
        maxX += shiftX;
        maxY += shiftY;
    }

    // 统计真实出度，生成平滑 SVG 三次贝塞尔连线
    const rawEdgeMap = new Map();
    if (Array.isArray(mindmap?.edges)) {
        for (const e of mindmap.edges) {
            rawEdgeMap.set(`${e.source}->${e.target}`, e);
        }
    }

    const outDegreeMap = new Map();
    for (const n of placedMap.values()) {
        if (n.parentId && placedMap.has(n.parentId)) {
            outDegreeMap.set(n.parentId, (outDegreeMap.get(n.parentId) || 0) + 1);
        }
    }

    const laidOutEdges = [];
    for (const dst of placedMap.values()) {
        if (!dst.parentId) continue;
        const src = placedMap.get(dst.parentId);
        if (!src) continue;

        const rawEdge = rawEdgeMap.get(`${src.id}->${dst.id}`);
        const outDegree = outDegreeMap.get(src.id) || 0;
        const forkFloor = dst.forkFloor ?? rawEdge?.forkFloor ?? (src.isVirtual ? dst.startFloor : null);

        let x1;
        let y1;
        let x2;
        let y2;
        let cx1;
        let cy1;
        let cx2;
        let cy2;

        if (direction === 'lr') {
            x1 = src.x + src.width;
            y1 = src.y + src.height / 2;
            x2 = dst.x;
            y2 = dst.y + dst.height / 2;
            const midX = (x1 + x2) / 2;
            cx1 = midX;
            cy1 = y1;
            cx2 = midX;
            cy2 = y2;
        } else {
            x1 = src.x + src.width / 2;
            y1 = src.y + src.height;
            x2 = dst.x + dst.width / 2;
            y2 = dst.y;
            const midY = (y1 + y2) / 2;
            cx1 = x1;
            cy1 = midY;
            cx2 = x2;
            cy2 = midY;
        }

        const labelX = Math.round(evalCubicPoint(x1, cx1, cx2, x2, 0.68));
        const labelY = Math.round(evalCubicPoint(y1, cy1, cy2, y2, 0.68));

        laidOutEdges.push({
            id: rawEdge?.id || `edge_${src.id}_${dst.id}`,
            source: src.id,
            target: dst.id,
            kind: dst.kind || rawEdge?.kind || 'main',
            forkFloor,
            showForkLabel: !src.isVirtual && outDegree > 1 && forkFloor !== null && forkFloor !== undefined,
            isForkEdge: outDegree > 1,
            path: `M ${x1} ${y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}`,
            labelX,
            labelY,
        });
    }

    return {
        direction,
        isSingleLinear,
        virtualRoot,
        nodes: placedNodes,
        edges: laidOutEdges,
        outDegreeMap,
        width: Math.max(400, Math.round(maxX + padding)),
        height: Math.max(260, Math.round(maxY + padding)),
    };
}
