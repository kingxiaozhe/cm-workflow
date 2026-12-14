// A reviewer CLI that fails while starting (2026-12 user report: the external
// review process exited at once with no output and the run had no exit).
// Covers the worker side: its own failure class, the bounded and redacted
// stderr tail, and the pure "process proven gone" classification replay uses.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {claudeWorker,claudeReviewFingerprint} from '../runtime/js/cm-ai/worker-claude.mjs';
import {codexWorker} from '../runtime/js/cm-ai/worker-codex.mjs';
import {configFingerprint} from '../runtime/js/cm-ai/codex-config.mjs';
import {createClaudeReviewRun} from '../runtime/js/cm-ai/claude-review-adapter.mjs';
import {createStderrTail,redactDiagnosticText,validStderrTail,REVIEW_STDERR_TAIL_CHARS} from '../runtime/js/cm-ai/review-stderr-tail.mjs';
import {externalReviewerGoneWithoutResult,reviewerStartFailure,REVIEWER_PROVIDER_FAILURES} from '../runtime/js/cm-ai/provider-review-observation.mjs';
import {reviewFailureClass,reviewStderrTail} from '../runtime/js/cm-ai/cm-ai-conversation-entry.mjs';

// Generated at run time so secret scanners do not read a key literal here.
const SECRET='sk-ant-'+'api03-'+Array.from({length:16},(_,i)=>'Zx'[i%2]+i%10).join('');
function realClaude(t,script){
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-start-failure-')));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const cli=path.join(tmp,'fake-claude');fs.writeFileSync(cli,`#!/bin/sh\ncat >/dev/null\n${script}\n`,{mode:0o755});
  const options={cwd:tmp,model:'fixture',cli};
  const preflight={passed:true,provider:'claude',prompt_transport:'stdin',config_fingerprint:claudeReviewFingerprint(options)};
  return claudeWorker({...options,preflight,timeoutMs:20000});
}
async function run(worker,{reconcile=false}={}){
  const events=[],tails=[],receipts=[];
  const control={signal:new AbortController().signal,onEvent:event=>events.push(event),onStderrTail:tail=>tails.push(tail),
    ...(reconcile?{onReconciliation:receipt=>receipts.push(receipt)}:{})};
  const result=await worker({prompt:'synthetic'},control);
  return {result,events,tails,receipts};
}
const pem=edge=>['-----'+edge,'RSA','PRIVATE','KEY-----'].join(' ');
const init='printf \'%s\\n\' \'{"type":"system","subtype":"init","session_id":"sess-1"}\'';

test('a Claude reviewer that exits non-zero right after init is process_failed_on_start, not an unrecognized stream',async t=>{
  // The reported shape: init, an event the decoder does not know, then exit 1.
  const worker=realClaude(t,`${init}\nprintf '%s\\n' '{"type":"auth_status","session_id":"sess-1"}'\necho "Error: model claude-sonnet-5 is not available. key ${SECRET}" >&2\nexit 1`);
  const {result,events,tails}=await run(worker);
  assert.deepEqual(result,{status:'failed',code:'process_failed_on_start'});
  assert.deepEqual(events.map(event=>event.event),['thread.started','turn.started','process_closed']);
  assert.deepEqual(events.at(-1),{event:'process_closed',exit_code:1,signal:null,timed_out:false});
  assert.equal(REVIEWER_PROVIDER_FAILURES[result.code],'reviewer_process_failed_on_start');
  // The stderr tail survives for the operator, without the key.
  assert.equal(tails.length,1);assert.match(tails[0],/model claude-sonnet-5 is not available/);
  assert(!tails[0].includes(SECRET)&&!tails[0].includes('Z0x1Z2'),tails[0]);assert(validStderrTail(tails[0]));
});
test('a Claude reviewer that prints nothing and exits non-zero is process_failed_on_start with zero stream events',async t=>{
  const worker=realClaude(t,'echo "claude: unknown option --json-schema" >&2\nexit 2');
  const {result,events,tails}=await run(worker);
  assert.deepEqual(result,{status:'failed',code:'process_failed_on_start'});
  assert.deepEqual(events,[{event:'process_closed',exit_code:2,signal:null,timed_out:false}]);
  assert.deepEqual(tails,['claude: unknown option --json-schema']);
});
test('through the review adapter under a reconciliation control, a start failure issues no receipt and still delivers its stderr tail',async t=>{
  const worker=realClaude(t,`${init}\necho "401 unauthorized" >&2\nexit 1`);
  const events=[],tails=[],receipts=[];
  // Any well-formed review request; the fake CLI never reads it.
  const adapter=(request,control)=>worker({prompt:'synthetic'},{signal:control.signal,onEvent:control.onEvent,
    onStderrTail:control.onStderrTail,onTerminal:result=>receipts.push(result)});
  const result=await adapter(null,{signal:new AbortController().signal,onEvent:event=>events.push(event),onStderrTail:tail=>tails.push(tail)});
  assert.deepEqual(result,{status:'failed',code:'process_failed_on_start'});
  assert.deepEqual(receipts,[]);assert.deepEqual(tails,['401 unauthorized']);
  assert.equal(typeof createClaudeReviewRun,'function');
});
test('a successful Claude review reports no stderr tail even when the CLI wrote to stderr',async t=>{
  const worker=realClaude(t,`${init}
printf '%s\\n' '{"type":"assistant","session_id":"sess-1","parent_tool_use_id":null,"message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}'
printf '%s\\n' '{"type":"result","subtype":"success","session_id":"sess-1","is_error":false,"num_turns":1,"structured_output":{"verdict":"approved"}}'
echo "debug noise" >&2
exit 0`);
  const {result,tails}=await run(worker);
  assert.equal(result.status,'succeeded');assert.deepEqual(tails,[]);
});
// In-memory child: exit codes and signals chosen exactly.
function fakeClaude(action){
  const options={cwd:'/tmp',model:'claude-fixture',cli:'never-dispatch-real-cli'};
  let child;
  return claudeWorker({...options,preflight:{passed:true,provider:'claude',prompt_transport:'stdin',config_fingerprint:claudeReviewFingerprint(options)},
    killProcess:(_pid,signal)=>child.kill(signal),
    spawnProcess:()=>{
      child=new EventEmitter();child.pid=12345;
      child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();
      let closed=false;
      const close=(code,signal)=>{if(closed)return;closed=true;child.stdout.end();child.stderr.end();setImmediate(()=>child.emit('close',code,signal));};
      child.kill=signal=>{close(null,signal);return true;};
      child.stdin.on('finish',()=>queueMicrotask(()=>action({child,close})));child.stdin.resume();
      return child;
    }});
}
const line=message=>JSON.stringify(message)+'\n';
test('an unrecognized event that the worker itself had to kill keeps reviewer_stream_unrecognized',async()=>{
  // No exit code of its own: the process only ended because the worker signalled it.
  const worker=fakeClaude(({child})=>{child.stdout.write(line({type:'system',subtype:'init',session_id:'s'})+line({type:'brand_new_event',session_id:'s'}));});
  const {result,events}=await run(worker);
  assert.deepEqual(result,{status:'failed',code:'unexpected_event'});
  assert.equal(events.at(-1).signal,'SIGTERM');assert.equal(REVIEWER_PROVIDER_FAILURES[result.code],'reviewer_stream_unrecognized');
});
test('a non-zero exit after review content started is not a start failure',async()=>{
  const worker=fakeClaude(({child,close})=>{
    child.stdout.write(line({type:'system',subtype:'init',session_id:'s'})
      +line({type:'assistant',session_id:'s',parent_tool_use_id:null,message:{role:'assistant',content:[{type:'text',text:'reviewing'}]}}));
    close(1,null);
  });
  const {result}=await run(worker);
  assert.deepEqual(result,{status:'failed',code:'incomplete_result'});
});
test('an API failure reported by the CLI keeps its own class when the process then exits non-zero',async()=>{
  const worker=fakeClaude(({child,close})=>{
    child.stdout.write(line({type:'system',subtype:'init',session_id:'s'})
      +line({type:'assistant',session_id:'s',parent_tool_use_id:null,error:'model_not_found',message:{role:'assistant',content:[{type:'text',text:'x'}]}}));
    close(1,null);
  });
  const {result}=await run(worker);
  assert.deepEqual(result,{status:'failed',code:'reviewer_model_not_found'});
});
function fakeCodex(action){
  const options={cwd:'/tmp',model:'fixture'};
  return codexWorker({...options,schemaPath:'/unused',cli:'/must-not-run',timeoutMs:5000,
    preflight:{passed:true,cli_model:options.model,config_fingerprint:configFingerprint(options)},
    spawnProcess(){
      const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();
      let closed=false;
      const close=(code,signal=null)=>{if(closed)return;closed=true;child.stdout.end();child.stderr.end();setImmediate(()=>child.emit('close',code,signal));};
      child.kill=signal=>{close(null,signal);return true;};
      queueMicrotask(()=>action({child,close}));
      return child;
    }});
}
test('a Codex reviewer that exits non-zero before any review event is process_failed_on_start with a redacted stderr tail',async()=>{
  const worker=fakeCodex(({child,close})=>{
    child.stderr.write(`error: unexpected status 401 Unauthorized, Authorization: Bearer ${SECRET}\n`);close(1);
  });
  const {result,events,tails}=await run(worker);
  assert.deepEqual(result,{status:'failed',code:'process_failed_on_start'});
  assert.deepEqual(events,[{event:'process_closed',exit_code:1,signal:null,timed_out:false}]);
  assert.equal(tails.length,1);assert.match(tails[0],/401 Unauthorized/);assert(!tails[0].includes('Z0x1Z2'),tails[0]);
});
test('a Codex reviewer that reported a provider failure keeps provider_failed, and one that exits 0 without an answer keeps incomplete_result',async()=>{
  const failed=fakeCodex(({child,close})=>{
    child.stdout.write(line({type:'thread.started',thread_id:'t-1'})+line({type:'turn.started'})+line({type:'turn.failed',error:{message:'boom'}}));close(1);
  });
  assert.equal((await run(failed)).result.code,'provider_failed');
  const silent=fakeCodex(({child,close})=>{child.stdout.write(line({type:'thread.started',thread_id:'t-1'})+line({type:'turn.started'}));close(0);});
  assert.deepEqual((await run(silent)).result,{status:'failed',code:'incomplete_result'});
});

// One row per class of secret a CLI or gateway error may carry (the list at the top of
// review-stderr-tail.mjs). Each is pushed through the real collector, and the raw text is
// also offered to the check a journal record and a status must pass.
test('every class of secret in the stderr tail is masked, and neither a journal record nor a status accepts the unmasked text',()=>{
  const long='Ab1'.repeat(30),short='abcd1234';
  const join=(...parts)=>parts.join('');   // prefixes assembled at run time (secret scanners)
  const classes={
    // (Short letters-only lines: only the block rule can hide them.)
    'PEM private key block':[`${pem('BEGIN')}\nMIIEvQIBADANBg\nkeybody+tail==\n${pem('END')}`,/MIIEvQ|keybody|tail==/],
    'Cookie header':[`Cookie: sid=${short}; theme=dark9`,/abcd1234|dark9/],
    'Set-Cookie header with a long value':[`Set-Cookie: sid=${long}; Path=/; other=${short}`,/Ab1Ab1|abcd1234/],
    'Authorization Bearer':[`Authorization: Bearer ${long}`,/Ab1Ab1/],
    'Authorization of another scheme':[`Authorization: Token ${short} extra9`,/abcd1234|extra9/],
    'Proxy-Authorization Basic':[`Proxy-Authorization: Basic dXNlcjpwYXNz`,/dXNlcjpwYXNz/],
    'x-api-key header':[`x-api-key: ${short}`,/abcd1234/],
    // Review 2026-12-14 (round 6): keeping error names readable must not open these.
    'authentication and authorization names':['authorization_code=abc123 authentication: secretval\nX-Authentication: s3cret\n"authentication": "plain words9"',/abc123|secretval|s3cret|words9/],
    'a key printed after an error name':[`AuthenticationError: invalid x-api-key ${SECRET}; KeyError: token=tok9${short}`,/Z0x1Z2|abcd1234/],
    'other key headers':['X-Goog-Api-Key: plainvalue\nPRIVATE-TOKEN: othervalue\nx-amz-security-token: thirdvalue',/plainvalue|othervalue|thirdvalue/],
    'custom key, token and secret headers':[`x-goog-api-key: ${short}\nx-auth-token: tok9${short}\nx-client-secret: "two words9"`,/abcd1234|two|words9/],
    'Bearer value outside a header':[`sent bearer ${short} to gateway`,/abcd1234/],
    'Basic value outside a header':['using Basic dXNlcjpwYXNz',/dXNlcjpwYXNz/],
    'sk- key':[`key ${SECRET} rejected`,/Z0x1Z2/],
    'GitHub token':[join('gh','p_','A1b2C3d4E5f6G7h8I9j0'),/A1b2C3d4/],
    'Slack token':[join('xox','b-','1234567890-abcdefghij'),/1234567890-abcdefghij/],
    'AWS access key id':[join('AK','IA','IOSFODNN7EXAMPLE'),/IOSFODNN7/],
    'Google API key':[join('AI','za','SyA1b2C3d4E5f6G7h8'),/SyA1b2C3/],
    'Stripe key':[join('sk','_live_','a1B2c3D4e5'),/a1B2c3D4e5/],
    'URL user:pass@':['GET https://user:p4ssw0rd@gateway.internal/v1 failed',/p4ssw0rd|user:/],
    'URL query of any parameter name':['GET https://h.example.io/v?foo=bar123&x=zz9 403',/bar123|zz9/],
    'URL query token, key and signature':[`https://gw.example.com/v1?token=${short}&key=k9${short}&signature=sig9zz`,/abcd1234|sig9zz/],
    'environment variable NAME=value':[`ANTHROPIC_API_KEY=${short} OPENAI_TOKEN=t0k9 DB_PASSWORD=hunter2 MY_SECRET='two words9'`,/abcd1234|t0k9|hunter2|words9/],
    'JSON field':[`{"api_key": "${short}", "refresh_token":"r3fresh", "model":"claude-sonnet-5"}`,/abcd1234|r3fresh/],
    'command-line flag':['claude --api-key abcdef --model x; tool --token "two words9" -password hunter',/abcdef|words9|hunter/],
    'password in a sentence':['login failed: password is hunter2; secret was "top level9"',/hunter2|level9/],
    'JWT':[join('ey','JhbGciOiJIUzI1NiJ9','.','eyJzdWIiOiIxIn0','.','c2lnbmF0dXJl'),/JhbGciOi|c2lnbmF0/],
    'mail address':['account someone@example.com is not allowed',/someone@/],
    'hex digest':['digest 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',/9f86d081884c7d65/],
    'long opaque run':[`blob ${long}${long} end`,/Ab1Ab1/],
    'mixed-case letter token':['opaque abcdefGHijKLmnOPqrST end',/abcdefGH/],
    'session id':[`sessionid=${short}; jsessionid=${short}`,/abcd1234/],
  };
  for(const [name,[text,secret]] of Object.entries(classes)){
    const tail=createStderrTail();tail.push(`Error: request failed\n${text}\nlast line\n`);
    const out=tail.finish();
    assert.doesNotMatch(out,secret,`${name}: ${out}`);assert(validStderrTail(out),name);
    assert.match(out,/last line$/,name);
    // The unmasked text itself is never a valid tail: replay and status refuse it.
    assert.equal(validStderrTail(text.replace(/\n/g,' ')),false,name);
    assert.equal(reviewStderrTail({state:'unknown',reviewInvocation:{result:{outcome:'failed',stderrTail:text.replace(/\n/g,' ')}}}),null,name);
  }
});
test('the stderr tail hides keys, tokens, credentials in URLs and mail addresses, and stays bounded',()=>{
  const cases=[
    [`key ${SECRET} rejected`,/Z0x1Z2|sk-ant/],
    ['Authorization: Bearer abcdefghijklmnop','abcdefghijklmnop'],
    ['x-api-key: '+'0123456789abcdef'.repeat(2),'0123456789abcdef'],
    ['ANTHROPIC_API_KEY=shortsecret1 token: "tok_live_9" password=hunter2','shortsecret1'],
    ['token: "tok_live_9"','tok_live_9'],['password=hunter2 next','hunter2'],
    ['GET https://user:p4ss@gateway.internal/v1/messages?api_key=abc&x=1 failed',/p4ss|api_key=abc/],
    ['jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl','eyJhbGci'],
    ['contact someone@example.com','someone@example.com'],
    ['digest 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08','9f86d081884c7d65'],
    ['cookie: sessionid=abc123def456','abc123def456'],
    // Review 2026-12-14: shapes the first version let through.
    ['Cookie: a=b; session=zzz9\nnext line',/session|zzz9/],
    ['token abcd1234 rejected','abcd1234'],['key abc12345','abc12345'],
    ['password is hunter2','hunter2'],['password is: hunter2','hunter2'],
    ['secret="two words" tail',/two|words/],["api_key: 'first second'",/first|second/],
    ['Bearer:abcd','abcd'],['opaque abcdefGHijKLmnOPqrST end','abcdefGH'],
    ['cookies: sid=abc; other=xyz9',/xyz9|sid=abc/],['sessionid=abc123 ok','abc123'],
    // Review 2026-12-14 (round 3): one long value must not let the rest of a cookie
    // header or of a key block through.
    [`Cookie: sid=${'Ab1'.repeat(30)}; foo=bar1 baz=qux2`,/foo|bar1|qux2/],
    [`Set-Cookie: sid=${'Ab1'.repeat(30)}; Path=/; foo=bar1`,/foo|bar1|Path/],
    [`cookies: ${'Ab1'.repeat(30)}; foo=bar1`,/foo|bar1/],
    [`curl -H "Cookie: ${'Ab1'.repeat(30)}; foo=bar1"`,/foo|bar1/],
    // Review 2026-12-14 (round 4): an Authorization header of any scheme goes whole.
    ['Authorization: Token abcd1234 next','abcd1234'],['Authorization: ApiKey abcdefgh','abcdefgh'],
    ['Authorization: Digest username=bob, response=zz99',/bob|zz99/],['Proxy-Authorization: AWS4-HMAC-SHA256 Credential=AK/x, Signature=beef12',/beef12|AK\/x/],
    ['Authorization: Bearer "abc12345678"','abc12345678'],['"authorization": "Custom one two"',/one|two/],
    // (The header is assembled at run time so secret scanners do not read a key block here.)
    [`${pem('BEGIN')}${'Qw9+'.repeat(20)}\nlastline+abc==\n${pem('END')}`,/lastline|abc==/],
  ];
  for(const [text,secret] of cases){
    const out=redactDiagnosticText(text);
    if(secret instanceof RegExp)assert.doesNotMatch(out,secret,out);else assert(!out.includes(secret),out);
    assert.equal(redactDiagnosticText(out),out,'redaction is stable');
  }
  // What a person needs to read stays readable.
  for(const readable of ['model claude-sonnet-5-5 not found (404) ECONNREFUSED 127.0.0.1:8443',
    'key not found; token limit exceeded; max tokens 4096','AuthenticationError PermissionDeniedError: 401 unauthorized',
    // The commonest login failures keep their status code (review 2026-12-14: was masked).
    'AuthenticationError: 401 Unauthorized','anthropic.AuthenticationError: Error code: 401 - invalid x-api-key',
    'Error: authentication_error: 403 forbidden','claude: unknown option --json-schema','Not logged in · Please run /login'])
    assert.equal(redactDiagnosticText(readable),readable);
  // A long URL path is masked, its host is not.
  assert.equal(redactDiagnosticText(`GET https://api.example.com/v1/${'seg/'.repeat(20)} 404`),'GET https://api.example.com/[已隐去] 404');
  // A window that starts inside a cookie line drops that partial line.
  const cut=createStderrTail();cut.push('Cookie: a=b; '+'c=d; '.repeat(2000)+'last=zz9\nError: gateway refused\n');
  assert.equal(cut.finish(),'Error: gateway refused');
  // Bounded work on text built to make the name rules backtrack (was seconds to minutes
  // for a few KiB; this runs in the host when the reviewer process closes).
  for(const hostile of ['key'.repeat(2700),'token_'.repeat(1300),'auth'.repeat(2000)+'=','a'.repeat(8192),'aA'.repeat(4096),
    'x.'.repeat(4096),'a%'.repeat(4096),' '.repeat(8000)+'key',('key'.repeat(20)+' ').repeat(130),'"'.repeat(8192),'a='.repeat(4096)]){
    const startedAt=process.hrtime.bigint();const out=redactDiagnosticText(hostile);
    const elapsedMs=Number(process.hrtime.bigint()-startedAt)/1e6;
    assert(elapsedMs<1500,`${hostile.slice(0,12)}… took ${Math.round(elapsedMs)} ms`);assert.equal(redactDiagnosticText(out),out);
  }
  // A cookie header takes its own line only, and the stored single line passes its own check.
  const cookie=createStderrTail();cookie.push('Cookie: a=b; session=zzz9\nError: model x is not available\n');
  const stored=cookie.finish();assert.match(stored,/model x is not available$/);assert.doesNotMatch(stored,/zzz9|a=b/);assert(validStderrTail(stored));
  // Bounded: only the end is kept, and a key cut by the window start does not leak.
  const tail=createStderrTail();
  tail.push(SECRET.repeat(400));tail.push(` boundary${SECRET}\nlast line: ${'x'.repeat(2000)} end`);
  const text=tail.finish();
  assert(Array.from(text).length<=REVIEW_STDERR_TAIL_CHARS);assert(text.endsWith('end'));assert(!text.includes('Z0x1Z2'),text);
  assert(validStderrTail(text));
  const unbroken=createStderrTail();unbroken.push('A1'.repeat(10000));assert.equal(unbroken.finish(),null);
  assert.equal(createStderrTail().finish(),null);
  // A journal or status never carries an unredacted or oversized value.
  for(const bad of [`key ${SECRET}`,'x'.repeat(REVIEW_STDERR_TAIL_CHARS+1),'two\nlines','',null,7])assert.equal(validStderrTail(bad),false);
});

const closed=(exit=1,extra={})=>({event:'process_closed',exit_code:exit,signal:null,timed_out:false,...extra});
const started=[{event:'thread.started',provider_thread:'review-thread'},{event:'turn.started',item_type:null}];
const observation=(events,code,status='failed')=>({version:1,kind:'cm-provider-review-observation',requestDigest:'0'.repeat(64),events,result:{status,code}});
test('external reviews: only a process proven gone, not by timeout, with no final message counts as an abandonable end',()=>{
  const yes=[
    observation([...started,closed()],'unexpected_event'),      // the reported record (0.27.2)
    observation([...started,closed()],'process_failed_on_start'),
    observation([closed(2)],'incomplete_result'),               // zero stream events
    observation([],'spawn_failed'),                             // never started
    observation([...started,closed()],'reviewer_model_not_found'),
    observation([...started,closed(null,{signal:'SIGTERM'})],'output_limit'),
    observation([...started,closed()],'unexpected_tool_or_content:{"k":"empty_content","m":"assistant","b":null,"t":null,"e":null}'),
  ];
  for(const value of yes)assert.equal(externalReviewerGoneWithoutResult(value,'claude'),true,JSON.stringify(value));
  const final=[...started,{event:'item.completed',item_type:'agent_message'}];
  const no=[
    observation([...started,closed(143,{timed_out:true})],'timeout'),                  // a timeout
    observation([...started,closed(143,{timed_out:true})],'unexpected_event'),
    observation(started,'unexpected_event'),                                           // no observed close
    observation([...started,closed()],'process_cleanup_unknown'),                      // cleanup not proven
    observation([...final,closed()],'incomplete_result'),                              // a final message was received
    observation([...final,closed()],'invalid_output_json'),
    observation([...final,{event:'turn.completed',item_type:null},closed(0)],'unexpected_event'),
    observation([...started,closed()],'unexpected_tool_or_content:{"k":"tool_result_not_error","m":"user","b":"tool_result","t":"Bash","e":false}'), // a tool ran
    observation([...started,closed()],'unexpected_tool_or_content'),                   // too old to tell
    observation([...started,closed()],'unexpected_assistant'),                         // outside the known classes
    observation([closed()],'spawn_failed'),                                            // contradictory record
    observation([...started,closed()],'cancelled','cancelled'),
    observation([...started,closed(),closed()],'unexpected_event'),                    // malformed stream
    null,
  ];
  for(const value of no)assert.equal(externalReviewerGoneWithoutResult(value,'claude'),false,JSON.stringify(value));
  // A Claude-only boundary summary never qualifies for Codex.
  assert.equal(externalReviewerGoneWithoutResult(yes.at(-1),'codex'),false);
});
test('the start-failure wording applies to startup-only records with a non-zero exit code, old codes included',()=>{
  assert.deepEqual(reviewerStartFailure(observation([...started,closed()],'unexpected_event')),{exitCode:1,started:true});
  assert.deepEqual(reviewerStartFailure(observation([closed(2)],'incomplete_result')),{exitCode:2,started:false});
  assert.deepEqual(reviewerStartFailure(observation([...started,closed()],'process_failed_on_start')),{exitCode:1,started:true});
  for(const value of [
    observation([...started,closed(0)],'incomplete_result'),observation([...started,closed(null,{signal:'SIGTERM'})],'unexpected_event'),
    observation([...started,closed(143,{timed_out:true})],'timeout'),observation([...started,closed()],'reviewer_auth_failed'),
    observation([...started,{event:'item.completed',item_type:'agent_message'},closed()],'incomplete_result'),
    observation([...started,{event:'turn.failed',item_type:null},closed()],'incomplete_result')])
    assert.equal(reviewerStartFailure(value),null,JSON.stringify(value));
});
test('status projects the class and the stderr tail of a review that ended without a verdict, never of an accepted one',()=>{
  const inspection={kind:'cm-provider-review-failure',category:'provider',failure:'reviewer_process_failed_on_start'};
  const status={state:'pending_review',code:'review_provider_failed',reviewInvocation:{result:{outcome:'failed',inspection,stderrTail:'401 unauthorized'}}};
  assert.equal(reviewFailureClass(status),'reviewer_process_failed_on_start');
  assert.equal(reviewStderrTail(status),'401 unauthorized');
  assert.equal(reviewStderrTail({...status,state:'unknown'}),'401 unauthorized');
  assert.equal(reviewStderrTail({...status,state:'approved'}),null);
  assert.equal(reviewStderrTail({...status,reviewInvocation:{result:{outcome:'observed',stderrTail:'x'}}}),null);
  assert.equal(reviewStderrTail({...status,reviewInvocation:{result:{outcome:'failed',stderrTail:`key ${SECRET}`}}}),null);
});
