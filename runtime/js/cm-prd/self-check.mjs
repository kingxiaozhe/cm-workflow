// Mechanical subset of the existing Step 10.5 checklist. No semantic approval.
import {parseFeatureTaskText,validDependencies,declaredAcceptanceIds,acceptanceDeclarations,DEPENDENCY} from '../cm-ai/cm-ai-admission.mjs';
import {specLines,taskLines,TASK_GRAMMAR} from '../spec-task-line.mjs';
import {parseTaskScopes,BOOTSTRAP_FEATURE,sessionTaskProblem,sessionTaskReason} from '../task-scope.mjs';
import {validateTestCases} from '../../../scripts/validate-test-cases.mjs';
import {buildAcceptanceContract} from '../cm-ai/acceptance-contract.mjs';
import {taskAcceptanceText,buildTaskAcceptanceContract} from '../cm-ai/specification-material.mjs';
import {contractFindings} from './contract-check.mjs';
import {json,shape,need,digest} from '../cm-ai/effect-contract.mjs';

export function inspectPrdContextCheck(raw,draft){
  const report=json(raw,64*1024);shape(report,['draftDigest','features']);
  need(report.draftDigest===draft.draftDigest&&Array.isArray(report.features)
    &&report.features.length===draft.features.length,'prd_context_check_binding');
  const seen=new Set();let failed=false;
  for(const feature of report.features){
    shape(feature,['directory','checks']);
    need(draft.features.some(item=>item.directory===feature.directory)&&!seen.has(feature.directory)
      &&Array.isArray(feature.checks),'prd_context_check_binding');seen.add(feature.directory);
    const expected=draft.mechanicalSelfCheck.pending,ids=new Set();
    need(feature.checks.length===expected.length,'prd_context_check_coverage');
    for(const check of feature.checks){
      shape(check,['id','status','evidence']);
      need(expected.includes(check.id)&&!ids.has(check.id)&&['passed','failed','not_applicable'].includes(check.status)
        &&Array.isArray(check.evidence)&&check.evidence.length>0
        &&check.evidence.every(item=>typeof item==='string'&&item.trim()),'prd_context_check_invalid');
      need(check.status!=='not_applicable'||check.id==='brownfield_references_and_B2_B3_B5_if_applicable','prd_context_check_invalid');
      ids.add(check.id);failed ||= check.status==='failed';
    }
  }
  return json({...report,status:failed?'failed':'host_reported_passed',independentReview:false,completionAuthorized:false});
}

// Examples are not declarations. Task lines go through the shared grammar,
// which already skips fences; this blanks fenced acceptance examples.
function outsideFences(source){
  let fence=null;return source.split(/\r?\n/).map(line=>{
    const match=line.match(/^\s*(`{3,}|~{3,})/);
    if(match){
      if(fence===null)fence=match[1];
      else if(match[1][0]===fence[0]&&match[1].length>=fence.length)fence=null;
      return '';
    }
    return fence===null?line:'';
  }).join('\n');
}
// Fences for the rule-5 exemption follow CommonMark strictly: a closing fence is the same
// character, at least as long, with nothing but spaces after it. The looser outsideFences
// above would end a fence at "```not-a-closing-fence" and expose an example marker.
function strictOutsideFences(source){
  let fence=null;return source.split(/\r?\n/).map(line=>{
    if(fence===null){const open=line.match(/^ {0,3}(`{3,}|~{3,})/);if(open){fence=open[1];return '';}return line;}
    // Only spaces and tabs may follow a closing fence; \s would also accept U+00A0 and other Unicode spaces.
    const close=line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
    if(close&&close[1][0]===fence[0]&&close[1].length>=fence.length)fence=null;
    return '';
  }).join('\n');
}
// Rule 5: ids whose only declarations say NOT_APPLICABLE. A marker counts only outside strict
// fences, and any plain declaration of the same id anywhere (fenced or not) keeps it required.
function inapplicableAcceptanceIds(source){
  const plain=new Set(acceptanceDeclarations(source).filter(item=>!item.inapplicable).map(item=>item.id));
  return new Set(acceptanceDeclarations(strictOutsideFences(source)).filter(item=>item.inapplicable&&!plain.has(item.id)).map(item=>item.id));
}
// Rule 2 adds checks the parser alone cannot make; rule 1 is the original subset.
// Only a fresh draft round and a change proposal opt into rule 2. Every re-check
// of material that may predate it (corrections, dispositions, summary) stays on
// rule 1, and a recorded report is accepted under either rule
// (matchesPrdDraftMechanics), so sessions started before the upgrade resume as before.
// Rule 3 adds per-task file scope (task-scope.mjs): every new task must name the
// files it may change, so parallel work is decided from the approved tasks.md
// instead of a session's guess. Tasks an approved tasks.md already had may stay
// without scope (they simply run serially).
// Rule 4 reads tasks.md as task grammar 3 (`开发: 会话`) and adds the session-task checks.
// Rule 5 = rule 4 plus the NOT_APPLICABLE coverage exemption (inapplicableAcceptanceIds below).
// Rule 6 = rule 3 plus that exemption, for sessions on specs still published under task grammar 2:
// they cannot take rule 4's grammar-3 reading, yet need the exemption too (Wue specs8, 2026-11-14).
// Rule 7 = rule 5 plus the first, unreleased session-task evidence check (40806f2, reverted in
// b839c22; firstSessionEvidenceFindings below). Kept only so what that version recorded recomputes
// with its own verdicts and wording; no new session binds it.
// Rule 8 = rule 5 plus the session-task evidence check (sessionEvidenceFindings below): a new
// `开发: 会话` task must declare, under its own task line, a 必跑检查 that runs a script file checking
// the walkthrough content, since a lone `test -f 走查文件` left the reviewer only the file's prose
// (aihot specs12 T-002, 2026-12-01).
// Rule 9 = rule 8 plus the acceptance-contract check (contract-check.mjs): a task whose contract cm-ai
// would freeze with `unresolved` items stops at verification_precheck_failed after all its work is done,
// and fixing the wording then needs a new approval (Wue specs 15, 19 and 20, 2026-12-11..16). Rule 10 is
// the same check on top of rule 6, for specs still published under task grammar 2.
// Rules are therefore feature sets, not a ladder: test them with the predicates below.
// Reports recorded under rules 1–8 recompute exactly as before.
export const PRD_SELF_CHECK_RULES=9;
export const PRD_SELF_CHECK_LEGACY_GRAMMAR_RULES=10;
export const ruleReadsGrammar3=rules=>[4,5,7,8,9].includes(rules);
// Rules made for grammar-2 specs only; rules 1-3 predate the split and go with either.
export const ruleNeedsGrammar2=rules=>rules===6||rules===10;
export const ruleExemptsInapplicable=rules=>rules>=5;
export const ruleChecksFirstSessionEvidence=rules=>rules===7;
export const ruleChecksSessionEvidence=rules=>rules===8||rules===9;
export const ruleChecksContract=rules=>rules===9||rules===10;
// Every rule a session, an operation or a recorded report may carry. Earlier rules
// stay listed explicitly so raising the current one never drops them.
export const PRD_SELF_CHECK_RULE_VERSIONS=Object.freeze([...new Set([PRD_SELF_CHECK_RULES,PRD_SELF_CHECK_LEGACY_GRAMMAR_RULES,8,7,6,5,4,3,2,1])]);
// Task- or dependency-looking lines the parser skips: a task written this way
// would silently drop out of execution.
const TASK_LIKE=/^\s*-\s*\[[^\]]*\]\s+(?:~~)?T-/,DEPENDENCY_LIKE=/^\s*-\s*T-\S*\s+依赖(?:\s|$)/;
function malformedLines(source){
  const counts=new Map();
  for(const line of taskLines(source)){
    if(line.fenced||line.declaration||DEPENDENCY.test(line.body))continue;
    const code=TASK_LIKE.test(line.body)?'tasks_invalid':DEPENDENCY_LIKE.test(line.body)?'dependencies_invalid':null;
    if(code)counts.set(line.body,{code,count:(counts.get(line.body)?.count??0)+1});
  }
  return counts;
}
// Unfenced dependency lines as task -> exact prerequisite list.
function dependencyLines(source){
  const result=new Map();
  for(const line of specLines(source)){
    const match=line.fenced?null:line.body.match(DEPENDENCY);
    if(match&&!result.has(match[1]))result.set(match[1],match[2].split(/[,，]/).map(value=>value.trim()).filter(Boolean).join(','));
  }
  return result;
}
// Under rule 2 a change proposal is strict only for what it adds: a malformed line
// is exempt up to the number of times the approved tasks.md already had it, and a
// dependency on a dropped task is exempt when the approved file had that same line.
function strictFindings(source,previous,parsed){
  const codes=new Set(),before=previous===null?new Map():malformedLines(previous);
  for(const [body,{code,count}] of malformedLines(source))if(count>(before.get(body)?.count??0))codes.add(code);
  if(!parsed.error){
    const dropped=new Set(parsed.tasks.filter(task=>task.dropped).map(task=>task.id));
    const approved=previous===null?new Map():dependencyLines(previous);
    for(const [taskId,required] of parsed.dependencies)
      if(required.some(id=>dropped.has(id))&&approved.get(taskId)!==required.join(','))codes.add('dependencies_invalid');
  }
  return [...codes];
}
// The missing-scope hint text a recorded rule-3 report may carry (persisted
// reports are matched by digest, so a reworded hint keeps its old form here).
const SCOPE_HINT='每个任务下写一行缩进子项，例如 - 范围: `src/a.js`, `test/a.test.js`（只有 N.bootstrap 脚手架里列不出文件的任务才写 - 范围: 串行）';
const SCOPE_HINTS=[SCOPE_HINT,'每个任务下写一行缩进子项，例如 - 范围: `src/a.js`, `test/a.test.js`；列不出文件的任务写 - 范围: 串行'];
export function matchesPrdDraftMechanics(draft,recorded,options={}){
  const want=digest(recorded);
  return PRD_SELF_CHECK_RULE_VERSIONS.some(rules=>{
    const report=checkPrdDraftMechanics(draft,{...options,rules});
    return SCOPE_HINTS.some(hint=>digest({...report,findings:report.findings.map(item=>
      item.code==='task_scope_missing'?{...item,reason:{...item.reason,expected:hint}}:item)})===want);
  });
}
// `scopes` ({directory: {exempt:[taskId...]}}) applies only rule 3's per-task scope
// check, to those features, on top of `rules`. Re-checks of a saved draft
// (correction, disposition, summary) pass it when the save recorded that the draft
// carried scopes (task-scope-record.mjs), so a correction cannot drop them while
// every other check stays on its old rule.
// `sessionTasks` ([directory...]) likewise applies only what rule 4 adds (tasks.md
// read as grammar 3, with the session-task checks) to the features whose save
// recorded rule 4, so a correction cannot move or add a `开发: 会话` mark unnoticed.
// `sessionEvidence` / `firstSessionEvidence` ([directory...]) do the same for rule 8's and
// rule 7's session-task evidence checks. `sessionEvidenceExempt` ({directory: {taskId: sha256}})
// names the session tasks an approval held unchanged (task-scope-record.mjs); a change passes the
// same map as `scopes[directory].evidence`.
// `contracts` ({directory: {grammar, exempt: {taskId: sha256}}}) does the same for the rule-9/10 contract
// check; `exempt` names the tasks an approval already held with the very same unresolved contract, and a
// change passes it as `scopes[directory].contracts`.
export function checkPrdDraftMechanics(draft,{change=false,previous=null,rules=1,scopes=null,sessionTasks=null,inapplicableAcceptance=null,
  sessionEvidence=null,firstSessionEvidence=null,sessionEvidenceExempt=null,contracts=null}={}){
  need(PRD_SELF_CHECK_RULE_VERSIONS.includes(rules),'prd_self_check_rules_invalid');
  for(const list of [sessionTasks,inapplicableAcceptance,sessionEvidence,firstSessionEvidence])
    need(list===null||Array.isArray(list)&&list.every(item=>typeof item==='string'),'prd_self_check_rules_invalid');
  need(sessionEvidenceExempt===null||plainObject(sessionEvidenceExempt)&&Object.values(sessionEvidenceExempt).every(validTaskDigests),
    'prd_self_check_rules_invalid');
  need(contracts===null||plainObject(contracts)&&Object.values(contracts).every(validContractCheck),'prd_self_check_rules_invalid');
  const findings=[],features=[];
  for(const feature of draft.features){
    const files=new Map(feature.documents.map(document=>[document.path,document.content]));
    const add=(code,reason=null)=>findings.push({feature:feature.directory,code,
      ...(code==='dependencies_invalid'?{reason:{field:`${feature.directory}/tasks.md`,
        expected:'One line per task; comma-separated prerequisites, e.g. - T-003 依赖 T-001, T-002'}}:{}),
      ...(reason?{reason}:{})});
    const parsed=parseFeatureTaskText(files.get('tasks.md'));
    const acIds=declaredAcceptanceIds(outsideFences(files.get('requirements.md')));
    if(acIds.size===0)add('acceptance_missing');
    let taskIds=new Set();
    if(parsed.error)add(parsed.error);
    else{
      taskIds=new Set(parsed.tasks.map(task=>task.id));
      // Dropped tasks stay in tasks.md as history; only the rest is executable work.
      if((rules===1?parsed.tasks:parsed.tasks.filter(task=>!task.dropped)).length>15)add('task_limit_exceeded');
      if(!change&&parsed.tasks.some(task=>task.completed||task.dropped))add('new_task_not_pending');
      if(!validDependencies(parsed.tasks,parsed.dependencies))add('dependencies_invalid');
    }
    if(rules!==1){
      const reported=new Set(findings.filter(item=>item.feature===feature.directory).map(item=>item.code));
      for(const code of strictFindings(files.get('tasks.md'),previous?.[feature.directory]??null,parsed))
        if(!reported.has(code))add(code);
    }
    const scope=scopes!==null&&Object.hasOwn(scopes,feature.directory)?scopes[feature.directory]:null;
    const grammar3=ruleReadsGrammar3(rules)||sessionTasks?.includes(feature.directory)===true;
    if((rules>=3||scope!==null)&&!parsed.error){
      // Rules 1-3 predate grammar 3: a `开发:` line there stays prose, as it was then.
      const scopes=parseTaskScopes(files.get('tasks.md'),{grammar:grammar3?TASK_GRAMMAR:2});
      const problems=scopes.errors.map(item=>`${item.taskId??'(无任务)'} 第 ${item.line} 行：${item.message}`);
      // 串行 is the scaffold generator's exit (a N.bootstrap feature), not an opt-out for business tasks.
      if(!BOOTSTRAP_FEATURE.test(feature.directory))for(const id of scopes.serial)problems.push(`${id}：范围: 串行 只用于脚手架功能（N.bootstrap），其余任务要列出文件`);
      if(problems.length)add('task_scope_invalid',{field:`${feature.directory}/tasks.md`,problems:problems.slice(0,10)});
      // Only tasks an approval already covered may stay without scope; the caller
      // derives them from the approval (task-scope-record.mjs), never from a draft.
      const known=new Set(scope?.exempt??[]);
      const missing=parsed.tasks.filter(task=>!task.dropped&&!scopes.tasks.has(task.id)&&!scopes.serial.has(task.id)&&!scopes.errors.some(item=>item.taskId===task.id)
        &&!known.has(task.id)).map(task=>task.id);
      if(missing.length)add('task_scope_missing',{field:`${feature.directory}/tasks.md`,tasks:missing,
        expected:SCOPE_HINT});
    }
    else if(grammar3&&!parsed.error){
      // A rule-4 re-check without the scope check still reports the 开发 line's own
      // grammar errors (bad value, repeated, not under a task), not the rest of rule 3.
      const problems=parseTaskScopes(files.get('tasks.md'),{grammar:TASK_GRAMMAR}).errors.filter(item=>item.developer)
        .map(item=>`${item.taskId??'(无任务)'} 第 ${item.line} 行：${item.message}`);
      if(problems.length)add('task_scope_invalid',{field:`${feature.directory}/tasks.md`,problems:problems.slice(0,10)});
    }
    if(grammar3&&!parsed.error)for(const item of sessionTaskFindings(feature.directory,files.get('tasks.md')))add(item.code,item.reason);
    const inFeature=list=>list?.includes(feature.directory)===true;
    if(grammar3&&!parsed.error&&(ruleChecksSessionEvidence(rules)||inFeature(sessionEvidence))){
      need(scope?.evidence===undefined||validTaskDigests(scope.evidence),'prd_self_check_rules_invalid');
      for(const item of sessionEvidenceFindings(feature.directory,files.get('tasks.md'),
        {approved:scope?.evidence??sessionEvidenceExempt?.[feature.directory]??{},
          requirements:files.get('requirements.md')??'',testCases:files.get('test-cases.json')}))add(item.code,item.reason);
    }else if(grammar3&&!parsed.error&&(ruleChecksFirstSessionEvidence(rules)||inFeature(firstSessionEvidence)))
      for(const item of firstSessionEvidenceFindings(feature.directory,files.get('tasks.md'),{exempt:scope?.exempt??[]}))add(item.code,item.reason);
    if(files.has('test-cases.json')){
      let cases;try{cases=JSON.parse(files.get('test-cases.json'));}catch{add('test_cases_invalid');}
      if(cases){
        if(validateTestCases(cases).length||cases.feature!==feature.name)add('test_cases_invalid');
        else{
          if(cases.cases.some(item=>item.taskIds.length===0||item.taskIds.some(id=>!taskIds.has(id))
            ||item.acIds.some(id=>!acIds.has(id))))add('test_reference_invalid');
          const covered=new Set(cases.cases.flatMap(item=>item.acIds));
          const inapplicable=ruleExemptsInapplicable(rules)||inapplicableAcceptance?.includes(feature.directory)===true
            ?inapplicableAcceptanceIds(files.get('requirements.md')):new Set();
          if([...acIds].some(id=>!covered.has(id)&&!inapplicable.has(id)))add('acceptance_test_coverage_missing');
        }
      }
    }
    const contract=contracts!==null&&Object.hasOwn(contracts,feature.directory)?contracts[feature.directory]:null;
    if((ruleChecksContract(rules)||contract!==null)&&!parsed.error
      // Broken cases are reported above; no contract can be built from them.
      &&!findings.some(item=>item.feature===feature.directory&&item.code==='test_cases_invalid')){
      const exempt=scope?.contracts??contract?.exempt??{};
      need(validTaskDigests(exempt),'prd_self_check_rules_invalid');
      for(const item of contractFindings(feature.directory,feature.documents,{grammar:contract?.grammar??(grammar3?TASK_GRAMMAR:2),exempt}))
        add(item.code,item.reason);
    }
    features.push({directory:feature.directory,tasks:taskIds.size,acceptanceCriteria:acIds.size});
  }
  return json({draftDigest:draft.draftDigest,status:findings.length?'failed':'mechanical_subset_passed',features,findings,
    pending:['task_boundary_and_existing_asset_overlap','acceptance_verifiability','user_case_semantics',
      'test_contract_applicability','brownfield_references_and_B2_B3_B5_if_applicable'],
    completeSelfCheck:false,independentReview:false,completionAuthorized:false});
}

// Grammar 3 mechanical check (task-scope.mjs sessionTaskProblem): only the explicit
// `开发: 会话` marks, never a guess at which task needs a session. Findings shaped like
// checkPrdDraftMechanics' own; empty under grammar 1/2, where the mark is prose, and for
// a tasks.md the parser already refuses (that finding is reported on its own).
export function sessionTaskFindings(directory,source,{grammar=TASK_GRAMMAR}={}){
  if(grammar!==TASK_GRAMMAR)return [];
  const parsed=parseFeatureTaskText(source,{grammar});
  if(parsed.error)return [];
  const problem=sessionTaskProblem(parsed.tasks,parseTaskScopes(source,{grammar}).sessions,parsed.dependencies);
  return problem?[{feature:directory,code:problem.code,reason:{field:`${directory}/tasks.md`,tasks:problem.tasks,
    ...(problem.dependents?{dependents:problem.dependents}:{}),expected:sessionTaskReason(problem)}}]:[];
}

// Rule 8: each `开发: 会话` task must declare, on a line of its own block (taskAcceptanceText), a
// `必跑检查:` command that runs a script file (runsScriptFile) and that cm-ai's strict contract
// (buildTaskAcceptanceContract over the same tasks, requirements and cases) enables and keeps as a
// required command. 运行/执行/必跑命令 lines and scripts declared only under a linked AC do not count:
// cm-ai may run those, but the task itself has to name its walkthrough check (review r1 B2, r3 B2).
// Existence probes, listings, inline code (`-e`/`-c`), syntax checks and test runners are not
// walkthrough checks (review r1 B3); what the script checks is left to review.
// `approved` ({taskId: sha256}) exempts only a task an approval already held as a session task and
// whose block is byte-for-byte unchanged (sessionTaskDigest; review r1 B4).
const SCRIPT_ENGINES=new Map([['sh',/\.sh$/],['bash',/\.sh$/],['node',/\.(?:mjs|cjs|js)$/],['python',/\.py$/],['python3',/\.py$/]]);
const relativeFile=value=>typeof value==='string'&&!value.startsWith('-')&&!value.startsWith('/')
  &&value.replace(/^\.\//,'').split('/').every(part=>part&&part!=='.'&&part!=='..');
// A `./` command must itself be a script file (review r1 #3: `./tools/node --check x.js` is a syntax check).
const SCRIPT_FILE=/\.(?:sh|mjs|cjs|js|py)$/;
export const runsScriptFile=argv=>/^\.\/[^\s]+$/.test(argv[0])&&relativeFile(argv[0])&&SCRIPT_FILE.test(argv[0])
  ||SCRIPT_ENGINES.has(argv[0])&&relativeFile(argv[1])&&SCRIPT_ENGINES.get(argv[0]).test(argv[1]);
export const SESSION_EVIDENCE_HINT='在会话任务自己下面写一行 - 必跑检查: `sh scripts/check-{功能}-walkthrough.sh`（也可 node/python3 执行脚本文件；脚本列入本任务或更早任务的范围）。'
  +'脚本核对走查文件里本任务的每个 AC 编号都有观察记录，且记录引用的截图或日志路径真实存在，缺一项就非零退出；'
  +'只写「运行:」或只在关联 AC 下写脚本都不算；`test -f`、`ls`、`grep`、`node -e`、`sh -c` 包装和 `--check` 语法检查也不算';
// The task's own block only: lines under its task line, not a separate 验证要求 section (review r1 #2).
function ownTaskBlock(source,taskId){
  const kept=[];let owner=null,ownerIndent=0;
  for(const {body,declaration} of taskLines(source,{grammar:TASK_GRAMMAR})){
    const indent=/^[ \t]*/.exec(body)[0].length;
    if(declaration){owner=declaration.id;ownerIndent=indent;}
    // A heading ends the block at any indent, as task-scope.mjs reads it (review r2 #1).
    else if(body.trim()&&owner!==null&&(indent<=ownerIndent||/^\s*#/.test(body)))owner=null;
    if(owner===taskId&&body.trim())kept.push(body);
  }
  return kept.join('\n');
}
// Both the block and what cm-ai reads for the task: moving a line between them is a change (review r1 #4).
export const sessionTaskDigest=(source,taskId)=>digest({block:ownTaskBlock(source,taskId),acceptance:taskAcceptanceText(source,taskId)});
const plainObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
// {taskId: sha256}, the per-feature shape of sessionEvidenceExempt.
export const validTaskDigests=value=>plainObject(value)
  &&Object.entries(value).every(([id,sha])=>/^T-[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)&&typeof sha==='string'&&/^[0-9a-f]{64}$/.test(sha));
// One feature's entry of `contracts`.
export const validContractCheck=value=>plainObject(value)&&Object.keys(value).length===2
  &&(value.grammar===2||value.grammar===TASK_GRAMMAR)&&validTaskDigests(value.exempt);
// The commands cm-ai itself takes from each unfenced `必跑检查:` line of the task's own block, read
// alone: a line cm-ai rejects (prose around the command, shell syntax) yields none, even when the same
// argv reaches the contract from a linked AC (review r1 #1).
function ownEvidenceCommands(source,taskId){
  const commands=[];
  for(const {body,fenced} of taskLines(ownTaskBlock(source,taskId),{grammar:TASK_GRAMMAR})){
    if(fenced||!/^必跑检查\s*[:：]/.test(body.trim().replace(/^(?:[-*+]|\d+[.)])\s+/,'')))continue;
    const line=buildAcceptanceContract({taskId,taskText:body.trim(),requirementsText:'',explicitOnly:true});
    if(line)commands.push(...line.requiredCommands);
  }
  return commands;
}
export function sessionEvidenceFindings(directory,source,{approved={},requirements='',testCases}={}){
  const parsed=parseFeatureTaskText(source,{grammar:TASK_GRAMMAR});
  if(parsed.error)return [];
  const missing=[];
  for(const taskId of parseTaskScopes(source,{grammar:TASK_GRAMMAR}).sessions){
    if(parsed.tasks.some(task=>task.id===taskId&&task.dropped))continue;
    if(Object.hasOwn(approved,taskId)&&approved[taskId]===sessionTaskDigest(source,taskId))continue;
    // A contract cm-ai could not build (e.g. unreadable test cases) enables no check here either.
    let contract=null;
    try{contract=buildTaskAcceptanceContract({texts:{'tasks.md':source,'requirements.md':requirements,
      ...(testCases===undefined?{}:{'test-cases.json':testCases})},taskId});}catch{contract=null;}
    const required=new Set((contract?.requiredCommands??[]).map(argv=>JSON.stringify(argv)));
    if(!ownEvidenceCommands(source,taskId).some(argv=>runsScriptFile(argv)&&required.has(JSON.stringify(argv))))missing.push(taskId);
  }
  return missing.length?[{feature:directory,code:'session_task_evidence_missing',
    reason:{field:`${directory}/tasks.md`,tasks:missing,expected:SESSION_EVIDENCE_HINT}}]:[];
}

// Rule 7 (40806f2, never released): verbatim, so its recorded sessions, scope records and reports
// recompute as that version computed them (review r2 blocker 2, r3 blocker 2).
const EXISTENCE_PROBES=new Set(['test','[','ls','stat']);
const existenceOnly=argv=>EXISTENCE_PROBES.has(argv[0])
  ||['sh','bash'].includes(argv[0])&&argv[1]==='-c'&&EXISTENCE_PROBES.has(argv[2]);
const FIRST_SESSION_EVIDENCE_HINT='在会话任务下写一行 - 必跑检查: `sh scripts/check-{功能}-walkthrough.sh`（脚本列入本任务或更早任务的范围）。'
  +'脚本核对走查文件里本任务的每个 AC 编号都有观察记录，且记录引用的截图或日志路径真实存在，缺一项就非零退出；'
  +'`test -f`、`ls` 这类只看走查文件在不在的命令不算';
function firstSessionEvidenceFindings(directory,source,{exempt=[]}={}){
  const parsed=parseFeatureTaskText(source,{grammar:TASK_GRAMMAR});
  if(parsed.error)return [];
  const known=new Set(exempt),missing=[];
  for(const taskId of parseTaskScopes(source,{grammar:TASK_GRAMMAR}).sessions){
    if(known.has(taskId)||parsed.tasks.some(task=>task.id===taskId&&task.dropped))continue;
    const commands=buildAcceptanceContract({taskId,taskText:taskAcceptanceText(source,taskId),requirementsText:''}).requiredCommands;
    if(!commands.some(argv=>!existenceOnly(argv)))missing.push(taskId);
  }
  return missing.length?[{feature:directory,code:'session_task_evidence_missing',
    reason:{field:`${directory}/tasks.md`,tasks:missing,expected:FIRST_SESSION_EVIDENCE_HINT}}]:[];
}
