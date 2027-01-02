# Installation

单任务外部模型的可选配置入口见 [外部模型配置](external-models.md)。配置向导不会安装、
切换当前宿主模型或迁移运行；本阶段需在合法单任务计划显式启用。

## Requirements

- Git, Python 3.9 or newer, and Node.js 18 or newer.
- For Codex: a current Codex installation with the bundled plugin creator
  helpers available under `CODEX_HOME`.
- For Claude Code on macOS/Linux: Bash 3.2 or newer.
- For Claude Code on Windows: Windows PowerShell 5.1 or newer, plus Git for
  Windows (Git Bash). WSL users can install and run the Bash entry inside WSL.
- Node version managers that put a shim named `node` on `PATH` (volta, asdf) are
  supported for run logging: `scripts/cm-log-event.py` asks `node` for its own
  executable path and starts that binary directly, because the log writer only
  accepts writes from a direct child of the lock adapter. Set `CM_NODE_BIN` to
  an absolute node path to choose the binary yourself; it is used as given.

For macOS Codex, npm installation below does not require a source checkout.
For source installation, clone the repository somewhere other than `~/plugins/cm-workflow`:

```bash
git clone https://github.com/kingxiaozhe/cm-workflow.git
cd cm-workflow
```

The Codex installer reserves `~/plugins/cm-workflow` as its managed install
destination and refuses to replace a source checkout located there.

## Codex

```bash
./install-codex.sh
```

The installer:

1. validates the source with CM's dependency-free repository and runtime checks;
2. also runs Codex's bundled YAML validator when PyYAML is available;
3. updates the personal marketplace through the bundled scaffold helper;
4. assembles and validates a temporary plugin;
5. replaces the managed plugin directory, applies a cachebuster, and runs
   `codex plugin add`.

If the final Codex ingestion fails, both the previous managed plugin and the
personal marketplace are restored. PyYAML is therefore an optional stronger
validation dependency, not an installation prerequisite.

Existing installs require confirmation. For an intentional unattended upgrade:

```bash
./install-codex.sh --yes
```

Start a new Codex thread after installation, then run `$cm-check`. Full `cm-check`
queries npm's stable `latest` and automatically upgrades a supported managed
installation before checking the returned root. It reuses the existing installer
with `--yes`; no additional upgrade flag or confirmation is needed. Other Skills
load the new version in a new session. Finish other active CM tasks before updating.
Offline checks explicitly leave the latest version unknown. Source checkouts and
other package managers (including Pi/BYZ) retain their installation method; they
are not overwritten. Automatic installation supports macOS Codex's personal local
marketplace and macOS/Linux Claude. Other platforms report the limitation and use
their documented installer. A request to check without upgrading skips this step.
The low-level runtime checker and JS check host remain read-only for CI/install use.

To derive a
test-case draft from an implemented feature, use
`$cm-test {project} {feature} --generate-cases`; to verify it without modifying
source, use `$cm-test`. The installed manual is available at
`~/plugins/cm-workflow/docs/user-guide.md`.
The optional project configuration template is installed at
`~/plugins/cm-workflow/templates/cm-workflow.yml`.

## npm installation (macOS Codex)

Install or upgrade with the same command:

```bash
npx @aibyzero/cm-workflow@latest install
```

To pin a version, use `npx @aibyzero/cm-workflow@0.32.0 install` from outside
the CM Workflow source checkout (for example, your home directory). Inside a
checkout with the same package name and version, npm can select the local
uninstalled package and report `cm-workflow: command not found`.
The dependency-free npm entry requires macOS and Node.js 24.14+, plus the same
Python 3.9+ and Codex plugin helpers as the source installer. It does not remove
these prerequisites or add Windows/Linux support to the npm command.

Maintainers can inspect and try the actual local package:

```bash
npm pack --ignore-scripts
# Substitute the exact .tgz filename printed by npm pack:
npm exec --yes --package ./PACKAGE.tgz -- cm-workflow --help
```

Running `cm-workflow install` through npm installs into the
same `~/plugins/cm-workflow` directory and personal marketplace as the source
installer. Existing installations require confirmation; `install --yes` accepts
replacement. The npm `--yes` before `--package` only accepts npm's package-fetch
prompt; it does not accept plugin replacement. Files of the managed plugin that
were edited after the last install stop the replacement (see
[Local edits, install lock and known limitations](#local-edits-install-lock-and-known-limitations));
files the installer never recorded are removed with the old plugin directory.
Source checkouts, project code and specs remain outside the managed destination. Installing older source afterward can downgrade it.
Start a new Codex task after an upgrade. `npx --yes` accepts npm's download
prompt only; `install --yes` separately accepts replacing the managed plugin.

The isolated fixture is `python3 scripts/test-npm-install.py`. It packs the
candidate, exercises the npm command, then relocates only installer path
assignments into a temporary directory. The actual file transaction and bundled
Codex helper programs execute; the final `codex plugin add` is a test double.
It covers fresh install, source-to-package upgrade, declined replacement and
failed registration rollback. It does not prove live registry installation,
real Codex cache ingestion or a fresh-machine setup.

## Local cross-project logs

The installers do not create or upload logs. On the first logged workflow
event, the shared writer creates:

```text
~/.cm-workflow/logs/index.jsonl
~/.cm-workflow/logs/runs/YYYY-MM/{run_id}.jsonl
```

Set `CM_WORKFLOW_LOG_HOME` before starting Codex or Claude Code to choose a
different local root. On POSIX systems these global directories and files are
restricted to the current user. They contain normalized operational metadata,
not prompts, model responses, source text, external conversation URLs, or
credentials. A specs-local `运行日志.jsonl` remains the authoritative record.

## Claude Code on macOS/Linux

```bash
./install.sh
```

All CM-owned destination files are checked before any copy. The bundle is
all-or-nothing: declining a conflict changes nothing, and a failed post-install
check restores the previous CM files. Use `--yes` only when you intentionally
accept replacement of all listed CM files:

```bash
./install.sh --yes
```

Both Bash installers refuse to discard local edits; see
[Local edits, install lock and known limitations](#local-edits-install-lock-and-known-limitations).

The installer runs the shared mechanical check before reporting success. Start a
new Claude Code session, then run `/cm-check`. The installer also keeps the
historic `/cm:check` alias on macOS/Linux. The installed manual is available at
`~/.claude/cm-workflow/docs/user-guide.md` unless `CLAUDE_HOME` overrides the
destination.
The two disabled-by-default auto-update helper scripts are copied to
`~/.cm-workflow`; overriding `CLAUDE_HOME` alone therefore does not make an
installer run fully isolated. Override both `HOME` and `CLAUDE_HOME` for an
authorized temporary-directory smoke test.
The optional project configuration template is installed at
`$CLAUDE_HOME/templates/cm-workflow.yml` (or `~/.claude/templates/cm-workflow.yml`).
The installed `/cm-ai` Skill invokes the same read-only
`$CLAUDE_HOME/scripts/cm-ai-admission.mjs` N1/N2 authority used by Codex; no
Claude-specific workflow fork is installed.

### Claude Code 权限建议（可选）

安装器把 CM 脚本放在 `$CLAUDE_HOME/scripts/`（默认 `~/.claude/scripts/`），不会代改项目的 `.claude/settings.json`。如需减少普通驱动调用的重复提示，可由项目所有者审阅后在项目配置中添加以下示例；自定义 `CLAUDE_HOME` 时替换路径：

```json
{
  "permissions": {
    "allow": [
      "Bash(node ~/.claude/scripts/cm-ai-drive.mjs:*)",
      "Bash(node ~/.claude/scripts/cm-ai-batch-drive.mjs:*)",
      "Bash(node ~/.claude/scripts/cm-fix-drive.mjs:*)",
      "Bash(node ~/.claude/scripts/cm-prd-drive.mjs:*)",
      "Bash(node ~/.claude/scripts/cm-ai-host.mjs --help)"
    ]
  }
}
```

这只是启动命令的建议规则，不是 CM 的运行授权；计划文件里的操作与权限仍须逐项审查。覆盖旧审查证据的 `--supersede-reviewed-evidence`、保留前驱代码漂移的 `--accept-superseded-code-drift`、SwiftPM 的 `--disable-sandbox`、QA 重跑的 `--rerun-unknown-qa`／`--rerun-blocked-qa`、放弃审查的 `--allow-abandon-review`，以及修改权限配置，都应由用户针对本次动作确认。尤其 `--supersede-reviewed-evidence` 和 `--accept-superseded-code-drift` 可以写在驱动的 `PLAN.permissions` 中，单凭上面的 Bash 通配规则无法识别；无法逐次审阅计划时，不要启用这些通配规则。要试改驱动脚本，请把副本放在项目或临时工作目录，不在 `~/.claude/scripts/` 原地编辑。若组织级权限策略继续拒绝，即使项目规则允许也应遵循该策略。

### 可选：PreToolUse 硬护栏

`scripts/cm-pretool-guard.mjs` 是一个可选钩子：模型调用写文件或命令工具之前先判断，越界就拒绝。安装器只复制脚本，不启用它；不执行 `enable` 就没有任何影响。

```bash
node ~/.claude/scripts/cm-pretool-guard.mjs status
```

```bash
node ~/.claude/scripts/cm-pretool-guard.mjs enable
```

```bash
node ~/.claude/scripts/cm-pretool-guard.mjs disable
```

`enable` 先问一次，只在 `$CLAUDE_HOME/settings.json` 的 `hooks.PreToolUse` 加一条，其他设置不动；非交互环境要加 `--yes`，否则只打印手工步骤。文件无法解析、结构不认识，或另一个 CM 程序正在改它时，不写入。写入的是当前 `node` 的绝对路径，换了 Node 安装位置后重跑一次 `enable` 即可更新。卸载 CM 前先 `disable`。

| 层 | 何时生效 | 拦什么 |
| ---- | ---- | ---- |
| 常驻层 | 启用后一直生效 | 用文件工具，或用 `>`、`>>`、`tee`、`cp`、`mv`、`sed -i`、`truncate` 写脚本专属账本：`.reviews/*-baseline.json`、`.reviews/.execution/`、`运行日志.jsonl`、`.cm-run.json`、`.cm-run.lock`、`$CM_WORKFLOW_HOME/guard-leases/` |
| 范围租约 | 建了 `scope` 租约，且没过期 | 文件工具写允许清单以外的项目文件；`git commit --no-verify`、`git reset --hard`、`git checkout -- …`、`git restore`、`git clean -f` |
| 只读租约 | 建了 `readonly` 租约，且没过期 | 文件工具写项目里的任何文件；上面的 git 命令；`git add`／`git commit`；安装依赖；jest／vitest／playwright 更新快照 |

没有租约时，日常编码不受限制。租约是「这个项目这段时间只许改哪些文件」的记录，存在 `$CM_WORKFLOW_HOME/guard-leases/`，不在项目里新建文件，也不影响同仓库的其他 worktree（放在项目目录里面的也一样，要管它就给它单独建租约）。项目以外的路径不归租约管。默认 4 小时过期，过期就当不存在。CM 的流程不会自动建租约，由你手动建和清除：

```bash
node ~/.claude/scripts/cm-pretool-guard.mjs lease set --project ~/projects/app --task T-002 --tasks-file ~/projects/app-specs/1.todos/tasks.md
```

```bash
node ~/.claude/scripts/cm-pretool-guard.mjs lease set --project ~/projects/app --mode readonly --ttl-min 60
```

```bash
node ~/.claude/scripts/cm-pretool-guard.mjs lease clear --project ~/projects/app
```

`--tasks-file` 读取该任务的 `- 范围:`；没写范围或写了「串行」会报错，不会建出空清单。也可以用 `--allow src/a.js src/b.js` 直接列文件。规格目录在项目内时，用 `--tasks-file` 建的租约会同时放行其中的证据文件：`.reviews/` 下的文件和规格目录顶层的文件（如 `.cm-status.json`、`METRICS.md`）；各功能目录里的规格正文和审批文件仍然拦。用 `--allow` 建的租约没有这项放行。

租约生效期间，模型直接运行 `lease set`、`lease clear`、`disable`，或用 `rm`、`unlink`、`mv` 删除、移走租约和账本，都会被拒；删除账本所在的整个目录、用通配符删除租约目录不在其内，换成护栏认不出的写法（如 `bash -c "…"`、`find … -delete`）也仍可能绕开，见下文「保证边界」。需要时由你在自己的终端里执行，终端命令不经过护栏。

**Antigravity（实验性，未实机验证，可能完全不起作用）**：`print-antigravity` 只打印片段，不写文件。把它合并进项目的 `.agents/hooks.json` 或全局的 `~/.gemini/config/hooks.json`（格式见 [Antigravity 钩子文档](https://antigravity.google/docs/hooks)）。片段只按该文档编写；启用后先试一次越界写入，确认会被拦下再依赖它。

**保证边界**：它防手滑，不是沙箱。

- 任何内部错误、读不懂的输入或未知工具一律放行，并在标准错误留一行说明，不会把仓库锁死。
- 命令只认上表的写法。脚本内部写盘、`bash -c "…"`、`xargs`、变量拼出的路径、双引号里 `$(…)` 的命令、`npm test -- -u`、不带参数的 `yarn`、写在含引号或分号的算术位移（如 `for ((i=1; i<=8; i<<=1))`）之后的命令都认不出；`git checkout .`、`git switch -f`、`git stash`、`git --work-tree=…`、没有租约时删除或移走账本、删除账本所在的整个目录、用通配符删除租约目录不在拦截清单里；租约也不拦用命令改清单外的普通文件。这些由任务门禁的 `capture-baseline` 在事后核对。
- 同名文件一律当成账本。要给账本留副本，换个文件名。
- 没有租约时，模型能运行本脚本的 `disable`；有租约时，模型仍可能用认不出的写法（如直接改 `settings.json`）绕开。

## Local edits, install lock and known limitations

Applies to `install.sh` and `install-codex.sh` (not `install.ps1`).

**Install manifest.** A successful install records the sha256 of each core file
it wrote: `<CLAUDE_HOME>/cm-workflow/install-manifest.sha256` (default
`~/.claude/...`) and `~/plugins/cm-workflow/.cm-install-manifest.sha256`.
`__pycache__` and `.DS_Store` files are copied but not recorded, and the optional
updater scripts in `~/.cm-workflow` are outside the core install and the manifest.
A file name containing a backslash is refused.

**Local edits.** On reinstall, a recorded file that still exists but whose
sha256 changed is a local edit. A symlink, a directory, or a symlinked parent at
a recorded path also counts. The installer lists the files and exits with
status 3; `--yes` and an interactive `y` do not bypass this. Pass
`--overwrite-local-edits` only to discard those edits. A manifest that is
malformed or not a regular file also stops the install, and so does any
check that cannot read its own files or cannot search a directory holding a
recorded file (that is never taken as "deleted"). Without a previous
manifest (first install or an older version) the check is skipped with a
notice, so edits made before the first manifest cannot be detected. A recorded
file that was deleted is not treated as an edit.

The check runs before anything is written, again after the overwrite prompt,
and again in the middle of the transaction:

| Installer | When the late check finds a change | What is left |
| ---- | ---- | ---- |
| `install.sh` | Right before each file is copied (content, file type and parent path) | Exit 3 after files were already written: the installer tries to roll back the files written so far and reports whether that completed; the changed file is untouched |
| `install-codex.sh` | After the old plugin directory is renamed aside | Exit 3: the installer tries to move the old directory back and restore the marketplace, and reports whether that completed |

The npm entry and `$cm-check` automatic upgrades pass only `--yes` by default.
When the installer stops with status 3 (local edits, an invalid manifest, or a
path that changed type), `$cm-check` reports the upgrade as `blocked` with
`installerStatus: 3` (its CLI exits 1, not 3) and names the way out. If files
were already written, the installer tried to roll them back; its output says
whether that completed. First follow the installer output for any path problem
that blocks the install or any unfinished rollback. When the cause is local
edits, the report lists them in `localEdits` (read with the installer's own
manifest helper) with a `localEditsDigest`. Save your edits; if you then
explicitly agree to discard exactly those files, `$cm-check` reruns the same
update command once with `--overwrite-local-edits <localEditsDigest>`. Before
passing the option to the installer it lists the edits again and stops, without
installing, if the list changed, the manifest is missing or malformed, no
edit is left, or the check fails. This binding ends when the installer starts:
the installer's option is global, so an edit made, or a manifest damaged, after
that last check and before the installer replaces the file can still be
overwritten. Finish other CM sessions before agreeing. It never adds the option on its own. You can also run the Bash installer yourself with
`--yes --overwrite-local-edits`, from a CM Workflow checkout or from the npm
package unpacked in a new empty directory (`mkdir` a fresh directory and `cd` into it, run
`npm pack @aibyzero/cm-workflow@latest`, `tar -xzf` the printed file, then run
`package/install.sh` or `package/install-codex.sh`). Unpacking over an earlier
`package/` directory would silently replace any edits made there.

**Install lock.** One install per real target at a time. The lock is a
directory next to the target named `.<target name>.cm-install.lock`:
`~/..claude.cm-install.lock` for the default Claude target (two dots: the target
name itself starts with a dot) and `~/plugins/.cm-workflow.cm-install.lock` for
Codex. Paths are resolved to their physical location first, so `CLAUDE_HOME`
spellings such as `~/.claude/.` and a Claude install aimed at
`~/plugins/cm-workflow` share the same lock. A second install exits with status 4
and names the holder pid, its start time and whether it is still running. A
leftover lock is never taken over automatically: the installer prints a
shell-quoted `rm -rf` command to run after you confirm no install is in progress.
The lock is released on success, on failure, and on HUP/INT/TERM, including a
signal sent to the whole process group: the lock `mkdir` and the Codex rename run
with those signals ignored, so their result is always recorded before the
installer exits.

**Paths.** The install root must not be a symlink (`CLAUDE_HOME=/link/.` is
refused); its parent directories are resolved with `pwd -P`. For Codex,
`~/plugins`, `~/plugins/cm-workflow`, `~/.agents`, `~/.agents/plugins` and
`marketplace.json` must not be symlinks, and the marketplace must be a regular
file. Use real directories at those paths. The marketplace and its two parent
directories are checked again right before the marketplace is written and right
before a rollback writes it back; if a rollback finds the wrong type there, it
writes nothing, reports the rollback as incomplete and keeps the marketplace
backup.

**Rollback.** A failed install tries to restore what it wrote and reports whether that completed. It trusts only complete
records of its own list of written files that name a file this install manages;
a record cut short (for example by a full disk) or an unknown one is not used and
makes the rollback incomplete. If a restore step itself
fails, the installer still tries the remaining steps and releases the lock, reports
that the rollback is incomplete (`回滚不完整` / `rollback is incomplete`), and keeps the recovery copies
(`.cm-claude.backup.<pid>` next to the Claude target, holding the previous files
and `.cm-previous-install-manifest`; for Codex the listed backup, failed-plugin
and marketplace-backup paths under `~/plugins`).
If `~/plugins` itself cannot be searched when a Codex install fails, the
installer cannot tell what is there: it restores nothing under it, reports the
rollback as incomplete, prints the expected recovery paths, and leaves the lock
for you to remove after restoring access.

Protection boundary (decided for this feature):

> 安装器以用户本人账号运行，「安装进行途中有人故意把受管目录或其父目录替换成符号链接」不在本功能防护范围内——能这样做的人本来就能直接改家目录任何文件，安装器挡不住。本功能要防的是别的会话手改已装文件后被静默覆盖。入口处已有的静态链接拒绝保留。

In English: the installers run as you. Deliberately swapping a managed directory
or one of its parents for a symlink while an install runs is out of scope,
because whoever can do that can already change any file in your home directory.
This feature protects files that another session edited from being silently
overwritten. The symlink refusals at the entry checks stay.

Darwin score history: `skills/darwin-skill/results.tsv` is your data. Installing,
upgrading and the background updater never overwrite or delete it, and a copy
lying in the source checkout is not installed. Reinstalling for Codex merges the
records in the plugin cache into the new plugin. A first install, or changing
versions by hand with `codex plugin add`, is not covered; copy the file back to
`~/plugins/cm-workflow/skills/darwin-skill/` if you need it.

Known limitations:

| Limitation | Why / what to do |
| ---- | ---- |
| No atomic exclusion against people editing files | A file can still change between its check and its copy, and a rollback can overwrite an edit made to a file after it was written. Do not edit installed CM files while an install runs. |
| Readers see the transaction | `install.sh` copies file by file, so a running CM session can read a mix of versions or a half-written file; `install-codex.sh` leaves the plugin directory briefly missing between its two renames. Finish active CM tasks first, then start a new session after installing. |
| SIGKILL, power loss, kernel or storage failure | The exit trap cannot run and there is no persistent recovery journal. The lock and the backup directory may remain; recover by hand using them. |
| No manifest yet; deleted and unrecorded files | Without a manifest nothing can be judged. A deleted recorded file is not an edit. Codex replaces the whole directory, so unrecorded files you added there are removed; Claude leaves files it does not install in place. |
| Windows and the optional updater | `install.ps1` has none of this protection. `~/.cm-workflow/cm-update.sh` and `cm-announce.sh` are not in the manifest. |
| No forced overwrite by default from npm or `$cm-check` | Intentional: they stop on local edits. `$cm-check` discards them only after you explicitly agree; otherwise run the Bash installer yourself. |
| `~/.cm-workflow/cm-update.sh` deletes first | The optional auto-updater uses its own lock and older path list and deletes files removed upstream before it runs `install.sh`, outside this lock and check. It can delete a file and then stop on a local edit. |
| Other marketplace writers and Codex internal state | The lock only coordinates CM installers. Do not manage other Codex plugins while CM installs: a rollback restores the whole previous `marketplace.json`. Cleanup does not undo Codex cache or registration side effects of `codex plugin add`. |
| Directories replaced while an install runs | Out of scope (see the boundary above). Partial checks remain: the marketplace structure is re-checked before its directory is first created, before it is written and before a rollback writes it; the Codex local-edit checks stop with status 2 when `~/plugins` is no longer the physical directory resolved at start, and then the lock is not deleted through the replaced path (remove it by hand). Other write points are not re-checked. |
| Temporary manifest | `install.sh` writes the new manifest to a random `.install-manifest.XXXXXX` file created by `mktemp` next to it and removes only that file on failure. |
| File names | The manifest is line based; names containing a newline or a backslash are not supported. |
| Test hook | `CM_INSTALL_TEST_HOOK` exists for the repository's fault-injection tests. It is unset normally; when set, the installer runs that program at fixed points, so never set it outside tests. |

## Claude Code on Windows

```powershell
powershell -ExecutionPolicy Bypass -File install.ps1
```

Existing CM files are listed before replacement. Windows uses the same
all-or-nothing transaction and restores the previous CM files if validation
fails. Use `-Force` for an intentional unattended install:

```powershell
powershell -ExecutionPolicy Bypass -File install.ps1 -Force
```

Core Markdown workflows use `/cm-*` names such as `/cm-check`, `/cm-ai`, and
`/cm-test`. The PowerShell installer and `/cm-check` delegate the shared
mechanical check to Git Bash; set `CLAUDE_CODE_GIT_BASH_PATH` if Bash is not on
`PATH`. Windows cannot store the historic colon filenames used by `/cm:*`, so
those aliases are macOS/Linux only. Bash-based statusline and visualization
helpers likewise require WSL or Git Bash.
The optional project configuration template is installed at
`$CLAUDE_HOME/templates/cm-workflow.yml` (or `%USERPROFILE%\.claude\templates\cm-workflow.yml`).
The installed `/cm-ai` Skill uses the same Node.js admission entry as other
platforms; any admitted task still uses the shared Review/N5 gates.

## Optional Claude auto-update (macOS/Linux)

The Bash installer copies the updater on a best-effort basis but does not activate
it. An interactive install now asks once whether to enable the **announcement** hook
and, on yes, adds that single `hooks.SessionStart` entry for you; it never adds the
background updater, and it never edits `settings.json` without that yes. A refusal is
remembered in `~/.cm-workflow/announce-hook-declined`; delete that file and reinstall
to be asked again. `--yes` and non-interactive installs write nothing and print the
exact entry to add. Announcing a new version and letting the tool replace itself are
separate decisions, so enabling the announcement alone leaves the updater off: with no
updater scheduled there is nothing to announce, so enable it below if you want both. A copy failure is reported as a warning and does not invalidate a core runtime
that already passed its installed self-check. The PowerShell
installer intentionally does not copy this Bash-based updater; Windows users who
want it must run the Bash installer from WSL or Git Bash. To enable it on a
supported Bash environment, add the following commands to Claude Code's
`hooks.SessionStart` configuration after reviewing the scripts:

```json
[
  {
    "type": "command",
    "command": "~/.cm-workflow/cm-announce.sh",
    "timeout": 5
  },
  {
    "type": "command",
    "command": "~/.cm-workflow/cm-update.sh",
    "timeout": 120,
    "async": true
  }
]
```

Set `CM_UPDATE_REMOTE` when your team intentionally uses a fork.

## Optional companion skills (Matt Pocock)

CM recommends thirteen skills from [mattpocock/skills](https://github.com/mattpocock/skills)
(MIT) for work between CM stages, such as grilling a plan before `cm-prd` or finding
refactoring opportunities before `cm-refactor`, or a `retro` of the session once
`cm-ai` has finished (N8 prints one line pointing at it). CM never depends on them.

Installers put them in by default: `install.sh`, `install-codex.sh` and `install.ps1`
copy the ones missing from `~/.claude/skills` and `~/.agents/skills`, with the same
fetch and checks as the manual command below, and print what was added. A fetch that
fails (no network, no `git`) only warns; CM itself is installed either way, and the
manual command is printed for later. `/cm-check` reports the status and whether the
install-time default is on.

An install does not add the skills when:

- you pass `--no-matt-skills` (`-NoMattSkills` for `install.ps1`) or set
  `CM_MATT_SKILLS_INSTALL=off`. This covers that run only: the next install without
  them adds the skills as usual; skills already there are kept;
- `~/.cm-workflow/matt-skills.local.json` has `"install": false`, which turns the
  default off for good; or that file cannot be read, is empty, or has the wrong shape
  (`install` must be `true`/`false`). Then it warns and changes nothing until you fix
  the file;
- a skill is settled: CM records every skill it has seen in a skills directory (put in
  by it, or already there, including a same-named skill with other content) in
  `~/.cm-workflow/matt-skills.auto.json`. A settled skill that is missing later was
  removed by you, and no install puts it back. If that record cannot be read or has
  another shape, it is kept as it is and no install adds anything until you fix or
  delete it.

Upgrade boundary: versions before this one kept no record, so a skill you installed by
hand and removed earlier cannot be told from one you never had, and the first install of
this version adds every missing skill once. To keep that choice, opt out first (the flag or
the environment variable for that run, or `"install": false`). The fetch is bounded (two
minutes per git call); a stalled network ends in the same warning as a failed one.

A skill whose name already exists with other content is never overwritten, by the
default or by the manual command. To install by hand (for example after opting out),
run the printed command:

```bash
node ~/.claude/scripts/cm-matt-skills.mjs install
```

The command fetches only commit `5beb35b` into a private temporary repository,
reads files straight from git without a checkout, and checks every file and the
upstream `LICENSE` against the SHA-256 list built into the script. Any mismatch,
extra or missing file, or non-regular file aborts the whole install before
anything is written. Each skill is copied with `LICENSE` into both skill
directories; a skill whose name already exists is skipped and reported, never
overwritten, and a skills directory that is not a usable directory is reported
as a failure. Nothing downloaded is executed: git runs without your git
configuration, hooks or credential helpers, over https or local paths only;
proxy settings are taken from `https_proxy`-style environment variables.
`--source <https URL or path>` uses a mirror, which must serve the pinned commit
by id; the commit and checksums still apply. Start a new session to see newly
installed skills.

## Optional skill hints (trial)

A `UserPromptSubmit` hook that reads each message you type, matches it against a
keyword table and, when a skill fits, shows you a one-line hint such as
`💡 技能提醒：可以试 /grill-me——…`. The hint is shown to you directly
(`systemMessage`) and is not added to the model's context. For these hints,
matching is local keyword and optional regex matching: nothing is sent anywhere
and no tokens are spent on it. The three auto-started skills below are the
exception, and only when you opt in: by default they are judged by keywords too and
nothing is sent. With `"judge": true` in your local file and a TypeSafe key available, the first 500 characters of each
message are sent to TypeSafe's Jev to judge them, code blocks included. Messages over 2000 characters are
skipped, text inside ``` fences is left out of the keyword matching (not out of what Jev is sent),
at most two skills are hinted per message, and each skill at most once
per session. Sessions that CM itself launches set `CM_SKILL_HINTS=off`.

Three author skills that the model cannot start on its own (they are marked
`disable-model-invocation`) are started instead of hinted, when their pinned author
version is installed for that host:

- `handoff`: the hook adds one sentence to the model's context telling it to read
  that skill's `SKILL.md` and follow it, and shows you
  `🤖 技能自动调用：已让模型用 /handoff`.
- `wayfinder` and `improve-codebase-architecture`: the model is told to ask you
  first and to read the skill only after you agree
  (`🤖 技能自动调用：已让模型先问你要不要用 /wayfinder`).

Whether one of them fits is judged by the keyword table unless you turn Jev on.
Jev is off by default: write `"judge": true` in
`~/.cm-workflow/skill-hints.local.json` (or in `skill-hints.local.json` under
`$CM_WORKFLOW_HOME` when you set it; that directory then replaces `~/.cm-workflow` for
this switch as for every other setting) to let TypeSafe's Jev judge when a TypeSafe key is
available (`TYPESAFE_API_KEY`, or on macOS a keychain item named
`TYPESAFE_API_KEY` for your user). Only the first 500 characters of the message
are sent, code blocks included. A message is kept local, and the keyword table decides for it, when:

- after folding it contains one of a fixed
  list of credential words: password, passwd, pwd, passcode, token, secret, API key,
  access key, private key, credential, `密码`, `密钥`, `口令`, `令牌`, `凭证`, `凭据`
  and their traditional Chinese forms. Folding works character by character: a letter
  or digit becomes its plain form (full-width and other compatibility forms made plain,
  accents split off), a symbol stays only when it stands for exactly one letter or digit
  (a circled letter), and everything else is dropped (spaces, punctuation, zero-width
  and control characters, modifier letters, Hangul fillers, symbols such as `№`); then
  lower case. So `API  key`, `api_key`, `ＡＰＩ ｋｅｙ` and a zero-width space inside the
  word all count;
- or it holds a known key shape (API keys, tokens, private keys), a long mixed-case run,
  or the TypeSafe key itself.

This is pattern matching, not a guarantee. It does not catch: a credential pasted with
no recognisable shape and no credential word; look-alike letters from other scripts
(a Cyrillic `а` in `pаssword`); letters with no decomposition (`tøken`); extra, missing,
swapped or digit-for-letter characters (`passXword`, `t0ken`); escapes and encodings
(`pass%77ord`); text reordered with bidirectional controls; other wording or languages. Jev gets at most 3
seconds, with a second request when the first fails or has not answered within 1
second. With Jev off (the default), without a key, on a credential-looking message, or when Jev fails, the
same keyword table decides. A message that opens with a command (`/handoff …`) is
left to the host. A key alone never turns Jev on. The log records which skill was started and whether Jev or keywords
decided, never the message or the key.

Installers wire the hook by default (Jev stays off). If a later install cannot
refresh the copy the hook runs, the old copy may keep running and, from a version before
Jev went opt-in, still sends with just a key: the install and `status` warn you, and
`"judge": false` stops it at once.

If you changed `CM_WORKFLOW_HOME` after hints were wired, a hook running the old
directory's copy may still be in `~/.claude/settings.json` or `~/.codex/hooks.json`, and
from a version before Jev went opt-in it still sends with just a key. `status` and the
installers' refresh list, by file and position only (a command may carry a key), every
command in those two files that names `cm-skill-hints.mjs` and is not one plain line
running this directory's copy (`node <absolute path of this copy> hook …`): another
directory's copy, and anything CM cannot read for sure (wrappers, variables, node options,
globs,
several commands, other subcommands, `echo`). Some of these are false alarms; remove the
ones you do not want. Known gaps: a command that builds the file name piece by piece, a
program named `node` that is really a wrapper running another copy while the command names
this directory's copy, and
hooks CM does not read (a project's own `.claude/settings.json`, another user's files),
are not listed. When the path of `node` itself contains a single quote, CM does not
recognise the hook it wrote, so running `enable` again adds a second one. Look for such entries yourself, or write `"judge": false` in
`skill-hints.local.json` under every CM
directory you use. `install.sh` and `install.ps1` add the hook to
`~/.claude/settings.json`, and `install-codex.sh` adds it to `~/.codex/hooks.json`,
once per host; the output says so in one line, with how to turn hints off and the
TypeSafe note above. Codex asks you to trust the new hook the first time it runs;
CM does not trust it for you. A later install does not add it again.

To turn hints off, write `"enabled": false` in
`~/.cm-workflow/skill-hints.local.json`: the hook stays in place but does nothing
and sends nothing. `--no-skill-hints` does not turn anything off; it only stops
installs from adding the hook. An install does not wire the hook when:

- you pass `--no-skill-hints` (`-NoSkillHints` for `install.ps1`) or set
  `CM_SKILL_HINTS_INSTALL=off` (this also works for `cm-workflow install`). This
  covers that run only: the next install without them wires the host as usual, and
  a hook already there is kept;
- `~/.cm-workflow/skill-hints.local.json` has `"enabled": false`; or it cannot be
  read, is empty, or is not an object, or a known field has the wrong type (`enabled` and
  `judge` must be `true`/`false`, `rules` a list, `disable` a list of strings). Then
  it warns and changes nothing until you fix the file;
- that host is settled: the hook was there before and you removed it. CM keeps the
  hosts it has wired or found wired in
  `~/.cm-workflow/skill-hints.auto.json` (`{"version": 1, "hosts": [...]}`), written
  under the same lock as its other config writes and before any copy is made. If
  `~/.cm-workflow/skill-hints/` exists but that file does not (you ran `enable`
  before installers did this), both hosts count as settled, and nothing is added;
- `skill-hints.auto.json` cannot be read or has another shape: it is kept as it is,
  with a warning, and no install adds the hook until you fix or delete it;
- the host config cannot be read or has the wrong shape: it is left untouched and
  reported in one line, and the next install tries again.

In every case the install itself still succeeds; a problem here is a warning. To add
the hook by hand (for example to a settled host):

```bash
node ~/.claude/scripts/cm-skill-hints.mjs enable
```

This copies the script, CM's table, the author-skill checker
(`cm-matt-skills.mjs`) and the Jev judge (`cm-skill-judge.mjs`) to
`~/.cm-workflow/skill-hints/` and adds
one `UserPromptSubmit` hook to `~/.claude/settings.json` and `~/.codex/hooks.json`
(`--claude` or `--codex` for one side), keeping every other setting and hook. A
file it cannot parse is left untouched. If the file changes while
`enable` is writing it, nothing is written and you are asked to run it again.

Once hints are on (the hook is wired, or `~/.cm-workflow/skill-hints/` exists),
every run of `install.sh`, `install-codex.sh` or `install.ps1` refreshes that copy
(`node ~/.claude/scripts/cm-skill-hints.mjs refresh` does the same by hand). It
replaces only the script, the table and the three helper scripts; Codex
trust, session state and logs are left alone, and a host config is only written
when the hook is added as described above. A failed refresh is a warning, not an
install failure.

Your own rules live in `~/.cm-workflow/skill-hints.local.json`, which CM never
overwrites. They take precedence over CM's table:

```json
{
  "enabled": true,
  "disable": ["fix-bug"],
  "rules": [
    {"id": "my-review", "skill": "codex-review", "keywords": ["二审", "交叉审查"], "reason": "让 Codex 独立审一遍"}
  ]
}
```

If the local file has any problem (it cannot be read, is empty or only whitespace,
is not JSON or not an object, or a known field has the wrong type), hints pause as a whole: no hint, no skill started and
nothing sent to Jev, so a valid `"enabled": false` next to a broken field still holds.
`/cm-check` shows "本地配置格式异常，提醒已暂停" with the cause; a missing or valid file
works as before. `"enabled": false` turns hints off; `disable` lists CM rule ids to switch off; a
user rule with the same `id` as a CM rule replaces it, and a user rule only ever
hints (it never starts a skill). `patterns` (regular
expressions) share a 200 ms budget per message; past it they count as no match. An
author skill (`grill-me`, `grill-with-docs`, `handoff`, `wayfinder`,
`improve-codebase-architecture`, `prototype`) is only hinted when its pinned
author version (see above) is installed for that host; otherwise its CM
counterpart is hinted, if there is one. Per-session state (a few hundred bytes
each, under `~/.cm-workflow/skill-hints/state/`) is never removed, so a session
resumed later does not repeat a hint.
`~/.cm-workflow/logs/skill-hints.jsonl` records rule id, skill, host and time of
each hint and of each adoption (you typed the skill within the next five
messages), never message text; it drops its older half past 1 MB. `/cm-check`
reports whether the hook is wired, the switch, whether installs wire it and which
hosts are already settled, the rule counts and whether the copy matches the
installed version (with the `refresh` command when it does not).

## Uninstall

For a Codex install registered by the installer, remove the enabled plugin and
its local cache with:

```bash
codex plugin remove cm-workflow@personal
```

This intentionally leaves the local `~/plugins/cm-workflow` source and the
`personal` marketplace definition available for inspection or reinstall. Remove
those separately only after reviewing that they are still CM-owned.

Claude Code compatibility installs do not have an automatic uninstall because
their destination directories may contain user-modified copies. Remove only the
CM-owned paths you have reviewed, or restore from your own backup.

## Runtime declaration at installation

After a successful core install, `install.sh`, `install-codex.sh`, and `install.ps1`
offer an optional user-default setup. First-time setup defaults to skipping; an existing
declaration is displayed and “Keep it? [Y/n]” defaults to keeping it.
Only opting in asks which tools you have: Codex only, Claude only, or both, and which
tool codes when both are selected. Preview the target, fields and impact, then explicitly
type the 8-character confirmation code shown with the preview to save. Enter or any other input at this final step does not save.
The shared prompt writes only `~/.cm-workflow/runtimes.yml` using a temporary file
and atomic rename. It never changes settings.json or CLAUDE.md.
An invalid existing declaration is reported and preserved; setup does not overwrite it.
Configuration changes after the preview invalidate that confirmation and require a fresh preview.
The installer checks user defaults only, not effective configuration in individual projects.
`--yes` (Bash), `-Yes` (PowerShell, also implies the existing `-Force`), `-Force`,
or non-TTY input/output skips this prompt without creating or changing the file.

```yaml
# 用 cm-runtime set --user <preset> 修改用户级默认。
runtimes: {available: both}
preset: codex-codes
```

`CM_WORKFLOW_HOME` overrides the `.cm-workflow` directory for isolated testing.
Priority: project declaration > user default > undeclared. An invalid user default
blocks parsing when consulted; an explicit project declaration bypasses it.
The preset supplies coder/reviewer adapter/source defaults; explicit project role
fields still take precedence and conflicts fail validation. `cm-init` inherits the
user default without asking again and reports `来源: 用户级默认`.

Run `$cm-runtime` in Codex, `/cm-runtime` in Claude Code, or `/cm:runtime` on macOS/Linux
without arguments to display current effective configuration, source and model aliases. Choose:
`[1] Keep current configuration (recommended, default)`, `[2] Change runtime preset`, or
`[3] Advanced model configuration` (documentation and validation only). Keeping missing
configuration does not create any file. Only option 2 starts the wizard:
`[1] Current project / [2] User default` → `[1] Codex only / [2] Claude only (default) / [3] Both`
(with `[1] Codex writes, Claude reviews / [2] Claude writes, Codex reviews (default)`
when both are selected) → preview the fields and effective impact; in the conversation, save only after you explicitly agree in your own reply (the 8-character confirmation code appears only in the terminal wizard).
In a terminal, `node <workflow-root>/scripts/cm-runtime.mjs [--project PATH]` opens the same wizard.
Scope defaults to 1 with an existing project config, otherwise 2. Choosing 1 without a config
announces creation from the template. Enter at the tool question or the writer question picks Claude (the default). Ctrl+C,
EOF, a wrong or empty confirmation code, or Enter at confirmation
cancels without writing. Invalid configuration is reported and preserved, not automatically repaired.
Project overrides are shown explicitly. Model aliases are retained across adapter changes;
validation does not prove provider compatibility, model access or quota.
Without a TTY, no command prints usage and exits 2.

Installer prompts, terminal wizard, diagnostics and the user-file comment use Chinese or English:
`CM_WORKFLOW_LANG=zh|en` > `LC_ALL` > `LC_MESSAGES` > `LANG` > Node Intl locale > English fallback.
A locale starting with `zh` selects Chinese; other locales select English. Windows `install.ps1`
passes `(Get-Culture).Name` as the locale. Machine keys, preset/adapter names and exit codes stay unchanged.
For scripting, use explicit commands:

```text
cm-runtime show [--project PATH]
cm-runtime preview codex-codes [--project PATH] [--json]
cm-runtime set codex-codes [--project PATH] --expect-preview <preview_sha256>
cm-runtime set codex-codes [--project PATH]
cm-runtime set --user claude-codes
cm-runtime unset --user
```

Presets: `codex-only`, `claude-only`, `codex-codes`, `claude-codes`.
For the literal terminal entry, use `node <workflow-root>/scripts/cm-runtime.mjs`.
A project set preserves every unrelated byte in an existing config; a new config
uses the distributed template. Unsetting the user file preserves project declarations.
It is not a reset of all configuration. The conversational wizard uses readonly `preview`
and `set --expect-preview` to bind approval to the displayed inputs. Preserve the same
project working directory, language, runtime and user configuration directory across both calls.
For user defaults, run `preview <preset> --user` in the code project directory to show its
effective overrides. Stale previews must be regenerated and explicitly confirmed again.
Changes affect new runs only; existing runs retain their bound configuration.
`show` is read-only and missing CLIs only produce WARN (presence does not prove quota).
Successful `set` records a private `decision/route` through the existing log writer;
Python 3.9+ is required for its platform lock adapter. No installation or network access occurs.
