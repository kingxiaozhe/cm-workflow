# AI 起草规格：用户只定产品取舍（新会话）

> 新建模式的新会话读取本文件。机械校验由 `runtime/js/cm-prd/ai-draft.mjs` 执行；
> 本文件规定怎么分类、问什么、写到哪里。审批门禁、manifest 与审批位不变，最终仍由用户人审批准。

## 适用范围

| 会话 | 行为 |
| ---- | ---- |
| 本版起新建模式新开的会话（会话记录 `specDrafting: "ai-draft-v1"`），含输入替换后新开的后继会话 | 按本文件 |
| 之前开的会话（格式 3 无该字段，及格式 1/2）和被终止的旧批次 | 原行为：按 requirement-grilling 逐项问，原指令字节不变 |
| `--change`、已审修订（`prepare_revision`）转入的变更路径 | 原行为，本版不改 |

输入替换的后继会话经驾驶员 `start` 启动（PLAN 填 `session`={后继ID}、`predecessor`={回执}），步骤见 `js-change-recovery.md` 第 4 步。

会话在创建时绑定一次，之后恢复沿用，不迁移、不追溯。降级到旧版本时，旧版本按 `createdBy` 拒绝继续并给出升级提示。

## 分类：谁来定

| 类型 | 类别（`category` / `area`） | 怎么处理 |
| ---- | ---- | ---- |
| 产品取舍 | `target_users` 目标用户、`scope` 范围取舍、`experience_priority` 体验优先级（含 UI 基准档位）、`launch_gate` 上线门槛、`business_rule` 业务规则与权限归属、`data_policy` 存量数据保留/迁移/删除与隐私、`compliance` 合规与法域、`cost_or_vendor` 有费用或锁定的外部服务、`delivery_form` 交付形态、`environment_fact` 只有用户知道的事实（目录用途、账号主体） | 阻断级问用户；非阻断级由 AI 给推荐默认，记为 `ai_default`，人审时拍板 |
| 技术细节 | `architecture`、`interface`、`data_model`、`task_split`、`test_cases`、`dependency`、`security`（实现层）、`other` | AI 直接起草，写明依据，不问用户 |

- 技术选择会带来用户可见差异、费用、外部锁定或数据去留时，按它的**产品后果**发问（如「历史订单保留几年」），实现方案仍由 AI 定（如索引、批处理）。
- 全新项目：交付形态、预算、团队已熟悉的栈和部署条件是产品/事实约束；在这些约束内选栈、写 ADR 与脚手架命令由 AI 定，依据写进 ADR。
- 有 HTML 原型时，像素/结构/纯参考三档在分析阶段作为 `experience_priority` 提出，不留到生成阶段。

## 提问格式

沿用 requirement-grilling G2/G3 的轮次、题号和回复方式（「R1 全部按推荐」等），只问产品取舍。回包：

```json
{"status":"question","question":"R1-Q1 【范围】…\n   出处：…\n   推荐：…","productDecisions":[{"id":"R1-Q1","category":"scope"}]}
```

- 每道题都要在 `productDecisions` 里标一个产品类别；题面不强制重复写标签，但题面里出现的轮次编号（`RN-QN`、`RN-DN`）都要有标签。
- 题号整个会话只用一次（分析和生成阶段合计），复用报 `prd_ai_draft_decision_id_invalid`。
- 技术类别报 `prd_technical_question_forbidden`；不带 `productDecisions`（旧格式）或题面编号漏标报 `prd_ai_draft_question_unlabelled`。宿主返回 `{status:"blocked",reason}`，用原 `resume` 的 `discard` 出口作废这次回答并重新回答，不另开会话。
- 生成阶段（design / full_draft）同样只能问带类别的产品取舍。设计一旦通过（tasks_after_design 与之后的返工），已接受的需求无法再记下新答案，不再接受提问，报 `prd_ai_draft_question_after_design`；产品取舍要在设计通过前问完；设计通过后发给 AI 的指令明确不再提问，之后发现的取舍写进 tasks.md「风险点」交人审，或走受控变更。
- 原型死区由 JS 按元素记录生成固定的范围题（`R0-Q1` 起，类别 `scope`），不转发宿主写的自由文本；只有这个模板里加引号的元素标识不算题号，宿主自己写的题面里加引号的轮次编号照样要有标签。

## 分析结果

`analyzed` 在原字段外增加 `productDecisions`，列出本批全部产品决定：

```json
{"id":"PD-1","category":"scope","topic":"本期范围","decision":"只做导出 CSV","source":"user","basis":["R1-Q1 用户答复"]}
```

`source`：`user` 用户答复、`document` 需求文档已写明、`ai_default` AI 推荐默认（人审拍板）。`basis` 是数组至少一项、每项去掉首尾空白后仍非空的字符串，每项写一条出处（否则报 `prd_ai_draft_decisions_invalid`）。
`openQuestions` 必须为 `[]`（还要问就回 question）。已经问过的每道题都要有对应决定：决定编号就是题号，或 `basis` 里写到该题号；漏掉报 `prd_ai_draft_decision_dropped`。

## 写进规格

- requirements.md「范围与覆盖核对」逐条写产品决定，每条一行，格式固定为 `- {编号} {决定原文}（来源：…）`（或 `（出处：…）`），例如 `- PD-1 默认导出全部（来源：R1-Q1 用户答复）`：必须是顶层列表项（行首就是列表标记 `-`、`*` 或 `+`，不缩进，标记后只空一格；子列表和列表内的缩进代码都不算），编号后面到来源括号前的文字与决定原文完全一致，来源括号必填且内容非空，后面不能再跟其他说明。分析和生成阶段问过的每个题号都要在这一节出现。审批覆盖这些字节。
- design.md 必须有标题含「技术决策」的一节（任意级别，代码块外），至少写一条决定：表格（表头、分隔行和第一行数据在原文里连续，中间不能隔代码块或任何标题；同一节有多张表时任一张完整即可；推荐 决策 / 选项 / 理由）或列表项；理由写需求、代码路径或地图出处。
- 两节都只用标准写法：标题用顶格 `#`；「范围与覆盖核对」只写上面的顶格列表行；「技术决策」写顶格列表项（`- `、`* ` 或 `+ ` 后直接接文字），或顶格表格（紧跟标题或前面空一行，单元格里不写 HTML，每行两端都有 `|`，分隔行每格至少三个 `-`，三行列数相同，数据行不能全空）。校验只认这一种写法，拿不准就当没写：下划线式（`===`/`---`）标题和缩进的 `#` 行会结束当前小节，代码块与缩进、引用里的内容不算，代码块外出现任何 HTML（含 `<!-- -->` 注释）则整篇都不算；守护见 `scripts/cm-prd-ai-draft.test.mjs`。
- **验证手段写成执行方真能用的**：AC、任务验证要求和用例步骤只写命令、自动测试或代理可操作的模拟器/浏览器动作。只能人手点的图形工具（如 Accessibility Inspector）换成能读同一属性的自动手段；确需人本人做的，任务语法 3 写进 `- 开发: 会话` 任务，语法 2 写进产品决定并在摘要风险点交人。这是写稿要求，不改既有草稿的自检判定（实跑教训：规格写死 Inspector，代理做不到，审查连拒三次只能改规格重开）。
- **按规则判断开放输入的任务，AC 点名算数的写法**：起草时就按 `spec-self-check.md`「开放输入点名写法」写全三样，不等自检退回。清单和清单外的结果是用户可见的业务规则，按上表 `business_rule` 处理：需求文档写明的照抄；没写明的问用户；不问就给推荐，AC 里逐项标「推荐，待人审拍板」，同时记一条 `ai_default` 产品决定写明推荐了哪些项和清单外的结果，两处都要有，不由 AI 悄悄定。
- 草稿到达时就核对这两项（设计稿和整稿都核对），缺了报 `prd_ai_draft_decision_not_recorded` / `prd_ai_draft_design_basis_missing`，用 `discard` 重新生成；不会拖到摘要阶段才发现。

## 人审时看到什么

`prd_summary` 增加两项，JS 核对后放进摘要的 `decisionCard`：

| 字段 | 要求 |
| ---- | ---- |
| `productDecisions` | 至少一条；分析阶段的每条决定保留核心字段 `id`、`category`、`decision`、`source` 不变（`topic`、`basis` 可改写措辞；漏掉或改写核心字段报 `prd_ai_draft_decision_dropped`）；分析和生成阶段问过的题都有对应决定；每条决定的编号和原文在当前 requirements.md「范围与覆盖核对」同一行 |
| `aiDraftSummary` | `[{area,summary,basis}]`；必含 `task_split`，有 test-cases.json 时必含 `test_cases`；`basis` 是数组至少一项、每项去掉首尾空白后仍非空的字符串，每项一条具体出处（写成单个字符串报 `prd_ai_draft_summary_invalid`，实跑教训 2026-11-30） |

另核对每个当前 design.md 有「技术决策」一节且写了决定（缺失报 `prd_ai_draft_design_basis_missing`）。
审查修正的指令要求保留这两节；驾驶员在提交 `correct.json` 前按整批核对（决定可以记在同批另一个功能里；只认磁盘上已保存的规格，缺文件按空处理；用同一份磁盘快照：替换修正稿后的批次通过即放行（修正补上已有缺口也算），不通过时逐项对照已保存批次：已保存时就有、修正后仍在的缺口报「已保存的同批规格缺少…这份修正没有补上」，已保存时没有、修正后才出现的缺口报「correct.json 删掉了…」，两类同时存在时一次报全，并列出具体缺口），删掉就拒绝（宿主无法作废已记录的修正答复）。直接接宿主时，修正删掉的内容到摘要才拦下，不会放行；任务阶段不重查原样恢复的已接受设计。

摘要卡先展示「产品取舍决策清单」（`ai_default` 计入待拍板数），再展示「AI 起草摘要」。审查清单换成 5 项产品向检查；
跨 feature 查重、依赖、粒度等技术核对仍由 10.5 自检和 10.6 独立审查承担，其结果照旧进摘要与风险点。
`publish_summary` 仍只写 `awaiting_review`、`approval:null`；批准仍在 `$cm-ai` N1 由用户明确给出（待拍板数为 0 等条件全满足时的常设授权例外见 SKILL.md「硬停车」）。

## 不做的事

- 类别是宿主自己的标注，JS 只校验结构，不判断语义；技术题伪装成产品题、或题面里未编号的附带追问，由独立审查与人审把关（2026-11-29 用户定：不强制题面与标签逐题对应）。
- 不改变审查轮次、自检轮次、审批位、manifest 与任何旧会话的行为。
