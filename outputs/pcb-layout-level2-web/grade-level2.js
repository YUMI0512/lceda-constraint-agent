// Set by install-levels.py. The EDA invoke sandbox does not expose the script path.
const levelsDirectory = "C:/Users/Zhangyumi/Documents/Codex/2026-12-10/https-mp-weixin-qq-com-s/outputs/pcb-layout-level2-web/levels"; // installed levels directory

async function loadLevel(projectName) {
    const repair = '请在仓库根目录运行 python -B ./outputs/pcb-layout-level2-web/install-levels.py，再重试。';
    if (!levelsDirectory) throw new Error(`尚未绑定关卡配置目录。${repair}`);
    let entries;
    try {
        entries = await eda.sys_FileSystem.listFilesOfFileSystem(levelsDirectory);
    } catch (error) {
        throw new Error(`无法读取关卡配置目录：${error.message || String(error)}。${repair}`);
    }
    if (!Array.isArray(entries)) throw new Error(`无法读取关卡配置目录。${repair}`);
    const levels = [];
    for (const entry of entries) {
        const name = entry.fileName ?? entry.name;
        if (entry.isDirectory || !name?.endsWith('.json')) continue;
        let text;
        try {
            const file = await eda.sys_FileSystem.readFileFromFileSystem(entry.fullPath);
            text = await file.text();
        } catch (error) {
            throw new Error(`无法读取关卡配置 ${name}：${error.message || String(error)}。${repair}`);
        }
        levels.push(JSON.parse(text));
    }
    const matches = levels.filter(level => level.projects.some(item => item.name === projectName) ||
        (projectName && level.copyNamePattern && new RegExp(level.copyNamePattern).test(projectName)));
    if (matches.length > 1) throw new Error('工程匹配了多份关卡配置。');
    const level = matches[0] ?? levels.find(item => item.default);
    if (!level) throw new Error(`找不到适用的关卡配置，请确认 levels/ 下有 JSON 文件。${repair}`);
    return level;
}

function signature(value) {
    const stable = JSON.stringify(value, (_key, item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
        return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
    });
    let hash = 2166136261;
    for (let index = 0; index < stable.length; index++) {
        hash = Math.imul(hash ^ stable.charCodeAt(index), 16777619);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

function regionCheck(rule, {byRef}) {
    const {regionMil, toleranceMil} = rule.parameters;
    const part = byRef.get(rule.target);
    const x = part.getState_X();
    const y = part.getState_Y();
    const passed = x >= regionMil.minX - toleranceMil && x <= regionMil.maxX + toleranceMil &&
        y >= regionMil.minY - toleranceMil && y <= regionMil.maxY + toleranceMil;
    return {passed, anchorMil: {x, y}, requiredRegionMil: regionMil};
}

function orientationCheck(rule, {byRef}) {
    const {degrees, toleranceDegrees, roundDigits} = rule.parameters;
    const rotationRaw = byRef.get(rule.target).getState_Rotation();
    if (!Number.isFinite(rotationRaw)) return {pending: 'missingRotation', values: {ref: rule.target}};
    const positive = (rotationRaw % 360 + 360) % 360;
    const rotation = Number(positive.toFixed(roundDigits)) % 360;
    const difference = Math.abs(rotation - degrees);
    const passed = Math.min(difference, 360 - difference) <= toleranceDegrees;
    return {passed, rotationRaw, rotation, expectedDegrees: degrees};
}

function networkCheck(rule, {ratlines, padReferences}) {
    if (rule.parameters.scoring !== 'per_connected_network') {
        throw new Error(`不支持的网络计分方式：${rule.parameters.scoring}`);
    }
    let points = 0;
    const networks = rule.target.map(({net, endpoints, points: netPoints}) => {
        const openConnections = ratlines.items.filter(line => line.net === net).map(line => ({
            from: padReferences.get(line.startId) ?? null,
            to: padReferences.get(line.endId) ?? null,
            fromMil: line.start,
            toMil: line.end,
        }));
        const connected = openConnections.length === 0;
        if (connected) points += netPoints;
        return {net, endpoints, connected, openConnections};
    });
    return {passed: networks.every(item => item.connected), points, networks};
}

function drcCheck(rule, {groups}) {
    if (rule.parameters.scoring !== 'all_or_nothing') {
        throw new Error(`不支持的 DRC 计分方式：${rule.parameters.scoring}`);
    }
    const checked = Object.fromEntries(rule.target.map(name => [name, groups.get(name)]));
    const passed = Object.values(checked).every(count => count === rule.parameters.requiredCountPerCategory);
    return {passed, groups: checked};
}

function shiftRegion(rect, dx, dy) {
    return {
        minX: rect.minX + dx, maxX: rect.maxX + dx,
        minY: rect.minY + dy, maxY: rect.maxY + dy,
    };
}

function isCopperLayer(layer) {
    return Number.isInteger(layer) && (layer === 1 || layer === 2 || (layer >= 15 && layer <= 46));
}

async function exclusionCheck(rule, {byRef}) {
    const {canvasRectMil, authoredOriginMil, primitiveTypes, copperLayers, toleranceMil} = rule.parameters;
    const {minX, maxX, minY, maxY} = canvasRectMil;
    const {x, y} = authoredOriginMil;
    if (![minX, maxX, minY, maxY, x, y, toleranceMil].every(Number.isFinite) ||
        minX >= maxX || minY >= maxY || toleranceMil < 0 ||
        !Array.isArray(primitiveTypes) || !primitiveTypes.length ||
        primitiveTypes.some(type => !['Component', 'Line', 'Via'].includes(type)) ||
        (primitiveTypes.includes('Line') &&
            (!Array.isArray(copperLayers) || !copperLayers.length || !copperLayers.every(isCopperLayer)))) {
        throw new Error(`禁布区配置无效：${rule.target}`);
    }
    const dataMil = shiftRegion(canvasRectMil, x, y);
    try {
        const document = eda.pcb_Document;
        const {offsetX, offsetY} = await document.getCanvasOrigin();
        if (![offsetX, offsetY].every(Number.isFinite)) throw new Error('未读取到画布原点。');
        const region = {id: rule.target, dataMil, canvasMil: shiftRegion(dataMil, -offsetX, -offsetY), toleranceMil};
        const items = await document.getPrimitivesInRegion(
            dataMil.minX - toleranceMil, dataMil.maxX + toleranceMil,
            dataMil.maxY + toleranceMil, dataMil.minY - toleranceMil, false,
        );
        const violations = [];
        const point = (x, y) => {
            if (![x, y].every(Number.isFinite)) throw new Error('图元坐标不完整。');
            return {dataMil: {x, y}, canvasMil: {x: x - offsetX, y: y - offsetY}};
        };
        for (const item of items) {
            const primitiveType = item.getState_PrimitiveType();
            if (!primitiveTypes.includes(primitiveType)) continue;
            const primitiveId = item.getState_PrimitiveId();
            if (!primitiveId) throw new Error('图元 ID 不完整。');
            if (primitiveType === 'Line') {
                const layer = item.getState_Layer();
                if (!copperLayers.includes(layer)) continue;
                violations.push({primitiveType, primitiveId, regionId: rule.target, layer,
                    net: item.getState_Net(), lineWidthMil: item.getState_LineWidth(),
                    start: point(item.getState_StartX(), item.getState_StartY()),
                    end: point(item.getState_EndX(), item.getState_EndY())});
            } else if (primitiveType === 'Component') {
                const reference = item.getState_Designator();
                // The region wrapper reports component anchors at 1/10 scale in EDA 4.1.128.
                const part = byRef.get(reference);
                if (part?.getState_PrimitiveId() !== primitiveId) throw new Error('禁布区器件与 PCB 清单不一致。');
                violations.push({primitiveType, primitiveId, regionId: rule.target,
                    reference, position: point(part.getState_X(), part.getState_Y())});
            } else {
                violations.push({primitiveType, primitiveId, regionId: rule.target,
                    position: point(item.getState_X(), item.getState_Y())});
            }
        }
        violations.sort((left, right) => left.primitiveId.localeCompare(right.primitiveId));
        return {passed: violations.length === 0, region, violations};
    } catch (error) {
        return {pending: 'regionIncomplete', values: {detail: error.message || String(error)}};
    }
}

function dfmPoint(x, y) {
    if (![x, y].every(Number.isFinite)) throw new Error('铜图元坐标不完整。');
    return {x, y};
}

function location(point, {offsetX, offsetY}) {
    return {dataMil: point, canvasMil: {x: point.x - offsetX, y: point.y - offsetY}};
}

function lineGeometry(line) {
    const start = dfmPoint(line.getState_StartX(), line.getState_StartY());
    const end = dfmPoint(line.getState_EndX(), line.getState_EndY());
    const width = line.getState_LineWidth();
    if (!Number.isFinite(width) || width <= 0) throw new Error('无法读取有效的走线宽度。');
    return {points: [start, end], width, radius: width / 2};
}

function straightPath(source, scale = 1) {
    if (!Array.isArray(source)) throw new Error('缺少线性多边形路径。');
    const points = [];
    for (let i = 0; i < source.length;) {
        if (source[i] === 'L') i++;
        const point = dfmPoint(source[i], source[i + 1]);
        points.push({x: point.x * scale, y: point.y * scale});
        i += 2;
    }
    if (points.length < 3) throw new Error('线性多边形顶点不足。');
    return points;
}

function outlineEdges(source) {
    const points = straightPath(source);
    const last = points.pop();
    if (points.length < 3 || last.x !== points[0].x || last.y !== points[0].y ||
        new Set(points.map(point => `${point.x},${point.y}`)).size !== points.length) {
        throw new Error('板框必须是单一闭合轮廓。');
    }
    const pairs = points.map((point, index) => [point, points[(index + 1) % points.length]]);
    const area = pairs.reduce((sum, [a, b]) => sum + a.x * b.y - a.y * b.x, 0);
    if (!area) throw new Error('板框面积为零。');
    return pairs.map(([start, end]) => {
        const dx = end.x - start.x;
        const dy = end.y - start.y;
        const length = Math.hypot(dx, dy);
        const nx = -Math.sign(area) * dy / length;
        const ny = Math.sign(area) * dx / length;
        if (points.some(point => (point.x - start.x) * nx + (point.y - start.y) * ny < -1e-8)) {
            throw new Error('当前板边检查需要凸多边形板框。');
        }
        return {start, end, nx, ny};
    });
}

function padGeometry(pad) {
    const [shape, width, height, corner = 0] = pad.getState_Pad();
    const rotation = pad.getState_Rotation();
    if (!['RECT', 'ELLIPSE'].includes(shape) || corner !== 0 ||
        ![width, height, rotation].every(Number.isFinite) || width <= 0 || height <= 0 ||
        pad.getState_SpecialPad()?.length || (pad.getState_Hole() && !pad.getState_Metallization())) {
        throw new Error(`焊盘 ${pad.getState_PrimitiveId()} 的铜形状尚不支持。`);
    }
    return {
        points: [dfmPoint(pad.getState_X(), pad.getState_Y())],
        padShape: {kind: shape, rx: width / 2, ry: height / 2, angle: rotation * Math.PI / 180},
    };
}

async function pourGeometry(pour) {
    const region = await pour.getCopperRegion();
    if (region?.primitiveType !== 'Poured' || !Array.isArray(region.pourFills)) {
        throw new Error(`铺铜 ${pour.getState_PrimitiveId()} 缺少已重建的实际铜几何。`);
    }
    const points = [];
    for (const fill of region.pourFills) {
        if (fill.fill !== true || fill.lineWidth !== 0 || !Array.isArray(fill.path?.complexPolygon)) {
            throw new Error(`铺铜 ${pour.getState_PrimitiveId()} 的填充形状尚不支持。`);
        }
        // Poured paths use 10 mil per unit, unlike the source outline and primitive getters.
        points.push(...fill.path.complexPolygon.flatMap(path => straightPath(path, 10)));
    }
    return {points};
}

function copperExtent(geometry, {nx, ny}) {
    if (geometry.padShape) {
        const {kind, rx, ry, angle} = geometry.padShape;
        const x = rx * (nx * Math.cos(angle) + ny * Math.sin(angle));
        const y = ry * (-nx * Math.sin(angle) + ny * Math.cos(angle));
        return kind === 'RECT' ? Math.abs(x) + Math.abs(y) : Math.hypot(x, y);
    }
    return geometry.radius ?? 0;
}

async function dfmCheck(rule, {outlineSource, padReferences}) {
    const {thresholdMil, toleranceMil, primitiveTypes, copperLayers, allowEdgeContact} = rule.parameters;
    const widthCheck = rule.type === 'min_trace_width';
    const readers = {
        Line: () => eda.pcb_PrimitiveLine.getAll(),
        Pad: () => eda.pcb_PrimitivePad.getAll(),
        Via: () => eda.pcb_PrimitiveVia.getAll(),
        Pour: () => eda.pcb_PrimitivePour.getAll(),
    };
    if (![thresholdMil, toleranceMil].every(Number.isFinite) || thresholdMil < toleranceMil || toleranceMil < 0 ||
        !Array.isArray(primitiveTypes) || !primitiveTypes.length || new Set(primitiveTypes).size !== primitiveTypes.length ||
        primitiveTypes.some(type => !Object.hasOwn(readers, type) || (widthCheck && type !== 'Line')) ||
        !Array.isArray(copperLayers) || !copperLayers.length || !copperLayers.every(isCopperLayer) ||
        (!widthCheck && typeof allowEdgeContact !== 'boolean')) {
        throw new Error(`DFM 参数无效：${rule.id}`);
    }
    try {
        const origin = await eda.pcb_Document.getCanvasOrigin();
        if (![origin?.offsetX, origin?.offsetY].every(Number.isFinite)) throw new Error('画布原点不完整。');
        const edges = widthCheck ? [] : outlineEdges(outlineSource);
        const violations = [];
        const inspected = Object.fromEntries(primitiveTypes.map(type => [type, 0]));
        let minimum = Infinity;
        for (const type of primitiveTypes) {
            const items = await readers[type]();
            for (const item of items) {
                const primitiveType = item.getState_PrimitiveType();
                if (primitiveType !== type) throw new Error(`铜图元类型不完整：${type}`);
                const layer = item.getState_Layer?.() ?? null;
                if (type !== 'Via' && !(type === 'Pad' && layer === 12) && !copperLayers.includes(layer)) continue;
                const primitiveId = item.getState_PrimitiveId();
                if (!primitiveId) throw new Error('铜图元缺少 ID。');
                let geometry;
                if (type === 'Line') geometry = lineGeometry(item);
                else if (type === 'Pad') geometry = padGeometry(item);
                else if (type === 'Pour') geometry = await pourGeometry(item);
                else {
                    const diameter = item.getState_Diameter();
                    if (!Number.isFinite(diameter) || diameter <= 0) throw new Error('过孔外径无效。');
                    geometry = {points: [dfmPoint(item.getState_X(), item.getState_Y())], radius: diameter / 2};
                }
                if (!geometry.points.length) continue;
                inspected[type]++;
                let measured = widthCheck ? geometry.width : Infinity;
                let witness = geometry.points[0];
                let nearestEdge = null;
                for (const edge of edges) {
                    const extent = copperExtent(geometry, edge);
                    for (const point of geometry.points) {
                        const distance = (point.x - edge.start.x) * edge.nx + (point.y - edge.start.y) * edge.ny - extent;
                        if (distance < measured) {
                            measured = distance;
                            witness = point;
                            nearestEdge = {start: edge.start, end: edge.end};
                        }
                    }
                }
                minimum = Math.min(minimum, measured);
                const violates = measured < thresholdMil - toleranceMil ||
                    (!widthCheck && (measured < 0 || (!allowEdgeContact && measured === 0)));
                if (!violates) continue;
                const reference = padReferences.get(primitiveId);
                violations.push({
                    primitiveType, primitiveId, ...(reference ? {reference} : {}), layer, net: item.getState_Net(),
                    measuredMil: Number(measured.toFixed(6)), thresholdMil, position: location(witness, origin),
                    ...(type === 'Line' ? {start: location(geometry.points[0], origin), end: location(geometry.points[1], origin)} : {}),
                    ...(nearestEdge ? {nearestEdge} : {}),
                });
            }
        }
        violations.sort((a, b) => a.measuredMil - b.measuredMil || a.primitiveId.localeCompare(b.primitiveId));
        return {passed: violations.length === 0, violations, thresholdMil, toleranceMil, inspected,
            minimumMeasuredMil: Number.isFinite(minimum) ? Number(minimum.toFixed(6)) : null};
    } catch (error) {
        return {pending: 'dfmIncomplete', values: {detail: error.message || String(error)}};
    }
}

const checkers = {
    component_region: regionCheck,
    component_orientation: orientationCheck,
    network_connectivity: networkCheck,
    drc_categories_clear: drcCheck,
    region_exclusion: exclusionCheck,
    min_trace_width: dfmCheck,
    copper_to_board_edge: dfmCheck,
};

let project = await eda.dmt_Project.getCurrentProjectInfo();
for (let attempt = 0; !project?.data?.some(item => item.pcb?.uuid) && attempt < 30; attempt++) {
    await new Promise((resolve, reject) => {
        if (!eda.sys_Timer.setTimeoutTimer(`grade-level2-${Date.now()}-${attempt}`, 400, resolve)) {
            reject(new Error('无法等待练习工程打开'));
        }
    });
    project = await eda.dmt_Project.getCurrentProjectInfo();
}
const boards = project?.data?.filter(item => item.pcb?.uuid) || [];
const pcb = boards[0]?.pcb;
const context = {project: project?.friendlyName ?? null, pcb: pcb?.name ?? null};
const level = await loadLevel(context.project);
const {template, rules, maximum, edaChecks} = level;
if (level.passing !== 'all_rules' || rules.reduce((sum, rule) => sum + rule.points, 0) !== maximum) {
    throw new Error('关卡总分或通关条件配置无效。');
}
const pending = (key, values = {}) => ({
    ...context, status: 'pending', total: null, maximum,
    reason: level.pending[key].replace(/\{(\w+)\}/g, (_match, name) => values[name]),
});
if (boards.length !== level.pcb.count || pcb?.name !== level.pcb.name) return pending('wrongPcb');
if (level.pcb.requireActive && (await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid !== pcb.uuid) {
    return pending('wrongPcb');
}

const tab = await eda.dmt_EditorControl.openDocument(pcb.uuid);
if (!tab || !(await eda.dmt_EditorControl.waitForDocumentReady(tab))) return pending('pcbNotReady');

let outlineSource;
try {
    const outline = await eda.pcb_PrimitivePolyline.getAll(undefined, template.outline.layer);
    if (outline.length === 1) outlineSource = outline[0].getState_Polygon().getSource();
} catch (error) {
    if (!level.pending.dfmIncomplete) throw error;
    return pending('dfmIncomplete', {detail: error.message || String(error)});
}
if (JSON.stringify(outlineSource) !== JSON.stringify(template.outline.source)) {
    return pending('outlineChanged');
}
const currentRules = await eda.pcb_Drc.getCurrentRuleConfiguration();
if (currentRules?.name !== template.drcProfile.name || !currentRules.config ||
    signature(currentRules.config) !== template.drcProfile.signature) {
    return pending('drcProfileChanged');
}

const components = await eda.pcb_PrimitiveComponent.getAll();
const byRef = new Map(components.map(component => [component.getState_Designator(), component]));
const specs = Object.entries(template.components);
if (components.length !== specs.length || byRef.size !== specs.length) return pending('componentCountChanged');

const padReferences = new Map();
for (const [ref, spec] of specs) {
    const component = byRef.get(ref);
    if (!component || component.getState_SupplierId() !== spec.part || component.getState_Footprint()?.name !== spec.footprint) {
        return pending('componentChanged', {ref});
    }
    const pads = await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(component.getState_PrimitiveId());
    const expectedCount = Object.keys(spec.pads).length;
    if (pads.length !== expectedCount || new Set(pads.map(pad => pad.getState_PadNumber())).size !== expectedCount) {
        return pending('pinsChanged', {ref});
    }
    for (const pad of pads) {
        const number = pad.getState_PadNumber();
        if (!Object.hasOwn(spec.pads, number) || spec.pads[number] !== pad.getState_Net()) {
            return pending('padNetChanged', {ref, number});
        }
        padReferences.set(pad.getState_PrimitiveId(), `${ref}.${number}`);
    }
}

let drc;
try {
    drc = await eda.pcb_Drc.checkDetailed({includeGroups: true});
} catch (error) {
    return pending('drcInterrupted', {detail: error.message || String(error)});
}
const groups = new Map(drc?.groups?.map(group => [group.name, group.count]));
const drcTargets = rules.filter(rule => rule.type === 'drc_categories_clear').flatMap(rule => rule.target);
const requiredGroups = [...drcTargets, edaChecks.netlistGroup, edaChecks.connectionGroup];
if (!edaChecks.drcStates.includes(drc?.state) || drc.failedItems !== 0 ||
    requiredGroups.some(name => !Number.isInteger(groups.get(name)))) {
    return pending('drcIncomplete');
}
if (groups.get(edaChecks.netlistGroup) !== 0) return pending('netlistChanged');

let ratlines;
const networkRules = rules.filter(rule => rule.type === 'network_connectivity');
if (networkRules.length) {
    ratlines = await eda.pcb_Document.getRatlines();
    const configuredNets = networkRules.flatMap(rule => rule.target.map(item => item.net));
    if (!Array.isArray(ratlines?.items) || ratlines.hasMore ||
        (Number.isInteger(ratlines.total) && ratlines.total !== ratlines.items.length) ||
        ratlines.items.some(line => !configuredNets.includes(line.net)) ||
        Boolean(ratlines.items.length) !== Boolean(groups.get(edaChecks.connectionGroup))) {
        return pending('ratlinesIncomplete');
    }
}

const checks = [];
const openNetworks = [];
const deducted = new Map();
for (const rule of rules) {
    if (!Object.hasOwn(checkers, rule.type)) throw new Error(`不支持的评分规则类型：${rule.type}`);
    const result = await checkers[rule.type](rule, {byRef, ratlines, padReferences, groups, outlineSource});
    if (result.pending) return pending(result.pending, result.values);
    const evidence = Object.fromEntries(rule.evidence.map(name => [name, result[name]]));
    let points = result.points ?? (result.passed ? rule.points : 0);
    let deductionWaived = false;
    if (!result.passed && rule.deductionGroup) {
        const ids = result.violations.map(item => item.primitiveId);
        const chargedIds = deducted.get(rule.deductionGroup) ?? new Set();
        if (ids.length && ids.every(id => chargedIds.has(id))) {
            points = rule.points;
            deductionWaived = true;
        }
        for (const id of ids) chargedIds.add(id);
        deducted.set(rule.deductionGroup, chargedIds);
    }
    checks.push({
        id: rule.id,
        label: rule.label,
        points,
        maximum: rule.points,
        passed: result.passed,
        ...evidence,
        ...(deductionWaived ? {deductionWaived} : {}),
    });
    if (result.networks) {
        openNetworks.push(...result.networks.filter(item => !item.connected).map(item => item.net));
    }
}
return {
    ...context,
    status: checks.every(item => item.passed) ? 'passed' : 'failed',
    total: checks.reduce((sum, item) => sum + item.points, 0),
    maximum,
    openNetworks,
    checks,
    edaDrc: {state: drc.state, totalViolations: drc.totalCount, violations: drc.violations},
};
