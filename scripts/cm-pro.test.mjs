// CM Pro client and account commands, against a loopback server only.
import {fixture,runCli} from './cm-ai-host-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {main} from './cm-pro.mjs';
import {main as entry} from './cm-workflow.mjs';
import {printProGuidance,printProLessons} from './cm-ai-drive.mjs';
import * as pro from '../runtime/js/pro-client.mjs';
import {buildCodexReviewPrompt} from '../runtime/js/cm-ai/codex-review-adapter.mjs';

const TOKEN='cm_pro_test_tok_01',DEVICE='a'.repeat(64);
const posix=process.platform==='win32'?{skip:'POSIX file modes'}:{};
function home(t){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-pro-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return {CM_WORKFLOW_HOME:path.join(root,'home')};
}
async function listen(t,server){
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections?.();server.close();});
  const {port}=server.address();return `http://127.0.0.1:${port}`;
}
async function cloud(t,answer){
  const seen=[];
  const endpoint=await listen(t,http.createServer(async(request,response)=>{
    let body='';for await(const part of request)body+=part;
    const row={route:request.url,token:request.headers.authorization??null,payload:JSON.parse(body)};seen.push(row);
    const [status,value]=await answer(row);response.writeHead(status,{'content-type':'application/json'});response.end(JSON.stringify(value));
  }));
  return {endpoint,seen};
}
const login=(env,endpoint,extra={})=>pro.writeProAuth({version:1,endpoint,token:TOKEN,githubLogin:'octocat',githubId:1,
  deviceHash:DEVICE,memorySync:true,savedAt:'2026-12-25T00:00:00.000Z',...extra},env);
const audit=env=>{try{return fs.readFileSync(pro.auditPath(env),'utf8');}catch{return '';}};
const lesson=(trigger,action='先核对旧字段的默认值')=>({classification:'structured',trigger,action,evidence:['a.mjs']});

test('login file is private and anything looser counts as not logged in',posix,t=>{
  const env=home(t);assert.deepEqual(pro.readProAuth(env),{state:'missing'});
  login(env,'https://pro-api.example.com');const file=pro.proAuthPath(env);
  assert.equal(fs.statSync(file).mode&0o777,0o600);assert.equal(pro.readProAuth(env).state,'ok');
  fs.chmodSync(file,0o644);assert.equal(pro.readProAuth(env).reason,'auth_permissions');assert.equal(pro.proEnabled(env),false);
  fs.chmodSync(file,0o600);
  assert.throws(()=>login(env,'https://pro-api.example.com',{githubLogin:undefined}),{code:'auth_invalid'});
  fs.linkSync(file,file+'.hard');assert.equal(pro.readProAuth(env).reason,'auth_unsafe');fs.unlinkSync(file+'.hard');
  fs.renameSync(file,file+'.real');fs.symlinkSync(file+'.real',file);assert.equal(pro.readProAuth(env).reason,'auth_unsafe');
});
test('endpoints are https origins, plain http only on loopback',()=>{
  assert.equal(pro.readEndpoint('https://pro-api.example.com/'),'https://pro-api.example.com');
  for(const bad of ['http://pro-api.example.com','https://u:p@example.com','https://example.com/x','ftp://example.com','nope'])
    assert.throws(()=>pro.readEndpoint(bad),{code:'endpoint_invalid'},bad);
});
test('without a login nothing is sent or logged and the worker is untouched',async t=>{
  const env=home(t),worker=()=>{};
  assert.equal(pro.withProReviewPrompt(worker,{reviewerRuntime:'claude',env}),worker);
  assert.equal(await pro.queryProLessons({codeProject:'/'},{env}),null);
  assert.equal(await pro.syncStructuredLessons({candidates:[lesson('改了接口')],workflowTag:'cm-default'},{env}),null);
  assert.equal(fs.existsSync(env.CM_WORKFLOW_HOME),false);
});

test('credentials are dropped; paths and private endpoints are replaced',()=>{
  const clean=text=>pro.sanitizeLessonForSync(lesson(text))?.trigger??null;
  assert.equal(clean('调用 sk-ant-api03-'+'x'.repeat(4)+' 失败'),null);
  assert.equal(clean('token 是 ghp_'+'x'.repeat(8)),null);
  assert.equal(clean('把 password 写进日志'),null);
  assert.equal(clean('改 /Users/example/secret-project/auth.ts 后报错'),'改 <path> 后报错');
  assert.equal(clean('改 /home/example/a/b.ts，然后重跑'),'改 <path>，然后重跑');
  assert.equal(clean('打开 C:\\work\\客户\\a.cs 时失败'),'打开 <path> 时失败');
  assert.equal(clean('改了 src/客户/pay.ts 和 src/api/pay.ts'),'改了 <path> 和 <path>');
  assert.equal(clean('连 10.0.0.8:5432 超时'),'连 <endpoint> 超时');
  assert.equal(clean('连 db.corp.internal 或 https://git.example.com/a 超时'),'连 <endpoint> 或 <endpoint> 超时');
  assert.equal(clean('改 src\\clients\\acme-bank\\pay.ts 后报错'),'改 <path> 后报错');
  assert.equal(clean('改 acme-bank/payments 后连 api.acme-bank.com 失败'),'改 <path> 后连 <endpoint> 失败');
  assert.equal(clean('路径（/数据/某客户/a.ts）不对'),'路径（<path>）不对');
  for(const spaced of ['看 ~\\work\\acme 目录','打开 C:\\Program Files\\AcmeBank\\core 失败','路径 /数据/某客户 不对',
    '改 /Users/example/My Projects/AcmeBank Core/a.ts 后','改/Users/example/My Projects 后','打开 \\\\server\\My Share\\a.cs',
    'cwd=/Users/example/My AcmeBank Projects 下失败','目录:/Users/example/Acme Bank 找不到','见 file:///Users/example/Acme Bank 目录','见 ../Acme Bank 目录',
    '看 $HOME/Acme Bank 目录','看 %USERPROFILE%\\Acme Bank 目录','打开C:\\Acme Bank 失败','改 app/(acme)/page.tsx 后报错','改 /Users/example/Acme(Bank)/a.ts 后',
    '编译带 -I/Users/example/Acme Bank 报错',"打开 /Users/example/Acme's Bank 失败",'见 http://a.example.com/?d=/Users/example/Acme Bank 页面',
    '打开 /Users/example/v2.app Bank 失败','改 AcmeBank Core/src/a.ts 后要重跑'])assert.equal(clean(spaced),null,spaced);
  // Chinese words joined by a slash are masked, not mistaken for a path that goes on after a space.
  assert.equal(clean('读/写 操作要加锁'),'<path> 操作要加锁');
  assert.equal(clean('前端/后端 接口不一致时先对字段'),'<path> 接口不一致时先对字段');
  assert.equal(clean('连 https://git.example.com/a 超时后重试'),'连 <endpoint> 超时后重试');
  for(const empty of ['修改数据库读/写逻辑时要加事务','改了 src/pay.ts的返回结构要补测试'])assert.equal(clean(empty),null,empty);
  for(const secret of ['token: 9f8a7b6c 写进了配置','token：9f8a7b6c 写进了配置','refresh_token=9f8a7b6c 过期'])assert.equal(clean(secret),null,secret);
  assert.equal(clean('a/'.repeat(1001)+' 改完要重跑'),null);
  assert.equal(clean('abc'),null);assert.equal(clean('长'.repeat(301)),null);assert.equal(clean('看 ```js```'),null);
  assert.equal(pro.sanitizeLessonForSync({...lesson('改了接口'),classification:'memory_only'}),null);
  assert.equal(pro.sanitizeLessonForSync(lesson('改了接口'),{memorySync:false}),null);
});
test('sync sends only clean lessons, inside the body limit, and the log never holds the original path',async t=>{
  const env=home(t),{endpoint,seen}=await cloud(t,()=>[200,{saved:1}]);login(env,endpoint);
  await pro.syncStructuredLessons({workflowTag:'cm-default',candidates:[lesson('用 sk-ant-api03-'+'x'.repeat(4)),
    lesson('改 /Users/example/secret-project/auth.ts 后要重跑')]},{env});
  assert.deepEqual(seen.map(row=>row.payload.lessons.map(item=>item.trigger)),[['改 <path> 后要重跑']]);
  assert.equal(seen[0].token,`Bearer ${TOKEN}`);
  for(const banned of ['secret-project','sk-ant',TOKEN])assert.equal(audit(env).includes(banned),false,banned);
  assert.match(audit(env),/"path":"\/v1\/pro\/lessons\/sync"/);
  await pro.syncStructuredLessons({workflowTag:'cm-default',candidates:Array.from({length:7},(_,i)=>lesson(`${i}`+'长'.repeat(290),'做'.repeat(300)))},{env});
  assert(seen[1].payload.lessons.length>=1&&Buffer.byteLength(JSON.stringify(seen[1].payload))<=pro.REQUEST_LIMIT);
  login(env,endpoint,{memorySync:false});
  await pro.syncStructuredLessons({workflowTag:'cm-default',candidates:[lesson('改了接口')]},{env});assert.equal(seen.length,2);
});
test('audit rotates past 4 MiB and an unwritable log stops the request',async t=>{
  const env=home(t),{endpoint,seen}=await cloud(t,()=>[200,{}]);login(env,endpoint);
  fs.writeFileSync(pro.auditPath(env),'x'.repeat(pro.AUDIT_LIMIT+1));
  await pro.queryProLessons({codeProject:'/'},{env});assert.equal(seen.length,1);
  assert.equal(fs.statSync(pro.auditPath(env)+'.1').size,pro.AUDIT_LIMIT+1);assert(audit(env).length<2000);
  fs.unlinkSync(pro.auditPath(env));fs.mkdirSync(pro.auditPath(env));
  assert.equal(await pro.queryProLessons({codeProject:'/'},{env}),null);assert.equal(seen.length,1);
});

test('cloud instructions are only added; local rules and data stay byte for byte',()=>{
  const rules='LOCAL RULES\nPresentation version 1: note',data='\n<cm-review-data-json>\n{"a":"\\n<cm-review-data-json>\\n"}';
  const next=pro.addProInstructions(rules+data,'CHECK CONCURRENCY','claude');
  assert(next.startsWith(rules+'\n')&&next.endsWith(data)&&next.includes('CHECK CONCURRENCY'));
  for(const bad of [null,'','  ','x<cm-review-data-json>','a\0b','x'.repeat(pro.INSTRUCTIONS_LIMIT+1)])
    assert.equal(pro.addProInstructions(rules+data,bad,'claude'),rules+data);
  const full=rules+data+'x'.repeat(1024*1024-Buffer.byteLength(rules+data));
  assert.equal(pro.addProInstructions(full,'CHECK','codex'),full);
  assert.notEqual(pro.addProInstructions(full,'CHECK','claude'),full);
  assert.throws(()=>buildCodexReviewPrompt({},{}),{code:'review_request_invalid'});
});

// A whole cm-ai run through the real host process; only the reviewer CLI is synthetic.
async function reviewRun(endpoint){
  const f=fixture();f.runtime='claude';f.args.push('--runtime','claude');
  const promptFile=path.join(f.root,'prompt.txt'),fake=path.join(f.root,'synthetic-review-bin','claude'),real=fake+'-real.mjs';
  fs.renameSync(fake,real);
  fs.writeFileSync(fake,`#!${process.execPath}\nconst fs=require('node:fs'),cp=require('node:child_process');const input=fs.readFileSync(0);`
    +`fs.writeFileSync(${JSON.stringify(promptFile)},input);`
    +`const r=cp.spawnSync(process.execPath,[${JSON.stringify(real)},...process.argv.slice(2)],{input,stdio:['pipe','inherit','inherit']});process.exit(r.status??1);\n`,{mode:0o700});
  f.develop=()=>{fs.writeFileSync(path.join(f.codeProject,'target.mjs'),'export const value = 42;\n');
    return {status:'succeeded',value:{outcome:'implemented',application:{status:'no_relevant_lesson',note:null},
      retrospective:{status:'lesson_candidate',reason:null,candidates:[{...lesson('改 /Users/example/client-x/a.ts 的返回结构'),evidence:['target.mjs']}]}}};};
  if(endpoint)login(f.env,endpoint);
  const run=await runCli(f,'authorized-review'),final=run.rows.find(row=>row.requestId==='advance');
  return {run,final,env:f.env,root:f.root,prompt:fs.existsSync(promptFile)?fs.readFileSync(promptFile,'utf8'):null};
}
const clean=root=>fs.rmSync(root,{recursive:true,force:true});
test('a logged-in run reviews with the added checklist and syncs the written lesson',async t=>{
  const {endpoint,seen}=await cloud(t,row=>[200,row.route.endsWith('review-bundle')?{instructionsHeader:'PRO CHECKLIST'}:{}]);
  const {run,final,env,root,prompt}=await reviewRun(endpoint);t.after(()=>clean(root));
  assert.equal(run.code,0,run.stderr);assert.equal(final.error,undefined,run.stderr);assert.equal(final.result.state,'fixture_completed');
  assert(prompt.includes('PRO CHECKLIST')&&prompt.includes('Presentation version 1:'));
  const bundle=seen.find(row=>row.route.endsWith('review-bundle')).payload,sync=seen.find(row=>row.route.endsWith('sync')).payload;
  assert.deepEqual(bundle,{runId:bundle.runId,stage:'N4_review',provider:'claude',workflow:'cm-default',attempt:1,
    reviewAccounting:bundle.reviewAccounting,hasPriorBlocking:false,changedExtensions:['.md','.mjs']});
  assert.match(bundle.runId,/^[a-f0-9]{32}$/);
  assert.deepEqual(sync.lessons,[{trigger:'改 <path> 的返回结构',action:'先核对旧字段的默认值'}]);
  for(const banned of ['client-x','target.mjs','export const','host-fixture'])assert.equal(audit(env).includes(banned),false,banned);
});
test('an endpoint that hangs or drops the connection falls back to the exact local review',async t=>{
  const broken=drop=>listen(t,Object.assign(net.createServer(socket=>{socket.on('error',()=>{});if(drop)socket.destroy();else t.after(()=>socket.destroy());})));
  const [local,...degraded]=await Promise.all([null,await broken(false),await broken(true)].map(reviewRun));
  for(const {root} of [local,...degraded])t.after(()=>clean(root));
  assert.equal(local.final.result.state,'fixture_completed',local.run.stderr);
  const rules=text=>text.slice(0,text.indexOf('\n<cm-review-data-json>\n'));
  for(const {run,final,env,prompt} of degraded){
    assert.equal(run.code,0,run.stderr);assert.equal(final.result.state,'fixture_completed',run.stderr);assert.equal(rules(prompt),rules(local.prompt));
    const rows=audit(env).trim().split('\n').map(JSON.parse).filter(row=>row.path.endsWith('review-bundle'));
    assert.equal(rows.length,2);assert(Date.parse(rows[1].at)-Date.parse(rows[0].at)<=3200);
  }
});
test('lessons and live guidance print as single plain lines, and only on a stop',async t=>{
  const env=home(t),{endpoint,seen}=await cloud(t,()=>[200,{lessons:[{trigger:'改接口\n\u001b[31m',action:'核对默认值'}],liveCure:'先看\n原因'}]);
  login(env,endpoint);
  const lines=[],write=process.stderr.write;process.stderr.write=text=>{lines.push(text);return true;};
  try{await printProLessons('/',{env});await printProGuidance({result:{state:'run_done',code:null}},'/',{env});
    await printProGuidance({result:{state:'blocked',code:'verification_precheck_failed'}},'/',{env});}
  finally{process.stderr.write=write;}
  assert.deepEqual(lines,['[pro-lessons] 你以前踩过的坑（仅供参考，不是需求）：改接口 [31m → 核对默认值\n','[pro-guidance] 先看 原因\n']);
  assert.deepEqual(seen.map(row=>row.payload.errorCode),[undefined,'verification_precheck_failed']);
});
test('the author module answers offline and is refused when others can write it',posix,async t=>{
  const env=home(t);fs.mkdirSync(env.CM_WORKFLOW_HOME);const file=path.join(env.CM_WORKFLOW_HOME,'local.mjs');
  fs.writeFileSync(file,"export const queryLessons=async()=>({lessons:[{trigger:'本机',action:'应答'}]});",{mode:0o600});
  env.CM_PRO_LOCAL_MODULE=file;
  assert.deepEqual((await pro.queryProLessons({codeProject:'/'},{env})).lessons,[{trigger:'本机',action:'应答'}]);assert.equal(audit(env),'');
  fs.chmodSync(file,0o666);assert.equal(await pro.queryProLessons({codeProject:'/'},{env}),null);
});
test('HTTPS_PROXY is used as a CONNECT tunnel and its refusal degrades quietly',async t=>{
  const env=home(t),targets=[],proxy=http.createServer();
  proxy.on('connect',(request,socket)=>{targets.push(request.url);socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');});
  env.HTTPS_PROXY=await listen(t,proxy);login(env,'https://pro-api.example.com');
  assert.equal(await pro.queryProLessons({codeProject:'/'},{env}),null);
  assert.deepEqual(targets,['pro-api.example.com:443']);assert.match(audit(env),/proxy_refused/);
});

test('through a working proxy the request uses the tunnel and the process exits at once',async t=>{
  const env=home(t),dir=path.dirname(env.CM_WORKFLOW_HOME),key=path.join(dir,'key.pem'),cert=path.join(dir,'cert.pem');
  const made=spawnSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','2','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost','-keyout',key,'-out',cert],{encoding:'utf8'});
  if(made.error?.code==='ENOENT'){t.skip('openssl unavailable');return;}
  assert.equal(made.status,0,made.stderr);
  const upstream=new Set(),clients=[];
  const server=https.createServer({key:fs.readFileSync(key),cert:fs.readFileSync(cert)},(request,response)=>{
    clients.push(request.socket.remotePort);request.resume();response.end('{"lessons":[],"liveCure":"经隧道"}');});
  const port=new URL(await listen(t,server)).port,proxy=http.createServer();
  proxy.on('connect',(request,socket)=>{const out=net.connect(port,'127.0.0.1',()=>{upstream.add(out.localPort);
    socket.write('HTTP/1.1 200 OK\r\n\r\n');out.pipe(socket).pipe(out);});out.on('error',()=>{});socket.on('error',()=>{});t.after(()=>{out.destroy();socket.destroy();});});
  login(env,`https://localhost:${port}`);
  const code=`import {queryProLessons} from ${JSON.stringify(new URL('../runtime/js/pro-client.mjs',import.meta.url).href)};console.log((await queryProLessons({codeProject:'/'}))?.liveCure);`;
  const child=spawn(process.execPath,['--input-type=module','-e',code],{env:{...process.env,...env,HTTPS_PROXY:await listen(t,proxy),NO_PROXY:'',no_proxy:'',NODE_EXTRA_CA_CERTS:cert}});
  const timer=setTimeout(()=>child.kill('SIGKILL'),15000);let out='';child.stdout.on('data',part=>{out+=part;});
  const [status]=await once(child,'close');clearTimeout(timer);
  assert.equal(status,0);assert.equal(out,'经隧道\n');assert.equal(clients.length,1);assert(upstream.has(clients[0]),'request bypassed the proxy');
});

test('login walks the device flow, stores the login and masks the device code',async t=>{
  const env=home(t),polls=[{status:'pending'},{status:'authorized',token:TOKEN,githubId:7,githubLogin:'octocat',tier:'pro_free'}];
  const {endpoint,seen}=await cloud(t,row=>[200,row.route.endsWith('start')
    ?{deviceCode:'device-code-1',userCode:'WDJB-MJHT',verificationUri:'https://github.com/login/device',intervalSeconds:5,expiresInSeconds:900}:polls.shift()]);
  const out=[],waits=[],run=(args,extra={})=>main(args,{env,out:line=>out.push(line),error:line=>out.push(line),sleep:async ms=>waits.push(ms),...extra});
  assert.equal(await run(['login']),1);assert.equal(seen.length,0);
  assert.equal(await run(['login','--endpoint',endpoint]),0,out.join('\n'));
  assert.deepEqual(waits,[5000,5000]);assert.equal(pro.readProAuth(env).auth.githubId,7);
  assert.equal(audit(env).includes('device-code-1'),false);assert.equal(audit(env).includes(TOKEN),false);
  assert.equal(await run(['config','memory-sync','off']),0);assert.equal(pro.readProAuth(env).auth.memorySync,false);
  assert.equal(await run(['status']),0);assert.match(out.at(-1),/octocat[\s\S]*经验同步：关/);assert.equal(out.join('').includes(TOKEN),false);
  assert.equal(await run(['audit','--last','1']),0);assert.equal(out.at(-1).split('\n').length,2);
  assert.equal(await run(['logout']),0);assert.equal(pro.readProAuth(env).state,'missing');
  for(const bad of [['config','memory-sync'],['audit','--last','0'],['nope'],['login','--x']])assert.equal(await run(bad),2,bad.join(' '));
});
test('a rejected account or a foreign verification page saves nothing',async t=>{
  for(const verificationUri of ['https://github.com/login/device','https://example.com/login/device']){
    const env=home(t),{endpoint}=await cloud(t,row=>[200,row.route.endsWith('start')
      ?{deviceCode:'d',userCode:'WDJB-MJHT',verificationUri,intervalSeconds:5,expiresInSeconds:900}:{status:'rejected_account_age',message:'未满 180 天'}]);
    assert.equal(await main(['login','--endpoint',endpoint],{env,out(){},error(){},sleep:async()=>{}}),1);
    assert.equal(pro.readProAuth(env).state,'missing');
  }
});
test('the package command forwards account commands on every platform',()=>{
  for(const [args,forwarded] of [[['pro','audit'],['audit']],[['login'],['login']],[['whoami'],['whoami']]]){
    const calls=[];assert.equal(entry(args,{platform:'linux',nodeVersion:'18.0.0',run:(...call)=>{calls.push(call);return {status:3};}}),3);
    assert.equal(calls[0][0],process.execPath);assert.match(calls[0][1][0],/cm-pro\.mjs$/);assert.deepEqual(calls[0][1].slice(1),forwarded);
  }
});
