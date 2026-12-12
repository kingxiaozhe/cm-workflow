import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {configFingerprint} from '../runtime/js/cm-ai/codex-config.mjs';
import {openExecutionStore} from '../runtime/js/cm-ai/execution-store.mjs';
import {inspectFixExecutionHistory,openFixExecution} from '../runtime/js/cm-fix/execution.mjs';
import {isSupportedExecutionPlatform} from '../runtime/js/cm-ai/execution-platform.mjs';

const skip=!isSupportedExecutionPlatform();
const host=fileURLToPath(new URL('./cm-fix-host.mjs',import.meta.url));
const driver=fileURLToPath(new URL('./cm-fix-drive.mjs',import.meta.url));
const diagnosis={status:'diagnosed',rootCause:'Fixture value is stale',affectedPaths:['value.mjs'],
  affectedModules:['value'],crossLayer:false,plan:'Update the value.'};
const investigation={discardedAlternatives:[],boundaryAnalysis:null};
const walkthrough={timeoutMs:2000,flows:[{id:'check-value',modules:['value'],kind:'commands',
  steps:['Read the value'],expected:['The value is updated'],command:[process.execPath,'existing.mjs']}]};

function fixture(t){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-fix-closeout-preflight-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const code=path.join(root,'code'),specsRoot=path.join(root,'specs'),answers=path.join(root,'answers');
  for(const dir of [code,specsRoot,answers])fs.mkdirSync(dir);
  fs.writeFileSync(path.join(code,'value.mjs'),'export const value=1;');
  fs.writeFileSync(path.join(code,'red.mjs'),"console.error('BUG');process.exit(1);");
  fs.writeFileSync(path.join(code,'existing.mjs'),'process.exit(0);');
  const command=[process.execPath,'red.mjs'];
  const reproduction={cwd:code,command,expectedFailure:{exitCode:1,outputIncludes:'BUG'},timeoutMs:2000};
  const identity={repositoryId:'fixture',runId:'closeout-check',taskId:'T-FIX-small',attempt:1};
  const config={specsRoot,identity,defect:'Fixture value',reproduction,
    redTest:{...reproduction,testFiles:['red.mjs']},repair:{scope:['value.mjs'],requirements:['existing.mjs']},
    baseline:{cwd:code,testFiles:['existing.mjs'],commands:[{id:'existing',command:[process.execPath,'existing.mjs']}],timeoutMs:2000}};
  const write=(file,value)=>fs.writeFileSync(path.join(root,file),JSON.stringify(value));
  const model='fixture-reviewer';
  write('review.json',{model,disabledSkills:[],preflight:{passed:true,cli_model:model,prompt_transport:'stdin',
    config_fingerprint:configFingerprint({cwd:code,model,disabledSkills:[],promptTransport:'stdin'})}});
  write('plan.json',{config:'config.json',cwd:code,mode:'create',hostContext:'fixture-host',permissions:[],answers:'answers'});
  write('answers/learning.json',{status:'applied',summary:'Use the failing command as the reproduction.'});
  const run=args=>spawnSync(process.execPath,args,{cwd:root,input:'',encoding:'utf8',timeout:Number(process.env.CM_TEST_FIXTURE_TIMEOUT_MS??180000),
    env:{...process.env,CM_WORKFLOW_HOME:path.join(root,'home'),CM_WORKFLOW_LOG_HOME:path.join(root,'logs')}});
  return {config,root,specsRoot,write,run,state:path.join(specsRoot,'.reviews','.execution',identity.runId,'state.json')};
}

test('repair closeout requested at creation requires a walkthrough before the host writes any state',{skip},t=>{
  const f=fixture(t);
  f.write('config.json',f.config);
  const launch=(mode,flags)=>f.run([host,'serve','--config','config.json','--mode',mode,'--host-context','fixture-host',
    '--allow-reproduction','--review-config','review.json','--allow-repair',...flags]);
  const bad=launch('create',['--allow-finish']);
  assert.notEqual(bad.status,0,bad.stdout);
  assert.equal(JSON.parse(bad.stderr).error.code,'walkthrough_configuration_required');
  assert.equal(fs.existsSync(f.state),false);

  // The same partial configuration is legitimate when repair completion is not requested.
  const partial=launch('create',[]);
  assert.equal(partial.status,0,partial.stderr);assert.match(partial.stdout,/host_ready/);
  const before=fs.readFileSync(f.state);
  const resume=launch('resume',[]);
  assert.equal(resume.status,0,resume.stderr);assert.deepEqual(fs.readFileSync(f.state),before);
});

test('walkthrough can be configured at creation and separately authorized at execution',{skip},t=>{
  const f=fixture(t);
  f.write('config.json',{...f.config,walkthrough});
  const ok=f.run([host,'serve','--config','config.json','--mode','create','--host-context','fixture-host',
    '--allow-reproduction','--review-config','review.json','--allow-repair','--allow-finish']);
  assert.equal(ok.status,0,ok.stderr);assert.match(ok.stdout,/host_ready/);
});

for(const [field,answer] of [
  ['investigation',diagnosis],
  ['investigation.boundaryAnalysis',{...diagnosis,crossLayer:true,investigation}]
]){
  test(`a repair diagnosis lacking ${field} stops advance before the host starts`,{skip},t=>{
    const f=fixture(t);f.write('config.json',{...f.config,walkthrough});f.write('answers/diagnosis.json',answer);
    const result=f.run([driver,'--plan','plan.json','advance']);
    assert.notEqual(result.status,0,result.stdout);assert.ok(result.stderr.includes(field),result.stderr);
    assert.equal(fs.existsSync(f.state),false);
  });
}

for(const [answer,expected] of [
  [{...diagnosis,investigation},'red_test_required'],
  [{...diagnosis,status:'needs_evidence'},'observation'],
  [{...diagnosis,status:'design_change'},'cause_review_required']
]){
  test(`valid ${answer.status} keeps its normal driver route`,{skip},t=>{
    const f=fixture(t);f.write('config.json',{...f.config,walkthrough});f.write('answers/diagnosis.json',answer);
    const result=f.run([driver,'--plan','plan.json','advance']);
    assert.equal(result.status,0,result.stderr);assert.equal(JSON.parse(result.stdout).result.stage,expected);
    if(answer.status!=='diagnosed')return;
    // Rebuild the exact historical journal shape with a real reproduction result
    // and a diagnosis recorded before investigation was required for repair.
    const snapshot=JSON.parse(fs.readFileSync(f.state));
    const specsRoot=path.join(f.root,'legacy');fs.mkdirSync(specsRoot);
    const store=openExecutionStore({specsRoot,identity:snapshot.identity,fingerprints:snapshot.fingerprints,create:true});
    try{
      for(const {id,kind,payload} of snapshot.records){
        if(id==='fix-diagnose-result')delete payload.value.investigation;
        store.append({id,kind,payload,expectedRevision:store.snapshot().revision});
      }
    }finally{store.close();}
    const history=inspectFixExecutionHistory({specsRoot,identity:snapshot.identity});
    assert.equal(history.stage,'red_test_required');assert.equal(history.diagnosis.investigation,undefined);
  });
}

test('a direct host diagnosis cannot bypass the driver preflight',{skip},async t=>{
  const f=fixture(t);
  const {specsRoot,identity,...config}=f.config;
  const configuration={...config,hostContextId:'fixture-host',walkthrough};
  const bridge={call:async kind=>{assert.equal(kind,'fix_diagnose');return diagnosis;}};
  const owner=openFixExecution({specsRoot,identity,configuration,create:true},{bridge});
  try{
    await assert.rejects(owner.advance({authorized:true}),{code:'invalid_diagnosis'});
    const rows=JSON.parse(fs.readFileSync(f.state)).records;
    assert.ok(rows.some(row=>row.id==='fix-diagnose-intent'));
    assert.ok(!rows.some(row=>row.id==='fix-diagnose-result'));
  }finally{owner.close();}
});
