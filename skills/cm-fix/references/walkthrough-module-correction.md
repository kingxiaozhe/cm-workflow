# 原运行的走查模块补正

本入口只处理一种情况：首次诊断点名的模块，比走查配置声明的多。运行会在诊断落盘后停在
`walkthrough_configuration_mismatch`。补正在原 run 追加一条记录，把缺的模块名加进一个已有走查流程，
不必取消后换新 `runId` 重做复现和诊断（实跑：漏写一个模块，整个运行被取消重建）。

方向相反（走查声明的模块比诊断多）不走本入口，用 [诊断模块更正](js-host.md#one-module-only-diagnosis-correction)。
两边各有对方没有的模块时，原运行内没有更正入口：核对诊断后取消，用改好的走查配置新建运行。
`status` 的 `progress.nextAction` 会写明当前属于哪一种。

## 资格和范围

- 阶段为 `walkthrough_configuration_mismatch`，最新记录是首次 `fix-diagnose-result`，此前只有配置、Learning、
  复现和诊断记录。任何原因审查、红测、基线、修复或放弃之后都不适用。
- 走查全部流程声明的模块，必须是诊断 `affectedModules` 的真子集。
- 声明只接受 `{"kind":"add-diagnosed-modules","flowId":"已有流程的 id"}`。缺的模块全部加到这一个流程末尾；
  不能指定模块名，不能新增、删除或改名任何模块，不能改流程的命令、步骤、预期、超时或环境。
- 每个 run 仅一次。诊断模块更正用过后本入口关闭，反之亦然。
- 不改原配置文件、配置指纹、旧记录和诊断；不放宽原因审查、最终审查、N5、回归、走查或收尾，也不重置任何次数。

## 正式步骤

1. 关闭旧宿主，先做只读预览：

   ```bash
   node "{CM_WORKFLOW_ROOT}/scripts/cm-fix-walkthrough-module-correction.mjs" \
     --config "{FIX_CONFIG}" --flow "{FLOW_ID}"
   ```

   `FIX_CONFIG` 沿用原文件。成功返回 `eligible:true`、`walkthroughModuleCorrection` 和完整 `expected`
   （其中 `addedModules` 是将被加入的模块）；失败返回 `eligible:false` 与代码。预览不写状态、不执行检查、
   不调用审查方，也不是授权。

2. 取得本次补正授权后，原驾驶员 PLAN 用 `mode:"resume"`，保留原 config、runtime、reviewRuntime、reviewConfig，
   增加本次操作字段：

   ```json
   {
     "permissions": ["--allow-walkthrough-module-correction"],
     "expected": {"说明": "逐字使用最新预览返回的完整 expected 对象"},
     "walkthroughModuleCorrection": {"kind":"add-diagnosed-modules","flowId":"FLOW_ID"},
     "previousInvocationStopped": true,
     "reason": "说明走查漏写了哪些诊断模块及本次补正授权"
   }
   ```

   `expected` 里的说明只是占位。`reason` 为非空单行，最多 1000 UTF-8 字节；
   `previousInvocationStopped:true` 是真实核对旧调用已停止后的声明。执行：

   ```bash
   node "{CM_WORKFLOW_ROOT}/scripts/cm-fix-drive.mjs" \
     --plan "{PLAN}" prepare_walkthrough_module_correction
   ```

   直接宿主的同名 operation 接收同样四个字段，启动必须是 `--mode resume --allow-walkthrough-module-correction`。

3. owner 重新核对资格并比较完整 `expected`，先回放整条候选历史，再只追加 `fix-walkthrough-module-corrected`。
   阶段回到 `cause_review_required` 或 `red_test_required`。准备本身不运行检查、不派发审查。
   紧接着的相同重试是幂等的；之后出现任何新记录即拒绝。

4. 移除本次准备字段和 `--allow-walkthrough-module-correction`，按当前阶段继续原流程。后续走查、交接证据、
   档案和收尾都读补正后的走查声明；之后若需要 [Jest 配置发现更正](command-correction.md)，它以补正后的配置为基准。
   `status.walkthroughModuleCorrection` 保留本次补正的完整记录，收尾档案里也有同名小节。

## 停止条件

| 代码 | 含义与处理 |
| --- | --- |
| `fix_walkthrough_module_correction_unavailable` | 阶段、历史或模块关系不适用，或已经用过；保留原现场。 |
| `fix_walkthrough_module_correction_declaration` | 声明形状不对或 `flowId` 不存在；改用已有流程的 id。 |
| `fix_walkthrough_module_correction_stale` | `expected` 与当前预览不一致；重新预览，不手改摘要。 |
| `fix_walkthrough_module_correction_confirmation` | 缺停止确认或 `reason` 不合规。 |
| `fix_walkthrough_module_correction_authorization_required` | 启动未带 `--allow-walkthrough-module-correction`。 |
| `fix_walkthrough_module_correction_binding` | 已存记录与历史对不上；停止并只读核对。 |
