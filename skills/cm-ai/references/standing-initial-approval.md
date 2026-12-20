# 常设授权批准新规格（首次批准）

> N1 入口闸遇到 `awaiting_spec_approval`、且 `cm-autonomy.mjs` 显示常设授权开着时读取。其余情况照 N1 原规则请用户回复“开始”。

```bash
node "{CM_WORKFLOW_ROOT}/scripts/cm-ai-admission.mjs" --specs-dir "{SPECS_DIR}" \
  --code-project "{CODE_PROJECT}" [--code-project ...] --approve --standing-initial
```

不带 `--approval-response`、`--yes`、`--expect-revision-digest`、`--standing-authorization`（同时给为参数错误，退出码 2）。

## 放行条件（全部满足才写审批位）

1. 常设授权开着（`~/.cm-workflow/autonomy.json` 有效）。
2. 准入原因只限 `approval_write_required`、`spec_features_changed`；`test_cases_changed`（已批准功能的测试合同被改）要用户确认。
   规格状态是 `awaiting_review`、`approval` 为空。「新规格」含已批准项目里追加的功能。
   **变更提案靠旧功能字节核对拦住**：已批准功能的规格须与 `.cm-specs-approved.json` 记录的上次批准一致，改过就拒（变更提案走 `--standing-authorization`）。
   状态带遗留的 `revisionDigest`、但快照有效且旧功能未改时照常放行；带 `revisionDigest` 而快照缺失或读不出时拒绝，因为无法证明旧功能未改。
3. cm-prd 发布摘要时写下的 `.reviews/prd-standing-eligibility.json` 存在、`version` 为 1，`summaryDigest` 与状态一致，`specFilesDigest` 等于状态 `specFiles` 的摘要。
4. 写入前磁盘规格与状态 `specFiles` 一致（写入器改名前再核一次）。

批准记录写 `常设授权（{开启时间}）：{开启原话}（新规格首次批准，守卫已满足）`，不冒充用户原话；成功后照 N1 记 `spec_lifecycle/approved`。

## 被拒原因码

| `approveRefused` | 含义 | 怎么办 |
| ---- | ---- | ---- |
| `standing_authorization_off` | 常设授权没开 | 展示摘要卡，请用户回复“开始” |
| `standing_initial_not_eligible` | 没有资格标记、格式不对、状态不是待审，或已批准功能被改过 | 同上；摘要卡里写明 cm-prd 给出的「为什么没自动开工」 |
| `standing_initial_stale` | 标记不是这次发布的规格，或发布后规格又改过 | 同上；不手改标记或状态 |
| `standing_initial_not_applicable` | 与原话或变更提案参数混用、带变更标记却没有批准快照，或准入原因是 `test_cases_changed` | 混用就去掉多余参数；变更提案走 `--standing-authorization`；其余请用户回复“开始” |
| 其他（`revision_changed_during_approval` 等） | 原写入门禁拒绝 | 按 N1 原规则处理 |

## 为什么这样定

- 资格由 cm-prd 在发布时按摘要判定（阻断、风险卡、机械自检、自检修订、窄审带风险继续、设计风险信号、待拍板取舍、开放问题与风险是否写「无」、前序批次），cm-ai 只读落盘标记，不复制判定。
- 标记绑定本次摘要和规格清单；任何一项对不上都按不放行处理，宁可停下等人。
- 标记不进入摘要证据，有无标记不改变 `summaryDigest`；它只能放行，不能改写或补造状态文件。
