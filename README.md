<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="CM means Create More：把需求变成有规格、测试和审查记录的代码交付">
</p>

# CM Workflow

**安装在 Codex 或 Claude Code 中的规格驱动开发工作流。** 从明确需求、人工确认，到实现、独立审查与测试，让每项交付都有可检查的依据。

<p>
  <a href="https://github.com/kingxiaozhe/cm-workflow/actions/workflows/ci.yml"><img src="https://github.com/kingxiaozhe/cm-workflow/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-151515" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/Codex-native-2E6655" alt="Codex native">
  <img src="https://img.shields.io/badge/Claude%20Code-compatible-C44B32" alt="Claude Code compatible">
</p>

[快速开始](#快速开始codex) · [升级旧版本](#升级旧版本) · [选择命令](#选择命令) · [支持范围](#支持范围) · [使用手册](docs/user-guide.md) · [更新日志](CHANGELOG.md)

## 最近更新

**0.27.4**

- **用 volta、asdf 这类 node 版本管理工具时，运行日志不再写不进去**：以前每次报 `role_log_failed`，开发卡住。现在先找到真正的 node 再启动，也可用环境变量 `CM_NODE_BIN` 指定 node 的绝对路径；任务完成门禁同样适用。
- **Node 版本不够时，报错写明找到的是哪个 node**：附上需要的系统和 Node.js 版本、当前找到的版本和文件位置。
- **`/cm-prd` 审查回包格式不对时，说清是哪个字段，而且不白费这次审查**：文档写全了原审查回包的格式，驾驶员启动宿主前先检查，报错写明字段、期望值和实际值，改好后重跑同一命令即可。
- 其余改动见 [CHANGELOG](CHANGELOG.md)。

**0.27.3**

- **外部模型审查的进程一启动就退出时，运行不再卡死**：流程已看到审查进程退出（不是超时）、没有结论、也没有可对账的回执时，任务开发流程给出 `abandon_review`，修 bug 流程给出 `abandon_review` 或 `recover_final_review`，放弃留有记录，之后可重新审查；已卡住的旧运行升级后同样能解。启动失败单独归类为 `reviewer_process_failed_on_start`，并保留审查 CLI 报错输出的最后一小段（密钥、令牌已隐去）。被旧运行挡住的新任务，报错会写明是哪个运行、怎么解。
- **两轮审查都没过时，流程可以自己再修一次、再审一次**：控制策略的 `reviewContinuation` 对能用的新运行默认按 `auto` 保存，不用停下等人重开。
- **常设授权下，一个任务等你回答时，流程先去做不受影响的任务**；只给任务补范围这类小改规格，经独立审查后自动生效，不再等你回复。
- **任务检查可以同时跑**：PLAN 加 `checkConcurrency`（1..8），默认仍逐条跑。
- **改动文件很大的任务，Claude 审查不再因为「输入超长」反复失败**；审查材料确实超出模型上限时，流程直接停下说明出路。
- **修 bug 时走查漏写了模块，可在原运行内补正**；规格流程取消不再因遗留字段报错；误启动后马上取消的运行不再挡住同一任务的重开。
- 其余改动见 [CHANGELOG](CHANGELOG.md)。

**0.27.2**

- **按规则判断文字的任务，第二轮审查不再因为又一种新写法卡住**：验收标准和用例都没点名的新写法记为以 `Scope question:` 开头的小问题，不阻断，任务收尾时列给用户问一次要不要纳入范围；崩溃、丢数据、安全问题或把原来正确的结果改错的照旧阻断。只影响 cm-ai 任务审查。
- **公司电脑拦自定义接口地址时，Claude 审查预检可显式走正常通道**：设环境变量 `CM_CLAUDE_PREFLIGHT=channel` 后，预检不改 `ANTHROPIC_BASE_URL`，改用与真实审查相同的命令跑一次并核对 CLI 自报的模型、工具和 MCP；证据比默认方式弱，回执写明证据类型。不设时行为不变。

**0.27.1**

- **`replace_inputs` 之后能经驾驶员开新批次**：PLAN 填 `session`（新批次标识）和 `predecessor`（旧批次终止记录）用 `start` 即可启动，不必绕开驾驶员直接起宿主；`session`、`specs`、`project`、`runtime` 填错时驾驶员直接写明该填的值。
- **cm-prd 修改存档超过 1 MiB 后不再卡死同一变更的重试**：修改存档和 `.cm-specs-status` 按写入上限 16 MiB 读回，用户规格与输入文档仍按 1 MiB 读；保存后的回包超过 1 MiB 时只回规格文件数、`test-cases.json` 文件数和 `manifest`（`.cm-specs-status` 的路径与 SHA-256），完整清单看 `.cm-specs-status`。

**0.27.0**

- **新增策略 `qa:"external"`，QA 交给后续环节的运行不再停下等人**：用 `qa:"disabled"` 建的运行到功能末尾仍会停在 `qa_triggered` 等人（这个停点保持不变）；新建运行改用 `external` 后，必需 QA 记为「按策略跳过」继续收尾到 `run_done`，回执写明 QA 没做、不是通过，项目收尾只认能核实的跳过记录。`external` 须在新建时选定并带工作流配置（其中 `qa` 可为空），之后不能补开 QA；批次规划器可用 `--control-config` 按同一策略排组。
- **停在 `qa_triggered` 时三处提示说法一致**：没有 QA 执行器时，驾驶员、提醒通知、恢复指引都写明说「继续」不会执行 QA，出口相同；挂有执行器时提示运行 `advance` 执行或读取 QA，上一轮中途断掉时不再误报「已执行」。
- **cm-prd 两处存档上限不再轻易撞上**：摘要证据会超 1 MiB 时，历史 feature 改为只记每个文件的哈希；拆分修正存档上限从 256 KiB 放宽到 1 MiB（单份修正提案仍限 256 KiB）。
- **审查不再因规格明确不做的情况卡住**；cm-fix 重开同一缺陷时带上之前的根因审查意见；批次成员的准备日志按完整批次 ID 分目录；运行分析显示逐条检查耗时。

**0.26.0**

- **cm-ai 两轮审查逐条对账（新运行默认开启）**：首轮写明每条阻断违反的规则，补交时逐条说明修复或异议，第二轮逐条核销。启用对账、由 Claude 审查且缺少新格式预检回执的新运行，需要补做一次预检，单任务启动时会自动补做。
- **cm-ai 批次成员可先准备工作树再开发**：用 `worktree.copy` 复制被 Git 忽略的本地文件，用 `worktree.setup` 运行准备命令。另修复项目里有被忽略的 `.env` 时任何任务都开不了。
- **接续来的规格目录可以再开 `/cm-prd` 变更会话**：`replace_inputs` 接班后的新目录，以前只有首次接班会话能打开；现在只要首次接班会话已按旧终止记录中的身份和输入落盘、代码目录相同或是同一 Git 仓库登记过的工作树、规格已发布，并且首次接班批次的拆分审查已完成，就能另开变更会话。详见[更新日志](CHANGELOG.md)。

**0.25.2**

- **macOS 上用 `/cm-check` 自动升级 Claude 端不再失败回滚**：0.25.1 升级时，改写文档链接的脚本在系统临时目录下被误判为“没在运行”，什么都没改，装完自检报链接断开并整体回滚；安装器报告已回滚本次写入时，可继续使用升级前的版本。现在入口判断按真实路径比较，同类写法一并改掉。本版成为 npm 最新版后，再运行一次 `/cm-check` 会重新尝试升级；按安装清单查出本机改过 CM 文件时，仍会先停下请你确认（缺少安装清单的旧安装不做这项核对，见[安装指南](docs/installation.md)）。详见[更新日志](CHANGELOG.md)。

**0.25.1**

- **只用 Claude 的用户能完成更多环节**：`claude-only` 预设下，规格独立审查接受 `claude-cli`；Claude 子进程带上 `ANTHROPIC_BASE_URL`，走网关的用户能审查和开发；公司下发的 SessionStart 钩子不再让 Claude 审查和开发报 `missing_init`。托管环境固定了接口地址时，Claude 工具预检照旧拦住，只是会说明可能的原因和出路。
- **升级与自检更稳**：修复 Python 3.14 在 `FORCE_COLOR` 下安装自检失败回滚；修复 `cm-check-runtime.sh` 在 `pipefail` 下偶发误报；Claude 安装下 `cm-check` 可引用 `templates/cm-VERSION`。`/cm-check` 自动升级遇到本机改过的 CM 文件时会列出这些文件，你明确同意后按这份清单重跑覆盖；清单变了就停下。最后一次核对之后、安装器替换完文件之前新改的文件仍可能被覆盖，同意前先结束其他 CM 会话。详见[更新日志](CHANGELOG.md)。

**0.25.0**

- **技能自动调用默认不再外发**：handoff、wayfinder、improve-codebase-architecture 三个技能默认只用本机关键词判断；要用 TypeSafe 的 Jev 判断，在 `~/.cm-workflow/skill-hints.local.json` 写 `"judge": true`。升级没换掉的旧钩子仍可能外发，`cm-check` 会提示；要立即停止，在旧钩子读取的 CM 目录（`CM_WORKFLOW_HOME`，默认 `~/.cm-workflow`）下的 `skill-hints.local.json` 写 `"judge": false`；换过 `CM_WORKFLOW_HOME` 的，旧目录挂在用户级配置里的钩子 `cm-check` 会逐条列出，项目自己配置里的需要自己检查。详见[更新日志](CHANGELOG.md)。
- **cm-fix 更早拦住配置错误**：路径清单写错、缺走查配置在建运行时就报出具体哪项；步骤计时在磁盘卡住时最多等 10 秒、不再拖住会话，`cm-run-analysis` 逐行核对计时文件；冻结基线编码后能放进 1 MiB 的都能无损保存。详见[更新日志](CHANGELOG.md)。

**0.22.0**

- **新运行记下 CM 版本**：`cm-ai`、`cm-fix`、`cm-prd`、`cm-test`、`cm-refactor`、`cm-init`、`cm-idea` 新开的运行和会话会记下是哪个版本开的；旧版本不能继续新版本开的运行，会直接说明要升级到哪个版本。升级前开的运行照常继续。详见[更新日志](CHANGELOG.md)。

**0.21.7**

- **运行时向导默认选 Claude**：安装向导和 `cm-runtime` 直接回车就是只用 Claude、Claude 写 Claude 审；保存配置要输入每次随机的 8 位确认码，粘贴的旧输入不会误保存。
- **声明 Claude 审查后不再先试 Codex**：兼容流程的审查通道说明改为遵守声明；JS 默认入口的限制写进 `js-host.md`。
- **状态栏不再串项目**：只显示属于当前会话项目的 CM 状态，别处的旧状态不显示。详见[更新日志](CHANGELOG.md)。

**0.21.6**

- **修复 Claude 兼容安装下技能里的文档链接失效**：技能里指向 `docs/` 的链接装完后能打开；`cm-check` 新增链接可达检查，不会误查你自己装的技能。
- **修复 `cm-check` 被大文件误阻断**：技能目录里有超过 1MB 的文本（如其他技能自带的压缩脚本）时不再启动即报 `init_draft_target_invalid`，阻断信息会指出具体文件。详见[更新日志](CHANGELOG.md)。

**0.21.5**

- **cm-ai 新任务支持软链**：项目里有软链不再一建基线就报错；开发可以新建、改指向或删除软链，CM 会核对它不指出项目、不指进 `.git` 和规格目录。已有任务不受影响。
- **当前会话运行可放宽单次调用期限**：设备检查等耗时长的步骤，可用 `--call-timeout-minutes`（30–60）放宽，已因超时停下的运行恢复时可补上。
- **技能提醒更少误触发**：多认「不需要」「没必要」、won't 等否定说法和中文单引号，条件句照常触发。详见[更新日志](CHANGELOG.md)。

**0.21.2**

- **cm-prd 遇到项目规则禁用 CM 时先问一次**：项目规则写了「不用 CM」且仍有效时，生成规格前先问你，未确认不写规格。
- **用 gpt-6.2-sol 审查时预检不再必然失败**：审查进程关掉 Codex 0.167 默认带上的两个工具。
- **cm-prd 会对照现有业务倒推需求缺口，逐轮追问后再出规格**：分析需求后，对照业务地图和代码检查角色权限、状态流转、增删改查、老数据、相邻功能、入口通知、报表导出七项，找出文档漏掉的地方；分轮提问，每轮最多 5 题，每题带出处，能推荐时给推荐答案；会改变范围、权限、数据的问题答完才生成规格。详见[更新日志](CHANGELOG.md)。

**0.21.1**

- **接近存档上限的任务提交可以正常读回**：单条存档上限放到 4 MiB 后，任务提交记录读取时仍按 1 MiB 校验，超过 1 MiB 的提交写得进却读不回；现在读写同用一个上限。
- **技能交接不再被否定句和引号误触发**：「不要换个会话」这类说法和引号里的词不再触发交接。详见[更新日志](CHANGELOG.md)。

**0.21.0**

- **开发中途补规格分级生效**：只给 tasks.md 追加「范围与验收不变」这类纯声明的版本记录直接换绑；补任务范围、为已有验收标准补任务或新增用例，由独立审查者审过后生效并通知你；改需求、设计、已有用例或已完成任务，仍要你回复「开始」。改变已有任务验收的版本说明一律按改需求处理。
- **大任务不再卡在存档上**：单条运行存档上限从 1 MiB 提到 4 MiB；超过 1 MiB 的审查包只存一份、后续步骤引用它。批量、并行等不支持归档的运行仍按 1 MiB 在交付前拦下。
- **启动前体检报得更全**：缺答案文件一次列全，多余的浏览器 QA 声明、缺重开目标、被忽略的大构建目录都在开跑前报出；宿主心跳与启动期限放宽，大代码根下不再被误判卡死。
- **规格自检与收尾修复**：标为 NOT_APPLICABLE 的验收条目不再要求用例覆盖，任务范围接受带方括号的文件名，大 feature 的规格变更只算实际改动的文档。详见[更新日志](CHANGELOG.md)。

**0.20.0**

- **必验合同（需手动启用）**：在任务、关联 AC 或用例里写 `必验:`、`必跑测试:`、`必跑检查:` 等明确标记，新运行就会冻结这份必验清单，开发报告必须逐条作答，完成前核对证据。没写标记的旧规格照旧运行。
- **命令只认明确声明**：只有本行、上级行或标题写明 `必跑检查：` 之类声明的命令才会被要求执行，“禁止运行”或示例里的命令不会。
- **只读查询**：批准前验收预览 `cm-acceptance-preview.mjs`、分层完成摘要（任务、功能、项目、收尾分开显示）、阻断说明、人工验收和部署声明 `cm-delivery-evidence.mjs`、运行耗时与用量分析 `cm-run-analysis.mjs`。
- **升级注意（常设授权更严）**：tasks.md 里改写既有条款不再自动批准，要逐条证明验收没有减弱；设计追加、新任务小标题、依赖追加仍可自动批准。详见[更新日志](CHANGELOG.md)。

**0.19.0**

- **每个任务的测试按风险分层**：`/cm:prd` 拆任务时单元测试全跑，界面测试只跑本任务新写的和直接牵连的旧测试，功能末尾再统一回归；改了共用模块却没跑牵连测试，开工体检会提醒（牵连关系记在项目 `TESTING.md` 的「牵连测试」表）。
- **开发中途改规格只确认一次**：提案卡只问一次「开始」，确认、保存、放行一步完成；审批绑定到你确认的那份提案。
- **常设授权：一路执行到底**：用 `cm-autonomy.mjs on` 按你的原话开启后，任务之间自动继续、审查没过自动修好重做（同一任务最多 2 次），只在改需求、额度用完等致命问题时停下并立即手机提醒。默认关闭。详见[更新日志](CHANGELOG.md)。

**0.18.0**

- **升级注意（开发方式）**：`/cm-ai` 新批次默认按 `tasks.md` 自动分组，符合条件的任务各自在 worktree 开发，独立任务可并行；功能末任务、要用设备的任务和部分 QA 场景仍在主目录串行。项目配置写 `parallel: {enabled: false}` 完全不建 worktree，写 `parallel: {worktree_all: false}` 恢复以前只让可并行任务进 worktree 的做法。升级前已开始的运行和批次按原配置恢复。
- **升级注意（安装）**：安装器默认装上缺的作者技能，并默认挂上技能提醒钩子。有 TypeSafe 密钥时，三个自动调用技能会把消息前 500 字发给外部服务判断。不想要时：安装加 `--no-matt-skills`、`--no-skill-hints`；已挂的钩子在本地文件写 `"enabled": false` 关掉，写 `"judge": false` 只用本机关键词。详见[安装指南](docs/installation.md#optional-skill-hints-trial)。
- **人工走查能留在批次里**：任务语法升到第 3 版，功能末任务可标 `- 开发: 会话`，由当前会话实时完成；进行中的 `/cm:prd` 会话保持原来的规则版本。
- **iOS 等原生项目能开着自动质检**：质检可复用任务检查结果；关着质检做完的 v2 运行能补开一次；答复窗口太短会提前拦下。
- **宿主自己验证「先失败、后通过」**：新增 v2 策略 `verification:"auto"`，开发进程交付后由宿主实跑闸门。
- **限流与提醒更可靠**：Codex、Claude 的审查限流在受支持入口会自动等待并限次重试；开发进程限流会明确提醒，仍需你授权重做。手机提醒只在真要你处理时才响，并写清要做什么。详见[更新日志](CHANGELOG.md)。

**0.17.1**

- **PRD 历史回执不再阻断当前新批次**：旧 feature 的归档问题只登记附注，当前规格和准备后的漂移仍严格核对。
- **宿主防空等与防误关**：驾驶员使用传输心跳和阶段期限；`host_busy` 说明原操作仍在执行，默认关闭拒绝在途工作。
- **Claude 审查预检恢复正常启动**：兼容初始化前的 `ui_invalidate` 显示通知，保留原有解析和权限边界。
- **恢复提示与贡献者测试入口对齐**：保留旧运行合同，统一测试清单并补齐失败诊断。详见[更新日志](CHANGELOG.md)。

**0.17.0**

- **升级注意**：新建 `cm-ai` 运行改用 `--control-config` 选能力（`development` / `bootstrap` / `qa` / `qaFix` 四个模式），不再传一串 `--allow-*`；`--human-authorized` 已删除。已经在跑的旧运行继续按原协议走完，两种入口不能互用。
- **审查不再逐轮要授权**：常规独立审查在已确认范围内自动推进最多两轮；N4 不再先让作者自审。门禁的目标收缩为「防手滑、防过期证据」，文档写明它不承诺抵抗拥有完整写权限的人。
- **N6 质检改成固定检查点**：feature 完成、连续五项没做 QA，以及 migration、认证、授权、支付、API 这些关键路径命中就触发，不再打四维分数。
- **手工走 N1–N8 的项目也能核对改动清单**：N3 编辑前先 `capture-baseline`，N4/N5 和完成入口按实际新增、修改、删除的文件核对 `changed_files`；兼容任务第二轮阻断后可以做一次有来源声明的受控补正。
- **提醒更结实**：设置、锁和状态文件被换成链接、管道或超大文件时直接跳过不卡住；发送失败能从 `notify.log` 看出是超时（5）、断网（3）还是意外错误（6）。

**0.16.9**

- **新增 `/cm:notify`（Codex 里是 `$cm-notify`）**：卡住、结束、等待的手机提醒可以在 Bark（iOS）和 pushplus（微信）之间一条命令切换，同一时刻只开一个。能看到两个渠道的密钥有没有填好（只说填没填，不显示内容），能发一条测试推送确认真的收得到，也能先预览、再自定义提醒的标题和正文。暂不支持 Windows。见[使用手册](docs/user-guide.md#卡住时提醒到手机可选)。
- **答案缺失、无效、迟到或进程断了，`cm-ai` 不再卡住**：外部应答缺口第 1～4 批补完。遇到这些情况，现在会以可以重试的方式退出，或者直接拒绝并用中文告诉你下一步。比如文档同步失败只重做文档同步，不用把开发重做一遍；审查授权被拒后，只有你明确确认才会重新授权，不会自己重试。
- **提醒更省心**：默认文案把「下一步」放第一行，时间改成本机时间；运行时读取提醒设置也更安全：设置文件被换成符号链接、命名管道等非普通文件时，会关闭提醒并记一行诊断，不会跟随链接，也不会等待命名管道的写入方。读取仍是同步操作，在很慢的文件系统上没有超时上限。
- **测试在 CI 里更快**：把最慢的两份测试拆开并行跑，CI 的测试分组也按实际耗时分配，不影响任何使用行为。

**0.16.8**

- **卡住时能推到手机**：在 `~/.cm-workflow/notify.json` 配一条本机命令后，流程停在要人处理、整个流程跑完、宿主等你应答超时（检查类按 45 分钟）、宿主开着却 45 分钟没人发下一步，都会提醒一次；同一件事 6 小时内只发一次，带限流，发送失败不影响流程。见[使用手册](docs/user-guide.md#卡住时提醒到手机可选)。
- **提醒能做到什么写清楚了**：只发一次不补发、关机或睡眠时不发、没有常驻监督进程；会话自己派出去的后台命令不在范围内。`cm-ai` 宿主说明「启动前」新增派发纪律：后台命令带超时、不另写等待脚本、非交互调用 Codex 要关输入、拿到终态先核对再重跑。
- **省 token**：`cm-ai` 每次启动必读的宿主说明从 75KB 减到 25KB，异常恢复按需再读；单任务、cm-prd、cm-fix 收尾时建议换新会话开始下一项；新增只读的 token 用量报告 `scripts/cm-token-report.mjs`。
- **质检不再卡死**：执行超时、范围内文件被改、浏览器证据放错位置、已作废任务的用例、被独立 `cm-fix` 修过的任务，都有明确出口；`cm-fix` 二轮诊断不合格或原因审查无结论，也不再停在 `unknown`。
- **受保护路径与批次选择**：任务 scope 含 AGENTS.md、CLAUDE.md 等保护文件时在建运行前拦截；`--feature N.slug` 可显式先做后面的批次；并行组「只能新建文件」改由 runtime 强制；当前会话开发可指定另一工具审查（`--review-runtime`）。
- **手动核对宿主**：`node scripts/cm-patrol.mjs --report` 查看哪个宿主进程没收尾。

**0.16.7**

- **首次规划按目标组织任务**：相关低风险文案、样式和小交互可合并为能独立验证和回滚的任务；保护基线、明确独立边界及真实契约依赖继续保留。
- **既有运行保持兼容**：不改角色配置、已有任务列表或每任务 N4 独立审查；在途规划请求继续使用原始指引。
- **收益仍待验证**：有限规划对照为 2→2、4→4，未显示任务数下降，也未证明 token 或费用节省；高风险仅验证原设计门禁。

**0.16.6**

- **运行时配置默认保留**：打开 `cm-runtime` 先看当前配置和来源，主动选择修改才进入预设向导；高级模型入口只提供说明和校验方法。
- **外部模型按 provider 配置**：单任务、批次及修复可显式启用 `cm-model-setup.mjs` 的模型及可选强度；宿主保持当前模型，run 冻结参数，未知调用停止重派。见[配置与恢复边界](docs/external-models.md)。
- **确认前看清影响**：预览目标、字段变化和项目覆盖关系，最终要输入预览显示的 8 位确认码，回车或输错都不保存；确认期间配置改变会要求重新预览。安装后的配置可跳过，已有用户默认优先保留。
- **保留模型别名并提示兼容性**：切换预设不改已有模型或正在运行的任务；配置校验不代表新适配器一定支持该模型。

**0.16.5**

这一版修的都是拿 cm-ai 跑真实项目（AI潮）时撞上的阻断：跑到一半卡死、报错看不懂、只能手改文件才能继续的情况，现在大多有了明确的出口。

- **中断和超时不再卡死运行**：宿主在审查中途被杀或审查进程出错，可以在原运行上留痕放弃并重派审查；在开发或收尾中途被杀，可以留痕放弃这一步、正式关闭原运行，再新建运行重做；QA 评估超时、检查超时都能重试，环境原因造成的 QA 阻断可以在原代码上重跑。
- **重试是真的重做**：审查退回后第二轮用第二轮的答案，清理后重试真正重跑开发，检查没过不送审；重试次数和收尾不会再撞上限把自己锁死。
- **规格中途改了也能接着跑**：任务进行中重新批准规格，只要改动只涉及其他任务，就能显式换绑到新规格继续；批次成员会写明能走的出口。
- **报错说人话**：启动参数不对会点名是哪个参数、和创建时哪里不同；cm-prd 审查闸门的每种拒绝都带固定错误码和原因，不再只报 `unavailable`；扫描代码目录时跳过系统和构建杂文件，出错写明路径。
- **规则任务（通常是 T-002）能用单任务驱动跑完**：会话核验没通过时停在可重试的状态，改好后在原运行重新生成和核验，不会再落到无法恢复的 `unknown`。
- **重做任务会带上旧的审查意见**：审查轮次用完后新建运行重做，第一轮开发和审查会看到上个运行最后一次审查的问题清单（只作参考，不跳过审查）。

**0.16.4**

- **项目类型通知不再导致审查失败**：Claude Code CLI 2.1.x 在 Xcode 等项目目录里会多发一条「项目类型」通知，而且可能排在初始化消息前面，CM 的审查解析器不认它，真实审查就以 `transport_incomplete` 收场。现在审查方和开发方的解析器都能接受这条通知，其余消息仍按原规则严格校验。
- **规格批准后还能继续改**：批准规格时，`.cm-specs-status` 里「上一次变更记录」的编号被丢掉，此后任何 `cm-prd --change` 都报审查记录被改动，规格批准后就改不了。现在批准和摘要发布都会保留它；已经丢了的规格，按 `skills/cm-prd/references/js-change-recovery.md` 核对：能证明是哪一份变更归档对应这次批准时才人工补回，证据有歧义就停下交人重审。
- **大任务不用再手改安装文件**：一个开发答案超过 64 KiB（一次写好几个源文件）时宿主会拒收。现在单任务和批次宿主都支持 `--input-limit BYTES`（最多 4 MiB），只影响传输，恢复时也能换。
- **cm-prd 自检命令有输出不再误判失败**：驾驭员跑自检命令时，只要命令打印了东西就被当成失败，现已修正。
- **`/cm-check` 按实际运行时打标签**：从 Claude Code 跑自检时，独立审查通道不再被误标成「已声明未派发」。新增 `--runtime codex|claude`，优先级为 `--runtime` > 环境变量 `CM_RUNTIME`；两者都没有时标「未判定」，不再乱下结论。

**0.16.3**

- **审查过的任务可以显式重做了**：独立审查用过的交接文件不能覆盖。QA 因宿主或环境证据不足而 BLOCKED、且满足重跑条件时，原本就能在原运行上用 `--rerun-blocked-qa` 重跑 QA；但确需重新开发、新建运行时，会一直报 `handoff_exists`，任务就跑不起来。现在报错会直接给出三条出路：原运行修订填错的 QA 配置、原运行重跑被环境卡住的 QA，或把任务改回 `- [ ]` 后用新运行带 `--supersede-reviewed-evidence --supersede-reason` 重做。旧交接和审查回执按内容摘要归档到 `.reviews/.superseded/`，不会删除。
- **换一个聊天会话也能接着跑**：cm-ai 的单任务运行（及其 QA 修复子运行）和 cm-fix 都能由新会话接手原运行；批次运行和旧受保护兼容入口不在此列。新会话第一次签审查授权前会记进存档，并被排除在审查员之外，只读打开不写记录。0.16.1～0.16.2 期间已换会话签过授权的旧 cm-fix 运行，仍只能由当时签授权的会话继续。
- **流程不再把自己锁死**：cm-prd 的拆分审查可以修正需求与设计，自检失败可以交人裁决，原材料中途变了可以正式结束旧批次再开新批次；cm-fix 的本地步骤结果丢失时可以显式放弃重做，诊断为 `design_change` 的运行能走到升级收尾，最终审查要求补测试时第二轮也能继续；cm-refactor 审查要求补判官测试时，第二轮可以受控修订。
- **九个工作流宿主都有单步驾驭员**：`scripts/cm-*-drive.mjs` 一次推进一步，先按「这一步会问什么」查齐答案文件再发指令，缺什么在启动前就说清楚，已知的缺口不会再半路把运行留在 `unknown`；宿主若问到预检没覆盖的问题，驾驭员会明说这一步将停在 `unknown`。人工文件只提供判断和内容，执行证据只来自真实运行的命令。
- **审查预检能认出错误的模型名**：本机 Claude CLI 不认识的审查模型 id（例如 CLI 2.1.x 上的 `claude-opus-5-5`，应写 `claude-opus-5`）现在在预检时就判失败，不会拖到真实审查才以 `transport_incomplete` 收场。

**0.16.2**

- **重名当场拦下、出错能定位**：任务编号重名在建运行时就报错，不再等到红灯测试把一轮做废；失败诊断带上是哪一行代码拦的。CI 改为自动收集全部检查，只固定排除 7 份需要 Codex 沙箱的测试，这 7 份在发版冒烟时补跑；改名前的 METRICS 旧表头也能继续识别。

**0.16.1**

- **cm-fix 能走到收尾**：收尾不再只认 `delivery: diff`；换会话能打开原运行；做过 `pod install` 的 iOS 项目也能拍基线快照。

**0.16.0**

- **cm-ai 从「跑不完」到「跑得完」**：交接文件撞名不再卡死任务；独立审查与 QA 用例的等待时间可以单独调大；新增可选的交付前验证闸门 `--verification-precheck`，只拦不放。

**0.15.5**

- **安装时会问你要不要开启新版提示**。此前安装完只有一句含糊的「自动更新器未自动启用」，已经开启的人也会看到这句（是错的），没开启的人又不会当回事，结果几乎没人用上这个功能。现在安装器会先看你实际配没配，再决定说什么；没配且是手动安装时，问一句、你答 y 才写入。用 `--yes` 静默安装的不会被改动任何配置，只会打印该加什么。
- 它**只加一条「有新版就告诉你」的提示**，不会顺手打开后台自动升级——那是另一回事，仍需你自己决定。你的 `settings.json` 里原有的内容（比如自定义状态栏）不会被动。

**0.15.4**

- **`/cm-check` 新增快速模式**：日常只想确认「装没装对、版本对不对」时，跑快速检查约 12 秒出结果，不再等十几分钟。完整检查的时间几乎全花在逐个文件核对引用关系上，快速模式跳过这一段。结论会明确标为「仅机械检查」而不是「通过」——跳过的部分不会被说成检查过了。机械检查本身发现的问题照常报错，不会被跳过。

**0.15.3**

- **`/cm-check` 在 Claude 版安装上不再假报 BLOCKED**：有两组检查查的是 Codex 插件专属文件，Claude 版安装本来就没有，此前只能算「查不了」，于是健康的安装也永远拿不到 PASSED。现在按安装方式区分：不属于本安装方式的产物记为「不适用」，而真正证据不足的仍然照常阻塞——不是靠放水换来的通过。
- 顺带修掉 cm-check 报告里的版本号在 Claude 版安装上总是空的问题。

**0.15.2**

- **同 feature 并行开发现在可用**：无依赖、改动文件互不重叠的任务可分组，各自在独立 Git 工作树开发，再串行合并回主分支，成员 QA 延后到该 feature 最后一个任务统一执行。此前这个能力只存在于代码里、没有文档，从正常入口用不到。需要注意的是：当前会话模式下写代码仍是逐个进行，并行重叠的是审查与流程开销，不要按成倍提速预期。
- **升级注意**：并行成员分支改名为 `cm/{批次前缀}/{feature}/{任务号}`。此前被阻断的成员会留下不带批次前缀的分支并永久占住名字，导致同一任务再也跑不了批次。升级前创建、尚未跑完的并行批次请用旧版本收尾。
- **QA 环境支持桌面与后端/CLI/库项目**：此前只能填 Web / App / 小程序，纯后端或命令行项目要开 QA 只能谎报成网页。现在可以如实声明。
- **METRICS 新增「执行方式」列**：区分任务是串行跑的还是并行组成员，这样才能看出并行到底省了多少时间。

**0.15.1**

- **cm-security 现在会记运行日志**：安全扫描开跑与收尾各写一条运行日志（范围、结论词、发现数量、覆盖率、报告路径），与其余主流程命令一致；扫描逻辑、报告门禁与只读边界均未改动。此前 `cm-security` 是唯一没接入运行日志合同的主流程命令，`cm-check` 会因此报一处断链。
- **修复 Claude 安装下的版本号误判**：`~/.claude` 是 Claude Code 自己的主目录，那里出现与 CM 无关的 `VERSION` 文件时，`cm-check` 会把它当成 CM 版本——轻则版本号报错，该文件版本号更高时 `cm-check` 会直接返回 `blocked` 跑不下去。现按安装模式读取版本标志，Claude 安装认 `templates/cm-VERSION`，源码仓库仍认根 `VERSION`。

**0.15.0**

- **兼容性变更（升级前必读）**：旧布局执行存储恢复时返回 `store_layout_legacy`，请用旧版本收尾或退休该 `runId`，旧文件不会自动迁移；显式将 `roles.browser_qa.adapter` 设为非 `browser` 却沿用含 `browser` 的默认测试策略会被拒绝，需要浏览器 QA 时请改为 `browser`（保留 `model: none, source: local`）或删除角色覆盖以继承默认值，不需要时请显式将 `policies.tests` 设为如 `[logic, commands]`，阻塞 browser 用例仍须另行处理验收范围并重新审批；含新字段的运行日志会被旧版本按未知键拒绝，请用 0.15.0 或兼容该字段的后续版本继续运行，不要用旧版本回放这类日志。
- **同 feature 并行开发**：无依赖任务可在各自工作树中并行开发，再串行合并到主分支，成员 QA 延后到末任务统一执行；批次会自动提交与合并，首次推进前请保持 Git 主工作区干净（含未跟踪文件），被阻塞成员的 WIP 与原因会保留。
- **规格审批位统一写入**：`cm-prd` 与 `cm-ai` 共用 `.cm-specs-status` 原子写入入口，模型不再手拼审批文件；`cm-ai` 新增 `--approve --approval-response`，记录审批后重新核验准入，`--yes` 不能代替审批。
- **cm-security 报告门禁**：新增 `--finalize --scan ... --review ...`，由代码校验逐路径复核、补齐漏报并判定报告结论，模型不再自述最终状态；无发现且扫描覆盖为 FULL 时仍为 `REVIEWED_PARTIAL`，报告保留通过校验的分析与修复建议。
- **浏览器验收能力提前声明**：开启 QA 且规格需要浏览器验收时，单任务与批次入口在启动或恢复时要求显式传入 `--browser-qa available|unavailable`，不再等到最后一步才暴露能力缺失；不可用时请换到具备浏览器能力的会话，或调整验收范围并重新审批规格，这是能力声明，并非自动探测。
- **开发阻塞原因可追溯**：开发结果 `blocked` 的可选 `reason` 现在能从 CLI 结构化输出落盘为 `blockedReason`，并保留在并行成员日志和 WIP 提交正文中，恢复排查时可查看具体原因。

**0.14.0**

- **运行定义不再手写**：`cm-ai` 准入新增只读 `--print-run-definition`，把它已经解析出的 specs/代码根、feature 与任务直接生成为合法运行定义（`--scope` 必填，因为"本任务允许改哪些文件"是框架推不出来的唯一一项）；`invalid_config` 改为点名多余/缺失字段、版本与文件类型。
- **N6 QA 更贴合实际进度**：feature 未完成时只执行已完成任务的用例，其余记入 `deferred_cases` 延后到 feature 收尾；`five_tasks_without_qa` 不再把已收尾 feature 的历史计为积压；QA 因宿主或环境证据问题整体 BLOCKED 时可用 `--rerun-blocked-qa` 显式重跑一轮，QA 结束同步写回状态镜像。
- **审查证据更可判**：受保护检查的证据追加测试计数（`host check exited 0 (tests 27, pass 27, fail 0)`），原始输出仍不进入审查数据。
- **cm-fix 先复现再修**：按描述未复现时不直接进观测闭环，先沿输入值、前置状态、时序、环境、规模五个维度单维度构造场景，上限 3 个场景或 15 分钟，命中即作为红灯测试骨架；缺陷档案新增复现尝试记录。
- **cm-init 配置核验**：机械核验配置草稿与所选运行时预设一致，并按版本控制与 UI 模块事实裁剪新建配置的 delivery/tests。

**0.13.4**

- **第二轮真项目 dogfood 修复**：在 specs 与代码分离的真实项目上再跑一遍 `cm-init → cm-prd → cm-ai`（Codex 写码、Claude CLI 独立审查、feature 收尾 QA）并修复沿路暴露的 3 处运行时缺陷——`cm-init` 现在机械核验配置草稿与所选运行时预设一致并按项目事实裁剪新建配置的 delivery/tests；`cm-ai` 的 N6 在 feature 未完成时只执行已完成任务的用例、其余记入 `deferred_cases`，`five_tasks_without_qa` 不再把已收尾 feature 的历史计为积压；QA 因宿主/环境证据问题整体 BLOCKED 时可用 `--rerun-blocked-qa` 显式重跑一轮，QA 结束同步写回状态镜像。详见[更新日志](CHANGELOG.md)。

**0.13.3**

- **`cm-runtime` 直接敲就是向导**：不带参数运行时按编号三问——改哪一层（当前项目 / 用户级默认）→ 手上有哪个 AI（只有 Codex / 只有 Claude / 两个都有）→ 谁写代码，预览后确认才写入，然后回显有效配置；非终端环境只打印用法并退出 2，脚本化仍用 `show` / `set` / `unset --user`。
- **中英文提示跟随系统语言**：安装器、向导与人类可读诊断按 `CM_WORKFLOW_LANG` > `LC_ALL` > `LC_MESSAGES` > `LANG` > Node Intl 判定中文或英文（Windows 安装器传 `Get-Culture`）；预设名、机器字段与退出码不变。

**0.13.2**

- **安装时声明单/双 AI 与谁写代码**：`install.sh` / `install.ps1` / `install-codex.sh` 装完后问一次"只有 Codex / 只有 Claude / 两个都有→谁写代码"，保存为用户级默认 `~/.cm-workflow/runtimes.yml`（`--yes` 或非终端跳过）；配置解析顺序改为 项目 > 用户默认 > 未声明，`cm-init` 有默认时不再重复询问。
- **新增 `cm-runtime`**：`show` 查看当前有效声明与来源，`set <preset>` 切换当前项目，`set --user` / `unset --user` 管理用户默认；只改派发偏好，不影响已创建的任务运行。

**0.13.1**

- **真项目 dogfood 修复**：在 specs 与代码分离的真实项目上把 `cm-init → cm-prd → cm-ai` 跑到 `run_done`（Codex 写码、Claude CLI 独立审查、N6 QA），修复沿路暴露的 11 处运行时缺陷——cm-prd 摘要门禁与会话恢复死锁、cm-ai 准入标点、开发结果校验顺序、会话模式审查超时、Claude CLI 新事件与心跳上限、开发/审查包携带已批准规格、已完成 run 事后附加 QA 与中断 QA 重跑；详见[更新日志](CHANGELOG.md)。

**0.13.0**

- **双运行时协作与容灾**：`runtimes.available` 声明可用运行时，protected host 按 coder/reviewer 配置跨家派发（2026-09-17 已完成真实模型双向单文件小任务验收各一次，均停在 N6 QA 待决；QA/N8 不在验收范围、仍未验收）；`--failover` 仅在启动前探测选路，`scripts/cm-failover.mjs` 提供只读断点交接，详见[能力边界](docs/runtime-failover.md)。

**0.12.0**

- **安全扫描**：新增 `cm-security`，结合业务地图检查代码改动，输出漏洞候选、业务影响和未检查范围。
- **自动升级**：`cm-check` 默认检查新版并升级受支持的已管理安装；离线或不支持自动升级时明确提示。

**0.11.0**

- **影响分析与单测**：`cm-test` 自动分析分支差异和单测覆盖率；明确要求“补齐单测”后，继续补测、重跑与审查。

[查看完整更新日志 →](CHANGELOG.md)

## 从需求到交付

AI 写完代码以后，你还需要知道：需求是否对齐、测试是否真正执行、修改是否经过独立审查，以及中断后该从哪里继续。CM Workflow 把这些要求放进同一条开发流程。

```text
需求 → 可开发规格 → 人工确认 → 实现 → 独立审查 → 测试与 QA → 交付
```

在 Codex 中，一次典型使用是：

```text
$cm-prd ~/projects/my-app-specs
```

审阅生成的需求、设计和任务，明确确认后：

```text
规格已确认，开始实现。
$cm-ai ~/projects/my-app-specs ~/code/my-app
```

**新任务默认进入 JS workflow，无需再指定“使用改造后的 JS workflow”。** Skills 提供业务规则与工种能力，JS 运行器管理执行阶段和证据门禁，当前 Codex 或 Claude Code 会话执行实际工具请求。

> `tasks.md` 是任务状态的权威来源。聊天里的“完成了”、静态分析和界面进度，不能替代真实测试、独立审查与完成凭证。

## 详细流程图（建议设计示意）

以下两图是**建议设计示意，非当前版本完整正式状态机**。图中的阶段、检查项和恢复分支用于讨论流程设计，不表示相关功能均已实现；当前能力与约束以实际运行版本、[使用手册](docs/user-guide.md)和 [JS workflow 控制](docs/js-workflow-control.md)为准。点击图片可查看原尺寸。

### 阶段总图

展示任务拆解与验收、开发自检、独立审查、测试证据及收尾交付之间的关系，以及问题修复后的返回路径。

[![CM 工作流详细阶段总图：建议设计示意，非当前版本完整正式状态机](assets/readme/workflow-stages-detailed.png)](assets/readme/workflow-stages-detailed.png)

### 异常恢复

展示阻塞或超时后的现场保存、原因判断、有界恢复与暂停决策思路；恢复成功仍需回到对应环节取得验收证据。

[![CM 工作流异常恢复图：建议设计示意，非当前版本完整正式状态机](assets/readme/workflow-recovery-detailed.png)](assets/readme/workflow-recovery-detailed.png)

## 快速开始：Codex

准备好 **Git、Python 3.9+、Node.js 24.14+**，以及带有内置插件创建辅助工具的当前 Codex。安装器和部分共享工具的最低要求是 Node 18；默认 JS 开发流程需要 Node 24.14+。

以下主路径以 macOS 为准；其他环境先看[支持范围](#支持范围)。安装与升级使用同一条命令：

```bash
npx @aibyzero/cm-workflow@latest install
```

已有源码安装可以直接使用这条命令升级，无需先卸载；仍更新同一个 Codex 插件。首次安装可能出现 npm 下载确认，已有插件会另外询问是否覆盖。

需要从 GitHub 源码安装时，将仓库克隆到独立目录，**不要放在 `~/plugins/cm-workflow`**，该目录由安装器管理：

```bash
git clone https://github.com/kingxiaozhe/cm-workflow.git
cd cm-workflow
./install-codex.sh
```

安装后新开一个 Codex 任务，运行：

```text
$cm-check
```

自检用于检查安装和工作流合同。具体项目的功能测试与真实模型审查，在后续开发流程中分别执行。

仓库直接分发 Skills 和脚本，无需在仓库根目录运行 `npm install` 或构建。完整安装行为、覆盖范围和卸载说明见[安装指南](docs/installation.md)。

需要固定版本时可使用 `npx @aibyzero/cm-workflow@0.27.4 install`，请在 CM Workflow 源码仓库以外的目录执行，例如用户主目录。npm 安装入口复用原安装器，要求与覆盖范围见[安装指南](docs/installation.md#npm-installation-macos-codex)。

## 升级旧版本

推荐直接执行 `npx @aibyzero/cm-workflow@latest install`。升级仍然使用同一个安装器：替换其管理的插件目录，保留独立源码仓库、项目代码与规格。直接修改已安装插件的内容会被覆盖；之后再运行旧源码的安装器可能降级。

继续使用源码升级时，在原来的 **源码 checkout** 中先检查本地修改：

```bash
git status --short
```

有未提交修改时先保存或处理；工作区干净后执行：

```bash
git switch main
git pull --ff-only origin main
./install-codex.sh
```

安装器会列出覆盖内容并要求确认。明确接受无人值守覆盖时，可以使用 `./install-codex.sh --yes`。升级 Node 到 24.14+ 后，安装与运行都应使用该版本。

完成后新开 Codex 任务，运行 `$cm-check`，再使用 `$cm-ai`。只更新 Git 源码不会更新已安装插件；已打开的任务也可能仍加载旧版 Skill。

升级后的执行规则：

- **新任务**默认走 JS；不支持的宿主、环境或配置会明确阻断，不会静默切回旧流程。
- **已有 JS 运行**按原身份、配置和恢复约束续接；不能通过更换运行标识绕过阻断。
- **已确认的旧兼容任务**继续沿原流程恢复，不会因升级自动迁移。记录缺失或归属冲突时先只读核对；新任务只有在用户明确选择时才使用旧兼容流程。

## 选择命令

以下是十二个核心入口（含可选讨论入口 cm-challenge 与独立配置工具 cm-runtime、cm-notify）。Codex 使用 `$cm-*`，Claude Code 使用 `/cm-*`。

| 你想做什么 | Codex 入口 | 产出或下一步 |
| --- | --- | --- |
| 推敲已有方案、三轮对抗分析或必要追问 | `$cm-challenge {方案}` | 对话中的建议与验证计划，不启动开发或正式审查 |
| 把模糊点子变成需求 | `$cm-idea` | 形成 PRD，进入规格阶段 |
| 第一次接管已有仓库 | `$cm-init` | 建立项目上下文与规范 |
| 把需求拆成可开发任务 | `$cm-prd {specs路径}` | 需求、设计、任务和审批材料 |
| 执行已经确认的规格 | `$cm-ai {specs路径} {项目路径}` | 实现、审查、QA 与交付记录 |
| 安全扫描与业务复核 | `$cm-security`（全量用 `--all`） | 漏洞候选、业务影响与未检查范围 |
| 测试已有功能 | `$cm-test {项目路径}` | 分层测试结果与证据 |
| 修复可复现缺陷 | `$cm-fix {specs路径} {项目路径} {问题}` | 红灯测试、最小修复、回归验证 |
| 整理结构并保持行为 | `$cm-refactor` | 按行为等价约束分批重构 |
| 查看/切换运行时声明 | `$cm-runtime` 默认查看并保留；主动选修改才进入预设向导 | 中英提示；预览后明确确认才写；高级模型入口只提供说明；仅影响新 run |
| 切换手机提醒渠道 | `$cm-notify` 查看；`bark` / `pushplus` 切换；`test` 发测试推送；`preview` 预览文案；`off` 关闭 | 同一时刻只开一个渠道；密钥由你自己填进文件，命令只检查能否解析、从不显示；暂不支持 Windows |
| 检查安装与工作流 | `$cm-check` | 环境、引用和合同检查结果 |

需要单独讨论方案或研究复杂问题时，可显式使用可选工具 `$external-expert`。外部建议由本地核验，不能代替独立代码审查或测试证据。详见[使用手册](docs/user-guide.md)与[外部专家合同](runtime/external-expert.md)。

## 跑通第一个项目

### 1. 准备代码与需求

假设代码在 `~/code/my-app`，规格放在独立的 `~/projects/my-app-specs`。将 PRD、需求说明或原型材料放入 specs 的 `docs/`。

已有代码仓库可先在代码目录中运行 `$cm-init`；全新项目直接从 `$cm-prd` 开始，由规格确定项目形态与初始化任务。

### 2. 生成并确认规格

```text
$cm-prd ~/projects/my-app-specs
```

每个 Feature 会形成：

```text
requirements.md   # 用户故事与验收条件
design.md         # 技术方案与修改边界
tasks.md          # 可执行任务与权威任务状态
test-cases.json   # 可选的结构化测试合同
```

检查需求、方案、任务和验收条件后，明确确认规格。审批绑定完整规格清单；需求、设计或测试目标变化后需要重新确认，正常勾选任务不会被当成需求变更。

### 3. 执行与检查交付

```text
规格已确认，开始实现。
$cm-ai ~/projects/my-app-specs ~/code/my-app
```

<p align="center">
  <img src="./assets/readme/delivery-flow.svg" width="100%" alt="需求登记、规格成档、人工确认、逐任务实现、独立审查与 QA 归档">
</p>

JS 运行器按 N1–N8 管理初始化、Feature、开发、审查、任务完成、QA、上下文重载和收尾。任务完成与整轮运行完成分别检查；必需 QA 或文档核验未通过时，不能宣布整轮交付完成。

交付策略可以是本地 `diff`、本地 `branch` 或 `draft-mr`。实际 Git 操作仍受宿主能力和当前授权约束；配置 `draft-mr` 本身不会授予 push 或创建 PR/MR 的权限。生产发布保留人工确认。

## 测试已有功能

没有测试合同时，先从已有代码生成用例草稿：

```text
$cm-test ~/code/my-app 用户登录 --generate-cases
```

生成草稿后流程停止，并返回 `test-cases.generated.json` 的实际路径；这一步不会执行用例。审阅预期行为，把已确认用例的 `origin` 改为 `user`，并删除对应的 `[需确认]` 标记，再运行：

```text
$cm-test ~/code/my-app --cases {生成结果返回的用例文件路径} --all
```

将占位符替换为那份已确认草稿的实际路径。已有 specs 测试合同时，也可以用 `--specs {specs路径} --feature {Feature完整名称}` 选择相应用例。

| 证据层 | 能说明什么 |
| --- | --- |
| `logic` | 代码入口、分支与状态逻辑是否支持预期；属于静态检查 |
| `commands` | 项目声明的测试、类型检查或构建命令是否真实运行并通过 |
| `browser` | 在可用且获准的浏览器环境中，用户操作是否产生预期结果 |

`cm-test` 默认不修改业务源码，但会写测试报告与证据。缺少环境或工具时会报告缺口，不把静态检查算作浏览器通过；需要修复时明确进入 `cm-fix`。

## 中断后如何继续

CM 从磁盘记录恢复上下文，而不是只依赖聊天历史。

| 记录 | 用途 |
| --- | --- |
| `requirements.md`、`design.md`、`tasks.md` | 规格与任务状态 |
| `.cm-specs-status` | 人工审批与规格清单 |
| `.cm-status.json`、`.cm-run.json` | 当前状态与恢复指针 |
| `.reviews/` | 交接、独立审查和相关凭证 |
| `运行日志.jsonl` | specs 内的权威事件日志 |
| `METRICS.md`、`LESSONS.md` | 执行度量与复盘经验 |

再次调用 `cm-ai` 时，先核对已有运行的归属和恢复条件。恢复受原配置、内容和会话身份约束；不满足时明确阻断。已登记但结果未知的审查不会自动重发，必须先核对并按规定处理。

换了聊天会话时，当前会话模式的单任务运行用 `--mode resume` 并声明创建运行的原会话即可接手，不需要新建运行（批次运行和旧受保护兼容入口不支持换会话）。卡住时按报错给的出路走，都需要显式授权并留下记录：

| 卡在哪 | 怎么继续 |
| --- | --- |
| QA 配置填错（如漏了测试命令） | 保留上一版 workflow 文件，原运行用新的 `--workflow-config` 加 `--allow-qa`，再带 `--revise-qa-config 旧文件 --qa-config-revision-reason "原因"` 续验 |
| QA 因宿主或环境证据不足而 BLOCKED（最新一轮已完成、无失败、轮次未满） | 原运行 `--rerun-blocked-qa` 重跑一轮 |
| 审查已用过交接、确需重做开发 | 把任务改回 `- [ ]`，新运行带 `--supersede-reviewed-evidence --supersede-reason "原因"` |
| cm-fix 某个本地步骤卡在 `unknown` | 先确认旧进程已停，以 `--allow-abandon` 启动后发 `abandon_step` 并写明原因；只适用于复现、诊断、测试、修复、回归、复盘、走查等本地步骤，根因审查、最终审查、Learning 写回和交接不适用 |

具体参数见 [cm-ai 宿主接入](skills/cm-ai/references/js-host.md) 与 [cm-fix 宿主接入](skills/cm-fix/references/js-host.md)。

跨项目日志位于本机 `~/.cm-workflow/logs/`，是可重建的私有镜像，不是遥测。它只保存规范化运行元数据，不收集源码、Prompt、模型回答或凭证。详见[日志合同](runtime/logging.md)。

## 支持范围

安装成功、共享工具通过 CI 和完整 JS 开发实测是不同的验证范围。

| 环境 | 安装 / 入口 | JS 开发流程的当前边界 |
| --- | --- | --- |
| Codex · macOS | `npx @aibyzero/cm-workflow@latest install` 或 `./install-codex.sh`；`$cm-*` | 默认 JS 入口已接入，有本地安装与工具执行证据；不等于所有业务场景、真实模型审查都已验收 |
| Claude Code · macOS | `./install.sh`；`/cm-*` | 使用同一 JS 核心，当前会话入口已接入；2026-09-17 真实模型双向单文件小任务验收各一次；2026-09-25 在临时项目上用当前会话开发、Claude CLI 独立审查跑到 N6 QA，并实测 QA 卡住后的作废重跑。浏览器 QA 与 N8 收尾仍未做真实验收 |
| Linux / WSL2 | 对应 Bash 安装器 | runner 已有平台准入；尚缺目标环境端到端实测，Claude 隔离配置诊断目前限 macOS |
| Claude Code · 原生 Windows | `install.ps1`；`/cm-*` | PowerShell 安装和共享工具有 CI 覆盖；原生 Windows JS runner 尚不支持 |
| Pi / BYZ | Pi package | 分发同一组 Skills 与 Prompts；包加载不代表已具备 Codex/Claude 的 JS 工具宿主 |

所有 JS 开发入口要求 Node 24.14+。同仓 specs、多代码根、批次、受保护写入与审查授权的具体条件见 [JS workflow 控制与当前会话入口](docs/js-workflow-control.md)及 [cm-ai 宿主接入](skills/cm-ai/references/js-host.md)。

<details>
<summary>其他安装方式：Claude Code 与 Pi / BYZ</summary>

先按快速开始克隆仓库。Claude Code 在 macOS / Linux 中运行：

```bash
./install.sh
```

Windows 需要 PowerShell 5.1+ 和 Git for Windows（Git Bash）：

```powershell
powershell -ExecutionPolicy Bypass -File install.ps1
```

安装后新开 Claude Code 会话，运行 `/cm-check`。macOS / Linux 还保留历史 `/cm:*` 别名；Windows 使用 `/cm-*`。

Pi package 安装：

```bash
pi install git:github.com/kingxiaozhe/cm-workflow
```

Pi 资源加载器直接发现 Skills 与 Prompts，不运行上述安装器，也不会把文件复制到 Codex 或 Claude Code 的全局目录。详细行为见[安装指南](docs/installation.md)。

</details>

## 配置与深入阅读

交互安装可跳过运行时配置；已有用户默认优先保留，主动配置后再输入预览显示的 8 位确认码确认保存到 `~/.cm-workflow/runtimes.yml`。`--yes` / `-Yes` 或非 TTY 跳过且不写。运行时声明按 **项目 > 用户级默认 > 未声明** 解析。`$cm-runtime` 默认查看并保留，主动修改时预览影响、保留模型别名，配置改变后须重新确认；已创建 run 保留原配置。

配置独立审查时，`--review-model` 要写本机 CLI 实际接受的完整模型 id，预检会替你核对；真实审查一次常超过一分钟，建议在审查配置里把 `timeoutMs` 调大（上限一小时）。没等到结果就超时时记为可续跑的审查超时，同一轮最多重派一次；已经收到部分结果的超时要先核对，不会自动重派。

项目配置放在代码根目录的 `.cm-workflow.yml`，可从[配置模板](templates/cm-workflow.yml)开始。角色路由和执行策略必须落在实际宿主已支持的能力内；声明模型或适配器不等于已实际调用。

| 文档 | 内容 |
| --- | --- |
| [使用手册](docs/user-guide.md) | 命令参数、场景和完整流程 |
| [安装指南](docs/installation.md) | 覆盖安装、可选更新器与卸载 |
| [JS workflow 控制](docs/js-workflow-control.md) | 当前宿主、恢复、QA 与能力限制 |
| [Workflow 配置](runtime/workflow-config.md) | 角色与策略字段 |
| [任务门禁](runtime/task-gates.md) | 交接、Review 与完成校验 |
| [公开示例规格](docs/sample-specs/) | 规格文件的组织方式 |

## 维护与贡献

`skills/` 保存工作流与角色规则，`runtime/js/cm-ai/` 保存共享 JS 实现，`scripts/` 提供入口、单步驾驭员（`cm-*-drive.mjs`）与验证工具。`experiments/js-orchestration/` 是历史兼容夹具，CI 单独跑它但不阻断合并。`compat/claude-commands/` 只做历史命令转发；根 `package.json` 保存 Pi/BYZ 包元数据和 npm 安装命令入口，无 npm 依赖或构建脚本。

入口目录与计数：12 个核心入口（包括可选讨论入口 `cm-challenge` 与独立工具 `cm-runtime`、`cm-notify`），11 个工种 Skill 与 6 个兼容 agent；独立工具不参与工种配对。

```text
skills/
├── cm-{idea,init,prd,ai,test,security,fix,refactor,check}/
├── cm-challenge/                # 可选方案推敲，不进入 N1–N8
├── cm-runtime/                  # 独立声明工具，不进入 N1–N8
├── cm-notify/                   # 独立提醒渠道工具，不进入 N1–N8
├── cm-*-engineer/、cm-*-expert/、cm-*-manager/、cm-doc-syncer/
└── codebase-context/、external-expert/、darwin-skill/
compat/claude-commands/cm-runtime.md  # macOS/Linux /cm:runtime 别名
compat/claude-commands/cm-notify.md   # macOS/Linux /cm:notify 别名
scripts/cm-runtime.mjs           # 原子配置写入与共享诊断
scripts/cm-notify.mjs            # 提醒渠道切换；发送器 runtime/js/notify-send.mjs
```

基础检查：

```bash
./scripts/cm-check-runtime.sh
python3 scripts/validate-public-repo.py
python3 scripts/scan-public-safety.py
```

升版或修改 Pi/BYZ、Codex 分发面时，从干净 checkout 运行分发面冒烟；它校验 Pi manifest、用本机 BYZ 检查本地 workflow root，并把 Codex 安装隔离到一次性 HOME：

```bash
./scripts/cm-release-smoke.sh
```

按改动范围补充对应夹具与实跑，详见 [CONTRIBUTING.md](CONTRIBUTING.md)。版本以 `VERSION` 与插件 manifest 的基础版本为准；安装副本的 `+codex.*` 后缀用于刷新缓存。

安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。

## License

[MIT License](LICENSE)。Darwin Skill、neat-freak 只读核对原则与 Kenney CC0 素材的来源和许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
