import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {claudeWorker,claudeReviewArgs,claudeReviewFingerprint,claudePreflightMatches} from '../runtime/js/cm-ai/worker-claude.mjs';
import {killProcessGroup,ownerGuardSource} from './fixtures/process-cleanup.mjs';

const config={cwd:'/tmp',model:'claude-fixture',cli:'never-dispatch-real-cli'};
const receipt={passed:true,provider:'claude',prompt_transport:'stdin',config_fingerprint:claudeReviewFingerprint(config)};
const messages=[
  {type:'system',subtype:'init',session_id:'fresh-review'},
  {type:'assistant',session_id:'fresh-review',parent_tool_use_id:null,
    message:{role:'assistant',content:[{type:'text',text:'review'}]}},
  {type:'result',subtype:'success',session_id:'fresh-review',is_error:false,num_turns:1,structured_output:{verdict:'approved'},result:'{"verdict":"approved"}'},
];
test('review schema is canonical without metadata and invalidates legacy preflight fingerprint',()=>{
  const args=claudeReviewArgs(config.model),index=args.indexOf('--json-schema');
  assert.ok(index>0);assert.equal(args.lastIndexOf('--json-schema'),index);
  const expected=JSON.parse(readFileSync(new URL('../runtime/js/cm-ai/review-result.schema.json',import.meta.url),'utf8'));
  delete expected.$schema;delete expected.$id;
  const schema=JSON.parse(args[index+1]);assert.deepEqual(schema,expected);
  assert.equal('$schema' in schema,false);assert.equal('$id' in schema,false);
  // The schema changes the effective CLI configuration, so old diagnostic receipts must expire.
  const legacyArgs=args.slice();legacyArgs.splice(index,2);
  const legacy=createHash('sha256').update(JSON.stringify({cwd:config.cwd,cli:config.cli,args:legacyArgs,
    environmentPolicy:1,promptTransport:'stdin'})).digest('hex');
  assert.notEqual(claudeReviewFingerprint(config),legacy);
  assert.equal(claudePreflightMatches({...receipt,config_fingerprint:legacy},config),false);
  assert.equal(claudePreflightMatches(receipt,config),true);
});
function fake(action, observed) {
  return (cli,args,options)=>{
    observed.push({cli,args,options});
    const child=new EventEmitter();
    child.pid=12345;observed.at(-1).child=child;
    child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();
    let input='';child.stdin.on('data',chunk=>{input+=chunk;});
    let closed=false;
    const close=(code,signal)=>{if(!closed){closed=true;child.emit('close',code,signal);}};
    child.kill=signal=>{queueMicrotask(()=>close(null,signal));return true;};
    child.stdin.on('finish',()=>queueMicrotask(()=>action({child,close,input})));
    return child;
  };
}
const rateLimit=(overrides={})=>({type:'rate_limit_event',session_id:'fresh-review',
  rate_limit_info:{status:'allowed',resetsAt:123,nested:{raw:'private'},list:['private']},...overrides});
test('successful forbidden tool triggers synchronous group SIGKILL without completion',async()=>{
  const observed=[],events=[],kills=[];
  const worker=claudeWorker({...config,preflight:receipt,
    killProcess:(pid,signal)=>{kills.push({pid,signal});observed.at(-1).child.kill(signal);},
    spawnProcess:fake(({child})=>{
      const wire=[messages[0],{...messages[1],message:{role:'assistant',content:[{type:'tool_use',id:'bash-1',name:'Bash',input:{}}]}},
        {type:'user',session_id:'fresh-review',message:{role:'user',content:[{type:'tool_result',tool_use_id:'bash-1',is_error:false}]}},
        ...messages.slice(1)];
      child.stdout.write(wire.map(JSON.stringify).join('\n')+'\n');
      assert.deepEqual(kills,[{pid:-12345,signal:'SIGKILL'}]);
    },observed)});
  const result=await worker({prompt:'synthetic'}, {signal:new AbortController().signal,onEvent:e=>events.push(e)});
  // The base code is kept for callers; the suffix names what was rejected, never its content.
  assert.deepEqual(result,{status:'failed',code:'unexpected_tool_or_content:{"k":"tool_result_not_error","m":"user","b":"tool_result","t":"Bash","e":false}'});
  assert.ok(!events.some(e=>e.event==='turn.completed'||e.event==='item.completed'));
  assert.equal(events.at(-1).signal,'SIGKILL');
});
async function runMessages(wireMessages,onNotice){
  const observed=[],events=[];
  const worker=claudeWorker({...config,preflight:receipt,onNotice,
    killProcess:(_pid,signal)=>observed.at(-1).child.kill(signal),
    spawnProcess:fake(({child,close})=>{
      child.stdout.write(wireMessages.map(JSON.stringify).join('\n')+'\n');close(0,null);
    },observed)});
  const result=await worker({prompt:'synthetic-only'},
    {signal:new AbortController().signal,onEvent:e=>events.push(e)});
  return {result,events};
}
// 回归点：审查/开发进程曾不带 ANTHROPIC_BASE_URL，走网关的用户请求发错地方（2026-12 用户反馈，维护者批准只放开这一项）。
test('Claude workers pass the gateway address but no other routing or credential variables',async()=>{
  const {claudeEnvironment}=await import('../runtime/js/cm-ai/worker-claude.mjs');
  const saved={...process.env};
  try{
    Object.assign(process.env,{ANTHROPIC_BASE_URL:'https://gateway.example.test',ANTHROPIC_AUTH_TOKEN:'not-passed',
      HTTPS_PROXY:'http://proxy.example.test',HTTP_PROXY:'http://proxy.example.test',NODE_OPTIONS:'--require x',CLAUDE_CODE_USE_BEDROCK:'1',CLAUDE_CODE_USE_VERTEX:'1'});
    const env=claudeEnvironment();
    assert.equal(env.ANTHROPIC_BASE_URL,'https://gateway.example.test');
    for(const key of ['ANTHROPIC_AUTH_TOKEN','HTTPS_PROXY','HTTP_PROXY','NODE_OPTIONS','CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX'])assert.equal(env[key],undefined,key);
    delete process.env.ANTHROPIC_BASE_URL;
    assert.equal(Object.hasOwn(claudeEnvironment(),'ANTHROPIC_BASE_URL'),false,'absent stays absent');
  }finally{for(const key of Object.keys(process.env))if(!(key in saved))delete process.env[key];Object.assign(process.env,saved);}
});
test('only the reviewer switches on-demand tool loading off, in the worker and in what it hands the CLI',async()=>{
  const {claudeEnvironment,claudeReviewEnvironment}=await import('../runtime/js/cm-ai/worker-claude.mjs');
  assert.equal(claudeReviewEnvironment().ENABLE_TOOL_SEARCH,'false');
  // The developer worker shares claudeEnvironment and keeps its tools as they were.
  assert.equal(Object.hasOwn(claudeEnvironment(),'ENABLE_TOOL_SEARCH'),false);
  const {ENABLE_TOOL_SEARCH:_,...rest}=claudeReviewEnvironment();
  assert.deepEqual(rest,claudeEnvironment());
  let launched=null;
  const worker=claudeWorker({...config,preflight:receipt,spawnProcess:(_cli,_args,options)=>{launched=options.env;throw Error('stop before any process');}});
  await worker({prompt:'synthetic-only'},{signal:new AbortController().signal,onEvent:()=>{}});
  assert.equal(launched.ENABLE_TOOL_SEARCH,'false');
});
test('UI invalidation prefix does not stop the Claude reviewer before init',async()=>{
  const notices=[],notice={type:'system',subtype:'ui_invalidate',session_id:'fresh-review',payload:{text:'not forwarded'}};
  const actual=await runMessages([notice,...messages],n=>notices.push(n));
  assert.deepEqual(actual,await runMessages(messages));
  assert.deepEqual(notices,[{kind:'claude_system_notice',subtype:'ui_invalidate'}]);
});
// 回归点：托管的 SessionStart 钩子在 init 前输出 hook_started/hook_response，审查曾一律 missing_init（2026-12 用户反馈）。
test('managed hook notices before init do not stop the reviewer and never forward hook output',async()=>{
  const notices=[],hooks=[{type:'system',subtype:'hook_started',session_id:'fresh-review',hook_name:'SessionStart',output:'not forwarded'},
    {type:'system',subtype:'hook_response',session_id:'fresh-review',stdout:'secret-ish',exit_code:0}];
  const actual=await runMessages([...hooks,...messages],n=>notices.push(n));
  assert.deepEqual(actual,await runMessages(messages));
  // Same allowlisted summary as after init: hook name kept, hook output dropped.
  assert.deepEqual(notices,[{kind:'claude_system_notice',subtype:'hook_started',hook_name:'SessionStart'},{kind:'claude_system_notice',subtype:'hook_response'}]);
  for(const [wire,code] of [[hooks,'incomplete_result'],[[hooks[0],...messages.slice(1)],'missing_init'],
    [Array.from({length:33},()=>hooks[0]),'unexpected_event']]){
    const failed=await runMessages(wire);
    assert.equal(failed.result.status,'failed');assert.equal(failed.result.code,code,JSON.stringify(failed.result));
    assert(!failed.events.some(e=>e.event==='turn.completed'));
  }
});
test('UI invalidation without init or with a different session never produces review success',async()=>{
  const notice={type:'system',subtype:'ui_invalidate',session_id:'fresh-review'};
  for(const [wire,code] of [[[notice],'incomplete_result'],[[notice,{...messages[0],session_id:'other'}],'session_mismatch'],
    [[notice,...messages.slice(1)],'missing_init']]){
    const actual=await runMessages(wire);
    assert.deepEqual(actual.result,{status:'failed',code});
    assert(!actual.events.some(e=>e.event==='turn.completed'));
    assert.equal(actual.events.at(-1).event,'process_closed');
  }
});
test('worker accepts 88 and 4096 thinking heartbeats but rejects 4097 without completion',async()=>{
  const baseline=await runMessages(messages);
  for(const count of [88,4096,4097]){
    const notices=[],wire=[messages[0],...Array.from({length:count},()=>({
      type:'system',subtype:'thinking_tokens',session_id:'fresh-review',estimated_tokens:10})),...messages.slice(1)];
    const actual=await runMessages(wire,n=>notices.push(n));
    assert.deepEqual(notices,[]);
    if(count<=4096)assert.deepEqual(actual,baseline);
    else{
      assert.deepEqual(actual.result,{status:'failed',code:'unexpected_event'});
      assert(!actual.events.some(e=>e.event==='turn.completed'||e.event==='item.completed'));
    }
  }
});
test('thinking remains subject to the existing 1000000-byte total worker output cap',async()=>{
  const heartbeat={type:'system',subtype:'thinking_tokens',session_id:'fresh-review',padding:''};
  const wire=[messages[0],heartbeat,...messages.slice(1)];
  const overhead=Buffer.byteLength(wire.map(JSON.stringify).join('\n')+'\n');
  heartbeat.padding='x'.repeat(1_000_000-overhead);
  assert.deepEqual(await runMessages(wire),await runMessages(messages));
  heartbeat.padding+='x';
  const actual=await runMessages(wire);
  assert.deepEqual(actual.result,{status:'failed',code:'output_limit'});
  assert(!actual.events.some(e=>e.event==='turn.completed'));
});
test('worker forwards scalar-only rate limit notices without changing results or observer events',async()=>{
  const baseline=await runMessages(messages);
  for(const count of [1,8,32]){
    const notices=[],wire=[messages[0],...Array.from({length:count},()=>rateLimit()),...messages.slice(1)];
    const actual=await runMessages(wire,n=>notices.push(n));
    assert.deepEqual(actual,baseline);
    assert.deepEqual(notices,Array.from({length:count},()=>({kind:'rate_limit',info:{status:'allowed',resetsAt:123}})));
    assert.deepEqual(await runMessages(wire),baseline);
    assert.deepEqual(await runMessages(wire,()=>{throw Error('notice consumer');}),baseline);
  }
});
test('worker rejects mismatched, excessive, unknown and terminal rate limit events',async()=>{
  for(const [wire,code,count] of [
    [[messages[0],rateLimit({session_id:'other'}),...messages.slice(1)],'session_mismatch',0],
    [[messages[0],...Array.from({length:33},()=>rateLimit()),...messages.slice(1)],'unexpected_event',32],
    [[messages[0],rateLimit({type:'foo_event'}),...messages.slice(1)],'unexpected_event',0],
    [[rateLimit(),...messages],'missing_init',0],
    [[...messages,rateLimit()],'unexpected_event',0],
  ]){
    const notices=[],{result,events}=await runMessages(wire,n=>notices.push(n));
    assert.deepEqual(result,{status:'failed',code});assert.equal(notices.length,count);
    assert.ok(events.every(e=>['thread.started','turn.started','item.completed','turn.completed','process_closed'].includes(e.event)));
  }
});
test('single stdin dispatch maps actual close; prompt never enters argv; repeat refused',async()=>{
  const observed=[],events=[],control={signal:new AbortController().signal,onEvent:e=>events.push(e)};
  const worker=claudeWorker({...config,preflight:receipt,spawnProcess:fake(({child,close,input})=>{
    assert.equal(input,'synthetic-only');
    const wire=messages.map(JSON.stringify).join('\n');
    child.stdout.write(wire.slice(0,13));child.stdout.write(wire.slice(13));close(0,null);
  },observed)});
  assert.equal((await worker({prompt:'synthetic-only'},control)).status,'succeeded');
  assert.equal((await worker({prompt:'synthetic-only'},control)).code,'worker_dispatch_limit');
  assert.equal(observed.length,1);assert.ok(!observed[0].args.includes('synthetic-only'));
  assert.ok(observed[0].args.includes('--safe-mode'));
  assert.equal(observed[0].options.env.CLAUDE_CODE_MAX_RETRIES,'0');
  assert.deepEqual(events.at(-1),{event:'process_closed',exit_code:0,signal:null,timed_out:false});
});
test('failure, timeout, explicit cancellation and missing preflight remain distinct',async()=>{
  for(const kind of ['signal','invalid','limit','timeout','cancel','spawn']) {
    const observed=[],events=[],controller=new AbortController();
    const worker=claudeWorker({...config,preflight:receipt,timeoutMs:kind==='timeout'?5:1000,
      killProcess:(_pid,signal)=>observed.at(-1).child.kill(signal),
      spawnProcess:kind==='spawn'?()=>{throw Error('private diagnostic');}:fake(({child,close})=>{
        if(kind==='signal')close(null,'SIGTERM');
        if(kind==='invalid')child.stdout.write('not-json\n');
        if(kind==='limit')child.stdout.write('x'.repeat(1_000_001));
        if(kind==='cancel')controller.abort();
      },observed)});
    const result=await worker({prompt:'synthetic'}, {signal:controller.signal,onEvent:e=>events.push(e)});
    assert.equal(result.status,kind==='cancel'?'cancelled':'failed');
    assert.equal(result.code,({signal:'incomplete_result',invalid:'invalid_event',limit:'output_limit',
      timeout:'timeout',cancel:'cancelled',spawn:'spawn_failed'})[kind]);
    if(kind==='timeout')assert.equal(events.at(-1).timed_out,true);
  }
  let count=0;
  for(const preflight of [undefined,{...receipt,provider:'codex'},{...receipt,config_fingerprint:'wrong'}]) {
    const result=await claudeWorker({...config,preflight,spawnProcess:()=>{count++;}})
      ({prompt:'synthetic'},{signal:new AbortController().signal,onEvent:()=>{}});
    assert.equal(result.code,'tool_preflight_missing');
  }
  assert.equal(count,0);
});
test('timeout kills inherited-pipe descendants, including TERM-ignoring children',
  {skip:process.platform==='win32'},async()=>{
    for (const descendantStdio of ['inherit','ignore']) {
    let descendant,leader;
    // Both guards watch this test process, never the leader, so a missed group kill still shows.
    const hung=ownerGuardSource()+"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)";
    // 1.5 s leaves a loaded CI runner time to start the leader and report the
    // descendant pid before the timeout fires; the assertions below scale with it.
    const worker=claudeWorker({...config,preflight:receipt,timeoutMs:1500,
      spawnProcess:(_cli,_args,options)=>{
        const child=spawn(process.execPath,['-e',
          `${ownerGuardSource()}const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e',
          ${JSON.stringify(hung)}],{stdio:['ignore','${descendantStdio}','${descendantStdio}']});
          process.stderr.write(String(c.pid)+'\\n');setInterval(()=>{},1000);`],options);
        leader=child.pid;child.stderr.on('data',chunk=>{descendant=Number(String(chunk).trim());});
        return child;
      }});
    try {
      const started=Date.now();
      const result=await worker({prompt:'synthetic'}, {signal:new AbortController().signal,onEvent:()=>{}});
      assert.equal(result.code,'timeout');assert.ok(Date.now()-started<8000);
      assert.ok(Date.now()-started>=2400,'leader close must not cancel group escalation');
      assert.ok(Number.isInteger(descendant));
      const gone=()=>{try{process.kill(descendant,0);return false;}catch(error){return error.code==='ESRCH';}};
      for(const deadline=Date.now()+3000;!gone()&&Date.now()<deadline;)await new Promise(resolve=>setTimeout(resolve,25));
      assert.ok(gone(),'group SIGKILL must reach the TERM-ignoring descendant');
    } finally {
      killProcessGroup(leader);
      if(Number.isInteger(descendant))try{process.kill(descendant,'SIGKILL');}catch{}
    }
    }
  });

test('worker forwards system notice summaries without changing result or observation',async()=>{
  const baseline=await runMessages(messages);
  const subtypes=['api_retry','hook_started','hook_response','commands_changed'];
  const wire=[messages[0],...subtypes.map(subtype=>({type:'system',subtype,session_id:'fresh-review',
    output:'private output',stdout:'private stdout',stderr:'private stderr',commands:['private command']})),
    rateLimit(),...messages.slice(1)];
  const notices=[];
  assert.deepEqual(await runMessages(wire,n=>notices.push(n)),baseline);
  assert.deepEqual(notices,[...subtypes.map(subtype=>({kind:'claude_system_notice',subtype})),
    {kind:'rate_limit',info:{status:'allowed',resetsAt:123}}]);
  assert.deepEqual(await runMessages(wire),baseline);
  assert.deepEqual(await runMessages(wire,()=>{throw Error('notice consumer');}),baseline);
});

// A CLI-authored reminder (isSynthetic user text) is a notice, not a boundary
// break: the worker neither kills the reviewer nor changes the observer events.
test('synthetic CLI reminder is reported as a notice; between a call and its result it is still rejected with a summary',async()=>{
  const synthetic={type:'user',session_id:'fresh-review',parent_tool_use_id:null,isSynthetic:true,
    message:{role:'user',content:[{type:'text',text:'[structured-output-enforce] You MUST call the StructuredOutput tool.'}]}};
  const baseline=await runMessages(messages);
  const notices=[];
  const reminded=await runMessages([messages[0],messages[1],synthetic,{...messages[2],num_turns:2}],n=>notices.push(n));
  assert.deepEqual(reminded.result,baseline.result);assert.deepEqual(reminded.events,baseline.events);
  assert.deepEqual(notices,[{kind:'claude_system_notice',subtype:'synthetic_user'}]);
  const pending=await runMessages([messages[0],{...messages[1],message:{role:'assistant',content:[{type:'tool_use',id:'out',name:'StructuredOutput',input:{}}]}},synthetic,messages[2]]);
  assert.deepEqual(pending.result,{status:'failed',code:'unexpected_tool_or_content:{"k":"user_content","m":"user","b":"text","t":null,"e":null}'});
  assert.ok(!pending.events.some(e=>e.event==='item.completed'));
});
