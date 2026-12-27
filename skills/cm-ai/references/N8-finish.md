# N8: 完成

所有 feature 的所有任务完成后：

具备 `documentation_inspect` 的新 JS run 按创建时快照默认执行一次
[收尾资料核对](knowledge-closeout.md)，与下文原检查共用请求；旧 run 不自动开启。
用户要求关闭时仅在创建前设 `knowledgeCloseout:false`；不能改变已有快照或跳过必需资料。

## 1. 核验文档同步

项目文档已在最后任务的 N3、定稿 handoff 和 N4 Review 前通过 `cm-doc-syncer`
同步。此处只核验，不在已完成任务后改写项目文件：

- README 精炼更新（架构 + 业务 + 快速开始）
- `AGENTS.md` 与 `.claude/CLAUDE.md` / rules 兼容文档同步
- specs CHANGELOG 等收口元数据按日期生成，不改 requirements/design/tasks
- 文档一致性验证

文档仍需修改时保持 BLOCKED，经规格变更批准回到正常任务路径；不重开旧任务、
不扩大已批准范围、不覆盖旧 Review。生产发布和 Git 交付权限不由同步结果产生。

## 1.5 核验业务地图回写

按 `../../codebase-context/references/writeback.md` 核验本次全部 feature 的地图评估及
必要回写已在 N3、Review 前完成；无地图不能静默跳过，局部地图不能声称全仓覆盖。
允许有依据的“无需更新”或项目规则豁免；标准目录实际更新时核验 `dev回写` 条目。
缺评估、待同步或审后漂移保持 BLOCKED，不在此处绕过已审查的项目文件快照补写。

## 1.7 最终工作树与交付策略

对每个代码项目分别回读有效 `DELIVERY_MODE`，执行 `git diff --check` 并核对 N8 新变更：doc-syncer 只能
产生 specs 收口元数据；若出现新的项目文档、源码、配置或依赖变更，说明有修改绕过任务审查，立即
`BLOCKED`。然后按唯一分支收口：

- `diff`：不 commit、不 push、不创建 MR；输出基线 SHA、`git diff --stat` 和完整
  diff 位置。工作树 dirty 是预期交付，但不得含开工前用户改动之外的范围外文件。
- `branch`：显式 stage N8 生成的文档/specs 文件，`git diff --cached --check` 后补一条
  `docs: sync CM workflow artifacts` 提交；确认工作树只剩开工前用户改动。停在本地分支。
- `draft-mr`：先完成 branch 收口。只有一个代码仓库时，先按
  [delivery-handover](delivery-handover.md) 位置 A 转交一次：结果是 `outcome: pr` 就算本条已完成，
  不再要授权；其余结果按该文件处理，说“照 N8 原文走”时才往下做。原文：逐仓库展示 remote、
  branch、目标分支和将执行的 push/MR 命令，**取得本次明确授权**后才执行。GitHub 使用 `gh pr create --draft`，GitLab 使用
  `glab mr create --draft`；CLI/remote/权限缺失则 `BLOCKED` 并保留本地分支。push 与
  MR 各自成功后才写 `delivery/push`、`delivery/pull_request`，不得以配置代替授权或
  伪造远端结果。

branch/draft-mr 在写 `run_done` 前必须确认每个代码仓库的 CM 变更已全部进入可回溯
commit；diff 模式则逐仓库确认没有新 commit。specs 位于代码仓库外时单独报告其落盘
路径，不尝试从代码仓库 stage 跨仓库文件。该门禁防止 doc-syncer 在“全部完成”之后
留下未交付变更。

## 2. 生产发布待决清单

**前置**：项目存在部署或平台发布形态才执行本步。信号包括 Dockerfile / CI 配置 /
部署脚本、`{SPECS_DIR}/RELEASES.md`，以及已确认的 App/微信小程序交付形态（小程序可
由 `project.config.json` + `app.json` 或跨端微信构建目标识别）。**纯本地工具、库等
无发布形态的项目 → 跳过**，总结中输出一行 `🚀 发布清单: 跳过(无发布形态)`。

调用 `cm-devops-engineer` skill **编制**（只编制，不执行生产发布）。**staging 验证状态的数据源是 `{SPECS_DIR}/RELEASES.md`**，不凭记忆：

- 已通过 staging 验证的 feature 清单及版本（读 RELEASES.md）
- 生产迁移清单与执行顺序（含备份点）
- 新增环境变量清单（值由人在生产环境配置）
- 回滚预案位置

微信小程序另外读取 `../../cm-miniprogram-engineer/references/release-checklist.md`：
即使尚未上传体验版，也要编制主体/类目、隐私权限、域名环境、L1–L3 证据和提审材料
待决项；`RELEASES.md` 不存在时明确写“体验版未上传”，不得把 N6 模拟器结果伪装成
staging/体验版验证。

**生产发布由人决策触发**，不属于本流程的自动动作。

## 3. 度量汇总

读取 `{SPECS_DIR}/METRICS.md`，**只统计本次执行涉及的 feature 的行**（按 Feature 列过滤——防止历史批次数据混入本次门槛对照），全量历史另起一行标注"累计"。输出：

```text
📊 度量汇总
任务: {N} 个 | 人工介入均值: {x} 次/任务 | 一次通过率(复审仅1轮): {x}%
独立审查拦截: 共 {N} 条 | QA: 触发 {N} 次/通过 {N} | 总耗时: {x}
💰 成本: 从当前运行时的 usage/成本面板取得；不可用则记「未采集」
```

**审查凭证对账**：tasks.md 全部 `[x]` 任务 ↔ `{SPECS_DIR}/.reviews/` 凭证一一对账，缺失项列入度量汇总（`⚠ 审查凭证缺失: T-xxx,...`，全齐则 `审查凭证: {N}/{N} 齐`）——中途漏网的审查，收尾必须暴露，不许无声混过。
显式重跑后的旧凭证位于 `.reviews/.superseded/`，仅作历史；对账只认当前文件名下的新凭证，不能用归档回执补齐当前任务。

**临时资源对账**：读取当前 run 的项目权威日志，按 `resource_id` 对账
`resource/acquired`、`resource/released` 与 `resource/cleanup_failed`。只有同一
资源最后状态为 `released` 才算闭环；存在未释放或清理失败资源时输出清单、将状态
改为 BLOCKED，并且**不得写 `run_done`**。没有 resource 事件的历史运行保持兼容。

**运行日志收口**：按 `../../../runtime/logging.md` 写 `run_done` 终态事件，使项目日志与
全局索引同时收口；然后报告 `运行日志.jsonl`、全局 run 文件路径与项目日志行数。
提醒用户反馈问题时连同 METRICS.md 一起带回，只报告，不清理不截断。

**授权交付**：`run_done` 写入后，按 [delivery-handover](delivery-handover.md) 判断要不要转交（JS 驱动时在这里
调用一次；走过 1.7 位置 A 的，满足位置 B 的条件才调用第二次），并把结果写进总结的 `🚚 交付` 行；
不调用时这一行写原来的结果。

**成本落盘（灰度门槛「单任务成本 < 人工工时」的数据源）**：如果当前 Codex/Claude 界面提供 usage 或会话费用，将总费用与总耗时写入 `{SPECS_DIR}/度量汇总.md`（`成本: ${x} / {N} 任务 ≈ ${x/N} 每任务`）；无法获得就标注 `成本: 未采集`，不许编造。

## 3.5 复盘提示

写完 `run_done` 后运行 `node "{CM_WORKFLOW_ROOT}/scripts/cm-matt-skills.mjs" status`（只读，不装）。
先判命令结果，再判状态，写成总结里的 `🔁 复盘` 行。固定命令指
`node "{CM_WORKFLOW_ROOT}/scripts/cm-matt-skills.mjs" install`；「输出里的安装命令」指 `recommended skills install` 那一行里的命令，没有这一行就用固定命令。
1. 命令没跑起来、退出码非 0、或输出里没有当前运行时的 `recommended skills [claude|codex] N/M author versions` 行
   →「无法确认作者版 `retro` 状态；可选安装：{固定命令}」。
2. 命令正常，再看当前运行时下有没有 `retro:` 状态行：
   - 没有（即已装作者版）→「可运行 `/retro`（Codex `$retro`）看这一轮哪些错该交给脚本拦、哪些该写进指引」；
   - `retro: missing` 或 `retro: same name, different content` →「未装作者版 `retro`；可选安装：{输出里的安装命令}」；
   - `retro: cannot be read` →「无法确认作者版 `retro` 状态；可选安装：{输出里的安装命令}」。
只提示，不运行 `retro`，不代为安装，不读取作者技能内容；该行不影响完成状态和 `run_done`。
`runtime/project-learning.md` 已借鉴它「机械性错误交给脚本」的分类，`retro` 是面向整个环境的全量版本。

## 4. 输出总结

```text
🎉 全部完成

📂 Features: {完成数}/{总数}
📋 总任务: {完成数}/{总数}
📝 文档同步: 已完成
🔎 收尾核对: {按原结果附六行报告，或未完成原因/已关闭；不能据此代替 Review/QA}
🚚 交付: {diff/branch 的本地结果 | 草稿合并申请 {URL} | 已合并 {提交号} | 没做成：{原因}}
🚀 生产发布待决清单: 已编制，等待人工决策
🔁 复盘: {按 3.5 的结果写一行}

各 Feature 摘要:
- 1.{name}: {N} 个任务 ✅ (发布验证: {staging/体验版已验证 | 未执行/待人工 | 不适用})
- 2.{name}: {N} 个任务 ✅ (发布验证: {staging/体验版已验证 | 未执行/待人工 | 不适用})

会话边界：换新会话。
新会话里运行：{下一个单任务或 feature 的 $cm-ai 入口；没有下一项时写「无，本轮已全部完成」}
原因：{一句话，例如「本运行记录已全部落盘，下一项是新单元」}
```

最后三行是会话边界结论，每次都输出，批次只在整批结束后输出。按顺序取首个命中：用户还要在本会话讨论本次结果 → 结论行改为 `会话边界：继续本会话。`；用户拒绝换会话或宿主开不了新会话 → 改为 `会话边界：留在本会话（{原因}）。`；其余用上面的默认三行。前两种只删「新会话里运行」那一行，保留「原因」行。JS 驾驶员还会多打一行「交接摘要：…」，一并原样放在最后。
判断表见 `runtime/model-efficiency.md`「Session boundary」。走 JS 驾驶员时，驾驶员在 `run_done` 后把默认三行打印到标准错误输出；默认分支原样放在回复最后，例外分支按上面规则改写。
