let project = await eda.dmt_Project.getCurrentProjectInfo();
for (let attempt = 0; !project?.data?.some(item => item.pcb?.uuid) && attempt < 20; attempt++) {
    await new Promise((resolve, reject) => {
        if (!eda.sys_Timer.setTimeoutTimer(`read-j1-${Date.now()}-${attempt}`, 400, resolve)) {
            reject(new Error('Unable to wait for the project to load.'));
        }
    });
    project = await eda.dmt_Project.getCurrentProjectInfo();
}
const pcb = project?.data?.find(item => item.pcb?.uuid)?.pcb;
if (!pcb) throw new Error('Open a Level 2 project before reading J1.');

const tab = await eda.dmt_EditorControl.openDocument(pcb.uuid);
if (!tab || !(await eda.dmt_EditorControl.waitForDocumentReady(tab))) {
    throw new Error(`PCB ${pcb.name} is not ready.`);
}

const connectors = (await eda.pcb_PrimitiveComponent.getAll())
    .filter(component => component.getState_Designator() === 'J1');
if (connectors.length !== 1) {
    throw new Error(`Expected one J1, found ${connectors.length}.`);
}

const connector = connectors[0];
const rotation = connector.getState_Rotation();
if (!Number.isFinite(rotation)) throw new Error('J1 rotation is unavailable.');

const drc = await eda.pcb_Drc.checkDetailed();
const ratlines = await eda.pcb_Document.getRatlines();
return {
    project: project.friendlyName,
    pcb: pcb.name,
    reference: connector.getState_Designator(),
    rotationDegreesRaw: rotation,
    rotationDegrees: Math.round(((rotation % 360 + 360) % 360) * 1e6) / 1e6 % 360,
    anchor: {x: connector.getState_X(), y: connector.getState_Y()},
    networks: (await eda.pcb_Net.getAllNetsName()).sort(),
    remainingRatlines: ratlines.total ?? (ratlines.hasMore ? null : ratlines.items.length),
    drc: {state: drc.state, violations: drc.totalCount, failedItems: drc.failedItems},
};


