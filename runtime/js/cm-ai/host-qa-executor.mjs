// N6 execution over already-authorized host capabilities. No model dispatch,
// browser installation, task writes, auto-fix or second completion authority.
import {SYMLINK_BASELINE_VERSION} from './symlink-material.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {loadConfig,resolveRole} from '../../../scripts/cm-workflow-config.mjs';
import {validateTestCases} from '../../../scripts/validate-test-cases.mjs';
import {inspectCmAiAdmission,inspectCmAiQaTaskContext,identifyApprovedBootstrapFeature} from './cm-ai-admission.mjs';
import {createHostCheck,reportHostCheckProgress} from './host-check.mjs';
import {specsPermissionArgs} from './codex-config.mjs';
import {resolveCodeProjects,codeProjectPaths} from './code-projects.mjs';
import {findCmAiQaDecision,readCmAiQaRunRound,reportFile,QA_REPORT_NOTE_SECTIONS} from './cm-ai-qa-log.mjs';
import {captureReviewBaseline} from './review-package.mjs';
import {writeCmAiQaStatus} from './cm-ai-run-finalizer.mjs';
import {digest,freeze,hex,id,json,need,shape,text,validCallTimeout,validIdentity} from './effect-contract.mjs';
import {isQaEnvironmentCarrier,QA_ENVIRONMENT_SCOPES} from './qa-environment.mjs';
import {isNativeCaseEvidence,isNativeIosEnvironment,nativeIosFresh,nativeIosInvocation,nativeIosObservation,
  nativeIosSpec,prepareNativeIos} from './native-ios-qa.mjs';
import {acceptanceCoverage,qaBlockedNeeds,composeQaReport} from './qa-plan-notes.mjs';
export const QA_DEVICE_UNVERIFIED_REASON='qa_device_unverified: 浏览器用例的宿主请求超时没有拿到应答，会话可能仍在操作设备（浏览器、模拟器或真机），'
  +'宿主无法核实设备已释放，本次 QA 停在这里，不再派发后面的浏览器用例。先确认该会话已停止、设备已空闲，'
  +'再用 --rerun-unknown-qa 重跑本轮（因宿主原因替代的轮次不占三轮预算）。';
import {readProcessStartTime} from './worker-process-identity.mjs';

// Q12: the whole-round deadline scales with the plan: every command may use the
// command timeout, every logic case one request window and every browser case
// two (its one evidence correction), plus a minute of margin. Never below the
// historical 30 minutes and never above a day. Not part of any fingerprint.
export function qaRoundDeadlineMs({timeoutMs,requestTimeoutMs=null,configuration=null}){
  const plan=configuration?.plan;
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<=0)return 1800000;
  if(!plan||!Array.isArray(plan.cases)||!Array.isArray(plan.commands)||!Array.isArray(plan.modes))return timeoutMs;
  const request=Number.isSafeInteger(requestTimeoutMs)&&requestTimeoutMs>0?requestTimeoutMs:timeoutMs;
  const commands=plan.modes.includes('commands')?plan.commands.length:0;
  const logic=plan.cases.filter(item=>item.kind==='logic').length,browser=plan.cases.filter(item=>item.kind==='browser').length;
  return Math.min(Math.max(timeoutMs,commands*timeoutMs+logic*request+browser*2*request+60000),24*3600000);
}

const writer=fileURLToPath(new URL('../../../scripts/cm-log-event.py',import.meta.url));
const order={ 'cm-default':['logic','commands','browser'],
  'java-backend':['commands','logic','browser'],'web-frontend':['commands','browser','logic'] };

function readPlan(configuration,selectCompleted=true,periodic=false,onCoverage=null) {
  const {codeProject,specsDir,feature,commands,nativeBrowserCommands=false,environment}=configuration;
  const admission=inspectCmAiAdmission({specsDir,codeProject});
  need(['ready','complete'].includes(admission.state),admission.reason??'qa_admission_required');
  const featureRoot=path.join(specsDir,feature);
  need(fs.realpathSync(featureRoot)===featureRoot&&fs.lstatSync(featureRoot).isDirectory(),'qa_feature_invalid');
  const config=loadConfig({projectRoot:codeProject});
  const source=path.join(specsDir,feature,'test-cases.json');let cases=[];
  // Admission validates approved references and containment; read only that
  // feature's original test contract, not executable instructions from cases.
  if(fs.existsSync(source)){
    const bytes=fs.readFileSync(source);need(bytes.length<=1024*1024,'limit_exceeded');
    const contract=json(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
    need(validateTestCases(contract).length===0&&contract.feature===feature.replace(/^\d+\./,''),'test_cases_invalid');
    cases=contract.cases;
  }
  const caseKinds=new Map(cases.map(item=>[item.id,item.kind]));
  const isBrowserCase=caseId=>caseKinds.get(caseId)==='browser';
  const nativeOutputs=new Set(),nativeCommandIds=[];
  for(const item of commands){
    for(const caseId of item.caseIds)
      need(caseKinds.get(caseId)==='logic'||nativeBrowserCommands&&isBrowserCase(caseId),'qa_command_mapping_invalid');
    if(item.caseIds.some(isBrowserCase)){
      const {base}=nativeIosSpec(item.command,item.codeProject??codeProject,environment.target);
      need(!Object.hasOwn(item,'reuseCheck')&&!nativeOutputs.has(base),'qa_native_command_invalid');
      nativeOutputs.add(base);nativeCommandIds.push(item.id);
    }
  }
  const context=selectCompleted?inspectCmAiQaTaskContext({specsDir,codeProject,feature}):{completed:[],pending:0,dropped:[]};
  const completed=new Set(context.completed.filter(task=>task.feature===feature).map(task=>task.id));
  // A case bound only to [DROPPED] tasks has no deliverable to verify (its AC is
  // deferred with the task), blocking or not: it is recorded, never planned.
  const dropped=new Set(context.dropped);
  const droppedOnly=item=>item.taskIds.length>0&&item.taskIds.every(taskId=>dropped.has(taskId));
  // Identified before the test-kind policy, so a command declared only for them is never scheduled.
  const droppedCases=cases.filter(droppedOnly).map(item=>({id:item.id,taskIds:item.taskIds}));
  const droppedIds=new Set(droppedCases.map(item=>item.id));
  const applicable=cases.filter(item=>!droppedIds.has(item.id)&&(item.blocking||config.policies.tests.includes(item.kind)));
  const deferred=context.pending===0?[]:applicable.map(item=>({id:item.id,
    taskIds:item.taskIds.filter(taskId=>!completed.has(taskId))})).filter(item=>item.taskIds.length>0);
  const deferredIds=new Set(deferred.map(item=>item.id));
  const ready=applicable.filter(item=>!deferredIds.has(item.id));
  // A periodic QA (feature-v1, five_tasks_without_qa alone) defers browser cases to
  // the feature-completion QA, unless that would leave it nothing to execute.
  const periodicDeferred=periodic&&context.pending>0?ready.filter(item=>item.kind==='browser').map(item=>({id:item.id})):[];
  let selected=ready.filter(item=>!periodicDeferred.some(other=>other.id===item.id));
  // A command declared only for such cases is not run for them either.
  const droppedCommands=commands.filter(item=>item.caseIds.length>0&&item.caseIds.every(caseId=>droppedIds.has(caseId)))
    .map(item=>({id:item.id,caseIds:item.caseIds}));
  const schedule=()=>{const wanted=new Set(selected.filter(item=>item.kind==='logic'||nativeBrowserCommands).map(item=>item.id));
    return commands.filter(item=>!droppedCommands.some(other=>other.id===item.id)&&((config.policies.tests.includes('commands')
      &&(context.pending===0||item.caseIds.length===0)&&!(item.caseIds.length&&item.caseIds.every(isBrowserCase)))
      ||item.caseIds.some(caseId=>wanted.has(caseId))));};
  let scheduled=schedule();
  if(periodicDeferred.length&&selected.length===0&&scheduled.length===0){periodicDeferred.length=0;selected=ready;scheduled=schedule();}
  const modes=order[config.project.workflow].filter(mode=>mode==='commands'
    ?scheduled.length>0||(config.policies.tests.includes('commands')&&(context.pending===0||commands.length===droppedCommands.length))
    :selected.some(item=>item.kind===mode));
  const noApplicableCases=context.pending>0&&selected.length===0&&scheduled.length===0;
  if(noApplicableCases)modes.splice(0,modes.length,'commands');
  // {coverage:true} (feature-v1 runs): each acceptance criterion and the cases bound to it,
  // handed to the report only. The plan itself never carries it, so it costs no limit.
  if(onCoverage&&selectCompleted)onCoverage(acceptanceCoverage({featureRoot,cases,
    selectedIds:new Set(selected.map(item=>item.id)),applicableIds:new Set(applicable.map(item=>item.id)),droppedIds}));
  return json({config,cases:selected,...(selectCompleted?{deferred_cases:deferred}:{}),commands:scheduled,modes,
    ...(nativeBrowserCommands?{nativeCommandIds}:{}),
    ...(noApplicableCases?{no_applicable_cases:true}:{}),...(droppedCases.length?{dropped_task_cases:droppedCases}:{}),
    ...(periodicDeferred.length?{periodic_deferred_cases:periodicDeferred}:{}),
    ...(droppedCommands.length?{dropped_task_commands:droppedCommands}:{})});
}

function logStep(configuration,binding,event,phase,data,detail) {
  const payload={node:'N6',feature:configuration.feature,task:binding.identity.taskId,
    attempt:binding.identity.attempt,repository_id:binding.identity.repositoryId,
    package_digest:binding.packageDigest,operation_id:binding.testRunId,...data};
  if(event==='test_run'){
    const decision=findCmAiQaDecision({specsDir:configuration.specsDir,feature:configuration.feature,
      identity:binding.identity,packageDigest:binding.packageDigest});
    need(decision?.status==='triggered','qa_not_triggered');
    payload.qa_decision_id=decision.decisionId;payload.attempt=binding.qaRound;
  }
  const result=spawnSync('python3',[writer,'--workflow','cm-ai','--event',event,'--phase',phase,
    '--runtime',configuration.runtime,'--project-root',configuration.codeProject,'--specs-dir',configuration.specsDir,
    '--run-id',binding.identity.runId,'--detail',detail,'--data-json',JSON.stringify(payload)],
  {env:{...process.env,CM_WORKFLOW_LOG_HOME:configuration.logHome},timeout:10000,maxBuffer:1024*1024});
  need(!result.error&&result.status===0&&result.signal===null,'qa_log_failed');
  const logged=JSON.parse(result.stdout.toString('utf8'));
  need(logged.run_id===binding.identity.runId&&logged.project_log===path.join(configuration.specsDir,'运行日志.jsonl'),'qa_log_failed');
  if(event==='test_run'&&phase.startsWith('case_'))writeCmAiQaStatus({specsDir:configuration.specsDir,
    feature:configuration.feature,identity:binding.identity,caseId:data.case_id,phase});
}

// Only one kind of slip is asked back: a PASS on the registered environment
// whose evidence files are unusable (outside {specs}/.reviews, missing or
// empty). A FAIL, a BLOCKED, another environment or a failed cleanup is never
// asked again: those stay as judged, and only an explicit recovery reruns them.
const correctionInstruction=directory=>'Only the evidence list of the previous PASS answer can be corrected. Evidence must be non-empty '
  +(directory?'files inside the evidenceDirectory of this request (created if missing)'
    :'files inside the .reviews directory of the specs root (for example the evidenceDirectory of this request, created if missing)')
  +'; copy the files you observed '
  +'there and answer again. Keep the verdict, environment and cleanup you actually observed; if you no longer stand by the '
  +'PASS, answer FAIL or BLOCKED.';
// Every other condition of the verdict must already hold, so the correction can
// only ever change the evidence: same environment, cleanup as the case requires.
function browserEvidenceFile(configuration,file,directory){
  const target=reportFile(configuration.specsDir,file);
  if(directory)need(isNativeCaseEvidence(directory,target),'qa_evidence_outside_case');
  return target;
}

function answerProblems(configuration,observed,environment,item,directory){
  if(observed.verdict!=='PASS'||observed.cleanup==='failed'||(item.cleanup.length>0&&observed.cleanup!=='completed')
    ||digest(observed.environment)!==digest(environment))return [];
  const problems=[];let files=null;
  try{files=evidence(observed.evidence);}catch{problems.push({code:'evidence_list_invalid'});}
  for(const file of files??[]){
    try{if(fs.statSync(browserEvidenceFile(configuration,file,directory)).size===0)problems.push({code:'evidence_empty',path:file});}
    catch{problems.push({code:'evidence_outside_reviews_or_missing',path:file});}
  }
  return problems;
}

// A QA command that declares reuseCheck takes the result of that task check
// instead of running again, only when the check ran the identical command on
// this reviewed package and passed. The entry hands over the package's checks
// after proving the code root still matches that package (runner
// qaCompletionChecks); anything else runs the command as before and says why.
function reusedTaskCheck(command,checks,packageDigest){
  if(!Object.hasOwn(command,'reuseCheck'))return {};
  if(checks===null)return {unavailable:'no_verified_task_checks'};
  const check=checks.find(item=>item?.id===command.reuseCheck);
  if(!check)return {unavailable:'check_not_in_package'};
  if(JSON.stringify(check.command)!==JSON.stringify(command.command))return {unavailable:'command_differs'};
  if(check.outcome!=='passed'||check.exitCode!==0)return {unavailable:'check_not_passed'};
  const evidence=`reused task check ${check.id} of reviewed package ${packageDigest.slice(0,12)}: ${String(check.evidence??'')}`.slice(0,500);
  return {observed:{outcome:'passed',exitCode:0,evidence}};
}

function nativeCommandEvidence(plan,item,results){
  const mappings=plan.commands.filter(command=>command.caseIds.includes(item.id));
  if(!item.blocking&&mappings.length===0)return null;
  const commands=mappings.map(({id,command})=>{
    const observed=results.get(id);
    return {id,command,outcome:observed?.outcome??'unavailable',exitCode:observed?.exitCode??null,...observed?.nativeCommand};
  });
  const problem=commands.length===0?'native_command_mapping_missing'
    :commands.some(result=>result.outcome==='failed')?'native_command_failed'
    :commands.some(result=>result.outcome!=='passed'||result.exitCode!==0)?'native_command_unavailable':null;
  return {commands,problem};
}

function evidence(raw) {
  const result=json(raw);need(Array.isArray(result)&&result.length>0&&result.length<=32,'qa_evidence_required');
  for(const item of result){text(item);need(item.length<=2000&&!item.includes('\0'),'qa_evidence_required');}
  return result;
}

// Cases (and commands declared only for them) bound only to [DROPPED] tasks:
// listed as NOT_APPLICABLE beside the rows, never counted as PASS/FAIL/BLOCKED.
const notApplicable=plan=>[
  ...(plan.dropped_task_cases??[]).map(item=>({...item,verdict:'NOT_APPLICABLE',reason:`bound only to dropped tasks: ${item.taskIds.join(', ')}`})),
  ...(plan.dropped_task_commands??[]).map(item=>({...item,kind:'commands',verdict:'NOT_APPLICABLE',
    reason:`declared only for cases bound only to dropped tasks: ${item.caseIds.join(', ')}`}))];

const coverageLine=list=>{const ids=status=>list.filter(item=>item.status===status).map(item=>item.id);
  return `Acceptance coverage at QA start: planned ${ids('planned').join(', ')||'none'}; later ${ids('later').join(', ')||'none'}; `
    +`not selected ${ids('not_selected').join(', ')||'none'}; dropped ${ids('dropped').join(', ')||'none'}; `
    +`no test case ${ids('no_case').join(', ')||'none'}\n\n`;};
function saveReport(configuration,binding,rows,summary,plan,notes=null) {
  const reviews=path.join(configuration.specsDir,'.reviews'),stat=fs.lstatSync(reviews);
  need(stat.isDirectory()&&!stat.isSymbolicLink()&&fs.realpathSync(reviews)===reviews,'qa_report_invalid');
  const target=path.join(reviews,`${binding.testRunId}-execution.md`);
  const head=`# CM QA execution report\n\nOverall: ${summary.result}\n\n`
    +'Counts are declared command checks plus selected cases, not framework test totals.\n'
    +'Static verdicts are retained separately; only observed command/browser evidence counts as PASS.\n\n'
    // Header prose, not a `## ` section: readReportCases parses every section as a row.
    +(plan.periodic_deferred_cases?`Periodic QA (five_tasks_without_qa only); browser cases deferred to feature completion: ${plan.periodic_deferred_cases.map(item=>item.id).join(', ')}\n\n`:'');
  const coverage=notes?.coverage??null,needs=notes?.needs?.length?notes.needs:null;
  const notesHead=(coverage?coverageLine(coverage):'')
    +(needs?`Blocked because:\n${needs.map(item=>`- ${item.detail} (${item.cases.join(', ')})`).join('\n')}\n\n`:'');
  const notesBody=(coverage?`## ${QA_REPORT_NOTE_SECTIONS.coverage}\n\n${JSON.stringify(coverage,null,2)}\n\n`:'')
    +(needs?`## ${QA_REPORT_NOTE_SECTIONS.needs}\n\n${JSON.stringify(needs,null,2)}\n\n`:'');
  const tail=`## deferred_cases\n\n${JSON.stringify(plan.deferred_cases,null,2)}\n\n`
    +(notApplicable(plan).length?`## not_applicable\n\n${JSON.stringify(notApplicable(plan),null,2)}\n\n`:'')
    +rows.map(row=>`## ${row.id}\n\n${JSON.stringify(row,null,2)}\n`).join('\n');
  const body=composeQaReport({head,notes:notesHead+notesBody,tail});
  need(body.length<=1024*1024,'limit_exceeded');
  const fd=fs.openSync(target,fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_WRONLY|fs.constants.O_NOFOLLOW,0o600);
  try{fs.writeFileSync(fd,body);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  return target;
}

// The injection is available only to the trusted in-process fixture harness.
// Workflow configuration data cannot choose the native executable or runner.
export function createHostQaExecutor(options,{nativeInvocation=nativeIosInvocation}={}) {
  const keys=['specsDir','codeProject','feature','runtime','requirements','commands','environment','timeoutMs','logHome'];
  shape(options,[...keys,...['logic','browser','specsRoot','codeProjects','bootstrap','nativeBrowserCommands'].filter(key=>Object.hasOwn(options,key))]);
  const {logic=null,browser=null,...raw}=options,configuration=json(raw);
  for(const capability of [logic,browser])need(capability===null||typeof capability==='function');
  for(const name of ['specsDir','codeProject','logHome'])need(path.isAbsolute(configuration[name]),'unsupported_path');
  for(const name of ['specsDir','codeProject'])need(fs.realpathSync(configuration[name])===configuration[name],'unsupported_path');
  const roots=configuration.codeProjects?resolveCodeProjects(configuration.codeProject,configuration.codeProjects):null;
  if(configuration.bootstrap){
    shape(configuration.bootstrap,['requirements','scope']);
    need(configuration.feature===identifyApprovedBootstrapFeature(configuration.specsDir),'bootstrap_task_required');
  }
  if(Object.hasOwn(configuration,'specsRoot')){
    need(configuration.specsRoot===configuration.specsDir,'execution_specs_mismatch');
    specsPermissionArgs({cwd:configuration.codeProject,specsRoot:configuration.specsRoot});
  }
  need(/^\d+\.[A-Za-z0-9._-]+$/.test(configuration.feature),'feature_invalid');
  need(['codex','claude'].includes(configuration.runtime));validCallTimeout(configuration.timeoutMs);
  const ids=new Set();need(Array.isArray(configuration.commands)&&configuration.commands.length<=32);
  for(const item of configuration.commands){
    shape(item,['id','command','caseIds',...(roots?['codeProject']:[]),...(Object.hasOwn(item,'reuseCheck')?['reuseCheck']:[])]);
    id(item.id);need(!ids.has(item.id));ids.add(item.id);
    if(roots)need(roots.includes(item.codeProject),'execution_root_mismatch');
    // Opt-in: name the task check with the same command; see reusedTaskCheck below.
    if(Object.hasOwn(item,'reuseCheck')){id(item.reuseCheck);need(!roots,'qa_check_reuse_invalid');}
    need(Array.isArray(item.caseIds)&&new Set(item.caseIds).size===item.caseIds.length);
    for(const caseId of item.caseIds)id(caseId);
    // Reuse the actual host checker validator, without running a command.
    createHostCheck({cwd:roots?item.codeProject:configuration.codeProject,commands:[{id:item.id,command:item.command}],timeoutMs:configuration.timeoutMs});
  }
  shape(configuration.environment,['kind','carrier','target','scope']);
  const environment=configuration.environment;
  need(QA_ENVIRONMENT_SCOPES.includes(environment.scope),'qa_environment_required');text(environment.target);
  need(isQaEnvironmentCarrier(environment.kind,environment.carrier),'qa_environment_required');
  if(Object.hasOwn(configuration,'nativeBrowserCommands')){
    need(configuration.nativeBrowserCommands===true&&isNativeIosEnvironment(environment),'qa_native_command_environment_invalid');
    // The protected sandbox has no simulator service and cannot write the device lock: refuse
    // before the task starts instead of blocking every case at the end.
    need(!Object.hasOwn(configuration,'specsRoot'),'qa_native_command_protected_unsupported');
  }
  const describe=plan=>{
    need(!plan.cases.some(item=>ids.has(item.id)),'qa_id_conflict');
    // One missing-command item keeps an empty invocation from passing as zero tests.
    const commandCount=plan.modes.includes('commands')?Math.max(1,plan.commands.length):0;
    const caseCount=Math.max(1,commandCount+plan.cases.length);
    const mode=plan.modes.length===1&&['commands','browser'].includes(plan.modes[0])?plan.modes[0]:'all';
    return json({mode,caseCount,configuration:{kind:'cm-host-qa-executor-v1',...configuration,plan,
      capabilities:{logic:logic!==null,browser:browser!==null}}});
  };
  // Preserve the historical configuration fingerprint across N5 and old-run
  // resume. Selection is invocation data, frozen by prepare at N6 instead.
  const initial=describe(readPlan(configuration,false));let prepared=null,periodic=false,coverage=false,acceptance=null;
  // {periodic:true}: the entry's feature-v1 periodic QA (see readPlan).
  // {coverage:true}: a feature-v1 run's acceptance coverage and blocked-needs notes.
  const prepare=(choice={})=>{shape(choice,['periodic','coverage'].filter(key=>Object.hasOwn(choice,key)));
    need([choice.periodic,choice.coverage].every(value=>value===undefined||value===true),'qa_plan_invalid');
    periodic=choice.periodic===true;coverage=choice.coverage===true;acceptance=null;
    prepared=describe(readPlan(configuration,true,periodic,coverage?value=>{acceptance=value;}:null));return freeze(prepared);};
  return Object.freeze({...initial,timeoutMs:configuration.timeoutMs,prepare,
    async run(rawBinding,signal){
      const {mode,caseCount,configuration:{plan}}=prepared??prepare();
      let {completionChecks=null,allowSymlinks=false,...binding}=json(rawBinding);
      shape(binding,['specsDir','codeProject','feature','identity','packageDigest','testRunId','mode','caseCount',
        ...(Object.hasOwn(binding,'qaRound')?['qaRound']:[])]);
      need(completionChecks===null||Array.isArray(completionChecks)&&completionChecks.length<=32,'qa_check_reuse_invalid');
      validIdentity(binding.identity);hex(binding.packageDigest);id(binding.testRunId);
      const qaRound=readCmAiQaRunRound({specsDir:binding.specsDir,feature:binding.feature,
        identity:binding.identity,packageDigest:binding.packageDigest,testRunId:binding.testRunId});
      need(!Object.hasOwn(binding,'qaRound')||binding.qaRound===qaRound,'qa_round_invalid');
      binding=json({...binding,qaRound});
      need(['specsDir','codeProject','feature'].every(key=>binding[key]===configuration[key])
        &&binding.mode===mode&&binding.caseCount===caseCount,'qa_execution_mismatch');
      const unchanged=()=>need(digest(readPlan(configuration,true,periodic))===digest(plan),'qa_plan_changed');
      const notCancelled=()=>need(!signal.aborted,'cancelled');notCancelled();unchanged();
      const snapshot=()=>captureReviewBaseline({root:configuration.codeProject,specsRoot:configuration.specsDir,
        identity:binding.identity,...(allowSymlinks===true?{version:SYMLINK_BASELINE_VERSION}:{}),scope:configuration.bootstrap?.scope??(configuration.requirements.length?configuration.requirements:['AGENTS.md']),requirements:configuration.requirements,
        ...(!configuration.bootstrap&&!configuration.requirements.length
          ?{specification:{specsRoot:configuration.specsDir,feature:configuration.feature}}:{}),
        ...(configuration.bootstrap?{bootstrapRequirements:configuration.bootstrap.requirements}:{}),
        ...(roots?{codeProjectPaths:codeProjectPaths(configuration.codeProject,resolveCodeProjects(configuration.codeProject,roots))}:{})});
      const before=snapshot(),rows=[],commandResults=new Map(),reasons=new Map();
      const nativeCommands=new Set(plan.nativeCommandIds??[]);
      const route=role=>{
        notCancelled();unchanged();
        const result=resolveRole(loadConfig({projectRoot:configuration.codeProject}),role,configuration.runtime);
        logStep(configuration,binding,'decision','route',{role,adapter:result.adapter,requested_model:result.model,
          source:result.source,purpose:'qa',route_state:result.route_state},`QA role: ${role}`);
        if(result.route_state==='declared-adapter')logStep(configuration,binding,'degrade','route',
          {role,route_state:result.route_state,outcome:'local_qa_only'},'Requested QA adapter unobserved; local evidence only');
        return result;
      };
      for(const stage of plan.modes){
        const routed=route(stage==='browser'?'browser_qa':'tester');
        if(stage==='commands'){
          const dropped=notApplicable(plan).map(item=>`${item.id}: ${item.reason}`);
          if(plan.no_applicable_cases)rows.push({id:'no-applicable-cases',kind:'commands',verdict:'BLOCKED',
            evidence:['all applicable cases are bound to unfinished tasks; deferred to feature completion',
              ...plan.deferred_cases.map(item=>`${item.id}: ${item.taskIds.join(', ')}`),...dropped]});
          else if(!plan.commands.length)rows.push({id:'commands-unavailable',kind:'commands',verdict:'BLOCKED',evidence:['No declared project test command',...dropped]});
          for(const command of plan.commands){
            notCancelled();
            const cwd=roots?command.codeProject:configuration.codeProject;
            const native=nativeCommands.has(command.id)
              ?prepareNativeIos(command.command,nativeIosSpec(command.command,cwd,environment.target),binding.testRunId):null;
            if(native&&!nativeIosFresh(native)){
              const observed={outcome:'unavailable',exitCode:null,evidence:'host check: native_output_unavailable',nativeCommand:native};
              commandResults.set(command.id,observed);
              rows.push({id:command.id,kind:'commands',verdict:'BLOCKED',exitCode:null,evidence:[observed.evidence],nativeCommand:native});
              continue;
            }
            const reuse=reusedTaskCheck(command,completionChecks,binding.packageDigest);
            if(reuse.observed){
              commandResults.set(command.id,reuse.observed);
              rows.push({id:command.id,kind:'commands',verdict:'PASS',exitCode:reuse.observed.exitCode,
                evidence:[reuse.observed.evidence],reusedCheck:command.reuseCheck});
              continue;
            }
            // Q13: the command's process group identity, so a cleanup_failed row can
            // later be released once the host proves that group gone.
            let spawned=null;
            const check=createHostCheck({cwd,commands:[{id:command.id,command:native?nativeInvocation(native):command.command}],
              timeoutMs:configuration.timeoutMs,specsRoot:configuration.specsRoot??null,onProgress:reportHostCheckProgress,
              onSpawn:({pid})=>{spawned={pid,process_start_time:readProcessStartTime(pid)};}});
            const failedCleanup=()=>({...resource,...(spawned?spawned:{})});
            const resource={resource_id:`qa-command-${digest({testRunId:binding.testRunId,command:command.id}).slice(0,48)}`,
              resource_kind:'qa_command'};
            logStep(configuration,binding,'resource','acquired',{...resource,cleanup_required:true},'QA command resource acquired');
            let observed;
            try{
              [observed]=await check({identity:binding.identity},{signal});
              const failed=observed.evidence==='host check: cleanup_failed';
              logStep(configuration,binding,'resource',failed?'cleanup_failed':'released',
                failed?failedCleanup():resource,'QA command resource finished');
            }catch(error){
              logStep(configuration,binding,'resource','cleanup_failed',failedCleanup(),'QA command cleanup not confirmed');throw error;
            }
            notCancelled();
            if(native)observed={...nativeIosObservation(native,observed),nativeCommand:native};
            commandResults.set(command.id,observed);
            rows.push({id:command.id,kind:'commands',verdict:observed.outcome==='passed'?'PASS':observed.outcome==='failed'?'FAIL':'BLOCKED',
              exitCode:observed.exitCode,evidence:[...(roots?[`cwd=${command.codeProject}`]:[]),observed.evidence],
              ...(native?{nativeCommand:native}:{}),
              ...(reuse.unavailable?{reuseUnavailable:reuse.unavailable}:{})});
          }
        }else for(const item of plan.cases.filter(candidate=>candidate.kind===stage)){
          notCancelled();
          // A browser case is told where inside {specs}/.reviews to put its evidence
          // files, the only place an answer's evidence is accepted from. Only a path:
          // the host creates nothing there, and reportFile still judges every file.
          const evidenceDirectory=stage==='browser'?path.join(configuration.specsDir,'.reviews','qa-evidence',binding.testRunId,item.id):null;
          const caseEvidenceDirectory=configuration.nativeBrowserCommands?evidenceDirectory:null;
          const native=stage==='browser'&&configuration.nativeBrowserCommands?nativeCommandEvidence(plan,item,commandResults):null;
          const request=freeze({...binding,case:item,route:routed,environment,...(roots?{codeProjects:roots}:{}),
            ...(evidenceDirectory?{evidenceDirectory}:{}),...(native?{nativeCommandEvidence:native.commands}:{})});
          if(stage==='logic'){
            let observed,hostRequestTimeout=false;
            try{observed=logic===null?{verdict:'INSUFFICIENT_EVIDENCE',evidence:['Logic host unavailable']}:json(await logic(request,signal));}
            catch(error){
              if(error.code!=='host_request_timeout')throw error;
              hostRequestTimeout=true;observed={verdict:'INSUFFICIENT_EVIDENCE',evidence:['host_request_timeout']};
            }
            notCancelled();shape(observed,['verdict','evidence']);
            need(['SUPPORTED','CONTRADICTED','INSUFFICIENT_EVIDENCE'].includes(observed.verdict),'qa_verdict_invalid');
            rows.push({id:item.id,kind:'logic',origin:item.origin,blocking:item.blocking,
              staticVerdict:observed.verdict,verdict:'BLOCKED',evidence:evidence(observed.evidence),
              ...(hostRequestTimeout?{hostRequestTimeout:true}:{})});
          }else{
            logStep(configuration,binding,'test_run','case_start',{case_id:item.id},'QA browser case started');
            let observed,hostRequestTimeout=false,answered=false;
            const needsConfirmation=item.expected.some(value=>value.includes('[需确认]'));
            if(browser===null||needsConfirmation||native?.problem)
              observed={verdict:'BLOCKED',evidence:[],environment,cleanup:'not_needed'};
            else try{observed=json(await browser(request,signal));answered=true;}
            catch(error){
              if(error.code!=='host_request_timeout')throw error;
              hostRequestTimeout=true;
              observed={verdict:'BLOCKED',evidence:['host_request_timeout'],environment,cleanup:'failed'};
            }
            const validAnswer=()=>{notCancelled();shape(observed,['verdict','evidence','environment','cleanup']);
              need(['PASS','FAIL','BLOCKED'].includes(observed.verdict),'qa_verdict_invalid');
              need(['completed','not_needed','failed'].includes(observed.cleanup),'qa_cleanup_required');};
            validAnswer();
            // One correction round inside the same case, before any verdict is
            // recorded, so a form slip does not spend a whole QA round as BLOCKED.
            let answerCorrection=null;
            const problems=answered?answerProblems(configuration,observed,environment,item,caseEvidenceDirectory):[];
            if(problems.length){
              // The first answer is kept: the correction may only replace its evidence.
              answerCorrection={problems,first:{verdict:observed.verdict,environment:observed.environment,cleanup:observed.cleanup}};
              try{observed=json(await browser(freeze({...request,correction:{problems,instruction:correctionInstruction(caseEvidenceDirectory)}}),signal));}
              catch(error){
                if(error.code!=='host_request_timeout')throw error;
                hostRequestTimeout=true;answered=false;
                observed={verdict:'BLOCKED',evidence:['host_request_timeout'],environment,cleanup:'failed'};
              }
              validAnswer();
            }
            // A corrected PASS must keep everything but its evidence; any other
            // change to the answer is not a correction and does not pass.
            const changedAnswer=answerCorrection!==null&&observed.verdict==='PASS'
              &&digest({environment:observed.environment,cleanup:observed.cleanup})
                !==digest({environment:answerCorrection.first.environment,cleanup:answerCorrection.first.cleanup});
            let evidenceProblem=changedAnswer?'qa_correction_changed_answer':null;
            if(observed.verdict!=='BLOCKED'&&evidenceProblem===null)try{
              for(const file of evidence(observed.evidence)){
                const target=browserEvidenceFile(configuration,file,caseEvidenceDirectory);
                need(fs.statSync(target).size>0,'qa_evidence_required');
              }
            }catch{evidenceProblem='qa_evidence_required';}
            const verdict=evidenceProblem!==null||digest(observed.environment)!==digest(environment)||observed.cleanup==='failed'
              ||(item.cleanup.length>0&&observed.cleanup!=='completed')?'BLOCKED':observed.verdict;
            // The session itself answered BLOCKED (for example: simulator
            // unreachable). Unlike [需确认] or a missing capability, a later
            // explicit rerun on the same code can change this outcome.
            rows.push({id:item.id,kind:'browser',origin:item.origin,blocking:item.blocking,verdict,
              evidence:observed.evidence,evidenceProblem,environment:observed.environment,cleanup:observed.cleanup,
              ...(native?{commandEvidence:native.commands.map(command=>command.id),nativeCommandProblem:native.problem}:{}),
              ...(hostRequestTimeout?{hostRequestTimeout:true}:{}),
              ...(answerCorrection?{answerCorrection}:{}),
              ...(answered&&observed.verdict==='BLOCKED'?{hostDeclaredBlocked:true}:{})});
            // The durable log row, appended now through the writer, is the record
            // that the session itself answered BLOCKED; the report only mirrors it.
            // Why the host itself judged this case BLOCKED (Q06/Q11 read it after a
            // call stopped as a whole); never for a session-declared or timed-out case.
            // A missing capability and an unresolved [需确认] come first: neither is a
            // host fault a rerun can fix, whatever the cleanup or evidence looked like.
            const blockedReason=verdict!=='BLOCKED'||answered&&observed.verdict==='BLOCKED'||hostRequestTimeout&&!answered?null
              :browser===null?'unavailable':needsConfirmation?'needs_confirmation':native?.problem?native.problem
              :evidenceProblem!==null?'evidence':digest(observed.environment)!==digest(environment)?'environment'
              :observed.cleanup==='failed'||(item.cleanup.length>0&&observed.cleanup!=='completed')?'cleanup':'unclassified';
            logStep(configuration,binding,'test_run',verdict==='BLOCKED'?'case_blocked':'case_complete',
              {case_id:item.id,result:verdict,...(answered&&observed.verdict==='BLOCKED'?{host_declared_blocked:true}:{}),
                ...(blockedReason?{blocked_reason:blockedReason}:{}),
                // The session's own verdict before any host downgrade: a FAIL the host
                // turned BLOCKED (evidence, environment, cleanup) is never a host fault.
                ...(answered?{answered_verdict:observed.verdict}:{}),
                // Whether this BLOCKED is a host request that timed out without an
                // answer; --rerun-unknown-qa reads it after a whole-call timeout.
                ...(verdict==='BLOCKED'?{host_request_timeout:hostRequestTimeout&&!answered}:{})},
              'QA browser case finished');
            // feature-v1: the executor's own reason, for the blocked-needs note only (never on the row).
            if(coverage&&blockedReason)reasons.set(item.id,blockedReason);
            // Q07: an unanswered browser request may leave the session driving the
            // device. Never dispatch the next browser case on top of it: stop this
            // call (no complete row), so the round waits for the operator to confirm
            // the device is free and rerun it with --rerun-unknown-qa.
            if(hostRequestTimeout&&!answered){
              const remaining=plan.cases.filter(candidate=>candidate.kind==='browser');
              if(remaining.indexOf(item)<remaining.length-1)throw Object.assign(new Error(QA_DEVICE_UNVERIFIED_REASON),
                {code:'qa_device_unverified',reason:QA_DEVICE_UNVERIFIED_REASON});
            }
          }
        }
      }
      notCancelled();unchanged();
      // A single declared command can supply runtime evidence for several logic
      // cases. The host declares that mapping; no additional tests are invented.
      for(const row of rows.filter(item=>item.kind==='logic')){
        const mappings=plan.commands.filter(item=>item.caseIds.includes(row.id));
        const observed=mappings.map(item=>commandResults.get(item.id));
        row.verdict=row.staticVerdict==='CONTRADICTED'?'FAIL':
          observed.some(item=>item?.outcome==='failed')?'FAIL':
          observed.length>0&&observed.every(item=>item?.outcome==='passed')?'PASS':'BLOCKED';
        row.commandEvidence=mappings.map(item=>item.id);
        const item=plan.cases.find(item=>item.id===row.id);
        // Record why a logic case is BLOCKED: an unresolved [需确认] expectation
        // stays BLOCKED on every round, while a mapped command that produced no
        // exit code is an environment outcome that an explicit rerun can change.
        const needsConfirmation=item.expected.some(value=>value.includes('[需确认]'));
        if(needsConfirmation){row.verdict='BLOCKED';row.needsConfirmation=true;}
        if(row.hostRequestTimeout)row.verdict='BLOCKED';
        if(row.verdict==='BLOCKED'&&row.staticVerdict==='SUPPORTED'&&!needsConfirmation
          &&observed.some(result=>result?.outcome==='unavailable'))row.commandUnavailable=true;
      }
      if(rows.length===0)rows.push({id:'qa-unavailable',kind:'commands',verdict:'BLOCKED',evidence:['No executable QA contract',
        ...notApplicable(plan).map(item=>`${item.id}: ${item.reason}`)]});
      const drift=digest(before.files)!==digest(snapshot().files);
      // Keep each row's own verdict: a later explicit rerun may only recover a row
      // that was PASS or a host-judged BLOCKED before the source changed, never a FAIL.
      if(drift)for(const row of rows){row.verdictBeforeSourceChange=row.verdict;row.verdict='BLOCKED';row.sourceChanged=true;}
      const passed=rows.filter(item=>item.verdict==='PASS').length,failed=rows.filter(item=>item.verdict==='FAIL').length,
        blocked=rows.filter(item=>item.verdict==='BLOCKED').length;
      need(passed+failed+blocked===caseCount,'qa_result_invalid');
      const summary={result:failed>0?'FAIL':blocked>0?'BLOCKED':'PASS',passed,failed,blocked};
      const report=saveReport(configuration,binding,rows,summary,plan,
        coverage?{coverage:acceptance,needs:qaBlockedNeeds(rows,environment,reasons)}:null);
      return json({...summary,report});
    }});
}
