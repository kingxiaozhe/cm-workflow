// cm-delivery.mjs run: finds the optional delivery extension, refuses one that is not the
// user's own, and passes the request on. The extension here is a fixture; nothing is delivered.
import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {fileURLToPath} from 'node:url';
import {findDeliveryExtension,runDeliveryExtension,deliveryExtensionDir,DELIVERY_EXTENSION_PROTOCOL} from '../runtime/js/delivery-extension.mjs';
import {STOP_FILE,STOP_CODE} from '../runtime/js/stop-flag.mjs';

import {deliveryMain} from './cm-delivery.mjs';

const CLI=fileURLToPath(new URL('./cm-delivery.mjs',import.meta.url));
// Ownership and permission bits are what these tests are about; Windows has neither, and there an
// installed extension is always refused (platform_unsupported, covered below with an injected platform).
const posix={skip:process.platform==='win32'};
const roots=[];
after(()=>{for(const root of roots){try{fs.chmodSync(root,0o700);}catch{}fs.rmSync(root,{recursive:true,force:true});}});
const temp=()=>{const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-delivery-run-')));roots.push(root);return root;};

// The fixture extension: every start is logged beside it, and behave.json says how each mode acts.
const FIXTURE=`import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
const mode=process.argv[2],here=name=>new URL('./'+name,import.meta.url);
const behave=JSON.parse(fs.readFileSync(here('behave.json'),'utf8'))[mode]??{};
const log=line=>fs.appendFileSync(here('calls.log'),line+'\\n');
log(mode);
// A process left behind that keeps this one's output pipes open.
if(behave.linger){
  const kept=spawn(process.execPath,['-e','setTimeout(()=>{},20000)'],{detached:true,stdio:['ignore','inherit','inherit']});
  kept.unref();fs.writeFileSync(here('linger.pid'),String(kept.pid));
}
if(behave.stop)fs.writeFileSync(path.join(process.env.CM_WORKFLOW_HOME,'STOP.flag'),'');
if(behave.hang)setInterval(()=>{},1000);
else if(mode==='describe'){
  const say=done=>{process.exitCode=behave.exit??0;process.stdout.write(behave.output??JSON.stringify({protocol:1,name:'fixture'}),done);};
  if(behave.onTerm){
    process.on('SIGTERM',()=>{log('describe-sigterm');if(behave.onTerm==='exit')process.exit(143);else setTimeout(()=>say(()=>process.exit(0)),200);});
    process.stderr.write('ready\\n');setInterval(()=>{},1000);
  }else say();
}
else{
  let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',chunk=>{input+=chunk;});
  process.stdin.on('end',()=>{
    if(behave.stderr)process.stderr.write(behave.stderr);
    if(behave.wait){
      process.on('SIGTERM',()=>{fs.appendFileSync(here('calls.log'),'sigterm\\n');process.stdout.write(JSON.stringify({state:'interrupted'}));process.exit(0);});
      process.stderr.write('ready\\n');setInterval(()=>{},1000);return;
    }
    process.stdout.write(behave.output??JSON.stringify({state:'done',request:JSON.parse(input),protocolEnv:process.env.CM_DELIVERY_PROTOCOL}));
    process.exitCode=behave.exit??0;
    // Blank padding after a complete answer: cut off at the limit it would still parse.
    if(behave.pad)setTimeout(()=>process.stdout.write(' '.repeat(behave.pad)),200);
    if(behave.signal)process.kill(process.pid,behave.signal);
  });
}
`;
// An installed extension as an installer would leave it: the user's own, written by no one else.
function installed(behave={},{main=FIXTURE}={}){
  const home=temp(),dir=path.join(home,'extensions','delivery');
  fs.mkdirSync(path.join(dir,'lib'),{recursive:true});
  fs.writeFileSync(path.join(dir,'main.mjs'),main);fs.writeFileSync(path.join(dir,'behave.json'),JSON.stringify(behave));
  fs.writeFileSync(path.join(dir,'lib','part.mjs'),'export const part=1;\n');
  for(const item of [home,path.join(home,'extensions'),dir,path.join(dir,'lib')])fs.chmodSync(item,0o755);
  for(const item of ['main.mjs','behave.json','lib/part.mjs'])fs.chmodSync(path.join(dir,item),0o644);
  return {home,dir,env:{CM_WORKFLOW_HOME:home},calls:()=>{try{return fs.readFileSync(path.join(dir,'calls.log'),'utf8').trim().split('\n');}catch{return [];}},
    // Ends the process a linger fixture left behind.
    release:()=>{try{process.kill(Number(fs.readFileSync(path.join(dir,'linger.pid'),'utf8')),'SIGKILL');}catch{}}};
}
const sink=()=>{const chunks=[];return {write:chunk=>{chunks.push(Buffer.from(chunk));},text:()=>Buffer.concat(chunks).toString('utf8')};};
const request={specsDir:'/specs',codeProject:'/code',repositoryId:null,feature:'1.work',unresolvedFile:null};
const run=(fixture,options={})=>runDeliveryExtension(request,{env:fixture.env,stderr:sink(),...options});
const cli=(args,env)=>spawnSync(process.execPath,[CLI,...args],{encoding:'utf8',env:{PATH:process.env.PATH,...env}});

test('nothing installed is absent, and looking creates nothing',async()=>{
  const home=path.join(temp(),'never-created');
  assert.equal(deliveryExtensionDir({CM_WORKFLOW_HOME:home}),path.join(home,'extensions','delivery'));
  assert.deepEqual(findDeliveryExtension({env:{CM_WORKFLOW_HOME:home}}),{state:'absent'});
  assert.deepEqual(await runDeliveryExtension(request,{env:{CM_WORKFLOW_HOME:home},stderr:sink()}),
    {version:1,extension:'absent',reason:null,detail:null,name:null,exitCode:null,result:null});
  assert.equal(fs.existsSync(home),false);
  // A home without the extensions directory, and one with an empty extensions directory.
  const bare=temp();assert.deepEqual(findDeliveryExtension({env:{CM_WORKFLOW_HOME:bare}}),{state:'absent'});
  fs.mkdirSync(path.join(bare,'extensions'));assert.deepEqual(findDeliveryExtension({env:{CM_WORKFLOW_HOME:bare}}),{state:'absent'});
  assert.deepEqual(fs.readdirSync(path.join(bare,'extensions')),[]);
});

test('an extension that is not plainly the user\'s own is unusable, named with its reason, and never started',posix,async()=>{
  const uid=process.getuid();
  const cases={
    entry_missing:fixture=>fs.rmSync(path.join(fixture.dir,'main.mjs')),
    not_plain:fixture=>{fs.renameSync(path.join(fixture.dir,'main.mjs'),path.join(fixture.dir,'real.mjs'));fs.symlinkSync('real.mjs',path.join(fixture.dir,'main.mjs'));},
    'not_plain nested link':fixture=>fs.symlinkSync(path.join(fixture.dir,'main.mjs'),path.join(fixture.dir,'lib','link.mjs')),
    'not_plain directory link':fixture=>{const moved=path.join(fixture.home,'elsewhere');fs.renameSync(fixture.dir,moved);fs.symlinkSync(moved,fixture.dir);},
    'not_plain extensions link':fixture=>{const moved=path.join(fixture.home,'kept');fs.renameSync(path.join(fixture.home,'extensions'),moved);fs.symlinkSync(moved,path.join(fixture.home,'extensions'));},
    'not_plain file in place of the directory':fixture=>{fs.rmSync(fixture.dir,{recursive:true});fs.writeFileSync(fixture.dir,'');},
    writable_by_others:fixture=>fs.chmodSync(path.join(fixture.dir,'lib','part.mjs'),0o664),
    'writable_by_others entry':fixture=>fs.chmodSync(path.join(fixture.dir,'main.mjs'),0o646),
    'writable_by_others directory':fixture=>fs.chmodSync(fixture.dir,0o777),
    'writable_by_others nested directory':fixture=>fs.chmodSync(path.join(fixture.dir,'lib'),0o775),
    'writable_by_others extensions':fixture=>fs.chmodSync(path.join(fixture.home,'extensions'),0o775),
    'writable_by_others home':fixture=>fs.chmodSync(fixture.home,0o757),
    too_many_files:fixture=>{for(let index=0;index<5000;index++)fs.writeFileSync(path.join(fixture.dir,'lib',`f${index}`),'');},
    owner:()=>({uid:uid+1}),
    platform_unsupported:()=>({platform:'win32'}),
    'platform_unsupported no uid':()=>({uid:null}),
  };
  if(uid!==0)cases.unreadable=fixture=>fs.chmodSync(path.join(fixture.dir,'lib'),0o000);
  for(const [name,spoil] of Object.entries(cases)){
    const fixture=installed(),reason=name.split(' ')[0],override=spoil(fixture)??{};
    const find=options=>findDeliveryExtension({uid,...options,...override});
    const found=find({env:fixture.env});
    assert.equal(found.state,'unusable',name);assert.equal(found.reason,reason,name);
    assert.match(found.detail,/^交付增强包不可用，按没装处理：/,name);assert(found.detail.includes(fixture.home),name);
    const answer=await run(fixture,{find});
    assert.deepEqual([answer.extension,answer.reason,answer.detail,answer.exitCode,answer.result],['unusable',reason,found.detail,null,null],name);
    if(name==='unreadable')fs.chmodSync(path.join(fixture.dir,'lib'),0o755);
    assert.deepEqual(fixture.calls(),[],name);
  }
  // The same tree untouched is accepted, so each case above fails for its own reason only.
  const fixture=installed();
  assert.deepEqual(findDeliveryExtension({env:fixture.env}),{state:'ok',dir:fixture.dir,entry:path.join(fixture.dir,'main.mjs')});
});

test('an extension that fails its start-up check counts as not installed: run is never started',posix,async()=>{
  const cases=[
    ['load_failed',{},{main:"import './missing.mjs';\n"+FIXTURE},/退出码 1/],
    ['load_failed',{describe:{exit:2}},{},/退出码 2/],
    ['load_failed',{describe:{output:'ready'}},{},/没有输出一个 JSON 对象/],
    ['load_failed',{describe:{output:'[1]'}},{},/没有输出一个 JSON 对象/],
    ['load_failed',{describe:{hang:true}},{},/超时/],
    ['protocol_mismatch',{describe:{output:'{"protocol":2}'}},{},/它是 2/],
    ['protocol_mismatch',{describe:{output:'{"name":"x"}'}},{},/未声明/],
  ];
  for(const [reason,behave,options,detail] of cases){
    // Only the hanging one is cut short; the others get the real limit, so a slow machine cannot turn them red.
    const fixture=installed(behave,options),answer=await run(fixture,behave.describe?.hang?{describeTimeoutMs:400}:{});
    assert.deepEqual([answer.extension,answer.reason,answer.exitCode,answer.result],['unusable',reason,null,null],JSON.stringify(behave));
    assert.match(answer.detail,detail);
    assert(!fixture.calls().includes('run'),JSON.stringify(behave));
  }
});

test('a usable extension receives the request and its own answer comes back unjudged',posix,async()=>{
  const fixture=installed({run:{stderr:'pushing\n'}}),stderr=sink();
  const answer=await run(fixture,{stderr});
  assert.deepEqual(fixture.calls(),['describe','run']);
  assert.deepEqual(answer,{version:1,extension:'ran',reason:null,detail:null,name:'fixture',exitCode:0,
    result:{state:'done',request:{...request,version:1,protocol:DELIVERY_EXTENSION_PROTOCOL},protocolEnv:'1'}});
  assert.equal(stderr.text(),'pushing\n');
  // Its exit code and its words are passed on as they are: a refusal is its answer, not a failure here.
  const refusing=installed({run:{exit:3,output:'{"state":"stopped","reason":"grant_expired"}'}});
  assert.deepEqual(await run(refusing),{version:1,extension:'ran',reason:null,detail:null,name:'fixture',exitCode:3,
    result:{state:'stopped',reason:'grant_expired'}});
});

test('once run was started, an answer that cannot be read is an unknown outcome, never "not installed"',posix,async()=>{
  for(const [behave,expected] of [
    [{run:{output:'done'}},['ran','output_invalid',0,null]],
    [{run:{output:'[]'}},['ran','output_invalid',0,null]],
    [{run:{pad:1024*1024}},['ran','output_invalid',0,null]],
    [{run:{exit:4,output:''}},['ran','output_invalid',4,null]],
    [{run:{signal:'SIGKILL'}},['ran','killed',null,{state:'done'}]],
  ]){
    const fixture=installed(behave),answer=await run(fixture);
    assert.deepEqual([answer.extension,answer.reason,answer.exitCode,answer.result&&{state:answer.result.state}],expected,JSON.stringify(behave));
    assert.match(answer.detail,/不知道它做到了哪一步/);assert.deepEqual(fixture.calls(),['describe','run']);
  }
  // A start that fails after the check passed is the same: it is not reported as never started.
  const fixture=installed();let starts=0;
  const answer=await run(fixture,{spawnChild:(...args)=>{if(++starts===2)throw Object.assign(new Error('spawn'),{code:'EAGAIN'});return spawn(...args);}});
  assert.deepEqual([answer.extension,answer.reason,answer.exitCode],['ran','spawn_error',null]);assert.match(answer.detail,/EAGAIN/);
});

test('the machine-wide stop switch is above the extension: nothing of it is started',posix,async()=>{
  const fixture=installed();fs.writeFileSync(path.join(fixture.home,STOP_FILE),'');
  const answer=await run(fixture);
  assert.deepEqual([answer.extension,answer.reason,answer.exitCode,answer.result],['stopped',STOP_CODE,null,null]);
  assert.match(answer.detail,/急停开关开着/);assert.deepEqual(fixture.calls(),[]);
  fs.rmSync(path.join(fixture.home,STOP_FILE));
  assert.equal((await run(fixture)).extension,'ran');
  // Switched on while the start-up check was running: the delivery itself is still not started.
  const during=installed({describe:{stop:true}}),late=await run(during);
  assert.deepEqual([late.extension,late.reason,late.result],['stopped',STOP_CODE,null]);assert.deepEqual(during.calls(),['describe']);
});

test('a stop signal before the delivery starts means nothing is delivered, and it is not "not installed"',posix,async()=>{
  // The check ends on the signal; or it ignores the signal and passes. Either way run is not started.
  for(const onTerm of ['exit','ignore']){
    const fixture=installed({describe:{onTerm}}),signals=new EventEmitter();
    const stderr={write:chunk=>{if(String(chunk).includes('ready'))signals.emit('SIGTERM');}};
    const answer=await run(fixture,{signals,stderr});
    assert.deepEqual([answer.extension,answer.reason,answer.exitCode,answer.result],['interrupted','SIGTERM',null,null],onTerm);
    assert.match(answer.detail,/收到停止信号 SIGTERM/);
    assert.deepEqual(fixture.calls(),['describe','describe-sigterm'],onTerm);
    assert.deepEqual(['SIGINT','SIGTERM','SIGHUP'].map(name=>signals.listenerCount(name)),[0,0,0]);
  }
  // The command ends in 1 for it, so a caller reading only the exit code does not carry on.
  const fixture=installed({describe:{onTerm:'exit'}}),signals=new EventEmitter(),work=temp(),output=sink();
  const error={write:chunk=>{if(String(chunk).includes('ready'))signals.emit('SIGINT');}};
  const code=await deliveryMain(['run','--specs',work,'--code-project',work],{output,error,extension:{env:fixture.env,signals}});
  assert.equal(code,1);assert.deepEqual([JSON.parse(output.text()).extension,JSON.parse(output.text()).reason],['interrupted','SIGINT']);
});

test('a process the extension leaves behind does not hold back its answer',{...posix,timeout:60000},async()=>{
  // It keeps the output pipes open for 20 seconds; the answer is there once the extension itself has exited.
  for(const behave of [{run:{linger:true}},{describe:{linger:true}}]){
    const fixture=installed(behave),started=Date.now();
    try{
      const answer=await run(fixture);
      assert.deepEqual([answer.extension,answer.reason,answer.exitCode,answer.result?.state],['ran',null,0,'done'],JSON.stringify(behave));
      assert(Date.now()-started<10000,`took ${Date.now()-started} ms`);
    }finally{fixture.release();}
  }
});

test('the command: resolved places and the manifest command reach the extension; exit codes follow its answer',posix,()=>{
  const fixture=installed({run:{exit:3}}),work=temp(),specs=path.join(work,'specs'),code=path.join(work,'code');
  fs.mkdirSync(specs);fs.mkdirSync(code);fs.symlinkSync(code,path.join(work,'code-link'));
  const ran=cli(['run','--specs',specs,'--code-project',path.join(work,'code-link'),'--feature','1.work','--unresolved','open.json','--repository','repo-1'],fixture.env);
  assert.equal(ran.status,3,ran.stderr);
  const answer=JSON.parse(ran.stdout);
  assert.deepEqual([answer.extension,answer.reason,answer.exitCode],['ran',null,3]);
  assert.deepEqual(answer.result.request,{specsDir:specs,codeProject:code,repositoryId:'repo-1',feature:'1.work',unresolvedFile:path.resolve('open.json'),
    tools:{manifest:[process.execPath,fs.realpathSync(CLI),'manifest']},version:1,protocol:1});
  // The manifest command it was given is the real read-only one.
  const [node,...manifest]=answer.result.request.tools.manifest;
  const listed=spawnSync(node,[...manifest,'--specs',specs,'--code-project',code,'--json'],{encoding:'utf8',env:{PATH:process.env.PATH,...fixture.env}});
  assert.equal(listed.status,0,listed.stderr);assert.deepEqual(JSON.parse(listed.stdout).deliveries,[]);
  // manifest keeps its own arguments: what only run takes is refused there.
  for(const extra of [['--feature','1.work'],['--unresolved','open.json']]){
    const refused=cli(['manifest','--specs',specs,'--code-project',code,...extra],fixture.env);
    assert.equal(refused.status,1,extra[0]);assert.equal(refused.stdout,'');assert.match(refused.stderr,/用法: cm-delivery\.mjs/);
  }
  // Optional parts left out are null, never guessed.
  const plain=JSON.parse(cli(['run','--specs',specs,'--code-project',code],installed().env).stdout).result.request;
  assert.deepEqual([plain.repositoryId,plain.feature,plain.unresolvedFile],[null,null,null]);
  // An answer that cannot be read never ends in 0, even when the extension itself exited 0.
  const garbled=cli(['run','--specs',specs,'--code-project',code],installed({run:{output:'done'}}).env);
  assert.equal(garbled.status,1);assert.equal(JSON.parse(garbled.stdout).reason,'output_invalid');assert.match(garbled.stderr,/不知道它做到了哪一步/);
  const killed=cli(['run','--specs',specs,'--code-project',code],installed({run:{signal:'SIGKILL'}}).env);
  assert.equal(killed.status,1);assert.equal(JSON.parse(killed.stdout).reason,'killed');
  // Not installed, unusable and stopped all end in 0 with one JSON line: the caller goes on as before.
  const none=path.join(work,'no-home'),absent=cli(['run','--specs',specs,'--code-project',code],{CM_WORKFLOW_HOME:none});
  assert.equal(absent.status,0,absent.stderr);assert.equal(absent.stderr,'');
  assert.deepEqual(JSON.parse(absent.stdout),{version:1,extension:'absent',reason:null,detail:null,name:null,exitCode:null,result:null});
  assert.equal(fs.existsSync(none),false);
  const broken=installed();fs.rmSync(path.join(broken.dir,'main.mjs'));
  const unusable=cli(['run','--specs',specs,'--code-project',code],broken.env);
  assert.equal(unusable.status,0);assert.equal(JSON.parse(unusable.stdout).reason,'entry_missing');assert.match(unusable.stderr,/交付增强包不可用，按没装处理/);
  const stopped=installed();fs.writeFileSync(path.join(stopped.home,STOP_FILE),'');
  const held=cli(['run','--specs',specs,'--code-project',code],stopped.env);
  assert.equal(held.status,0);assert.equal(JSON.parse(held.stdout).extension,'stopped');assert.deepEqual(stopped.calls(),[]);
  // Wrong arguments: usage, exit 1, and the extension is not even looked at.
  const strict=installed();
  for(const args of [['run'],['run','--specs',specs],['run','--specs',specs,'--code-project',code,'--json'],
    ['run','--specs',specs,'--code-project',code,'--feature'],['run','--specs',specs,'--specs',specs,'--code-project',code],
    ['run','--specs',specs,'--code-project',code,'--merge','now'],['deliver','--specs',specs,'--code-project',code]]){
    const refused=cli(args,strict.env);
    assert.equal(refused.status,1,args.join(' '));assert.equal(refused.stdout,'');assert.match(refused.stderr,/用法: cm-delivery\.mjs/);
  }
  for(const [args,reason] of [[['run','--specs',path.join(work,'none'),'--code-project',code],/规格目录不存在/],
    [['run','--specs',specs,'--code-project',path.join(work,'none')],/代码目录不存在/]]){
    const refused=cli(args,strict.env);
    assert.equal(refused.status,1);assert.equal(refused.stdout,'');assert.match(refused.stderr,/^delivery_invalid_arguments: /);assert.match(refused.stderr,reason);
  }
  assert.deepEqual(strict.calls(),[]);
});

test('a test process without its own CM home never reaches the person\'s installed extension',posix,()=>{
  // The person's home here is a temporary one holding a usable extension under .cm-workflow.
  const person=temp(),fixture=installed(),work=temp();
  fs.renameSync(fixture.home,path.join(person,'.cm-workflow'));
  const args=['run','--specs',work,'--code-project',work],env={PATH:process.env.PATH,HOME:person};
  const reached=spawnSync(process.execPath,[CLI,...args],{encoding:'utf8',env});
  assert.equal(JSON.parse(reached.stdout).extension,'ran',reached.stderr);
  const guarded=spawnSync(process.execPath,[CLI,...args],{encoding:'utf8',env:{...env,NODE_TEST_CONTEXT:'child-v8'}});
  assert.equal(guarded.status,0);assert.equal(JSON.parse(guarded.stdout).extension,'absent');
  assert.deepEqual(fs.readFileSync(path.join(person,'.cm-workflow','extensions','delivery','calls.log'),'utf8'),'describe\nrun\n');
});

test('a stop signal sent to the command while the delivery runs reaches the extension, which ends in its own way',{...posix,timeout:30000},async()=>{
  const fixture=installed({run:{wait:true}}),work=temp();
  const child=spawn(process.execPath,[CLI,'run','--specs',work,'--code-project',work],{env:{PATH:process.env.PATH,...fixture.env},stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='';child.stdout.on('data',chunk=>{stdout+=chunk;});
  await new Promise(resolve=>child.stderr.on('data',chunk=>{stderr+=chunk;if(stderr.includes('ready'))resolve();}));
  child.kill('SIGTERM');
  const code=await new Promise(resolve=>child.on('close',resolve));
  assert.equal(code,0,stderr);assert.deepEqual(JSON.parse(stdout).result,{state:'interrupted'});
  assert.deepEqual(fixture.calls(),['describe','run','sigterm']);
});
