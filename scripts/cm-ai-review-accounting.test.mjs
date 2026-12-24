import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildManifest} from './cm-spec-manifest.mjs';
import {inventory} from './cm-test-suite.mjs';
import {configFingerprint} from '../runtime/js/cm-ai/codex-config.mjs';
import {claudePreflightMatches,claudeReviewArgs,claudeReviewFingerprint} from '../runtime/js/cm-ai/worker-claude.mjs';
import {claudeDeveloperArgs,validateClaudeProposal} from '../runtime/js/cm-ai/worker-claude-developer.mjs';
import {codexDeveloperWorker} from '../runtime/js/cm-ai/worker-codex-developer.mjs';
import {digest,requestFor} from '../runtime/js/cm-ai/effect-contract.mjs';
import {buildReviewPrompt,buildReducedReviewPrompt,VARIANT_NOTE} from '../runtime/js/cm-ai/codex-review-adapter.mjs';
import {REVIEW_ACCOUNTING_INSTRUCTIONS,CARRIED_OVER_RULE} from '../runtime/js/cm-ai/review-accounting-schema.mjs';
import {VERDICT_RULES,REUSE_RULE} from '../runtime/js/cm-ai/review-verdict-rules.mjs';
import {buildDeveloperPrompt,buildReducedDeveloperPrompt,validateDeveloperValue} from '../runtime/js/cm-ai/developer-adapter.mjs';
import {EXECUTION_POLICY_V1,EXECUTION_POLICY_V2} from '../runtime/js/cm-ai/execution-policy.mjs';
import {expandReviewData} from '../runtime/js/cm-ai/review-presentation.mjs';
import {expandReviewDataV2} from '../runtime/js/cm-ai/review-presentation-delta.mjs';
import {captureReviewBaseline,createReviewPackage} from '../runtime/js/cm-ai/review-package.mjs';
// Claude review prompts carry file contents as text (contentRef table); expand before reading bytes.
const expanded=data=>data.presentation?.version===2?expandReviewDataV2(data):data.presentation?expandReviewData(data):data;
import {reviewPaths,reviewReceipt,reviewResult} from '../runtime/js/cm-ai/review-runner.mjs';
import {validateReviewResponses} from '../runtime/js/cm-ai/review-accounting.mjs';
import {stageAllowed} from '../runtime/js/cm-ai/durable-runner-state.mjs';
import {developmentRetryable} from '../runtime/js/cm-ai/cm-ai-conversation-entry.mjs';
import {inspectProviderReviewFailure,inspectProviderReviewLive} from '../runtime/js/cm-ai/provider-review-observation.mjs';
import {cmInitRuleTargets} from '../runtime/js/cm-init/draft-generation.mjs';
import {guardFixtureSource} from './fixtures/process-cleanup.mjs';

const sha=value=>createHash('sha256').update(value).digest('hex');
const identity={repositoryId:'accounting-fixture',runId:'accounting-run',taskId:'T-001',attempt:1};
const feature='1.work',sourcePath='target.mjs';
const finding={id:'F1',severity:'P2',path:sourcePath,message:'A refresh replaces the value',
  evidence:'Refreshing with stale data lowers the latest approved value.',rule:'The approved value never decreases on a refresh.'};
const sibling={...finding,id:'F2',rule:'The approved value never decreases on a cancellation.'};
const response={id:'F1',status:'fixed',paths:[sourcePath],change:'Keep the newest approved value.',
  verification:'Run the target syntax check and exercise stale refreshes.',
  siblings:'Checked the cancellation handler and added a revision comparison there.'};
const learning={application:{status:'no_relevant_lesson',note:null},
  retrospective:{status:'no_new_lesson',candidates:[],reason:null}};
const resolution=(id,status='closed')=>({id,status,evidence:'Compared all handlers and checked the regression evidence.'});
const reviewPrior=(findings=[finding,sibling])=>({verdict:'changes_requested',packageDigest:'d'.repeat(64),
  examinedPaths:[sourcePath],findings,summary:'These rules apply to every entry point.'});
const schema=name=>fs.readFileSync(new URL('../runtime/js/cm-ai/'+name,import.meta.url));
const file=(path,content)=>({path,type:'file',mode:420,size:content.length,
  sha256:sha(content),contentBase64:content.toString('base64')});
function reviewPackage(attempt=2){
  const lines=Array.from({length:240},(_,i)=>'line '+String(i).padStart(5,'0')+' carries complete unchanged review evidence.\n');
  const before=Buffer.from(lines.join(''));
  lines[7]='First change preserves Unicode 中文 and 😀.\n';
  lines[179]='Second change preserves all other code.\n';
  const changes=[{path:sourcePath,before:file(sourcePath,before),after:file(sourcePath,Buffer.from(lines.join('')))}];
  const requirements=[file('requirements.md',Buffer.from('Preserve the approved value.\n'))];
  const checks=[{id:'syntax',command:['fixture'],outcome:'passed',exitCode:0,evidence:'Synthetic isolated check'}];
  const body={version:1,kind:'cm-review-package',identity:{...identity,attempt},
    rootDigest:'b'.repeat(64),baseIdentity:'c'.repeat(64),scope:[sourcePath],changes,requirements,checks,
    artifactDigest:digest(changes),requirementsDigest:digest(requirements),checksDigest:digest(checks)};
  return {...body,packageDigest:digest(body)};
}
function reviewRequest(provider,{enabled=true,attempt=2,findings}={}){
  const pkg=reviewPackage(attempt);
  const prior=attempt===1?null:reviewPrior(findings);
  const priorReview=enabled||prior===null?prior:{...prior,findings:prior.findings.map(({rule,...f})=>f)};
  return requestFor({invocationId:'independent-review-'+attempt,identity:pkg.identity,role:'reviewer',provider,
    requestedModel:'fixture',contextId:'fresh-review-'+attempt,
    payload:{reviewPackage:pkg,priorReview,...(enabled?{reviewAccounting:1}:{})}});
}
function developerRequest(provider,{enabled=true,attempt=2,findings}={}){
  const pkg=reviewPackage(attempt),prior=attempt===1?null:reviewPrior(findings);
  const priorReview=enabled||prior===null?prior:{...prior,findings:prior.findings.map(({rule,...f})=>f)};
  return requestFor({invocationId:'developer-'+attempt,identity:pkg.identity,role:'developer',provider,
    requestedModel:'fixture',contextId:'author',
    payload:{scope:pkg.scope,requirements:pkg.requirements,priorReview,...(enabled?{reviewAccounting:1}:{})}});
}
const outputFor=(request,answers)=>({verdict:'approved',packageDigest:request.payload.reviewPackage.packageDigest,
  examinedPaths:reviewPaths(request.payload.reviewPackage),findings:[],summary:'Independent review complete.',...answers});

test('the one suite inventory includes this fixture exactly once in ordinary',()=>{
  const suites=inventory(),name='scripts/cm-ai-review-accounting.test.mjs';
  assert.equal(suites.ordinary.filter(file=>file===name).length,1);
  assert.equal(suites.native.includes(name),false);
});

test('legacy review and developer presentation, schema and receipt have frozen bytes',()=>{
  // Prompt hashes re-pinned deliberately when the shared verdict rules capped findings that
  // need a specification-excluded condition at P3 and the reviewer was told about the
  // approved requirements text (requirementsExcerpt), and again when the second round was told to
  // report unnamed input variants as P3 scope questions (VARIANT_NOTE), and again when a copy of code the package
  // itself shows became a P2 finding and the developer was told to search before writing (REUSE_RULE),
  // and again for the developer prompt only when it was told that a requirement that cannot be met stays as written and unsatisfied
  // (DEVELOPER_UNMEETABLE_NOTE; review prompts and the fallback wording did not move); receipt and schema bytes are unchanged.
  // Since the default Claude prompt now uses the lossless text presentation at every size (Wue fix-quick-add-cn-clock, 2026-12-10),
  // Claude without a policy produces exactly the V1 bytes; Codex keeps every frozen form.
  const legacy={review:[],developers:[],receipt:null,schema:[]};
  for(const provider of ['codex','claude']){
    const request=reviewRequest(provider,{enabled:false});
    for(const policy of [null,EXECUTION_POLICY_V1,EXECUTION_POLICY_V2])
      legacy.review.push(sha(buildReviewPrompt(request,provider,policy)));
    legacy.developers.push(sha(buildDeveloperPrompt(developerRequest(provider,{enabled:false}),provider)));
  }
  const request=reviewRequest('codex',{enabled:false}),result=outputFor(request);
  const call={invocationId:request.invocationId,contextId:request.contextId,provider:'codex',requestedModel:'fixture',
    effectiveModel:'unknown',channel:'host-authorized',started:true,terminal:'succeeded',requestDigest:request.requestDigest,
    resultDigest:digest(result),providerThreadId:'fresh-provider-thread'};
  legacy.receipt=sha(JSON.stringify(reviewReceipt({request,call,result,reviewPackage:request.payload.reviewPackage,
    developerProvider:'codex',fallbackReasons:[]})));
  for(const name of ['review-result.schema.json','codex-developer-output.schema.json','codex-developer-basic-output.schema.json',
    'claude-developer-proposal.schema.json'])legacy.schema.push(sha(schema(name)));
  legacy.schema.push(sha(claudeReviewArgs('fixture').at(-1)));
  const review=[
    '6960e422420cd78b4a824e4954d3130d6383af86a75486a366278c93195f3b4e',
    'b8d1c51144d686a0e95b88e3294248ff7deaaad02d746dcd8b65eba17f6ea5bc',
    '8351486cf0bdc214c6064aef7c792b7c33c0b6bae24ed88ea45053b0c8204ff9'
  ];
  // The fallback wording (used when the current instructions would not fit) is
  // byte for byte the prompt that preceded the specification-boundary rule.
  const before=['1fa72b2c335785e31acd5e40b1e40809164c733ab5f478da2e42624175a9b2c0',
    'f79ec21a0fa0285a69d5a22affecb76e9810ff1f6bc22fa20b8706e91867e54e',
    '3c673b122469ccac02c7a7db2b77ff5a6cbf1d135020975b73795a48b742db44'];
  for(const provider of ['codex','claude']){
    const request=reviewRequest(provider,{enabled:false});
    assert.deepEqual([null,EXECUTION_POLICY_V1,EXECUTION_POLICY_V2].map(policy=>sha(buildReducedReviewPrompt(request,provider,policy))),
      provider==='claude'?[before[1],before[1],before[2]]:before);
    assert.equal(sha(buildReducedDeveloperPrompt(developerRequest(provider,{enabled:false}),provider)),
      '6bf2b0486e4de8c239160cc8048cd1d8d41a99c66358b553a2253287f271e237');
  }
  assert.deepEqual(legacy,{review:[...review,review[1],review[1],review[2]],
    developers:Array(2).fill('d1aab5c0f610c5cd942c9adcacad2a36d5f23b690ae6c2a943c5b900f5c309da'),
    receipt:'3afd7ea6595f60b64b8c3a9c110fa99db03389fed771f343d89c6edbc8e1f275',
    schema:[
      'b0adb2dc6d67fe71fea5ca776194bed4d43daa74dd6151f25e33094b0519b988',
      '20fbf4b0b2e2f2c3d52b27095b02a56576821a73dc2103c645ee456120d840db',
      '71ede9c6427cc76cc29cba338aff60cfd0125afdd27cddb355ffb07289a24085',
      '0df3ce4303429a5682c17f1c935fea9a85d6722988b95626fc921e14629f19ab',
      '00131b46075dfa9b96297afeb8750ae0fa3fa6a45bafac2c311fe9138896ddff'
    ]});
});

const normalizedEvents=[
  {event:'thread.started',provider_thread:'fresh-provider-thread'},
  {event:'turn.started',item_type:null},
  {event:'item.completed',item_type:'agent_message'},
  {event:'turn.completed',item_type:null},
  {event:'process_closed',exit_code:0,signal:null,timed_out:false}
];
function observation(request,value){
  return [JSON.stringify({version:1,kind:'cm-provider-review-observation',requestDigest:request.requestDigest,
    events:normalizedEvents,result:{status:'succeeded',value}}),
  JSON.stringify({request,developerThreadId:'author',excludedThreadIds:[]})];
}
const priorClosures=[resolution('F1'),resolution('F2')];
for(const [name,options,value,code] of [
  ['P2 rule is missing',{attempt:1},{verdict:'changes_requested',
    findings:[(({rule,...f})=>f)(finding)],resolutions:null},'invalid_finding_shape'],
  ['P2 rule is null',{attempt:1},{verdict:'changes_requested',
    findings:[{...finding,rule:null}],resolutions:null},'invalid_finding_shape'],
  ['P2 rule exceeds 300 UTF-8 bytes',{attempt:1},{verdict:'changes_requested',
    findings:[{...finding,rule:'规'.repeat(101)}],resolutions:null},'invalid_finding_shape'],
  ['P2 rule is multiline',{attempt:1},{verdict:'changes_requested',
    findings:[{...finding,rule:'first\u2028second'}],resolutions:null},'invalid_finding_shape'],
  ['P2 rule contains a control character',{attempt:1},{verdict:'changes_requested',
    findings:[{...finding,rule:'first\x7fsecond'}],resolutions:null},'invalid_finding_shape'],
  ['a resolution is missing',{}, {resolutions:[resolution('F1')]},'invalid_review_resolutions'],
  ['a resolution id is duplicated',{}, {resolutions:[...priorClosures,resolution('F1')]},'invalid_review_resolutions'],
  ['a resolution id is unknown',{}, {resolutions:[...priorClosures,resolution('F3')]},'invalid_review_resolutions'],
  ['an open resolution has no current finding',{}, {verdict:'changes_requested',findings:[{...finding,id:'new'}],
    resolutions:[resolution('F1','open'),resolution('F2')]},'invalid_review_resolutions'],
  ['an open resolution has only a P3',{}, {verdict:'changes_requested',findings:[{...finding,severity:'P3',rule:null},
    {...finding,id:'new'}],resolutions:[resolution('F1','open'),resolution('F2')]},'invalid_review_resolutions'],
  ['a closed issue reappears as P3',{}, {findings:[{...finding,severity:'P3',rule:null}],
    resolutions:priorClosures},'invalid_review_resolutions'],
  ['approved has an open resolution',{}, {resolutions:[resolution('F1','open'),resolution('F2')]},'contradictory_verdict'],
  ['a resolution appears before there is a prior review',{attempt:1}, {resolutions:[resolution('F1')]},'invalid_review_resolutions'],
  ['a resolution cites a prior P3',{findings:[{...finding,severity:'P3',rule:null}]},
    {resolutions:[resolution('F1')]},'invalid_review_resolutions'],
  ['resolution evidence is empty',{}, {resolutions:[{...resolution('F1'),evidence:'   '},resolution('F2')]},'invalid_review_resolutions'],
  ['resolution evidence exceeds 1000 UTF-8 bytes',{},
    {resolutions:[{...resolution('F1'),evidence:'证'.repeat(334)},resolution('F2')]},'invalid_review_resolutions']
]){
  test('review rejection: '+name,()=>{
    const request=reviewRequest('codex',options),result=outputFor(request,value);
    assert.throws(()=>reviewResult(result,request.payload.reviewPackage,request.payload),{code});
    const args=observation(request,result);
    assert.throws(()=>inspectProviderReviewLive(...args),{code});
    const failure=inspectProviderReviewFailure(...args);
    assert.equal(failure.category,'verdict');
    assert.equal(failure.failure,code);
  });
}

test('review accepts a complete ledger, a new independent finding, and a nullable P3 rule',()=>{
  const request=reviewRequest('claude');
  const p3={...finding,id:'new-note',severity:'P3',rule:null};
  for(const value of [
    {resolutions:priorClosures,findings:[p3]},
    {verdict:'changes_requested',findings:[finding,{...finding,id:'new-blocking'},p3],
      resolutions:[resolution('F1','open'),resolution('F2')]}
  ]){
    const result=outputFor(request,value);
    assert.deepEqual(reviewResult(result,request.payload.reviewPackage,request.payload),result);
    assert.deepEqual(inspectProviderReviewLive(...observation(request,result)).review,result);
  }
  for(const resolutions of [null,[]]){
    const first=reviewRequest('claude',{attempt:1});
    const result=outputFor(first,{resolutions,findings:[p3]});
    assert.deepEqual(reviewResult(result,first.payload.reviewPackage,first.payload),result);
  }
});

const responses=[response,{...response,id:'F2',status:'disputed',change:'Cancellation leaves the approved value untouched.'}];
for(const [name,options,reviewResponses] of [
  ['a response is missing',{},[response]],
  ['a response id is duplicated',{},[...responses,response]],
  ['a response id is unknown',{},[...responses,{...response,id:'new'}]],
  ['the path is out of scope',{},[{...response,paths:['other.mjs']},responses[1]]],
  ['a path is a traversal',{},[{...response,paths:['../target.mjs']},responses[1]]],
  ['a path list is empty',{},[{...response,paths:[]},responses[1]]],
  ['a path list exceeds sixteen entries',{},[{...response,paths:Array(17).fill(sourcePath)},responses[1]]],
  ['verification exceeds 500 UTF-8 bytes',{},[{...response,verification:'验'.repeat(167)},responses[1]]],
  ['siblings are empty',{},[{...response,siblings:' '},responses[1]]],
  ['a first-round response is supplied',{attempt:1},[response]]
]){
  test('developer rejection: '+name,()=>{
    const request=developerRequest('codex',options);
    const value={outcome:'implemented',...(reviewResponses===undefined?{}:{reviewResponses})};
    assert.throws(()=>validateDeveloperValue(value,request),{code:'review_response_invalid'});
  });
}
test('developer accepts a blocked result with null responses and a complete implemented ledger',()=>{
  const request=developerRequest('codex');
  assert.equal(validateDeveloperValue({outcome:'blocked',reviewResponses:null},request).outcome,'blocked');
  assert.deepEqual(validateDeveloperValue({outcome:'implemented',reviewResponses:responses},request).reviewResponses,responses);
  for(const reviewResponses of [null,[]])assert.doesNotThrow(()=>validateDeveloperValue({outcome:'implemented',reviewResponses},
    developerRequest('claude',{attempt:1})));
});

test('session developer response omission means null unless implemented must answer prior blockers',()=>{
  const first=developerRequest('codex',{attempt:1}),second=developerRequest('codex');
  assert.equal(validateDeveloperValue({outcome:'implemented'},first).reviewResponses,null);
  for(const request of [first,second]){
    assert.equal(validateDeveloperValue({outcome:'blocked'},request).outcome,'blocked');
    assert.equal(validateReviewResponses({outcome:'blocked'},request.payload),null);
  }
  assert.throws(()=>validateDeveloperValue({outcome:'implemented'},second),
    {code:'review_response_invalid',reason:'review_response_coverage'});
});

const driver=fileURLToPath(new URL('./cm-ai-drive.mjs',import.meta.url));
const batchDriver=fileURLToPath(new URL('./cm-ai-batch-drive.mjs',import.meta.url));
const sandboxEdit=fileURLToPath(new URL('../runtime/js/cm-fix/protected-edits.mjs',import.meta.url));
function installReviewProcess({bin,provider,capture,enabled,findings,revision}){
  const source=String.raw`#!${process.execPath}
const fs=require('node:fs'),cp=require('node:child_process'),assert=require('node:assert/strict');
const args=process.argv.slice(2),provider=${JSON.stringify(provider)},capture=${JSON.stringify(capture)};
const append=value=>fs.appendFileSync(capture,JSON.stringify(value)+'\n');
if(args[0]==='sandbox'){
  assert.equal(provider,'codex');assert.equal(args[args.indexOf('-P')+1],'cm-specs');
  assert(args.includes('--include-managed-config'));
  assert(args.some(arg=>arg.startsWith('permissions.cm-specs=')&&arg.includes('network={enabled=false}')));
  const command=args.slice(args.indexOf('--')+1);
  assert.equal(command[0],${JSON.stringify(process.execPath)});
  const applies=command[1]===${JSON.stringify(sandboxEdit)};
  if(applies)assert.match(command[2],/[/]cm-fix-edits-[^/]+[/]edits\.json$/);
  else assert.deepEqual(command.slice(1),['--check','target.mjs']);
  append({kind:applies?'protected-apply':'check'});
  const result=cp.spawnSync(command[0],command.slice(1),{encoding:'utf8'});
  process.stdout.write(result.stdout??'');process.stderr.write(result.stderr??'');process.exit(result.status??1);
}
let prompt='';process.stdin.on('data',part=>prompt+=part);process.stdin.on('end',()=>{
  const enabled=${JSON.stringify(enabled)},revision=${JSON.stringify(revision)};
  const marker='<cm-review-data-json>\n';
  assert(prompt.includes(marker));const data=JSON.parse(prompt.split(marker)[1]);
  const attempt=data.reviewPackage.identity.attempt;
  const schemaBytes=provider==='codex'?fs.readFileSync(args[args.indexOf('--output-schema')+1],'utf8'):args[args.indexOf('--json-schema')+1];
  const schema=JSON.parse(schemaBytes);
  assert.equal(Object.hasOwn(schema.properties,'resolutions'),enabled);
  assert.equal(Object.hasOwn(schema.properties.findings.items.properties,'rule'),enabled);
  assert.equal(prompt.includes('cm-review-response-v1:'),enabled);
  const firstFindings=${JSON.stringify(findings)}.map(({rule,...legacy})=>enabled?{...legacy,rule}:legacy);
  const rejects=attempt===1||revision==='open';
  const verdict=rejects?'changes_requested':'approved';
  const result={verdict,packageDigest:data.reviewPackage.packageDigest,examinedPaths:data.examinedPaths,
    findings:attempt===1?firstFindings:rejects?firstFindings.slice(0,1):[],summary:'Synthetic independent review'};
  const open=revision==='open'||revision==='open_approval';
  if(enabled)result.resolutions=attempt===1?null:firstFindings
    .slice(0,revision==='missing_approval'?1:firstFindings.length)
    .map(({id},index)=>({id,status:open&&index===0?'open':'closed',
      evidence:'Compared the same invariant across the relevant entry points.'}));
  append({kind:'review',attempt,prompt,schemaBytes,result});
  const thread='independent-'+provider+'-'+attempt;
  const events=provider==='codex'?[{type:'thread.started',thread_id:thread},{type:'turn.started'},
    {type:'item.completed',item:{type:'agent_message',text:JSON.stringify(result)}},{type:'turn.completed'}]:[
    {type:'system',subtype:'init',session_id:thread},
    {type:'assistant',session_id:thread,parent_tool_use_id:null,message:{role:'assistant',content:[{type:'text',text:JSON.stringify(result)}]}},
    {type:'result',subtype:'success',session_id:thread,is_error:false,num_turns:1,structured_output:result,result:JSON.stringify(result)}
  ];
  for(const event of events)process.stdout.write(JSON.stringify(event)+'\n');
});
`;
  fs.writeFileSync(path.join(bin,provider),guardFixtureSource(source),{mode:0o700});
}
function driveFixture(t,{provider='codex',enabled=true,revision='closed',protectedMode=false,
  entry='single',accountForSiblings=false}={}){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-review-accounting-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const codeProject=path.join(root,'app'),specsDir=path.join(root,'specs');
  const bootstrap=entry==='bootstrap',batch=entry==='batch';
  const featureName=bootstrap?'1.bootstrap':feature;
  const taskIdentity=bootstrap?{...identity,taskId:'T-002'}:identity;
  const key=featureName+'/'+taskIdentity.taskId;
  const dir=path.join(specsDir,featureName),bin=path.join(root,'bin');
  const answers=path.join(root,'answers',...(batch?key.split('/'):[]));
  for(const target of [codeProject,dir,bin,answers])fs.mkdirSync(target,{recursive:true});
  const write=(file,value)=>fs.writeFileSync(file,typeof value==='string'?value:JSON.stringify(value));
  for(const name of ['requirements.md','design.md'])write(path.join(dir,name),'# Fixture\n');
  const tasks=path.join(dir,'tasks.md');
  write(tasks,bootstrap?'- [x] T-001: 生成项目骨架 scaffold\n- [ ] T-002: 生成 AGENTS.md 和 .claude/ 规范（cm-init）\n'
    :'- [ ] T-001: fixture\n  - 范围: `target.mjs`\n');
  write(path.join(specsDir,'.cm-specs-status'),{status:'approved',features:[featureName],specFiles:buildManifest(specsDir)});
  write(path.join(codeProject,'requirements.md'),'# Fixture\n');
  const selection={versionControl:'none',modules:[],analysis:'Approved fixture JavaScript project'};
  const reviewPath=bootstrap?'AGENTS.md':sourcePath;
  const scope=bootstrap?cmInitRuleTargets(selection,codeProject):[sourcePath];
  const requirements=['requirements.md'];
  write(path.join(root,'run.json'),{version:1,specsDir,codeProject,feature:featureName,identity:taskIdentity,scope,requirements});
  const capture=path.join(root,'provider.jsonl');
  const testingRules='.claude/rules/testing.md';
  const instructionFindings=[
    {...finding,path:reviewPath,message:'The syntax check is missing from the project rules.',
      evidence:'AGENTS.md never names the syntax check.',rule:'Project instructions name the verified syntax check.'},
    {...sibling,path:testingRules,message:'The testing instructions omit the syntax check.',
      evidence:'The testing rules never name the syntax check.',rule:'Testing rules name the verified syntax check.'},
  ];
  const findings=bootstrap?instructionFindings:accountForSiblings?[finding,sibling]:[finding];
  const responses=findings.map(({id,path:reviewedPath})=>bootstrap?{id,status:'fixed',paths:[reviewedPath],
    change:'Name the syntax check in the rules.',verification:'Ran node --check against the scaffold.',
    siblings:'Checked AGENTS.md and the testing rules for the same missing instruction.'}:{...response,id});
  installReviewProcess({bin,provider,capture,enabled,findings,revision});
  const model='fixture',config={cwd:codeProject,model};
  const fingerprint=provider==='codex'?configFingerprint:claudeReviewFingerprint;
  const preflight={passed:true,provider,cli_model:model,prompt_transport:'stdin',config_fingerprint:fingerprint(config)};
  if(provider==='claude'&&enabled)preflight.review_accounting_v1={...preflight,
    config_fingerprint:fingerprint({...config,reviewAccounting:1})};
  write(path.join(root,'review.json'),{model,disabledSkills:[],preflight});
  const checks=[{id:'syntax',command:[process.execPath,'--check',sourcePath]}];
  const permissions=['--review-config','review.json'];
  if(bootstrap){
    write(path.join(codeProject,sourcePath),'export const scaffold = true;\n');
    write(path.join(root,'bootstrap.json'),{selection});
    permissions.push('--bootstrap-config','bootstrap.json','--allow-bootstrap-write');
  }
  if(batch){
    for(const args of [['init','-b','main'],['config','user.name','Fixture'],
      ['config','user.email','fixture@example.invalid'],['add','-A'],['commit','-m','baseline']]){
      const git=spawnSync('git',['-C',codeProject,...args],{encoding:'utf8'});
      assert.equal(git.status,0,git.stderr);
    }
    write(path.join(root,'batch.json'),{batch:{version:1,repositoryId:identity.repositoryId,batchId:identity.runId,specsDir,codeProject,
      tasks:[{feature:featureName,taskId:taskIdentity.taskId,scope,requirements}]},workflows:{[key]:{
      documentationPaths:[],applicableAgentFiles:[],qa:{commands:[{...checks[0],caseIds:[]}],
      environment:{kind:'web',carrier:'browser',target:'fixture-target',scope:'local'}}}}});
    permissions.push('--allow-qa');
    write(path.join(answers,'qa-assess.json'),{confirmed:true});
    write(path.join(answers,'documentation-inspect.json'),{status:'completed',reason:'Checked fixture documentation'});
  }
  if(protectedMode){
    assert.equal(provider,'codex','the fixture sandbox shim is hosted by Codex');
    write(path.join(root,'protection.json'),{timeoutMs:5000,checkCommands:checks});
    permissions.push('--protected-conversation-config','protection.json');
  }
  const executionRoot=path.join(specsDir,'.reviews','.execution');
  const store=path.join(executionRoot,taskIdentity.runId,'state.json');
  const output=path.join(codeProject,reviewPath);
  const answer=(attempt,responses,{firstFilename='develop-a1.json',unchanged=false}={})=>{
    const responseField=responses===undefined?{}:{reviewResponses:responses};
    if(bootstrap){
      const suffix=attempt===1?'':'-a2';
      const documents=scope.map((file,index)=>{
        const contentFile=`rule-${attempt}-${index}.md`;
        const references=file==='.claude/CLAUDE.md'?scope.filter(name=>name.startsWith('.claude/rules/'))
          .map(name=>'@rules/'+path.basename(name)).join('\n'):'';
        const content=attempt===2&&[reviewPath,testingRules].includes(file)
          ?fs.readFileSync(path.join(codeProject,file),'utf8')+'\n## Verified syntax\n\nRun `node --check target.mjs` after editing.\n'
          :'# Fixture instructions\n\n'+references+'\n';
        write(path.join(answers,contentFile),content);
        return {path:file,contentFile};
      });
      write(path.join(answers,`init-generate${suffix}.json`),{status:'generated',documents});
      write(path.join(answers,`init-verify${suffix}.json`),{commands:checks,constraintChanges:[],...learning,...responseField,
        checks:Object.fromEntries(['globs','file_references','constraint_preservation','rule_applicability']
          .map(category=>[category,{status:'verified',evidence:'Reviewed fixture instruction contents.'}]))});
      return;
    }
    const delivered=unchanged?1:attempt,content='target-a'+delivered+'.txt';
    write(path.join(answers,content),'export const value = '+(41+delivered)+';\n');
    write(path.join(answers,attempt===1?firstFilename:'develop-a2.json'),{status:'succeeded',
      value:{outcome:'implemented',...learning,...responseField},
      edits:{[sourcePath]:content}});
  };
  const drive=({mode='create',operation='advance',off=!enabled}={})=>{
    const plan=path.join(root,'plan.json');
    write(plan,{config:batch?'batch.json':'run.json',mode,hostContext:'accounting-host',runtime:provider,permissions,answers:'answers',
      checks:batch?{[key]:checks}:checks,
      ...(mode==='resume'?{originalHostContext:'accounting-host'}:{})});
    const env={...process.env,PATH:bin+path.delimiter+process.env.PATH,CM_NOTIFY_OFF:'off',
      CM_WORKFLOW_HOME:path.join(root,'home'),CM_WORKFLOW_LOG_HOME:path.join(root,'logs')};
    if(off)env.CM_AI_REVIEW_ACCOUNTING='off';else delete env.CM_AI_REVIEW_ACCOUNTING;
    const child=spawnSync(process.execPath,[batch?batchDriver:driver,'--plan',plan,operation],
      {encoding:'utf8',timeout:batch?60000:30000,env});
    assert.equal(child.status,0,child.error?.message??child.stderr);
    return {result:JSON.parse(child.stdout).result,stderr:child.stderr};
  };
  const captured=()=>fs.readFileSync(capture,'utf8').trim().split('\n').map(JSON.parse);
  const readRecords=()=>JSON.parse(fs.readFileSync(batch
    ?path.join(executionRoot,fs.readdirSync(executionRoot).find(name=>name.startsWith('task-')),'state.json'):store,'utf8')).records;
  const reviewFile=attempt=>path.join(specsDir,'.reviews',`${featureName.slice(2)}-${taskIdentity.taskId}-r${attempt}.md`);
  return {answer,drive,store,output,captured,readRecords,reviewFile,tasks,taskIdentity,findings,responses};
}

test('a new Codex task run freezes reviewAccounting and approval survives resuming with off',t=>{
  const f=driveFixture(t);
  f.answer(1,null);
  const first=f.drive().result;
  assert.equal(first.state,'changes_requested');
  assert.equal(f.readRecords()[0].payload.config.reviewAccounting,1);
  f.answer(2,[response]);
  const second=f.drive({mode:'resume',off:true}).result;
  assert.equal(second.state,'fixture_completed');
  inspectAccountingDelivery(f);
});

test('an attempt-2 delivery that disputes every prior blocker may keep the reviewed code',t=>{
  // Spec-boundary disputes (明确不做) keep the code; the last review decides them.
  const disputed={...response,status:'disputed',change:'requirements.md 明确不做 lists this condition; no defensive code added.'};
  const f=driveFixture(t);
  f.answer(1,null);
  assert.equal(f.drive().result.state,'changes_requested');
  f.answer(2,[disputed],{unchanged:true});
  assert.equal(f.drive({mode:'resume'}).result.state,'fixture_completed');
  const reviews=f.captured().filter(row=>row.kind==='review');
  assert.equal(reviews.length,2);
  const pkg=expanded(JSON.parse(reviews[1].prompt.split('<cm-review-data-json>\n')[1])).reviewPackage;
  const prefix='cm-review-response-v1: ';
  const evidence=JSON.parse(Buffer.from(pkg.handoff.contentBase64,'base64')).evidence.filter(item=>item.startsWith(prefix));
  assert.deepEqual(JSON.parse(evidence[0].slice(prefix.length)).items,[disputed]);
  assert.equal(fs.readFileSync(f.output,'utf8'),'export const value = 42;\n');
  // A fixed answer over unchanged code still cannot spend the last review.
  const g=driveFixture(t);
  g.answer(1,null);
  assert.equal(g.drive().result.state,'changes_requested');
  g.answer(2,[response],{unchanged:true});
  const blocked=g.drive({mode:'resume'}).result;
  assert.equal(blocked.state,'blocked');assert.equal(blocked.code,'develop_unchanged_after_review');
  assert.equal(g.captured().filter(row=>row.kind==='review').length,1);
});

test('a new Claude task run passes both review invocations with the v2 schema',t=>{
  const f=driveFixture(t,{provider:'claude'});
  f.answer(1,null);
  assert.equal(f.drive().result.state,'changes_requested');
  assert.equal(f.readRecords()[0].payload.config.reviewAccounting,1);
  f.answer(2,[response]);
  assert.equal(f.drive({mode:'resume'}).result.state,'fixture_completed');
  inspectAccountingDelivery(f);
});

function inspectAccountingDelivery(f){
  if(f.taskIdentity.taskId==='T-002'){
    assert.match(fs.readFileSync(f.output,'utf8'),/## Verified syntax/);
  }else assert.equal(fs.readFileSync(f.output,'utf8'),'export const value = 43;\n');
  const reviews=f.captured().filter(row=>row.kind==='review');
  assert.deepEqual(reviews.map(row=>[row.attempt,row.result.verdict]),[[1,'changes_requested'],[2,'approved']]);
  const data=expanded(JSON.parse(reviews[1].prompt.split('<cm-review-data-json>\n')[1])),pkg=data.reviewPackage;
  assert.deepEqual(data.priorReview,reviews[0].result);
  assert.deepEqual(data.priorReview.findings,f.findings);
  const handoffBytes=Buffer.from(pkg.handoff.contentBase64,'base64'),handoff=JSON.parse(handoffBytes);
  const prefix='cm-review-response-v1: ';
  const items=handoff.evidence.filter(item=>item.startsWith(prefix));
  assert.equal(items.length,1);
  const report=JSON.parse(items[0].slice(prefix.length));
  assert.equal(report.version,1);
  assert.deepEqual(report.identity,pkg.identity);
  assert.deepEqual(report.items,f.responses);
  assert.equal(sha(handoffBytes),pkg.handoff.sha256);
  const {packageDigest,...body}=pkg;
  assert.equal(packageDigest,digest(body));
  const tampered=structuredClone(body);handoff.evidence=handoff.evidence.filter(item=>item!==items[0]);
  const content=Buffer.from(JSON.stringify(handoff));
  tampered.handoff={...tampered.handoff,contentBase64:content.toString('base64'),sha256:sha(content),size:content.length};
  assert.notEqual(packageDigest,digest(tampered),'removing the response evidence changes the reviewed digest');
  assert.deepEqual(reviews[1].result.resolutions.map(({id,status})=>[id,status]),
    f.findings.map(({id})=>[id,'closed']));
  const firstReviewFile=fs.readFileSync(f.reviewFile(1),'utf8');
  for(const {rule} of f.findings)assert(firstReviewFile.includes(rule));
  assert.match(fs.readFileSync(f.reviewFile(2),'utf8'),/"status":"closed"/);
}

for(const [entry,label] of [['single','single-task driver'],['batch','batch driver'],['bootstrap','bootstrap T-002 driver']]){
  function revise(t,revision){
    const f=driveFixture(t,{entry,revision,accountForSiblings:true});
    f.answer(1,undefined,{firstFilename:'develop.json'});
    const first=f.drive().result;
    assert.equal(first.state,'changes_requested',JSON.stringify(first));
    assert.equal(f.readRecords()[0].payload.config.reviewAccounting,1);
    assert.match(fs.readFileSync(f.reviewFile(1),'utf8'),/verdict: changes_requested/);
    f.answer(2,f.responses);
    return f;
  }
  test(`default accounting: ${label} completes after closing every prior blocking finding`,t=>{
    const f=revise(t,'closed');
    let second=f.drive({mode:'resume'}).result;
    // The batch continues after the member completes to its QA and closeout.
    for(let advances=0;entry==='batch'&&second.state!=='run_done'&&advances<3;advances++)
      second=f.drive({mode:'resume'}).result;
    assert.equal(second.state,entry==='batch'?'run_done':'fixture_completed',JSON.stringify(second));
    assert.match(fs.readFileSync(f.tasks,'utf8'),new RegExp(`\\[x\\] ${f.taskIdentity.taskId}`));
    inspectAccountingDelivery(f);
  });
  test(`default accounting: ${label} refuses approval with an open prior blocking finding`,t=>{
    const f=revise(t,'open_approval');
    const second=f.drive({mode:'resume'}).result;
    assert.doesNotMatch(second.state,/^(approved|fixture_completed|run_done)$/,JSON.stringify(second));
    const attempts=f.captured().filter(row=>row.kind==='review');
    assert.equal(attempts.length,2);
    assert.equal(attempts[1].result.verdict,'approved');
    assert.deepEqual(attempts[1].result.resolutions.map(({id,status})=>[id,status]),[['F1','open'],['F2','closed']]);
    const terminal=f.readRecords().filter(row=>row.payload.type==='review-invocation-result').at(-1);
    assert.equal(terminal.payload.inspection.failure,'contradictory_verdict');
    assert.equal(fs.existsSync(f.reviewFile(2)),false);
    assert.match(fs.readFileSync(f.tasks,'utf8'),new RegExp(`\\[ \\] ${f.taskIdentity.taskId}`));
  });
}

test('default accounting: single-task driver refuses approval with an omitted prior blocking finding',t=>{
  const f=driveFixture(t,{revision:'missing_approval',accountForSiblings:true});
  f.answer(1);
  assert.equal(f.drive().result.state,'changes_requested');
  f.answer(2,f.responses);
  const second=f.drive({mode:'resume'}).result;
  assert.equal(second.code,'review_verdict_invalid',JSON.stringify(second));
  const terminal=f.readRecords().filter(row=>row.payload.type==='review-invocation-result').at(-1);
  assert.equal(terminal.payload.inspection.failure,'invalid_review_resolutions');
});

test('round two stays blocked when a prior rule remains open and the decision card names it',t=>{
  const f=driveFixture(t,{revision:'open'});
  f.answer(1,null);f.answer(2,[response]);
  const run=f.drive();
  assert.equal(run.result.state,'blocked');
  assert.equal(run.result.code,'review_limit');
  const open=run.result.reviewLimitCard.rounds[1].resolutions.find(item=>item.status==='open');
  assert.deepEqual([open.id,open.rule],[finding.id,finding.rule]);
  assert(run.stderr.includes(finding.id));
  assert(run.stderr.includes(finding.rule));
});

test('a protected developer answer with a missing response cannot write its proposed edit',t=>{
  const f=driveFixture(t,{protectedMode:true});
  f.answer(1,null);f.answer(2,[]);
  const run=f.drive();
  assert.equal(run.result.state,'blocked');
  assert.equal(run.result.code,'review_response_invalid');
  assert.equal(fs.readFileSync(f.output,'utf8'),'export const value = 42;\n');
  assert.equal(f.captured().filter(row=>row.kind==='protected-apply').length,1);
  assert.equal(f.captured().filter(row=>row.kind==='review').length,1);
  f.answer(2,[response]);
  const resumed=f.drive({mode:'resume'}).result;
  assert.equal(resumed.state,'fixture_completed',JSON.stringify({code:resumed.code,reason:resumed.reason}));
  inspectAccountingDelivery(f);
});

test('off leaves a new run in the original protocol and resume never adds the feature',t=>{
  const f=driveFixture(t,{enabled:false});
  f.answer(1);
  assert.equal(f.drive().result.state,'changes_requested');
  const prior=f.readRecords(),report=fs.readFileSync(f.reviewFile(1));
  assert.equal(Object.hasOwn(prior[0].payload.config,'reviewAccounting'),false);
  f.answer(2);
  assert.equal(f.drive({mode:'resume',off:false}).result.state,'fixture_completed');
  const records=f.readRecords(),reviews=f.captured();
  assert.deepEqual(records.slice(0,prior.length),prior);
  assert.deepEqual(fs.readFileSync(f.reviewFile(1)),report);
  assert.equal(Object.hasOwn(records[0].payload.config,'reviewAccounting'),false);
  for(const row of reviews)assert.deepEqual(Buffer.from(row.schemaBytes),schema('review-result.schema.json'));
  const checkpoints=records.map(row=>row.payload.checkpoint).filter(row=>row?.receipt);
  assert.equal(new Set(checkpoints.map(row=>row.receipt.identity.attempt)).size,2);
  for(const checkpoint of checkpoints){
    const result=reviews.find(row=>row.attempt===checkpoint.receipt.identity.attempt).result;
    assert.equal(JSON.stringify(checkpoint.receipt.result),JSON.stringify(result));
    assert.equal(Object.hasOwn(checkpoint.receipt.result,'resolutions'),false);
  }
  const beforeStatus=fs.readFileSync(f.store),r2=fs.readFileSync(f.reviewFile(2));
  assert.equal(f.drive({mode:'resume',operation:'status',off:false}).result.state,'fixture_completed');
  assert.deepEqual(fs.readFileSync(f.store),beforeStatus);
  assert.deepEqual(fs.readFileSync(f.reviewFile(2)),r2);
});

test('new review prompt snapshots preserve complete full, v1 and delta-v2 presentations',()=>{
  // Re-pinned when a second round with answered blocking findings gained CARRIED_OVER_RULE; the fallback hashes did not move.
  const expected=[
    ['full',null,undefined,'22e461a88267c56dfedfa7c694ef036480bf7b252ce926ef422ad7d295566efb'],
    ['v1',EXECUTION_POLICY_V1,1,'5b8eb06dbbfa5410b9205cadf6b7b5e94618c0124c525a5be94bf47b01c0f7a1'],
    ['delta-v2',EXECUTION_POLICY_V2,2,'ed2ba8a6a06843c7cf714a6a00b48cc99255247b6943edb642b8cf454eae793b'],
  ];
  // Since the default Claude prompt now uses the lossless text presentation at every size (Wue fix-quick-add-cn-clock, 2026-12-10),
  // Claude's default row is the V1 row; Codex keeps the frozen full form.
  for(const provider of ['codex','claude'])for(const [label,policy,version,hash] of expected.map(row=>provider==='claude'&&row[0]==='full'?['v1',null,1,expected[1][3]]:row)){
    const request=reviewRequest(provider),prompt=buildReviewPrompt(request,provider,policy);
    const data=JSON.parse(prompt.split('<cm-review-data-json>\n')[1]);
    assert.equal(data.presentation?.version,version);
    assert.equal(data.reviewPackage.packageDigest,request.payload.reviewPackage.packageDigest);
    assert.deepEqual(data.priorReview,request.payload.priorReview);
    const complete=version===2?expandReviewDataV2(data):version===1?expandReviewData(data):data;
    assert.deepEqual(complete.reviewPackage,request.payload.reviewPackage);
    assert.equal(sha(prompt),hash,`${provider} ${label}`);
    assert.match(prompt,/Then review the entire package/);
    assert.match(prompt,/Close a disputed id when the specification-boundary verdict rule applies to it\./);
    assert.ok(prompt.includes(VARIANT_NOTE));assert.ok(!buildReducedReviewPrompt(request,provider,policy).includes('Scope question:'));
    // The duplicated-code rule reaches every reviewer once, inside the verdict rules; the fallback wording has none of it.
    assert.equal(prompt.split(REUSE_RULE).length,2);assert.ok(prompt.includes(VERDICT_RULES));
    assert.ok(!buildReducedReviewPrompt(request,provider,policy).includes('Duplicated code'));
    assert.equal(sha(buildReducedReviewPrompt(request,provider,policy)),{full:'784be2af6248dcaba3afe98d95e58ab582047e191535bd6c0731d2857632650c',
      v1:'7d07e9907f1e35a97b4029aa592b39fb45829cfd44f3c60c383ffad224d18544',
      'delta-v2':'2a62bb44057a79243fef668aef33a4f737f6f77b32a85875c991f328faff74b0'}[label],`${provider} ${label} fallback`);
  }
});

test('the provider workers select a response-bearing schema for every developer structured output',async()=>{
  for(const learning of [false,true])for(const reviewAccounting of [undefined,1]){
    let schemaPath;
    const worker=codexDeveloperWorker({cwd:process.cwd(),model:'fixture',learning,reviewAccounting,
      spawnProcess:(_cli,args)=>{
        schemaPath=args[args.indexOf('--output-schema')+1];
        throw Error('fixture captured the CLI contract');
      }});
    const result=await worker({prompt:'Fixture'},new AbortController());
    assert.equal(result.code,'spawn_failed');
    const output=JSON.parse(fs.readFileSync(schemaPath,'utf8'));
    assert.equal(output.additionalProperties,false);
    assert.equal(Object.hasOwn(output.properties,'reviewResponses'),reviewAccounting===1);
    assert.equal(output.required.includes('reviewResponses'),reviewAccounting===1);
  }
  for(const reviewAccounting of [undefined,1]){
    const args=claudeDeveloperArgs('fixture',null,{reviewAccounting});
    const {properties:{value}}=JSON.parse(args[args.indexOf('--json-schema')+1]);
    assert.equal(value.additionalProperties,false);
    assert.equal(Object.hasOwn(value.properties,'reviewResponses'),reviewAccounting===1);
    assert.equal(value.required.includes('reviewResponses'),reviewAccounting===1);
  }
  const proposal={status:'succeeded',value:{outcome:'implemented',reviewResponses:[response]},edits:[]};
  assert.deepEqual(validateClaudeProposal(proposal,{reviewAccounting:1}),proposal);
  assert.throws(()=>validateClaudeProposal(proposal));
});

test('Claude probe fingerprints bind the bytes of the selected review schema',()=>{
  const options={cwd:process.cwd(),model:'fixture'},next={...options,reviewAccounting:1};
  const legacy={passed:true,provider:'claude',prompt_transport:'stdin',config_fingerprint:claudeReviewFingerprint(options)};
  assert.equal(claudePreflightMatches(legacy,options),true);
  assert.equal(claudePreflightMatches(legacy,next),false);
  const receipt={...legacy,review_accounting_v1:{...legacy,config_fingerprint:claudeReviewFingerprint(next)}};
  assert.notEqual(receipt.config_fingerprint,receipt.review_accounting_v1.config_fingerprint);
  assert.equal(claudePreflightMatches(receipt,options),true);
  assert.equal(claudePreflightMatches(receipt,next),true);
  assert.equal(claudePreflightMatches({...receipt,review_accounting_v1:legacy},next),false);
});

test('new developer prompt snapshot follows self review for Codex and Claude',()=>{
  for(const provider of ['codex','claude']){
    const request=developerRequest(provider),prompt=buildDeveloperPrompt(request,provider);
    assert(prompt.includes('Review accounting v1: also return reviewResponses.'));
    // A prior finding that needs a specification-excluded condition is disputed, not fixed with defensive code.
    assert(prompt.includes('may be answered disputed instead, quoting the boundary in change. For that finding this replaces every instruction to resolve or fix it: change no code and add no test or defence for the excluded condition.'));
    assert.equal(sha(buildReducedDeveloperPrompt(request,provider)),'fee8af6b1febbf59c9d716c34f533265dd7c0f30ae1e3b32ae0ebd647cb8a9ae',provider+' fallback');
    assert(prompt.includes('When every prior P0–P2 finding is disputed, deliver the code unchanged with outcome implemented'));
    assert(prompt.indexOf('Review accounting v1:')>prompt.indexOf('When priorReview exists, resolve every finding'));
    const data=JSON.parse(prompt.split('<cm-developer-data-json>\n')[1]);
    assert.deepEqual(data,{identity:request.identity,...request.payload});
    // Re-pinned for DEVELOPER_UNMEETABLE_NOTE; the fallback hash above did not move.
    assert.equal(sha(prompt),'118cb0eabcfd1493cd8ec0de87a966ff20cabea69900829d261d355d643d96ab',provider);
  }
});


test('only a conversation can retry a review-response rejection in the same run',()=>{
  for(const requestedModel of ['current-session','provider-fixture']){
    const calls=[{terminal:'failed',requestedModel,failureResult:{code:'review_response_invalid'}}];
    const allowed=requestedModel==='current-session';
    assert.equal(stageAllowed('develop','blocked','review_response_invalid','changes_requested',calls),allowed);
    assert.equal(developmentRetryable({state:'blocked',code:'review_response_invalid',calls}),allowed);
    assert.equal(developmentRetryable({state:'blocked',code:'review_response_invalid',pendingAction:allowed?'resume':'none'}),allowed);
  }
});

// dogfood 2026-12-08 (Wue 14.ideas-pond T-004): about 16 review rounds, every second
// round found one more wording of a free-text heuristic and blocked the task again.
test('the second review round reports unnamed input variants as non-blocking scope questions',()=>{
  for(const text of [/second round/,/free text or another open-ended input by heuristics/,
    /no acceptance criterion or related testCase names/,/crash, lose or corrupt data, break security, or change a result that was correct before this change/,
    /P3 with a message that starts with "Scope question:"/,/do not block on it/,
    /Close a prior finding once the inputs it cited and the variants the criteria name are handled/,
    /this replaces any instruction to check a prior rule across its entire input class/])
    assert.match(VARIANT_NOTE,text);
  for(const provider of ['codex','claude']){
    const prompt=buildReviewPrompt(reviewRequest(provider),provider);
    assert.ok(prompt.includes("When priorReview exists, it is the previous round's result for this task; check whether each of its findings is resolved."+VARIANT_NOTE));
  }
});

// 2026-12-23 (user): round 1 was fixed, then the fresh round-2 reviewer blocked on new
// edge cases in code round 1 had already seen, and the task ran out of rounds.
test('the carried-over rule states when it applies, what the revision is, and what a prior P3 means',()=>{
  for(const [part,text] of Object.entries({
    condition:'applies only when priorReview contains at least one P0, P1 or P2 finding and the handoff evidence has a cm-review-response-v1: entry that answers those findings; otherwise ignore it',
    priorP3:'A new finding is a failure priorReview did not report, or reported only as P3: having been listed there as P3 and left unfixed is no reason to raise it.',
    noRaising:'never raise its severity to make it block',
    severe:'- P0 or P1: it may block, whether or not the revision touched the code.',
    introduced:'- P2 that the revision introduced or exposed: it may block.',
    revision:'The revision is only the edits, tests included, that the change, verification and siblings texts of that entry describe, checked against the package',
    joined:'any file in reviewPackage.changes whose path is absent from priorReview.examinedPaths, which means it joined the review after that round. A path listed in priorReview.examinedPaths is no evidence that the file is unchanged since',
    wholeFile:'Naming a file in paths does not make the rest of that file part of the revision.',
    citation:'State in evidence which described edit or newly joined file introduces or exposes the failure.',
    carried:'- Any other P2, including one you cannot tie to such an edit or file: report it as P3 and do not block on it. Start its message with "Carried over:"',
    unresolved:'An unresolved P0, P1 or P2 finding of priorReview, or another violation of its rule, is not a new finding and still blocks.',
  }))assert.ok(CARRIED_OVER_RULE.includes(text),part);
  assert.doesNotMatch(CARRIED_OVER_RULE,/never saw|unseen/,'examinedPaths also lists files that review saw only as a hash');
});
// Why the rule and the documents claim no more than "joined after round one": an in-scope
// file round one saw only as path and hash is already one of its examinedPaths.
test('round one examined paths include unchanged in-scope files, so only added files are recognisable later',t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-examined-paths-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const write=(name,text)=>fs.writeFileSync(path.join(root,name),text);
  write('a.mjs','export const a=1;\n');write('b.mjs','export const b=1;\n');write('requirements.md','# Synthetic\n');
  const scope=['a.mjs','b.mjs','added.mjs'],checks=[{id:'syntax',command:['fixture'],outcome:'passed',exitCode:0,evidence:'Synthetic check'}];
  const baselines=[1,2].map(attempt=>captureReviewBaseline({root,identity:{...identity,attempt},scope,requirements:['requirements.md']}));
  write('a.mjs','export const a=2;\n');
  const first=createReviewPackage({root,baseline:baselines[0],checks}),examinedPaths=reviewPaths(first);
  assert.deepEqual(first.changes.map(change=>change.path),['a.mjs']);
  assert.deepEqual(first.unchangedScope.map(file=>Object.keys(file).sort()),[['path','sha256']],'round one gets no contents of b.mjs');
  const reply={verdict:'approved',packageDigest:first.packageDigest,examinedPaths,findings:[],summary:'Synthetic'};
  assert.ok(examinedPaths.includes('b.mjs'));assert.doesNotThrow(()=>reviewResult(reply,first));
  assert.throws(()=>reviewResult({...reply,examinedPaths:examinedPaths.filter(name=>name!=='b.mjs')},first),/missing_material/);
  write('b.mjs','export const b=2;\n');write('added.mjs','export const c=1;\n');
  const second=createReviewPackage({root,baseline:baselines[1],checks});
  assert.deepEqual(second.changes.map(change=>change.path).filter(name=>!examinedPaths.includes(name)),['added.mjs'],
    'the later edit of b.mjs is not recognisable from the paths');
});
test('only an accounting round after blocking findings carries the rule; every other prompt keeps the usual rules',()=>{
  const onlyP3=[{...finding,severity:'P3'}];
  for(const provider of ['codex','claude']){
    // Claude's text presentation appends how to read its contents table; the rules end right before that note.
    const head=request=>{
      const [rules,...note]=buildReviewPrompt(request,provider).split('\n<cm-review-data-json>\n')[0].split('\nPresentation version 1: ');
      assert.equal(note.length,provider==='claude'?1:0,provider+' presentation note');return rules;
    };
    const answered=head(reviewRequest(provider));
    // Last in the instructions, right after the accounting text whose new findings it governs.
    assert.ok(answered.endsWith(REVIEW_ACCOUNTING_INSTRUCTIONS+'\n'+CARRIED_OVER_RULE),provider);
    assert.equal(answered.split('Carried-over rule:').length,2,provider);
    const usual=answered.slice(0,-('\n'+CARRIED_OVER_RULE).length);
    // Round one, and a completion rework whose prior round had nothing blocking.
    assert.equal(head(reviewRequest(provider,{attempt:1})),usual,provider+' round one');
    assert.equal(head(reviewRequest(provider,{findings:onlyP3})),usual,provider+' no prior blocking finding');
    for(const attempt of [1,2])
      assert.ok(!/carried[- ]over/i.test(buildReviewPrompt(reviewRequest(provider,{enabled:false,attempt}),provider)),provider+' accounting off');
    assert.ok(!/carried[- ]over/i.test(buildReducedReviewPrompt(reviewRequest(provider),provider)),provider+' fallback');
    for(const enabled of [true,false])
      assert.ok(!/carried[- ]over/i.test(buildDeveloperPrompt(developerRequest(provider,{enabled}),provider)),provider+' developer');
  }
});
test('the written contract limits the carried-over rule to the cm-ai host and states its gaps',()=>{
  const read=name=>fs.readFileSync(new URL('../'+name,import.meta.url),'utf8');
  const contract=read('runtime/review.md');
  assert.match(contract,/Carried-over findings apply only to the cm-ai JavaScript host's second round when review accounting is on/);
  assert.match(contract,/does not apply to cm-fix, cm-refactor, compatibility runs that follow N1–N8 by hand, runs with accounting off/);
  assert.match(contract,/Known limit: when the revision edits a file that already existed in the task scope and the developer's answers do not mention that edit/);
  assert.match(contract,/examined paths also include in-scope files it saw only as a path and hash/);
  for(const name of ['skills/cm-ai/references/N4-review.md','docs/js-workflow-control.md','CHANGELOG.md'])
    assert.match(read(name),/已知限制：返修时改了任务范围内已有的文件、却没在答复里写出来的，这处改动引入的只够 P2 的问题/,name);
  assert.match(read('skills/cm-ai/references/N4-review.md'),/仅 cm-ai 的 JS 宿主第二轮审查.*手工走 N1–N8 的任务.*都不适用/);
});
