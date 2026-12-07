import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHostCheck} from '../runtime/js/cm-ai/host-check.mjs';
import {assertCheckCommandBatch,checkCommand} from './fixtures/check-command-log.mjs';

const identity={repositoryId:'fixture',runId:'fixture-run',taskId:'T-001',attempt:1};
function fixture(t){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-check-timing-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return root;
}

test('host-check complete events report integer milliseconds and zero for reuse without changing result bytes',async t=>{
  const cwd=fixture(t),progress=[];
  const command=[process.execPath,'-e',"setTimeout(()=>console.log('tests 3\\npass 3'),25)"];
  const check=createHostCheck({cwd,reuseDeclared:true,commands:[{id:'tests',command},{id:'alias',command,sameExecutionAs:'tests'}],
    onProgress:event=>{progress.push(event);}});
  const rows=await check({identity},{signal:new AbortController().signal});
  assert.equal(JSON.stringify(rows),JSON.stringify([
    {id:'tests',command,outcome:'passed',exitCode:0,evidence:'host check exited 0 (tests 3, pass 3)'},
    {id:'alias',command,outcome:'passed',exitCode:0,evidence:'same execution as tests; host check exited 0 (tests 3, pass 3)'},
  ]));
  assert.equal(progress.length,3);
  assert.deepEqual(progress[0],{phase:'start',id:'tests'});
  const {durationMs,...first}=progress[1];
  assert(Number.isSafeInteger(durationMs)&&durationMs>0);
  assert.deepEqual(first,{phase:'complete',id:'tests',outcome:'passed',exitCode:0});
  assert.deepEqual(progress[2],{phase:'complete',id:'alias',outcome:'passed',exitCode:0,durationMs:0,sameExecutionAs:'tests'});
});

test('project-owned checks emit one redacted log row per command in a shared batch including declared reuse',t=>{
  const root=fixture(t),codeProject=path.join(root,'code'),specsDir=path.join(root,'specs'),bin=path.join(root,'bin');
  for(const dir of [codeProject,specsDir,bin])fs.mkdirSync(dir);
  const sandbox=path.join(bin,'codex');
  // This fixture verifies host-owned dispatch and logging. The native sandbox
  // inventory covers OS enforcement separately.
  fs.writeFileSync(sandbox,`#!${process.execPath}\nconst {spawnSync}=require('node:child_process');
    if(process.argv[2]!=='sandbox')process.exit(3);
    const [program,...args]=process.argv.slice(process.argv.indexOf('--')+1);
    process.exitCode=spawnSync(program,args,{stdio:'inherit'}).status??1;`,{mode:0o700});
  const definition={codeProject,specsDir,feature:'1.work',identity,scope:['target.mjs'],requirements:['requirements.md']};
  const protection={timeoutMs:5000,checkCommands:[{id:'one',command:checkCommand},
    {id:'alias',command:checkCommand,sameExecutionAs:'one'}]};
  const module=new URL('../runtime/js/cm-ai/host-conversation-execution.mjs',import.meta.url).href;
  const policy=new URL('../runtime/js/cm-ai/execution-policy.mjs',import.meta.url).href;
  const source=`import {createConversationExecution} from ${JSON.stringify(module)};
    import {EXECUTION_POLICY_V1} from ${JSON.stringify(policy)};
    const bridge={call(){throw Error('protected checks must remain host-owned');}};
    const project=createConversationExecution(${JSON.stringify(definition)},'fixture-host',bridge,null,null,null,false,'claude',
      {protection:${JSON.stringify(protection)},executionPolicy:EXECUTION_POLICY_V1});
    const result=await project.check({identity:${JSON.stringify(identity)}},{signal:new AbortController().signal});
    process.stdout.write(JSON.stringify(result));`;
  const run=spawnSync(process.execPath,['--input-type=module','-e',source],{encoding:'utf8',timeout:15000,
    env:{...process.env,PATH:bin+path.delimiter+process.env.PATH}});
  assert.equal(run.status,0,run.stderr);
  assert.deepEqual(JSON.parse(run.stdout).map(row=>[row.id,row.outcome]),[['one','passed'],['alias','passed']]);
  assertCheckCommandBatch(specsDir,{runId:identity.runId,feature:definition.feature,task:identity.taskId,ids:['one','alias'],
    runtime:'claude',reused:{alias:'one'}});
});
