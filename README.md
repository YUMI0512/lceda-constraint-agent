#嘉立创EDA AI生态热身赛

# 嘉立创 EDA 工程约束检查 Agent

面向嘉立创 EDA 专业版 `.eprj3` 的自定义工程约束检查与可解释诊断 Agent。评分器从 EDA 会话读取板框、器件锚点、角度、飞线和 DRC 结果，按 JSON 配置判定规则。助教根据实际证据给出「看哪里、为什么、怎么改」三层提示。第 2 关用一块 LED 指示灯板演示约束检查、修正和复检。

## 安装与运行

需要 Python 3.11、嘉立创 EDA 专业版桌面端（半离线模式，实测 4.1.128），以及可用的 Codex CLI 会话来生成助教提示。从仓库根目录在 PowerShell 运行以下命令。

```powershell
python -B ./outputs/pcb-layout-level2-web/install-levels.py
python -B ./outputs/pcb-layout-level2-web/server.py
```

打开 [本地练习页](http://127.0.0.1:8765/)，选择练习板，在 EDA 修改并保存，再点「重新检查」。如需指定 EDA 安装位置，以 `--eda` 参数传入 `lceda-pro.exe` 的完整路径。

首次克隆和移动目录后都要重新运行 `install-levels.py`。EDA 的 `--code-file` 执行环境需要安装脚本先绑定 `levels/` 的绝对路径。

## CLI 复测

从仓库根目录运行。根据本机安装位置设置 `$eda`，再选择对应的工程目录名。

```powershell
$eda = 'D:\lceda-pro\lceda-pro.exe'
$name = 'layout-level2-j1-reversed'
$project = (Resolve-Path "./outputs/$name/$name.eprj3").Path
$grader = (Resolve-Path './outputs/grade-level2.js').Path
$opened = & $eda open --path $project --headless true | Out-String | ConvertFrom-Json
if (-not $opened.ok) { throw $opened.error.message }
try {
    & $eda invoke --session $opened.value.sessionId --code-file $grader --timeout 45000 | Out-String
    python -X utf8 ./outputs/level2-tutor.py --eda $eda --session $opened.value.sessionId --level 3 --json
} finally {
    & $eda session close --session $opened.value.sessionId | Out-String
}
```

角度单读可把上面的 `--code-file` 指向 `outputs/read-j1.js`。助教使用 `--level 1` 时只展示第一层。

| 工程目录 | 应观察到的现象 |
| --- | --- |
| `outputs/layout-level2-correct/` | 五项都通过，100 分，助教提示可以提交本关。 |
| `outputs/layout-level2-j1-reversed/` | J1 归一化角度为 270°，目标为 90°，朝向项扣 20 分，其余项通过。 |
| `outputs/layout-level2-missing-led-a/` | `LED_A` 报告 `R1.2` 到 `D1.1` 未接通，网络项扣 10 分，其余项通过。 |

在各自的练习副本里保存修正并复检，J1 反向板应从 80 分升到 100 分，漏线板应从 90 分升到 100 分。两次提示都应更新为可以提交本关。证据和对照步骤见[第 2 关复测记录说明](docs/level2-verification.md)。

## 关卡配置

第 2 关配置位于 [levels/level2.json](outputs/pcb-layout-level2-web/levels/level2.json)。

| 字段 | 用途 |
| --- | --- |
| `id`、`title`、`projects`、`copyNamePattern`、`default` | 关卡标识、工程关联、副本匹配及默认配置。 |
| `pcb`、`template` | 图页、板框、器件、焊盘网络和设计规则核对。 |
| `edaChecks`、`pending` | EDA 检查状态与待复检提示。 |
| `rules` | 规则顺序、检查器类型、目标、判定参数、分值和证据字段。 |
| `maximum`、`passing` | 满分与通关条件，`all_rules` 要求每项均通过。 |
| `rules[].hint`、`tutor` | 提示优先级和三层诊断模板，模板可插入实测证据。 |

使用已有检查类型和已有 EDA 工程时，新增一道题只需在 `outputs/pcb-layout-level2-web/levels/` 新增一份 JSON 配置。登记唯一的工程名和图页，填写核对项、规则分值及提示模板，然后用原 CLI 命令打开对应工程验证。评分脚本下次运行时会自动加载配置。

## 禁布区检查器

[验证配置](outputs/pcb-layout-level2-web/levels/keepout-demo.json) 和 [四份可编辑验证工程](outputs/keepout-fixtures/) 用来验证 `region_exclusion` 检查器。检查一条规则时，给出命中保留区的器件或走线及其定位坐标。

| 字段 | 用途 |
| --- | --- |
| `target` | 区域标识，用于证据和三级提示。 |
| `parameters.canvasRectMil`、`authoredOriginMil` | 题面画布矩形与编题时的原点偏移。两者相加得到固定数据矩形。 |
| `parameters.primitiveTypes`、`copperLayers` | 图元白名单支持 `Component`、`Line` 和 `Via`。`Line` 还必须在指定铜层。 |
| `parameters.toleranceMil` | 矩形向四边扩张的距离。铜边相切或图元压边算违规。 |
| `points`、`evidence`、`hint` | 规则分值、区域与图元证据字段、三级提示关联。 |
| `pcb.requireActive` | 要求当前标签页是目标 PCB。切到原理图后返回待复检。 |

验证工程的题面范围是画布 X 300–450、Y 120–200 mil。原点偏移为 `(200, 150)` mil，所以 API 查询的数据矩形是 X 500–650、Y 270–350 mil，查询时再向外加 1 mil。证据同时给出数据坐标和按当前画布原点换算的定位坐标。见[本机接口探测](docs/api-probe.md)。

从仓库根目录运行安装脚本，然后在 PowerShell 中打开一份验证板并激活 PCB 标签页。

```powershell
$eda = 'D:\lceda-pro\lceda-pro.exe'
$name = 'keepout-demo-trace'
$path = (Resolve-Path "./outputs/keepout-fixtures/$name/$name.eprj3").Path
$opened = & $eda open --path $path --headless true | Out-String | ConvertFrom-Json
if (-not $opened.ok) { throw $opened.error.message }
$session = $opened.value.sessionId
$activate = @'
let pcb;
for (let attempt = 0; !pcb && attempt < 30; attempt++) {
    const project = await eda.dmt_Project.getCurrentProjectInfo();
    pcb = project?.data?.find(item => item.pcb)?.pcb;
    if (!pcb) await new Promise(resolve => eda.sys_Timer.setTimeoutTimer('keepout-doc-' + attempt, 400, resolve));
}
const tab = pcb && await eda.dmt_EditorControl.openDocument(pcb.uuid);
if (!tab || !(await eda.dmt_EditorControl.waitForDocumentReady(tab))) throw new Error('PCB 未就绪，请重试');
return await eda.dmt_EditorControl.activateDocument(tab);
'@
& $eda invoke --session $session --code $activate | Out-String
$grader = (Resolve-Path './outputs/grade-level2.js').Path
& $eda invoke --session $session --code-file $grader --timeout 45000 | Out-String
python -X utf8 ./outputs/level2-tutor.py --eda $eda --session $session --level 3 --json
& $eda session close --session $session | Out-String
```

正确板应通过。器件板会给出 R1 位号和锚点，走线板会给出走线 ID 和端点，边界板应稳定报告压边。修正请使用可编辑的测试副本，在同一 EDA 会话保存并复检。模型回复不符合结构或已配置的逐字模板时，助教会返回按当前证据填写的模板，CLI 记录「本次提示由模板兜底」。见[原始返回与逐字段对照](docs/keepout-evidence/)。

可用 `python -B -X utf8 tests/test_keepout_tutor.py` 重跑模型回复兜底和模板插值测试。这个测试使用模拟模型回复和已保存的第 2 关分项证据。
