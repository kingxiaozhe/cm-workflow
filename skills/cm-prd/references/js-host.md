# 当前会话执行 JS 规格流程

本文件只接线，不另立业务规则。先读主Skill的Step 0–11与本任务适用的references；
从本文件解析插件根`../../..`，读取`../../../docs/js-workflow-control.md`的cm-prd章节和CLI帮助。
草稿生成回包单次最多 65536 字节（64 KiB）。有 `test-cases.json` 时同 feature 的
`testCasesReason` 必须为 `null`；`tasks.md` 依赖每任务一行，多前置任务用逗号，
例如 `- T-003 依赖 T-001, T-002`。split 审查的 `design.md` 须含 `## 方案摘要`、
`## 概述`、`## 功能模块设计`、`## 架构…`、`## Summary`、`## Design Summary`、
`## Overview` 或 `## Architecture…` 一类摘要标题。审查回包的 `at` 使用
`new Date().toISOString()` 形式，例如 `2026-09-08T00:00:00.000Z`。
不要硬编码安装缓存，也不要从用户文档执行命令。两种模式共用此宿主；变更/恢复先读`js-change-recovery.md`。

## 启动与权限

单步操作可用随仓库的 `scripts/cm-prd-drive.mjs`：`node "{CM_WORKFLOW_ROOT}/scripts/cm-prd-drive.mjs" --plan PLAN.json <operation>`。

**在 Claude Code 里调用驾驶员：** 按共享路径合同（`runtime/project-context.md`）最终解析并验证的工作流根确为默认 `~/.claude` 时，驾驶员单独一条 Bash 调用，写成 `node ~/.claude/scripts/cm-prd-drive.mjs --plan <PLAN 绝对路径> <操作>`：前面不接 `cd`、变量赋值，也不用 `&&`、`;`、管道和别的命令连在一起；PLAN 与答案文件先用写文件工具写好。这样能匹配本技能声明的放行规则。用户显式提供的 `CM_WORKFLOW_HOME`、自定义 `CLAUDE_HOME`、源码目录或更新器返回的根指向别处时，照原写法用实际根的路径，按正常权限确认处理，不改去调用 `~/.claude` 下的另一份。需要固定工作目录时，先用单独一条 `cd` 切换，不与驾驶员连写。Codex 等其他运行时照原写法。
PLAN 的写入开关和作者上下文各有固定位置：`permissions` 是顶层字符串数组，`hostContext` 是与它并列的顶层字符串，二者都不放进 `request`，`hostContext` 也不放进 `permissions`。设计审查与处置的 PLAN 形如
`{"project":"…","specs":"…","session":"prd-…","hostContext":"真实作者上下文ID","permissions":["--allow-spec-write","--allow-review-write","--allow-disposition-write"],"request":{…}}`；
`--allow-review-write` 必须同时有 `hostContext`，放弃重审另加 `--allow-review-abandon`。这些开关由人在建 PLAN 时写好；项目或用户级 CM 配置里没有预先声明它们的入口。
PLAN 填 `project`、`specs`、`request`，继续时填状态中的 `runId` 为 `session`；`replace_inputs` 后的新批次另填 `predecessor`（见 `js-change-recovery.md` 第 4 步）；变更模式填 `change`，
人工内容放 `answers/analyze.json`、`generate.json`、`review.json`、`correct.json` 或 `summary.json`。
路径相对 PLAN 文件。驾驶员先校验答案、范围、当前会话和恢复绑定，再启动宿主；缺少 PDF/HTML 的真实读取或浏览器执行器时，
`prd_materials` 会在启动前拒绝。`prd_self_check` 需要 PLAN 的 `contextChecks` 命令和逐项 `contextJudgements`，
由驾驶员实际运行命令并附上退出证据；静态 `materials.json`、`self-check.json` 不能作为执行证据。
用 `--help` 查看格式。审查、处置和发布仍受宿主原权限与门禁约束。

核对真实代码根、specs根、docs材料、可选用例文件和真实runtime（codex或claude）。
根据原Step 0–5完成交付形态、目录用途、代码地图/平台约束的理解；需要创建项目指令、基准资产、
ADR或其他当前JS未提供的写入能力时，先报告具体缺口，不能跳过该业务要求或旁路手写。
在整稿生成或保存之前，按原9.5逐feature核对全部风险信号；全部低风险走原整稿路径，
含任一高风险feature（包括混合风险）走下述设计先行路径。信息不足先提问，不能按低风险放行。
同批保持原清单，只对高风险feature审设计；低风险不加审，也不拆会话绕过原清单。
原材料确已改变而不能继续时，按 `js-change-recovery.md` 的“输入已替换”合同正式终止并关联新批次，不能继承旧批准。
首次full_draft生成发现新增风险且payload.riskDiscovery非空时，停止生成任务，按该合同返回
整批status:design两文件及风险依据；同一会话转design_ready后执行步骤2，不重启、不输出整稿或审批。
已有整稿后发现风险，先停止直接advance/save_draft；仅无design/split审查记录且自检有剩余额度时，
发送`{requestId,operation:"promote_design",draftDigest:"当前draft的原值",reason:"实际风险及依据"}`。
成功进入design_ready后按步骤2登记风险并继续，不再次plan_design；原稿与已用轮次保留，后续仅用剩余额度。
已保存整稿还须整批完整、与当前原稿逐字相同且0600；部分保存、用户改动、额外合同、有审查记录、
已处置设计或额度耗尽时保留现场，不删除文件、重启会话、重置轮次或补审绕过。
已保存升级完成原设计处置及自检后仍用save_draft；JS先归档原稿/新版，再仅更新任务和既有测试合同。
promote_design不改需求/设计，不增删清单；已审整稿需修改范围时走js-change-recovery的受控变更，不删除旧审查重来。
用户已要求生成规格时，可为该规格目录启用必要的日志和规格写入；不因此取得provider、
安装、外发、Git或开发权限。审查通道及其发送包仍须现有授权；没有就停在待审点。
用户改了某条产品决定、规格还没保存也没开始审查时，用 `revise_product_decision`，不取消重开；见 `ai-draft.md`「答案变了」。

通过当前会话可持续交互的进程工具启动，并保留真实进程句柄：

```bash
node "{CM_WORKFLOW_ROOT}/scripts/cm-prd-host.mjs" serve \
  --skill-dir "{CM_WORKFLOW_ROOT}/skills/cm-prd" \
  --project "{CODE_PROJECT}" --specs "{SPECS_DIR}" \
  --runtime "{codex或claude}" --allow-log-write --allow-spec-write
```

有用例文件才加--cases；粘贴用例保留在真实对话和对应宿主请求中，不擅自写临时业务文件。
已明确具备审查通道与记录权限时，启动前追加--allow-review-write与--host-context真实作者上下文ID；
需要处置回执时追加--allow-disposition-write。这些开关不授权额外provider进程或安装。
无法维持双向会话、启动所需环境不支持或缺权限时停止并解释，不声称已执行JS，也不自动重启换路径。

## 控制与宿主请求

收到host_ready后发送`{requestId,operation:"start",text:"用户实际需求"}`，再按状态用advance传真实回答。
用唯一requestId关联每个响应；持续读取中途host_request，不等advance结束才处理。
读取payload.reference及其要求的实际业务资料，严格按当前请求的返回合同回复：

```json
{"type":"host_result","sessionId":"原值","callId":"原值","requestDigest":"原值","result":{}}
```

result必须填真实结果，不留空对象。不同kind的合同见当前请求及产品文档，禁止混用字段。

| kind | 当前宿主执行 |
| --- | --- |
| prd_analyze | 按原Step 0–5.5分析，并按requirement-grilling.md逐轮追问（每轮一个question，阻断项答完才回analyzed）；保留用户用例、形态、平台与范围约束。question交给用户，不能代答。新会话（`specDrafting`）只问产品取舍：question带`productDecisions`类别标签，analyzed带`productDecisions`，见ai-draft.md。 |
| prd_materials | 用已可用、已授权的实际工具处理材料；HTML交互只走Codex内置浏览器，PDF逐页覆盖，不伪造截图/页数/证据。能力不足返回blocked。 |
| prd_generate | 按payload.phase执行：design只做Step6–9的需求/设计；tasks_after_design默认保留acceptedDesign原feature及正文，每个feature只回tasks.md和适用的test-cases.json，省略的requirements.md/design.md由宿主按原字节补回（64KB只算新回的文档；照旧回全文也须逐字一致）；整稿自检失败时按下文登记同清单修订；full_draft走原Step6–10。保留UI基准与原粒度约束，只回正文不写文件。新会话的技术决策写进design.md标题含「技术决策」的一节，追问只限带类别的产品取舍。 |
| prd_self_check | 读取spec-self-check.md与相关真实代码/地图/用例，逐项返回有依据的结果；机械通过不等于语义通过，不能用自检冒充独立审查。 |
| prd_review | 按原9.5或10.6，使用实际授权的新上下文独立审查，核对作者与审查者上下文标识、材料摘要并原样回传。回包格式见下文「prd_review 回包（原审查 r1）的格式」。无法独立时只允许预先选定的显式self-degraded；开始后不换模式或补审。 |
| prd_correct | 对原findings提出完整原路径清单与逐项采纳/升级决定；不自行写规格，不新增范围/勾任务/再次review。 |
| prd_summary | 按原Step11核对交付形态、开放问题（先写requirement-grilling G4的倒推结果）、风险、平台/UI基准及原9.5风险信号；未知明确写待核对，不能推断人工批准。`designRisk[].evidence`同为数组至少一项、每项去掉首尾空白后仍非空的字符串（否则prd_summary_risk_invalid）。新会话另回`productDecisions`与`aiDraftSummary`，展示返回的`decisionCard`，见ai-draft.md。 |

### prd_review 回包（原审查 r1）的格式

`answers/review.json` 顶层只有 `reviewer`、`contextId`、`independent`、`at`、`result`（self-degraded 另加 `degradedReason`）。`at` 必须是 `new Date().toISOString()` 的写法（毫秒三位加 `Z`）；微秒、不带毫秒、带时区偏移都报 `prd_review_timestamp_invalid`。
`result` 只有 `verdict`、`packageDigest`、`examinedPaths`、`findings`、`summary` 五个键：`verdict` 取 `approved|changes_requested|blocked`；`packageDigest` 取 `final_review_package` 返回的原值；
`examinedPaths` 正好是包里的规格文件并按字典序排好（design 阶段 `{feature}/design.md`、`{feature}/requirements.md`，split 阶段再加 `{feature}/tasks.md`）；`summary` 非空。
每条 finding 只有 `id`、`severity`（`P0|P1|P2|P3`）、`path`（取 `examinedPaths` 之一）、`message`、`evidence` 五个键；`id` 不重复，只用英文字母、数字、`.`、`_`、`-`，以字母或数字开头，最长 128 个字符（如 `F-1`，中文 id 报 `invalid_finding_id`）；`approved` 不得含 P0–P2，`changes_requested` 至少一条 P0–P2。

```json
{"reviewer":"claude-cli","contextId":"reviewer-1","independent":true,"at":"2026-09-08T00:00:00.000Z",
 "result":{"verdict":"changes_requested","packageDigest":"<原包摘要>","examinedPaths":["1.guide/design.md","1.guide/requirements.md"],
  "findings":[{"id":"F-1","severity":"P1","path":"1.guide/design.md","message":"缺少失败路径","evidence":"design.md 第 3 节只写了成功流程"}],"summary":"一处阻断"}}
```

这与下文「设计阶段的窄审轮次」是两套格式，不能混用：窄审的 finding 用 `severity` `blocker|major|minor`、阻断项的 `scenario` 和四个是否题，例如
`{"id":"N-1","severity":"major","path":"1.guide/design.md","message":"…","scenario":"什么输入下出什么错","security":false,"dataLoss":false,"silentFailure":true,"violatesWrittenRule":false}`；
把它写进 r1 的 `result.findings` 报 `invalid_finding_shape`（实例 2026-12：会话按窄审格式回 r1，审查作废）。
驾驶员在启动宿主前用宿主同一校验检查 `review.json`：不合规时以退出码 2 停下，stderr 写明 `field`、`expected`、`actual`；此时宿主没有启动、审查没有被认领，改好后重跑同一命令即可。
绕开驾驶员直接把不合规回包交给宿主时，这次审查已被认领，宿主返回 `review_unknown`，只能按 `js-change-recovery.md`「prd_review 单次审查的放弃与重审」处理；
启用了 `--execution-optimizations` 的会话里，已记录回包只差时间写法且是同一毫秒时刻的，可用 `repair_review_response` 规范后 `resume`（见与 `js-workflow-control.md` 同目录的 `execution-optimizations.md`；微秒等会丢精度的写法不在其内）。

读取角色Skill不代表配置模型已调用；非当前runtime角色路由被JS阻断时如实报告。
JS拥有日志、草稿保存、修订写入、自检轮次、审查记录、处置和审批位写入；宿主不再运行
主Skill中的同名手工写入命令补齐缺口。JS记录配对阶段事件；合并生成的阶段共享真实调用区间，不能相加或编造内部耗时。

## 审查、保存与交接

1. 低风险analysis_ready后advance生成草稿；draft_ready后advance自检，按原最多两轮处理。
   通过后save_draft保存当前草稿；冲突/unknown保留现场，不覆盖或自动重试。
2. 含高风险的批次在analysis_ready发送`{requestId,operation:"plan_design",text:"真实设计要求"}`；疑问用advance答复。
   design_ready后先按实际设计复核原9.5，发送`{requestId,operation:"select_design_reviews",draftDigest,risks}`。
   draftDigest取当前designDraft；risks逐一覆盖全部feature：`{feature,signals,evidence}`，不漏低风险项；`feature` 取 `designDraft.features[].directory` 原值（如 `1.guide`），条数与 features 相同且不重复，否则报 `prd_design_risk_binding` 或 `prd_design_risk_invalid`。
   signals包含greenfieldAdr、architectureOrDataFlow、newRuntimeDependencyOrToolchain、publicContractDataOrSecurity、
   fiveOrMoreFunctions五个布尔值；evidence是数组至少一项、每项去掉首尾空白后仍非空的字符串，每项一条实际代码/需求/设计核对依据（写成单个字符串时宿主回包为host_request_failed，stderr诊断原码prd_design_risk_invalid，实跑教训2026-11-30）；未知先问，不填写猜测的false。
   每会话只登记一次；登记不授权review或审批，已有design尝试不能改列低风险，不能重启会话重置。
   再save_design保存整批需求和设计；仅signals任一为true的feature用final_review（stage:design）进入原9.5，
   final_review_package只准备包，不授权调用。模式须预先选定，不在开始后改换。
   review_findings读取结果；有发现用correct_findings，再将其packageDigest/decisions/artifacts交review_disposition（修正后可选窄审，最多两轮，见下节「设计阶段的窄审轮次」；一旦记录窄审，须窄审通过才能处置，处置的decisions须与原修正档案一致）；
   无发现用原findings响应的packageDigest/reviewedArtifacts和空decisions写原处置回执。
   全部需审feature处置后advance共同生成任务；低风险须无design尝试且保存正文未变，不补空审查回执。
   保留当前整批设计与编号，再advance原自检，通过后save_draft，继续步骤3。
   处置未完成、blocked或漂移不能生成任务；升级项保留到摘要供人裁决，不补审。
3. split为原10.6必需审查；每feature每stage只一轮。用review_findings读取原结果，
   correct_findings让JS归档并保存提案，再将返回的packageDigest/decisions/artifacts交review_disposition。
   驾驶员发送前先跑与宿主同一修正检查，失败只报文件名与规则码。新会话里提案被机械检查拒收（`prd_correction_mechanics_failed`，带 `failedChecks`）且未写存档时，修好后用 resume `discard:true` 重问一次（只带 resolution；需 `--allow-spec-write` 与 `--allow-review-write`；同类最多 2 次，用完改 cancel 重开）。检查本身出错不算拒收，不能作废；旧会话不变。
   split可按原发现修改requirements.md、design.md及任务文件；先保存，再由JS重跑原自检，失败或unknown不能重调。
   review_disposition须包含原packageDigest、逐项decisions和完整artifacts（含新requirements.md、design.md的SHA），无发现也须原回执。
   回执完成后，其需求与设计的新SHA成为已接受版本；save_draft复用已保存的新稿，不把内存旧稿写回。
4. 全部feature处置后prepare_summary。展示返回的事实计数、宿主说明、风险/阻断和未勾选清单；
   blockers未清不能publish_summary。保存使用刚展示的summaryDigest，不能用旧稿或evidenceDigest替代。
   同时展示 `acceptancePreview` 的逐任务必验要求与需澄清项；查询显示 stale/unavailable 时说明预览已过期或不可用，不沿用旧 ready。只读 CLI 与状态含义见 [验收预览](../../../docs/cm-acceptance-completion.md#批准前预览)。预览不替代原批准或执行门禁。
5. 仅awaiting_review后报告等待人工审查，展示具体specs路径。不能自动将状态写approved，
   不能因为用户说“继续”在本命令内启动开发；明确提示审查通过后单独运行$cm-ai，并按 SKILL.md「硬停车」输出会话边界三行。

### 设计接受后的整稿自检修订

仅 `draft_self_check_failed` / `self_check_failed` 的重生成可改已有需求/设计；问题澄清后仍须绑定原失败。
`prd_generate` 的 `payload.selfCheckRevision` 非空时，返回原 draft 格式并增加非空
`selfCheckRevisionReason`，说明修订回应的失败；feature 顺序、编号、文件清单全部保留，不增删。
JS 在 checkpoint 的 `selfCheckRevision` 记录原失败及其摘要、轮次、原因和各文件前后 SHA；
失败仍在 `selfCheckHistory`，总计最多两轮。未失败、缺原因、范围变化或任意磁盘漂移均不放行。
通过自检后用 `save_draft`：先写不可覆盖的 `.reviews/prd-{feature}-self-check-revision.json`，
再保存记录的新版；部分写入只允许同会话显式恢复原版本，不接受第三种内容。
保存后 `selfCheckRevisionSaved` 为 true，不能恢复成旧稿；再继续原 split，不发第二次设计审查。
后续接受顺序是已完成 split 回执、自检修订、原设计基线；split 包必须绑定修订后的需求/设计 SHA。
摘要风险信息逐 feature 自动注明原因、文件、轮次及“拆分审查已审、未另做设计审查”，说明本身不阻断。
未使用此路径的运行不产生新字段或档案，旧 checkpoint 仍可恢复。

### 设计阶段的窄审轮次（修正后再审，最多两轮）

仅 design 阶段，仅新运行；在途运行、split 阶段不变。原 `correct_findings` 保存修正后，同一 packageDigest 下可记录窄审轮次：
`narrow_review {stage:"design",feature,packageDigest,round,designSha256,reviewer,sessionId,independent:true,at,verdict,summary,findings}`
（需 `--allow-review-write` 与 `--host-context`）。`narrow_status {stage,feature}` 只读状态。

- 轮次链：原修正档案 → 窄审1 → 修正1 → 窄审2；每轮记录是 `.reviews/prd-<feature>-design-narrow-review-rN.json`（私有、不可覆盖），修正档案是 `...-narrow-correction-rN.md`。
- 每条 finding 带 `severity`(blocker|major|minor) 和 security/dataLoss/silentFailure/violatesWrittenRule 四个是否题，阻断项必须写 `scenario`；任一四项为 true 或等级非 minor 即阻断。verdict 与阻断项必须一致（approved 不得含阻断，changes_requested 至少一条）。
- `designSha256` 必须等于磁盘上 design.md 当前字节；独立模式下 reviewer 不得是 self-degraded，sessionId 不得等于 `--host-context` 作者，也不得等于已登记过降级轮的会话；这些是来源声明，不证明真实独立。
- 审查模型不可用时的降级留痕：`narrow_review` 可带 `reviewer:"self-degraded"`、`independent:false`、`degradedReason`（非空）、`sessionId` 须等于 `--host-context`（作者自己复查）。降级轮占用轮次、记录里标 degraded；有阻断的降级轮照常驱动修正；**降级的 approved 不放行**，状态进入 `awaiting_user_decision`（`reason:degraded_review_only`），处置与旧入口 record 均拒绝，由用户决定。审查放行只认独立审查的 approved；另一条合法路径是下文的用户决定（`narrow_user_decision`），有补审名额时可先补独立审查。审查模型恢复后，若还剩一轮（降级轮不是第 2 轮），可对同一份 design.md 字节再记一轮独立 `narrow_review`（`round`=降级轮+1，不得是降级、不得复用降级会话，记录链到降级记录）：approved 放行，有阻断则停在待拍板；降级轮已是第 2 轮则无补审名额。状态里 `independentFollowUpAllowed` 指示是否可补审。
- 窄审有阻断 → 再调 `correct_findings`，宿主以该轮 findings 向 `prd_correct` 要提案（`review.narrowRound`），逐项 applied/escalated + 证据，只准改 design.md，存档后写入；没有对应审查记录的修正一律拒绝（`prd_narrow_review_required`），修正后须再记下一轮审查才能继续。
- 轮次上限 2：第 3 轮报 `prd_narrow_round_limit`。第 2 轮仍有阻断 → 状态 `awaiting_user_decision`（`narrow_review` 返回 `userDecisionRequired:true`），修正、再审、`review_disposition` 全部拒绝，宿主不提供自动放行入口，由用户决定后续。
- 用户决定（两种待拍板都适用）：把剩余阻断逐条给用户看。用户明确说带风险继续时，用 `narrow_user_decision {stage:"design",feature,packageDigest,round,designSha256,decision:"accept_risks",userWords,acceptedFindingIds,at}`（需 `--allow-review-write` 与 `--host-context`）记一次：`userWords` 原样抄用户原话，`acceptedFindingIds` 必须正好是该轮全部阻断项。记录后状态为 `user_accepted`，可继续 `review_disposition`；不再修正或再审，也不能重记。它不是审查通过：这些阻断项会写进摘要风险点，用户在 `awaiting_review` 时仍可整批拒绝。用户要放弃时照旧 `cancel`。不能替用户写决定（实跑 2026-11-30：两轮窄审不收敛，只能取消重开）。
- 窄审查出的需求缺口（要改 requirements.md）不在窄审轮次里改：修正逐项标 `escalated` 并写明「需改需求，留到拆分」。审查方仍判阻断、两轮不收敛时，把这些项给用户看，用户决定后走上面的 `narrow_user_decision` 进入拆分；拆分审查可按原发现改 requirements.md，否则留在摘要风险点由人裁决（实跑 2026-11-30：需求缺口反复被判阻断）。
- 窄审通过（approved，非阻断项进 `backlog` 随结果返回）或用户已决定带风险继续（`user_accepted`）后才能 `review_disposition`；一旦存在窄审记录，未通过时处置报 `prd_narrow_review_pending`。原一次独立审查、处置回执、自检与审批位不变；从未记录窄审时行为与旧版一致。
- 修正中断（档案已写、design.md 未替换）再调 `correct_findings` 即从档案续写，不重新生成。

## 恢复与退出

status只读查询；只有用户明确取消才cancel，断连不等于取消。结束发送`{type:"host_close",sessionId:"原值"}`并保留结果。
有修订档案先inspect_correction，获原spec/review写权限后resume_correction，只补原提案缺失写入。
会话、未保存草稿、风险与轮次自动私有持久化。新进程用原--session/runId和参数继续；待定操作只能resume原记录。
未知审查/自检不得重发；凭原宿主真实回执恢复，旧无记录调用保留人工恢复。不能重新登记、改false或换session重置尝试。
真实provider、安装后加载、完整跨平台和真实需求验收均不得借源码fixture宣称完成。

### 拆分审查要求补正需求或设计

设计阶段回执不改写（设计阶段的窄审轮次见上文，split 不适用：它已有强制的原 10.5 自检，且改动含任务文件，本次未扩展）。拆分审查已经返回且尚未处置时，可在同一 feature 的原发现中列明 requirements.md 或 design.md 改动，
由 correct_findings 归档并保存；随后直接 review_disposition，内置原 10.5 自检。补正保存有中断仍用
inspect_correction / resume_correction，只认归档的原字节或提案字节，不接受第三种内容。

已经手工编辑而卡住的旧会话，无须重建：准备原 split 包的 packageDigest、完整 decisions 和 artifacts，
逐项列出 changedPaths，并使每个 SHA 与磁盘一致，再调用 review_disposition。
需要先读 review_findings 时可一并传这三个字段；correct_findings 已保存的场景可省略，宿主从原补正归档读取计划。
只有这些带计划的读取、处置及其自检可以暂时接受已列明的需求或设计变化；save_draft、final_review_package、普通生成和原自检不放行待处置漂移。
底层归档读取器仅核验原审查记录，不替代宿主对当前会话与文件的校验。

完成后使用同一 feature、同一原设计和需求字节、原 split 包及其回执；会话还须匹配原整稿摘要。
汇总、发布待审状态和 prepare_revision 共用该校验。回执完成后再次修改需求或设计（包括改回旧版本）、
漏列或错列 SHA、借用其他 feature／其他包均拒绝。拆分审查前的需求与设计仍须匹配原基准；原发现以外的需求变更仍走变更流程。

混合风险批次也按 feature 校验。低风险项没有设计审查回执时，以原设计草稿中的需求、设计为基准，
只接受绑定同一整稿和原 split 包的补正计划或已完成回执，不补建空的设计审查。A 完成补正后可继续 B 的审查与整批汇总。


### 修正自检失败后交人裁决

`review_disposition` 的单次修正自检有明确失败结果时，返回 `disposition_recorded`，回执的
`disposition` 为 `self_check_failed`。它表示「修正已保存、处置已登记、自检失败待人工裁决」，不是通过。
回执保留原检查输入（含逐项决定与文档）、结果摘要绑定；原 correction 归档、check-start 和 check-result 不覆盖。
全部 finding 计入待裁决数，不把已经改过的 finding 强改成不允许文件变化的 `escalated`。

下一步是 `prepare_summary`，展示 `riskCard` 和摘要「风险点」中由程序附入的失败项目及证据，
再以刚展示的摘要调用 `publish_summary`，进入 `awaiting_review`。发布不是批准；人仍可批准或拒绝整批。
已记录的机械失败也以失败原样展示；未被该回执覆盖的新失败仍阻断。此状态只能由宿主读取真实失败记录后产生，
不能用普通 gate CLI 的一个 disposition 参数声明失败；design 阶段、缺记录或实际通过均拒绝。

`self_check_failed` 也是完整的 split 回执，因此同批其他 feature、保存、汇总和 `prepare_revision`
可读取它绑定的 requirements.md / design.md 新字节。这只是确认当前文档身份，不能推导质量通过或开发授权。
如需下一版，说明原因后走受控修订；旧失败留在历史中。结果 unknown 仍阻断，只恢复原返回；
不再独立审查、不自动修复、不重跑检查、不用新会话或改决定绕过一次检查限制。
