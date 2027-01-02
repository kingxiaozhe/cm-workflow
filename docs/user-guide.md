# CM Workflow 使用手册

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="../assets/docs/user-guide-hero-mobile.svg">
    <img src="../assets/docs/user-guide-hero.svg" width="100%" alt="CM Workflow 使用手册：从当前目标出发选择正确命令">
  </picture>
</p>

<p align="center">
  <a href="#我现在该用哪个命令">命令选择</a> ·
  <a href="#第一次完整开发">首次开发</a> ·
  <a href="#六条常见任务路线">常见路线</a> ·
  <a href="#cm-test-到底会测试什么">测试说明</a> ·
  <a href="#我现在走到哪一步了">状态恢复</a> ·
  <a href="#常见卡点">常见卡点</a>
</p>

这不是一份需要从头背完的命令字典。每次回来时，先判断自己**现在想做什么**，再从对应入口开始。

> **记住三条就够了：** 一个代码项目通常只需运行一次 `$cm-init`；新需求先 `$cm-prd`、人工确认后再 `$cm-ai`（常设授权开着且规格无风险点时不等你回复“开始”，直接开工）；`$cm-test` 默认只报告问题，真正修复使用 `$cm-fix`。

## 先确认你的运行环境

本文示例默认使用 Codex。Claude Code 使用同一套工作流，只需替换命令前缀：

| 环境 | 命令写法 | 示例 |
| --- | --- | --- |
| Codex | `$cm-*` | `$cm-check`、`$cm-ai` |
| Claude Code | `/cm-*` | `/cm-check`、`/cm-ai` |

安装后必须新开会话，再运行 `$cm-check`。如果检查通过，就不需要每次任务都重复执行它。

`cm-check` 默认先查 npm 稳定版，有新版就升级已管理的插件，再检查升级后的目录，
不需要另加参数或再次确认。升级后其他 Skills 需新开会话加载。离线时继续本地检查，
但会明确提示“无法确认最新版”。源码仓库、Pi/BYZ 等其他管理器安装保留原方式，
自动升级当前支持 macOS Codex 个人本地市场和 macOS/Linux Claude。
有其他 CM 任务在运行时先结束或暂停；临时只想检查，可说“cm-check，只检查，不升级”。

`cm-ai` 的新任务默认使用 JS Workflow，无需额外指定执行方式。它要求 Node.js 24.14+；
macOS 已有本地验证，Linux 尚缺目标环境验证，原生 Windows 尚不支持。
已有运行按原执行方式续接，升级不自动迁移旧任务；新任务只有明确选择旧兼容流程才走兼容入口。
JS 缺少运行条件时会报告缺口，不会静默切回旧流程。默认选择不替代规格审批与各项调用授权。

## 我现在该用哪个命令？

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="../assets/docs/command-picker-mobile.svg">
    <img src="../assets/docs/command-picker.svg" width="100%" alt="按当前目标选择 CM Workflow 命令">
  </picture>
</p>

| 你现在的情况 | 使用入口 | 会改业务源码吗？ | 完成后的下一步 |
| --- | --- | --- | --- |
| 推敲已有方案 | `$cm-challenge`，可说“三轮对抗分析”或“先 grill me” | 否，只在对话中给建议 | 需要实施时另走既有规格/变更流程 |
| 只有一个模糊点子 | `$cm-idea` | 否，只产出 PRD | 把 PRD 放入 specs 的 `docs/`，运行 `$cm-prd` |
| 第一次接管已有项目 | `$cm-init` | 否，但会生成项目规则和上下文 | 准备需求文档或直接测试已有功能 |
| 已有需求文档 | `$cm-prd {specs路径}` | 否，只整理规格 | 人工审查摘要、方案和任务 |
| 修改已经存在的功能 | `$cm-prd --change …` | 否，只增加变更规格 | 人工审查后运行 `$cm-ai` |
| 规格已经确认 | `$cm-ai {specs路径} {代码路径}` | **是** | 查看审查、测试和交付凭证 |
| 想测试已有功能 | `$cm-test …` | 否，默认只写报告与证据 | 对失败项决定修环境、补规格或 `$cm-fix` |
| 已确认是缺陷 | `$cm-fix …` | **是** | 查看红灯测试、修复和回归结果 |
| 小 bug 或小功能，想少走步骤（试用） | `$cm-fast …`，只在点名时使用 | **是** | 查看收尾说明和本地提交；涉及钱、权限、数据迁移或会改超过 5 个产品文件的，别用它，走 `$cm-fix` 或 `$cm-prd` |
| 只想改善代码结构 | `$cm-refactor …` | **是**，但不得改变行为 | 查看等价性验证和审查结果 |
| 想讨论方案、研究问题或查论文 | `$external-expert …` | 否 | 查看外部原始回答、本地裁决与待验证项 |
| 查看/切换单双 AI、谁写谁审 | `$cm-runtime` | 仅明确 set/unset 时写声明 | 查看来源与预设 |
| 安装或入口不正常 | `$cm-check` | 自动升级 CM 安装，不改业务代码 | 查看升级与自检结果 |

### 不想记命令，也可以直接描述目标

Codex 与 Claude Code 会先根据 Skill 的 `description` 判断入口。自然语言分流不是
硬编码路由：目标明确时可以直接说，目标有歧义时应先确认；需要确定入口时仍可显式
点名 `$cm-*` 或 `/cm-*`。自然表达**只负责选择流程**，不能替代规格批准、生产确认
或其他人工闸门。

| 入口 | 明确点名 | 自然表达 | 模糊或越界时 |
| --- | --- | --- | --- |
| `cm-challenge` | `$cm-challenge 对这个方案做三轮对抗分析` | “挑战这个方案的假设，给最终建议” | 点子转 PRD、正式审查与直接实现仍走原流程 |
| `cm-idea` | `$cm-idea 帮我梳理这个点子` | “我有个产品想法，先帮我聊清楚” | 已有完整需求文档 → `cm-prd` |
| `cm-init` | `$cm-init` | “第一次接管这个仓库，先生成项目规则” | 空项目或普通改代码 → 不触发 |
| `cm-prd` | `$cm-prd {specs路径}` | “把这份需求拆成方案、任务和验收标准” | 要求直接编码 → 先确认 specs 是否已审批 |
| `cm-ai` | `$cm-ai {specs路径} {代码路径}` | “规格已经审查通过，按 specs 开始实现” | 仅说“继续”或规格未审 → 不批准编码 |
| `cm-test` | `$cm-test …` | “验证一下现有登录功能，再用浏览器走查” | 用户只说“好像有问题” → 先测试，不自动修 |
| `cm-fix` | `$cm-fix …` | “这个 bug 已经能复现，请按失败报告修复” | 尚未复现 → `cm-test`；新增需求 → `cm-prd` |
| `cm-fast` | `$cm-fast {一句需求}` | 试用期不按自然表达触发，要点名：“用 cm-fast 修这个小问题” | 高风险、大改动、查不出原因 → 停下，bug 转 `cm-fix`，功能转 `cm-prd` |
| `cm-refactor` | `$cm-refactor …` | “只整理这段代码结构，不改变行为” | 要改变功能或修 bug → 转交对应流程 |
| `cm-runtime` | `$cm-runtime show` | “两个工具都有，改为 Claude 写、Codex 审” | 不安装、不改当前 run |
| `cm-check` | `$cm-check` | “检查一下 CM 是否安装正确，为什么没有命令” | 测试业务功能 → `cm-test` |

## 两个目录不要混淆

CM Workflow 经常同时使用两个目录：

```text
~/code/my-app/                 ← 代码项目：真正的源码、测试和 Git 仓库
~/projects/my-app-specs/       ← specs 项目：需求、方案、任务和运行凭证
├── docs/                      ← 先把 PRD、需求说明、原型说明放这里
├── 1.user-login/
│   ├── requirements.md
│   ├── design.md
│   ├── tasks.md
│   └── test-cases.json        ← 可选，保存测试意图
├── .cm-specs-status
├── .cm-status.json
├── .cm-run.json               ← 当前/最近一次运行标识
├── .cm-run.lock               ← 并发写入锁（自动维护）
├── .reviews/                  ← task handoff、独立 Review、PRD 处置回执与测试证据
└── 运行日志.jsonl
```

- **代码项目**回答“要修改什么”。
- **specs 项目**回答“为什么改、准备怎么改、做到哪一步、证据在哪里”。
- 两者可以在不同路径，也可以由你按项目习惯组织；命令里把路径说清楚即可。

### 可选的项目角色与模型配置

建议保留当前默认配置。确有不同角色或模型需求时，可通过 `$cm-runtime` 的
“查看高级模型配置说明”入口了解合同，再把
`{CM_WORKFLOW_ROOT}/templates/cm-workflow.yml` 复制到代码项目根目录，命名为
`.cm-workflow.yml` 后修改。它只配置角色、适配器、模型别名和测试/交付策略，不保存任何
凭据；配置缺失时仍使用当前默认流程。检查有效配置：

```bash
node {CM_WORKFLOW_ROOT}/scripts/cm-workflow-config.mjs --project {代码项目路径}
node {CM_WORKFLOW_ROOT}/scripts/cm-workflow-config.mjs --project {代码项目路径} --print-effective
```

常见的请求分工是：编码角色选择 Codex CLI/订阅，需求和方案角色选择 Claude/Fable 等
兼容 API，测试和浏览器 QA 使用本地工具，外部专家继续通过显式浏览器调用和既有降级
链运行。`route_state: declared-adapter` 只代表项目请求了该适配器，当前运行时没有
观察到它实际执行；不要把配置别名当成后端模型或测试结果。
角色到节点的映射、`route_state` 和日志字段见
`{CM_WORKFLOW_ROOT}/runtime/workflow-routing.md`。

策略会实际投影到流程：`generate_cases` 控制自动补测试用例，`tests` 控制可选 QA
类型，`auto_fix` 控制 QA 失败后的修复方式，`delivery` 选择 diff、本地 branch 或
Draft MR。`draft-mr` 仍会在 push/MR 前询问一次明确授权，配置本身不是远端权限。
如果你在本机另装了交付增强包，并给这个仓库写了授权记录，写功能、修 bug、只整理结构、补测试收尾时会先交给它：核对全过就由它推送、
开草稿合并申请（合并档还会合并），不再询问；没装、没授权或核对没过，和以前一样，不会替你推送。

## 第一次完整开发

<p align="center">
  <img src="../assets/readme/delivery-flow.svg" width="100%" alt="从需求、规格、人工确认到实现、审查和 QA 的完整流程">
</p>

### 1. 接管代码项目

进入真正的代码仓库，在新会话中运行：

```text
$cm-init
```

它会分析项目并生成适用于 Agent 的项目规则与代码库上下文。已有项目通常只需执行一次；项目结构或关键命令大幅变化时再更新。

### 2. 准备需求资料

创建一个 specs 目录，把 PRD、需求说明或原型说明放进 `docs/`：

```text
~/projects/my-app-specs/
└── docs/
    └── user-login.md
```

如果你只有一句点子，先运行 `$cm-idea` 形成 PRD，再把结果保存到这里。

### 3. 生成可审查规格

```text
$cm-prd ~/projects/my-app-specs
```

它会产出 `requirements.md`、`design.md`、`tasks.md`，并在需要时生成 `test-cases.json`。这一步**不会开始写业务代码**。

### 4. 人工确认

检查工作流给出的需求摘要、方案、任务边界和验收条件。确认没有问题后，再进入实现。

`$cm-ai` 遇到 `.cm-specs-status` 为 `awaiting_review` 时会暂停。你必须明确回复开工，例如“开始”“开工”“批准开工”（完整说法见 `docs/js-workflow-control.md`）；普通的“继续”“同意”不算审批。例外：你开了常设授权（「一路执行到底」），且规格没有任何风险点（无阻断、无待拍板、设计风险信号全无、开放问题和风险都写「无」），流程不再等你回复，直接开工；否则照旧等，并说明为什么没自动开工。

### 5. 执行实现

每个任务实现后，CM 会先生成结构化 handoff，记录本轮修改文件、真实验证、证据、
阻塞和范围偏差；它只是执行证据，不会自行勾选 `tasks.md`。随后独立 Review 写入
`approved / changes_requested / blocked`。只有当前轮为 `approved` 时，N5 才能标记
完成；第 1 轮要求修改会回到实现，第 2 轮仍要求修改则停下等你处理，批次里的任务都是这样。
只有符合条件的单任务运行能再审一次，每任务最多一次，条件见[第三次受控审查](cm-control-policy-v2.md#第三次受控审查试点)：

- 自动再审：策略 `reviewContinuation` 为 `auto`（符合条件的新运行默认如此），且第 2 轮的阻断问题不比第 1 轮多。
- 要你批准：策略为 `manual`、旧的 v2 运行没有这项设置，或第 2 轮的阻断问题变多。
- 没有：批次里的任务、旧协议运行，以及审查直接判定 `blocked` 的运行。

单代码根的项目，`$cm-ai` 默认让每个任务都在自己的 Git Worktree 和分支里开发，做完按任务顺序合回主目录
（被阻断改为串行重做的除外，它在主目录重做再合）。写了 `- 范围:`、文件不重叠、互不依赖的任务还会同时开发。
例外的任务直接在主目录串行：功能的最后一个任务、批次里最后执行的任务、标了 `- 设备: 需要` 的任务。
有任务没写范围或是脚手架功能时，整个功能都在主目录串行。
功能有浏览器等交互式验收用例时，凑不成组的任务也留在主目录串行，避免验收连到主目录的服务、测到没合并的代码。
批次里没有 QA 修复出口，所以可能在中途触发 QA 的任务（改到登记的关键路径，或可能是连续第 5 个没跑 QA 的任务）也留在主目录；
主目录的项目配置文件和当前提交里的不一致时（没提交，或用 skip-worktree 之类藏了本地改动）同样不单独开 worktree。
最终以 worktree 建好后两边实际读到的配置为准：开发前发现不一样就不开发，批次停下并提示怎么改；批次不会自动删除这个 worktree，提示里给出路径和手动清理命令，确认里面没有要保留的内容后再自己删。生成批次时用 `--workflow-config` 把工作流配置传给 `cm-ai-batch-plan.mjs`。
单独在 worktree 里开发的任务，QA 仍按固定检查点判断；万一需要跑却没通过，批次停下，不合并，
提示你合并它的分支、用 `/cm-fix` 修复、再用新批次继续剩余任务。
同组一起开发的多个任务不逐个跑 QA，统一到功能最后一个任务跑一次。
项目配置里写 `parallel: {worktree_all: false}` 只让能同时开发的任务进 worktree，其余回到主目录串行；
写 `parallel: {enabled: false}` 完全不建 worktree；`max` 调每组人数（默认 2，最多 4）。
成员需要本地文件或需安装依赖时，可在项目配置加 `worktree`。适用于 `.cm-workflow.yml`、`.cm-workflow.yaml` 和 `.cm-workflow.json`。

```yaml
worktree:
  copy: [".env", "config/local.json"]
  setup: ["npm ci"]
  timeout_seconds: 600
```

每个待复制的源文件须为普通文件，目标须被成员工作树的 Git 忽略规则覆盖。准备命令在成员工作树内依次执行，每条命令默认限时 600 秒。
`.env` 只要被 Git 忽略就可以复制，审查不会读取它的内容。
组内所有成员都准备成功并通过 Git 干净检查后才开始开发。批次计划保存这些设置，已准备的成员在原批次恢复时跳过准备。
遇到失败可打开结果所列的本地日志，修好源文件或环境后对原批次 `advance`。要改准备命令，请更新项目配置并用新批次 ID 重新生成计划。

只读探索可以并行；不满足上述条件时工作流自动串行。

```text
$cm-ai ~/projects/my-app-specs ~/code/my-app
```

多个代码项目时直接说明各自路径：

```text
$cm-ai ~/projects/my-app-specs 前端在~/code/web，后端在~/code/api
```

工作流会按 N1–N8 串行执行任务、测试、独立审查和归档。非人工确认节点会自动继续，不需要你反复输入“继续”。

### 6. 查看交付凭证

完成后重点查看：

- `tasks.md`：任务是否真正完成；
- `.reviews/`：每轮独立审查和测试证据；
- `.cm-run.json`：当前会话是否复用同一次运行；
- `运行日志.jsonl`：过程是否可回放；
- `METRICS.md`、`LESSONS.md`：本次度量和沉淀；
- 代码仓库中的 diff、测试与提交。

### 7. 跨项目统一查看日志

CM 会在首次记录事件时自动创建本机用户级日志目录：

```text
~/.cm-workflow/logs/
├── index.jsonl                  ← 每次运行的开始/完成索引
└── runs/
    └── YYYY-MM/
        └── {run_id}.jsonl       ← 这一轮的完整标准化事件
```

它汇总 `cm-prd`、`cm-ai`、`cm-test`、`cm-fix`、`cm-refactor` 和
`external-expert` 的运行开始、规格状态、测试执行、修复/重构、外部专家路由以及
提交交付等事件。常用查看方式：

```bash
tail -n 20 ~/.cm-workflow/logs/index.jsonl
find ~/.cm-workflow/logs/runs -name '*.jsonl' -type f
python3 /path/to/cm-workflow/scripts/cm-prd-timing.py --last 5
python3 /path/to/cm-workflow/scripts/cm-usage-report.py --last 10
```

`cm-prd-timing.py` 给出最近几次 `$cm-prd` 的阶段活跃耗时、最慢阶段、人工暂停次数和实际
触发的方案/规格审查次数。它是只读报告，不会修改项目状态；未配对事件只会标记，
不会猜测耗时。将 `/path/to/cm-workflow` 替换为当前 CM Workflow 安装目录。

`cm-usage-report.py` 只汇总适配器真实返回并写入日志的 API 用量：按流程、阶段、角色和模型
分开显示 input/output/cache counts；拿不到 usage 的调用保持 `unavailable`，不会猜
Token 或费用；同时区分 success/error/blocked/cancelled。已经 claim 但没有有效完成事件的
调用会单列为 `unresolved`，不计入调用、结果或 Token。需要机器读取时追加 `--json`。

### 按运行/步骤看 Claude 与 Codex 会话的 token 用量（只读）

`cm-usage-report.py` 只覆盖适配器写进日志的用量；想看本机 Claude Code 和 Codex CLI 会话
实际烧了多少，用 `cm-token-report.mjs`（Node，无依赖）：

```bash
node /path/to/cm-workflow/scripts/cm-token-report.mjs \
  --project /你的项目根目录 --specs /你的项目根目录/specs [--since 2026-10-01T00:00:00Z] [--json]
```

它只读 `~/.claude/projects/*` 和 `~/.codex/sessions/*` 里的时间戳、模型、用量数字、工作目录
和会话 id（不读消息正文、工具入参或结果），按 `运行日志.jsonl` 里的运行/步骤时间窗口，把每次调用
归到 工作流 → 步骤（develop / review / qa / check / prd-analysis / fix-diagnose / other），
窗口之外记为「未归属」；`--specs` 可用逗号传多个目录。输出含：未缓存输入、缓存写入、缓存读取、
输出、一个「加权合计」（权重是假定比例，默认 1 / 1.25 / 0.1 / 5，可用 `--weights in=1,cw=1.25,cr=0.1,out=5`
改；不是价格）、最重的 10 次调用，以及数据质量说明（按 message.id 去重数、跳过项、不确定归属数）。
归属按时间窗口而不是按会话，并行运行或你在别的会话里干活时会有误差，报告里会标出；缺失的数字不估算。
只读指定 specs 目录下的运行日志；Codex 会话只按首行 cwd 判断是否属于该项目。

项目角色使用 `adapter: openai-compatible` 时，CM 可在真实 HTTP 响应边界自动记录上述
数据。启动 Codex/Claude 前显式配置本次调用环境（密钥不要写进项目文件）：

```bash
export CM_OPENAI_COMPATIBLE_ENABLED=true
export CM_OPENAI_COMPATIBLE_BASE_URL="https://你的中转站/v1"
export CM_OPENAI_COMPATIBLE_API_KEY="你的密钥"
```

然后在 `.cm-workflow.yml` 为需要的分析、规划或编码辅助角色配置
`adapter: openai-compatible`、模型别名和 `source: api`。CM 会按
`runtime/model-efficiency.md` 生成最小角色包并调用内置边界；Prompt 和回答会发给该配置
API，但不会进入 CM 日志。远程地址必须使用 HTTPS。版本 1 不支持把该适配器配置给
`reviewer`，因为文本 API 回答不能替代 N4 的独立审查凭证，配置校验会在调用前拒绝。

如果希望写到其他本机目录，可在运行 Codex 或 Claude Code 前设置：

```bash
export CM_WORKFLOW_LOG_HOME="$HOME/my-cm-logs"
```

这不是云端遥测。项目 specs 中的 `运行日志.jsonl` 仍是权威记录，全局日志只是便于
汇总分析的私有镜像；它不会记录 Prompt、模型原始回答、外部会话链接、源码正文或凭证。
全局镜像写入失败时，带 specs 的工作流会在项目日志记录 `degrade` 后继续；没有项目
日志可兜底的独立运行则会明确失败。

### 看最近一周是不是修得比做得多（返工比例，只读）

```bash
node /path/to/cm-workflow/scripts/cm-rework-ratio.mjs --project /你的项目目录 [--limit 50] [--json]
```

```text
返工比例：近 7 天主线 52 次提交里有 28 次是修复或撤回，占 53.8%，超过上限 50%。
前 7 天：42 次里 22 次，占 52.4%；这一周上升 1.4 个百分点。
统计的是本机记录的主线 origin/main，没有联网更新；只按提交标题的写法估算，不等于真正的返工。
```

**自动提醒**：用 CM 驾驶员开发时，单任务做完、批次全部做完、修 bug 流程完成这三种收尾，
占比超过 50% 就多打一行 `[drive] 返工比例提醒（请转告用户）：…`。没超过、提交太少、读不到 Git
或 2 秒内读不完时不出声。它只提示，不改运行结果和退出码，也不拦任何步骤。

**怎么算**：返工提交数除以主线提交总数。只沿主线走，一次合并算一次；时间用提交时间，
「近 7 天」是从现在往前 7×24 小时，「前 7 天」再往前 7×24 小时。严格大于上限才算超过，
`--limit` 可填 1 到 100 的整数，只影响手动命令。代码在子目录时按整个仓库统计。

只有下面九种标题写法算返工，英文不分大小写，冒号半角、全角都算；其余一律算普通提交：

| 编号 | 写法 | 样例 |
| ---- | ---- | ---- |
| ① | fix 开头，可带一段括号和一个叹号，后接冒号 | `fix(cm-ai): 修复恢复失败` |
| ② | hotfix 开头，规则同上 | `hotfix: 登录白屏` |
| ③ | bugfix 开头，规则同上 | `bugfix!: 金额算错` |
| ④ | 「修复」后面紧跟冒号 | `修复：重启后偏好丢失` |
| ⑤ | Git 自动生成的撤回标题 | `Revert "feat: 新首页"` |
| ⑥ | revert 开头，规则同 ① | `revert(home): 撤回新首页` |
| ⑦ | GitHub 合并提交，来源分支以 fix/、hotfix/、bugfix/ 或 revert- 开头 | `Merge pull request #12 from someone/fix/login` |
| ⑧ | 本地分支合并提交，分支前缀同 ⑦ | `Merge branch 'hotfix/pay' into main` |
| ⑨ | origin 远端分支合并提交，分支前缀同 ⑦ | `Merge remote-tracking branch 'origin/bugfix/tz'` |

**无法判断**：近 7 天少于 5 次提交、目录不在 Git 仓库里、当前分支还没有提交、找不到主线或主线有多个
候选、浅克隆、最近 2000 次主线提交仍盖不满 14 天，这些情况只说明原因，不给占比，退出码仍是 0。
Git 读取失败（包括主线引用损坏）或超过 10 秒退出码是 1，参数错误是 2。

**局限**：

- 只看标题写法。修复没写 `fix:` 会漏算，写了 `fix:` 的文字改动会多算。
- 撤回一次撤回（`Revert "Revert …"`）仍算返工。
- 只读本机已有的主线记录，不联网。主线改过名而 `origin/HEAD` 没更新时，自动提醒不会出声；
  运行 `git remote set-head origin -a` 更新指向。
- 没有 `origin/HEAD` 时，任何损坏的远端引用都算读取失败，即使它和主线无关；错误信息会带出引用名。

## 六条常见任务路线

<details>
<summary><strong>路线 A：我只有一个产品点子</strong></summary>

```text
$cm-idea 我想做一个支持团队审批的发布工具
```

按访谈形成 PRD后：

1. 把 PRD 保存到 `{specs路径}/docs/`；
2. 运行 `$cm-prd {specs路径}`；
3. 人工检查 specs；
4. 运行 `$cm-ai {specs路径} {代码路径}` 并明确回复“开始”（常设授权开着且规格无风险点时不用回复，直接开工）。

</details>

<details>
<summary><strong>路线 B：已有项目要开发新功能</strong></summary>

```text
$cm-init
$cm-prd ~/projects/my-app-specs
$cm-ai ~/projects/my-app-specs ~/code/my-app
```

`$cm-init` 只在首次接管或项目事实明显变化时执行。后续功能通常从准备需求文档和 `$cm-prd` 开始。

</details>

<details>
<summary><strong>路线 C：要修改已经存在的功能</strong></summary>

```text
$cm-prd --change 2.user-login 登录失败五次后锁定账号 30 分钟
```

这是**行为变更**，需要更新需求、设计和任务，不能直接塞进 `$cm-fix` 或 `$cm-refactor`。审查变更规格后，再运行 `$cm-ai`。

</details>

<details>
<summary><strong>路线 D：已有功能没有测试用例</strong></summary>

先让 AI 从代码逻辑生成测试意图草稿：

```text
$cm-test ~/code/my-app 用户登录 --generate-cases
```

草稿中的 `[需确认]` 表示 AI 无法仅凭代码确认的业务意图。人工确认后，在生成的
`test-cases.generated.json` 中删除已确认项的 `[需确认]` 前缀，并把对应
`origin` 改为 `user`，再执行：

```text
$cm-test ~/code/my-app --cases /生成报告路径/test-cases.generated.json --all
```

如果用例已经保存为 feature 的 `test-cases.json`，也可以使用
`--specs {specs路径} --feature {N.feature}`。不想生成草稿时，则直接描述功能做
一次只读测试：

```text
$cm-test ~/code/my-app 用户登录
```

</details>

<details>
<summary><strong>路线 E：已经确认是一个缺陷</strong></summary>

```text
$cm-fix ~/projects/my-app-specs ~/code/my-app 登录成功后仍然停留在登录页
```

按描述未复现时，`$cm-fix` 会先按输入、状态、时序、环境、规模逐次改变一个维度主动探索，最多 3 个场景或 15 分钟（先到为准）；命中场景用作红灯测试骨架，到上限仍未复现才进入观测闭环，档案记录全部复现尝试。

`$cm-fix` 会先建立可复现的红灯测试，再定位根因、做最小修复、回归并审查。跨服务、异步或偶现问题会在本地记录最小观测、调用链和假设；仅在无法稳定复现时才进入“观测中”，证据到手后按原 slug 续跑。已可复现的问题则带着证据链走正常七步。若调查发现实际需要新增行为或改变契约，应退出修复流，改走 `$cm-prd --change`。

</details>

<details>
<summary><strong>路线 F：代码能工作，但结构需要整理</strong></summary>

```text
$cm-refactor ~/projects/my-app-specs ~/code/my-app 拆分过大的订单服务，不改变外部行为
```

重构必须先锁定行为基线。若目标包含新能力、接口变化或数据库语义变化，它就不是重构，应改走变更规格。

</details>

## 十个入口速查

| 入口 | 主要输入 | 主要产出 | 关键边界 |
| --- | --- | --- | --- |
| `$cm-runtime` | 预设与项目/用户范围 | 声明、来源与原子配置写入 | 不进入 N1–N8；仅影响新 run |
| `$cm-check` | 当前安装 | 版本更新 + 机械与语义检查报告 | 默认升级已管理插件，不自动修业务或配置 |
| `$cm-idea` | 一句话点子 | 可交付 PRD | 不自动进入 `$cm-prd` |
| `$cm-init` | 当前代码项目 | `AGENTS.md`、兼容规则、代码库上下文 | 不实现业务功能 |
| `$cm-prd` | specs 的 `docs/` | requirements、design、tasks、可选测试合同 | 在人工审查处停止 |
| `$cm-ai` | 已审查 specs + 代码项目 | 实现、测试、审查和恢复凭证 | 超出 specs 的修改不应自行扩张 |
| `$cm-test` | 代码、功能说明或测试用例 | 草稿、报告、截图和日志 | 默认只读，不装依赖、不修代码 |
| `$cm-fix` | 可复现缺陷 | 红灯测试、最小修复、回归和审查 | 不承载新需求设计 |
| `$cm-refactor` | 重构目标与行为基线 | 等价重构、验证和审查 | 不允许改变外部行为 |
| `$external-expert` | 产品问题、研究问题或待批判材料 | 外部原始回答、本地裁决、待验证项 | 默认显式触发、可为本次任务 AUTO、文本优先、不改代码、不满足 N4 |

## 什么情况交给外部专家？

```text
$external-expert 帮我比较事件驱动和定时轮询两个方案，重点分析恢复和成本
$external-expert 根据这段脱敏日志提出根因假设，并为每个假设设计证伪步骤
$external-expert 研究 durable agent workflow 的论文，只使用论文或官方资料支撑结论
$external-expert --auto 判断这个问题应留在本地、咨询专家还是做权威核验
```

外部专家适合产品讨论、方案取舍、问题研究、学术研究、根因假设、测试设计和对抗
审查。默认是 `EXPLICIT`；`--auto`、“本次任务自动分流”或“模式：AUTO”只为当前
任务开启智能路由，结束即失效。单独安装的全局分流器不会自动替你开启 CM AUTO。

| 路由 | 什么时候使用 |
| --- | --- |
| `LOCAL` | 编码、命令、测试执行、页面 QA、Git、普通仓库操作与 N4 |
| `CONSULT` | 多方案、竞争解释、冲突约束、深度批判或大量材料综合 |
| `VERIFY` | 时效性、高风险、发布级事实或必须依赖官方/一手来源 |
| `HANDOFF` | 只有你明确要求只转交并返回链接时 |

AUTO 永不选择 HANDOFF。混合任务只外发可分离的讨论或研究部分，代码与最终验收仍
由本地完成。它不读取本地仓库的隐含内容；确需发送本地文件时，工作流会逐个展示普通文件
解析符号链接后的规范绝对路径，并要求用户在当前调用中紧随这份清单重新确认。目录、
glob、未解析符号链接、所有归档、编码归档、归档衍生批量上下文、`.env`、Token、
Cookie、私钥、浏览器状态和客户数据始终禁止外发；AUTO 本身不是文件授权。

Codex Desktop 在浏览器能力可用、用户已登录且有可写的持久证据位置时可以新建外部
对话；否则会输出完整 handoff packet 供手工复制。每个独立问题使用新对话，回答
较慢时不会重复发送。

发送前会检查模型选择器，并按 `Pro → Extra High → High` 选择第一个可用模式，不再
为降级单独询问。三者都不可用时不会发送任何内容，外部专家记为 `SKIPPED`，当前
任务继续由本地 Codex/Claude 完成；Medium 和 Instant 不参与降级。只有你明确说
“必须 Pro”或“不允许降级”时，Pro 不可用才会暂停。

也可以显式写“模式：LOCAL / CONSULT / VERIFY / HANDOFF”。显式模式优先于 AUTO；
HANDOFF 只提交一次并返回对话链接，不读取回答，也不声称完成或正确。

外部回答回来后，本地主执行者会把关键建议标记为 `accepted`、`rejected` 或
`needs-verification`。学术研究的关键来源仍需本地打开核验；外部声称运行了测试
不能作为执行证据。请求、原始回答和裁决在有 specs 时保存到 `.external/`，不会
冒充 `.reviews/` 中的 N4 凭证。

## `$cm-test` 到底会测试什么？

日常直接运行 `$cm-test`：自动识别主分支，分析当前分支全部已提交差异，
列出受影响业务，并运行项目现有的单测覆盖率检查。没有覆盖率工具就明确标“未测得”。
要一起补测试，说 **“cm-test，并补齐单测”**；也可看完报告后回复 **“补齐单测”**。
只补已授权测试文件，随后重跑并独立审查；不擅自修改产品代码或安装测试框架。
开发需求/修 bug 时，这项检查在最终独立审查前完成。


```text
$cm-test {代码项目} {功能描述} --generate-cases
$cm-test {代码项目} --specs {specs路径} --feature {N.feature} --all
$cm-test {代码项目} --cases {用例文件路径} --browser
$cm-test {代码项目} --explore {页面或用户流程}
```

| 模式 | 做什么 | 不代表什么 |
| --- | --- | --- |
| `logic` | 沿代码入口追踪分支、状态变化和输出 | 静态支持不能冒充运行通过 |
| `commands` | 运行项目正式声明的测试、类型检查和构建命令 | 替代命令不能冒充正式命令 |
| `browser` | 模拟用户操作并保存可观察结果、截图和日志 | 页面能打开不等于业务流程通过 |
| `all` | 组合 logic、commands、browser；有明确测试目标时的默认模式 | 某一层 PASS 不能覆盖另一层 FAIL |

测试环境缺依赖时，`$cm-test` 会记录 `BLOCKED`，不会擅自安装依赖或降低断言。先人工修复环境，再重跑原命令。

## 我现在走到哪一步了？

磁盘状态比聊天记录可靠。忘记进度时，检查这些文件：

| 看到的状态 | 表示什么 | 下一步 |
| --- | --- | --- |
| `.cm-specs-status = awaiting_review` | 规格已生成，等待人工确认 | 查看摘要和 specs，运行 `$cm-ai` 后明确回复“开始”（常设授权开着且规格无风险点时不会停在这里，直接开工） |
| `.cm-specs-status = approved` | 规格已批准 | 运行或重新运行同一个 `$cm-ai` 命令 |
| `.cm-status.json` 显示 `running` | 执行曾经开始 | 在新会话重跑同一命令，从磁盘恢复 |
| `.cm-status.json` 显示 `paused_for_human` | 正在等待人工决策 | 读取暂停原因，再明确批准或调整 |
| `tasks.md` 仍有 `[ ]` | 还有未完成任务 | 重跑 `$cm-ai`，不要手工伪造完成状态 |
| `.cm-status.json` 显示 `done` | 流程节点已完成 | 仍需检查 review、测试与 Git 结果 |
| 测试报告为 `FAIL` | 已得到失败证据 | 若是缺陷，进入 `$cm-fix` |
| 测试报告为 `BLOCKED` | 环境不具备执行条件 | 修复环境后重跑，不能写成 PASS |

<p align="center">
  <img src="../assets/readme/recovery-record.svg" width="100%" alt="新会话从任务、状态、审查和日志等磁盘记录恢复">
</p>

### 新会话怎么继续？

不用让新会话读取旧聊天。进入相同项目，重新运行原命令即可：

```text
$cm-ai ~/projects/my-app-specs ~/code/my-app
```

工作流会从 `tasks.md`、`.cm-status.json`、`.cm-run.json`、`.reviews/` 和
`运行日志.jsonl` 重建上下文，并从未完成位置继续。
任务和 AC 的正常 `[x]` 进度不会触发重新审批；如果任务/AC 文案、方案或测试合同
发生变化，入口仍会恢复为 `awaiting_review`，要求重新审查规格。

## 常见卡点

### 找不到 `$cm-*` 或 `/cm-*`

安装后需要新开会话。先运行 `$cm-check`；仍不可用时重新检查安装路径和安装输出。

### `$cm-prd` 提示没有输入文档

确认 `{specs路径}/docs/` 存在且至少包含一份非空需求文档。不要把代码目录误传成 specs 目录。

### `$cm-ai` 一直停在审查状态

这是人工闸门，不是故障。阅读摘要与 specs，确认无误后明确回复“开始”（常设授权开着且规格无风险点时不会停在这里）。“继续”“好的”不会被当作规格批准。

### `$cm-test` 没有自动修复问题

这是设计边界。`$cm-test` 默认只读；确认是缺陷后，显式运行 `$cm-fix`。

### 不确定是修复、重构还是变更

用这条判断：

- **原本承诺的行为没有做到** → `$cm-fix`；
- **外部行为不变，只整理结构** → `$cm-refactor`；
- **用户可见行为、接口或业务规则要变化** → `$cm-prd --change`。

## 急停：让所有流程停下

发现跑偏、想让本机所有 cm 流程都停下来时，自己运行下面的命令，或让正在跑 cm 的会话运行它：

```bash
node ~/.claude/scripts/cm-stop.mjs on
```

Codex 端换成 `node <workflow-root>/scripts/cm-stop.mjs on`。手动新建 `~/.cm-workflow/STOP.flag` 效果一样
（设了 `CM_WORKFLOW_HOME` 时在那个目录下）。

- 每个运行做完手头这一步就停，不再开始新的步骤。正在进行的开发或审查不会被打断。
- 单任务在开发、审查、完成、QA 各阶段之间停；批次在任务之间、合并之前停。
- `cm-refactor` 和 `cm-test` 的一次 `start` 会连续做完，急停到它们的下一个操作才生效；要马上停用 `cancel`。
- 它不是取消，不写运行存档。`status` 和 `cancel` 照常可用，也不推送手机提醒。

要继续时说「可以继续了」，会话运行 `cm-stop.mjs off --response "<你的原话>"`，或你自己删掉标记文件；
然后重发原来的操作，从停下的地方接着做。会话不得自行解除。不带参数运行 `cm-stop.mjs` 查看是否开着。

## CM Pro 账号（可选，默认关闭）

不登录时，本节的功能全部不启用，也不会联网。云端服务还没有上线，目前没有默认地址，登录时要自己给出。

```bash
node ~/.claude/scripts/cm-pro.mjs login --endpoint https://你的云端域名
```

用 npm 包时写成 `cm-workflow login`。登录用 GitHub 的网页确认，只读公开资料，不申请仓库权限。

| 命令 | 作用 |
| ---- | ---- |
| `status` | 查看是否登录、经验同步是否开着 |
| `audit --last 20` | 查看最近的联网记录 |
| `config memory-sync off` | 停止上传教训（登录时加 `--no-memory-sync` 可一开始就不传） |
| `logout` | 删除本机登录凭证 |

- **用在哪里**：`cm-ai` 的独立审查会多一份补充检查单。旧坑提示和处理建议只在单任务驾驶员里显示；
  批次驾驶员没有这两种提示，`cm-fix` 和 `cm-refactor` 暂不使用云端。
- **登录时发出去的**：客户端版本、系统平台和芯片类型、设备编号（由主机名、系统和用户名算出的哈希）。
- **审查时发出去的**：阶段、审查用的模型端、工作流类型、轮次、记账版本、上一轮有没有阻断问题、
  改动文件的扩展名、匿名运行编号。
- **教训和提示发出去的**：工作流类型、停住时的错误码、清洗后的教训文字。教训里有密钥，
  或路径看起来带空格，或路径前后、网址后面挨着英文或数字时，整条不传；其余的路径和网址换成占位符。
  “读/写”这类带斜杠的写法也按路径处理，前后到标点或空格为止的整段都会遮住；斜杠两边带空格的写法，
  以及遮完没剩什么内容的教训，整条不传。不传的教训仍保留在本机。
- **清洗认不全的情况**：清洗靠规则识别。写成普通词语的名称、含空格的中文目录名等少数写法，可能有一部分随教训上传。
  介意就运行 `config memory-sync off` 关闭经验同步。
- **不会主动发出去的**：源码文件、文件路径、项目名。
- 每次请求先写进 `~/.cm-workflow/network-audit.log` 再发送，写不进去就不发。
- 连不上、超过 3 秒或登录失效时，自动改用本地逻辑，不影响任务。
- 云端给的审查内容只会追加在本地规则后面，不能替换本地规则。
- 需要代理时设置 `HTTPS_PROXY`（只支持 `http://` 开头的代理）。

## 卡住时提醒到手机（可选）

流程停下来要人处理时，CM 会运行 `notify.json` 里指定的一条本机命令，由它把提醒推到手机。
最省事的是用 `/cm:notify`（Codex：`$cm-notify`）在 Bark（iOS）和 pushplus（微信）之间切换，见下文「用 /cm:notify 配置」；也可以手动配置自己的命令。
CM 不保存、不显示任何 token；密钥只在你自己填写的本机文件里。
默认关闭：没有配置文件就什么都不做。

**什么时候提醒**

- 驾驶员（`scripts/*-drive.mjs`）一步结束后停在需要人的状态：blocked、unknown、次数用完、`requiresUser`，或驾驶员自己拒绝继续。分两种：
  - **立即推送**：只有你本人能拍板或授权的事——规格要批准（`awaiting_spec_approval`）、规格被改过（`spec_drift`）、各种授权（代码以 `_authorization_required`／`_approval_required` 结尾、`permission_denied`）、两轮审查都没过（`review_limit`）、审查判定改不好（`review_blocked`）、审查多次没结论或自动重试次数用完（`review_redispatch_limit`、`*_retry_limit` 等）、要你授权才能走的恢复出口（`pendingAction` 为 `abandon_review`、`abandon_effect`、`develop_redo`、`bootstrap_review_recover`、`spec_rebind`）、驾驶员要你回答的确认，以及流程停下来问你问题或等你确认（cm-prd 的 `awaiting_*_user`、`change_confirmation`、带问题的 `change_requirements/design/tasks/check`，cm-idea 的提问，cm-init 的 `confirmation_required`，cm-refactor 的 `awaiting_finish`，cm-fix 的 `requiresUser`）。判断「要你回答」和判断「要人处理」用的是同一份分类结果。
  - **延后推送**：其余停下（如审查失败要重派、检查没通过、QA 已触发、宿主中途退出）先等 `waitMinutes` 分钟（默认 10）。这期间会话只要接着做了下一步（宿主接下新一步，或这一步有了进展），这条就作废、不发；仍停着才发。同一会话连续停几次只发最后一次。等待由一个脱离驾驶员的小进程计时，电脑关机、睡眠或这个小进程被杀时就不发。待发记录放在 `notify-pending/`：这个目录必须是你自己的、权限 700 的真实目录（不能是符号链接，也不能指向通知目录以外）；不满足时不读、不写、不删，延后类提醒一律不发，改为每天最多一条「延后提醒不可用：.cm-workflow 目录下的 notify-pending 权限或类型不安全……修好前普通停顿不会提醒」的配置故障提醒；需要你本人处理的停下照常立即推送。
- provider 开发进程（Codex 直接写代码、Claude 出修改提案）被限流或碰到 API 错误时，结果会标出类别（如 `developer_rate_limited`），但不会自动重试：重做这一轮开发要你授权（宿主会先核对旧开发进程已退出）。这时立即推送，「你要做」写「开发进程被限流（429）：过一刻钟后回到会话「X」，授权它重做这一轮开发」。
- 审查被限流（Codex／Claude 返回 429）时，`cm-ai` 的单任务和批次驾驶员会自己等一会儿再在原运行重派这一次审查，期间不推送（批次由批次宿主在批次锁里先核对批次和成员都还停在那次限流），见 `skills/cm-ai/references/js-host-recovery.md`「审查被限流时自动等待重试」。重派由宿主在运行的写锁里核对：仍是原来那一轮、那个审查包、那一次失败的审查调用，才只重派这一次审查；状态变了就不派发任何操作。重试后仍被限流才推送，并按真实出口写动作：同一轮第二次限流要你确认旧审查进程已停后授权放弃再重派；只有出口仍是原运行重派时，才写「过半小时后回到会话说继续即可」。
- 整个流程结束（如 `run_done`）时提醒一次，告诉你跑完了。
- 宿主向会话提问（`host_request`，如 qa_browser、develop、fix_diagnose）后，超过 `waitMinutes` 分钟没有应答，每个提问只提醒一次。
- 宿主一步做完后一直开着，手上没有进行中的操作，会话却超过 `idleMinutes` 分钟没发下一步，提醒一次：上一步停在要人处理的状态时标题是「在等你」，否则是「疑似空转」。只读的 `status` 查询不算下一步。驾驶员一步结束就关宿主，不会触发这一条。
- 宿主进程已经没了（被杀、崩溃、机器重启）却没收尾：宿主自己的计时器随它消失；驾驶员还在时会报一次「宿主异常退出」；驾驶员也不在了，就没人自动发现，要你手动跑一次只读巡检 `scripts/cm-patrol.mjs` 才报，见下文「手动核对宿主是否还在」。
- 正常推进和只读的 `status` 查询不提醒。

提醒只是通知。CM 不会因此自动继续、替你应答或授予任何权限。

**应答期限（与提醒无关）**：宿主向会话提的每个问题都有期限，到期就停止等待，不会无限挂着。
期限由环境变量 `CM_HOST_ANSWER_TIMEOUT_MINUTES` 设定（整数 1–60，默认 30 分钟），宿主启动时读取，不写进运行存档、不影响指纹，恢复运行时可以换值。
要先跑项目命令的提问（`check`、`verification_precheck`、`init_verify`、`check_runtime`、`qa_logic`、`qa_browser`）固定等满 60 分钟。
cm-ai、批次和 cm-fix 的提问本来就有自己的计时（最长 60 分钟），这里只作 61 分钟的兜底，不会提前打断它们。
到期后才到的应答一律拒收（`host_response_late`），宿主在 stderr 写一行 `{"diagnostic":"host_response_late",...}`。

**提醒的边界（先看清再依赖它）**

- 每条提醒只尝试发一次。推送失败（断网、推送服务出错）只在 `notify.log` 记一行，不重试、不补发。
- 计时器长在宿主或驾驶员进程里。宿主还开着时，等待应答和空转提醒会自动发，不需要你在会话里；宿主退出后它的计时器就没了，驾驶员还在时只会报一次「宿主异常退出」。电脑关机或睡眠时谁都不发；醒来后按墙上时间算，可能迟到或误报一次。
- 没有独立常驻的监督进程。相关进程退出后，CM 不会自动重启监督；要等你回到会话或下一次运行才会再有提醒。
- 会话自己派出去的子代理、后台命令和等待脚本，宿主看不见；它们卡住或被工具时限停掉，不会直接触发这里的提醒（只有当它们导致宿主的提问没人应答时，才会间接触发「等待会话应答」）。减少这类空转靠派发纪律（见 `skills/cm-ai/references/js-host.md`「启动前」第 7 项）。
- 流程结果里的「已发送」只表示提醒命令已经启动，不表示送达。

**临时关掉某次运行的提醒**：在启动流程的命令前加环境变量 `CM_NOTIFY_OFF=1`。只要有值且不是 `0` 就算关闭（写成 `false` 也是关闭；要打开就不设或设为 `0`）。这个进程和它启动的宿主、审查、开发、检查命令和延后计时等子进程，一律不发流程自动提醒，也不写 `notify.log`、待发记录和宿主登记。你明确要求的 `/cm:notify test` 不受影响，照常发一条测试推送并在 `notify.log` 记一行；直接手动运行发送器本身也不受影响。只影响带了这个变量的环境，不改 `notify.json`，别处正在跑的流程照常提醒。适合在项目副本上做验收实跑、演示，不想手机收到看不懂的推送时用。不要用把 `CM_WORKFLOW_HOME` 指到临时目录的办法代替：那样连用户级的运行时声明（`runtimes.yml`）等其他设置也一起换掉了。`/cm:notify` 查看时如果当前环境带了这个变量，会多写一行说明。

**用 /cm:notify 配置（推荐）**

暂不支持 Windows：在 Windows 上切换、`test`（含演练模式）和发送器本身（含 `--check`）都会以退出码 2 拒绝，提示「/cm:notify 暂不支持 Windows：密钥文件权限核对尚未在 Windows 实机验证」；查看只显示渠道和密钥文件是否存在，不读取密钥内容（渠道文件也按同样的安全方式读：不跟随符号链接、限制大小、核对是同一个文件）；`off` 和只读的 `preview` 照常可用。两个入口一启动就先做这项拒绝，在这之前不访问文件。需要在 Windows 上推送，可先按下文「手动配置」用自己的命令。

插件要求 Node 24.14 及以上。`/cm:notify` 与托管发送器本身不检查版本号，只检查 Node 是否提供 `import.meta.main`：没有它就直接以退出码 3 结束并说明原因，不会什么都不做就返回成功；有它但低于 24.14 的 Node 不会被拦下，属于不受支持的用法。

同一时刻只开一个渠道。下面的文件都在 `~/.cm-workflow/`（设置了 `CM_WORKFLOW_HOME` 时在那个目录）：

| 文件 | 内容 |
| --- | --- |
| `notify-channel.conf` | `CHANNEL=bark` 或 `CHANNEL=pushplus`，由命令维护 |
| `bark.env` | `BARK_KEY=`（必填），`BARK_SERVER=`（可选，默认 `https://api.day.app`，只能是不带路径的 https 地址） |
| `pushplus.env` | `PUSHPLUS_TOKEN=` |
| `notify/cm-notify-send.mjs` | 托管发送器，切换时从插件复制过来 |

- `/cm:notify`：只读查看。显示当前渠道、发送命令类型、文案是「默认」还是「自定义」，以及两个渠道各自是「未填写（文件不存在）」「未填写」「格式不对」「已填写，可解析」中的哪一种；不显示密钥的值，也不写任何文件。
- `/cm:notify bark`、`/cm:notify pushplus`：目标渠道的密钥文件能解析才切换；否则所有已有文件都不改，并告诉你要填哪个文件第几行。文件不存在时会新建一个权限 600 的空模板，里面有中文说明。
- Bark 的 Key 是 App 首页示例地址里 `api.day.app/` 后面那一段，不是 App 里 64 位十六进制的 Device Token。
- `/cm:notify test`：用当前渠道真的发一条测试推送，走的就是 `notify.json` 里的同一条命令（检查和运行用的是同一次读到的内容，运行时去掉 `NODE_OPTIONS`）。当前渠道密钥没填好时拒绝（演练模式除外，见下）。命令的输出一律不读、不转述，只按退出码报告：0 已被推送服务接受（不代表已送达）、2 配置或密钥问题、3 网络失败或超时、4 服务端拒绝，其他为未知。当前版本的托管发送器另有细分：3 只表示网络请求失败，5 超过 12 秒期限，6 意外错误；托管发送器是旧插件复制的版本时，仍按上面的旧含义解释，并提示重新执行 `/cm:notify <渠道>` 更新。测试推送不受去重和限流影响，也不计数；只在 `notify.log` 记一行结果。带 `CM_NOTIFY_DRY_RUN=1` 时不运行任何命令，也不读取、不检查密钥文件（是否填好请用 `/cm:notify` 查看），只按 `notify-channel.conf` 生成脱敏请求给你看（只适用于 bark / pushplus）。
- 切换要改三个文件（发送器、`notify-channel.conf`、`notify.json`）。中途写失败时，已写的会按内存里的原内容改回，改名备份的原配置也会改回原名；不另存任何副本。改不回的会逐个列出路径，并写明原内容还在哪里（例如仍在 `notify.json.bak-时间`）或已不在磁盘上，不会报成功。关闭时移动文件失败同样会说清现在的状态和备份位置。
- `/cm:notify preview`：只读预览。按当前 `notify.json` 的文案，用固定的示例字段打印六种提醒（卡住、等待应答、疑似空转、在等你、宿主退出、流程结束）各自的标题和正文；不运行发送命令、不读密钥、不写任何文件。
- 查看、`preview`、`test` 和切换读 `notify.json`（切换时还有 `notify.off.json`）一律走同一个安全读取：不跟随符号链接、必须是普通文件、不超过 64 KiB、打开后核对是同一个文件。不符合时不读它的内容，查看写明「不是普通文件（可能是符号链接）」或「超过 64 KiB」，切换拒绝且不改任何文件。
- 运行时自己发提醒前读 `notify.json` 也走这条边界（同一套检查的同步实现，有对照测试保证两份不偏离）：符号链接、目录、命名管道、超过 64 KiB 的文件一律不读，提醒关闭，`notify.log` 记一行 `off invalid_config unreadable_not_regular_file` 或 `unreadable_too_large`，不报错；不会等待命名管道的写入方，但它仍是同步文件读写，在很慢的文件系统上没有时间上限。平台限制：Windows 上 libuv 把 `O_NOFOLLOW`、`O_NONBLOCK` 定义为 0，那里的打开没有对应的保护（先 lstat 检查、打开后核对是同一个文件仍然有效）。
- 切换会把 `notify.json` 重新排版并写入新的发送命令，文件可能变大；改写后超过 64 KiB 时拒绝切换，原有文件都不动，请先精简（如缩短 `text`、删掉不用的字段）。
- `/cm:notify off`：把 `notify.json` 移到 `notify.off.json`，渠道设置和密钥文件都保留；再切换一次渠道就恢复，原来的 `waitMinutes`、`text` 等字段照旧（切换渠道同样保留它们）。
- 密钥文件你自己用编辑器填，不要贴进对话。文件按纯数据解析：只认 `名字=值`，可带 `export `、成对引号、空行和 `#` 注释；未知或重复的行整份拒绝。文件必须是你自己的普通文件、权限 600（`chmod 600 文件`）。读内容前会确认打开的文件与检查时路径指向的是同一个文件（设备号、文件号都相同），中途被换掉就拒绝。

切换时写入的发送命令是「当前这个 node 的绝对路径 + `notify/cm-notify-send.mjs`」。发送器放在插件目录之外，插件重装、升级不会让路径失效。
node 被移动或升级到别的目录后，旧路径会失效（`notify.log` 记 `failed spawn_enoent`，查看时也会提示），再执行一次 `/cm:notify <当前渠道>` 就修复；插件升级后查看提示发送器版本不同时，同样这样更新。

托管发送器的行为：

- 同一个进程直接发 HTTPS，不调 curl 等子进程；不跟随重定向；始终校验证书（`NODE_TLS_REJECT_UNAUTHORIZED` 不起作用）。
- 只有 HTTP 200 且返回 JSON 里的 `code` 是数字 200 才算成功。失败不重试：超时的请求可能已经送达。
- 总期限 12 秒，从发送器脚本开始执行算起（Node 自身启动、加载脚本的时间不计入，这部分由 CM 的 15 秒强制结束兜底），读标准输入、读配置和请求都在里面。脚本第一件事就记下起点并设好计时器，在这之前不访问文件系统；到点直接以退出码 5 结束；读文件是异步的，计时器不会被挡住。另外每读一个文件前、发请求前、以及每个返回 0 的出口前（包括 `--check` 和演练模式）都按单调时钟再核对一次，时间已用完就不发、不返回 0，而是退出码 5；请求已被接受但已超时的，也按 5 报（可能已送达）。
- 退出码：0 成功；2 配置或密钥问题；3 网络请求失败；4 服务端拒绝或回应不对；5 超过 12 秒期限；6 意外错误（只写固定提示）。`notify.log` 里的 `failed exit_N` 就是这个退出码，可以据此分辨是网络断了还是超时了。失败信息只写 HTTP 状态和 `code` 的类型，不写服务端返回的值。
- 代理：Node 24.5 及以上读取 `HTTPS_PROXY` / `NO_PROXY`（走 CONNECT 隧道）；更老的 Node 不走代理、直接连接。变量要在运行 CM 流程的环境里设置。
- `CM_NOTIFY_DRY_RUN=1`：不读密钥、不联网，只打印脱敏后的请求；`/cm:notify test` 带上它可以先演练。

只有 `command` 恰好是 `["<node 的绝对路径>", "<目录>/notify/cm-notify-send.mjs"]`（程序名是 `node` 或 `node.exe`）才算托管发送器。
其他任何写法都算你自己配置的命令，查看时标为「自定义命令」，切换会拒绝；确认要换成托管发送器时加 `--replace-custom`，原文件会改名为 `notify.json.bak-时间` 作为备份（是改名不是复制，原文件的权限跟着走；从 `notify.off.json` 恢复时则改名为 `notify.off.json.bak-时间`）。
早期的本机脚本 `~/.cm-workflow/cm-notify.py`（`command` 恰好只有这一项）读的是同一组文件，查看时标为「旧版本机脚本」。下次切换渠道会自动把 `notify.json` 改名备份并换成托管发送器，已填的密钥继续可用，脚本本身不动。

**手动配置（自定义命令）**

在 `~/.cm-workflow/notify.json`（设置了 `CM_WORKFLOW_HOME` 时放在那个目录）写：

```json
{"version": 1, "command": ["/absolute/path/to/my-notify.sh"], "waitMinutes": 10}
```

- `command`：要运行的程序和参数，第一项必须是绝对路径；不经过 shell。
- `waitMinutes`：等待会话应答多久后提醒，默认 10。驾驶员停下后不需要你本人拍板的提醒，也先等这么久，期间会话有动作就不发（见上文「什么时候提醒」）。
- `checkWaitMinutes`：宿主请求「跑检查」（`check`、`verification_precheck`、`init_verify`）时，会话要先跑完项目的检查命令（如 xcodebuild、测试套件），正常就要几十分钟，所以这三类提问只看这个门槛，默认 45；其他提问仍看 `waitMinutes`。
- `idleMinutes`：宿主一步做完后等下一步多久算空转，默认 45。真实项目里正常的开发加检查一段常见 45～60 分钟，但那时宿主手上有进行中的操作，不计入。
- `text`：可选，自定义提醒文案，见下文「自定义文案」。
- `frequency`：可选，调提醒频率，见下文「限流与日志」。
- `layout`：可选，`"full"`（默认）或 `"compact"`。`compact` 只写三样：标题是项目，副标题是「会话：会话标题」（没有标题时用会话短编号，都没有时写流程名），正文是为什么停下，再加一行「你要做：……」（流程结束时没有这一行；行首标签沿用 `text.labels.nextAction`，没改过时写「你要做」；内容见下文「消息长什么样」的动作表）。为什么停下只写中文（没有中文对照的原因代码改写成该事件的标题词，原代码仍在标准输入那行 JSON 的 `code` 里）。写成其他值时整个提醒功能关闭并在 `notify.log` 记一行。`compact` 下 `text` 里只有两样起作用：`headlines`（原因翻不成中文或流程结束时用它）和 `labels.nextAction`（只用作「你要做」那一行的行首标签）；`titlePrefix`、`fields` 和其他 `labels` 都不生效。原因代码先查常用对照，没有对照时按代码里的词拼出中文（例如 `review_verification_failed` 写成「审查失败」），仍拼不出来才用标题词。巡检发现宿主已退出时，会话写那个宿主登记时记下的会话标题，不用运行巡检的会话。
- 文件格式不对时，功能关闭，只在 `notify.log` 记一行，不往流程输出里打印。只有 `text` 写错时例外：提醒照常发送，改用默认文案。

命令通过环境变量 `CM_NOTIFY_TITLE`（不超过 60 字）、`CM_NOTIFY_SUBTITLE`（副标题，不超过 60 字）、`CM_NOTIFY_BODY`（不超过 500 字）拿到内容；`CM_NOTIFY_GROUP` 是分组名（项目）、`CM_NOTIFY_LEVEL` 是建议的响铃级别（`timeSensitive`、`active` 或 `passive`）。内置的 Bark 发送器会把副标题、分组和级别原样带上，pushplus 把副标题放在正文第一行。
标准输入还会收到一行同样内容的 JSON。
命令在后台独立运行，流程不等它结束；15 秒内没结束会被终止。

**消息长什么样**

下面是默认文案，可在 `notify.json` 的 `text` 里改（见下文「自定义文案」）；空的字段整行省略。要人处理（卡住、等待应答、空转、宿主退出）时：

```text
CM 需要人处理 · cm-workflow-e2e-real/app
cm-ai · 12.app-version-footer T-001 · 会话 4f9fa27f
下一步：回到会话，回答 QA 判定
卡在：在等 QA 判定（qa_decision_required）
时间：16:00
```

流程结束时：

```text
CM 流程已结束 · cm-workflow-e2e-real/app
cm-ai · T-003 · 会话 4f9fa27f
下一步：会话边界：换新会话，下一项在新会话里运行
时间：16:00
```

- 第一行是标题：标题词加项目。项目取代码目录的最后两级，`app` 这类常见目录名也分得清；两级同名时（如 `cm-workflow/cm-workflow`）只显示一级。
- 第二行是副标题：流程、功能和任务、会话。会话优先写 Claude Code 侧边栏里的会话标题：从环境变量 `CLAUDE_CODE_SESSION_ID` 找到 `~/.claude/projects/*/<会话编号>.jsonl`（设置了 `CLAUDE_CONFIG_DIR` 时在那个目录下），只读文件最后 1 MiB 里最近一条你改过的标题（没有就用自动标题）。不进入是符号链接的项目目录，不读符号链接或非普通文件（如管道），打开后再核对一次目录和文件没被换掉；读取过程中有人反复并发替换项目目录不在防护范围内——能替换这个目录的人本来就能直接改写会话记录里的标题。找不到标题时（例如在 Codex 里运行）写驾驶员启动宿主时 `--host-context` 的值，UUID 只取前 8 位。驾驶员启动时会在本会话输出里打印一行 `[drive] 提醒里的标识：项目 … · 会话 …`。会话标题除了显示在副标题里，也会出现在交给发送命令的标准输入 JSON（`sessionTitle` 字段）和本机宿主登记文件（`~/.cm-workflow/hosts/`）里。
- 「下一步」写给你看：驾驶员给的下一步是空的、超过 80 字，或带着参数、代码名、文件名（如 `--allow-…`、`reviewer_rate_limited`、`.json`）时，改用按原因代码写好的大白话动作，例如审查失败写「回到会话「X」说「继续」，让它重派审查」，QA 已触发但没挂执行器写「必需 QA 已触发但本运行没挂 QA 执行器，说「继续」不会执行 QA：回到会话「X」，决定补开 QA（仅单任务运行）还是重开任务」，规格要批准写「打开规格确认内容，再回到会话「X」说「批准」」，要授权写「回到会话「X」，看它要你授权什么；同意就说「授权」」；没有对应动作时写「回到会话「X」，让它说明停在哪、需要你做什么」。「X」是会话标题，没有标题时用会话短编号。标准输入那行 JSON 另有 `action` 字段放这句动作。
- 其余是正文。常见的原因代码会翻成中文，括号里保留原代码方便搜索。时间是本机时区（遵循 `TZ` 环境变量）的 24 小时制「时:分」。运行编号默认不进正文，仍在标准输入那行 JSON 的 `runId` 字段里。
- Bark 按项目分组，同一项目的提醒在手机上折叠在一起；要人处理的提醒用 `timeSensitive`，「流程已结束」用 `passive`（不响铃）。

**自定义文案（可选）**

在 `notify.json` 里加一个 `text`，只写想改的部分，其余沿用默认：

```json
{"version": 1, "command": ["..."],
 "text": {
   "titlePrefix": "【CM】",
   "headlines": {"default": "卡住了", "done": "跑完了"},
   "fields": {"default": ["nextAction", "task", "code", "runId", "time"]},
   "labels": {"code": "卡在", "runId": "运行"}
 }}
```

- `titlePrefix`：标题开头，默认 `CM`；写空字符串就不要前缀。标题是「前缀 标题词 · 项目」；流程、功能、任务和会话在副标题里，不受 `text` 影响。
- `headlines`：各事件的标题词。键只能是 `done`（流程已结束）、`waiting`（等待会话应答）、`idle`（疑似空转）、`idle_waiting`（在等你）、`dead`（宿主已退出未收尾）、`default`（其他要人处理的情况，默认「需要人处理」）。
- `fields`：正文显示哪些字段、按什么顺序。`default` 用于要人处理的提醒，`done` 用于流程结束；每项是不重复、至少一个的字段名列表。
- `labels`：字段前的名字。
- 字段名只能是 `project`（项目）、`workflow`（流程）、`runId`（运行）、`feature`（功能）、`task`（任务）、`stage`（阶段）、`code`（卡在）、`nextAction`（下一步）、`time`（时间）。默认 `default` 是 `nextAction`、`code`、`time`，`done` 是 `nextAction`、`time`。不支持模板、占位符或表达式。
- 自定义的字符串先删掉所有 Unicode 格式字符（文字方向控制符 U+202A–202E、U+2066–2069、U+200E/200F、U+061C，零宽字符 U+200B–200D、U+2060、U+FEFF，软连字符等），防止倒序或隐藏文字；换行等控制字符换成空格；然后从 `/`、`~/`、盘符加 `:\` 或 `:/`、`\\` 开始，到下一个空白、引号或 `，。；;、）)` 为止的部分一律换成 `<路径>`，不管前面贴着什么字符（所以 `CI/CD` 会变成 `CI<路径>`，自定义文字里别用斜杠）；前缀最多 16 个字、标题词 24 个、标签 12 个，超出截断。整条标题 60 字、正文 500 字的上限不变。
- `text` 写错（键名拼错、字段名不认识、类型不对、去掉上述字符后没有可见的文字、数字、标点或符号；前缀只有写成 `""` 才表示不要前缀）时，提醒不会被关掉，整份 `text` 不生效、改用默认文案，`notify.log` 记一行 `default_text text_config <原因>`；`/cm:notify` 查看会写「文案：默认（notify.json 里的 text 无效：<原因>…）」。
- 改完先跑 `/cm:notify preview` 看效果，不会发出任何推送。

**限流与日志**

- 同一个会话（同一项目、同一 `--host-context`；没有会话标识时按项目、流程和运行）要人处理的提醒合成一件事：卡住、等待会话应答、空转只推一条。只有状态升级（例如从空转变成在等应答）或卡住的原因换了才重新推。
- 宿主还在等（等待会话应答、空转）时，2 小时后仍没处理会再推一条，开头写「第 2 次提醒」，之后不再推，直到状态变化或 24 小时后；会话先应答或宿主结束会取消补发。驾驶员结束时报的卡住没有进程留下来补发，只在同一会话下次再触发提醒且已过 2 小时时，才以「第 2 次提醒」发出。
- 驾驶员这一步有了进展（结果不再卡住）时清掉这件事，下次再卡住会立刻提醒；只清进展之前记下的，进展之后新记的卡住保留。还在等着发的延后提醒（记在 `notify-pending/` 下，一个会话一个小文件）同样按这条规则清掉；同一会话发出立即提醒时，等着发的那条也作废。状态文件正被占用时会短暂重试，仍失败就在 `notify.log` 记一行 `clear … failed`。
- 没有会话标识、宿主也没返回运行编号时（例如启动即退出），按启动参数区分不同运行。
- 「流程已结束」每个运行和任务 6 小时内只提醒一次。
- 所有提醒合计每 10 分钟最多 3 条、24 小时最多 150 条。超出的不单独推，下一条发出的提醒末尾写「另有 N 条提醒为避免刷屏已合并」。
- 可在 `notify.json` 里写 `"frequency": {"followUpMinutes": 120, "windowMinutes": 10, "perWindow": 3}` 调整补发间隔、窗口长度和窗口内条数（分钟 1–1440，条数 1–50）；写错时整个提醒功能关闭并在 `notify.log` 记一行。
- 计数记在 `notify-state.json`；发送失败或被限流只在 `notify.log` 追加一行，不影响流程结果和退出码。

**隐私**

消息只含项目目录的最后两级、流程、运行编号、功能、任务、会话标题或标识、阶段、原因代码和下一步提示。
不含文件内容、日志、diff、审查意见、环境变量或项目目录以外的路径（绝对路径会被替换成 `<路径>`；字段值里紧贴在英文字母、数字或 `_ . ~ -` 后面的斜杠不当作路径开头，例如 `a/b`、`v1.2/x` 原样保留）。
这些文字会经过你选的推送服务，对方能看到；介意的话不要启用。

**手动核对宿主是否还在**

宿主自己的计时器管不到宿主已经死掉的情况。配置了提醒后，每个 JSONL 宿主会在 `~/.cm-workflow/hosts/` 登记一个小文件（进程号、流程、运行、任务、阶段；启动和每次回复时更新，结束时删除）。怀疑有宿主没收尾时，手动跑一次只读巡检：

```bash
node "{CM_WORKFLOW_ROOT}/scripts/cm-patrol.mjs" --report
```

- `--report` 以 JSON 输出各类登记的数量（活着、已退出、过期、格式不对）和最近 48 小时内已退出宿主的详情，不提醒、不删文件。
- 不带 `--report` 时，登记在最近 48 小时内、进程却已不在的宿主会合并成一条提醒，发出后删掉这些登记；活着的、超过 48 小时的和格式不对的登记不动；被限流或提醒未启用时不删，下次再报。
- 它只读登记和「进程是否存在」，不读日志、不读项目文件；会写的只有提醒本身的去重/限流记录和删除已报告的登记。
- CM 不提供定时跑它的配置，也不建议配常驻定时器：定时扫描管不到会话自己派出去的任务，关机和睡眠时也照样没人在。

**示例脚本（归你自己所有，不随 CM 安装）**

下面是一个通用写法：从本机私有文件读 token，用 curl 发出去。地址和字段请换成你的推送服务要求的样子。

```sh
#!/bin/sh
# ~/.cm-workflow/my-notify.sh —— 自己维护，chmod 700
set -eu
. "$HOME/.cm-workflow/my-push.env"   # 里面写 PUSH_TOKEN=...，chmod 600，不要提交到任何仓库
export PUSH_TOKEN                     # 下面的 node 子进程要读到它
payload=$(node -e 'process.stdout.write(JSON.stringify({token:process.env.PUSH_TOKEN,
  title:process.env.CM_NOTIFY_TITLE,content:process.env.CM_NOTIFY_BODY}))')
curl -fsS --max-time 10 -H 'Content-Type: application/json' -d "$payload" \
  https://push.example.com/send >/dev/null
```

脚本只在需要时读取 token，不打印它；CM 也不会把 token 写进日志。

## 可复制的最小清单

```text
# 1. 安装健康检查（安装后或异常时）
$cm-check

# 2. 首次接管代码项目（在代码仓库中）
$cm-init

# 3. 从需求文档生成规格
$cm-prd ~/projects/my-app-specs

# 4. 人工审查后执行
$cm-ai ~/projects/my-app-specs ~/code/my-app

# 5. 测试已有功能
$cm-test ~/code/my-app 用户登录

# 6. 修复已确认缺陷
$cm-fix ~/projects/my-app-specs ~/code/my-app 缺陷描述

# 7. 做行为等价重构
$cm-refactor ~/projects/my-app-specs ~/code/my-app 重构目标

# 8. 讨论方案或研究问题（不会修改代码）
$external-expert 你的问题
```

## 始终由人确认的动作

除括号里写明的例外，工作流不会替你自动决定以下事项：

- 规格是否可以进入实施（例外：常设授权开着且规格无风险点时直接开工；开发中途不改需求、设计和验收标准的补漏，经独立审查后自动生效，每次批准后最多 3 次，批准时加 `--no-spec-amend` 可关闭；常设授权开着时，不改需求、不增删功能、不减弱验收的规格变更也自动批准）；
- 生产发布与真实资金操作；
- 密钥、凭证和权限变更；
- 破坏性 migration；
- 超出已批准任务范围的修改（给任务补范围按上面的补漏规则处理）。

## 延伸阅读

- [安装指南](installation.md)：Codex、Claude Code 与 Windows 安装细节。
- [架构说明](architecture.md)：状态真相、审查通道与测试合同。
- [README](../README.md)：项目定位、能力全景与维护入口。

## 主动安全检查

```text
$cm-security
$cm-security --all
$cm-security {项目路径} --semgrep-rules {外部本地规则文件} --osv-db {外部缓存目录}
```

默认检查当前分支相对主分支的差异及已跟踪未提交修改；`--all` 检查全部已跟踪文件。
先读业务地图，再运行现有本地工具并复核鉴权、注入、文件/命令/网络边界。
扫描不自动安装工具、下载规则/数据库、修改代码或发布；工具缺失会继续可做的复核，
结果明确标记部分覆盖。未跟踪文件、受保护路径、Git 历史不在默认扫描范围。
报告给出位置、业务影响、证据、修复建议与未检查项。工具结果不等于安全保证；
需要修复时再明确交给 cm-fix。详细参数见 `skills/cm-security/references/scan-contract.md`。

## 运行时默认与切换

交互安装在核心成功后提供可跳过的用户默认配置入口；已有文件显示当前值并默认保留。
主动配置才询问“只有 Codex / 只有 Claude / 两个都有”，两家都有再问谁写代码，
预览后输入显示的 8 位确认码才保存为 `~/.cm-workflow/runtimes.yml`，回车或输错都不保存。
`--yes` / `-Yes` 或非 TTY 跳过提问且不写文件。测试时可用 `CM_WORKFLOW_HOME` 覆盖目录。

优先级：**项目 > 用户级默认 > 未声明**。项目没有 `runtimes.available` 才读取用户文件；
显式项目角色字段覆盖用户预设的角色默认值，矛盾配置报字段路径并阻断。
`cm-init` 遇到用户默认直接继承、报告 `来源: 用户级默认`，两级都没有才询问。
配置草稿的运行时五字段必须与所选预设一致；新建配置时还按项目事实裁剪 delivery/tests（local/none 用 branch 或 diff，无 frontend/miniprogram 去掉 browser，未裁剪则给出非阻塞 warning），已有配置只更新运行时五字段。

| 预设 | 写代码 | 审代码 |
| --- | --- | --- |
| `codex-only` | Codex | Codex 的独立新上下文 |
| `claude-only` | Claude | Claude 的独立新上下文 |
| `codex-codes` | Codex | Claude |
| `claude-codes` | Claude | Codex |

直接输入 `$cm-runtime`（Claude Code 为 `/cm-runtime`）会先展示当前有效配置、来源和模型别名，
提供 `[1] 保留当前配置（推荐，默认）`、`[2] 修改运行时预设`、`[3] 查看高级模型配置说明`。
保留时不写文件，配置缺失也不会创建；高级选项只显示说明与校验方法。只有选 2 才进入：
`[1] 当前项目 / [2] 用户级默认` → `[1] 只有 Codex / [2] 只有 Claude（默认） / [3] 两个都有`
（选 3 再选 `[1] Codex 写、Claude 审 / [2] Claude 写、Codex 审（默认）`）→ 预览后由你在对话里明确回复同意才保存（8 位确认码只出现在终端向导）。
终端无参数运行 `node <workflow-root>/scripts/cm-runtime.mjs [--project PATH]` 进入同一向导。
有项目配置时范围默认 1，否则默认 2；无配置选 1 会提示从模板新建。工具问题与写代码问题直接回车默认选 Claude；
Ctrl+C、EOF、拒绝确认或最终确认直接回车均不写。
预览显示目标文件/范围、字段前后值、当前项目保存后的实际有效值；项目声明覆盖用户默认时会说明
当前项目不会切换。模型别名保持原样，但更换适配器后可能不兼容。校验不证明模型可调用或配额可用。
等待确认时相关配置改变会拒绝旧确认，须重新预览；无效配置报告错误并保留，不自动修复。
非 TTY 无参数打印用法并退出 2。

安装器、终端向导与人类可读诊断按系统语言显示中文或英文：
`CM_WORKFLOW_LANG=zh|en` > `LC_ALL` > `LC_MESSAGES` > `LANG` > Node Intl > 英文兜底；
locale 以 `zh` 开头用中文，其他用英文。Windows 安装器传入 `Get-Culture` 作为 locale。
机器字段、预设名和退出码保持不变；用户默认文件的注释也随语言切换。
自动化可继续使用显式子命令：

```text
$cm-runtime show
$cm-runtime set claude-codes --project /path/to/project
$cm-runtime set --user codex-codes
$cm-runtime unset --user
```

Claude Code 用 `/cm-runtime`，macOS/Linux 兼容 `/cm:runtime`；终端入口为
`node <workflow-root>/scripts/cm-runtime.mjs`。`show` 显示 `runtimes_source: project|user|none`、
有效预设（运行时五字段无法匹配时为 custom）、coder/reviewer adapter/source/model 和声明路径。
CLI 缺失只 WARN，不代表配额检测。

会话向导先执行 `preview <preset> [--project PATH | --user]`（可加 `--json`），
明确确认后用 `set ... --expect-preview <preview_sha256>` 核对同一预览。两次调用须保持相同项目工作目录、
语言、运行时和用户配置目录；用户级预览在代码项目根执行，以展示该项目的覆盖关系。
`preview` 不写文件或日志；显式 `show/set/unset` 命令仍可用于原有自动化。

`set` 只改声明和 coder/reviewer 的 adapter/source，保留模型、策略、注释、格式等其他原文；
新配置从模板生成。`set --user` 改全局默认，`unset --user` 只删除用户默认，不清项目声明，
不等于恢复所有默认值；不提供通用重置或任意模型编辑器。
这些操作不修改正在运行的 run；run 创建时已绑定配置。`set` 记录独立的 `decision/route` 日志，
不借用业务 run 指针；若日志失败会明确提示“配置已写、日志失败”。`show` 不写日志。
