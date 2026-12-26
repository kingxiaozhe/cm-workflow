# 外部模型配置（第一阶段，显式启用）

当前宿主会话继续使用客户端当前模型；CM 不切换该会话。独立外部 CLI 调用按 provider
保存一组模型及可选推理强度。同一个 provider 的外部开发、独立审查共用这组参数，
审查仍使用新上下文；cm-ai 直接推进常规审查，cm-fix 保留原审查参数合同。项目的 coder／reviewer runtime 路由保持原规则。

## 配置一次

在源码或已安装插件根目录运行：

```bash
node scripts/cm-model-setup.mjs configure --provider codex
node scripts/cm-model-setup.mjs configure --provider claude
node scripts/cm-model-setup.mjs show
```

向导只问模型 ID、可选强度及保存确认。只配置实际会调用的 provider。
没有固定默认模型、六用途菜单、模型排名或后台发现。模型留空会拒绝保存。
非交互配置用 `configure --provider codex --model {明确模型ID} --effort high --yes`。
取消不写文件，确认期间配置被其他进程修改也拒绝覆盖。
安全保存要求 POSIX 平台及 `/usr/bin/python3`；原生 Windows 明确返回
`model_secure_write_unavailable`，本阶段未做 Windows／Linux 实机验收。

配置位于 `~/.cm-workflow/external-models-v1.json`；`CM_WORKFLOW_HOME` 可指定隔离目录：

```json
{
  "schemaVersion": 1,
  "providers": {
    "codex": {"model": "YOUR_EXPLICIT_MODEL_ID", "effort": "high"},
    "claude": {"model": "YOUR_EXPLICIT_MODEL_ID", "effort": null}
  }
}
```

Codex 强度支持 `none/minimal/low/medium/high/xhigh`，省略时沿用适配器 `high`。
Claude 支持 `low/medium/high/xhigh/max`，省略或 `null` 时不发送强度参数。
这些是本版本适配器的参数合同，不能证明账号实际可用的模型／强度；不支持的参数明确报错。
实际生效模型保持 `unknown`，不会把配置、参数或预检冒充 provider 确认。

## 在运行中启用

本阶段接入 `cm-ai-host.mjs`／`cm-ai-drive.mjs`、batch host／driver 与 cm-fix host／driver。
在已有合法 PLAN 的 `permissions` 增加 `--external-models`；可同时增加
`--external-models-config {配置路径}` 为本次新 run 明确选择整组 provider 参数。
批次在首个成员启动前冻结整组参数，后续尚未创建的成员也读取同一批次快照。cm-fix
在原生运行配置中冻结审查 pair，根因和最终审查共用参数、各自使用新上下文。QA 修复
子运行从父运行冻结参数继承，不能替换已有 legacy 子运行配置。cm-prd 仍使用原合同。
新模式 cm-fix 创建时必须提供与 pair 匹配的 `--review-config`，实际调用仍需原逐步授权。

独立审查仍需原 preflight 和 `--review-config`；预检本身会调用外部 CLI，因此在真实账号上
可能收费，须遵守本次调用预算和授权。先生成与这组参数匹配的审查配置：

```bash
node scripts/cm-ai-host.mjs preflight --config {RUN.json} --external-provider codex > {REVIEW.json}
```

自定义配置时同时传 `--external-models-config {配置路径}`。审查和 provider 开发配置中的
显式 model／effort 必须与选中 pair 一致；冲突拒绝启动。受保护开发仍需
`--protected-config` 和 `--allow-provider-development-attempt`，检查配置可省略 model／effort，
原检查命令与权限不变。当前会话开发使用原工具桥，不产生一次额外模型调用。

新 run 冻结实际需要的 provider pair，外部开发和审查的参数、预检指纹及运行指纹一致。
`resume` 自动读取原快照，不读取新的用户默认值，禁止传入新配置文件或把旧 run 改成新模式。
以下命令只读展示运行状态、快照和逐次审查记录：

```bash
node scripts/cm-model-setup.mjs inspect-run --input {RUN.json}
```

## 中断与兼容边界

新模式按代码根持有现有 SQLite lease，并首次把代码根绑定到唯一规格根。
换用新规格根时报 `external_code_specs_conflict`，错误输出写明代码根当前绑定的规格目录名；用 `git worktree add` 另开代码工作树跑新规格，不自动改绑。
并行 batch 成员各自绑定隔离工作树；停住的成员与普通批次按同一规则处理：原始存档是已 checkpoint 的 `blocked`、且交接没有被审查用掉的改排串行第二代，其余（结果未确认、可在原运行内恢复、交接已被审查用掉）保持原工作树及 run，详见 `skills/cm-ai/references/js-host-recovery.md`。
同一候选执行器不能用换 runId、关闭新旗标、supersede 或换规格根绕过未知调用；
尚无可信终态的外部开发取消也不能作为重派依据。只读核对原调用，不改旧记录。
旧二进制不理解这些保护，因此不要混用旧执行器在同一代码根创建新运行。

未成功观测的外部审查先停为 `unknown`。worker 只在核对原 provider 线程、实际终态、
独立审查包及拥有的 POSIX 子进程组已关闭后提供收据。宿主把收据绑定到原 run 的
registered／started／result 记录，再由显式 `reconcile_review` 接纳；调用方只传原 invocationId，
不能上传收据。仅 process close、错误线程／包、缺终态或清理不确定均不能对账。

**审查进程已证明退出、又没有结论时的出口（cm-ai）**：外部模型与执行策略的审查 worker 总是先等到自己拥有的进程组关闭才报告
`process_closed`（等不到就报 `process_cleanup_unknown`）。所以结果记录里有非超时的 `process_closed`、没有最终消息、
运行存档里也没有这次调用的收据时，宿主已经有「旧调用已停」的证据，也没有结论可对账：status 的 `pendingAction` 为
`abandon_review`，`reason` 以 `review_process_exited:` 开头并写明退出码与出口。操作员先用审查的同一环境手工跑一次审查 CLI
确认能正常回答，再发送 `abandon_review`（单行 reason；v2 带固定 wire target，legacy 用 `--allow-abandon-review`）。宿主追加带
`resultDigest` 的 `review-invocation-abandoned`（原调用保留在记录里，终态记为 `abandoned`），之后 `advance` 登记新的
invocation 重派本轮审查。它与普通审查共用每轮 2 次无结论重派；用完后本运行没有可执行的操作，`reason` 写明交维护者和要附的信息。
判断只看运行存档，操作员的说明不参与：超时结束、没有观测到进程关闭、清理结果不明、已收到最终消息、工具可能已执行的越界退出
（或旧记录分不清原因）、事件流不合法，以及普通审查也不放行的其他失败码，仍停在 `unknown`，`abandon_review`／`abandon_effect`
拒绝为 `external_review_reconciliation_required`。已有收据的调用只走 `reconcile_review`。在途（宿主中途退出、结果未入存档）的审查只有一个例外：审查适配器是 Claude（`claude-review-adapter`）、存档最后一条就是本次调用的 registered 或 started、没有结果也没有收据，且宿主读进程表确认一个带 CM 审查专用参数的 Claude 进程都没有（`review-process-scan.mjs`），这时 `abandon_review` 放行，放弃记录带 `processProof`，之后 `advance` 重派一轮新审查，与其他无结论重派共用每轮 2 次。进程表里还有这类进程报 `review_process_alive`，读不了报 `review_process_unverified`，都不改存档；Codex 审查与其余在途情形照旧不放开。v2 控制策略的运行不用人发这一步：普通 `advance` 做同样的核对、并确认代码与规格没变后自动放弃（记录同样带 `processProof`）并重派，结果带 `reviewAbandonAuto`；进程还在时先等它退出，最多 5 分钟；核对不过就停住并写明原因。审查进程没有记 pid，组长已退、组员残留且命令行不带这些参数的情况看不到；审查命令关闭了全部工具与 MCP，正常不派生子进程。
旧运行存档里已有这种结果记录的，升级后同样适用，不需要改存档。

**启动失败单独归类**：审查 CLI 只输出了启动事件（或一个事件都没有）就自己以非 0 退出码退出时，结果码为
`process_failed_on_start`，类别 `reviewer_process_failed_on_start`（不再并进 `reviewer_stream_unrecognized` 或
`reviewer_exited`），`reason` 写常见原因：审查模型名在当前登录或网关下不可用、审查 CLI 未登录或没有走网关、启动参数不被当前
CLI 版本接受。没有外部模型的运行按 `review_provider_failed` 自动重派一次，外部模型运行走上面的出口。审查没有被接收的结论时，
结果记录和 status 另带 `stderrTail`／`reviewStderrTail`：审查 CLI stderr 的末尾，最多 600 个字符、单行，密钥、令牌、
带凭证的 URL、邮箱和长串不透明字符已隐去；它只供人排查，不进 `reason`、不进提醒，也不作为任何判断依据。
脱敏按已知的密钥形态处理（清单见 `runtime/js/cm-ai/review-stderr-tail.mjs` 开头），不认识的写法可能遮不住，把这段文字发给别人前请自己再看一眼。

**`external_prior_attempt_unresolved`**：外部运行守卫发现同一代码根上还有运行停在 `unknown`、有未了结的外部调用，
或同一任务的上一次运行没有了结时，拒绝在这个代码根上新建运行（包括其他任务和其他 feature）。报错的 `reason` 写明是哪个
运行（runId、任务、当前状态）挡住的以及解法：用那个运行的原配置 `--mode resume` 只读 `status`，按它的 `pendingAction` 处理
（`reconcile_review` 对账，或上面的 `abandon_review` 后重派）；status 没有可用操作时按它的 `reason` 交维护者。那个运行
了结后（对账完成，或放弃已留痕），其他任务即可照常新建。不要删除或改写它的存档。

驾驶员原 PLAN 改 `mode` 为 `resume`，增加原 `invocationId`，运行：

```bash
node scripts/cm-ai-drive.mjs --plan {PLAN.json} reconcile_review
node scripts/cm-ai-batch-drive.mjs --plan {BATCH_PLAN.json} reconcile_review
node scripts/cm-fix-drive.mjs --plan {FIX_PLAN.json} reconcile_review
```

batch PLAN 还需原 `taskKey`。QA 子运行沿原 `fix_action`，`fixOperation: reconcile_review`
及原 `invocationId`，仍核对父子关联。对账只核对原调用记录，不启动模型或预检。
可信迟到合法结果恢复原审查状态；cm-ai 可信 provider failure 对账后允许原一次预算内、
新上下文直接重试。cm-fix 对账失败只进入 `review_provider_failed` 明确阻断，未提供
重试出口。除上面「审查进程已证明退出」的出口外，无可信证据时禁止人工 abandon／recover 与自动重派。
cm-fix 的外部审查有同一个出口，条件相同（非超时的 `process_closed`、没有最终消息、存档里没有回执），用它原有的操作：
原因审查与第二轮最终审查 status 带 `reviewAbandonable`，用 `abandon_review`；首轮最终审查 status 带
`finalReviewRecoverable: true`，用 `recover_final_review`；次数沿用各自原有上限，放弃或恢复留有记录，了结后同一代码根可新建运行。
不满足条件时两者仍拒绝为 `external_review_reconciliation_required`，`progress.nextAction` 写「交维护者」。
cm-fix 的三种审查没有结论时同样保留审查 CLI stderr 的末尾（同一套截断和脱敏）：写在该次审查的 `-result` 记录的 `stderrTail` 里，
status 在 `stage: unknown` 时带 `reviewStderrTail`；只有写下了结果记录的才有（最终审查超时、取消或中途中断没有）；有没有外部模型都保留，审查给出结论时不保留。合法 `changes_requested`
保留原第二轮预算。旧无新快照的 run 保留原恢复合同，未迁移旧 run。

旧六用途设置及 task／project／global 文件只读预览，比较有效开发与审查选择，包括旧部分配置
继承的历史默认。它们不会参与新 run 自动选型：

```bash
node scripts/cm-model-setup.mjs legacy-preview --input {旧设置.json} --project {旧项目覆盖.json}
node scripts/cm-model-setup.mjs legacy-run-preview --input {旧模型运行快照.json}
```

选择相同且仅有同目录旧设置来源时，可以显式 `adopt-legacy --provider codex --input {旧设置.json}`
确认后写新文件。冲突或多来源必须用 `configure` 明确选一个 pair，不自动合并或覆写旧文件。
历史 experimental-model-v1／model-policy-v2 快照只检查快照及选择摘要，不验证执行归属；
恢复它们须使用原冻结执行器。没有迁移任何现有 run。

动态推荐已从当前范围移除；没有在线目录、付费评测、自动能力发现或后台监控。配置更改仅影响未来显式启用的
新 run。回滚时移除新 run 计划的旗标并使用原安装；已创建的新 run 继续用创建它的执行器及快照，
保留绑定和 lease 文件供核对，不删除它们来规避未结调用。
