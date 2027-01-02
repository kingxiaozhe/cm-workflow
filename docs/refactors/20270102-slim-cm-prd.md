# cm-prd 主文件瘦身

- 日期：2027-01-02　流程：cm-refactor 轻量道　基线提交：`61c282b`
- 起因：`skills/cm-prd/SKILL.md` 有 40,668 字节，略超 Codex 单条命令输出约 1 万词元（约 4 万字节）的上限，整份打开时中间几行可能被截掉。该上限按 Codex 的规则推算，没有实跑 Codex。
- 范围签核：用户在当前会话回复“同意开工”，同时批准 DEV-001。

## 改了什么

| 内容 | 原位置（行） | 新位置 | 何时必须读取 |
| ---- | ---- | ---- | ---- |
| HTML 原型遍历协议 | 112–120 | `references/ui-baseline.md`「Step 1」 | 需求材料含 HTML 交互原型 |
| UI 设计基准 | 266–285 | `references/ui-baseline.md`「Step 8.5」 | feature 涉及页面/界面，写 design.md 之前 |
| 任务清单模板与拆解原则 | 386–450 | `references/task-breakdown.md` | 新建、轻量、变更模式写 tasks.md 之前 |

三段都是原文搬移。主文件新增四处指路句，其中一处在「模式判断」，让变更模式也读到搬走的规则。

## 指标

| 指标 | 改前 | 改后 |
| ---- | ---- | ---- |
| `cm-prd/SKILL.md` 字节数 | 40,668 | 30,184 |
| 超过 36,000 字节的 `SKILL.md` | 1 | 0 |

新增 `scripts/cm-skill-size.test.mjs`：拦住超过 36,000 字节的 `SKILL.md`，并核对 `cm-prd` 的指路句和目标文件都在。

## 等价验证

把搬走的段落放回原处后，主文件与基线逐字节相同；其余 13 份 `references` 未改动。判官与改坏核对见 [judge-report.md](slim-cm-prd/judge-report.md)。

局限：这只证明文字没变。模型到了对应步骤是否真的去打开新文件，靠指路句约束，没有用真实模型跑过。

## 偏差

- DEV-001 | 2027-01-02 | 新增两份文件按规模门应走批量道，改走轻量道，跳过规则手册与双译对比；独立审查仍按全审 | 用户批准

## 未修缺陷与教训

- 本次没有发现需要另修的缺陷。
- 已复盘，无新增教训：体积约束由上面的检查守着。

## 独立审查与待办

Sonnet 5.6（推理强度 medium）全新上下文子代理全审一轮：批准，阻断问题 0。三条 P3 建议均判为不阻断，留待下次一起改：

1. `scripts/cm-skill-size.test.mjs` 对两份新文件只查非空，可各断言一两个关键句。
2. `references/change-mode.md` 的 C6、C7 可各补一句指路，现在只写在主文件「模式判断」。
3. `skills/cm-ai/references/js-host.md` 引用「验证按风险分层」时仍写 cm-prd Step 10，可直接指向 `task-breakdown.md`。
