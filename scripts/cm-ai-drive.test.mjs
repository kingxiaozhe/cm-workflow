import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {Readable,Writable} from 'node:stream';
import {fileURLToPath} from 'node:url';
import {buildManifest} from './cm-spec-manifest.mjs';
import {configFingerprint} from '../runtime/js/cm-ai/codex-config.mjs';
import {claudeReviewFingerprint} from '../runtime/js/cm-ai/worker-claude.mjs';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';
import {cmInitRuleTargets} from '../runtime/js/cm-init/draft-generation.mjs';
import {qaFixAnswerFor,projectDevelopAttempts,bootstrapReviewRecoveryPlanError,buildCmAiDriveRequest,buildCmAiDriveHostArgs} from './cm-ai-drive.mjs';
import {main as hostMain} from './cm-ai-host.mjs';
import {assertCheckCommandBatch,checkCommand} from './fixtures/check-command-log.mjs';

// This fixture exercises existing driver transitions with legacy answer files.
process.env.CM_AI_REVIEW_ACCOUNTING='off';

const DRIVER=fileURLToPath(new URL('./cm-ai-drive.mjs',import.meta.url));
const identity={repositoryId:'drive-fixture',runId:'drive-run',taskId:'T-001',attempt:1};
test('help prints the plan command without launching a host',()=>{
  const help=spawnSync(process.execPath,[DRIVER,'--help'],{encoding:'utf8'});
  assert.equal(help.status,0);assert.match(help.stdout,/--plan PLAN\.json <operation>/);
});
function fixture(t){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-ai-drive-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const specsDir=path.join(root,'specs5'),codeProject=path.join(root,'app'),feature='1.work';
  fs.mkdirSync(path.join(specsDir,feature),{recursive:true});fs.mkdirSync(codeProject);
  for(const name of ['requirements.md','design.md'])fs.writeFileSync(path.join(specsDir,feature,name),'# Fixture\n');
  fs.writeFileSync(path.join(specsDir,feature,'tasks.md'),'- [ ] T-001: fixture\n');
  fs.writeFileSync(path.join(specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:[feature],specFiles:buildManifest(specsDir)}));
  fs.writeFileSync(path.join(codeProject,'requirements.md'),'# Fixture\n');
  fs.writeFileSync(path.join(root,'run.json'),JSON.stringify({version:1,specsDir,codeProject,feature,identity,
    scope:['target.mjs'],requirements:['requirements.md']}));
  const answers=path.join(root,'answers');fs.mkdirSync(answers);
  const bin=path.join(root,'bin');fs.mkdirSync(bin);
  const write=(name,value)=>fs.writeFileSync(path.join(answers,name),JSON.stringify(value));
  // Isolated executable reviewers and matching synthetic preflights; no model service.
  for(const provider of ['codex','claude']){
    const executable=path.join(bin,provider);
    fs.copyFileSync(fileURLToPath(new URL(`./fixtures/${provider}-review-process.mjs`,import.meta.url)),executable);
    fs.chmodSync(executable,0o700);
    fs.writeFileSync(path.join(root,`${provider}-review.json`),JSON.stringify({model:'fixture',disabledSkills:[],preflight:{passed:true,
      provider,prompt_transport:'stdin',...(provider==='codex'?{cli_model:'fixture'}:{}),
      config_fingerprint:provider==='codex'?configFingerprint({cwd:codeProject,model:'fixture'}):claudeReviewFingerprint({cwd:codeProject,model:'fixture'})}}));
  }
  const plan=(extra={})=>{const file=path.join(root,`plan-${Math.random().toString(36).slice(2)}.json`);
    const value={config:'run.json',mode:'create',hostContext:'drive-host-a',
      permissions:[],answers:'answers',checks:[{id:'syntax',command:[process.execPath,'--check','target.mjs']}],...extra};
    if(!value.permissions.includes('--review-config'))value.permissions=[...value.permissions,'--review-config',`${value.runtime==='claude'||value.permissions.includes('--review-runtime')?'claude':'codex'}-review.json`];
    fs.writeFileSync(file,JSON.stringify(value));
    return file;};
  const drive=(file,operation,timeout=30000,env={})=>spawnSync(process.execPath,[DRIVER,'--plan',file,operation],
    {encoding:'utf8',timeout,env:{...process.env,PATH:bin+path.delimiter+process.env.PATH,CM_WORKFLOW_HOME:path.join(root,'home'),
      CM_WORKFLOW_LOG_HOME:path.join(root,'logs'),...env}});
  const store=path.join(specsDir,'.reviews','.execution',identity.runId,'state.json');
  return {root,codeProject,specsDir,answers,bin,write,plan,drive,store};
}
const develop={status:'succeeded',value:{outcome:'implemented',
  application:{status:'no_relevant_lesson',note:null},
  retrospective:{status:'no_new_lesson',candidates:[],reason:null}},
  edits:{'target.mjs':'target-content.mjs'}};
function prepared(f){f.write('develop.json',develop);fs.writeFileSync(path.join(f.answers,'target-content.mjs'),'export const value = 42;\n');}

test('single driver logs every command without arguments or output and keeps one batch across timeout groups',t=>{
  const f=fixture(t);prepared(f);
  const checks=[{id:'one',command:checkCommand,timeoutMs:5000},{id:'two',command:checkCommand,timeoutMs:6000}];
  const run=f.drive(f.plan({checks}),'start');
  assert.equal(run.status,0,run.stderr);
  assert.equal(JSON.parse(run.stdout).result.state,'awaiting_review');
  assertCheckCommandBatch(f.specsDir,{runId:identity.runId,feature:'1.work',task:identity.taskId,ids:['one','two']});
});

test('single driver checkConcurrency runs checks at once, keeps their timeouts and logs one batch in order',t=>{
  const f=fixture(t);prepared(f);
  // Each check waits for another's mark: they pass only when they really overlap.
  const dir=fs.mkdtempSync(path.join(f.root,'meet-'));
  const meet=(dir,mine,other)=>[process.execPath,'-e',`const fs=require('node:fs'),p=require('node:path');`
    +`fs.writeFileSync(p.join(${JSON.stringify(dir)},${JSON.stringify(mine)}),'x');const until=Date.now()+20000;`
    +`(function wait(){if(fs.existsSync(p.join(${JSON.stringify(dir)},${JSON.stringify(other)}))){console.log('met');return;}`
    +`if(Date.now()>until)process.exit(7);setTimeout(wait,20);})()`];
  const checks=[{id:'one',command:meet(dir,'a','b'),timeoutMs:30000},{id:'two',command:meet(dir,'b','c'),timeoutMs:31000},
    {id:'three',command:meet(dir,'c','a')}];
  const run=f.drive(f.plan({checks,checkConcurrency:3}),'start');
  assert.equal(run.status,0,run.stderr);
  assert.equal(JSON.parse(run.stdout).result.state,'awaiting_review');
  for(const id of ['one','two','three'])assert.match(run.stderr,new RegExp(`\\[drive check ${id} stdout\\] met`));
  assertCheckCommandBatch(f.specsDir,{runId:identity.runId,feature:'1.work',task:identity.taskId,ids:['one','two','three'],anyOrder:true});
});
test('single driver checkConcurrency logs only checks up to the cut, not the ones it stopped',t=>{
  const f=fixture(t);prepared(f);
  const checks=[{id:'fail',command:[process.execPath,'-e','process.exit(3)']},
    {id:'stopped',command:[process.execPath,'-e','setTimeout(()=>{},30000)']}];
  const run=f.drive(f.plan({checks,checkConcurrency:2}),'start');
  assert.match(run.stderr,/检查结束 stopped: cancelled/);
  const rows=fs.readFileSync(path.join(f.specsDir,'运行日志.jsonl'),'utf8').trim().split('\n').map(JSON.parse)
    .filter(row=>row.event==='check_command');
  assert.deepEqual(rows.map(row=>[row.check_id,row.outcome]),[['fail','failed']]);
});
for(const checkConcurrency of [0,9,'2'])
test(`single driver rejects checkConcurrency ${JSON.stringify(checkConcurrency)} before host launch`,t=>{
  const f=fixture(t);prepared(f);
  const run=f.drive(f.plan({checkConcurrency}),'advance');
  assert.equal(run.status,2);assert.match(run.stderr,/checkConcurrency/);assert.equal(fs.existsSync(f.store),false);
});

test('check log writer failure diagnoses the write and preserves passed checks and advancement to review',t=>{
  const f=fixture(t);prepared(f);
  const checks=[{id:'one',command:checkCommand},{id:'two',command:checkCommand}];
  const run=f.drive(f.plan({checks}),'start',30000,{CM_PYTHON_BIN:f.bin});
  assert.equal(run.status,0,run.stderr);
  for(const id of ['one','two'])assert(run.stderr.includes(`检查结束 ${id}: passed (exit 0)`));
  assert.match(run.stderr,/"diagnostic":"progress_projection_failed"/);
  assert.equal(JSON.parse(run.stdout).result.state,'awaiting_review');
  assert.doesNotMatch(fs.readFileSync(path.join(f.specsDir,'运行日志.jsonl'),'utf8'),/"event":"check_command"/);
});

test('single driver launch refreshes a legacy Claude diagnostic once at create and reads it at resume',async t=>{
  const f=fixture(t),review=path.join(f.root,'claude-review.json'),before=fs.readFileSync(review);
  const config=path.join(f.root,'run.json'),options={cwd:f.codeProject,model:'fixture',effort:undefined,reviewAccounting:1};
  let probes=0;
  const envBefore={CM_AI_REVIEW_ACCOUNTING:process.env.CM_AI_REVIEW_ACCOUNTING,CM_WORKFLOW_HOME:process.env.CM_WORKFLOW_HOME,
    CM_WORKFLOW_LOG_HOME:process.env.CM_WORKFLOW_LOG_HOME};
  t.after(()=>{for(const [key,value] of Object.entries(envBefore)){
    if(value===undefined)delete process.env[key];else process.env[key]=value;
  }});
  delete process.env.CM_AI_REVIEW_ACCOUNTING;
  process.env.CM_WORKFLOW_HOME=path.join(f.root,'home');
  process.env.CM_WORKFLOW_LOG_HOME=path.join(f.root,'logs');
  const launch=async mode=>{
    const messages=[];let diagnostic='';
    const args=buildCmAiDriveHostArgs({mode,runtime:'claude',hostContext:'drive-host-a'},['--review-config',review],config);
    const code=await hostMain(args,{
      input:Readable.from([]),
      output:new Writable({write(chunk,encoding,callback){messages.push(JSON.parse(chunk));callback();}}),
      error:{write(line){diagnostic+=line;}},
      claudeAccountingProbe:async actual=>{
        probes++;
        assert.deepEqual(actual,options);
        return {passed:true,provider:'claude',prompt_transport:'stdin',config_fingerprint:claudeReviewFingerprint(actual)};
      },
    });
    return {code,messages,diagnostic};
  };
  const created=await launch('create');
  assert.equal(created.code,0,created.diagnostic);
  assert.equal(created.messages[0].type,'host_ready');
  assert.match(created.diagnostic,/正在执行一次本地工具预检/);
  assert.equal(probes,1);
  assert.equal(JSON.parse(fs.readFileSync(f.store,'utf8')).records[0].payload.config.reviewAccounting,1);
  assert.deepEqual(fs.readFileSync(review),before);
  const resumed=await launch('resume');
  assert.equal(resumed.code,0,resumed.diagnostic);
  assert.equal(resumed.messages[0].type,'host_ready');
  assert.equal(probes,1);
  const directory=path.join(f.specsDir,'.reviews','review-accounting-preflight');
  const [cache]=fs.readdirSync(directory);
  fs.writeFileSync(path.join(directory,cache),'{}');
  const invalid=await launch('resume');
  assert.equal(invalid.code,1);
  assert.match(invalid.diagnostic,/tool_preflight_missing.*--review-model fixture --runtime claude/);
  assert.equal(probes,1);
  assert.deepEqual(fs.readFileSync(review),before);
});

function changesRequestedReview(f){
  const source=fs.readFileSync(fileURLToPath(new URL('./fixtures/codex-review-process.mjs',import.meta.url)),'utf8');
  const fake=source.replace("verdict:'approved'","verdict:'changes_requested'")
    .replace('findings:[]',"findings:[{id:'F1',severity:'P2',path:'target.mjs',message:'Revise the value',evidence:'Fixture finding'}]");
  const cli=path.join(f.bin,'codex');fs.writeFileSync(cli,fake,{mode:0o700});
  fs.writeFileSync(path.join(f.root,'review.json'),JSON.stringify({model:'fixture',preflight:{passed:true,
    cli_model:'fixture',prompt_transport:'stdin',config_fingerprint:configFingerprint({cwd:f.codeProject,model:'fixture'})}}));
  return ['--review-config','review.json'];
}
function reviewPending(f){
  prepared(f);const permissions=changesRequestedReview(f);
  const first=f.drive(f.plan({permissions:permissions.slice(0,2)}),'advance');assert.equal(first.status,0,first.stderr);
  return {permissions,packageDigest:JSON.parse(first.stdout).result.packageDigest};
}
test('direct advance holds at changes_requested before the missing second-round answer',t=>{
  const f=fixture(t),{permissions}=reviewPending(f),before=fs.readFileSync(f.store);
  assert.equal(JSON.parse(before).records.filter(row=>row.payload.type==='review-invocation-started').length,1);
  const run=f.drive(f.plan({mode:'resume',originalHostContext:'drive-host-a',permissions}),'advance');
  assert.equal(run.status,2,run.stderr);assert.match(run.stderr,/develop-a2\.json/);
  assert.deepEqual(fs.readFileSync(f.store),before);
});
test('retryable blocked state projects the same develop attempt',()=>{
  for(const code of ['developer_result_invalid','verification_precheck_failed','check_output_out_of_scope','develop_checks_not_passed'])
    assert.deepEqual(projectDevelopAttempts({state:'blocked',code,attempt:2},'advance',[]).attempts,[2]);
  assert.deepEqual(projectDevelopAttempts({state:'blocked',code:'checks_not_passed',attempt:2},'advance',[]).attempts,[]);
});

test('D1 real host retries a check-output-blocked develop with a fresh effect id',t=>{
  const f=fixture(t);prepared(f);
  const definition=JSON.parse(fs.readFileSync(path.join(f.root,'run.json'),'utf8'));
  definition.scope=['App/ContentView.swift'];fs.writeFileSync(path.join(f.root,'run.json'),JSON.stringify(definition));
  fs.writeFileSync(path.join(f.answers,'ContentView.swift'),'import SwiftUI\nstruct ContentView: View { var body: some View { Text("Ready") } }\n');
  f.write('develop.json',{...develop,edits:{'App/ContentView.swift':'ContentView.swift'}});
  const dirty=[{id:'build',command:[process.execPath,'-e',"require('node:fs').mkdirSync('build',{recursive:true});require('node:fs').writeFileSync('build/out.o','x')"]}];
  const first=f.drive(f.plan({runtime:'claude',checks:dirty}),'advance');assert.equal(first.status,0,first.stderr);
  assert.equal(JSON.parse(first.stdout).result.code,'check_output_out_of_scope');
  fs.rmSync(path.join(f.codeProject,'build'),{recursive:true});
  const clean=[{id:'build',command:[process.execPath,'-e','0']}];
  const second=f.drive(f.plan({mode:'resume',originalHostContext:'drive-host-a',runtime:'claude',checks:clean}),'advance');
  assert.equal(second.status,0,second.stderr);
  assert.equal(JSON.parse(second.stdout).result.state,'fixture_completed');
  assert.match(second.stderr,/应答 develop/);
  const intents=JSON.parse(fs.readFileSync(f.store)).records.filter(r=>r.payload.type==='effect-intent').map(r=>r.payload.effect.id);
  assert.deepEqual(intents.slice(0,2),['develop-1','develop-1-retry-1']);
  assert.equal(intents.filter(id=>id.startsWith('develop')).length,2);
  assert.match(fs.readFileSync(path.join(f.codeProject,'App','ContentView.swift'),'utf8'),/import SwiftUI/);
});

test('D1 per-check timeout lets a 61 second check finish under a 65 second limit',t=>{
  const f=fixture(t);prepared(f);changesRequestedReview(f);
  const checks=[{id:'slow',command:[process.execPath,'-e','setTimeout(()=>{},61000)'],timeoutMs:65000}];
  const run=f.drive(f.plan({checkTimeoutMs:1000,checks,permissions:['--review-config','review.json']}),'advance',80000);
  assert.equal(run.status,0,run.stderr);
  assert.equal(JSON.parse(run.stdout).result.state,'changes_requested');
});

for(const plan of [{checkTimeoutMs:0},{checks:[{id:'syntax',command:[process.execPath,'--check','target.mjs'],timeoutMs:3600001}]}])
test(`D1 single driver rejects invalid timeout before host launch ${Object.keys(plan)[0]}`,t=>{
  const f=fixture(t);prepared(f);
  const run=f.drive(f.plan(plan),'advance');
  assert.equal(run.status,2);assert.match(run.stderr,/[tT]imeoutMs/);assert.equal(fs.existsSync(f.store),false);
});
test('create direct review holds for an authored revision when only develop.json exists',t=>{
  const f=fixture(t);prepared(f);const permissions=changesRequestedReview(f);
  assert.equal(fs.existsSync(path.join(f.answers,'develop-a2.json')),false);
  const run=f.drive(f.plan({permissions}),'advance');assert.equal(run.status,0,run.stderr);
  assert.equal(JSON.parse(run.stdout).result.state,'changes_requested');
  assert.equal(JSON.parse(run.stdout).result.code,'revision_answer_required');
  const intents=JSON.parse(fs.readFileSync(f.store)).records.filter(row=>row.payload.type==='effect-intent');
  assert.equal(intents.filter(row=>row.payload.effect.kind==='develop').length,1);
});
test('advance applies develop-a2 content after changes_requested review',t=>{
  const f=fixture(t),{permissions}=reviewPending(f);
  fs.writeFileSync(path.join(f.answers,'target-a2.mjs'),'export const value = 43;\n');
  f.write('develop-a2.json',{...develop,edits:{'target.mjs':'target-a2.mjs'}});
  const run=f.drive(f.plan({mode:'resume',originalHostContext:'drive-host-a',permissions}),'advance');
  assert.equal(run.status,0,run.stderr);
  assert.equal(fs.readFileSync(path.join(f.codeProject,'target.mjs'),'utf8'),'export const value = 43;\n');
  assert.equal(JSON.parse(run.stdout).result.identity.attempt,2);
});
test('both first-round develop filenames are refused before launch',t=>{
  const f=fixture(t);prepared(f);f.write('develop-a1.json',develop);
  const run=f.drive(f.plan(),'advance');assert.equal(run.status,2,run.stderr);
  assert.match(run.stderr,/develop\.json.*develop-a1\.json/);assert.equal(fs.existsSync(f.store),false);
});
test('develop-a1 alone is accepted for a new run',t=>{
  const f=fixture(t);prepared(f);fs.renameSync(path.join(f.answers,'develop.json'),path.join(f.answers,'develop-a1.json'));
  const run=f.drive(f.plan(),'advance');assert.equal(run.status,0,run.stderr);
  assert.equal(fs.readFileSync(path.join(f.codeProject,'target.mjs'),'utf8'),'export const value = 42;\n');
});
test('malformed develop-a2 is rejected before review launch',t=>{
  const f=fixture(t),{permissions}=reviewPending(f),before=fs.readFileSync(f.store);
  f.write('develop-a2.json',{status:'succeeded',value:{outcome:'implemented'},edits:{}});
  const run=f.drive(f.plan({mode:'resume',originalHostContext:'drive-host-a',permissions}),'advance');
  assert.equal(run.status,2,run.stderr);assert.match(run.stderr,/答案格式错误/);
  assert.deepEqual(fs.readFileSync(f.store),before);
});
function qaFixture(f,kinds,caseIds=[]){
  const featureRoot=path.join(f.specsDir,'1.work');
  fs.writeFileSync(path.join(featureRoot,'requirements.md'),'- [AC-001]: fixture\n');
  const cases=kinds.map(({kind,expected,taskIds=['T-001']},index)=>({id:`TC-${String(index+1).padStart(3,'0')}`,origin:'user',kind,
    blocking:true,acIds:['AC-001'],taskIds,title:`${kind} fixture`,preconditions:[],
    steps:['Observe fixture'],expected:[expected],cleanup:[]}));
  fs.writeFileSync(path.join(featureRoot,'test-cases.json'),JSON.stringify({schemaVersion:'1.0',feature:'work',cases}));
  fs.writeFileSync(path.join(f.specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:['1.work'],
    specFiles:buildManifest(f.specsDir)}));
  fs.writeFileSync(path.join(f.root,'workflow.json'),JSON.stringify({documentationPaths:[],applicableAgentFiles:[],
    qa:{commands:[{id:'unit',command:[process.execPath,'--check','target.mjs'],caseIds}],
      environment:{kind:'web',carrier:'browser',target:'fixture-local',scope:'local'}}}));
  f.write('qa-assess.json',{confirmed:true});
  f.write('documentation-inspect.json',{status:'blocked',reason:'Fixture stops before documentation review'});
  return f.plan({permissions:['--workflow-config','workflow.json','--allow-qa',
    ...(kinds.some(item=>item.kind==='browser')?['--browser-qa','available']:[])]});
}

for(const mode of ['report','legacy-answer','off'])
test(`closeout real driver completes the original workflow with ${mode}`,t=>{
  const f=fixture(t);prepared(f);f.write('develop-a2.json',develop);
  const plan=JSON.parse(fs.readFileSync(qaFixture(f,[]),'utf8'));
  fs.unlinkSync(path.join(f.specsDir,'1.work','test-cases.json'));
  fs.writeFileSync(path.join(f.specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:['1.work'],specFiles:buildManifest(f.specsDir)}));
  const permissions=changesRequestedReview(f);
  fs.copyFileSync(fileURLToPath(new URL('./fixtures/codex-review-process.mjs',import.meta.url)),path.join(f.bin,'codex'));
  fs.chmodSync(path.join(f.bin,'codex'),0o700);
  if(mode==='off'){
    const p=path.join(f.root,'workflow.json'),workflow=JSON.parse(fs.readFileSync(p));
    workflow.knowledgeCloseout=false;fs.writeFileSync(p,JSON.stringify(workflow));
  }
  const closeout={version:1,items:['code','runtime','documentation','rules','memory','residue'].map(area=>({area,
    status:area==='memory'?'out_of_scope':'unverified',evidence:[],detail:'Controlled fixture; no semantic or account claim'}))};
  f.write('documentation-inspect.json',{status:'completed',reason:'Controlled required-document fixture',
    ...(mode==='report'?{closeout}:{})});
  plan.permissions=['--workflow-config','workflow.json','--allow-qa',...permissions];
  // A previous session's handoff is printed when this new run is created, never on resume.
  const handoff=path.join(f.specsDir,'.reviews','session-handoff.md');
  if(mode==='report'){fs.mkdirSync(path.dirname(handoff),{recursive:true});fs.writeFileSync(handoff,'# 交接摘要\n- previous-session-marker\n');}
  let result,last;
  for(let n=0;n<4;n++){
    const out=f.drive(f.plan({...plan,...(n?{mode:'resume',originalHostContext:'drive-host-a'}:{})}),'advance');
    assert.equal(out.status,0,out.stderr);result=JSON.parse(out.stdout).result;last=out;
    if(mode==='report')assert.equal(out.stderr.includes('previous-session-marker'),n===0,out.stderr);
    if(result.state==='run_done')break;
    assert.doesNotMatch(out.stderr,/会话边界：换新会话。/,'no verdict before run_done');
  }
  assert.equal(result.state,'run_done',JSON.stringify(result));
  // The real driver prints the session-boundary verdict itself at run_done.
  assert.match(last.stderr,/会话边界：换新会话。\n新会话里运行：无，1\.work 的任务已全部完成/);
  // The time bill read from the run's real log rows ends the same block.
  assert.match(last.stderr,/本运行收尾：.*\n耗时｜准备与读规则：无记录\n耗时｜写代码与跑检查：.*秒.*\n耗时｜审查与打回返工：.*审查调用返回 1 次/);
  // run_done writes this run's handoff over the previous one and names it in the verdict.
  assert.match(last.stderr,/交接摘要：\S*\/\.reviews\/session-handoff\.md（/);
  const written=fs.readFileSync(handoff,'utf8');
  assert.match(written,/工作流：cm-ai/);assert.match(written,/1\.work T-001：已到 run_done/);
  assert.match(written,/## 待做\n- 无/);assert.doesNotMatch(written,/previous-session-marker/);
  assert.equal(result.knowledgeCloseout.status,mode==='report'?'reported':mode==='off'?'disabled':'not_completed');
  if(mode==='report')assert.deepEqual(result.knowledgeCloseout.items,closeout.items);
  const state=JSON.parse(fs.readFileSync(f.store)),before=fs.readFileSync(path.join(f.codeProject,'target.mjs'));
  assert.deepEqual(state.records[0].payload.config.knowledgeCloseout,{version:1,enabled:mode!=='off'});
  assert.match(fs.readFileSync(path.join(f.specsDir,'1.work','tasks.md'),'utf8'),/- \[x\] T-001/);
  const again=f.drive(f.plan({...plan,mode:'resume',originalHostContext:'drive-host-a'}),'advance');
  assert.equal(again.status,0,again.stderr);assert.equal(JSON.parse(again.stdout).result.deduplicated,true);
  const after=JSON.parse(fs.readFileSync(f.store));
  assert.equal(after.records.filter(row=>row.payload.type==='review-invocation-started').length,1);
  assert.deepEqual(after.records,state.records);assert.deepEqual(fs.readFileSync(path.join(f.codeProject,'target.mjs')),before);
});

test('progress R1: single driver forwards quiet QA command boundaries',t=>{
  const f=fixture(t);prepared(f);f.write('develop-a2.json',develop);
  const plan=JSON.parse(fs.readFileSync(qaFixture(f,[]),'utf8'));
  fs.unlinkSync(path.join(f.specsDir,'1.work','test-cases.json'));
  fs.writeFileSync(path.join(f.specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:['1.work'],
    specFiles:buildManifest(f.specsDir)}));
  const permissions=changesRequestedReview(f);
  fs.copyFileSync(fileURLToPath(new URL('./fixtures/codex-review-process.mjs',import.meta.url)),path.join(f.bin,'codex'));
  fs.chmodSync(path.join(f.bin,'codex'),0o700);
  f.write('qa-assess.json',{confirmed:true});
  const workflowPath=path.join(f.root,'workflow.json'),workflow=JSON.parse(fs.readFileSync(workflowPath,'utf8'));
  workflow.qa.commands=[{id:'quiet-qa',command:[process.execPath,'-e','setTimeout(()=>process.exit(0),400)'],caseIds:[]}];
  fs.writeFileSync(workflowPath,JSON.stringify(workflow));
  plan.permissions=['--workflow-config','workflow.json','--allow-qa',...permissions];
  let result,stderr='';
  for(let n=0;n<4;n++){
    const out=f.drive(f.plan({...plan,...(n?{mode:'resume',originalHostContext:'drive-host-a'}:{})}),'advance');
    assert.equal(out.status,0,out.stderr);stderr+=out.stderr;result=JSON.parse(out.stdout).result;
    if(result.code==='documentation_sync_blocked')break;
  }
  assert.equal(result.code,'documentation_sync_blocked',JSON.stringify(result));
  assert.match(stderr,/开始检查.*quiet-qa/);assert.match(stderr,/检查结束.*quiet-qa.*passed/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.specsDir,'.cm-status.json'))).state,'qa_passed');
});

test('create and advance run authored edits and actual check, then resume with original context',t=>{
  const f=fixture(t);prepared(f);
  const first=f.drive(f.plan(),'advance');assert.equal(first.status,0,first.stderr);
  const result=JSON.parse(first.stdout).result;
  assert.equal(result.state,'fixture_completed');assert.equal(result.code,'qa_decision_required');
  assert.match(first.stderr,/应答 develop/);assert.match(first.stderr,/应答 check/);
  assert.equal(fs.readFileSync(path.join(f.codeProject,'target.mjs'),'utf8'),'export const value = 42;\n');
  assert(fs.existsSync(f.store));
  const resumed=f.drive(f.plan({mode:'resume',hostContext:'drive-host-b',originalHostContext:'drive-host-a'}),'advance');
  assert.equal(resumed.status,0,resumed.stderr);assert.equal(JSON.parse(resumed.stdout).result.code,'qa_decision_required');
});

test('driver resumes an interrupted develop and sends the bound abandon_effect request',t=>{
  const f=fixture(t);prepared(f);
  const first=f.drive(f.plan({checks:[{id:'stop-before-review',command:[process.execPath,'-e','process.exit(7)']}]}),'advance');assert.equal(first.status,0,first.stderr);
  const current=JSON.parse(fs.readFileSync(f.store,'utf8'));
  const index=current.records.findIndex(row=>row.payload.type==='effect-intent'
    &&row.payload.effect.kind==='develop');assert(index>=0);
  const {revision,...body}=current;body.records=current.records.slice(0,index+1);
  fs.writeFileSync(f.store,JSON.stringify({...body,revision:digest(body)})+'\n');
  fs.rmSync(path.join(f.codeProject,'target.mjs'));
  const plan=f.plan({mode:'resume',permissions:['--allow-abandon-effect'],
    reason:'Old host and its checks have exited'});
  const result=f.drive(plan,'abandon_effect');assert.equal(result.status,0,result.stderr);
  const response=JSON.parse(result.stdout).result;
  // V8: the run continues from develop_interrupted instead of being voided.
  assert.equal(response.state,'blocked');assert.equal(response.code,'develop_interrupted');
  assert.equal(response.pendingAction,'resume');
  const saved=JSON.parse(fs.readFileSync(f.store,'utf8'));
  assert.deepEqual(saved.records.slice(-2).map(row=>row.payload.type),['effect-intent','effect-interrupted']);
});
test('real host drives split-root bootstrap scaffold, then refuses rules without answer files before creating T-002 run',
  {skip:process.platform!=='darwin'},t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-ai-drive-bootstrap-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const specsDir=path.join(root,'specs5'),codeProject=path.join(root,'app'),feature='1.bootstrap';
  fs.mkdirSync(path.join(specsDir,feature),{recursive:true});fs.mkdirSync(codeProject);
  fs.writeFileSync(path.join(specsDir,feature,'requirements.md'),'# SwiftUI scaffold and rules\n');
  fs.writeFileSync(path.join(specsDir,feature,'design.md'),'# Split specs5 and app roots\n');
  fs.writeFileSync(path.join(specsDir,feature,'tasks.md'),'- [ ] T-001: 生成项目骨架 scaffold\n- [ ] T-002: 生成 AGENTS.md 和 .claude/ 规范（cm-init）\n');
  fs.writeFileSync(path.join(specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:[feature],specFiles:buildManifest(specsDir)}));
  const answers=path.join(root,'answers'),bin=path.join(root,'bin');fs.mkdirSync(answers);fs.mkdirSync(bin);
  fs.writeFileSync(path.join(answers,'app-content.mjs'),'export const app = true;\n');
  fs.writeFileSync(path.join(answers,'develop.json'),JSON.stringify({...develop,edits:{'app.mjs':'app-content.mjs'}}));
  const config=path.join(root,'run.json'),bootstrap=path.join(root,'bootstrap.json');
  const plan=path.join(root,'plan.json'),selection={versionControl:'local',modules:[],analysis:'SwiftUI iOS app'};
  const writeRun=(taskId,scope)=>fs.writeFileSync(config,JSON.stringify({version:1,specsDir,codeProject,feature,
    identity:{repositoryId:'app',runId:`bootstrap-${taskId}`,taskId,attempt:1},scope,requirements:[]}));
  const writePlan=(mode,permissions,extra={})=>fs.writeFileSync(plan,JSON.stringify({config:'run.json',mode,
    hostContext:'drive-bootstrap-host',runtime:'claude',permissions,answers:'answers',
    checks:[{id:'syntax',command:[process.execPath,'--check','app.mjs']}],...extra}));
  const env={...process.env,PATH:bin+path.delimiter+process.env.PATH,
    CM_WORKFLOW_HOME:path.join(root,'home'),CM_WORKFLOW_LOG_HOME:path.join(root,'logs')};
  const drive=operation=>spawnSync(process.execPath,[DRIVER,'--plan',plan,operation],{encoding:'utf8',timeout:30000,env});
  writeRun('T-001',['app.mjs']);fs.writeFileSync(bootstrap,JSON.stringify({selection:null}));
  const reviewCli=path.join(bin,'claude');
  fs.copyFileSync(fileURLToPath(new URL('./fixtures/claude-review-process.mjs',import.meta.url)),reviewCli);
  fs.chmodSync(reviewCli,0o700);
  const preview=spawnSync(process.execPath,[fileURLToPath(new URL('./cm-ai-host.mjs',import.meta.url)),
    'preflight','--config',config,'--review-model','fixture','--runtime','claude'],
  {encoding:'utf8',timeout:10000,env});
  assert.equal(preview.status,0,preview.stderr);
  fs.writeFileSync(path.join(root,'review.json'),preview.stdout);
  writePlan('create',['--bootstrap-config','bootstrap.json','--allow-bootstrap-write','--review-config','review.json']);
  const scaffold=drive('advance');assert.equal(scaffold.status,0,scaffold.stderr);
  const first=JSON.parse(scaffold.stdout).result;assert.equal(first.state,'fixture_completed');
  assert.equal(fs.readFileSync(path.join(codeProject,'app.mjs'),'utf8'),'export const app = true;\n');
  assert.match(fs.readFileSync(path.join(specsDir,feature,'tasks.md'),'utf8'),/\[x\] T-001/);
  writeRun('T-002',cmInitRuleTargets(selection,codeProject));
  fs.writeFileSync(bootstrap,JSON.stringify({selection}));
  writePlan('create',['--bootstrap-config','bootstrap.json','--allow-bootstrap-write']);
  const rules=drive('advance');assert.equal(rules.status,2,rules.stderr);
  assert.match(rules.stderr,/会反问 init_generate，但答案文件不存在: .*init-generate\.json/);
  assert.equal(fs.existsSync(path.join(specsDir,'.reviews','.execution','bootstrap-T-002')),false);
  assert.equal(fs.existsSync(path.join(codeProject,'.claude')),false);
});
test('driver requires resume, flag and one-line reason for abandon_effect before launch',t=>{
  const f=fixture(t);
  for(const plan of [
    {mode:'create',permissions:['--allow-abandon-effect'],reason:'host exited'},
    {mode:'resume',permissions:[],reason:'host exited'},
    {mode:'resume',permissions:['--allow-abandon-effect'],reason:'line one\nline two'},
    {mode:'resume',permissions:['--allow-abandon-effect'],reason:'x'.repeat(501)}]){
    const run=f.drive(f.plan(plan),'abandon_effect');assert.equal(run.status,2,run.stderr);
    assert.match(run.stderr,/abandon_effect 需要 resume/);
    assert.equal(fs.existsSync(f.store),false);
  }
});

test('bootstrap review recovery driver requires a bound resume and sends only the reason',t=>{
  const f=fixture(t);
  for(const plan of [
    {mode:'create',permissions:['--allow-bootstrap-review-recovery'],reason:'review package failed'},
    {mode:'resume',permissions:[],reason:'review package failed'},
    {mode:'resume',permissions:['--allow-bootstrap-review-recovery'],reason:'line one\nline two'}]){
    assert.match(bootstrapReviewRecoveryPlanError('bootstrap_review_recover',plan,plan.permissions),/需要 resume/);
    const run=f.drive(f.plan(plan),'bootstrap_review_recover');assert.equal(run.status,2,run.stderr);
    assert.equal(fs.existsSync(f.store),false);
  }
  const plan={mode:'resume',permissions:['--allow-bootstrap-review-recovery'],reason:'Checked bound files and handoff'};
  assert.equal(bootstrapReviewRecoveryPlanError('bootstrap_review_recover',plan,plan.permissions),null);
  assert.deepEqual(buildCmAiDriveRequest('bootstrap_review_recover',plan,{identity}),
    {version:1,identity,reason:plan.reason});
});

test('missing develop answer is refused before store creation',t=>{
  const f=fixture(t);const run=f.drive(f.plan(),'advance');
  assert.equal(run.status,2);assert.match(run.stderr,/develop\.json/);assert.equal(fs.existsSync(f.store),false);
});
test('single driver accepts input limit as a value before host launch',t=>{
  const f=fixture(t);
  const run=f.drive(f.plan({permissions:['--input-limit','1048576']}),'advance');
  assert.equal(run.status,2);assert.match(run.stderr,/develop\.json/);
  assert.doesNotMatch(run.stderr,/permissions 无效|--input-limit 文件不存在/);
  assert.equal(fs.existsSync(f.store),false);
});
test('out-of-scope develop edit is refused before host launch',t=>{
  const f=fixture(t);prepared(f);
  f.write('develop.json',{...develop,edits:{'outside.mjs':'target-content.mjs'}});
  const run=f.drive(f.plan(),'advance');
  assert.equal(run.status,2,run.stderr);
  assert.match(run.stderr,/develop\.json\.edits 越过批准 scope: outside\.mjs/);
  assert.equal(fs.existsSync(path.dirname(f.store)),false,'preflight must not create the run store');
});
test('unprotected advance without checks is refused before host launch',t=>{
  const f=fixture(t);prepared(f);
  const run=f.drive(f.plan({checks:undefined}),'advance');
  assert.equal(run.status,2,run.stderr);
  assert.match(run.stderr,/步骤会反问 check，但 PLAN\.checks 缺少真实命令列表/);
  assert.equal(fs.existsSync(path.dirname(f.store)),false,'preflight must not create the run store');
});
test('missing checks cannot be replaced with static check.json',t=>{
  const f=fixture(t);prepared(f);f.write('check.json',[{id:'syntax',outcome:'passed',exitCode:0}]);
  const run=f.drive(f.plan({checks:undefined}),'advance');
  assert.equal(run.status,2);assert.match(run.stderr,/PLAN\.checks/);assert.equal(fs.existsSync(f.store),false);
});
test('a static passed check cannot override a failed real command',t=>{
  const f=fixture(t);prepared(f);f.write('check.json',[{id:'syntax',outcome:'passed',exitCode:0}]);
  const run=f.drive(f.plan({checks:[{id:'actual',command:[process.execPath,'-e','process.exit(7)']}]}),'advance');
  assert.equal(run.status,0,run.stderr);
  const evidence=fs.readFileSync(f.store,'utf8');
  assert.match(evidence,/host check exited 7/);
  assert.doesNotMatch(evidence,/"outcome":"passed","exitCode":0/);
});
test('malformed develop answer is rejected before host launch',t=>{
  const f=fixture(t);prepared(f);f.write('develop.json',{status:'succeeded',value:{outcome:'implemented'},
    edits:{'target.mjs':'target-content.mjs'}});
  const run=f.drive(f.plan(),'advance');assert.equal(run.status,2);assert.match(run.stderr,/答案格式错误/);
  assert.equal(fs.existsSync(f.store),false);
});
test('verification_precheck static answer is refused without an execution runner',t=>{
  const f=fixture(t);prepared(f);f.write('verification-precheck.json',{items:[{requirement:'synthetic',satisfied:true,evidence:'claim'}]});
  const run=f.drive(f.plan({verificationPrecheck:true}),'advance');
  assert.equal(run.status,2);assert.match(run.stderr,/verification_precheck/);assert.equal(fs.existsSync(f.store),false);
});
test('mapped logic case is still refused because executor asks qa_logic',t=>{
  const f=fixture(t);prepared(f);
  const plan=qaFixture(f,[{kind:'logic',expected:'Unit check passes'},
    {kind:'browser',expected:'[需确认] Browser evidence'}],['TC-001']);
  const run=f.drive(plan,'advance');
  assert.equal(run.status,2,run.stderr);
  assert.match(run.stderr,/缺少真实执行 runner: qa_logic/);
  assert.doesNotMatch(run.stderr,/qa_browser/);
  assert.equal(fs.existsSync(f.store),false);
});
test('marked browser case launches without qa_browser runner',t=>{
  const f=fixture(t);prepared(f);
  const run=f.drive(qaFixture(f,[{kind:'browser',expected:'[需确认] Browser evidence'}]),'advance');
  assert.doesNotMatch(run.stderr,/缺少真实执行 runner/);
  assert(fs.existsSync(f.store),run.stderr);
});
test('uncovered logic case is refused before launch without qa_logic runner',t=>{
  const f=fixture(t);prepared(f);
  const run=f.drive(qaFixture(f,[{kind:'logic',expected:'Unit check passes'}]),'advance');
  assert.equal(run.status,2,run.stderr);assert.match(run.stderr,/缺少真实执行 runner: qa_logic/);
  assert.equal(fs.existsSync(f.store),false);
});
test('unmarked browser case is refused before launch without qa_browser runner',t=>{
  const f=fixture(t);prepared(f);
  const run=f.drive(qaFixture(f,[{kind:'browser',expected:'Browser evidence'}]),'advance');
  assert.equal(run.status,2,run.stderr);assert.match(run.stderr,/缺少真实执行 runner: qa_browser/);
  assert.equal(fs.existsSync(f.store),false);
});
test('cases bound to another unfinished task do not require QA runners yet',t=>{
  const f=fixture(t);prepared(f);
  fs.writeFileSync(path.join(f.specsDir,'1.work','tasks.md'),'- [ ] T-001: current\n- [ ] T-002: future\n');
  const run=f.drive(qaFixture(f,[{kind:'logic',expected:'Future logic',taskIds:['T-002']},
    {kind:'browser',expected:'Future browser',taskIds:['T-002']}]),'advance');
  assert.doesNotMatch(run.stderr,/缺少真实执行 runner/);
  assert(fs.existsSync(f.store),run.stderr);
});
test('cases bound only to a dropped task never require QA runners',t=>{
  const f=fixture(t);prepared(f);
  fs.writeFileSync(path.join(f.specsDir,'1.work','tasks.md'),'- [ ] T-001: current\n- [ ] ~~T-002: column~~ `[DROPPED v2: 暂缓]`\n');
  const run=f.drive(qaFixture(f,[{kind:'logic',expected:'Dropped logic',taskIds:['T-002']},
    {kind:'browser',expected:'Dropped browser',taskIds:['T-002']}]),'advance');
  assert.doesNotMatch(run.stderr,/缺少真实执行 runner/);
  assert(fs.existsSync(f.store),run.stderr);
});
test('protected conversation still requires the authored develop answer',t=>{
  const f=fixture(t);fs.writeFileSync(path.join(f.root,'protection.json'),JSON.stringify({checkCommands:[
    {id:'syntax',command:[process.execPath,'--check','target.mjs']}],timeoutMs:60000}));
  const run=f.drive(f.plan({checks:undefined,
    permissions:['--protected-conversation-config','protection.json']}),'advance');
  assert.equal(run.status,2);assert.match(run.stderr,/develop\.json/);assert.equal(fs.existsSync(f.store),false);
});
test('same-session resume may omit originalHostContext and cross-session omission fails exact fingerprint',t=>{
  const f=fixture(t);prepared(f);
  assert.equal(f.drive(f.plan(),'advance').status,0);
  const before=fs.readFileSync(f.store);
  const same=f.drive(f.plan({mode:'resume',answers:undefined,checks:undefined}),'status');
  assert.equal(same.status,0,same.stderr);
  assert.equal(JSON.parse(same.stdout).result.state,'fixture_completed');
  const cross=f.drive(f.plan({mode:'resume',hostContext:'drive-host-b',answers:undefined,checks:undefined}),'status');
  assert.equal(cross.status,71,cross.stderr);assert.match(cross.stderr,/host_exited/);assert.match(cross.stderr,/fingerprint_mismatch/);
  assert.deepEqual(fs.readFileSync(f.store),before);
});
test('supersession flags reach create and incomplete or resume pairs stop before host launch',t=>{
  const f=fixture(t);prepared(f);
  const both=['--supersede-reviewed-evidence','--supersede-reason','operator restart'];
  const create=f.drive(f.plan({permissions:both}),'advance');
  assert.equal(create.status,71,create.stderr);assert.match(create.stderr,/host_exited/);
  assert.match(create.stderr,/supersede_unavailable/);
  const accepted=f.drive(f.plan({permissions:[...both,'--accept-superseded-code-drift']}),'advance');
  assert.equal(accepted.status,71,accepted.stderr);assert.match(accepted.stderr,/host_exited/);
  assert.match(accepted.stderr,/supersede_unavailable/);
  for(const permissions of [['--supersede-reviewed-evidence'],['--supersede-reason','operator restart']]){
    const refused=f.drive(f.plan({permissions}),'advance');
    assert.equal(refused.status,2,refused.stderr);
    assert.match(refused.stderr,/supersede-reviewed-evidence.*supersede-reason/);
  }
  const orphan=f.drive(f.plan({permissions:['--accept-superseded-code-drift']}),'advance');
  assert.equal(orphan.status,2,orphan.stderr);
  assert.match(orphan.stderr,/accept-superseded-code-drift.*supersede-reviewed-evidence/);
  const resumed=f.drive(f.plan({mode:'resume',originalHostContext:'drive-host-a',permissions:both}),'status');
  assert.equal(resumed.status,2,resumed.stderr);
  assert.match(resumed.stderr,/supersede.*create/);
});
test('status reads the existing run without answer files or checks',t=>{
  const f=fixture(t);prepared(f);assert.equal(f.drive(f.plan(),'advance').status,0);
  const before=fs.readFileSync(f.store);
  const status=f.drive(f.plan({mode:'resume',originalHostContext:'drive-host-a',answers:undefined,checks:undefined}),'status');
  assert.equal(status.status,0,status.stderr);assert.equal(JSON.parse(status.stdout).result.state,'fixture_completed');
  assert.deepEqual(fs.readFileSync(f.store),before);
});
test('explicit allow-development permission reaches the host once',t=>{
  const f=fixture(t);prepared(f);
  const run=f.drive(f.plan({permissions:['--allow-development']}),'advance');
  assert.equal(run.status,0,run.stderr);assert.equal(JSON.parse(run.stdout).result.code,'qa_decision_required');
});
test('QA-fix child operation forwards its binding and returns parent gate result',t=>{
  const f=fixture(t);prepared(f);changesRequestedReview(f);assert.equal(f.drive(f.plan({permissions:['--review-config','review.json']}),'advance').status,0);
  const binding={feature:'1.work',identity:{...identity,attempt:2},packageDigest:'a'.repeat(64),testRunId:'qa-child'};
  fs.writeFileSync(path.join(f.root,'fix-owner.json'),JSON.stringify({specsRoot:f.specsDir,identity:{...identity,runId:'fix-run'},
    configuration:{hostContextId:'drive-host-a',reproduction:{cwd:f.codeProject},qaSource:binding}}));
  const attempt=f.drive(f.plan({mode:'resume',originalHostContext:'drive-host-a',
    permissions:['--qa-fix-owner-config','fix-owner.json'],packageDigest:'a'.repeat(64),testRunId:'qa-child'}),'fix_status');
  assert.equal(attempt.status,1,attempt.stderr);
  assert.match(attempt.stderr,/qa_fix_parent_not_completed/);
});
test('QA-fix child action requires its own answer before any host request',t=>{
  const f=fixture(t);prepared(f);changesRequestedReview(f);assert.equal(f.drive(f.plan({permissions:['--review-config','review.json']}),'advance').status,0);
  const binding={feature:'1.work',identity:{...identity,attempt:2},packageDigest:'a'.repeat(64),testRunId:'qa-child'};
  fs.writeFileSync(path.join(f.root,'fix-owner.json'),JSON.stringify({specsRoot:f.specsDir,identity:{...identity,runId:'fix-run'},
    configuration:{hostContextId:'drive-host-a',reproduction:{cwd:f.codeProject},qaSource:binding}}));
  const options={mode:'resume',originalHostContext:'drive-host-a',packageDigest:'a'.repeat(64),
    testRunId:'qa-child',fixOperation:'red_test',permissions:['--qa-fix-owner-config','fix-owner.json','--allow-qa-fix-start']};
  const missing=f.drive(f.plan(options),'fix_action');assert.equal(missing.status,2);
  assert.match(missing.stderr,/learning\.json/);
  f.write('learning.json',{status:'no_relevant_lesson',summary:'No applicable project lesson'});
  const sent=f.drive(f.plan(options),'fix_action');assert.equal(sent.status,1,sent.stderr);
  assert.match(sent.stderr,/qa_fix_parent_not_completed/);
  const learning={status:'no_relevant_lesson',summary:'No applicable project lesson'};
  assert.deepEqual(qaFixAnswerFor({kind:'fix_learning',payload:{contextDigest:'binding'}},{fix_learning:learning},f.answers),
    {contextDigest:'binding',...learning});
  fs.writeFileSync(path.join(f.answers,'repair.txt'),'export const value = 43;\n');
  assert.deepEqual(qaFixAnswerFor({kind:'fix_repair',payload:{expected:{'target.mjs':'old-hash'}}},
    {fix_repair:{'target.mjs':'repair.txt'}},f.answers),
  {outcome:'repaired',edits:[{path:'target.mjs',beforeSha256:'old-hash',content:'export const value = 43;\n'}]});
});
test('Q23 QA-fix recovery fixOperations need their parent flag and fields before any host request',t=>{
  const f=fixture(t);prepared(f);changesRequestedReview(f);assert.equal(f.drive(f.plan({permissions:['--review-config','review.json']}),'advance').status,0);
  const binding={feature:'1.work',identity:{...identity,attempt:2},packageDigest:'a'.repeat(64),testRunId:'qa-child'};
  fs.writeFileSync(path.join(f.root,'fix-owner.json'),JSON.stringify({specsRoot:f.specsDir,identity:{...identity,runId:'fix-run'},
    configuration:{hostContextId:'drive-host-a',reproduction:{cwd:f.codeProject},qaSource:binding}}));
  const base={mode:'resume',originalHostContext:'drive-host-a',packageDigest:'a'.repeat(64),testRunId:'qa-child',
    permissions:['--qa-fix-owner-config','fix-owner.json','--allow-qa-fix-start']};
  const run=(extra,flags=[])=>f.drive(f.plan({...base,...extra,permissions:[...base.permissions,...flags]}),'fix_action');
  let result=run({fixOperation:'rediagnose',reason:'审查要求补证'});
  assert.equal(result.status,2);assert.match(result.stderr,/--allow-qa-fix-rediagnosis/);
  result=run({fixOperation:'rediagnose',reason:'审查要求补证'},['--allow-qa-fix-rediagnosis']);
  assert.equal(result.status,2);assert.match(result.stderr,/learning\.json/);
  f.write('learning.json',{status:'no_relevant_lesson',summary:'No applicable project lesson'});
  f.write('diagnosis.json',{status:'diagnosed',rootCause:'first',affectedPaths:['a.mjs'],affectedModules:['a'],plan:'p',crossLayer:false});
  result=run({fixOperation:'rediagnose',reason:'审查要求补证'},['--allow-qa-fix-rediagnosis']);
  assert.equal(result.status,2);assert.match(result.stderr,/diagnosis-rediagnosis\.json/);
  result=run({fixOperation:'rerun_blocked_step'},['--allow-qa-fix-rerun-blocked-step']);
  assert.equal(result.status,2);assert.match(result.stderr,/reason/);
  result=run({fixOperation:'recover_final_review',reason:'旧审查已停',invocationId:'final-1',reviewPackageDigest:'b'.repeat(64)},
    ['--allow-qa-fix-final-review-recovery']);
  assert.equal(result.status,2);assert.match(result.stderr,/previousInvocationStopped/);
  result=run({fixOperation:'recover_final_review',reason:'旧审查已停',invocationId:'final-1',reviewPackageDigest:'b'.repeat(64),
    previousInvocationStopped:true},['--allow-qa-fix-final-review-recovery','--qa-fix-final-review-recovery-invocation','final-1']);
  assert.equal(result.status,1,result.stderr);assert.match(result.stderr,/qa_fix_parent_not_completed/);
});
test('QA-fix answer travels through the shared JSONL core',t=>{
  const f=fixture(t),host=path.join(f.root,'child-host.mjs'),wrapper=path.join(f.root,'child-drive.mjs');
  fs.writeFileSync(host,`process.stdout.write(JSON.stringify({type:'host_ready',sessionId:'child'})+'\\n');
let text='';process.stdin.on('data',chunk=>{text+=chunk;let at;while((at=text.indexOf('\\n'))>=0){
 const line=text.slice(0,at);text=text.slice(at+1);if(!line)continue;const row=JSON.parse(line);
 if(row.operation==='fix_action')process.stdout.write(JSON.stringify({type:'host_request',sessionId:'child',
  callId:'learning-call',requestDigest:'digest',kind:'fix_learning',payload:{contextDigest:'context'}})+'\\n');
 if(row.type==='host_result')process.stdout.write(JSON.stringify({requestId:'drive',result:{stage:'child_answered',answer:row.result}})+'\\n');
}});`);
  fs.writeFileSync(wrapper,`import {driveHost} from ${JSON.stringify(new URL('../runtime/js/cm-ai/drive-core.mjs',import.meta.url).href)};
import {qaFixAnswerFor} from ${JSON.stringify(new URL('./cm-ai-drive.mjs',import.meta.url).href)};
const answers={fix_learning:{status:'no_relevant_lesson',summary:'No applicable lesson'}};
driveHost({host:${JSON.stringify(host)},args:[],cwd:${JSON.stringify(f.root)},operation:'fix_action',answers,
  answerFor:(row,value)=>qaFixAnswerFor(row,value,${JSON.stringify(f.answers)})});`);
  const run=spawnSync(process.execPath,[wrapper],{encoding:'utf8',timeout:5000});
  assert.equal(run.status,0,run.stderr);assert.match(run.stderr,/应答 fix_learning/);
  assert.deepEqual(JSON.parse(run.stdout).result.answer,
    {contextDigest:'context',status:'no_relevant_lesson',summary:'No applicable lesson'});
});

test('new policy real driver reuses only declared checks and frozen resume keeps the policy',t=>{
  const f=fixture(t);prepared(f);
  const command=[process.execPath,'-e',"require('node:fs').appendFileSync("+JSON.stringify(path.join(f.root,'execution-count'))+",'x');console.log('tests 1\\npass 1')"];
  const checks=[{id:'tests',command},{id:'ui',command,sameExecutionAs:'tests'}];
  const plan=f.plan({permissions:['--execution-optimizations'],checks});
  const first=f.drive(plan,'advance');assert.equal(first.status,0,first.stderr);assert.equal(JSON.parse(first.stdout).result.state,'fixture_completed',first.stdout+first.stderr);
  // One shared physical run during development; the new run completes on the reviewed checks.
  assert.equal(fs.readFileSync(path.join(f.root,'execution-count'),'utf8'),'x');
  const before=fs.readFileSync(f.store),snapshot=JSON.parse(before);assert.equal(snapshot.records[0].payload.config.executionPolicy.checkReuse,'declared-adjacent-v1');
  assert.equal(snapshot.records[0].payload.config.completionCheckReuse,'reviewed-unchanged-v1');
  assert.equal(snapshot.records[0].payload.config.qaCadence,'feature-v1');
  const resume=f.plan({mode:'resume',checks});const status=f.drive(resume,'status');assert.equal(status.status,0,status.stderr);
  assert.equal(fs.readFileSync(path.join(f.root,'execution-count'),'utf8'),'x');assert.deepEqual(fs.readFileSync(f.store),before);
});
test('legacy real driver rejects optimization aliases before any host or command starts',t=>{
  const f=fixture(t);prepared(f);const command=[process.execPath,'-e',"require('node:fs').writeFileSync('marker','bad')"];
  const result=f.drive(f.plan({checks:[{id:'one',command},{id:'two',command,sameExecutionAs:'one'}]}),'advance');
  assert.notEqual(result.status,0);assert(!fs.existsSync(f.store));assert(!fs.existsSync(path.join(f.codeProject,'marker')));
});
// The driver forwards the explicit batch choice and the cross-tool review
// binding, and previews with the same effective definition as the host.
test('driver forwards --feature for a later approved feature and --review-runtime for a cross-tool run',t=>{
  const f=fixture(t);
  const early=path.join(f.specsDir,'0.early');fs.mkdirSync(early);
  for(const name of ['requirements.md','design.md'])fs.writeFileSync(path.join(early,name),'# Early\n');
  fs.writeFileSync(path.join(early,'tasks.md'),'- [ ] T-001: earlier batch\n');
  fs.writeFileSync(path.join(f.specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:['0.early','1.work'],specFiles:buildManifest(f.specsDir)}));
  fs.writeFileSync(path.join(f.codeProject,'.cm-workflow.yml'),'version: 1\nruntimes: {available: both}\nroles:\n  coder: {adapter: codex-cli, source: subscription}\n  reviewer: {adapter: claude-cli, source: subscription}\n');
  const bare={answers:undefined,checks:undefined};
  const unselected=f.drive(f.plan({...bare}),'status');
  assert.notEqual(unselected.status,0);assert.match(unselected.stdout+unselected.stderr,/task_selection_mismatch/);
  const wrong=f.drive(f.plan({...bare,permissions:['--feature','0.early']}),'status');
  assert.equal(wrong.status,2);assert.match(wrong.stderr,/必须与运行定义的 feature 1\.work 一致/);
  const bound=['--feature','1.work','--review-runtime','claude'];
  const created=f.drive(f.plan({...bare,permissions:bound}),'status');
  assert.equal(created.status,0,created.stderr);assert.equal(fs.existsSync(f.store),true);
  // dogfood 2026-11-30（问题 11）：create 下的 status 建出记录时先提醒配置已冻结；已有记录的 resume 不再提醒。
  assert.match(created.stderr,/宿主接受本次 create 启动后，status 也会建出本运行记录并冻结当前配置/);assert.match(created.stderr,/只有已启用 QA 的单任务运行/);
  // Review r2 (P3): disabled-QA single tasks can attach QA on the original run, so the hint must not send every change to a new runId.
  assert.match(created.stderr,/单任务完成后若原运行没开 QA，可按同文件「补挂 QA」在原 run 补开一次/);
  assert.match(created.stderr,/v2 以 qa:"disabled" 创建的只把策略 qa 改为 run/);assert.match(created.stderr,/legacy 原无 workflow 或 qa:null 的加 --allow-qa/);
  // Review r1: once the record exists, a repeated create+status says nothing.
  const again=f.drive(f.plan({...bare,permissions:bound}),'status');assert.doesNotMatch(again.stderr,/冻结当前配置/);
  const resumed=f.drive(f.plan({...bare,mode:'resume',permissions:bound}),'status');
  assert.equal(resumed.status,0,resumed.stderr);assert.doesNotMatch(resumed.stderr,/冻结当前配置/);
  const unbound=f.drive(f.plan({...bare,mode:'resume'}),'status');
  assert.notEqual(unbound.status,0);assert.match(unbound.stdout+unbound.stderr,/fingerprint_mismatch/);
});
test('a QA answer window shorter than the live wait stops a new run and only warns on resume',t=>{
  const f=fixture(t);prepared(f);
  const file=qaFixture(f,[{kind:'browser',expected:'Browser evidence'}]);
  const withLive=extra=>{const plan={...JSON.parse(fs.readFileSync(file,'utf8')),
    liveEvidence:{directory:'../exchange',kinds:['qa_browser'],timeoutMs:900000},...extra};
    const target=path.join(f.root,`plan-${Math.random().toString(36).slice(2)}.json`);fs.writeFileSync(target,JSON.stringify(plan));return target;};
  const refused=f.drive(withLive(),'advance');
  assert.equal(refused.status,2,refused.stderr);
  assert.match(refused.stderr,/qa\.timeoutMs 未填（默认 60000） 毫秒，短于 PLAN\.liveEvidence 对 qa_browser 的等待 900000 毫秒/);
  assert.equal(fs.existsSync(f.store),false);
  // A window that covers the wait launches as before (nobody answers: the case times out at once).
  const workflow=JSON.parse(fs.readFileSync(path.join(f.root,'workflow.json'),'utf8'));
  fs.writeFileSync(path.join(f.root,'workflow.json'),JSON.stringify({...workflow,qa:{...workflow.qa,timeoutMs:1000}}));
  const created=f.drive(withLive({liveEvidence:{directory:'../exchange',kinds:['qa_browser'],timeoutMs:1000}}),'advance');
  assert.doesNotMatch(created.stderr,/qa\.timeoutMs/);assert(fs.existsSync(f.store),created.stderr);
  // The recorded run resumes with the shorter window; the driver only warns.
  const resumed=f.drive(withLive({mode:'resume'}),'advance');
  assert.match(resumed.stderr,/\[drive\] 警告: workflow 的 qa\.timeoutMs 为 1000 毫秒，短于 PLAN\.liveEvidence 对 qa_browser 的等待 900000 毫秒/);
  assert.doesNotMatch(resumed.stderr,/^\[drive\] 停止|invalid_arguments/m);
});
