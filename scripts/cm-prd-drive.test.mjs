import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {runPrdContextChecks,changeStepPlan} from './cm-prd-drive.mjs';
import {planPrdChangeReplies,prdChangeSessionConflict} from '../runtime/js/cm-prd/change-edits.mjs';
import {inspectPrdChangeSnapshot} from '../runtime/js/cm-prd/change.mjs';
import {loadConfig} from './cm-workflow-config.mjs';
import {summarizePrdChange} from '../runtime/js/cm-prd/change-summary.mjs';
import {runLiveDriver} from './fixtures/live-evidence-driver.mjs';
import {aiDraftAnalyzed,AI_DRAFT_REQUIREMENTS_NOTE,AI_DRAFT_DESIGN_BASIS} from './cm-prd-ai-draft-fixture.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const driver=path.join(root,'scripts/cm-prd-drive.mjs');
const pending=['task_boundary_and_existing_asset_overlap','acceptance_verifiability','user_case_semantics',
  'test_contract_applicability','brownfield_references_and_B2_B3_B5_if_applicable'];
function fixture(t,{pdf=false}={}){
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-prd-drive-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const project=path.join(dir,'project'),answers=path.join(dir,'answers');
  fs.mkdirSync(path.join(project,'docs'),{recursive:true});fs.mkdirSync(answers);
  fs.writeFileSync(path.join(project,'docs/input.md'),'Synthetic requirement');
  if(pdf)fs.writeFileSync(path.join(project,'docs/input.pdf'),'%PDF synthetic');
  const plan={project,specs:project,answers,request:{text:'Analyze'}};
  const write=(name,value)=>fs.writeFileSync(path.join(answers,name),JSON.stringify(value));
  const drive=(operation,patch={})=>{
    fs.writeFileSync(path.join(dir,'plan.json'),JSON.stringify({...plan,...patch}));
    const run=spawnSync(process.execPath,[driver,'--plan',path.join(dir,'plan.json'),operation],
      {encoding:'utf8',env:{...process.env,CM_WORKFLOW_LOG_HOME:path.join(dir,'mirror')},timeout:30000});
    return {...run,json:run.stdout.trim()?JSON.parse(run.stdout):null};
  };
  return {dir,project,answers,plan,write,drive,store:id=>path.join(project,'.reviews/prd-sessions',id,'state.json')};
}
const analyzed=aiDraftAnalyzed({status:'analyzed',summary:'Developer need',sourcePaths:['docs/input.md'],openQuestions:[]});
for(const format of ['pdf','html'])test(`${format} live material request is hash-bound and an unavailable reader stops honestly`,async t=>{
  const f=fixture(t,{pdf:format==='pdf'});
  if(format==='html')fs.writeFileSync(path.join(f.project,'docs/input.html'),'<button>Fixture</button>');
  f.write('analyze.json',{status:'blocked',reason:'No material reader'});
  const plan=path.join(f.dir,'live-plan.json');fs.writeFileSync(plan,JSON.stringify({...f.plan,
    liveEvidence:{directory:'exchange',kinds:['prd_materials'],timeoutMs:1000}}));
  const out=await runLiveDriver(driver,plan,'start',row=>{
    assert.equal(row.kind,'prd_materials');assert.equal(row.payload.sources[0].format,format);
    assert.match(row.payload.sources[0].sha256,/^[a-f0-9]{64}$/);
    return {status:'blocked',reason:'Fixture intentionally has no reader; no processing claimed'};
  },{env:{...process.env,CM_WORKFLOW_LOG_HOME:path.join(f.dir,'mirror')}});
  assert.equal(out.status,0,out.stderr);assert.equal(out.requests.length,1);
  assert.equal(JSON.parse(out.stdout).result.stage,'blocked');
});
const draft={status:'draft',summary:'Synthetic documentation draft',features:[{name:'guide',testCasesReason:'no_observable_behavior',
  documents:[{path:'requirements.md',content:'## 功能需求\n1. [F-001] Guide\n- [ ] [AC-001] Document setup.'+AI_DRAFT_REQUIREMENTS_NOTE},
    {path:'design.md',content:'## 方案摘要\nSynthetic design'+AI_DRAFT_DESIGN_BASIS},
    {path:'tasks.md',content:'- [ ] T-001: Update guide\n  - 范围: `README.md`'}]}]};
test('contextChecks with stdout and stderr record a passed command',async t=>{
  const f=fixture(t);
  const checks=await runPrdContextChecks(f.project,[{id:'output',command:[process.execPath,'-e',
    "console.log('x');console.error('y')"]}]);
  assert.notEqual(checks[0].evidence,'host check: output_capture_failed');
  assert.equal(checks[0].outcome,'passed');
  assert.equal(checks[0].exitCode,0);
  assert.match(checks[0].evidence,/exited 0/);
});
function draftReady(t){
  const f=fixture(t);f.write('analyze.json',analyzed);f.write('generate.json',draft);
  const start=f.drive('start');assert.equal(start.status,0,start.stderr);
  f.plan.session=start.json.result.runId;f.plan.request={text:'Draft'};
  const generated=f.drive('advance');assert.equal(generated.status,0,generated.stderr);
  assert.equal(generated.json.result.stage,'draft_ready');
  f.plan.request={text:'Self-check'};
  return f;
}
function assertSelfCheckPreflight(f,expected){
  const sessions=path.join(f.project,'.reviews/prd-sessions');
  const beforeSessions=fs.readdirSync(sessions);
  const beforeState=fs.readFileSync(f.store(f.plan.session));
  const log=path.join(f.project,'运行日志.jsonl');const beforeLog=fs.readFileSync(log);
  const run=f.drive('advance');
  assert.equal(run.status,2,run.stderr);assert.match(run.stderr,expected);
  assert.equal(run.stdout,'');
  assert.deepEqual(fs.readdirSync(sessions),beforeSessions,'preflight must create no new session directory');
  assert.deepEqual(fs.readFileSync(f.store(f.plan.session)),beforeState,'preflight must not change the existing session');
  assert.deepEqual(fs.readFileSync(log),beforeLog,'preflight must not launch the host');
}
test('real host: start, draft, read-only status, and a command-backed self-check',t=>{
  const f=fixture(t);f.write('analyze.json',analyzed);f.write('generate.json',draft);
  const start=f.drive('start');assert.equal(start.status,0,start.stderr);assert.equal(start.json.result.stage,'analysis_ready');
  const session=start.json.result.runId;f.plan.session=session;f.plan.request={text:'Draft'};
  const generated=f.drive('advance');assert.equal(generated.status,0,generated.stderr);
  assert.equal(generated.json.result.stage,'draft_ready');
  const before=fs.readFileSync(f.store(session));const status=f.drive('status',{request:{}});
  assert.equal(status.status,0,status.stderr);assert.equal(status.json.result.stage,'draft_ready');
  assert.equal(fs.readFileSync(f.store(session)).toString(),before.toString());
  f.plan.request={text:'Self-check'};f.plan.contextChecks=[{id:'read-source',command:[process.execPath,'-e',
    "require('fs').readFileSync('docs/input.md','utf8')"]}];
  f.plan.contextJudgements={'1.guide':Object.fromEntries(pending.map(id=>[id,'passed']))};
  const checked=f.drive('advance');assert.equal(checked.status,0,checked.stderr);
  assert.equal(checked.json.result.stage,'self_check_reported_passed');
  assert.match(checked.json.result.contextCheck.features[0].checks[0].evidence[0],/exited 0/);
});
// dogfood 2026-12-01 问题 7: the driver runs the host's own correction inspection before launch,
// so a proposal the host would record and then refuse never reaches the session.
async function correctionFixture(t,{rules=1}={}){
  const {preparePrdReview}=await import('../runtime/js/cm-prd/review-preparation.mjs');
  const {publishPrdReview}=await import('../runtime/js/cm-prd/review-publication.mjs');
  const {claimPrdReview}=await import('./cm-prd-review-gate.mjs');
  const {recordPrdTaskScopes}=await import('../runtime/js/cm-prd/task-scope-record.mjs');
  const f=fixture(t);f.write('analyze.json',analyzed);
  const start=f.drive('start');assert.equal(start.status,0,start.stderr);f.plan.session=start.json.result.runId;
  const feature='1.guide',documents=draft.features[0].documents;
  fs.mkdirSync(path.join(f.project,feature));
  for(const doc of documents)fs.writeFileSync(path.join(f.project,feature,doc.path),doc.content,{mode:0o600});
  recordPrdTaskScopes(f.project,[{directory:feature,name:'guide',documents}],{},{selfCheckRules:rules});
  const prepared=preparePrdReview({specs:f.project,stage:'split',feature,draft:{draftDigest:'a'.repeat(64),features:[{name:'guide',directory:feature,documents}]}});
  claimPrdReview({...prepared.paths,package_sha256:prepared.packageDigest});
  publishPrdReview({specs:f.project,reviewPackage:prepared.reviewPackage,packageDigest:prepared.packageDigest,authorContextId:'author',
    response:{reviewer:'codex-subagent',contextId:'reviewer',independent:true,at:'2026-09-08T00:00:00.000Z',
      result:{verdict:'changes_requested',packageDigest:prepared.packageDigest,examinedPaths:documents.map(doc=>`${feature}/${doc.path}`).sort(),
        findings:[{id:'R1',severity:'P2',path:`${feature}/design.md`,message:'Clarify design',evidence:'Synthetic'}],summary:'Synthetic review'}}});
  const correction=(bad,tasks=content=>'- [ ] T-001: Update guide')=>({decisions:[{id:'R1',status:'applied',evidence:['Clarified'],changedPaths:[`${feature}/design.md`,...(bad?[`${feature}/tasks.md`]:[])]}],
    documents:documents.map(doc=>({path:`${feature}/${doc.path}`,content:doc.path==='design.md'?doc.content+'\nSecret clarified text'
      :bad&&doc.path==='tasks.md'?tasks(doc.content):doc.content}))});
  return {f,feature,correction};
}
test('问题7: correct.json 过不了宿主修正检查时，驾驶员启动前就拦下并只报文件名与规则码',async t=>{
  const {f,feature,correction}=await correctionFixture(t);
  f.write('correct.json',correction(true));
  const before=fs.readFileSync(f.store(f.plan.session)).toString();
  const run=f.drive('correct_findings',{permissions:['--allow-spec-write','--allow-review-write'],hostContext:'author',
    request:{stage:'split',feature}});
  assert.equal(run.status,2,run.stderr);
  assert.match(run.stderr,/prd_correction_mechanics_failed.*1\.guide\/tasks\.md task_scope_missing/);
  assert.doesNotMatch(run.stderr,/Secret clarified text/);
  assert.equal(fs.readFileSync(f.store(f.plan.session)).toString(),before,'nothing recorded in the session');
});
// 修正稿把必跑检查写成 cm-ai 会停下的样子：驾驶员按任务列出改法，但不引用修正稿原文。
test('问题7: 修正稿的必验合同说不清时，驾驶员列出任务和改法，不带原文',async t=>{
  const {f,feature,correction}=await correctionFixture(t,{rules:10});
  f.write('correct.json',correction(true,content=>`${content.trimEnd()}\n  - 必跑检查: \`sh scripts/check.sh\`\n  - 造数用 \`node scripts/seed.mjs\`，Secret walk note\n`));
  const run=f.drive('correct_findings',{permissions:['--allow-spec-write','--allow-review-write'],hostContext:'author',
    request:{stage:'split',feature}});
  assert.equal(run.status,2,run.stderr);
  assert.match(run.stderr,/1\.guide\/tasks\.md acceptance_contract_unresolved\n    T-001 .+。改法：/);
  assert.doesNotMatch(run.stderr,/Secret walk note|Secret clarified text|原文/);
});
// Review r1 A1: the documented exit must work through the driver itself. A refused prd_correct
// recorded by the host (the driver would have stopped this answer) is discarded with a resume that
// carries only the resolution; the driver checks the re-asked answer against the pending correct_findings.
test('问题7 r1-A1: 驾驶员只带 resolution 的 resume discard 能重问被拒的 prd_correct',async t=>{
  const {f,feature,correction}=await correctionFixture(t);
  const permissions=['--allow-spec-write','--allow-review-write'];
  const host=spawn(process.execPath,[path.join(root,'scripts/cm-prd-host.mjs'),'serve','--skill-dir',path.join(root,'skills/cm-prd'),
    '--project',f.project,'--specs',f.project,'--runtime','codex','--allow-log-write','--session',f.plan.session,
    '--host-context','author',...permissions],{env:{...process.env,CM_WORKFLOW_LOG_HOME:path.join(f.dir,'mirror')},stdio:['pipe','pipe','pipe']});
  t.after(()=>{if(host.exitCode===null)host.kill();});
  const send=value=>host.stdin.write(JSON.stringify(value)+'\n');let sessionId,refused;
  for await(const line of createInterface({input:host.stdout})){
    const message=JSON.parse(line);
    if(message.type==='host_ready'){sessionId=message.sessionId;send({requestId:'correct',operation:'correct_findings',stage:'split',feature});}
    else if(message.type==='host_request'){assert.equal(message.kind,'prd_correct');
      send({type:'host_result',sessionId,callId:message.callId,requestDigest:message.requestDigest,result:correction(true)});}
    else if(message.requestId==='correct'){refused=message.result;send({type:'host_close',sessionId});}
  }
  assert.equal(refused?.reason,'prd_correction_mechanics_failed',JSON.stringify(refused));
  const call=JSON.parse(fs.readFileSync(f.store(f.plan.session),'utf8')).active.calls.at(-1);
  f.write('correct.json',correction(false));
  const run=f.drive('resume',{permissions,hostContext:'author',request:{resolution:{callId:call.callId,requestDigest:call.requestDigest,
    discard:true,evidence:'修正稿删掉了任务范围'}}});
  assert.equal(run.status,0,run.stderr);
  assert.equal(run.json.result.status,'correction_saved',run.stdout);
  const state=JSON.parse(fs.readFileSync(f.store(f.plan.session),'utf8'));
  assert.equal(state.active,null);assert.deepEqual(state.discardedAnswers.map(item=>item.kind),['prd_correct']);
  assert.match(fs.readFileSync(path.join(f.project,feature,'design.md'),'utf8'),/Secret clarified text/);
});
test('preflight refuses missing and malformed answers before creating a session',t=>{
  const f=fixture(t);const missing=f.drive('start');assert.equal(missing.status,2);assert.match(missing.stderr,/analyze\.json/);
  assert.equal(fs.existsSync(path.join(f.project,'.reviews/prd-sessions')),false);
  f.write('analyze.json',aiDraftAnalyzed({status:'analyzed',summary:'x',sourcePaths:[],openQuestions:[]}));
  const invalid=f.drive('start');assert.equal(invalid.status,2);assert.match(invalid.stderr,/analyze.json.sourcePaths/);
  assert.equal(fs.existsSync(path.join(f.project,'.reviews/prd-sessions')),false);
});
test('preflight refuses static execution evidence and unsupported materials runner',t=>{
  const f=fixture(t,{pdf:true});f.write('analyze.json',{...analyzed,sourcePaths:['docs/input.md','docs/input.pdf']});
  const run=f.drive('start');assert.equal(run.status,2);assert.match(run.stderr,/prd_materials/);
  assert.equal(fs.existsSync(path.join(f.project,'.reviews/prd-sessions')),false);
  fs.writeFileSync(path.join(f.answers,'materials.json'),'{}');
  const staticRun=f.drive('start');assert.equal(staticRun.status,2);assert.match(staticRun.stderr,/prd_materials|materials.json/);
  assert.equal(fs.existsSync(path.join(f.project,'.reviews/prd-sessions')),false);
});
test('resume requires the original bound call and evidence before launch',t=>{
  const f=fixture(t);f.write('analyze.json',analyzed);
  const start=f.drive('start');assert.equal(start.status,0,start.stderr);f.plan.session=start.json.result.runId;
  const before=fs.readFileSync(f.store(f.plan.session));
  const run=f.drive('resume',{request:{resolution:{callId:'wrong',requestDigest:'wrong',result:analyzed,evidence:'receipt'}}});
  assert.equal(run.status,2);assert.match(run.stderr,/恢复存档没有待定操作|绑定/);
  assert.equal(fs.readFileSync(f.store(f.plan.session)).toString(),before.toString());
});
test('static self-check evidence is refused before the host changes its session',t=>{
  const f=fixture(t);f.write('analyze.json',analyzed);const start=f.drive('start');assert.equal(start.status,0,start.stderr);
  f.plan.session=start.json.result.runId;f.plan.request={text:'Draft'};f.write('generate.json',draft);
  assert.equal(f.drive('advance').status,0);const before=fs.readFileSync(f.store(f.plan.session));
  f.plan.request={text:'Self-check'};f.plan.contextChecks=[{id:'read-source',command:[process.execPath,'-e','process.exit(0)']}];
  f.plan.contextJudgements={'1.guide':Object.fromEntries(pending.map(id=>[id,'passed']))};
  fs.writeFileSync(path.join(f.answers,'self-check.json'),'{}');
  const run=f.drive('advance');assert.equal(run.status,2);assert.match(run.stderr,/self-check.json.*执行证据/);
  assert.equal(fs.readFileSync(f.store(f.plan.session)).toString(),before.toString());
});
test('self-check revision with selfCheckRevisionReason passes driver preflight and reaches the host',t=>{
  const f=draftReady(t);
  f.plan.contextChecks=[{id:'read-source',command:[process.execPath,'-e',"require('fs').readFileSync('docs/input.md','utf8')"]}];
  f.plan.contextJudgements={'1.guide':Object.fromEntries(pending.map((id,i)=>[id,i===0?'failed':'passed']))};
  const checked=f.drive('advance');assert.equal(checked.status,0,checked.stderr);
  assert.equal(checked.json.result.stage,'self_check_failed');
  const revised=structuredClone(draft);revised.selfCheckRevisionReason='Task boundary named in the failed check';
  revised.features[0].documents[0].content+='\n- [ ] [AC-002] Guide names its verification command.';
  f.write('generate.json',revised);f.plan.request={text:'Revise after failed self-check'};
  const run=f.drive('advance');assert.equal(run.status,0,run.stderr);
  assert.equal(run.json.result.stage,'draft_ready');
});
test('self-check preflight requires real contextChecks before host launch',t=>{
  const f=draftReady(t);
  f.plan.contextJudgements={'1.guide':Object.fromEntries(pending.map(id=>[id,'passed']))};
  assertSelfCheckPreflight(f,/步骤会反问 prd_self_check，但 PLAN\.contextChecks 缺少真实命令列表/);
});
test('self-check preflight requires contextJudgements before host launch',t=>{
  const f=draftReady(t);
  f.plan.contextChecks=[{id:'read-source',command:[process.execPath,'-e',
    "require('fs').readFileSync('docs/input.md','utf8')"]}];
  assertSelfCheckPreflight(f,/prd_self_check 缺少 PLAN\.contextJudgements（逐项人工判断）/);
});
test('change mode rejects an edit to an unselected existing feature before launch',t=>{
  const f=fixture(t);
  for(const name of ['1.guide','2.other']){
    fs.mkdirSync(path.join(f.project,name));
    for(const doc of draft.features[0].documents)fs.writeFileSync(path.join(f.project,name,doc.path),doc.content);
  }
  f.plan.change='1.guide';f.write('analyze.json',{status:'analyzed',summary:'Change need',openQuestions:[]});
  const start=f.drive('start');assert.equal(start.status,0,start.stderr);
  f.plan.session=fs.readdirSync(path.join(f.project,'.reviews/prd-sessions'))[0];f.plan.request={text:'Requirements'};
  f.write('generate.json',{status:'documents',summary:'Other feature',removed:[],features:[
    {directory:'2.other',documents:[{path:'requirements.md',content:'Out of scope'}]}]});
  const before=fs.readFileSync(f.store(f.plan.session));const refused=f.drive('advance');
  assert.equal(refused.status,2);assert.match(refused.stderr,/越过 scope/);
  assert.equal(fs.readFileSync(f.store(f.plan.session)).toString(),before.toString());
});
test('real host unknown call resumes with its original callId and requestDigest',async t=>{
  const f=fixture(t);const session='prd-resume-fixture';f.plan.session=session;
  const host=spawn(process.execPath,[path.join(root,'scripts/cm-prd-host.mjs'),'serve','--skill-dir',path.join(root,'skills/cm-prd'),
    '--project',f.project,'--specs',f.project,'--runtime','codex','--allow-log-write','--session',session],
  {env:{...process.env,CM_WORKFLOW_LOG_HOME:path.join(f.dir,'mirror')},stdio:['pipe','pipe','pipe']});
  let pending,hostSession,diagnostics='';host.stderr.on('data',c=>diagnostics+=c);
  const closed=new Promise(resolve=>host.on('close',resolve));
  for await(const line of createInterface({input:host.stdout})){
    const row=JSON.parse(line);
    if(row.type==='host_ready'){
      hostSession=row.sessionId;host.stdin.write(JSON.stringify({requestId:'one',operation:'start',text:'Analyze'})+'\n');
    }else if(row.type==='host_request'){
      pending=row;host.stdin.write(JSON.stringify({type:'host_close',sessionId:hostSession,force:true})+'\n');break;
    }
  }
  assert.ok(pending,diagnostics);host.stdin.end();await closed;
  const original=JSON.parse(fs.readFileSync(f.store(session))).active.calls[0];
  assert.equal(original.kind,'prd_analyze');assert.equal(pending.kind,'prd_analyze');
  const resumed=f.drive('resume',{request:{resolution:{callId:original.callId,requestDigest:original.requestDigest,
    result:analyzed,evidence:'Original operator result recovered from local transcript'}}});
  assert.equal(resumed.status,0,resumed.stderr);assert.equal(resumed.json.result.stage,'analysis_ready');
  assert.equal(JSON.parse(fs.readFileSync(f.store(session))).active,null);
});

// O03: a late original result for execution evidence is never relayed from a static
// file; the driver names the exit (abandon, then send the operation again).
test('resume with a static result for pending self-check evidence points to abandon and a fresh run',t=>{
  const f=fixture(t);f.write('analyze.json',analyzed);
  const started=f.drive('start');assert.equal(started.status,0,started.stderr);
  const runId=started.json.result.runId,store=f.store(runId),state=JSON.parse(fs.readFileSync(store,'utf8'));
  state.active={request:{requestId:'drive',operation:'advance',text:'Check'},before:state.checkpoint,
    calls:[{kind:'prd_self_check',callId:'call-1',requestDigest:'0'.repeat(64),payload:{}}]};
  fs.writeFileSync(store,JSON.stringify(state),{mode:0o600});
  const run=f.drive('resume',{session:runId,request:{resolution:{callId:'call-1',requestDigest:'0'.repeat(64),result:{},evidence:'late'}}});
  assert.equal(run.status,2);assert.match(run.stderr,/abandon:true/);assert.match(run.stderr,/contextChecks/);
  const missing=f.drive('resume',{session:runId,request:{resolution:null}});
  assert.equal(missing.status,2);assert.match(missing.stderr,/abandon:true 放弃后重发原操作/);
});

// A change_tasks operation begun before self-check rules were recorded is
// re-answered (discard) under rule 1, exactly as the host will judge it; one
// begun under rule 2 is refused by the same preflight.
for(const recorded of [null,2])test(`change_tasks re-answer preflight follows the operation rule: ${recorded??'legacy'}`,t=>{
  const f=fixture(t);fs.mkdirSync(path.join(f.project,'1.guide'));
  const docs=Object.fromEntries(draft.features[0].documents.map(doc=>[doc.path,doc.content]));
  for(const [name,content] of Object.entries(docs))fs.writeFileSync(path.join(f.project,'1.guide',name),content);
  f.plan.change='1.guide';f.write('analyze.json',{status:'analyzed',summary:'Change need',openQuestions:[]});
  assert.equal(f.drive('start').status,0);
  f.plan.session=fs.readdirSync(path.join(f.project,'.reviews/prd-sessions'))[0];
  const parts=paths=>({status:'documents',summary:'Unchanged parts',removed:[],
    features:[{directory:'1.guide',documents:paths.map(p=>({path:p,content:docs[p]}))}]});
  f.plan.request={text:'Requirements'};f.write('generate.json',parts(['requirements.md']));assert.equal(f.drive('advance').status,0);
  f.plan.request={text:'Design'};f.write('generate.json',parts(['requirements.md','design.md']));
  const designed=f.drive('advance');assert.equal(designed.status,0,designed.stderr);assert.equal(designed.json.result.stage,'change_tasks');
  // The state a crashed change_tasks operation leaves: its refused answer is recorded.
  const store=f.store(f.plan.session),state=JSON.parse(fs.readFileSync(store,'utf8'));
  state.active={request:{requestId:'drive',operation:'advance',text:'Tasks'},before:state.checkpoint,
    calls:[{kind:'prd_generate',callId:'call-1',requestDigest:'0'.repeat(64),payload:{},result:{status:'blocked',reason:'refused'}}],
    ...(recorded===null?{}:{selfCheckRules:recorded})};
  fs.writeFileSync(store,JSON.stringify(state),{mode:0o600});
  // Rule 1 skips the new T-002/a line; rule 2 rejects it.
  f.write('generate.json',{status:'draft',summary:'Tasks',removed:[],features:[{directory:'1.guide',testCasesReason:'no_observable_behavior',
    documents:[...['requirements.md','design.md'].map(p=>({path:p,content:docs[p]})),
      {path:'tasks.md',content:`${docs['tasks.md']}\n- [ ] T-002/a: Hidden task\n\n| v2 | Synthetic change |`}]}]});
  const before=fs.readFileSync(store);
  const run=f.drive('resume',{request:{resolution:{callId:'call-1',requestDigest:'0'.repeat(64),discard:true,evidence:'Re-answer the refused draft'}}});
  if(recorded===null){assert.equal(run.status,0,run.stderr);assert.equal(run.json.result.stage,'change_check');}
  else{assert.equal(run.status,2,run.stderr);assert.match(run.stderr,/不符合变更草稿.*prd_change_mechanics_failed/s);
    // The author sees which feature and line failed, not only the code.
    assert.match(run.stderr,/1\.guide tasks_invalid/);
    assert.deepEqual(fs.readFileSync(store),before);}
});
// dogfood 2026-12-01：改过的需求文档漏写版本行，驾驶员发送前就拦下，会话状态不变，可直接改答案重发。
test('change requirements answer without a new version row is refused before launch',t=>{
  const f=fixture(t);fs.mkdirSync(path.join(f.project,'1.guide'));
  const docs=Object.fromEntries(draft.features[0].documents.map(doc=>[doc.path,doc.content]));
  for(const [name,content] of Object.entries(docs))fs.writeFileSync(path.join(f.project,'1.guide',name),content);
  f.plan.change='1.guide';f.write('analyze.json',{status:'analyzed',summary:'Change need',openQuestions:[]});
  assert.equal(f.drive('start').status,0);
  f.plan.session=fs.readdirSync(path.join(f.project,'.reviews/prd-sessions'))[0];f.plan.request={text:'Requirements'};
  const changed=content=>({status:'documents',summary:'Changed requirement',removed:[],
    features:[{directory:'1.guide',documents:[{path:'requirements.md',content}]}]});
  f.write('generate.json',changed(`${docs['requirements.md']}\nChanged line\n`));
  const before=fs.readFileSync(f.store(f.plan.session)).toString();const refused=f.drive('advance');
  assert.equal(refused.status,2);assert.match(refused.stderr,/缺少新版本行.*prd_change_version_history_missing/s);
  assert.equal(fs.readFileSync(f.store(f.plan.session)).toString(),before);
  f.write('generate.json',changed(`${docs['requirements.md']}\nChanged line\n\n| 2026-12-01 | v2 | Changed |\n`));
  const accepted=f.drive('advance');assert.equal(accepted.status,0,accepted.stderr);assert.equal(accepted.json.result.stage,'change_design');
});
// 审查 r1 阻断：升级前已收下缺版本行需求稿、停在 change_design 的旧会话，设计阶段只查设计稿，不因已接受的需求稿卡死。
test('an old change_design session with an accepted requirement lacking a version row still takes its design',t=>{
  const f=fixture(t);fs.mkdirSync(path.join(f.project,'1.guide'));
  const docs=Object.fromEntries(draft.features[0].documents.map(doc=>[doc.path,doc.content]));
  for(const [name,content] of Object.entries(docs))fs.writeFileSync(path.join(f.project,'1.guide',name),content);
  f.plan.change='1.guide';f.write('analyze.json',{status:'analyzed',summary:'Change need',openQuestions:[]});
  assert.equal(f.drive('start').status,0);
  f.plan.session=fs.readdirSync(path.join(f.project,'.reviews/prd-sessions'))[0];
  const row='\n| 2026-12-01 | v2 | Changed |\n',requirement=`${docs['requirements.md']}\nChanged line\n`;
  const parts=documents=>({status:'documents',summary:'Parts',removed:[],features:[{directory:'1.guide',documents}]});
  f.plan.request={text:'Requirements'};f.write('generate.json',parts([{path:'requirements.md',content:requirement+row}]));
  assert.equal(f.drive('advance').status,0);
  // 模拟旧版本收下的需求稿：已接受部分里没有新版本行。
  const store=f.store(f.plan.session),state=JSON.parse(fs.readFileSync(store,'utf8'));
  state.checkpoint.change.parts.features[0].documents[0].content=requirement;fs.writeFileSync(store,JSON.stringify(state),{mode:0o600});
  f.plan.request={text:'Design'};f.write('generate.json',parts([{path:'requirements.md',content:requirement},
    {path:'design.md',content:`${docs['design.md']}\nChanged design\n${row}`}]));
  const designed=f.drive('advance');assert.equal(designed.status,0,designed.stderr);assert.equal(designed.json.result.stage,'change_tasks');
  // 审查 r2：任务阶段补回的已接受需求稿也不重判；只交 tasks.md 即可进入自检。
  f.plan.request={text:'Tasks'};f.write('generate.json',{status:'draft',summary:'Tasks',removed:[],features:[{directory:'1.guide',
    testCasesReason:'no_observable_behavior',documents:[{path:'tasks.md',content:`${docs['tasks.md']}${row}`}]}]});
  const tasked=f.drive('advance');assert.equal(tasked.status,0,tasked.stderr);assert.equal(tasked.json.result.stage,'change_check');
});

// External report 2026-12 item 3: the claude-only preset declares reviewer claude-cli. The driver's
// review.json preflight accepts it as a channel (it then stops on the package check, not the format),
// while an unknown channel still stops on the format check before the host starts.
test('final_review preflight accepts the claude-cli channel and still refuses unknown channels',t=>{
  const f=fixture(t);f.write('analyze.json',analyzed);
  const start=f.drive('start');assert.equal(start.status,0,start.stderr);f.plan.session=start.json.result.runId;
  const attempt=reviewer=>{
    f.write('review.json',{reviewer,contextId:'reviewer',independent:true,at:'2026-09-08T00:00:00.000Z',
      result:{verdict:'approved',packageDigest:'a'.repeat(64),examinedPaths:[],findings:[],summary:'Synthetic'}});
    return f.drive('final_review',{hostContext:'author',permissions:['--allow-review-write'],
      request:{stage:'split',feature:'1.guide',mode:'independent'}});
  };
  const accepted=attempt('claude-cli');assert.equal(accepted.status,2);
  assert.doesNotMatch(accepted.stderr,/答案格式错误/);assert.match(accepted.stderr,/review\.json 与当前原审查包不匹配/);
  const refused=attempt('claude-api');assert.equal(refused.status,2);assert.match(refused.stderr,/答案格式错误: review\.json/);
});
// 回归点（MGT 2026-12 反馈）：review.json 的 at 写成微秒、finding 按窄审格式写时，以前只有到宿主才被拒，
// 这次审查随之作废（review_unknown）。驾驶员在启动宿主前用同一校验拦下：不认领、不记录，报错写明字段、期望和实际值。
test('regression: a malformed review.json stops before the host starts, names the field and costs no review attempt',async t=>{
  const {preparePrdReview}=await import('../runtime/js/cm-prd/review-preparation.mjs');
  const f=draftReady(t),state=()=>fs.readFileSync(f.store(f.plan.session));
  const before=state(),stored=JSON.parse(before).checkpoint.analysis.draft;
  const {packageDigest}=preparePrdReview({specs:f.project,draft:stored,stage:'split',feature:'1.guide'});
  const review={reviewer:'claude-cli',contextId:'reviewer',independent:true,at:'2026-12-07T10:14:11.749Z',
    result:{verdict:'approved',packageDigest,examinedPaths:['1.guide/design.md','1.guide/requirements.md','1.guide/tasks.md'],findings:[],summary:'Synthetic'}};
  const attempt=value=>{f.write('review.json',value);
    return f.drive('final_review',{hostContext:'author',permissions:['--allow-review-write'],request:{stage:'split',feature:'1.guide',mode:'independent'}});};
  const untouched=()=>{assert.deepEqual(state(),before);
    assert.deepEqual(fs.readdirSync(path.join(f.project,'.reviews')).filter(name=>/dispatch|-r1/.test(name)),[]);};
  const micro=attempt({...review,at:'2026-12-07T10:14:11.749257Z'});
  assert.equal(micro.status,2);assert.match(micro.stderr,/prd_review_timestamp_invalid/);
  assert.match(micro.stderr,/"field":"response\.at"/);assert.match(micro.stderr,/"actual":"2026-12-07T10:14:11\.749257Z"/);
  assert.match(micro.stderr,/toISOString/);assert.match(micro.stderr,/没有被占用/);untouched();
  const narrow=attempt({...review,result:{...review.result,verdict:'changes_requested',findings:[{id:'N-1',severity:'major',
    path:'1.guide/design.md',message:'m',scenario:'s',security:false,dataLoss:false,silentFailure:false,violatesWrittenRule:false}]}});
  assert.equal(narrow.status,2);assert.match(narrow.stderr,/invalid_finding_shape/);
  assert.match(narrow.stderr,/"field":"response\.result\.findings\[0\]"/);assert.match(narrow.stderr,/P0\|P1\|P2\|P3/);untouched();
  // 改好格式后同一命令不再被这道预检拦下（之后由宿主按当前阶段决定）。
  const fixed=attempt(review);assert.doesNotMatch(fixed.stderr,/review\.json 与当前原审查包不匹配|答案格式错误/);
});
// 回归点（MGT 2026-12 反馈）：会话把 hostContext 放进了 permissions，报错没说它该放哪。
test('regression: misplaced hostContext and permissions say where each belongs in the PLAN',t=>{
  const f=fixture(t);f.write('analyze.json',analyzed);
  const inside=f.drive('start',{permissions:{hostContext:'author','--allow-review-write':true}});
  assert.equal(inside.status,2);assert.match(inside.stderr,/permissions 必须是 PLAN 顶层的字符串数组/);assert.match(inside.stderr,/hostContext 是 PLAN 顶层的独立字段/);
  const missing=f.drive('start',{permissions:['--allow-review-write']});
  assert.equal(missing.status,2);assert.match(missing.stderr,/在 PLAN 顶层填 "hostContext"/);
  assert.equal(fs.existsSync(path.join(f.project,'.reviews/prd-sessions')),false,'nothing started');
});
// dogfood 2026-12-11: cancel failed with "cancel 请求多余字段：text" because the driver
// forwarded the whole PLAN.request, and text was still there from the previous advance.
test('cancel after advance succeeds while PLAN.request still holds that step\'s text',t=>{
  const f=fixture(t);f.write('analyze.json',analyzed);
  const start=f.drive('start');assert.equal(start.status,0,start.stderr);
  f.plan.session=start.json.result.runId;
  const cancelled=f.drive('cancel',{request:{text:'left over from advance'}});
  assert.equal(cancelled.status,0,cancelled.stderr);
  assert.doesNotMatch(cancelled.stderr,/多余字段/);
  assert.equal(cancelled.json.result.stage,'cancelled');
});
test('the driver sends only the fields the host accepts for each operation',async()=>{
  const {prdRequestFields,prdRequestForOperation}=await import('../runtime/js/cm-prd/request-fields.mjs');
  const leftover={text:'t',stage:'split',feature:'1.a',summaryDigest:'s',packageDigest:'p',resolution:null};
  for(const op of ['cancel','status','read_batch','save_draft','save_design','prepare_summary'])
    assert.deepEqual(prdRequestForOperation(op,leftover),{},op);
  assert.deepEqual(prdRequestForOperation('advance',leftover),{text:'t'});
  assert.deepEqual(prdRequestForOperation('publish_summary',leftover),{summaryDigest:'s'});
  assert.deepEqual(prdRequestForOperation('resume',leftover),{resolution:null});
  // review_findings' disposition fields are optional together, as the host checks them.
  assert.deepEqual(prdRequestFields('review_findings',{}),['stage','feature']);
  assert.deepEqual(prdRequestFields('review_findings',{packageDigest:'p'}),['stage','feature','packageDigest','decisions','artifacts']);
  // One table: the host must not keep its own copy of the per-operation field lists.
  const host=fs.readFileSync(path.join(root,'scripts/cm-prd-host.mjs'),'utf8');
  // Every call, however it is written, not only lines spelled requestShape(request,[ (#360 review nit).
  const calls=[...host.matchAll(/\brequestShape\s*\(/g)].map(m=>m.index)
    .filter(at=>!/function\s+$/.test(host.slice(Math.max(0,at-12),at)));
  assert.ok(calls.length>=4,`expected the host's requestShape calls, found ${calls.length}`);
  for(const at of calls){
    const call=host.slice(at,host.indexOf(';',at));
    assert.match(call.replace(/\s+/g,''),/prdRequestFields\(request\.operation,request\)/,call);
  }
});
// Review minor 1: pin the whole table, so dropping one operation's field cannot pass silently.
test('the per-operation field table is pinned operation by operation',async()=>{
  const {prdRequestFields}=await import('../runtime/js/cm-prd/request-fields.mjs');
  const expected={start:['text'],advance:['text'],plan_design:['text'],
    narrow_user_decision:['stage','feature','packageDigest','round','designSha256','decision','userWords','acceptedFindingIds','at'],
    narrow_review:['stage','feature','packageDigest','round','designSha256','reviewer','sessionId','independent','at','verdict','summary','findings'],
    final_review_package:['stage','feature'],review_findings:['stage','feature'],correct_findings:['stage','feature'],
    inspect_correction:['stage','feature'],resume_correction:['stage','feature'],narrow_status:['stage','feature'],
    review_disposition:['stage','feature','packageDigest','decisions','artifacts'],publish_summary:['summaryDigest'],
    revise_product_decision:['id','decision','userWords'],
    select_design_reviews:['draftDigest','risks'],promote_design:['draftDigest','reason'],prepare_revision:['reason'],
    decision:['proposalDigest','approved','allowUserCaseChanges'],final_review:['stage','feature','mode'],resume:['resolution'],
    repair_review_response:['binding'],replace_inputs:['approved','reason','successorSpecs','successorSessionId'],
    status:[],cancel:[],read_batch:[],save_draft:[],save_design:[],prepare_summary:[]};
  for(const [op,fields] of Object.entries(expected))assert.deepEqual(prdRequestFields(op,{}),fields,op);
  assert.deepEqual(prdRequestFields('narrow_review',{degradedReason:'x'}).at(-1),'degradedReason');
});

test('a change step prints only the changed lines and a pass/fail check, and keeps the full reply in a private file',t=>{
  const f=fixture(t);
  const docs=Object.fromEntries(draft.features[0].documents.map(doc=>[doc.path,doc.content]));
  const bulk='\n'+Array.from({length:3000},(_,i)=>`Unrelated paragraph ${i}`).join('\n');
  for(const [name,extra] of [['1.guide',''],['2.other',bulk]]){fs.mkdirSync(path.join(f.project,name));
    for(const [file,content] of Object.entries(docs))fs.writeFileSync(path.join(f.project,name,file),file==='requirements.md'?content+extra:content);}
  f.plan.change='1.guide';f.write('analyze.json',{status:'analyzed',summary:'Change need',openQuestions:[]});
  // No place for the full reply: the driver says so and prints the host's own reply instead of a partial summary.
  const blocked=path.join(f.answers,'change-result.json');fs.mkdirSync(blocked);
  const start=f.drive('start');assert.equal(start.status,0,start.stderr);assert.match(start.stderr,/短摘要生成失败/);
  assert(start.json.result.before.files['2.other/requirements.md'].includes('Unrelated paragraph 2999'));fs.rmdirSync(blocked);
  f.plan.session=fs.readdirSync(path.join(f.project,'.reviews/prd-sessions'))[0];
  const requirement=docs['requirements.md'].replace('Document setup.','Document setup and removal.')+'\n\n| 2026-12-24 | v2 | Changed |\n';
  const next={'requirements.md':requirement,'design.md':docs['design.md'],'tasks.md':docs['tasks.md']+'\n- [ ] T-002: [NEW] Document removal\n  - 范围: `README.md`\n\n| 2026-12-24 | v2 | Changed |\n'};
  const reply=(files,extra={})=>f.write('generate.json',{status:'documents',summary:'Changed',removed:[],
    features:[{directory:'1.guide',documents:files.map(file=>({path:file,content:next[file]}))}],...extra});
  f.plan.request={text:'Next'};
  reply(['requirements.md']);const required=f.drive('advance');assert.equal(required.status,0,required.stderr);
  assert.deepEqual(required.json.result.changedFiles.map(file=>[file.path,file.change]),[['1.guide/requirements.md','changed']]);
  reply(['requirements.md','design.md']);assert.equal(f.drive('advance').status,0);
  f.write('generate.json',{status:'draft',summary:'Changed',removed:[],features:[{directory:'1.guide',testCasesReason:'no_observable_behavior',
    documents:[{path:'tasks.md',content:next['tasks.md']}]}]});
  const tasked=f.drive('advance');assert.equal(tasked.status,0,tasked.stderr);assert.equal(tasked.json.result.selfCheck.status,'not_run');
  f.plan.contextChecks=[{id:'node',command:[process.execPath,'--version']}];
  const judge=status=>{f.plan.contextJudgements={'1.guide':Object.fromEntries(tasked.json.result.pendingChecks.map(id=>[id,status]))};};
  judge('passed');f.plan.contextJudgements['1.guide'][tasked.json.result.pendingChecks[0]]='failed';
  const failed=f.drive('advance');assert.equal(failed.status,0,failed.stderr);
  assert.equal(failed.json.result.stage,'change_check_failed');assert.equal(failed.json.result.selfCheck.status,'fail');
  assert.deepEqual(failed.json.result.selfCheck.failed.map(check=>[check.directory,check.id]),[['1.guide',tasked.json.result.pendingChecks[0]]]);
  const retried=f.drive('advance');assert.equal(retried.status,0,retried.stderr);assert.equal(retried.json.result.stage,'change_check');
  assert.deepEqual(retried.json.result.selfCheck,{status:'not_run',checked:0,failed:[]},'the previous draft\'s failure is not the new draft\'s');
  judge('passed');
  const checked=f.drive('advance');assert.equal(checked.status,0,checked.stderr);const result=checked.json.result;
  assert.equal(result.stage,'change_confirmation');assert.equal(result.selfCheck.status,'pass');assert.deepEqual(result.selfCheck.failed,[]);
  assert.deepEqual(result.changedFiles.map(file=>file.path),['1.guide/requirements.md','1.guide/tasks.md']);
  const lines=result.changedFiles[0].diff;
  assert(lines.some(line=>line.startsWith('-')&&line.includes('Document setup.')));
  assert(lines.some(line=>line.startsWith('+')&&line.includes('Document setup and removal.')));
  assert(checked.stdout.length<10000,`${checked.stdout.length} chars`);assert(!checked.stdout.includes('Unrelated paragraph'));
  const full=JSON.parse(fs.readFileSync(result.fullResult,'utf8'));
  assert.equal(fs.statSync(result.fullResult).mode&0o777,0o600);
  assert.equal(full.result.proposal.files['1.guide/requirements.md'],requirement);
  assert.equal(full.result.proposal.proposalDigest,result.proposal.proposalDigest);
  // js-change-recovery.md hands this file to the standing-authorization check as is: it is read, and refused for its content.
  const precheck=spawnSync(process.execPath,[path.join(root,'scripts/cm-autonomy.mjs'),'check-proposal','--specs-dir',f.project,'--proposal',result.fullResult],{encoding:'utf8'});
  assert.equal(precheck.status,1,precheck.stderr);assert.match(precheck.stdout,/不能自行批准/);assert.doesNotMatch(precheck.stdout,/读不到提案/);
  f.plan.permissions=['--allow-spec-write'];f.plan.request={proposalDigest:result.proposal.proposalDigest,approved:true,allowUserCaseChanges:false};
  const decided=f.drive('decision');assert.equal(decided.status,0,decided.stderr);assert.equal(decided.json.result.stage,'confirmed');
  const saved=f.drive('save_draft');assert.equal(saved.status,0,saved.stderr);
  assert.equal(fs.readFileSync(path.join(f.project,'1.guide/requirements.md'),'utf8'),requirement);
});

test('a change summary lists added features, removed features and dropped contracts, and never guesses a failed diff',()=>{
  const before={'1.guide/tasks.md':'old\n','1.guide/test-cases.json':'{}\n','2.gone/tasks.md':'x\n','3.kept/tasks.md':'y\n'};
  const proposal={files:{'1.guide/tasks.md':'new\n','4.more/tasks.md':'added\n'},removed:['2.gone'],draftDigest:'d2',proposalDigest:'p',
    summary:'S',counts:{},changedUserCases:[],mechanicalSelfCheck:{pending:['boundary']},
    features:[{directory:'1.guide',testCasesReason:'no_observable_behavior'},{directory:'4.more',testCasesReason:null}]};
  const state=(stage,contextCheck)=>({mode:'change',stage,selected:['1.guide','2.gone'],before:{files:before},parts:null,proposal,contextCheck});
  const failed={draftDigest:'d1',status:'failed',features:[{directory:'1.guide',checks:[{id:'boundary',status:'failed',evidence:['e']}]}]};
  const summary=summarizePrdChange(state('change_confirmation',{...failed,draftDigest:'d2',status:'host_reported_passed',features:[]}));
  assert.deepEqual(summary.changedFiles.map(file=>[file.path,file.change,file.diff?.slice(1)??null]),[
    ['1.guide/tasks.md','changed',['-old','+new']],['1.guide/test-cases.json','removed',null],
    ['2.gone/tasks.md','removed',null],['4.more/tasks.md','added',['+added']]]);
  assert.deepEqual(summary.proposal.testCasesReasons,[{directory:'1.guide',reason:'no_observable_behavior'}]);
  assert.equal(summary.selfCheck.status,'pass');
  assert.equal(summarizePrdChange(state('change_check_failed',{...failed,draftDigest:'d2'})).selfCheck.status,'fail');
  assert.equal(summarizePrdChange(state('change_check_failed',failed)).selfCheck.status,'not_run');
  const saved=process.env.PATH;
  try{process.env.PATH='';assert.throws(()=>summarizePrdChange(state('change_confirmation',null)),/prd_change_diff_failed/);}
  finally{process.env.PATH=saved;}
});

const sessions=f=>{try{return fs.readdirSync(path.join(f.project,'.reviews/prd-sessions'));}catch{return [];}};
const savedDocs=(f,feature='1.guide')=>Object.fromEntries(['requirements.md','design.md','tasks.md'].map(name=>[name,fs.readFileSync(path.join(f.project,feature,name),'utf8')]));
function changeFixture(t){
  const f=fixture(t);const tail='\n\n| 日期 | 版本 | 说明 |\n| --- | --- | --- |\n| 2026-12-01 | v1 | 初始 |\n';
  for(const name of ['1.guide','2.other']){fs.mkdirSync(path.join(f.project,name));
    for(const doc of draft.features[0].documents)fs.writeFileSync(path.join(f.project,name,doc.path),doc.content+tail);}
  f.row='| 2026-12-01 | v1 | 初始 |';f.row2=`${f.row}\n| 2026-12-24 | v2 | 增加卸载说明 |`;
  f.requirement=[{file:'1.guide/requirements.md',before:'Document setup.',after:'Document setup and $& removal.'},{file:'1.guide/requirements.md',before:f.row,after:f.row2}];
  f.task=[{file:'1.guide/tasks.md',before:'  - 范围: `README.md`',after:'  - 范围: `README.md`\n- [ ] T-002: [NEW] Document removal\n  - 范围: `README.md`'},{file:'1.guide/tasks.md',before:f.row,after:f.row2}];
  f.input={summary:'增加卸载说明；没有已完成任务受影响',testCasesReason:'no_observable_behavior',edits:[...f.requirement,...f.task]};
  f.change=(patch={})=>f.write('change.json',{...f.input,...patch});f.change();
  Object.assign(f.plan,{change:'1.guide',contextChecks:[{id:'node',command:[process.execPath,'--version']}],
    contextJudgements:{'1.guide':Object.fromEntries(pending.map(id=>[id,'passed']))}});
  return f;
}
test('change: one command takes text edits to the confirmation stop, and only decision plus save_draft write the specs',t=>{
  const f=changeFixture(t),original=savedDocs(f);
  const temporary=()=>fs.readdirSync(os.tmpdir()).filter(name=>/^cm-prd-change-[A-Za-z0-9]{6}$/.test(name)),before=new Set(temporary());
  f.plan.permissions=['--allow-spec-write'];
  const run=f.drive('change');assert.equal(run.status,0,run.stderr);const result=run.json.result;
  assert.equal(result.stage,'change_confirmation');assert.equal(result.selfCheck.status,'pass');assert.equal(result.confirmation,null);
  assert.deepEqual(result.changedFiles.map(file=>file.path),['1.guide/requirements.md','1.guide/tasks.md']);
  assert.match(run.stderr,/已停在确认，规格还没有改/);assert.deepEqual(savedDocs(f),original);
  assert.deepEqual(sessions(f),[result.runId]);assert.equal(result.fullResult,path.join(f.answers,'change-result.json'));
  assert.deepEqual(temporary().filter(name=>!before.has(name)&&fs.existsSync(path.join(os.tmpdir(),name,'plan.json'))
    &&fs.readFileSync(path.join(os.tmpdir(),name,'plan.json'),'utf8').includes(f.project)),[],'the private working copy is removed');
  f.plan.session=result.runId;
  // Asked again with the same edits it shows the same proposal; with other edits it does not pretend.
  const again=f.drive('change');assert.equal(again.status,0,again.stderr);assert.equal(again.json.result.proposal.proposalDigest,result.proposal.proposalDigest);
  f.change({edits:[...f.input.edits,{file:'1.guide/tasks.md',before:'Document removal',after:'Document clean removal'}]});
  const other=f.drive('change');assert.equal(other.status,2);assert.match(other.stderr,/提案已经生成.*不一致.*cancel/s);
  // Specs edited by hand after drafting: the stop is not reported as ready to confirm.
  const design=path.join(f.project,'1.guide/design.md');f.change();fs.appendFileSync(design,'\nhand edit');
  const stale=f.drive('change');assert.equal(stale.status,2);assert.match(stale.stderr,/提案已失效/);assert.doesNotMatch(stale.stderr,/已停在确认/);
  fs.writeFileSync(design,original['design.md']);
  f.plan.request={proposalDigest:result.proposal.proposalDigest,approved:true,allowUserCaseChanges:false};
  assert.equal(f.drive('decision').status,0);assert.deepEqual(savedDocs(f),original);
  const saved=f.drive('save_draft');assert.equal(saved.status,0,saved.stderr);
  assert(savedDocs(f)['requirements.md'].includes('Document setup and $& removal.'));assert(savedDocs(f)['tasks.md'].includes('T-002: [NEW]'));
  assert.equal(savedDocs(f)['design.md'],original['design.md']);assert.deepEqual(savedDocs(f,'2.other'),original);
});
test('change: an edit that cannot be used is refused with its reason before any session exists',t=>{
  const f=changeFixture(t),edit=(file,before,after='x')=>({edits:[{file:`${file}`,before,after}]});
  const refused=(pattern,patch={},plan={})=>{f.change(patch);const run=f.drive('change',plan);
    assert.equal(run.status,2,run.stderr);assert.match(run.stderr,pattern);assert.deepEqual(sessions(f),[]);};
  refused(/找不到/,edit('1.guide/requirements.md','No such text'));
  refused(/不止一处/,edit('1.guide/tasks.md','| ---'));
  refused(/不止一处/,edit('1.guide/requirements.md','##'));
  refused(/只能是 1\.guide\//,edit('2.other/requirements.md','Document setup.'));
  refused(/只能是 1\.guide\//,edit('1.guide/../2.other/tasks.md','T-001'));
  refused(/不存在/,edit('1.guide/test-cases.json','x'));
  refused(/互相抵消/,{edits:[{file:'1.guide/tasks.md',before:'T-001',after:'T-009'},{file:'1.guide/tasks.md',before:'T-009',after:'T-001'}]});
  refused(/prd_change_version_history_missing/,{edits:[f.requirement[0]]});
  refused(/prd_change_version_history_missing/,{edits:[f.task[0]]});
  refused(/prd_change_task_history_missing/,{edits:[{file:'1.guide/tasks.md',before:'T-001: Update guide',after:'T-001: Rewrite guide'},f.task[1]]});
  refused(/testCasesReason/,{testCasesReason:undefined});
  refused(/格式是/,{edits:[]});refused(/格式是/,{note:'x'});
  refused(new RegExp(`1\\.guide\\.${pending[1]}、1\\.guide\\.${pending[2]}`),{},{contextJudgements:{'1.guide':{...f.plan.contextJudgements['1.guide'],[pending[1]]:undefined,[pending[2]]:'maybe'}}});
  refused(/contextChecks/,{},{contextChecks:[]});
  refused(/需要 PLAN\.change/,{},{change:undefined});
  fs.rmSync(path.join(f.answers,'change.json'));const missing=f.drive('change');assert.equal(missing.status,2);assert.match(missing.stderr,/文件不存在/);
});
test('change: a failed self-check stops the command; the same session takes corrected tasks but not another requirement',t=>{
  const f=changeFixture(t),original=savedDocs(f);f.plan.contextJudgements['1.guide'][pending[0]]='failed';
  // A session begun step by step is continued from the stage it stopped at.
  f.write('analyze.json',{status:'analyzed',summary:'Change need',openQuestions:[]});
  const begun=f.drive('start');assert.equal(begun.json.result.stage,'change_requirements',begun.stderr);f.plan.session=begun.json.result.runId;
  const failed=f.drive('change');assert.equal(failed.status,2,failed.stderr);
  assert.equal(failed.json.result.stage,'change_check_failed');assert.deepEqual(failed.json.result.selfCheck.failed.map(check=>check.id),[pending[0]]);
  assert.match(failed.stderr,/没过自检/);assert(failed.stderr.includes(`PLAN.session = ${failed.json.result.runId}`));
  assert.equal(failed.json.result.runId,f.plan.session);f.plan.contextJudgements['1.guide'][pending[0]]='passed';
  f.change({edits:[{...f.requirement[0],after:'Document setup and purge.'},f.requirement[1],...f.task]});
  const moved=f.drive('change');assert.equal(moved.status,2);assert.match(moved.stderr,/已收下 1\.guide\/requirements\.md，不能再改.*cancel/s);
  f.change({edits:[...f.requirement,{...f.task[0],after:f.task[0].after.replace('Document removal','Document removal steps')},f.task[1]]});
  const fixed=f.drive('change');assert.equal(fixed.status,0,fixed.stderr);assert.equal(fixed.json.result.stage,'change_confirmation');
  assert.equal(fixed.json.result.round,2);assert.match(JSON.stringify(fixed.json.result.changedFiles),/Document removal steps/);
  assert.deepEqual(sessions(f),[f.plan.session]);assert.deepEqual(savedDocs(f),original);
});
test('change: never answers a question waiting for the user, forwards no write permission and knows its limits',t=>{
  const f=changeFixture(t);f.write('analyze.json',{status:'question',question:'旧说明要删吗？'});
  const asked=f.drive('start');assert.equal(asked.json.result.stage,'awaiting_user',asked.stderr);f.plan.session=asked.json.result.runId;
  const before=fs.readFileSync(f.store(f.plan.session),'utf8'),refused=f.drive('change');
  assert.equal(refused.status,2);assert.match(refused.stderr,/等用户回答，change 不能代答/);assert.equal(fs.readFileSync(f.store(f.plan.session),'utf8'),before);
  // The same holds for a question asked while drafting, which leaves the stage name unchanged.
  f.write('analyze.json',{status:'analyzed',summary:'Change need',openQuestions:[]});assert.equal(f.drive('advance').json.result.stage,'change_requirements');
  f.write('generate.json',{status:'question',question:'卸载要保留配置吗？'});
  assert.equal(f.drive('advance').json.result.stage,'change_requirements');
  const drafting=f.drive('change');assert.equal(drafting.status,2,drafting.stdout);assert.match(drafting.stderr,/等用户回答，change 不能代答/);
  assert.deepEqual(changeStepPlan({plan:{change:'1.guide',permissions:['--execution-optimizations','--allow-spec-write','--allow-review-write','--allow-disposition-write','--allow-review-abandon']}}).permissions,
    ['--execution-optimizations']);
  const input={before:inspectPrdChangeSnapshot(f.project),directory:'1.guide',input:f.input,config:loadConfig({projectRoot:f.project})};
  const planned=planPrdChangeReplies(input);
  assert.throws(()=>planPrdChangeReplies({...input,userCasesProvided:true}),/prd_user_cases_missing/);
  assert.equal(prdChangeSessionConflict({stage:'change_check_failed',round:1},planned),null);
  assert.match(prdChangeSessionConflict({stage:'change_check_failed',round:2},planned),/两次任务稿/);
});
test('revise_product_decision: a changed answer keeps the session, drops the unsaved draft and is refused once saved',t=>{
  const f=fixture(t);f.write('analyze.json',analyzed);
  const start=f.drive('start');assert.equal(start.status,0,start.stderr);f.plan.session=start.json.result.runId;
  f.write('generate.json',draft);assert.equal(f.drive('advance').json.result.stage,'draft_ready');
  const revise=(patch={})=>f.drive('revise_product_decision',{request:{id:'PD-1',decision:'只交付安装说明',userWords:'先只要安装说明',...patch}});
  const unknown=revise({id:'PD-9'});assert.equal(unknown.status,2);assert.match(unknown.stderr,/没有编号为 PD-9 的产品决定；可改的编号：PD-1/);
  const same=revise({decision:'按需求文档范围交付'});assert.equal(same.json.result.reason,'prd_decision_unchanged',same.stderr);
  const revised=revise();assert.equal(revised.status,0,revised.stderr);const result=revised.json.result;
  assert.equal(result.stage,'analysis_ready');assert.equal(result.draft,null);assert.equal(result.selfCheckRound,0);
  assert.deepEqual(result.decisionRevisions,[{id:'PD-1',from:{decision:'按需求文档范围交付',source:'document'},to:'只交付安装说明',userWords:'先只要安装说明',stage:'draft_ready',selfCheckRound:1}]);
  // The old decision line no longer satisfies the draft check; the revised one does.
  const stale=f.drive('advance');assert.equal(stale.status,2);assert.match(stale.stderr,/prd_ai_draft_decision_not_recorded/);
  const next=structuredClone(draft);next.features[0].documents[0].content=next.features[0].documents[0].content.replace('- PD-1 按需求文档范围交付','- PD-1 只交付安装说明');
  f.write('generate.json',next);assert.equal(f.drive('advance').json.result.stage,'draft_ready');
  f.plan.contextChecks=[{id:'node',command:[process.execPath,'--version']}];f.plan.contextJudgements={'1.guide':Object.fromEntries(pending.map(id=>[id,'passed']))};
  assert.equal(f.drive('advance').json.result.stage,'self_check_reported_passed');
  f.plan.permissions=['--allow-spec-write'];const saved=f.drive('save_draft');assert.equal(saved.status,0,saved.stderr);
  const late=revise({decision:'全部交付'});assert.equal(late.json.result.reason,'prd_decision_revision_saved',late.stderr);
  assert.match(savedDocs(f)['requirements.md'],/PD-1 只交付安装说明/);
});

test('revise_product_decision: a design-first batch is told to hand in the design again, not a whole draft',t=>{
  const f=fixture(t);f.write('analyze.json',analyzed);
  const start=f.drive('start');assert.equal(start.status,0,start.stderr);f.plan.session=start.json.result.runId;
  const [feature]=draft.features;f.write('generate.json',{status:'design',summary:'Design',features:[{name:feature.name,documents:feature.documents.filter(doc=>doc.path!=='tasks.md')}]});
  const designed=f.drive('plan_design');assert.equal(designed.json?.result.stage,'design_ready',designed.stderr);
  const revised=f.drive('revise_product_decision',{request:{id:'PD-1',decision:'只交付安装说明',userWords:'先只要安装说明'}});
  assert.equal(revised.json.result.stage,'analysis_ready',revised.stderr);
  const whole=f.drive('advance');assert.equal(whole.status,2);assert.match(whole.stderr,/用 plan_design，不能用 advance/);
});
