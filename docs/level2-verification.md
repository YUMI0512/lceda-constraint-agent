# 第 2 关复测记录

以下记录来自真实的嘉立创 EDA CLI 会话和 Codex CLI 助教。测试在两个阶段分别打开三份原始工程，并在各自的练习副本中保存 J1 朝向和 `LED_A` 连接的修正。

- [配置化前后的逐字段对照](../outputs/level2-config-verification/comparison.json)
- [改动前的 CLI 原始输出](../outputs/level2-config-verification/before/)
- [改动后的 CLI 原始输出](../outputs/level2-config-verification/after/)
- [迁移目录后的网页复检记录](../outputs/level2-config-verification/web.json)

`original.grade.json` 保存 EDA 的原始返回，包括各评分项与证据。练习副本里的 `same-session.json` 记录两次检查使用同一 EDA 会话以及保存前后的得分，`*.tutor-level-*.json` 保存对应层数的提示。对照逐字段比较评分返回的 `value`，助教提示进行逐字比较。运行时间和模型用量保留在原始输出中。

复测命令见[项目 README](../README.md#cli-复测)。手动验证修正时请使用练习副本，保持同一 EDA 会话。在 J1 板上将插口转向左侧板边并恢复走线。在漏线板上补接 `R1.2` 与 `D1.1` 之间的 `LED_A`。按 `Ctrl+S` 保存，再执行相同的检查命令。
