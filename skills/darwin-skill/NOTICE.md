# 来源与许可

- 上游: https://github.com/alchaincyf/darwin-skill `v3.1.0`
  （提交 `753ad572714a7d31045dd93d02ae888c398075f4`，收编于 2027-01-01）
- 许可: MIT，见本目录 `LICENSE`（上游自带）；仓库级归属见 `../../THIRD_PARTY_NOTICES.md`。
  本目录按 MIT 许可使用，不受仓库根目录 `LICENSE`（PolyForm Shield）约束
- 本地修改: 无。收编文件与上游逐字节相同。2.0 时期对 `scripts/screenshot.mjs`
  的两处移植性修补（标准解析 playwright、跨平台打开图片），上游 3.1 已自带
- 未收编: `_archive/`、`assets/`、`docs/`、`showcase.html`、`README_EN.md`，
  所以 `README.md` 里指向它们的链接在本仓库打不开
- 定位: 独立工具 skill（同 codebase-context），不属于 N1-N8 流程

# 脚本做什么

- `scripts/darwin.py`: 只用 Python 标准库，不联网；唯一外部命令是
  `git rev-parse --short HEAD`。会写本目录的 `results.tsv` 和自己的工作目录；
  `restore` 会用备份覆盖目标 skill 并移走后来新增的文件（先另存）；
  `pair --redo --out <目录>` 会清空指定的输出目录
- 测试集 `test-prompts.json` 的 `files` 可指向技能目录外（含绝对路径），这些文件会被
  复制进工作目录交给子代理。评估第三方技能前，先看一眼这个字段
- `scripts/screenshot.mjs`: 执行 `npm root -g` 查找 playwright，启动本机浏览器
  （独立临时用户目录）；卡片页面引用 Google Fonts
- 版本检查: CM 安装的副本不是 git 克隆，按 `SKILL.md` 自带规则跳过
  （`~/.claude` 本身是 git 仓库时例外，不要按提示 `git pull`）。更新走 CM

# 评分记录 results.tsv

- CM 安装、升级和自动更新都不覆盖、不删除你的 `results.tsv`
- Codex 重装时，会把插件目录和插件缓存里的记录合并进新插件
- 不在保护范围内：首次安装（还没有旧插件目录），或手动用 `codex plugin add` 换版本。
  需要时从缓存目录手工拷回 `~/plugins/cm-workflow/skills/darwin-skill/`

# 本仓库使用注意

1. **裸跑对照组要核对污染**: 被测 skill 已装入会话时，“不带 skill”的子 agent 可能
   按 description 自行加载它（2.0 时实测 3/3 污染；查法: grep 子 agent transcript
   中的 `"name":"Skill"`）。以 3.1 的盲评为准，被污染的结果不算数。
   3.1 能否避免污染未实跑验证
2. **“实跑教训”括号注不许删**: 它们是本仓库的防删护栏，优化时不得删减
3. **cm-* skill 是强耦合网络**: 每轮改动后跑引用护栏（/cm-check 相关子集），
   PASSED 才算该轮有效
4. **工程师类 skill 第 9 维低分是架构使然**: 纪律按设计在 agents/*.md 层，
   不要按 rubric 给其 SKILL.md 补黑名单
