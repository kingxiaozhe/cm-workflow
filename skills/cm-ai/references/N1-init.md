# N1: 初始化

1. 从 `用户本轮输入` 提取 **specs 文件夹路径** 和 **代码项目路径**（可多个），立即运行正式
   JS admission（纯只读）：

   ```bash
   node {CM_WORKFLOW_ROOT}/scripts/cm-ai-admission.mjs \
     --specs-dir {SPECS_DIR} \
     --code-project {CODE_PROJECT_ONE} \
     [--code-project {CODE_PROJECT_TWO} ...]
   ```

   只接受其结构化 `state`、`reason`、`features`、`nextTask` 作为 N1/N2 选择结果；非零退出或
   `state: blocked` 必须停止，不能退回人工目测放行。多个代码项目逐一经过同一 admission，
   任一项目阻断或下一任务不一致时整体阻断。若规格尚待审批，先按下方入口闸取得真实
   人工决定并调用下方 `--approve` 写入口（内部会重跑准入）；普通“继续”不得改写审批状态。
2. 使用 admission 返回的编号 feature 顺序，不再另写一套扫描/依赖选择规则；进入
   每个 feature 时保存完整目录名为 `FEATURE_DIR`（如 `1.login`），仅把去掉编号的
   名称保存为 `FEATURE_SLUG`（如 `login`）。前者只用于规格文件路径，后者用于
   handoff/review 证据名，二者不得混用
3. 每个 feature 目录须含 requirements.md、design.md、tasks.md
   - `test-cases.json` 为可选 AI 测试合同；存在时读取
     `../../../runtime/test-contract.md`，运行 `scripts/validate-test-cases.mjs`，
     并核对 `acIds`/`taskIds` 引用在本 feature 三件套中真实存在
4. 按 `runtime/project-context.md` 加载项目上下文：Codex 的 `AGENTS.md` 指令链优先，再读兼容的 `.claude/CLAUDE.md` 与相关 `.claude/rules/`（0→1 项目可能都不存在，跳过不报错）
5. 加载 `{SPECS_DIR}/LESSONS.md`（架构决策和踩坑记录，开发时必须参考）；**文件不存在（全新 specs 首次运行的常态）→ 按 0 条处理，不报错不中断**，首个任务的 N5 会创建它
6. 验证各代码项目路径存在，**空目录按信号处理**：
   - 空目录 + specs 含 `0.bootstrap` → 0→1 已在规格期人工确认，直接执行
   - **空目录 + specs 无 `0.bootstrap` → 矛盾信号，必须暂停询问**：specs 是按存量项目生成的，但目录是空的——"需要先 clone 项目？（clone 完成后回复继续）还是这就是新项目？（specs 上下文有毒，需重跑 $cm-prd 走 0→1 分支）"两种回答都不得跳过：clone 场景等用户，重跑场景中止
   - **非空目录 + `0.bootstrap` 存在且其脚手架任务（T-001）未完成 → 矛盾信号，必须暂停询问**：规格期确认的是 0→1，但目录里已有项目（用户事后 clone 了？）——"继续 0→1 会在现有项目上覆盖生成脚手架。是改用现有项目？（需重跑 $cm-prd 按存量项目生成规格）还是目录内容可弃、继续 0→1？"不确认不得执行 T-001

路径验证通过后立即按 `../../../runtime/logging.md` 写 `run_start`；断点恢复会复用
`{SPECS_DIR}/.cm-run.json` 中仍为 running 的 run id，不另开重复运行记录。

随后从代码项目根读取 `{CM_WORKFLOW_ROOT}/scripts/cm-workflow-config.mjs` 的有效配置，
至少解析本轮会用到的角色、`route_state`、workflow profile 与 `policies`。配置缺失
使用内置默认值；配置错误阻断本次运行并报告字段路径。这里只记录请求路由，不把模型
别名当成已观测的后端模型。Profile 只决定测试优先级，不改变 N1–N8：
`java-backend` 优先命令/API/数据库回归，`web-frontend` 优先构建/交互/browser，
`cm-default` 按通用顺序。

## 规格审批入口闸（先于一切预检）

以 JS admission 的结果为准；模型不得自行拼写或修改 `.cm-specs-status`：

- `ready` / `complete` → 沿用现有准入结果；旧版无 `specFiles` 的文件仍可读取，不在本节点自行补造批准证据。
- `awaiting_spec_approval` 且 `node {CM_WORKFLOW_ROOT}/scripts/cm-autonomy.mjs` 显示常设授权开着 → 先按 [standing-initial-approval](standing-initial-approval.md) 运行 `--approve --standing-initial`；写入成功按下文继续，返回 `approveRefused` 才走下一条。
- `awaiting_spec_approval` → 展示规格摘要卡（无卡时可现场汇总，但不得据此生成或替换 `summaryDigest`），请用户明确回复“开始”。JS 仅接受“开始”“开始吧”“可以开始”“确认开始”“开始执行”“现在开始”“可以，请开始开发”“开工”“开工吧”“批准开工”“同意开工”“批准开始”“同意开始”，可带尾部中英文句末标点和空白，字词之间的逗号、顿号、句号和空白不影响识别（“批准，开工”等于“批准开工”）；泛化授权语（“继续”“可以”“好”“好的”“OK”“按最优解处理”“你看着办”“行”）仍不构成审批，未命中时明确提示回复“开始”（实跑失守：泛化授权曾被误视为审批通过）。
- 取得明确回复后运行以下写入口，`--approval-response` 传用户原话；多个代码项目全部传入：

  ```bash
  node "{CM_WORKFLOW_ROOT}/scripts/cm-ai-admission.mjs" \
    --specs-dir "{SPECS_DIR}" --code-project "{CODE_PROJECT_ONE}" \
    [--code-project "{CODE_PROJECT_TWO}" ...] \
    --approve --approval-response "{用户原话}"
  ```

- `--approve` 不接受 `--yes`；只读调用的 `--yes` 也不写审批位。
- 只有 `awaiting_spec_approval` + `explicit` 且 reason 为 `approval_write_required`、`spec_features_changed` 或 `test_cases_changed` 才写；其余返回原准入结果及 `approveRefused`，不得手改 JSON 绕过。
- `blocked/spec_drift` → 先按下节「执行中补正分级」运行 `inspect`；0/1 级按该节换绑，2 级保留原状态，要求用 `$cm-prd --change` 说明变更并重新发布摘要。不得手改 `awaiting_review` 或刷新 manifest。manifest 先于测试合同校验，测试合同修改也可能先触发 `spec_drift`。

共享 JS writer 生成 `features`、`specFiles`、`testCases` 和审批记录，原样沿用旧 `summaryDigest`，缺失时写 `null`。
写完返回重跑准入的结果；只有 `ready` 才进入开发，写成 approved 不代表其他检查已通过。
只有本次审批写入成功才记录 `spec_lifecycle/approved`；拒绝或只读查询不伪造审批事件。
需要单独核验批准 manifest 时，可只读运行 `python3 {CM_WORKFLOW_ROOT}/scripts/cm-spec-manifest.py {SPECS_DIR} --status-file {SPECS_DIR}/.cm-specs-status`；失败不授权改写。
N5/N6 的任务与 AC checkbox 变化仍由现有 manifest 规范化处理，文案、ID、设计和测试合同变化继续受准入保护。

## 执行中补正分级

首次请用户回复“开始”时，摘要卡末尾加一行：「执行中的补漏（不改需求、设计和验收标准）由独立审查者审过后自动生效，你会收到通知。」
用户要逐次批准时，写入口加 `--no-spec-amend`。批准写入同时保存 `{SPECS_DIR}/.cm-specs-approved.json` 快照，后续补正与它比对。

开发中途改了规格（准入报 `awaiting_spec_approval` 且此前已批准过，或 `blocked/spec_drift`）→ 先只读运行：

```bash
node "{CM_WORKFLOW_ROOT}/scripts/cm-spec-amend.mjs" inspect --specs-dir "{SPECS_DIR}"
```

| `tier` | 含义 | 动作 |
| ---- | ---- | ---- |
| `0` | tasks.md 只追加了「版本」表格行 | `apply --reason "{原因}"`，不审查、不问用户 |
| `1` | 需求、设计、已有用例、已完成任务都没变；新任务引用已有 AC | `prepare --out {空目录}` → 把 `review-prompt.md` 交新上下文审查者 → `apply --reason --review-output {审查完整输出} --reviewer "{审查者与模型}"`；生效后下一条消息告诉用户改了什么，不等回复 |
| `2` | 其余一切，或快照缺失/不符、策略关闭、本次人工批准后已补正 3 次 | 回到上节：展示摘要，请用户回复“开始” |

- 审查者不能是写补正的会话；宿主要求跨工具审查时按宿主规则选审查者。审查判 `changes_requested` 或摘要不符时 `apply` 拒绝，转 2 级。
- `apply` 只换绑规格批准，保留原 `approval.response`；在途运行仍按 `js-host.md` 的 `spec_rebind` 规则换绑或重做。
- 不得手改 `.cm-specs-approved.json` 和 `~/.cm-workflow/spec-approvals/` 下的批准台账；被改过即失效，退回 2 级。`apply` 报 `spec_approval_busy` 时等对方批准结束再试，不删锁文件；持续报错时把 `.cm-specs-approval.lock` 与 `.cm-specs-approval.lock.reclaim` 里的 pid 告诉用户，由用户确认没有批准或补正在运行后自行删除（崩溃遗留不自动清理）。
- 机器条件与理由见 [spec-amendment-tiers](../../../docs/proposals/spec-amendment-tiers.md)。快照与回执只绑定内容，不证明是谁写的，保障级别同 `.cm-specs-status`（实跑教训：wue、aihot-dev 两个会话 17 次“开始”里 16 次是开发中补规格）。

多任务批次的并行组提议规则见 `js-host.md` 第 3.1 条；本兼容流程不自行发明并行判定。

> 这是**入口授权门**（人把关方案端），不属于"暂停仅灾难级"约束的中途暂停，也不计入 METRICS 人工介入。实跑教训：没有这道闸，prd 生成完会被一句"继续"顺势带进开发，人审形同虚设。

## 独立审查通道预检

开工前按 `runtime/review.md` 探测能否建立**与实现者不同上下文**的审查通道，而不是检查当前进程是否叫 Codex：

- 项目声明审查者为 `claude-cli`（含 `claude-only`）→ 只探测全新 Claude CLI 审查进程，不探测 Codex；不可用即暂停
- 其余情况：可创建 fresh Codex 子代理/独立线程 → 作为主通道
- 子代理不可用，但可以安全启动隔离的 `codex` CLI 审查会话 → 作为备用通道
- 两者都不可用 → 暂停新开发，已有实现保持待审并说明通道失败原因；不论任务风险高低，都不能用 `self-degraded` 诊断代替独立审查或进入成功收尾

Codex 与 Claude 两条通道都由 protected host 实际启动并回收 V3 凭证；凭证标明实际审查端，不能把
Claude 结果标成 Codex 通过门禁。通道不可用不算代码 finding，不消耗实现审查轮次。

## Git 前置检查（字段优先，询问兜底）

从有效配置保存 `DELIVERY_MODE=diff|branch|draft-mr`，其分支优先于历史默认行为：

- `diff` → 串行执行，不安装提交 hook，不自动 commit/push/MR；N8 交付最终 diff。
- `branch` / `draft-mr` → 使用任务级 commit。当前在 `main`/`master` 等保护分支时，
  基于当前 HEAD 创建 `cm/{首个feature}-{run短id}` 本地分支；已在非保护分支则沿用，
  不覆盖或切走用户已有改动。`draft-mr` 的远端动作留到 N8 再取得明确授权（例外见 N8 1.7）。

**先按项目上下文合同读「版本控制」字段**（优先 `AGENTS.md`，兼容 `.claude/CLAUDE.md`；$cm-init 或 bootstrap 已确认并落盘）：

- `remote` / `local` → 按 `DELIVERY_MODE` 执行；仅 branch/draft-mr **顺手装双保险 hook**：`{CM_WORKFLOW_ROOT}/templates/hooks/pre-commit-cm-task-check` 存在且代码仓库 `.git/hooks/pre-commit` 未装 → 复制安装（默认警告模式，不阻断），输出一行 `🪝 任务标记双保险已装(警告模式)`
- `none` → `delivery: diff` 时进入 **NO_GIT 降级模式**：N5 跳过 git、doc-syncer 用文件扫描、审计链降级为 METRICS + tasks 勾选；配置为 branch/draft-mr 时直接 `BLOCKED`，不得声称能交付分支或 MR

**字段不存在时**（项目未经 init 的兜底路径）：

- 有 git 仓库 → 继续，并建议补跑 $cm-init
- 无仓库但存在 `0.bootstrap/` 且任务含脚手架/git init → 跳过询问，交给 T-001
- 无仓库且非上述 → 问一次"git init？（推荐）/ 不使用版本控制"，**答案由主流程回写 CLAUDE.md 版本控制字段**（决策落盘，任何后续运行不再询问）

## 可视化入口提示（N1 输出末尾，一次性）

N1 完成、进入 N2 之前，在输出末尾打印一行可视化入口（存在 `{CM_WORKFLOW_ROOT}/templates/pixel/` 时才打印）：

```text
🎮 想看像素流水线？另开终端: {CM_WORKFLOW_ROOT}/templates/pixel/cm-pixel.sh
   浏览器版: {CM_WORKFLOW_ROOT}/templates/pixel/serve.sh {SPECS_DIR} （地址加 ?demo 可先看演示）
```

只在 N1 打印一次，不重复——入口可发现性问题的修复（实测反馈：用户不知道要手动启动）。

## 0.bootstrap 优先规则

存在 `0.bootstrap/` 且其中有未完成任务 → **无条件最优先执行**，完成前不进入任何业务 feature。它落地项目骨架、`AGENTS.md` 与 `.claude/` 兼容规范；完成后 N7 从磁盘重载新上下文。
