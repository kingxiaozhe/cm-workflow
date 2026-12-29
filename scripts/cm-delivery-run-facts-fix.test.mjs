// What the delivery manifest states about a cm-fix run straight from its journal
// (runtime/js/cm-ai/delivery-run-facts.mjs): the directory it reproduced the defect in, the
// files it may write, and what its reviews concluded. Approvals, rejections, the added tests,
// the lesson written back and the reports come from real runs; shapes no real run writes on
// demand are resealed copies of those journals that still pass readExecutionSnapshot.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {openFixExecution} from '../runtime/js/cm-fix/execution.mjs';
import {createFixHost} from '../runtime/js/cm-fix/host.mjs';
import {createFixReviewHost} from '../runtime/js/cm-fix/host-review.mjs';
import {configFingerprint} from '../runtime/js/cm-ai/codex-config.mjs';
import {readRunFacts} from '../runtime/js/cm-ai/delivery-run-facts.mjs';
import {readExecutionSnapshot} from '../runtime/js/cm-ai/execution-snapshot.mjs';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'cm-run-fix-home-'));
process.env.CM_WORKFLOW_HOME=path.join(home,'home');process.env.CM_WORKFLOW_LOG_HOME=path.join(home,'logs');
process.on('exit',()=>fs.rmSync(home,{recursive:true,force:true}));
const DELIVERY=fileURLToPath(new URL('./cm-delivery.mjs',import.meta.url));
const REPOSITORY='fix-facts-fixture',RUN='fix-facts',TASK='T-FIX-value',REPORT=round=>`.reviews/fix-value-${TASK}-r${round}.md`;
const NO_SCOPE={state:'unreadable',paths:null,revisions:null},NO_REVIEW={state:'unreadable',last:null,everRejected:null};
const NO_REPORT={path:null,state:'unreadable'},NOT_APPLICABLE={state:'not_applicable'};
const recorded=(findings,{verdict='approved',round=1,everRejected=false}={})=>({state:'recorded',last:{verdict,round,findings},everRejected});
const present=round=>({path:REPORT(round),state:'present'});
const storeFile=(specsDir,runId)=>path.join(specsDir,'.reviews','.execution',runId,'state.json');
const readStore=({specsDir},runId=RUN)=>JSON.parse(fs.readFileSync(storeFile(specsDir,runId),'utf8'));
const find=(records,id)=>{const row=records.find(record=>record.id===id);assert.ok(row,`${id} is recorded`);return row;};

// Everything under a directory, files by content.
function contents(root){
  const seen={};
  for(const entry of fs.readdirSync(root,{recursive:true,withFileTypes:true})){
    const file=path.join(entry.parentPath,entry.name);
    seen[path.relative(root,file)]=entry.isFile()?createHash('sha256').update(fs.readFileSync(file)).digest('hex'):'not a file';
  }
  return seen;
}
// TC-017: every reading in this file goes through here, the first one included.
function readingOnly({specsDir,codeProject},read){
  const before=[contents(specsDir),contents(codeProject)],result=read();
  assert.deepEqual([contents(specsDir),contents(codeProject)],before,'the manifest reads only');
  return result;
}
const manifestText=(run,...flags)=>readingOnly(run,()=>{
  const shown=spawnSync(process.execPath,[DELIVERY,'manifest','--specs',run.specsDir,'--code-project',run.codeProject,'--repository',REPOSITORY,...flags],{encoding:'utf8'});
  assert.equal(shown.status,0,shown.stderr);return shown.stdout;
});
// The rows of `otherRuns` by run id, as the manifest command prints them.
const rowsOf=run=>Object.fromEntries(JSON.parse(manifestText(run,'--json')).otherRuns.map(row=>[row.runId,row]));
const factsOf=(run,runId=RUN)=>readingOnly(run,()=>
  readRunFacts({snapshot:readExecutionSnapshot({specsRoot:run.specsDir,identity:{repositoryId:REPOSITORY,runId}}),specsRoot:run.specsDir}));

// One real cm-fix run, stopped short of its closeout: real files, commands, owner and host;
// only the model answers are synthetic. The diagnosis names three modules, so the root cause
// is reviewed first. verdicts: what the reviewer answers, the cause review first.
async function fixRun(t,{verdicts,lesson=false}){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-run-fix-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const codeProject=path.join(root,'app'),specsDir=path.join(root,'specs');
  fs.mkdirSync(codeProject);fs.mkdirSync(specsDir);
  const write=(name,text)=>fs.writeFileSync(path.join(codeProject,name),text);
  write('value.mjs','export const value=1;');
  write('red.mjs',"import {value} from './value.mjs';if(value!==2){console.error('BUG');process.exit(1)}");
  write('existing.mjs',"import {value} from './value.mjs';if(typeof value!=='number')process.exit(1)");
  write('requirements.md','Value should be 2.');
  write('.cm-workflow.json',JSON.stringify({version:1,policies:{delivery:'diff'}}));
  const identity={repositoryId:REPOSITORY,runId:RUN,taskId:TASK,attempt:1},command=[process.execPath,'red.mjs'];
  const failing={cwd:codeProject,command,expectedFailure:{exitCode:1,outputIncludes:'BUG'},timeoutMs:10000};
  const config={identity,defect:'Value must be 2',reproduction:failing,redTest:{...failing,testFiles:['red.mjs']},
    baseline:{cwd:codeProject,testFiles:['existing.mjs'],commands:[{id:'existing',command:[process.execPath,'existing.mjs']}],timeoutMs:10000},
    repair:{scope:['value.mjs'],requirements:['requirements.md']}};
  const permissions=['cause-review','reproduction','red-test','baseline','repair','regression','learning-writeback','final-review','test-author'].map(name=>`--allow-${name}`);
  const review={model:'synthetic',disabledSkills:[],preflight:{passed:true,cli_model:'synthetic',prompt_transport:'stdin',
    config_fingerprint:configFingerprint({cwd:codeProject,model:'synthetic',disabledSkills:[]})}};
  let reviews=0,repairs=0;
  const reviewHost=createFixReviewHost({codeProject,hostContextId:'fix-host',review,permissions,workerFactory:()=>async({prompt},{onEvent})=>{
    const verdict=verdicts[reviews++],data=JSON.parse(prompt.split('<cm-review-data-json>\n')[1]);
    for(const event of [{event:'thread.started',provider_thread:`fix-review-${reviews}`},{event:'turn.started',item_type:null},
      {event:'item.completed',item_type:'agent_message'},{event:'turn.completed',item_type:null},
      {event:'process_closed',exit_code:0,signal:null,timed_out:false}])onEvent(event);
    return {status:'succeeded',value:{verdict,packageDigest:data.reviewPackage.packageDigest,examinedPaths:data.examinedPaths,
      findings:verdict==='approved'?[]:[{id:'F1',severity:'P2',path:'value.mjs',message:'Synthetic finding',evidence:'Fixture'}],summary:'Synthetic'}};}});
  const bridge={async call(kind){
    if(kind==='fix_diagnose')return {status:'diagnosed',rootCause:'Wrong constant',plan:'Change 1 to 2',affectedPaths:['value.mjs'],
      affectedModules:['value','two','three'],crossLayer:false,investigation:{discardedAlternatives:[],boundaryAnalysis:null}};
    if(kind==='fix_test_author'){write('boundary.mjs',"import {value} from './value.mjs';if(!Number.isInteger(value))process.exit(3)");return {outcome:'authored'};}
    if(kind==='fix_repair'){write('value.mjs',`export const value=2; // ${++repairs}`);return {outcome:'repaired'};}
    if(kind==='fix_retrospective')return lesson?{status:'lesson_candidate',candidates:[{classification:'memory_only',
      trigger:'Repeated value bug',action:'Check constants',evidence:['requirements.md']}],reason:null}:{status:'no_new_lesson',candidates:[],reason:null};
    throw new Error(kind);}};
  const learning={contextDigest:digest([]),files:[],application:{contextDigest:digest([]),status:'no_relevant_lesson',summary:'No fixture instructions'}};
  const {identity:omitted,...settings}=config,configuration={hostContextId:'fix-host',...settings,causeReview:reviewHost.reviewer};
  const owner=openFixExecution({specsRoot:specsDir,identity,configuration,create:true},{...reviewHost.execution,bridge,prepare:async()=>learning});
  let stage;
  try{
    const host=createFixHost({owner,config:{...config,specsRoot:specsDir},permissions,authority:reviewHost.authority,finalAuthority:reviewHost.finalAuthority});
    const tests={testFiles:['boundary.mjs'],command:[process.execPath,'boundary.mjs'],reason:'Boundary not covered by round 1',findingIds:['F1']};
    const steps=['advance','cause_review'],closing=['regression','retrospective',...(lesson?['learning_writeback']:[]),'handoff','final_review','publish_review'];
    if(verdicts.length>1)steps.push('red_test','baseline','repair',...closing);
    if(verdicts.length>2)steps.push({operation:'prepare_revision',tests},'author_tests','revision_test_check','repair',...closing);
    if(verdicts.length>1)steps.push('check_n5');
    for(const [index,step] of steps.entries()){
      const request=typeof step==='string'?{operation:step}:step,result=await host.handle({requestId:`step-${index}`,...request});
      assert(!result?.error&&!result?.reason,`${request.operation}: ${JSON.stringify(result)?.slice(0,600)}`);
    }
    ({stage}=owner.status());
  }finally{owner.close();}
  assert.equal(reviews,verdicts.length);
  return {codeProject,specsDir,stage};
}
// A copy of a real journal under another run id with something changed, resealed the way the
// store seals it; every reader here opens it through readExecutionSnapshot.
function resealedCopy(run,copyId,change){
  const {revision,...store}=readStore(run);
  assert.equal(Object.hasOwn(store,'storageEncoding'),false);
  store.identity={...store.identity,runId:copyId};change(store.records);
  store.records.forEach((record,index)=>{
    const {digest:dropped,...body}=record;body.seq=index+1;body.previousDigest=index?store.records[index-1].digest:null;
    store.records[index]={...body,digest:digest(body)};
  });
  const file=storeFile(run.specsDir,copyId);
  fs.mkdirSync(path.dirname(file),{mode:0o700});
  fs.writeFileSync(file,JSON.stringify({...store,revision:digest(store)})+'\n',{mode:0o600});
}
let copies=0;
const changedFacts=(run,change)=>{const id=`copy-${++copies}`;resealedCopy(run,id,change);return factsOf(run,id);};
const add=(id,payload={})=>records=>{records.push({...records.at(-1),id,kind:'result',payload});};
const drop=id=>records=>{records.splice(records.indexOf(find(records,id)),1);};
const rename=(from,to)=>records=>{find(records,from).id=to;};
const configure=change=>records=>change(records[0].payload.configuration);
const conclude=(id,change)=>records=>change(find(records,id).payload.observation.result);

test('a fix run states its reproduction directory, its repair scope with its red test, and the approval its gate accepted',async t=>{
  const run=await fixRun(t,{verdicts:['approved','approved']}),{specsDir,codeProject}=run;
  assert.equal(run.stage,'post_review_regression_required');
  // TC-017: a specs root nothing has read yet; the text output first, then --json.
  assert.match(manifestText(run),/fix-facts fix_not_delivered/);
  const row=rowsOf(run)[RUN],{configuration}=readStore(run).records[0].payload;
  assert.equal(row.kind,'fix');assert.equal(row.state,'fix_not_delivered');assert.equal(row.where,'here');assert.equal(row.repositoryId,REPOSITORY);
  // TC-010. The run also recorded an application of lessons (fix-learning-...), which writes nothing.
  assert.ok(readStore(run).records.some(record=>/^fix-learning-\d+-/.test(record.id)));
  assert.equal(configuration.reproduction.cwd,codeProject);assert.deepEqual(row.codeRoot,{state:'recorded',path:codeProject});
  assert.deepEqual(configuration.baseline.testFiles,['existing.mjs']);
  assert.deepEqual(row.scope,{state:'recorded',paths:['red.mjs','value.mjs'],revisions:0});
  assert.deepEqual(row.committed,NOT_APPLICABLE);
  // The root-cause report is on disk beside it and is not the one pointed at.
  assert.ok(configuration.causeReview);assert.ok(fs.existsSync(path.join(specsDir,'.reviews','fix-value-cause-r1.md')));
  assert.deepEqual(row.review,recorded(present(1)));

  // The code root and the scope are read independently, and only from their exact shapes.
  const codeRootOf=change=>changedFacts(run,configure(change)).codeRoot;
  for(const cwd of ['','/work/\napp',7,null])
    assert.deepEqual(codeRootOf(value=>{value.reproduction.cwd=cwd;}),{state:'unreadable',path:null});
  assert.deepEqual(codeRootOf(value=>{value.reproduction.cwd='/work/gone';}),{state:'recorded',path:'/work/gone'});
  const scopeOf=change=>changedFacts(run,configure(change)).scope;
  for(const testFiles of ['red.mjs',null,[''],['red.mjs',1],['a\tb']])
    assert.deepEqual(scopeOf(value=>{value.redTest.testFiles=testFiles;}),NO_SCOPE);
  for(const scope of [[],['value.mjs',''],['a\u0000b'],null])assert.deepEqual(scopeOf(value=>{value.repair.scope=scope;}),NO_SCOPE);
  assert.deepEqual(scopeOf(value=>{value.redTest.testFiles=[];}),{state:'recorded',paths:['value.mjs'],revisions:0});
  assert.deepEqual(scopeOf(value=>{delete value.redTest;}),{state:'recorded',paths:['value.mjs'],revisions:0});

  // An exception inside one reader costs that fact only.
  const {codeRoot,...others}=changedFacts(run,configure(value=>{delete value.reproduction;}));
  assert.deepEqual(codeRoot,{state:'unreadable',path:null});
  assert.deepEqual(others,{scope:row.scope,committed:row.committed,review:row.review});
  const broken=changedFacts(run,records=>{find(records,'fix-final-result').payload=null;});
  assert.deepEqual(broken,{codeRoot:row.codeRoot,scope:row.scope,committed:row.committed,review:NO_REVIEW});

  // A fix run made for a QA failure and an archived one are read by the same rules.
  resealedCopy(run,'qa-child',configure(value=>{value.qaSource={};}));
  resealedCopy(run,'archived',configure(value=>{value.archiveMode='bare';}));
  const rows=rowsOf(run);
  for(const [runId,state] of [['qa-child','qa_fix_child'],['archived','fix_archive']]){
    assert.equal(rows[runId].state,state);
    for(const fact of ['codeRoot','scope','committed','review'])assert.deepEqual(rows[runId][fact],row[fact]);
  }
});

test('tests added halfway count as one scope revision, and a rejection stays on record after the approval',async t=>{
  const run=await fixRun(t,{verdicts:['approved','changes_requested','approved']});
  assert.equal(run.stage,'revision_post_review_regression_required');
  // TC-017, on a journal holding a test plan.
  assert.match(manifestText(run),/fix-facts fix_not_delivered/);
  const row=rowsOf(run)[RUN];
  // TC-011
  assert.deepEqual(row.scope,{state:'recorded',paths:['boundary.mjs','red.mjs','value.mjs'],revisions:1});
  assert.deepEqual(row.review,recorded(present(2),{round:2,everRejected:true}));assert.deepEqual(row.committed,NOT_APPLICABLE);

  // The plan may also arrive in a record of its own; either way it must be a readable list.
  const late=changedFacts(run,records=>{
    const prepared=find(records,'fix-revision-prepared'),{tests}=prepared.payload;delete prepared.payload.tests;
    records.splice(records.indexOf(prepared)+1,0,{...prepared,id:'fix-revision-tests-prepared',payload:{revisionDigest:digest(prepared.payload),tests}});
  });
  assert.deepEqual(late.scope,row.scope);
  for(const testFiles of [[],null,'boundary.mjs',['boundary.mjs','']])
    assert.deepEqual(changedFacts(run,records=>{find(records,'fix-revision-prepared').payload.tests.testFiles=testFiles;}).scope,NO_SCOPE);
  assert.deepEqual(changedFacts(run,records=>{find(records,'fix-revision-prepared').payload.tests=null;}).scope,NO_SCOPE);
  assert.deepEqual(changedFacts(run,add('fix-revision-tests-prepared',{})).scope,NO_SCOPE);
  // A preparation that is no object may have held a plan, so it is not one "without added tests".
  for(const payload of [null,[],'tests',7])for(const id of ['fix-revision-prepared','fix-revision-tests-prepared'])
    assert.deepEqual(changedFacts(run,records=>{const record=find(records,'fix-revision-prepared');record.id=id;record.payload=payload;}).scope,NO_SCOPE,`${id} ${JSON.stringify(payload)}`);
  // A plan may rewrite the red test: the path is listed once.
  assert.deepEqual(changedFacts(run,records=>{find(records,'fix-revision-prepared').payload.tests.testFiles=['boundary.mjs','red.mjs'];}).scope,row.scope);
  // A lesson written back in the revision adds AGENTS.md and is no revision.
  assert.deepEqual(changedFacts(run,add('fix-revision-learning-writeback-intent')).scope,
    {state:'recorded',paths:['AGENTS.md','boundary.mjs','red.mjs','value.mjs'],revisions:1});

  // The second round has a gate record of its own; the first round's does not vouch for it.
  assert.deepEqual(changedFacts(run,drop('fix-revision-n5-result')).review,NO_REVIEW);
  assert.deepEqual(changedFacts(run,rename('fix-revision-n5-result','fix-n5-result')).review,NO_REVIEW);
  // A second round that ended without a conclusion, or was dispatched again, leaves the numbering intact.
  const lost=changedFacts(run,conclude('fix-revision-final-result',result=>{result.status='failed';delete result.value;}));
  assert.deepEqual(lost.review,recorded(present(1),{verdict:'changes_requested',everRejected:true}));
  for(const id of ['fix-revision-final-retry-result','fix-revision-final-retry-2-result'])
    assert.deepEqual(changedFacts(run,rename('fix-revision-final-result',id)).review,row.review);
  // The same real conclusion under an id the replay does not have is not interpreted.
  for(const id of ['fix-revision-final-retry-3-result','fix-revision-final-recovery-result'])
    assert.deepEqual(changedFacts(run,rename('fix-revision-final-result',id)).review,NO_REVIEW,id);
  // Rejected again in round 2: no gate is asked for.
  assert.deepEqual(changedFacts(run,conclude('fix-revision-final-result',result=>{result.value.verdict='blocked';})).review,
    recorded(present(2),{verdict:'blocked',round:2,everRejected:true}));
});

test('a lesson written back, a rejected root cause and conclusions this version does not interpret',async t=>{
  // TC-012, archive A: this run really wrote its lesson into AGENTS.md.
  const taught=await fixRun(t,{verdicts:['approved','approved'],lesson:true});
  assert.ok(fs.existsSync(path.join(taught.codeProject,'AGENTS.md')));
  const lesson=rowsOf(taught)[RUN];
  assert.deepEqual(lesson.scope,{state:'recorded',paths:['AGENTS.md','red.mjs','value.mjs'],revisions:0});
  assert.deepEqual(lesson.review,recorded(present(1)));

  // Archive B: the root cause was turned down and no code review has concluded.
  const refused=await fixRun(t,{verdicts:['changes_requested']});
  assert.equal(refused.stage,'rediagnosis_required');
  const cause=rowsOf(refused)[RUN];
  assert.deepEqual(cause.review,{state:'none',last:null,everRejected:true});
  assert.deepEqual(cause.scope,{state:'recorded',paths:['red.mjs','value.mjs'],revisions:0});
  // Dispatched again, or asked again after a new diagnosis, the rejection is recorded under another id.
  for(const id of ['fix-cause-retry-result','fix-cause-retry-2-result','fix-cause-rediagnosis-result','fix-cause-rediagnosis-retry-result','fix-cause-rediagnosis-retry-2-result'])
    assert.deepEqual(changedFacts(refused,rename('fix-cause-result',id)).review,cause.review,id);
  assert.deepEqual(changedFacts(refused,conclude('fix-cause-result',result=>{result.value.verdict='approved';})).review,{state:'none',last:null,everRejected:false});
  assert.deepEqual(changedFacts(refused,conclude('fix-cause-result',result=>{result.value.verdict='unsure';})).review,NO_REVIEW);
  assert.deepEqual(changedFacts(refused,conclude('fix-cause-result',result=>{result.status='failed';delete result.value;})).review,{state:'none',last:null,everRejected:false});

  // Archives C, D and E, as the command prints them.
  resealedCopy(taught,'recovered',add('fix-verification-recovery-prepared'));
  resealedCopy(taught,'reconciled',add(`fix-review-receipt-${'a'.repeat(24)}`));
  resealedCopy(taught,'bad-scope',configure(value=>{value.repair.scope='value.mjs';}));
  resealedCopy(taught,'no-gate',drop('fix-n5-result'));
  const rows=rowsOf(taught);
  assert.deepEqual(rows.recovered.review,NO_REVIEW);assert.deepEqual(rows.reconciled.review,NO_REVIEW);
  assert.deepEqual(rows['bad-scope'].scope,NO_SCOPE);assert.deepEqual(rows['bad-scope'].review,lesson.review);
  assert.deepEqual(rows['no-gate'].review,NO_REVIEW);assert.deepEqual(rows['no-gate'].scope,lesson.scope);

  const reviewOf=change=>changedFacts(taught,change).review;
  // The other forms of the same: a reconciled record, a result carrying a receipt, a real conclusion under an id the replay does not have.
  assert.deepEqual(reviewOf(add(`fix-review-reconciled-${'a'.repeat(24)}`)),NO_REVIEW);
  assert.deepEqual(reviewOf(records=>{find(records,'fix-final-result').payload.reconciliationReceipt=null;}),NO_REVIEW);
  for(const id of ['fix-final-retry-result','fix-final-recovery-0-result'])
    assert.deepEqual(reviewOf(rename('fix-final-result',id)),NO_REVIEW,id);
  // The gate counts only when it approved, and only after the conclusion it accepts.
  assert.deepEqual(reviewOf(records=>{find(records,'fix-n5-result').payload.gate.outcome='blocked';}),NO_REVIEW);
  assert.deepEqual(reviewOf(records=>{records.splice(records.indexOf(find(records,'fix-final-result')),0,...records.splice(records.indexOf(find(records,'fix-n5-result')),1));}),NO_REVIEW);
  assert.deepEqual(reviewOf(conclude('fix-final-result',result=>{result.value.verdict='unsure';})),NO_REVIEW);
  // A recovered first round is still the first round, and a root cause turned down before the approval stays on record.
  for(const id of ['fix-final-recovery-result','fix-final-recovery-2-result'])assert.deepEqual(reviewOf(rename('fix-final-result',id)),lesson.review);
  assert.deepEqual(reviewOf(conclude('fix-cause-result',result=>{result.value.verdict='changes_requested';})),recorded(present(1),{everRejected:true}));
  // The round is the run's own attempt; without a usable one there is no round to state.
  assert.deepEqual(reviewOf(records=>{records[0].payload.identity.attempt=3;}),recorded({path:REPORT(3),state:'missing'},{round:3}));
  assert.deepEqual(reviewOf(records=>{records[0].payload.identity.attempt=0;}),NO_REVIEW);

  // The report: named only for a proper fix task, and present only when it is this review's.
  for(const taskId of ['T-FIX-Value','T-001','T-FIX-../../x'])
    assert.deepEqual(reviewOf(records=>{records[0].payload.identity.taskId=taskId;}),recorded(NO_REPORT));
  assert.deepEqual(reviewOf(conclude('fix-final-result',result=>{result.value.packageDigest='f'.repeat(64);})),recorded(NO_REPORT));
  fs.rmSync(path.join(taught.specsDir,REPORT(1)));
  assert.deepEqual(factsOf(taught).review,recorded({path:REPORT(1),state:'missing'}));
});
