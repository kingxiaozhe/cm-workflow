// CM_CLAUDE_PREFLIGHT=channel: managed machines pin ANTHROPIC_BASE_URL, so the loopback sink can
// never receive a request (user report 2026-12, re-patched locally on every CM upgrade). The channel
// mode runs the real review argv/env once and judges the CLI's init self-report plus one real answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {previewClaudeTools} from '../runtime/js/cm-ai/claude-tool-preview.mjs';
import {claudeReviewArgs,claudeReviewFingerprint,claudePreflightMatches} from '../runtime/js/cm-ai/worker-claude.mjs';

const fixture=fileURLToPath(new URL('./fixtures/claude-channel-fake.mjs',import.meta.url));
const verification={files:['value.mjs','value.test.mjs'],checks:[{id:'unit',command:[process.execPath,'value.test.mjs']}],
  mutationPaths:['value.mjs'],timeoutMs:5000};
const SECRET_KEY='fixture-auth-material-7f3a';

function fakeClaude(scenario){
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-channel-')));
  const outFile=path.join(dir,'observed.json');
  const cli=path.join(dir,'claude');
  fs.writeFileSync(cli,`#!/bin/sh\nexec '${process.execPath}' '${fixture}' '${JSON.stringify({scenario,outFile})}' "$@"\n`,{mode:0o755});
  return {dir,cli,outFile};
}
async function runChannel(scenario,options={}){
  const fake=fakeClaude(scenario);
  const saved={key:process.env.ANTHROPIC_API_KEY,url:process.env.ANTHROPIC_BASE_URL};
  process.env.ANTHROPIC_API_KEY=SECRET_KEY;process.env.ANTHROPIC_BASE_URL='https://gateway.example.invalid';
  try{
    const started=Date.now();
    const config=await previewClaudeTools({cwd:fake.dir,model:'fixture-model',cli:fake.cli,preflightMode:'channel',
      channelTimeoutMs:15000,...options});
    return {config,fake,elapsed:Date.now()-started};
  }finally{
    for(const [key,value] of [['ANTHROPIC_API_KEY',saved.key],['ANTHROPIC_BASE_URL',saved.url]]){
      if(value===undefined)delete process.env[key];else process.env[key]=value;
    }
  }
}
const skip={skip:process.platform==='win32'};

test('channel: matching init and a real answer pass with approved-channel evidence and the review fingerprint',skip,async()=>{
  const {config,fake}=await runChannel('ok',{reviewAccounting:1});
  const {preflight}=config;
  assert.equal(preflight.passed,true);
  assert.equal(preflight.failure_reason,null);
  assert.equal(preflight.isolation,'approved-channel');
  assert.equal(preflight.evidence,'cli-init-self-report');
  assert.equal(preflight.provider,'claude');
  assert.equal(preflight.prompt_transport,'stdin');
  const options={cwd:fake.dir,model:'fixture-model',cli:fake.cli,reviewAccounting:1};
  assert.equal(preflight.config_fingerprint,claudeReviewFingerprint(options));
  assert.equal(claudePreflightMatches({review_accounting_v1:preflight},options),true);
  // Same argv and environment as the real review: no sink, no config dir, gateway kept.
  const observed=JSON.parse(fs.readFileSync(fake.outFile,'utf8'));
  assert.deepEqual(observed.args,claudeReviewArgs('fixture-model',null,null,null,1));
  assert.equal(observed.cwd,fake.dir);
  assert.equal(observed.env.ANTHROPIC_BASE_URL,'https://gateway.example.invalid');
  assert.equal(observed.env.CLAUDE_CONFIG_DIR,null);
  assert.equal(observed.env.CM_SKILL_HINTS,'off');
  assert.equal(observed.env.ENABLE_TOOL_SEARCH,'false');
  assert.ok(observed.inputLength>0);
  // Receipt keeps safe fields only: no prompt, answer or credentials.
  const text=JSON.stringify(config);
  for(const banned of ['SECRET-ANSWER-TEXT',SECRET_KEY,'gateway.example.invalid','CM-PROBE','x-api-key'])
    assert.equal(text.includes(banned),false,banned);
  fs.rmSync(fake.dir,{recursive:true,force:true});
});

for(const [scenario,reason] of [['api_error','no_successful_answer'],['synthetic_success','no_successful_answer'],
  ['extra_tool','init_mismatch'],['wrong_model','init_mismatch'],['unrecognized','model_unrecognized'],
  ['multi_init','multiple_init'],['nonzero','nonzero_exit'],['no_init','stopped_before_init']])
  test(`channel: ${scenario} fails with ${reason}`,skip,async()=>{
    const {config,fake,elapsed}=await runChannel(scenario);
    assert.equal(config.preflight.passed,false);
    assert.equal(config.preflight.failure_reason,reason);
    assert.equal(config.preflight.isolation,'approved-channel');
    assert.equal(config.preflight.evidence,'cli-init-self-report');
    // Mismatched or repeated init stops the CLI at once instead of paying for an answer.
    if(['extra_tool','wrong_model','multi_init'].includes(scenario))assert.ok(elapsed<10000,`${scenario} took ${elapsed}ms`);
    const text=JSON.stringify(config);
    assert.equal(text.includes('SECRET-ANSWER-TEXT'),false);assert.equal(text.includes(SECRET_KEY),false);
    fs.rmSync(fake.dir,{recursive:true,force:true});
  });

test('channel: spawn failure is spawn_failed',skip,async()=>{
  const {preflight}=await previewClaudeTools({cwd:os.tmpdir(),model:'fixture-model',cli:'/nonexistent/claude-cm-fixture',
    preflightMode:'channel'});
  assert.equal(preflight.passed,false);
  assert.equal(preflight.failure_reason,'spawn_failed');
  const thrown=await previewClaudeTools({cwd:os.tmpdir(),model:'fixture-model',preflightMode:'channel',
    spawnProcess:()=>{throw Error('fixture spawn refused');}});
  assert.equal(thrown.preflight.failure_reason,'spawn_failed');
  assert.equal(thrown.preflight.cli_started,false);
});

test('channel: timeout kills the whole process group',skip,async()=>{
  const {config,fake}=await runChannel('timeout',{channelTimeoutMs:3000});
  assert.equal(config.preflight.passed,false);
  assert.equal(config.preflight.failure_reason,'timed_out');
  const grand=Number(fs.readFileSync(fake.outFile+'.grand','utf8'));
  let alive=true;
  for(let i=0;i<40&&alive;i++){
    try{process.kill(grand,0);await new Promise(resolve=>setTimeout(resolve,25));}catch{alive=false;}
  }
  if(alive)try{process.kill(grand,'SIGKILL');}catch{}
  assert.equal(alive,false,'grandchild survived the timeout');
  fs.rmSync(fake.dir,{recursive:true,force:true});
});

test('channel with verification accepts only a connected cm_review server',skip,async()=>{
  const transport={cwd:null,mcpConfig:'FIXED-MCP'};
  const ok=await runChannel('ok_verify',{verification,verificationTransport:transport});
  assert.equal(ok.config.preflight.passed,true);
  assert.deepEqual(JSON.parse(fs.readFileSync(ok.fake.outFile,'utf8')).args,
    claudeReviewArgs('fixture-model',null,verification,transport,undefined));
  assert.equal(ok.config.preflight.config_fingerprint,claudeReviewFingerprint({cwd:ok.fake.dir,model:'fixture-model',
    cli:ok.fake.cli,verification}));
  for(const scenario of ['verify_failed_mcp','verify_extra_mcp','ok']){
    const {config}=await runChannel(scenario,{verification,verificationTransport:transport});
    assert.equal(config.preflight.passed,false,scenario);
    assert.equal(config.preflight.failure_reason,'init_mismatch',scenario);
  }
  // Without verification an MCP server or the verification tools are a mismatch too.
  const {config}=await runChannel('ok_verify');
  assert.equal(config.preflight.failure_reason,'init_mismatch');
});

test('CM_CLAUDE_PREFLIGHT selects the mode; unknown values are rejected',skip,async()=>{
  const saved=process.env.CM_CLAUDE_PREFLIGHT;
  try{
    process.env.CM_CLAUDE_PREFLIGHT='bogus';
    await assert.rejects(previewClaudeTools({cwd:os.tmpdir(),model:'fixture-model'}),{code:'invalid_claude_preflight_mode'});
    await assert.rejects(previewClaudeTools({cwd:os.tmpdir(),model:'fixture-model',preflightMode:'CHANNEL'}),
      {code:'invalid_claude_preflight_mode'});
    process.env.CM_CLAUDE_PREFLIGHT='channel';
    const fake=fakeClaude('ok');
    const {preflight}=await previewClaudeTools({cwd:fake.dir,model:'fixture-model',cli:fake.cli});
    assert.equal(preflight.isolation,'approved-channel');
    fs.rmSync(fake.dir,{recursive:true,force:true});
    // Unset, empty and `sink` keep the loopback sink path unchanged.
    for(const value of [undefined,'','sink']){
      if(value===undefined)delete process.env.CM_CLAUDE_PREFLIGHT;else process.env.CM_CLAUDE_PREFLIGHT=value;
      if(process.platform!=='darwin'){
        await assert.rejects(previewClaudeTools({cwd:os.tmpdir(),model:'fixture-model'}),{code:'unsupported_probe_isolation'});
        continue;
      }
      const {preflight:sink}=await previewClaudeTools({cwd:os.tmpdir(),model:'fixture-model',
        spawnProcess:()=>{throw Error('fixture spawn refused');}});
      assert.equal(sink.isolation,'macos-loopback-sandbox');
      assert.equal(Object.hasOwn(sink,'evidence'),false);
      assert.equal(Object.hasOwn(sink,'failure_reason'),false);
    }
  }finally{
    if(saved===undefined)delete process.env.CM_CLAUDE_PREFLIGHT;else process.env.CM_CLAUDE_PREFLIGHT=saved;
  }
});

test('managed-endpoint explanation names the channel opt-in; channel receipts get no sink explanation',async()=>{
  const {claudeProbeDiagnosis}=await import('../runtime/js/cm-ai/claude-probe-diagnosis.mjs');
  const unreached={provider:'claude',passed:false,cli_started:true,message_requests:0,process_code:'incomplete_result',
    exit_code:3,request_checks:[{startup:true}]};
  for(const flow of ['review','fix'])assert.match(claudeProbeDiagnosis({preflight:unreached},{flow}),/CM_CLAUDE_PREFLIGHT=channel.*较弱证据/);
  const channel={provider:'claude',passed:false,failure_reason:'stopped_before_init',isolation:'approved-channel',
    evidence:'cli-init-self-report',cli_started:true,init_events:1};
  assert.equal(claudeProbeDiagnosis({preflight:channel}),null);
});
