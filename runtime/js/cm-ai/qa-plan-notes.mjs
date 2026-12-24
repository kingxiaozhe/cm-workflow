// Plain-language QA notes for runs that froze qaCadence 'feature-v1' (new runs only):
// which acceptance criteria this round covers, and what a BLOCKED round is missing.
// Both are read-only explanations beside the verdicts; they never change a verdict.
import fs from 'node:fs';
import path from 'node:path';
import {acceptanceDeclarations} from './cm-ai-admission.mjs';
import {digest} from './effect-contract.mjs';

// Every acceptance criterion the feature declares (requirements, design, tasks: the
// same files admission accepts acIds from), with the cases bound to it at QA start.
// planned: a case runs this round; later: an applicable case waits (deferred task or
// periodic browser); not_selected: its cases are neither blocking nor a kind the project's
// tests policy runs; dropped: its only cases are bound only to [DROPPED] tasks (the
// report lists them NOT_APPLICABLE); no_case: no case names it at all.
// A criterion is skipped only when every declaration of it says NOT_APPLICABLE: one
// plain declaration anywhere keeps it (as the spec self-check rules it).
export function acceptanceCoverage({featureRoot,cases,selectedIds,applicableIds,droppedIds}){
  const declared=new Map();
  for(const file of ['requirements.md','design.md','tasks.md']){
    const target=path.join(featureRoot,file);
    if(!fs.existsSync(target))continue;
    for(const item of acceptanceDeclarations(fs.readFileSync(target,'utf8')))
      declared.set(item.id,(declared.get(item.id)??true)&&item.inapplicable);
  }
  return [...declared].filter(([,inapplicable])=>!inapplicable).map(([id])=>{
    const named=cases.filter(item=>item.acIds.includes(id)).map(item=>item.id);
    const bound=named.filter(caseId=>!droppedIds.has(caseId));
    const status=named.length===0?'no_case':bound.length===0?'dropped':bound.some(caseId=>selectedIds.has(caseId))?'planned'
      :bound.some(caseId=>applicableIds.has(caseId))?'later':'not_selected';
    return {id,status,cases:named};
  });
}

const MESSAGES={
  source_changed:'QA 进行中代码被改动，需要重跑 QA',
  host_timeout:'执行方超时没有回答；确认设备或会话空闲后重跑',
  confirmation:'用例预期带 [需确认]，需要负责人确认预期',
  test_command_missing:'没有声明项目测试命令；在 workflow 配置的 QA commands 里补上',
  qa_contract_missing:'没有可执行的 QA 合同（test-cases.json 或测试命令）',
  no_applicable_cases:'本轮没有可执行的用例（相关任务还没完成）',
  command_unavailable:'测试命令没能运行（命令或依赖不可用）',
  command_timeout:'测试命令超时没有跑完',
  capability_missing:'没有接入浏览器或设备执行方，这类用例跑不了',
  command_no_result:'对应的测试命令没有跑出结果',
  logic_command_mapping:'逻辑用例没有对应的测试命令；在 QA commands 的 caseIds 里映射',
  native_command_mapping_missing:'模拟器用例缺少对应的 xcodebuild 命令，请在 QA commands 的 caseIds 中登记',
  native_command_unavailable:'模拟器用例对应的 xcodebuild 命令未取得执行结果',
  native_command_failed:'模拟器用例对应的 xcodebuild 命令失败，未派发交互复核',
  evidence:'浏览器或设备用例缺少有效的证据文件',
  cleanup:'用例要求的清理没有完成',
  unclassified:'原因未归类，请看 QA 报告里的这一行',
};
// One line: a report section starts at a line beginning with `## `.
const clip=value=>{const chars=[...String(value).replace(/\s+/g,' ').trim()];return chars.length>120?`${chars.slice(0,120).join('')}…`:chars.join('');};
function need(row,environment,reason){
  if(row.sourceChanged)return {need:'source_changed'};
  if(row.hostRequestTimeout)return {need:'host_timeout'};
  if(row.needsConfirmation)return {need:'confirmation'};
  if(row.kind==='commands'){
    // The host's own placeholder rows carry no exitCode; a declared command always does,
    // so a command that happens to share one of these names is judged as a command.
    if(!Object.hasOwn(row,'exitCode')){
      if(row.id==='commands-unavailable')return {need:'test_command_missing'};
      if(row.id==='qa-unavailable')return {need:'qa_contract_missing'};
      if(row.id==='no-applicable-cases')return {need:'no_applicable_cases'};
    }
    if(Array.isArray(row.evidence)&&row.evidence.includes('host check: timeout'))return {need:'command_timeout'};
    return {need:'command_unavailable'};
  }
  if(row.kind==='logic'){
    if(row.commandUnavailable)return {need:'command_no_result'};
    if(!row.commandEvidence?.length)return {need:'logic_command_mapping'};
    return {need:'unclassified'};
  }
  // The executor's own reason for a browser case (feature-v1 runs) decides first.
  if(reason==='unavailable')return {need:'capability_missing'};
  if(reason==='needs_confirmation')return {need:'confirmation'};
  if(['native_command_mapping_missing','native_command_unavailable','native_command_failed'].includes(reason))return {need:reason};
  if(row.hostDeclaredBlocked){
    const said=Array.isArray(row.evidence)&&typeof row.evidence[0]==='string'?clip(row.evidence[0]):'';
    return {need:'host_declared',detail:said?`执行方报告环境不可用：${said}`:'执行方报告环境不可用，没有说明原因'};
  }
  if(row.evidenceProblem)return {need:'evidence'};
  if(row.environment&&digest(row.environment)!==digest(environment))return {need:'environment_mismatch',
    detail:`实际环境与登记的不一致；需要 ${environment.kind}/${environment.carrier}（${clip(environment.target)}）`};
  if(reason==='evidence')return {need:'evidence'};
  if(row.cleanup==='failed'||reason==='cleanup')return {need:'cleanup'};
  return {need:'unclassified'};
}
// One entry per distinct need (and detail), listing the BLOCKED rows behind it.
// reasons: case id -> the executor's own blocked reason, kept beside the rows.
export function qaBlockedNeeds(rows,environment,reasons=new Map()){
  const grouped=new Map();
  for(const row of rows.filter(item=>item.verdict==='BLOCKED')){
    const found=need(row,environment,reasons.get(row.id)??null),detail=found.detail??MESSAGES[found.need],key=`${found.need}\n${detail}`;
    if(!grouped.has(key))grouped.set(key,{need:found.need,detail,cases:[]});
    grouped.get(key).cases.push(row.id);
  }
  return [...grouped.values()];
}

// The notes are explanations: they join the report only when what they would cost
// still fits the limit, so they never cost a QA round its result.
export const QA_NOTES_OMITTED='QA notes omitted: report size limit\n\n';
export function composeQaReport({head,notes,tail,limit=1024*1024}){
  const full=Buffer.from(head+notes+tail);
  if(notes===''||full.length<=limit)return full;
  const shorter=Buffer.from(head+QA_NOTES_OMITTED+tail);
  return shorter.length<=limit?shorter:Buffer.from(head+tail);
}
