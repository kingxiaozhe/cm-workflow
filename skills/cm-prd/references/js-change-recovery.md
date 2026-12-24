# JS 需求变更、已审修订与恢复

原业务规则仍为`change-mode.md` C1–C8、主Skill与`phase-timing.md`。本文件只说明同一宿主如何执行。

## 需求变更

### 一条命令走到确认（改已有功能时优先用）

先做完 `change-mode.md` 的 C1–C4 影响分析，疑问都已由用户答完。改动只涉及一个已有功能的已有文件时，用驾驶员的 `change`：

1. PLAN 填 `change`、`request.text`（用户的真实变更原话）、`contextChecks`、`contextJudgements`（按改动后的规格逐项判断），不填 `session`。
2. 答案目录写 `change.json`，只写要改的那几段：

```json
{"summary":"改了什么、影响哪些已完成任务和验收标准","edits":[
  {"file":"1.guide/requirements.md","before":"原文里只出现一次的片段","after":"改成的文字"}]}
```

3. 运行 `cm-prd-drive.mjs --plan PLAN.json change`。它先在本地拼出完整规格并跑宿主同一套检查，不合格就停下写明原因，此时没有建会话。
   接手分步会话时，若分析或起草时提的问题还在等用户回答，它会停下，不代答；先用 `advance` 交用户的回答。
   通过后按下面的 1–3 步逐步走原宿主，停在 `change_confirmation`（退出码 0）；没走到确认时退出码非 0。
4. 把输出的 `changedFiles`、`proposal`、`selfCheck` 给用户看，附 `fullResult` 路径。确认与保存仍分两步：`runId` 填进 PLAN 的 `session`，再走下面第 4、5 步。

- `before` 必须在该文件里恰好出现一次，按顺序应用；改过的每份文档都要有一条改动追加新版本行；新任务标 `[NEW]`，改动的待办标 `[CHANGED]`。
- 功能没有 `test-cases.json` 时加 `"testCasesReason":"no_observable_behavior"`（关闭用例生成的项目不用填）。
- 自检没过（`change_check_failed`）时，只改任务或用例就改 `change.json` 后带同一 `session` 重跑，共两次任务稿；要改需求或设计，先 `cancel`，去掉 `session` 重跑。
- 新增或删除功能、新增或删除文件、同时改多个功能、分析阶段还有疑问要问用户时，走下面的分步流程。

### 分步流程

启动原`cm-prd-host.mjs serve`命令并追加`--change "1.feature"`（只传编号亦可；多匹配先选）。
保留代码根/specs根、runtime、用例参数与原写权限。不会发起provider或开发，也不增加C模式没有的审查轮次。

1. `start {text}`提交真实变更。`prd_analyze`执行C1–C4，读取原三件套、测试合同与相关代码，
   分析已完成任务和AC的影响。文件/URL须实际读取，没工具就提问；不得推断已读取或外发权限。
2. 用户疑问以`advance {text}`真实回答。`change_requirements`、`change_design`、`change_tasks`
   各用一次advance推进。`prd_generate`执行C5、C6、C7/C7.5：前阶段产物与清单必须原样带入下一阶段。
   问题未解决仍停当前阶段；不要把提示的问题当答案。生成器只返回当前请求列明的正文，不写文件。
   `change_tasks` 回包里，已有 feature 未改动的文档可以省略：省略的需求/设计按前两阶段已接受的原字节补回，`tasks.md` 与（`testCasesReason` 为 null 时的）`test-cases.json` 按原稿补回；64 KiB 上限只算实际回的文档。新 feature 仍须完整；要删除用例合同照旧写非 null 的 `testCasesReason`。
3. `change_check`用advance执行原自检。仅失败可修正，最多两次任务稿；不是独立审查或自动批准。
   `change_confirmation`向用户展示proposal的summary、增改删文件/feature、completed保留数、
   `changedUserCases`逐条内容与未决项。确认前不覆盖规格。
   经驾驶员运行时，变更模式每一步只打印短摘要：`changedFiles`（新增与修改的文件列出全部改动行和新 SHA-256，删除的文件只列路径）、
   `proposal`（摘要、`proposalDigest`、计数、没有用例合同的原因、`changedUserCases`）、`selfCheck`（`pass`/`fail`/`not_run` 与未通过项）。
   按 `changedFiles` 核对改动即可，不用读回全文；宿主完整回包在 `fullResult` 指向的 `change-result.json`（答案目录，没填 `answers` 时在 PLAN 旁边；每步覆盖）。它含全部规格原文，不外发；答案目录放在代码仓库外，免得被一起提交，两个会话不要共用一个目录。
4. 取得真实明确决定后发送`decision {proposalDigest,approved,allowUserCaseChanges}`；三个字段
   分别绑定展示的提案、是否执行、是否明确允许列出的用户用例删除/弱化。模型的建议不算用户决定。
   普通变更不额外要求同意用例变更；仅changedUserCases非空时必须特别确认。拒绝不保存。
5. `save_draft`保存已确认版本：先归档完整原稿/提案，使审批失效，再按原字节检查写入，最后重算
   **全部**feature的specFiles/testCases，写原`.cm-specs-status=awaiting_review`。回包超过 1 MiB 时改回
   `specFileCount`、`testCaseCount` 与 `manifest`（状态文件路径和 SHA-256），完整清单读 `.cm-specs-status`。不自动approved，
   不勾任务、不运行cm-ai。输出C8摘要与路径，请人审后另行运行cm-ai。

**一次确认（开发中途的变更）**：变更来自正在进行的cm-ai开发（如任务越界、需扩范围）时，不先问“要不要走规格变更”，
直接起草（确认前不写规格）。`change_confirmation`卡片末尾只问一句：回复“开始”即确认这份提案、保存规格并放行开发；
卡上同时写明放行后的具体动作（如为T-004开替代运行）。用户原话属于cm-ai的明确开始短语时，依次发送
`decision {proposalDigest,approved:true,allowUserCaseChanges:false}`、`save_draft`，再立即运行
`cm-ai-admission.mjs --approve --approval-response "<用户原话>" --expect-revision-digest <proposalDigest>`。
该参数只在状态仍是这份提案保存后的`awaiting_review`、且规格文件与保存时一致才写审批位，否则拒绝为
`revision_digest_mismatch`/`revision_files_changed`；核对后到写入前有变化则拒绝为`revision_changed_during_approval`。被拒时停下重新展示。审批后按卡上写明的动作继续，不再追问。
常设授权开启时（`cm-autonomy.mjs`，见cm-ai `js-host.md`「常设授权」）不展示卡片等回复：把`change_confirmation`返回的
proposal存成文件（经驾驶员时直接用 `fullResult` 指向的文件），先运行`cm-autonomy.mjs check-proposal --specs-dir <SPECS_DIR> --proposal <文件>`；退出码1（改需求、增删
功能、动用户用例、减弱任意来源必验义务、无法证明既有条款未减弱或内容不全）即致命停车：不发decision、不保存，先立即提醒用户，再展示具体差异等原规则确认。通过才decision、save_draft，
再用`--approve --standing-authorization --expect-revision-digest <proposalDigest>`；准入再次核对归档与磁盘规格一致才写审批位。
不适用：`changedUserCases`非空（用例删除/弱化须单独确认）、用户只回“确认提案”等非开始短语（只保存，停在
`awaiting_review`，再按原规则请回“开始”）、或用户要求先人审规格。

已完成任务行逐字保留；待办改变标CHANGED、作废标DROPPED、新任务标NEW。变更文档保留旧版本行并追加版本。
不受影响的feature保持原样。允许提案列明并确认的新feature、删除feature及可选测试合同变化；
带已完成任务的feature不能删除。删除feature整体移动到该提案的私有removed归档（连同资产），
删除测试合同原字节也保留在提案归档。名称/编号碰撞、复用旧审查slug、符号链接、第三方改动均停止。

## 拆分审查中的需求与设计补正

原 split 发现需要改 requirements.md 或 design.md 时，不必先 prepare_revision：按原处置计划保存补正，
执行一次 split 自检，再记录包含需求与设计新 SHA 的回执；该 feature 随后以回执中的版本为准，低风险项也适用。
已经编辑但还没写回执的旧会话也走这条路，具体请求见 `js-host.md`「拆分审查要求补正需求或设计」。
它不增加审查轮次、不重写旧设计回执；尚无完整计划或文件 SHA 不符时，其他操作仍拒绝漂移。

## 已审整稿受控升级

原未审整稿仍用promote_design；不要切变更模式规避它所需的设计/拆分审查。
同会话已有**保存且split处置完成**的整批规格，需要需求/设计/任务或清单变化时，先解释变化与影响，
再`prepare_revision {reason}`，进入上述C模式；每项旧design/split尝试须已经处置，unknown不准绕过。
`self_check_failed` 属于已处置但待人裁决，允许修订；原失败检查与处置决定继续绑定在修订历史中，不算自检通过。
整批完整清单成为修改边界；新增/删除须在最终proposal明确展示并经用户确认。
它是需要重新人审的需求变更，不是旧批准续期。旧r1、处置、风险选择、自检轮次不删除、不改写；
旧证据只作历史，新的C模式自检单独记录，不冒充原新建模式剩余额度，不再派发同一stage的r2。

## 原材料改变：终止旧批次并关联新批次

同批已有审查后，原材料、用户用例或有效配置真正改变，剩余审查报 `prd_inputs_changed`，
整批修订又要求原拆分审查完成时，不必恢复错误的旧材料。先向用户说明旧批次、已审与未审范围、
替换原因及新目录，取得明确同意；模型判断、普通写入开关、时间流逝均不算终止授权。

1. 准备同一代码项目下独立的新 specs 目录，放入当前正确的 docs；沿用原用例路径和运行环境。
   新旧 specs 不得相同或互相包含，新目录不得有功能目录、审查记录或审批状态。不要复制旧规格与回执。
2. 用原参数和 `--session {旧批次}` 打开旧宿主。输入摘要漂移后仍可 `status`，普通推进继续拒绝。
   确认新 docs 与当前旧目录中已修正的 docs 一致，再发送：

```json
{"requestId":"replace-1","operation":"replace_inputs","approved":true,"reason":"用户明确授权的真实替换原因","successorSpecs":"新 specs 的规范绝对路径","successorSessionId":"prd-new-batch"}
```

3. 成功返回 `stage: inputs_replaced`。不可覆盖的记录位于旧目录
   `.reviews/prd-sessions/{旧批次}/inputs-replaced.json`，保存原会话检查点与待定调用、审查文件原字节、
   未完成审查的功能及阶段、旧输入摘要、修正后摘要、新批次输入摘要与原因；旧文件不重写。
   同样请求可重复读取；换原因、目录或新批次标识会拒绝。记录写成即终止，进程中断不撤销它。
4. 经驾驶员启动新批次：PLAN 写 `specs`=`successorSpecs`、`session`=`successorSessionId`、
   `predecessor`={旧终止记录的绝对路径}，操作用 `start`；之后照常 `advance`。驾驶员先读终止记录，
   `session`、`specs`、`project` 或 `runtime` 对不上时直接停下并写明该填的值，不启动宿主。直接起宿主时用同样的 `--session` 与 `--predecessor`。
   新批次之后再开的会话（继续推进或 `--change` 变更）不再填 `predecessor`，宿主沿用已存关联。
   JS 核验项目、运行环境、会话标识与新输入摘要，把关联写入新目录 `.reviews/prd-predecessor.json`。
   恢复新会话时保留这份关联；随后从分析开始，风险选择、自检和规定的审查重新执行；高风险功能重审设计，全部功能重审拆分。
   旧批次的批准、处置、已用轮次不进入新批次；新摘要会明确列出前序批次、原因和全部重审的边界。

终止后只提供 `status` 与 `read_batch` 历史读取；审查、补正、修订、摘要、发布、取消和恢复调用均拒绝。
即使旧 docs 被移走，原参数仍能打开终止会话读取记录。旧 specs 含已终止产物，不能汇总发布或另开会话复用。
未知审查调用如实归档为未知，不补造成功或重新派发；`read_batch` 包含私有原文，不得外发。

限制：仅适用于未发布的新建批次；已经进入 C 模式、取消或发布的批次不能用此操作撤销历史。
此入口绑定现有参数下的文件内容和有效配置变更，不支持更换代码根、用例路径或运行环境。
当前输入及新目录须可读取、配置须有效；终止记录受原会话 16 MiB 上限约束，超限停止而不截断历史。
这是正式结束旧批次的例外，不是带未审项的 revision，也不授权规格批准、开发、安装或发布。

## 跨进程恢复

### 审批后丢失 `revisionDigest` 的旧状态

旧版审批可能把 `.cm-specs-status` 中的 `revisionDigest` 删除，而对应的
`.reviews/prd-change-<digest>.json` 仍在。下一次变更可能报
`PRD review artifact changed after disposition`（宿主外层为 `host_request_failed`；stderr 诊断给出 `code: prd_review_artifact_changed` 及 `reason` 中的回执、文件与两份 SHA-256）。
不要仅按归档文件名、修改时间或“只有一个归档”自动回填：不同提案可能生成相同的最终规格，
这些信息不足以证明哪份归档对应最后一次人工审批。

人工恢复时先备份 `.cm-specs-status`，再逐一核对：状态为 `approved` 且确实没有
`revisionDigest`；当前全部规格文件的 SHA-256 与状态中的 `specFiles` 一致；
选定归档的文件名摘要与 `proposal.proposalDigest` 相同；归档提案的最终文件内容、
feature 清单与当前已批准清单一致；审批记录能把这份提案与这次批准明确关联。
如果存在多份吻合归档，或审批关联无法证实，就停止并保留原文件，交人工重审。
确认唯一归档后，在当前 CM Workflow 根目录用共享写入器只补这一字段（把下面两个占位值
替换为已核对的绝对 specs 路径与归档文件名中的 64 位小写十六进制摘要）：

```bash
node --input-type=module - '<SPECS_DIR>' '<DIGEST>' <<'NODE'
import {readSpecsStatus,writeSpecsStatus} from './runtime/js/specs-status.mjs';
const [specs,digest]=process.argv.slice(2),status=readSpecsStatus(specs);
if(status.kind!=='valid'||status.value.status!=='approved'||Object.hasOwn(status.value,'revisionDigest'))
  throw new Error('status is not an approved legacy record without revisionDigest');
writeSpecsStatus(specs,{...status.value,revisionDigest:digest});
NODE
```

写入器会校验摘要格式并保留状态其余字段；之后用共享 `readSpecsStatus` 回读，
重新运行只读准入及变更预检。
不要修改归档、审查回执或规格正文来绕过校验。

`status`返回runId与recovery。未保存的问答、材料结果、草稿、风险选择、自检轮次也保存在
`{SPECS}/.reviews/prd-sessions/{runId}/state.json`（0600）；它是私有执行记录，不是任务真相库，
不进入全局镜像正文。`--allow-log-write`包含该必要本地执行记录，规格/审查写仍分别授权。

以原项目/specs/mode/runtime/--cases参数和`--session {runId}`重连。无pending时按原stage继续advance；
有pending时先走resume：`resume {resolution:null}`消费已经记录的返回，禁止直接发送advance跳过去。
未知调用先从原宿主找回**实际原输出**，再传：

```json
{"requestId":"recover-1","operation":"resume","resolution":{"callId":"status原值","requestDigest":"status原值","result":{},"evidence":"实际原调用输出的工具/消息引用"}}
```

result必须是原返回，不可填空占位。信封只做绑定，宿主必须核实引用与实际执行，不得由模型自报批准。
找不到原返回时保持unknown，或对**不含任何prd_review调用**的操作显式放弃；不自动补调、不推断未执行。
审查恢复仍由原claim/r1发布器验原包与独立身份；
修正自检复用原start与result，保存中断只补归档提案缺失部分，第三种文件内容不覆盖。
显式cancel同时写cancelled checkpoint并清空active，是不可恢复为继续执行的终态；断连不等于取消。
旧版cancelled checkpoint残留active时，重连清空残留并保持终态（2026-09-17事故：cancel只写checkpoint，active拦住新操作而cancelled又拦住resume，形成死锁）。
旧版本没有checkpoint的会话无法还原未记录对话，明确报告。
状态/原材料或配置漂移不得解释为新成功；历史完成与当前执行资格分开。

### 放弃未知调用

非审查操作无法取得原输出时，可显式发送以下形态；`result`必须缺省，不能和`abandon`共存。

```json
{"requestId":"abandon-1","operation":"resume","resolution":{"callId":"status原值","requestDigest":"status原值","abandon":true,"evidence":"放弃原调用的工具/消息引用与原因"}}
```

callId/requestDigest必须绑定active中的未知调用，evidence不能为空；整个active只要含prd_review，就以`prd_review_recovery_required`阻断，不能借放弃规避claim-first单轮审查。
成功后丢弃整个active、不写result，checkpoint还原为active.before；decision/recovery日志只含operation、kind、callId与evidence的哈希/长度摘要，不含payload或证据正文。
随后可重新发起同一操作并收到新host_request；这只回退会话状态，不撤销已经发生的文件写入，原保存/修正冲突检查仍生效（2026-09-17事故：prepare_summary断连后缺少放弃未知调用的入口）。

### 会话一直不应答（O01）

每次宿主反问都有期限：`CM_HOST_ANSWER_TIMEOUT_MINUTES`（1–60，默认30分钟，宿主启动时读取）。到期后该调用停止等待、按unknown记下，同一宿主进程就能发送上面的`abandon`信封，不必先杀进程；期限之后到达的迟到应答被拒（`host_response_late`，stderr有诊断行），不会被采纳。宿主进程已经不在时，再以`--session {runId}`重开，同样先status后abandon。
`prd_materials`和`prd_self_check`的结果是执行证据，驾驶员不从静态文件转交原结果：找不到原回执时用abandon放弃整个操作，再重发同一操作，由`PLAN.liveEvidence`或`PLAN.contextChecks`重新产生证据（O03）。

### 已记录但被拒的应答：作废后重问

应答先记录、后校验，所以被拒的应答每次 `resume` 都会原样重放、原样失败（真实会话 prd-4b8e48aa：change 模式 prd_generate 卡在未提交）。
只针对 active 中**最后一个已记录**的应答（不含 prd_review；prd_correct 见本节末），可显式作废后在同一待定操作下重问：

```json
{"requestId":"discard-1","operation":"resume","resolution":{"callId":"status原值","requestDigest":"status原值","discard":true,"evidence":"为何被拒（单行原因）"}}
```

宿主在会话存档追加 `discardedAnswers` 记录（操作、kind、callId、requestDigest、被拒结果的摘要、evidence 摘要），从 active 移除这条应答，再重放同一操作：之前已记录的应答照常重放，被作废的那次重新发 host_request。
同一会话每种 kind 最多作废 2 次，超过报 `prd_answer_discard_limit`；prd_review 报 `prd_review_recovery_required`（见下节）。prd_correct 只在新会话、修正存档未写、原答复仍被同一机械检查拒收（检查自身出错不算）时可作废（问题 7）；缺修正写入权限时返回 blocked、原因 `prd_correction_not_enabled`，不写作废，带齐 `--allow-spec-write` 与 `--allow-review-write` 后重发即可；其余报 `prd_correction_recovery_required`（走修正存档恢复）。

### prd_review 单次审查的放弃与重审

原审查结果丢失（只占了 claim）、或已记录的结果发布校验不过（如独立审查回成 self-degraded 并带 degradedReason，真实会话 prd-29b5f91e），闸门只认这一次审查、出不了 r1。
以 `--allow-review-write --allow-review-abandon` 启动宿主，显式放弃这次审查尝试：

```json
{"requestId":"abandon-review-1","operation":"resume","resolution":{"callId":"prd_review 的 callId","requestDigest":"原值","abandonReview":true,"evidence":"原审查不可用的原因（单行）"}}
```

宿主先核对：已记录结果若能正常发布，拒绝为 `prd_review_result_publishable`（应直接 `resume` 发布原结果，不能换审查）；闸门须是 `dispatch_unknown`（已认领、无 r1）。
然后把 `prd-<feature>-<stage>-dispatch.json` 转为只追加的 `prd-<feature>-<stage>-dispatch-abandoned-N.json`（含原 claim、callId、原因），会话追加 `abandonedReviews` 记录并还原到该操作开始前；之后重新发送 `final_review`，认领并派发一次新的独立审查，结果仍发布为 r1。
每个 feature 每个阶段最多放弃 2 次（`prd_review_abandon_limit`）；未带开关报 `prd_review_abandon_not_enabled`。被放弃的结果永不发布、不被采纳。

### 修正存档的逐文件对账（O04）

prd_correct先写`.reviews/prd-<feature>-<stage>-correction.md`存档再替换规格。中断后`inspect_correction`按存档逐文件比对：matches_correction（已是修正稿）、needs_correction（仍是原文，`resume_correction`续写）、conflict（两者都不是）。有conflict时inspect返回`status:correction_recovery_conflict`，每个冲突文件带currentSha256/originalSha256/correctedSha256和中文guidance；`resume_correction`以`prd_correction_recovery_conflict`阻断（blocked可见），不覆盖、不把半写结果当新交付。

设计阶段原修正已保存后，`correct_findings` 不再返回 `correction_recovery_required`：改走窄审轮次（`narrow_review` / `narrow_status`，最多两轮，见 `js-host.md`「设计阶段的窄审轮次」）；原修正写入未完成时仍走本节 `inspect_correction` / `resume_correction`。窄审修正中断则重调 `correct_findings` 从 `...-narrow-correction-rN.md` 续写，不改 split 恢复。

### 可见的会话阻断

宿主返回`{status:'blocked',reason:<code>,recovery:<当前recovery>,completionAuthorized:false}`，调用方先读reason与recovery，再选择原输出恢复、显式放弃或取消。
可见code为`prd_operation_recovery_required`、`prd_host_result_unknown`、`prd_nothing_to_resume`、`prd_recovery_binding`、`prd_recovery_evidence_required`、`prd_replay_inputs_changed`、`cancelled`、`prd_turn_not_ready`、`prd_answer_discard_limit`、`prd_correction_recovery_required`、`prd_review_abandon_not_enabled`、`prd_review_result_publishable`、`prd_review_abandon_unavailable`、`prd_review_abandon_limit`、`prd_correction_recovery_conflict`及上述审查放弃阻断。
其他异常沿用共享transport脱敏；blocked不是完成授权（2026-09-17事故：真实恢复原因被统一host_request_failed隐藏，导致多轮误排查）。
