param(
    [switch]$Force,
    [switch]$Yes,
    [switch]$NoSkillHints,
    [switch]$NoMattSkills
)

# CM Workflow Claude Code compatibility installer for Windows.
# Usage: powershell -ExecutionPolicy Bypass -File install.ps1 [-Force] [-Yes] [-NoSkillHints] [-NoMattSkills]
$ErrorActionPreference = "Stop"
if ($Yes) { $Force = $true }

$Src = $PSScriptRoot
$Dest = if ($env:CLAUDE_HOME) { $env:CLAUDE_HOME } else { Join-Path $env:USERPROFILE ".claude" }
$DestParent = Split-Path $Dest -Parent
$Version = if (Test-Path "$Src\VERSION") { (Get-Content "$Src\VERSION" -Raw).Trim() } else { "未知" }
$Stage = Join-Path $DestParent ".cm-claude.stage.$PID"
$Backup = Join-Path $DestParent ".cm-claude.backup.$PID"
$InstallComplete = $false
$DestTouched = $false
$ManagedFiles = @()

$Node = Get-Command "node" -ErrorAction SilentlyContinue
if (-not $Node) {
    throw "CM Workflow 需要 Node.js 18+，但 PATH 中未找到 node。"
}
& node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)'
if ($LASTEXITCODE -ne 0) {
    throw "CM Workflow 需要 Node.js 18+。"
}

function Stage-Tree {
    param([string]$Source, [string]$Relative)
    if (-not (Test-Path $Source -PathType Container)) { return }
    $target = Join-Path $Stage $Relative
    New-Item -ItemType Directory -Force -Path $target | Out-Null
    Get-ChildItem -LiteralPath $Source -Force | Copy-Item -Destination $target -Recurse -Force
}

function Stage-File {
    param([string]$Source, [string]$Relative)
    if (-not (Test-Path $Source -PathType Leaf)) { return }
    $target = Join-Path $Stage $Relative
    New-Item -ItemType Directory -Force -Path (Split-Path $target -Parent) | Out-Null
    Copy-Item -LiteralPath $Source -Destination $target -Force
}

function Restore-Install {
    foreach ($relative in $ManagedFiles) {
        $target = Join-Path $Dest $relative
        $saved = Join-Path $Backup $relative
        if (Test-Path $saved -PathType Leaf) {
            New-Item -ItemType Directory -Force -Path (Split-Path $target -Parent) | Out-Null
            Copy-Item -LiteralPath $saved -Destination $target -Force
        } elseif (Test-Path $target -PathType Leaf) {
            Remove-Item -LiteralPath $target -Force
        }
    }
}

function Assert-SafeTarget {
    param([string]$Relative)

    if (Test-Path -LiteralPath $Dest) {
        $destItem = Get-Item -LiteralPath $Dest -Force
        if ($destItem.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "拒绝写入重解析点/符号链接安装目录: $Dest"
        }
        if (-not $destItem.PSIsContainer) {
            throw "安装目录必须是普通目录: $Dest"
        }
    }

    $parentRelative = Split-Path $Relative -Parent
    $current = $Dest
    if ($parentRelative) {
        foreach ($component in ($parentRelative -split '[\\/]+')) {
            if (-not $component) { continue }
            $current = Join-Path $current $component
            if (Test-Path -LiteralPath $current) {
                $item = Get-Item -LiteralPath $current -Force
                if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                    throw "拒绝写入重解析点/符号链接父目录: $current"
                }
                if (-not $item.PSIsContainer) {
                    throw "安装目标父路径不是目录: $current"
                }
            }
        }
    }

    $target = Join-Path $Dest $Relative
    if (Test-Path -LiteralPath $target) {
        $item = Get-Item -LiteralPath $target -Force
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "拒绝覆盖重解析点/符号链接目标: $target"
        }
        if ($item.PSIsContainer) {
            throw "安装目标必须是普通文件: $target"
        }
    }
}

Write-Host "CM Workflow Claude Code 兼容安装  v$Version"
Write-Host "  来源: $Src"
Write-Host "  目标: $Dest`n"

New-Item -ItemType Directory -Force -Path $DestParent, $Stage | Out-Null

try {
    foreach ($part in "skills", "agents", "runtime", "scripts", "compat") {
        Stage-Tree (Join-Path $Src $part) $part
    }
    # 达尔文的评分记录由用户自己产生：源码目录里跑出来的那份不安装，免得盖掉用户的。
    $StagedResults = Join-Path $Stage "skills\darwin-skill\results.tsv"
    if (Test-Path -LiteralPath $StagedResults) { Remove-Item -LiteralPath $StagedResults -Force }
    Stage-Tree (Join-Path $Src "docs") "cm-workflow\docs"
    Stage-Tree (Join-Path $Src "assets") "cm-workflow\assets"
    Stage-File (Join-Path $Src "README.md") "cm-workflow\README.md"
    # docs 装在 cm-workflow\docs，技能里的 ../docs/ 相对链接要跟着改写。
    node (Join-Path $Src "scripts\cm-rewrite-doc-links.mjs") $Stage | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "改写文档链接失败。" }

    foreach ($pair in @(
        @("dashboard", "dashboard"),
        @("dashboard", "cm-dashboard"),
        @("pixel", "pixel"),
        @("pixel", "cm-pixel"),
        @("rules", "rules"),
        @("rules", "cm-rules"),
        @("hooks", "hooks"),
        @("refactor", "refactor"),
        @("ui-lens", "ui-lens")
    )) {
        Stage-Tree (Join-Path $Src "templates\$($pair[0])") "templates\$($pair[1])"
    }
    Stage-File "$Src\templates\arch-reference.md" "templates\arch-reference.md"
    Stage-File "$Src\templates\cm-workflow.yml" "templates\cm-workflow.yml"
    Stage-File "$Src\templates\statusline\cm-statusline.sh" "templates\cm-statusline.sh"
    Stage-File "$Src\templates\hooks\pre-commit-cm-task-check" "templates\cm-task-check-hook"
    Stage-File "$Src\templates\refactor\cm-refactor-denies.json" "templates\cm-refactor-denies.json"
    Stage-File "$Src\templates\ui-lens\cm-ui-lens-extract.mjs" "templates\cm-ui-lens-extract.mjs"
    New-Item -ItemType Directory -Force -Path (Join-Path $Stage "templates") | Out-Null
    Set-Content -Path (Join-Path $Stage "templates\cm-VERSION") -Value $Version
    $SourceCommit = "unknown"
    if (-not $env:GIT_DIR -and (Test-Path (Join-Path $Src ".git"))) {
        try {
            $head = & git -C $Src rev-parse --short=7 HEAD 2>$null
            if ($LASTEXITCODE -eq 0) {
                $changes = & git --no-optional-locks -C $Src status --porcelain --untracked-files=normal 2>$null
                if ($LASTEXITCODE -eq 0) { $SourceCommit = if ($changes) { "$head+dirty" } else { "$head" } }
            }
        } catch { $SourceCommit = "unknown" }
    }
    Set-Content -Path (Join-Path $Stage "templates\cm-source-commit") -Value $SourceCommit

    $ManagedFiles = @(
        Get-ChildItem $Stage -Recurse -File -Force | ForEach-Object {
            $_.FullName.Substring($Stage.Length).TrimStart([char[]]"\/")
        } | Sort-Object
    )
    $Conflicts = @()
    foreach ($relative in $ManagedFiles) {
        Assert-SafeTarget $relative
        $target = Join-Path $Dest $relative
        if (Test-Path $target) {
            $Conflicts += $relative
        }
    }
    if ($Conflicts.Count -gt 0 -and -not $Force) {
        Write-Host "⚠ 以下 CM 文件已存在，将作为一个整体更新："
        $Conflicts | ForEach-Object { Write-Host "    $_" }
        $answer = Read-Host "继续原子更新全部 CM 文件？[y/N]"
        if ($answer -notin @("y", "Y")) {
            Write-Host "安装已取消，未修改现有运行时。"
            return
        }
    }

    New-Item -ItemType Directory -Force -Path $Backup | Out-Null
    foreach ($relative in $ManagedFiles) {
        $target = Join-Path $Dest $relative
        if (Test-Path $target -PathType Leaf) {
            $saved = Join-Path $Backup $relative
            New-Item -ItemType Directory -Force -Path (Split-Path $saved -Parent) | Out-Null
            Copy-Item -LiteralPath $target -Destination $saved -Force
        }
    }

    New-Item -ItemType Directory -Force -Path $Dest | Out-Null
    $DestTouched = $true
    foreach ($relative in $ManagedFiles) {
        $source = Join-Path $Stage $relative
        $target = Join-Path $Dest $relative
        New-Item -ItemType Directory -Force -Path (Split-Path $target -Parent) | Out-Null
        Copy-Item -LiteralPath $source -Destination $target -Force
    }

    & (Join-Path $Dest "scripts\cm-check-runtime.ps1") --project $Src
    if ($LASTEXITCODE -ne 0) {
        throw "CM Workflow 安装后自检失败（退出码 $LASTEXITCODE）"
    }
    $InstallComplete = $true
} catch {
    if ($DestTouched -and -not $InstallComplete) {
        Restore-Install
        Write-Error "安装失败，已回滚本次写入。$($_.Exception.Message)"
    }
    throw
} finally {
    Remove-Item -LiteralPath $Stage -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $Backup -Recurse -Force -ErrorAction SilentlyContinue
}

if ($InstallComplete) {
    # User runtimes.yml: same JS authority and atomic writer as Bash/Codex.
    if (-not $Yes -and -not $Force -and -not [Console]::IsInputRedirected -and -not [Console]::IsOutputRedirected) {
        & node (Join-Path $Dest "scripts/cm-runtime-install.mjs") --lang (Get-Culture).Name
        if ($LASTEXITCODE -ne 0) { throw "运行时声明未完成（核心安装已成功）" }
    }

    # Skill hints: wire the hook into Claude settings once by default (not with -NoSkillHints,
    # CM_SKILL_HINTS_INSTALL=off, "enabled": false, or after the user removed it); otherwise
    # only refresh the copy the hook runs. Any failure only warns.
    try {
        $HintArgs = @("install", "--host", "claude")
        if ($NoSkillHints) { $HintArgs += "--no-skill-hints" }
        & node (Join-Path $Dest "scripts/cm-skill-hints.mjs") @HintArgs
        if ($LASTEXITCODE -ne 0) { Write-Warning "技能提醒钩子未处理完（不影响本次安装）" }
    } catch {
        Write-Warning "技能提醒钩子未处理完（不影响本次安装）：$($_.Exception.Message)"
    }

    # Optional Matt Pocock companion skills: put the pinned set in by default (not with
    # -NoMattSkills, CM_MATT_SKILLS_INSTALL=off, {"install": false} in ~/.cm-workflow/matt-skills.local.json,
    # or a skill the user removed after CM saw it there); a fetch that fails only warns.
    try {
        $MattArgs = @("auto")
        if ($NoMattSkills) { $MattArgs += "--no-matt-skills" }
        & node (Join-Path $Dest "scripts/cm-matt-skills.mjs") @MattArgs
        if ($LASTEXITCODE -ne 0) { Write-Warning "作者技能未处理完（不影响本次安装）" }
    } catch {
        Write-Warning "作者技能未处理完（不影响本次安装）：$($_.Exception.Message)"
    }

    Write-Host "`n完成（已安装版本: v$Version）。请在 Claude Code 中运行 /cm-check 校验。"
    Write-Host "使用手册: $(Join-Path $Dest 'cm-workflow\docs\user-guide.md')"
    Write-Host @"

Windows 注意事项:
  · 核心工作流是 Markdown；/cm-check 通过 Git for Windows 的 Bash 执行共享自检
  · 也可在 WSL 内直接运行 scripts/cm-check-runtime.sh
  · 状态条 / 终端像素版 / 看板与像素 serve.sh 是 bash+python3 脚本:
      - 推荐在 WSL 或 Git Bash 中使用(Claude Code 终端选 Git Bash 即可)
      - 浏览器像素版页面本身(cm-pixel.html)双击即可打开看 ?demo,只有实时跟踪需要 serve.sh
"@
}
