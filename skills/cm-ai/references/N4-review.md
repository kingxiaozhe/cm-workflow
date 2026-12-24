# N4: Review

每个 task 完成后必须执行，按**单个 task 粒度**审查。完整通道与凭证格式见 `../../../runtime/review.md`，入口 handoff 与状态转换见 `../../../runtime/task-gates.md`。N3 的 `check-n4` 未通过时不得开始审查。

进入审查前解析 `reviewer` 角色并记录 `decision`/`phase: route`；角色配置只能描述请求
的审查适配器和模型别名，不能替代本节要求的独立上下文。若 `route_state` 是
`declared-adapter`，如实记录未观察到适配器，仍不得把作者模型或外部专家当作独立审查。
版本 1 不接受 `reviewer.adapter: openai-compatible`：该文本调用不能生成 N4 认可的
独立凭证，配置校验会在调用前拒绝，避免白白消耗 API Token。

开始审查前确认 N3 的 `check-n4` JSON 返回 `inventory: "verified"` 与 `content_bound: true`。这表示 handoff 的
`implementation_sha256` 已按项目根复算，审查结论不仅绑定文件名，也绑定被审文件内容。
`inventory_counts` 分别记录新增、修改、删除；确认 `changed_files` 与基线以来实际清单完全一致。
历史缺基线或无摘要 handoff 只能在明确披露降级时用 `--allow-legacy-unbound` 恢复，并披露 `inventory: "unverified"` 或 `content_bound: false` 的具体缺口，不能作为新任务凭证。

N3 保留开发期 lint 与测试；这些正常检查不构成作者自审前置，也不能作为独立批准凭证。历史 `independent: false` 自审记录继续可审计、不能授权完成。

## 1. 独立审查（强制）

按以下顺序选择一个**新上下文**的审查者。**先看项目声明的 `roles.reviewer.adapter`**（含 `claude-only` 预设）：
声明为 `claude-cli` → 直接用第 3 项，不再尝试 Codex（实跑教训：声明 claude-only 后仍总被派去 Codex 审，因为旧顺序固定先试 Codex）；
声明为 `codex-cli`，或未声明 → 按下列顺序。
本条只约束兼容流程；JS 宿主按 `--review-runtime` 显式选择审查端（声明与实际不符时需人工核对），不在此处自动改选。

1. `codex-subagent`：用当前运行时的 no-history/fresh-context 选项（如 `fork_turns: none`）新建独立 Codex 子代理/线程，只接收任务范围、验收标准、diff 和验证结果
2. `codex-cli`：子代理不可用时，启动隔离的非交互 Codex CLI 审查会话；禁止它修改文件
3. `claude-cli`：按项目声明选中 Claude 时，使用 protected host 的全新 CLI 审查进程，匹配诊断后直接派发；双家声明要求 coder 与 reviewer 不同家，单家使用同家的全新上下文
4. 所选独立通道不可用：保持待审，记录通道失败原因，不进入 N5；`self-degraded` 只作诊断，不能批准完成

通道故障不伪造代码 finding，也不消耗实现审查轮次；有效阻塞 finding 不能靠换
审查者洗掉。`claude-cli` 只有在 protected host 实际启动独立审查进程，并经 V3 登记、回收匹配凭证后，才可写 `independent: true`；声明、诊断或文本自报均不得冒充。这些字段是来源声明；门禁核对声明、材料与执行记录的一致性，不验证审查者身份。真实模型实跑仍待验收。

审查输入只包含**本 task 的 diff**，不得将整个未分类 working tree 当作任务 diff。审查者必须：

- 假设这个 diff 有害，优先寻找**可复现、可达的失败场景**
- 对照 requirements/design/task 验收，检查超范围变更
- 按严重度排序；每条阻断项（P0/P1/P2）必须说明「可达输入/状态 → 错误结果」；纯命名/措辞/文档润色、范围外重构建议或无可达触发路径的理论担忧一律归为 P3（只记录不阻断）
- 已批准规格写明「明确不做」「不在保证范围内」的情况：先去掉这个情况再看，同样的错误结果在受支持路径上仍会出现，就按那条路径定级；否则最多 P3，引用规格原文，不要求为它改代码。含糊措辞不算排除。边界本身不安全或与其他要求矛盾，是要人裁决的规格问题：按实际后果定级、引用原文并给出 blocked（T-002 实跑教训：规格写了外部改目录不保证，审查仍判 P0，五次运行不收敛）
- 第二轮审查里，按规则判断自由文本这类开放输入的任务：验收标准和关联用例都没点名的新写法（换种说法、数字写法、文字或标点），记为以 `Scope question:` 开头的 P3，不阻断；会崩溃、丢数据、有安全问题，或把改动前正确的结果改错的除外。上一轮问题在它引用的输入和验收点名的写法都处理好后关闭。运行照常收尾，收尾时把这些问题列给用户问一次是否纳入范围（Wue 14.ideas-pond 实跑教训：T-004 审了约 16 轮，每个第二轮都挑出一种新写法，每个任务停下等人 4–7 次）
- 仅 cm-ai 的 JS 宿主第二轮审查（审查记账开启、第一轮要求修改、交接里带逐条答复）：第一轮没报告或只报成 P3 的问题，P0/P1 照旧阻断；P2 只有是答复所写的改动或第一轮之后新加入审查范围的文件引入、暴露的才阻断，并写明是哪一处；其余记为以 `Carried over:` 开头的 P3，不阻断，收尾时列给用户问一次。已知限制：返修时改了任务范围内已有的文件、却没在答复里写出来的，这处改动引入的只够 P2 的问题也会记成这种不阻断条目，需要人看；P0、P1 不受影响。手工走 N1–N8 的任务、记账关闭的运行、完成检查失败后的返工、第三次受控审查和用精简提示词的超大审查包都不适用，仍按上面的规则定级；完整边界见 `runtime/review.md`（用户反馈 2026-12-23：第一轮问题修好了，第二轮又在老代码上挑新的小问题，两轮用光后任务卡死）
- 重复代码：改动把改后文件里已有的逻辑又写了一份（功能和行为相同，约 10 行以上，或一整个约 5 行以上的函数、组件），记为 P2，这是「阻断项必须说明可达输入」的唯一例外；必须指出两处位置（已有的和新写的）并说明改成调用或抽取什么，指不出就只算 P3。长得像但行为必须不同的代码、测试数据、生成文件不算。只有改范围外文件才能消除的，记为以 `Scope question:` 开头的 P3。第二轮只追究第一轮已指出、仍未改的重复，本轮新发现的记 P3。其他结构看法（更好的抽象、分层）一律 P3。审查者只看得到审查材料，不得声称仓库别处已有（实跑反馈 2026-12-15：重复堆代码靠文字规范拦不住，改由审查把关）
- 找不到真实问题时明确写「零发现」，不凑数

该 feature 存在 `test-cases.json` 时，把 `taskIds` 命中当前 task 的 logic cases
加入 review package。逐例按 `runtime/test-contract.md` 输出
`SUPPORTED | CONTRADICTED | INSUFFICIENT_EVIDENCE`；`SUPPORTED` 只是静态代码
证据，**不得冒充单测或运行时 PASS**。`CONTRADICTED` 作为有效 finding 处置，
`INSUFFICIENT_EVIDENCE` 转交 N6 的正式命令或运行时验证。

核验类任务（脚手架、依赖、模板配置）也要过独立审查；输入改为关键产物、预期模板与构建/类型检查结果。

## 2. 处置与轮次上限

- 独立审查完成且无阻塞发现 → 本轮写 `verdict: approved`、`independent: true`，交给 N5 机械校验
- 有效发现且当前为第 1 轮 → 写 `verdict: changes_requested`，返回 N3 生成 attempt 2 handoff，再用同一级别的新鲜上下文复审
- 第 2 轮仍有阻塞发现 → 写 `verdict: blocked`，停止并进入人工处置，不得创建 attempt 3
- 误报 → 记录理由后忽略
- 最多 2 轮；偏好分歧若不阻塞，必须明确写 `approved` 并将双方理由写入 LESSONS.md
- 分歧涉及安全、资金或数据正确性 → 暂停等人裁决；只涉及风格/偏好 → 保留当前实现并记录放行

## 3. 审查凭证（强制）

每轮原始结果立即写入：

`{SPECS_DIR}/.reviews/{feature}-{task}-r{轮次}.md`

显式重跑会先把旧运行同名 handoff／回执按 SHA-256 归档到 `.reviews/.superseded/`，再让新 runId 使用这些原文件名。审查时只消费当前运行新发布的 handoff，不把归档文件或旧 journal 当作本轮批准。

文件顶部必须包含：

```yaml
---
reviewer: codex-subagent | codex-cli | claude-cli | self-degraded
independent: true | false
task: T-xxx
attempt: 1
round: 1
verdict: approved | changes_requested | blocked
blocking_findings: 0
handoff: {feature}-T-xxx-a1-handoff.json
handoff_sha256: <check-n4 JSON 返回值>
at: 2026-07-22T10:00:00+08:00
scope:
  - path/to/reviewed-file
---
```

`attempt` 必须等于 `round`，`handoff` 必须指向本轮 N3 的执行证据，
`handoff_sha256` 必须逐字使用 `check-n4` 的输出。`scope` 必须逐项覆盖 handoff
里的全部 `changed_files`；正文必须写实际 findings 或明确的「零发现」（门禁认可的全部说法见 `runtime/review.md`）。
`reviewer` 只原样写一个允许值，模型等说明写进正文；零阻塞结论必须写在正文第一行、顶格、整行只写结论，例如「结论：零阻塞发现。」。手写凭证由审查方完整产出、主执行者原样保存；门禁报格式错时交回审查方重出，不自行改写。宿主按已绑定审查结果生成的凭证不在此列，但同样不得改结论。
`approved` 必须写 `blocking_findings: 0`；其他 verdict 至少为 1。
`self-degraded` 必须写 `independent: false`，并用非空 `degraded_reason` 记录所选独立
通道为何不可用。
历史自审凭证可审计，但 `independent: false` 即使写了 approved 也不能授权新完成。
**无有效独立凭证或 verdict 不是 approved = 不得完成**，N5 必须执行 `mark-done`，
不能只检查文件存在或先校验再手工勾选。

任何阶段修改被审代码、测试或执行指令后，原批准不覆盖新内容；按
`runtime/review.md` 重新形成证据。已标记完成后的补正不得自动重开任务或重置轮次。

## 4. 度量

供 N5 使用的结果：审查通道、轮次、被采纳的拦截数、忽略数及一句话理由。METRICS 保持原列顺序，将原「Codex拦截」语义升级为「独立审查拦截」。
