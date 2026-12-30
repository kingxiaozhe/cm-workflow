# 修复步骤参考本轮新建的测试时，复盘报 invalid_baseline

- 状态：已修复；Sonnet 5.6（medium，全新上下文）全审一轮通过，零阻断
- 流程：`cm-fix` 手工七步（本仓库没有独立规格目录，未建 JS 运行）

## 现象

一次真实 `cm-fix` 运行的 `repair.requirements` 列了本轮新建的回归测试文件。建运行、红灯、
基线、修复、回归全部通过，到 `retrospective` 才报 `invalid_baseline`，只能重开，白跑约 13 分钟。

## 复现

按描述一次命中。`scripts/cm-fix-host-review.test.mjs` 的完整流程夹具把 `regression.mjs`
加进 `repair.requirements`：修前四种宿主与审查组合都在 `retrospective` 报 `invalid_baseline`。

## 根因

`composeFixReviewBaseline` 把写测试前的快照与修复前的快照合并，参考文件取两边并集。
新建的测试在写测试前的快照里不存在，而快照校验要求每个参考文件都有原文，所以合并结果必然无效。

## 修法

合并时，去掉「写测试前不存在、且属于写测试范围」的参考文件。它本来就在审查范围内，
审查包照样带全文（改动前为空）。

- 测试原本就存在时保留参考，合并结果与摘要不变，旧运行可照常重放。
- 被去掉的组合过去必然失败，不存在已成功落盘的旧记录。
- 放弃方案：建运行时拦下并报错。这种写法本身合理，拦下只是把麻烦转给使用者。

## 波及面

只影响 `cm-fix` 的复盘、最终审查和第二轮返修所用的合并快照。写权限、审查门禁、轮次上限不变。

## 回归

- `scripts/cm-fix-review-baseline.test.mjs`：新建与原有测试各一份，核对范围、参考和审查包内容。
- `scripts/cm-fix-host-review.test.mjs`：完整流程走到底，含中途重开。

## 复盘与地图

已复盘，无新增项目教训。本仓库无业务地图，公开架构不变，无需更新。

## 审查留下的建议

P3：仓库测试还没覆盖「首轮新建测试列为参考，再走第二轮返修」。审查方用三条临时探针实测该路径正常，
以后可在 `scripts/cm-fix-test-extension.test.mjs` 补一条。
