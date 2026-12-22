import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import * as zlib from 'node:zlib';
import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {buildManifest} from './cm-spec-manifest.mjs';
import {ownerGuardSource} from './fixtures/process-cleanup.mjs';
import {previewClaudeTools,claudeProbeSandbox,createClaudeModelMarkerDetector} from '../runtime/js/cm-ai/claude-tool-preview.mjs';
import {previewPromptTransport,writePreviewPrompt} from '../runtime/js/cm-ai/tool-preview.mjs';
import {claudeProbeDiagnosis} from '../runtime/js/cm-ai/claude-probe-diagnosis.mjs';

for(const sendMessage of [true,false])test(`UI invalidation before init ${sendMessage?'permits a validated POST':'cannot make startup-only preflight pass'}`,
  {skip:process.platform!=='darwin'},async()=>{
    // Emit the real CLI ordering before POST. Existing HTTP-first fixtures cannot
    // detect a worker that kills the child while decoding its startup notice.
    const source=`let input='';process.stdin.on('data',s=>input+=s);process.stdin.on('end',async()=>{
      await fetch(process.env.ANTHROPIC_BASE_URL+'/api/hello',{method:'HEAD'});
      console.log(JSON.stringify({type:'system',subtype:'ui_invalidate',session_id:'probe-ui'}));
      console.log(JSON.stringify({type:'system',subtype:'init',session_id:'probe-ui'}));
      await new Promise(resolve=>setTimeout(resolve,100));
      if(${sendMessage}){
        await fetch(process.env.ANTHROPIC_BASE_URL+'/v1/messages',{method:'POST',
          headers:{'x-api-key':'cm-synthetic-local-probe'},
          body:JSON.stringify({model:'fixture',messages:[{role:'user',content:input}],tools:[]})});
      }
      process.exit(1);
    });`;
    const {preflight}=await previewClaudeTools({cwd:process.cwd(),model:'fixture',
      spawnProcess:(command,args,options)=>spawn(command,[...args.slice(0,2),process.execPath,'-e',source],options)});
    assert.equal(preflight.passed,sendMessage);
    assert.equal(preflight.message_requests,sendMessage?1:0);
    assert.equal(preflight.local_requests,sendMessage?2:1);
    assert.equal(preflight.stopped_by_probe,sendMessage);
    assert.equal(preflight.listener_closed,true);
    if(sendMessage)assert.equal(preflight.request_checks[1].synthetic_auth,true);
    // External report 2026-12 item 6: a real failed receipt with no message request gets the managed-endpoint explanation.
    const diagnosis=claudeProbeDiagnosis({preflight});
    assert.equal(preflight.cli_started,true);
    if(sendMessage)assert.equal(diagnosis,null);else assert.match(diagnosis,/没有收到用于核对工具的消息请求.*退出码 1/);
  });

test('tool preview argument transport preserves a long Unicode argv prompt without stdin',()=>{
  const prompt='参数\n🚀'+'界'.repeat(10000);
  const transport=previewPromptTransport('argument',prompt);
  assert.equal(transport.argument,prompt);assert.equal(transport.stdin,null);
  assert.deepEqual(transport.stdio,['ignore','pipe','pipe']);
  let stdinAccesses=0;
  const cleanup=writePreviewPrompt({get stdin(){stdinAccesses++;throw Error('stdin accessed');}},
    'argument',prompt,()=>assert.fail('argument transport wrote stdin'));
  cleanup();assert.equal(stdinAccesses,0);
});

test('fake Claude process stderr marker yields only its reported model',async()=>{
  const fixture=fileURLToPath(new URL('./fixtures/claude-model-marker.mjs',import.meta.url));
  for(const [model,expected] of [['fixture-unrecognized-model','fixture-unrecognized-model'],
    ['fixture-recognized-model',null]]){
    const child=spawn(process.execPath,[fixture,'--model',model],{stdio:['ignore','pipe','pipe']});
    let found=null,stdout='';
    const detector=createClaudeModelMarkerDetector(value=>{found=value;});
    child.stderr.on('data',chunk=>detector.accept(chunk));
    child.stdout.on('data',chunk=>stdout+=chunk);
    const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
    detector.finish();
    assert.equal(code,0);
    assert.deepEqual(found,expected===null?null:{reported_model:expected});
    assert.deepEqual(JSON.parse(stdout),{type:'result',result:''});
  }
});

// Darwin fixtures run in the dedicated macOS CI job and were exercised locally.
// The sink intentionally retains protocol checks, never the decoded body bytes.
for(const encoding of ['gzip','zstd','br'])test(`Claude probe ${encoding} body reaches only its declared decoder`,
  {skip:process.platform!=='darwin'||(encoding==='zstd'&&typeof zlib.zstdCompressSync!=='function')},async()=>{
    const payload={model:'fixture',messages:[{role:'user',content:`synthetic ${encoding} payload`}],tools:[]};
    const source=`let input='';process.stdin.on('data',s=>input+=s);process.stdin.on('end',async()=>{
      const zlib=require('node:zlib');const body=Buffer.from(JSON.stringify(${JSON.stringify(payload)}));
      const encoded=${JSON.stringify(encoding)}==='gzip'?zlib.gzipSync(body):
        ${JSON.stringify(encoding)}==='zstd'?zlib.zstdCompressSync(body):body;
      await fetch(process.env.ANTHROPIC_BASE_URL+'/v1/messages',{method:'POST',
        headers:{'x-api-key':'cm-synthetic-local-probe','content-encoding':${JSON.stringify(encoding)}},body:encoded});
      process.exit(1);
    });`;
    const {preflight}=await previewClaudeTools({cwd:process.cwd(),model:'fixture',
      spawnProcess:(command,args,options)=>spawn(command,[...args.slice(0,2),process.execPath,'-e',source],options)});
    assert.equal(preflight.message_requests,1);
    assert.equal(preflight.listener_closed,true);
    if(encoding==='br'){
      assert.equal(preflight.passed,false);
      assert.equal(preflight.request_checks[0].encoding_supported,false);
      assert.equal(preflight.request_checks[0].json,false);
    }else{
      assert.equal(preflight.passed,true);
      assert.equal(preflight.request_checks[0].json,true);
      assert.equal(preflight.request_checks[0].model_matches,true);
      assert.equal(preflight.request_checks[0].messages_array,true);
      assert.equal(preflight.request_checks[0].tools_allowed,true);
      assert.equal(preflight.request_checks[0].synthetic_auth,true);
    }
  });

test('probe accepts only empty tools or one internal StructuredOutput tool',
  {skip:process.platform!=='darwin'},async()=>{
    for(const [tools,passed] of [[[],true],[[{name:'StructuredOutput'}],true],[[{name:'Bash'}],false],
      [[{name:'StructuredOutput'},{name:'Bash'}],false],[[{name:'StructuredOutput'},{name:'StructuredOutput'}],false],
      [[null],false],['StructuredOutput',false]]){
      const source=`let input='';process.stdin.on('data',s=>input+=s);process.stdin.on('end',async()=>{
        const response=await fetch(process.env.ANTHROPIC_BASE_URL+'/v1/messages',{method:'POST',
          headers:{'x-api-key':'cm-synthetic-local-probe'},
          body:JSON.stringify({model:'fixture',messages:[{role:'user',content:input}],tools:${JSON.stringify(tools)}})});
        await response.text();process.exit(1);
      });`;
      const result=await previewClaudeTools({cwd:process.cwd(),model:'fixture',
        spawnProcess:(command,args,options)=>spawn(command,[...args.slice(0,2),process.execPath,'-e',source],options)});
      assert.equal(result.preflight.passed,passed,JSON.stringify(tools));
      assert.equal(result.preflight.message_requests,1);
      assert.equal(result.preflight.message_requests_expected,'1-2');
      assert.equal(result.preflight.listener_closed,true);
      assert.equal(result.preflight.request_checks[0].tools_allowed,passed);
      assert.equal('tools_empty' in result.preflight.request_checks[0],false);
    }
  });

// 防回归（2026-12-22，Claude CLI 2.1.353）：命令行默认在每个请求里加一个 DeferredToolPlaceholder 工具，
// 严格探测每次都不过，会话只好改用证据较弱的 channel 重做。审查进程关掉按需加载工具后请求里只剩 StructuredOutput。
test('a CLI that keeps on-demand tool loading on is still refused; the reviewer environment switches it off',
  {skip:process.platform!=='darwin'},async()=>{
    // Stands in for the CLI: the placeholder goes out unless the variable is the literal string "false".
    const source=`let input='';process.stdin.on('data',s=>input+=s);process.stdin.on('end',async()=>{
      const tools=[...(process.env.ENABLE_TOOL_SEARCH==='false'?[]:[{name:'DeferredToolPlaceholder',defer_loading:true}]),{name:'StructuredOutput'}];
      const response=await fetch(process.env.ANTHROPIC_BASE_URL+'/v1/messages',{method:'POST',
        headers:{'x-api-key':'cm-synthetic-local-probe'},
        body:JSON.stringify({model:'fixture',messages:[{role:'user',content:input}],tools})});
      await response.text();process.exit(1);
    });`;
    const probe=change=>previewClaudeTools({cwd:process.cwd(),model:'fixture',
      spawnProcess:(command,args,options)=>spawn(command,[...args.slice(0,2),process.execPath,'-e',source],{...options,env:change(options.env)})});
    const asLaunched=await probe(env=>env);
    assert.equal(asLaunched.preflight.passed,true);
    assert.equal(asLaunched.preflight.request_checks[0].tools_allowed,true);
    const withoutSwitch=await probe(({ENABLE_TOOL_SEARCH:_,...env})=>env);
    assert.equal(withoutSwitch.preflight.passed,false);
    assert.equal(withoutSwitch.preflight.request_checks[0].tools_allowed,false);
  });

// 防回归（2026-12-22，Claude CLI 2.1.353）：探测以 400 拒绝时，命令行会减少 beta 特性把同一请求重发，
// 停止信号生效前最多发出 4 个，超过允许的 2 个，严格探测每次都不过。
test('the probe stops a CLI that resends a refused request without drawing those resends',
  {skip:process.platform!=='darwin'},async()=>{
    // Stands in for the CLI: a 400 is sent again three more times, a server error is not (retries are off).
    // SIGTERM is ignored so every resend is observed instead of racing the probe's stop.
    const source=`process.on('SIGTERM',()=>{});let input='';process.stdin.on('data',s=>input+=s);process.stdin.on('end',async()=>{
      const post=()=>fetch(process.env.ANTHROPIC_BASE_URL+'/v1/messages',{method:'POST',headers:{'x-api-key':'cm-synthetic-local-probe'},
        body:JSON.stringify({model:'fixture',messages:[{role:'user',content:input}],tools:[{name:'StructuredOutput'}]})});
      const first=await post();await first.text();
      if(first.status===400)for(let i=0;i<3;i++)await(await post()).text();
      process.exit(1);
    });`;
    const {preflight}=await previewClaudeTools({cwd:process.cwd(),model:'fixture',
      spawnProcess:(command,args,options)=>spawn(command,[...args.slice(0,2),process.execPath,'-e',source],options)});
    assert.equal(preflight.message_requests,1);
    assert.equal(preflight.passed,true);
  });

test('probe accepts at most two compliant requests and validates every request',
  {skip:process.platform!=='darwin'},async t=>{
    const empty={model:'fixture',tools:[]};
    const structured={model:'fixture',tools:[{name:'StructuredOutput'}]};
    const cases=[
      ['two empty tool lists',[empty,empty],true],
      ['two StructuredOutput tool lists',[structured,structured],true],
      ['empty and StructuredOutput tool lists',[empty,structured],true],
      ['second request includes Bash',[structured,{...empty,tools:[{name:'Bash'}]}],false],
      ['second request changes model',[empty,{...empty,model:'different-model'}],false],
      ['three compliant requests',[empty,structured,empty],false],
    ];
    for(const [name,requests,passed] of cases)await t.test(name,async()=>{
      // Keep the fixture alive after SIGTERM so the worker's real cleanup captures
      // the entire sequence deterministically, without delaying the probe's abort.
      const source=`${ownerGuardSource()}process.on('SIGTERM',()=>{});setInterval(()=>{},1000);
        let input='';process.stdin.on('data',s=>input+=s);process.stdin.on('end',async()=>{
          for(const request of ${JSON.stringify(requests)}){
            const response=await fetch(process.env.ANTHROPIC_BASE_URL+'/v1/messages',{method:'POST',
              headers:{'x-api-key':'cm-synthetic-local-probe'},
              body:JSON.stringify({...request,messages:[{role:'user',content:input}]})});
            await response.text();
          }
        });`;
      const {preflight}=await previewClaudeTools({cwd:process.cwd(),model:'fixture',
        spawnProcess:(command,args,options)=>spawn(command,[...args.slice(0,2),process.execPath,'-e',source],options)});
      assert.equal(preflight.message_requests,requests.length);
      assert.equal(preflight.local_requests,requests.length);
      assert.equal(preflight.message_requests_expected,'1-2');
      assert.equal(preflight.passed,passed);
      assert.equal(preflight.stopped_by_probe,true);
      assert.equal(preflight.process_code,'cancelled');
      assert.equal(preflight.listener_closed,true);
      assert.deepEqual(preflight.request_checks.map(checks=>checks.tools_allowed),
        requests.map(request=>request.tools.every(tool=>tool.name==='StructuredOutput')));
      assert.deepEqual(preflight.request_checks.map(checks=>checks.model_matches),
        requests.map(request=>request.model==='fixture'));
    });
  });

test('diagnostic still accepts one tool-free message request from an older CLI',
  {skip:process.platform!=='darwin'},async()=>{
    const fixture=fileURLToPath(new URL('./fixtures/claude-review-process.mjs',import.meta.url));
    const result=await previewClaudeTools({cwd:process.cwd(),model:'fixture-plain-error',
      spawnProcess:(command,args,options)=>{
        assert.equal(options.env.CLAUDE_CODE_TMPDIR,options.env.CLAUDE_CONFIG_DIR);
        assert.equal(options.env.TMPDIR,options.env.CLAUDE_CONFIG_DIR);
        return spawn(command,[...args.slice(0,2),process.execPath,fixture,...args.slice(3)],options);
      }});
    assert.equal(result.preflight.passed,true);assert.equal(result.preflight.local_requests,2);
    assert.equal(result.preflight.message_requests,1);
    assert.equal(result.preflight.message_requests_expected,'1-2');
    assert.equal(result.preflight.stopped_by_probe,true);assert.equal(result.preflight.listener_closed,true);
  });
for(const [model,recognized] of [['fixture-unrecognized-model',false],['fixture-recognized-model',true]])
  test(`Claude preflight ${recognized?'accepts':'rejects'} fake CLI ${recognized?'without':'with'} unrecognized_model stderr`,
    {skip:process.platform!=='darwin'},async()=>{
      const fixture=fileURLToPath(new URL('./fixtures/claude-review-process.mjs',import.meta.url));
      const result=await previewClaudeTools({cwd:process.cwd(),model,
        spawnProcess:(command,args,options)=>spawn(command,[...args.slice(0,2),process.execPath,fixture,...args.slice(3)],options)});
      assert.equal(result.preflight.message_requests,1);
      // The fixture's /api/hello HEAD is recorded first as {startup:true}; the message check follows it.
      const message=result.preflight.request_checks.find(check=>Object.hasOwn(check,'model_matches'));
      assert.equal(message?.model_matches,true);
      assert.equal(result.preflight.passed,recognized);
      const marker=result.preflight.request_checks.filter(check=>Object.hasOwn(check,'model_recognized'));
      if(recognized)assert.deepEqual(marker,[]);
      else assert.deepEqual(marker,[{model_recognized:false,reported_model:model}]);
      if(!recognized)assert.deepEqual(result.preflight.request_checks.at(-1),{model_recognized:false,reported_model:model});
      assert.equal(JSON.stringify(result).includes('CM-PROBE-001'),false);
    });
test('Claude preflight CLI exits 1 with model_recognized false and leaves normal receipt unchanged',
  {skip:process.platform!=='darwin'},()=>{
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-claude-model-cli-')));
    try{
      const codeProject=path.join(root,'code'),specsDir=path.join(root,'specs'),feature='1.work';
      fs.mkdirSync(codeProject);fs.mkdirSync(path.join(specsDir,feature),{recursive:true});
      for(const name of ['requirements.md','design.md'])
        fs.writeFileSync(path.join(specsDir,feature,name),'# Fixture\n');
      fs.writeFileSync(path.join(specsDir,feature,'tasks.md'),'- [ ] T-001: fixture\n');
      fs.writeFileSync(path.join(specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',features:[feature],
        specFiles:buildManifest(specsDir)}));
      fs.writeFileSync(path.join(codeProject,'requirements.md'),'# Fixture\n');
      const config=path.join(root,'run.json');
      fs.writeFileSync(config,JSON.stringify({version:1,specsDir,codeProject,feature,
        identity:{repositoryId:'model-fixture',runId:'model-fixture-run',taskId:'T-001',attempt:1},
        scope:['target.mjs'],requirements:['requirements.md']}));
      const bin=path.join(root,'bin');fs.mkdirSync(bin);
      const fake=path.join(bin,'claude');
      fs.copyFileSync(fileURLToPath(new URL('./fixtures/claude-review-process.mjs',import.meta.url)),fake);
      fs.chmodSync(fake,0o700);
      const cli=fileURLToPath(new URL('./cm-ai-host.mjs',import.meta.url));
      for(const [model,expectedExit] of [['fixture-unrecognized-model',1],['fixture-recognized-model',0]]){
        const run=spawnSync(process.execPath,[cli,'preflight','--config',config,'--review-model',model,'--runtime','claude'],
          {encoding:'utf8',env:{...process.env,PATH:bin+path.delimiter+process.env.PATH},timeout:10000});
        assert.equal(run.status,expectedExit,run.stderr);
        assert.ok(run.stdout.trim(),run.stderr);
        const receipt=JSON.parse(run.stdout);
        assert.equal(receipt.preflight.passed,expectedExit===0);
        assert.equal(receipt.timeoutMs,900000);
        assert.equal(receipt.preflight.request_checks.find(check=>Object.hasOwn(check,'model_matches'))?.model_matches,true);
        if(expectedExit===1)assert.deepEqual(receipt.preflight.request_checks.at(-1),
          {model_recognized:false,reported_model:model});
        else assert.equal(receipt.preflight.request_checks.some(check=>Object.hasOwn(check,'model_recognized')),false);
        if(expectedExit===1){
          assert.match(run.stderr,/fixture-unrecognized-model/);
          assert.match(run.stderr,/claude-opus-5/);
          assert.match(run.stderr,/installed Claude CLI/);
          assert.match(run.stderr,/2\.1\.274 \(Claude Code\)/);
        }
        assert.equal(run.stdout.includes('CM-PROBE-001'),false);
      }
    }finally{fs.rmSync(root,{recursive:true,force:true});}
  });
test('probe sandbox denies sibling writes and connections to a different loopback port',
  {skip:process.platform!=='darwin'},async()=>{
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-probe-isolation-')));
    const allowed=path.join(root,'allowed');fs.mkdirSync(allowed);
    const denied=path.join(root,'denied');let requests=0;
    const server=http.createServer((_request,response)=>{requests++;response.end('unexpected');});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const port=server.address().port,other=port===65535?port-1:port+1;
    try {
      const source=`const fs=require('node:fs'),http=require('node:http');
        try{fs.writeFileSync(${JSON.stringify(denied)},'bad');process.exit(2)}catch{}
        const r=http.get('http://127.0.0.1:${port}',()=>process.exit(3));
        r.on('error',()=>process.exit(0));r.setTimeout(2000,()=>process.exit(4));`;
      const child=spawn('/usr/bin/sandbox-exec',['-p',claudeProbeSandbox(allowed,other),process.execPath,'-e',source],
        {stdio:'ignore'});
      const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
      assert.equal(code,0);assert.equal(requests,0);assert.equal(fs.existsSync(denied),false);
    } finally {
      server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
      fs.rmSync(root,{recursive:true,force:true});
    }
  });
test('malformed request target returns a failed receipt and closes the listener',
  {skip:process.platform!=='darwin'},async()=>{
    const fixture=fileURLToPath(new URL('./fixtures/claude-review-process.mjs',import.meta.url));
    const result=await previewClaudeTools({cwd:process.cwd(),model:'fixture-invalid-target',
      spawnProcess:(command,args,options)=>spawn(command,[...args.slice(0,2),process.execPath,fixture,...args.slice(3)],options)});
    assert.equal(result.preflight.passed,false);assert.equal(result.preflight.local_requests,1);
    assert.equal(result.preflight.listener_closed,true);assert.equal(result.preflight.exit_code,1);
    assert.deepEqual(result.preflight.request_checks,[{complete:false}]);
  });
