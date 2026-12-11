# 禁布区接口本机探测

在嘉立创 EDA 专业版 4.1.128 半离线桌面端，通过 CLI 打开独立的探测工程。将画布原点设为非零，保存后关闭再打开。以下结论来自[重开后的 CLI 原始结果](keepout-evidence/api-probe.raw.json)，对象通过公开 getter 序列化。

## 区域查询与图元类型

`await eda.pcb_Document.getPrimitivesInRegion(left, right, top, bottom, false)` 返回图元对象数组。用 `getState_PrimitiveType()` 判断类型，用 `getState_PrimitiveId()` 取定位 ID。最后一个参数取 `false` 时，会返回两端都在矩形外、但穿越矩形的走线。取 `true` 时，同一个测试矩形只返回完全框住的过孔。见[官方区域查询签名](https://prodocs.lceda.cn/cn/api/reference/pro-api.pcb_document.getprimitivesinregion.html)。

| 图元 | 本机返回类型 | 实测读取方式与字段 |
| --- | --- | --- |
| 器件 | `Component` | 区域查询返回 J1 的位号和 ID。同一 ID 的区域包装对象给出 `(35, 45)`，类型专用查询给出 `(350, 450)`。判定用区域命中，证据用类型专用查询的锚点。 |
| 直线走线 | `Line` | 区域查询返回顶层铜线，带 `getState_StartX/Y()`、`getState_EndX/Y()`、`getState_LineWidth()` 和层号 1。 |
| 过孔 | `Via` | 区域查询返回过孔，中心数据坐标为 `(615, 325)`。 |
| 丝印文字 | `String` | 类型专用查询读到顶层丝印 `(565, 325)`、层号 3。区域查询在该样本没有返回它。 |
| 板框 | `Polyline` | 用 `pcb_PrimitivePolyline.getAll(undefined, 11)` 读到层号 11 的外框。跨越外框的两个区域查询在本机报「单多边形验证不通过」。 |
| 尺寸标注 | `Dimension` | 区域查询返回真实尺寸标注，类型专用查询还保留毫米标注的坐标集。 |

禁布区检查使用类型白名单，且 `Line` 只允许铜层证据。遇到区域查询错误时返回待复检，保留 EDA 错误信息。验证区域位于板框内。

## 坐标与单位

矩形参数、线宽、偏移、走线端点、过孔中心和类型专用器件查询的锚点均为 **mil**，X 向右、Y 向上。区域查询返回的器件包装对象是例外，其锚点读数为类型专用查询的十分之一。尺寸标注的显示单位可以设为 mm，原始取点坐标仍为 mil。实测 `getCanvasOrigin()` 返回 `{offsetX: 200, offsetY: 150}`，重开后未变。

- 数据坐标 = 画布坐标 + 原点偏移。实测 `convertCanvasOriginToDataOrigin(0, 0)` 返回 `(200, 150)`，`(300, 200)` 返回 `(500, 350)`。
- `convertDataOriginToCanvasOrigin(500, 350)` 返回 `(300, 200)`。将矩形数据坐标 `[500, 650, 350, 250]` 传给区域 API，可查到穿越线和过孔。将对应的画布数值 `[300, 450, 200, 100]` 直接传入，返回空数组。探测中的 Y 参数反序也得到同一结果，检查器统一传入 `top=maxY, bottom=minY`。
- 验证板题面采用建板时的画布坐标，配置记录该题面原点。判定用固定数据坐标，学员临时移动画布原点时，证据另按当前原点换算定位。见[官方原点说明](https://prodocs.lceda.cn/cn/api/reference/pro-api.pcb_document.getcanvasorigin.html)。

## 边界与当前图页

在区域上边界 `Y=350`，中心线正好压边的 `Y=350` 走线被返回。中心线在 `Y=355`、线宽 10 mil 时，只有铜边与区域相切，仍被返回。把查询上边界收至 `349.99`，相切数据消失，压线数据仍因铜宽被返回。探测中一条创建时为 `355.2` 的走线，重开后原始读数为 `355`。使用 **1 mil 向外扩张**，接触扩张边界算违规。验收边界板采用整数坐标。

`dmt_SelectControl.getCurrentDocumentInfo()` 在 PCB 标签页返回 `documentType: 3` 和该 PCB 的 UUID。切换到原理图后，返回 `documentType: 1` 和原理图页 UUID。验证配置以当前图页 UUID 核对目标 PCB。

## DFM：板框、铜图元和线宽

在独立探测工程中用嘉立创 EDA 4.1.128 半离线模式保存、关闭并重开。原始结果见[创建时返回](dfm-evidence/probe-created.json)和[重开后返回](dfm-evidence/probe-reopened.json)。

| 板框读取路径 | 本机结果 |
| --- | --- |
| `PCB_Document` | `getBoardOutline` 和 `getOutline` 均为 `undefined`，`zoomToBoardOutline` 只用于视口。用 `pcb_PrimitivePolyline.getAll(undefined, 11)` 可读到 `Polyline` 与 `getState_Polygon().getSource()`，实测路径为 `[0,0,"L",0,900,1400,900,1400,0,0,0]`。 |
| CLI `doc` 命令族 | `doc api --class-name PCB_Document` 列出了文档接口而未提供板框几何读取入口。`doc format --class-name TPcbPoly` 给出 `layerId`、`path`、`width` 和 `polyType`。虽然工具还描述了 `TPcbBoard`，探测工程实际用 `POLY` 记录板框，`layerId=11`，`polyType="NORMAL"`，`path` 与运行时读取相同。 |
| `getPrimitivesInRegion` 兜底 | 在贴近底边、跨底边和铺铜附近分别调用，均测到「单多边形验证不通过」。区域查询无法作为板框几何的可靠兜底，查不到可用轮廓时进入待复检。 |

板框路径和铜图元位置使用数据坐标。实测 `getCanvasOrigin()` 仍为 `(200, 150)`，`convertCanvasOriginToDataOrigin(0, 0)` 返回 `(200, 150)`。板边距离以图纸上的板框**路径中心**作为成品外缘，板框绘制笔宽 10 mil 不计入铜间距。

| 图元 | 本机可读取的几何 |
| --- | --- |
| 直线走线 `Line` | `pcb_PrimitiveLine.getAll()` 逐段返回 ID、网络、层、起终点和 `getState_LineWidth()`。同网络且端点相连的两段重开后仍为不同 ID、宽度 10 和 12 mil。逐段与阈值比较，保留违规段证据。 |
| 焊盘 `Pad` | `pcb_PrimitivePad.getAll()` 在本机同时返回独立焊盘和封装焊盘。封装专用接口对同一 ID 的类型名为 `ComponentPad`，可关联位号与焊盘号。可取得 `getState_Pad()` 的形状/宽/高、旋转与中心。探测包含独立旋转矩形及实装圆形通孔焊盘。 |
| 过孔 `Via` | `getState_X/Y()` 和 `getState_Diameter()` 给出中心与外径。探测外径 30 mil，按圆形外缘取距离。 |
| 铺铜 `Pour` | `getState_ComplexPolygon().getSource()` 描述铺铜边框。重建后 `getCopperRegion()` 可返回实际 `Poured.pourFills[].path.complexPolygon`。实测边框从 `(970,100)` 起，填充边从约 `(974,104)` 起，原始填充坐标为 `(97.4,10.4)`，即填充路径要乘 10 转成 mil。 |

一条中心线位于 `Y=30`、宽度为 10 mil 的走线，其铜边离 `Y=0` 板框恰为 25 mil。一条 `Y=5`、宽度为 10 mil 的走线与板框相切，本机 DRC 报 `Safe Spacing`，原始 `minDistance: 0`，原生 `clearance: 1.18…` mil。DFM 验证配置单独采用 10/25 mil 阈值和 0.01 mil 浮点容差。实测值等于阈值时通过，差值超过容差才算低于阈值。铜边接触或越出板框始终违规。

CLI 文档原始输出已存档。见[命令行文档](https://prodocs.lceda.cn/cn/api/guide/cli.html)与[区域 API](https://prodocs.lceda.cn/en/api/reference/pro-api.pcb_document.getprimitivesinregion.html)。
