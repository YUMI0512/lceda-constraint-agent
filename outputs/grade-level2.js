// Set by install-levels.py. The EDA invoke sandbox does not expose the script path.
const levelsDirectory = "C:/Users/Zhangyumi/Documents/Codex/2026-12-10/https-mp-weixin-qq-com-s/outputs/pcb-layout-level2-web/levels"; // installed levels directory

async function loadLevel(projectName) {
    if (!levelsDirectory) throw new Error('请先运行 python -B install-levels.py。');
    const entries = await eda.sys_FileSystem.listFilesOfFileSystem(levelsDirectory);
    const levels = [];
    for (const entry of entries) {
        const name = entry.fileName ?? entry.name;
        if (entry.isDirectory || !name?.endsWith('.json')) continue;
        const file = await eda.sys_FileSystem.readFileFromFileSystem(entry.fullPath);
        if (!file) throw new Error(`无法读取关卡配置 ${name}。`);
        levels.push(JSON.parse(await file.text()));
    }
    const matches = levels.filter(level => level.projects.some(item => item.name === projectName) ||
        (projectName && level.copyNamePattern && new RegExp(level.copyNamePattern).test(projectName)));
    if (matches.length > 1) throw new Error('工程匹配了多份关卡配置。');
    const level = matches[0] ?? levels.find(item => item.default);
    if (!level) throw new Error('找不到适用的关卡配置。');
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

const checkers = {
    component_region: regionCheck,
    component_orientation: orientationCheck,
    network_connectivity: networkCheck,
    drc_categories_clear: drcCheck,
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

const tab = await eda.dmt_EditorControl.openDocument(pcb.uuid);
if (!tab || !(await eda.dmt_EditorControl.waitForDocumentReady(tab))) return pending('pcbNotReady');

const outline = await eda.pcb_PrimitivePolyline.getAll(undefined, template.outline.layer);
if (outline.length !== 1 ||
    JSON.stringify(outline[0].getState_Polygon().getSource()) !== JSON.stringify(template.outline.source)) {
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

const ratlines = await eda.pcb_Document.getRatlines();
const configuredNets = rules.filter(rule => rule.type === 'network_connectivity')
    .flatMap(rule => rule.target.map(item => item.net));
if (!Array.isArray(ratlines?.items) || ratlines.hasMore ||
    (Number.isInteger(ratlines.total) && ratlines.total !== ratlines.items.length) ||
    ratlines.items.some(line => !configuredNets.includes(line.net)) ||
    Boolean(ratlines.items.length) !== Boolean(groups.get(edaChecks.connectionGroup))) {
    return pending('ratlinesIncomplete');
}

const checks = [];
const openNetworks = [];
for (const rule of rules) {
    if (!Object.hasOwn(checkers, rule.type)) throw new Error(`不支持的评分规则类型：${rule.type}`);
    const result = checkers[rule.type](rule, {byRef, ratlines, padReferences, groups});
    if (result.pending) return pending(result.pending, result.values);
    const evidence = Object.fromEntries(rule.evidence.map(name => [name, result[name]]));
    checks.push({
        id: rule.id,
        label: rule.label,
        points: result.points ?? (result.passed ? rule.points : 0),
        maximum: rule.points,
        passed: result.passed,
        ...evidence,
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
