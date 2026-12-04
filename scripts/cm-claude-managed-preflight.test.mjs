// External report 2026-12 item 6: a managed environment can pin the API endpoint, so the Claude CLI
// starts but no message request reaches the loopback probe. The preflight keeps blocking; these tests
// cover the explanation at every entry. Ordinary inventory (not the native Codex-sandbox set), so the
// darwin-only entry tests run in the macOS CI job; the unit tests run everywhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {claudeProbeDiagnosis} from '../runtime/js/cm-ai/claude-probe-diagnosis.mjs';
import {preflightMissingReason} from '../runtime/js/cm-ai/host-conversation-execution.mjs';
import {claudeReviewFingerprint} from '../runtime/js/cm-ai/worker-claude.mjs';
import {buildManifest} from './cm-spec-manifest.mjs';
import {cli,protectedResultFixture} from './cm-ai-host-fixture.mjs';

const unreached={provider:'claude',passed:false,cli_started:true,message_requests:0,local_requests:1,process_code:'incomplete_result',exit_code:3,request_checks:[{startup:true}]};
test('Claude probe diagnosis explains only a started CLI whose message request never arrived',()=>{
  const reason=claudeProbeDiagnosis({preflight:unreached});
  assert.match(reason,/Claude 命令行已启动，但工具预检没有收到用于核对工具的消息请求/);assert.match(reason,/ANTHROPIC_BASE_URL/);
  assert.match(reason,/如果组织的托管设置/);assert.match(reason,/不提供跳过开关/);assert.match(reason,/改由 Codex 审查/);
  assert.match(reason,/退出码 3/);assert.doesNotMatch(reason,/[\r\n\0]/);assert(Buffer.byteLength(reason,'utf8')<=1024);
  const fix=claudeProbeDiagnosis({preflight:unreached},{flow:'fix'});
  assert.match(fix,/只支持 Claude，不能改由 Codex/);assert.doesNotMatch(fix,/cm-runtime/);assert.match(fix,/同一代码根和同一份运行配置/);
  for(const preflight of [{...unreached,passed:true},{...unreached,provider:undefined,cli_model:'x'},{...unreached,message_requests:1},
    {...unreached,cli_started:false},{...unreached,cli_started:undefined},{...unreached,process_code:'spawn_failed'},
    {...unreached,process_code:'reviewer_model_not_found'},{...unreached,request_checks:[{model_recognized:false}]},
    {...unreached,request_checks:{}},{...unreached,request_checks:'x'},'x',null])
    assert.equal(claudeProbeDiagnosis({preflight}),null,JSON.stringify(preflight));
  assert.doesNotMatch(claudeProbeDiagnosis({preflight:{...unreached,exit_code:null}}),/退出码/);
});
test('tool_preflight_missing keeps its reason with odd receipts and appends the diagnosis only within the bound',()=>{
  const missing=preflightMissingReason('claude',{preflight:unreached,model:'fixture'});
  assert.match(missing,/review-config 里的预检没有通过/);assert.match(missing,/不提供跳过开关/);assert.doesNotMatch(missing,/[\r\n\0]/);
  assert.doesNotMatch(preflightMissingReason('codex',{preflight:unreached,model:'fixture'}),/托管设置/);
  for(const request_checks of [{},'x',null]){
    const odd=preflightMissingReason('claude',{preflight:{...unreached,request_checks},model:'fixture'});
    assert.match(odd,/review-config 里的预检没有通过/);assert.doesNotMatch(odd,/托管设置/);
  }
  // Review r2: the bound counts the joined text, separator included, at every model length near the edge.
  const diagnosisBytes=Buffer.byteLength(claudeProbeDiagnosis({preflight:unreached}),'utf8');
  for(let size=5800;size<=5900;size++){
    const reason=preflightMissingReason('claude',{preflight:unreached,model:'m'.repeat(size)});
    assert(Buffer.byteLength(reason,'utf8')<=7000,`model ${size}: ${Buffer.byteLength(reason,'utf8')} bytes`);
    if(/托管设置/.test(reason))assert(Buffer.byteLength(reason,'utf8')>diagnosisBytes);
  }
  const long=preflightMissingReason('claude',{preflight:unreached,model:'m'.repeat(7500)});
  assert.match(long,/review-config 里的预检没有通过/);assert.doesNotMatch(long,/托管设置/);assert(Buffer.byteLength(long,'utf8')<=8192);
});

// Fake CLIs for the entry tests: one starts (prints its init event) then exits without any request,
// as when an organisation-pinned endpoint is unreachable; one exits before starting.
const startedWithoutRequest=`#!${process.execPath}\nprocess.stdin.resume();process.stdin.on('end',()=>{console.log(JSON.stringify({type:'system',subtype:'init',session_id:'probe-managed'}));process.exit(3);});\n`;
const exitsBeforeStart=`#!${process.execPath}\nprocess.stdin.resume();process.stdin.on('end',()=>process.exit(3));\n`;
const darwinProbe={skip:process.platform!=='darwin'||!fs.existsSync('/usr/bin/sandbox-exec')};
for(const [label,source,explained] of [['a started CLI that never reaches the probe',startedWithoutRequest,true],['a CLI that exits before starting',exitsBeforeStart,false]])
  test(`Claude preflight with ${label} exits 1${explained?' and explains it on stderr':' without the managed-endpoint explanation'}`,darwinProbe,()=>{
    const f=protectedResultFixture();
    try{
      const bin=path.join(f.root,'probe-bin');fs.mkdirSync(bin);fs.writeFileSync(path.join(bin,'claude'),source,{mode:0o700});
      const env={...f.env,PATH:bin+path.delimiter+(f.env?.PATH??process.env.PATH)};
      const models=path.join(f.root,'external-models.json');
      fs.writeFileSync(models,JSON.stringify({schemaVersion:1,providers:{claude:{model:'fixture'}}}),{mode:0o600});
      for(const args of [['--review-model','fixture','--runtime','claude'],['--external-provider','claude','--external-models-config',models]]){
        const preview=spawnSync(process.execPath,[cli,'preflight','--config',f.config,...args],{encoding:'utf8',env,timeout:30000});
        assert.equal(preview.status,1,preview.stderr);
        const receipt=JSON.parse(preview.stdout);assert.equal(receipt.preflight.passed,false);assert.equal(receipt.preflight.message_requests,0);
        assert.equal(receipt.preflight.cli_started,explained);
        if(explained){assert.match(preview.stderr,/工具预检没有收到用于核对工具的消息请求/,args[0]);assert.match(preview.stderr,/不提供跳过开关/);}
        else assert.doesNotMatch(preview.stderr,/托管设置/,args[0]);
      }
    }finally{fs.rmSync(f.root,{recursive:true,force:true});}
  });

// A parallel member's Claude loopback preflight that no message request reaches stops the batch with
// the reason and exits, not a bare code. The batch stops before any host request, so a minimal
// session (advance, read the reply, close) is enough.
test('parallel member Claude preflight that never reaches the probe stops with the managed-endpoint reason',darwinProbe,async()=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-claude-managed-batch-')));
  try{
    const specsDir=path.join(root,'specs'),codeProject=path.join(root,'code'),bin=path.join(root,'bin'),feature='1.work';
    fs.mkdirSync(path.join(specsDir,feature),{recursive:true});fs.mkdirSync(codeProject);fs.mkdirSync(bin);
    for(const name of ['requirements.md','design.md'])fs.writeFileSync(path.join(specsDir,feature,name),'# Synthetic batch\n');
    fs.writeFileSync(path.join(specsDir,feature,'tasks.md'),'- [ ] T-001: first\n  - 范围: `task1.mjs`\n- [ ] T-002: second\n  - 范围: `task2.mjs`\n- [ ] T-003: final\n  - 范围: `task3.mjs`\n\n- T-003 依赖 T-001, T-002\n');
    fs.writeFileSync(path.join(specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:[feature],specFiles:buildManifest(specsDir)}));
    fs.writeFileSync(path.join(codeProject,'requirements.md'),'# Synthetic exports\n');
    for(const args of [['init','-b','main'],['config','user.name','Fixture'],['config','user.email','fixture@example.invalid'],['add','-A'],['commit','-m','fixture baseline']]){
      const result=spawnSync('git',['-C',codeProject,...args],{encoding:'utf8'});assert.equal(result.status,0,result.stderr);
    }
    const batch={version:1,repositoryId:'batch-host',batchId:'batch-managed-run',specsDir,codeProject,
      tasks:[1,2,3].map(n=>({feature,taskId:`T-00${n}`,scope:[`task${n}.mjs`],requirements:['requirements.md']})),
      parallel:[[`${feature}/T-001`,`${feature}/T-002`]]};
    const workflow={documentationPaths:[],applicableAgentFiles:[],qa:{commands:[{id:'value',caseIds:[],command:[process.execPath,'-e','0']}],
      environment:{kind:'web',carrier:'browser',target:'http://127.0.0.1',scope:'local'}}};
    const config=path.join(root,'batch.json');
    fs.writeFileSync(config,JSON.stringify({batch,workflows:Object.fromEntries(batch.tasks.map(task=>[`${feature}/${task.taskId}`,workflow]))}));
    const review=path.join(root,'review.json');
    fs.writeFileSync(review,JSON.stringify({model:'fixture',preflight:{passed:true,cli_model:'fixture',provider:'claude',prompt_transport:'stdin',
      config_fingerprint:claudeReviewFingerprint({cwd:codeProject,model:'fixture'})}}));
    fs.writeFileSync(path.join(bin,'claude'),startedWithoutRequest,{mode:0o700});
    const env={...process.env,PATH:bin+path.delimiter+process.env.PATH};
    const child=spawn(process.execPath,[fileURLToPath(new URL('./cm-ai-batch-host.mjs',import.meta.url)),'serve','--config',config,
      '--host-context','current-batch-host','--allow-development','--review-config',review,'--allow-qa','--runtime','claude'],{env,stdio:['pipe','pipe','pipe']});
    const result=await new Promise((resolve,reject)=>{
      let buffer='',stderr='',sessionId,reply;const calls=[];
      const timer=setTimeout(()=>{child.kill('SIGTERM');reject(Error(`batch host timeout: ${stderr}`));},60000);
      const send=value=>child.stdin.write(JSON.stringify(value)+'\n');
      child.stderr.on('data',part=>{stderr+=part;});child.once('error',reject);
      child.stdout.on('data',part=>{
        buffer+=part;let newline;
        while((newline=buffer.indexOf('\n'))!==-1){
          const line=buffer.slice(0,newline);buffer=buffer.slice(newline+1);if(!line)continue;
          const row=JSON.parse(line);
          if(row.type==='host_ready'){sessionId=row.sessionId;send({operation:'advance',requestId:'advance'});}
          else if(row.type==='host_request'){calls.push(row.kind);send({type:'host_close',sessionId});}
          else if(row.requestId==='advance'){reply=row.result??row;send({type:'host_close',sessionId});}
        }
      });
      child.once('close',code=>{clearTimeout(timer);resolve({code,stderr,reply,calls});});
    });
    assert.deepEqual(result.calls,[],'review preflight must fail before any develop request');
    assert.equal(result.reply?.code,'review_preflight_failed',JSON.stringify(result));
    assert.match(result.reply.reason,/工具预检没有收到用于核对工具的消息请求/);assert.match(result.reply.reason,/不提供跳过开关/);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
