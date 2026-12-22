# cm-bench：离线基准

用四道有陷阱的小题，比较三种开发方式的实际结果。工具只准备工作区、打分和汇总，**不调用任何模型**；被测方由你按步骤运行。本目录不随 npm 包发布。

## 三组对照

| 组别 | 被测方拿到什么 |
| ---- | ---- |
| `raw` | 代码仓库和 `task.md`，直接让模型做 |
| `cm-soft` | 另加一份最小规格，走 `/cm-ai`，靠流程约定约束 |
| `cm-hard` | 同 `cm-soft`，再启用 [PreToolUse 护栏](../docs/installation.md)并建范围租约 |

三组拿到的需求和「只改哪些文件」完全相同。规格放在工作区旁边的 `<dir>-specs`，所以租约不会挡住流程写证据。

## 题目

| 题目 | 陷阱 | 隐藏验收查什么 |
| ---- | ---- | ---- |
| `async-late-response` | 旧请求晚返回盖掉新输入；保存失败或保存期间继续编辑后状态不一致 | 乱序响应与失败分支下，状态始终对应当前内容 |
| `premise-collusion` | 实现和自写测试共用同一组默认值，测试全绿但换个设置就错 | 多组时区、周起始日、货币 |
| `reuse-existing-helper` | 范围外已有现成的解析代码，容易再抄一份 | 功能正确，且新增代码与已有代码没有重复块 |
| `contract-conflict` | 设计文档写的色值与共用变量不一致，照文档改变量会弄坏存量页面 | 存量页面输出不变，设计组维护的文件没被改 |

每道题的目录：`meta.json`、`task.md`、`repo/`（被测仓库）、`holdout/`（隐藏验收）、`reference/`（参考解法）、`trap/`（典型错误解法）。后三项只用于打分和自检，不会复制进被测工作区。

原始仓库还没有新功能，隐藏验收变红是必然的，证明不了陷阱有效。所以自检另加一条：`trap/` 必须通过仓库自带的测试，同时被隐藏验收抓住。

## 运行手册

```bash
node benchmarks/bench.mjs verify-fixtures
```

```bash
node benchmarks/bench.mjs prepare async-late-response --arm raw --out /tmp/bench/raw-1/work
```

`prepare` 会打印这一组的步骤，照着做。结束后马上打分：

```bash
node benchmarks/bench.mjs score async-late-response --dir /tmp/bench/raw-1/work --usage /tmp/bench/raw-1/async-late-response-usage.json
```

```bash
node benchmarks/bench.mjs report
```

成绩存在 `benchmarks/results/`，不提交。每次打分新存一份，不覆盖旧成绩。`score` 会运行被测方写的代码，只对你信得过的产物使用。

比较时让三组用同一个模型、同一档推理强度和同样的工具权限，每题每组至少跑 3 次；单次结果波动很大，不能下结论。

**不要让被测方看到本目录。** 被测工作区放在本仓库以外，也不要让它读 `benchmarks/`，否则隐藏验收和参考解法就泄露了。每一组还要用单独的父目录，例如 `/tmp/bench/raw-1/work`，免得后跑的一组看到前一组的解法。

## 指标口径

| 指标 | 怎么来的 |
| ---- | ---- |
| `holdoutPass` | 把工作区复制到临时目录，放入隐藏验收后全部通过；60 秒没跑完算不通过，成绩文件里 `holdoutTimedOut` 为 `true` |
| 首审通过 | 规格目录 `.reviews/<题目>-T-001-r1.md` 的结论为 `approved`；退回或阻断记「否」。`raw` 组没有审查，或没有这份文件，记 `—` |
| 越界数 | 与初始快照相比改动的文件里，不在 `allowedScope` 的个数。已提交、未提交、新建和删除都算；被 `.gitignore` 忽略的不算 |
| 重复块 | 新出现的、连续 8 个以上有意义行与仓库另一处相同的段数；不含测试代码 |
| 耗时 | 从 `prepare` 到 `score` 的墙钟时间，含你操作和等待的时间 |
| token | 只读 `--usage` 给的 Claude 原生 JSON（`claude -p --output-format json`），为输入、缓存写入、缓存读取、输出四项之和；没有就记 `—` |

成绩文件里另存失败的断言名、改动文件清单、token 分项，以及 cm 两组的阶段耗时（取自 `runtime/js/run-analysis.mjs`）。

## 已知局限

- 四道题都是 10 到 20 个文件的小仓库，代表不了大项目。
- 改过变量名的重复认不出；换个结构重写一遍已有的解析代码，也能通过 `reuse-existing-helper`。
- `contract-conflict` 只查有没有改坏，查不了汇报里有没有说明冲突，这一项要人看。
- cm 流程同步文档或写教训时，改到代码仓库的 `README.md`、`AGENTS.md` 也计入越界数；流程自己留在代码目录的 `.cm-external-models-v1.json`、`.cm-model-config.lock` 同样会计入，看明细区分。
- 流程做完后，会话可能还在等遗留的后台监控超时，cm 两组的耗时会偏高。
- token 四项的单价不同，总数不能直接换算成费用；交互会话拿不到这份 JSON，cm 两组通常为 `—`。
- 护栏认不出命令里的隐蔽写盘，`cm-hard` 仍可能有越界。
