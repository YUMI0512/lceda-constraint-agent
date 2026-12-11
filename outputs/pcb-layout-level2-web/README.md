# 第 2 关 · PCB 布局布线练习

CLI 和本地网页共用 [levels/level2.json](levels/level2.json)。评分脚本从当前嘉立创 EDA 工程读取证据，助教根据本次评分生成三层提示。网页打开的是练习副本，保存后可重新检查。

## 启动

需要 Python 3.11、嘉立创 EDA 专业版桌面端（半离线模式，实测 4.1.128）以及已登录的 Codex CLI。解压后在本 README 所在目录打开 PowerShell，运行以下命令。

```powershell
python -B install-levels.py
python -B server.py
```

首次解压或移动目录后，运行一次 `install-levels.py`，给 EDA 评分脚本绑定当前 `levels` 目录的绝对路径。EDA 执行 `--code-file` 时无法获知脚本所在目录。安装写入目录位置，JSON 内容每次评分时重新读取。完整工程包保留上一层的独立 CLI 入口，安装时自动同步这两个文件。

访问 [本地练习页](http://127.0.0.1:8765/)。如果端口被占用，使用 `--port 8767` 并打开对应地址。若没有找到嘉立创 EDA，可加 `--eda '实际路径\lceda-pro.exe'`。提示默认使用 `gpt-6.2-sol`，可通过 `--model` 覆写。服务器仅监听回环地址。停止服务可在启动窗口按 `Ctrl+C`。

## 演示

1. 选择 **J1 朝向练习** 或 **LED_A 布线练习**，点 **在 EDA 打开练习**。服务器会新建一份练习副本，打开 EDA 并开始第一次检查。各次打开的副本保存在 `practice-data` 中。
2. 查看五项评分，依次点击 **看哪里**、**为什么**、**怎么改**。默认样板预期得分分别为 80 和 90。
3. 在同一 EDA 窗口修正 PCB 并按 `Ctrl+S`。J1 朝向板框左侧，角度为 90°，转向后补齐飞线。漏线板则补接 `R1.2` 与 `D1.1` 之间的 `LED_A`。
4. 回网页点 **重新检查**。网页清除上次的提示，先显示新的分项得分，再加载当前提示。全部规则通过时，总分为 100。

## CLI 复测

在完整工程包的根目录（本 README 所在目录的上一级）运行。按需替换 `$eda` 路径。

```powershell
$eda = 'D:\lceda-pro\lceda-pro.exe'
$script = (Resolve-Path './grade-level2.js').Path
$boards = 'layout-level2-correct', 'layout-level2-j1-reversed', 'layout-level2-missing-led-a'
foreach ($name in $boards) {
    $project = (Resolve-Path "./$name/$name.eprj3").Path
    $opened = & $eda open --path $project --headless true | Out-String | ConvertFrom-Json
    if (-not $opened.ok) { throw $opened.error.message }
    try {
        & $eda invoke --session $opened.value.sessionId --code-file $script --timeout 45000 | Out-String
    } finally {
        & $eda session close --session $opened.value.sessionId | Out-String
    }
}
```

```powershell
$project = './layout-level2-missing-led-a/layout-level2-missing-led-a.eprj3'
python -X utf8 ./level2-tutor.py --project $project --level 1 --json
python -X utf8 ./level2-tutor.py --project $project --level 3 --json
# 修正并保存练习副本后，用当前 EDA 会话 ID 复检
python -X utf8 ./level2-tutor.py --session $session --level 3 --json
```

| 工程 | 总分 | J1 位置 | J1 朝向 | D1 位置 | 网络 | DRC | 未通过项 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 正确板 | 100 | 15 | 20 | 15 | 30 | 20 | 无 |
| J1 反向板 | 80 | 15 | 0 | 15 | 30 | 20 | J1 实测 270°，目标 90° |
| 漏线板 | 90 | 15 | 20 | 15 | 20 | 20 | `LED_A` 的 `R1.2` 与 `D1.1` 未接通 |

在同一个 EDA 会话中，反向板转回 90°并恢复布线后应从 80 到 100，漏线板补齐 `LED_A` 后应从 90 到 100。助教会更新为五项检查通过、可以提交本关。反向板重开后原始读数约为 −90°，归一化显示为 270°。

## 配置字段

| 字段 | 用途 |
| --- | --- |
| `id`、`title`、`projects`、`copyNamePattern` | 关卡标识、关联的工程路径及 PCB UUID、用于识别练习副本的工程名模式。按工程名精确匹配或按副本模式匹配，未匹配时使用标为 `default` 的配置。 |
| `pcb`、`template` | 核对 PCB 图页数和图页名、板框图层和轮廓、设计规则签名、器件料号与封装及焊盘网络。 |
| `pending`、`edaChecks` | 待复检原因以及要核对的 EDA DRC 状态、网表和飞线检查分类。 |
| `rules` | 评分顺序、标识、显示名、检查器 `type`、目标 `target`、判定参数 `parameters`、分值和输出证据字段。网络项在目标中声明每条网络的两个焊盘及分值。 |
| `maximum`、`passing` | 总分和通关条件，`all_rules` 要求每一项都通过。 |
| `rules[].hint`、`tutor` | 助教按优先级选失败项，模板使用实际锚点、角度、网络和端点等证据插值。`displayOverrides` 可为指定展开层数保留单独措辞。 |

使用现有检查类型新增一道题，只需在 `levels/` 新增一份 JSON 配置。为已有 EDA 教学工程登记不冲突的工程名、图页及模板数据，填入规则判定、分值、证据字段和提示模板，再用同样的 CLI 命令验证。CLI 会读取新配置，无需重跑安装或修改评分脚本。新题若需要一种当前尚无的约束类型，则需要实现对应检查器。
