// Shared real-batch fixture for the cm-ai-batch-run*.test.mjs files: one approved
// feature, a fresh Git code project per call and the real batch runner with
// synthetic developer, reviewer, QA and documentation providers.
// Not a test file itself; every call works in its own temporary root.
// The tests were split across files so they run in separate processes; batchFixture
// patches Date.now and fs.existsSync for some modes, so tests of one file stay serial.
import {buildManifest} from './cm-spec-manifest.mjs';
import {batchSegment} from '../runtime/js/cm-ai/batch-location.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {createParallelMemberQaDecisionProvider} from '../runtime/js/cm-ai/host-workflow-capabilities.mjs';
import path from 'node:path';
import {createCmAiBatch,batchTaskRunId} from './cm-ai-batch-run.mjs';
import {createdByRecord} from '../runtime/js/executor-version.mjs';
import {openControlRun} from './cm-ai-run.mjs';
import {createCodexDeveloperRun} from '../runtime/js/cm-ai/codex-developer-adapter.mjs';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';
import {reviewPaths} from '../runtime/js/cm-ai/review-runner.mjs';
import {createHostQaDecisionProvider} from '../runtime/js/cm-ai/host-qa-policy.mjs';
import {createHostQaExecutor} from '../runtime/js/cm-ai/host-qa-executor.mjs';
import {EXECUTION_POLICY_V1} from '../runtime/js/cm-ai/execution-policy.mjs';

export async function batchFixture(mode,options={}){
  // worktree-each: a chain T-001 -> T-002 -> T-003 that cannot pair; each task before
  // the last still runs alone in its own worktree (one-member groups).
  // worktree-each-qa: the same chain with T-001's file registered as an authentication
  // path, so its own QA is triggered and must run in its worktree before the merge.
  const each=mode.startsWith('worktree-each'),parallel=mode.startsWith('parallel')||each;
  const recovery=mode==='parallel-recovery',blockedIds=options.blockedIds??['T-002'];
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-batch-')));
  try{
    const specsDir=path.join(root,'specs'),codeProject=path.join(root,'code'),feature='1.work';
    fs.mkdirSync(path.join(specsDir,feature),{recursive:true});fs.mkdirSync(codeProject);
    for(const name of ['requirements.md','design.md'])fs.writeFileSync(path.join(specsDir,feature,name),'# Fixture\n');
    // Each task declares the same file the batch config gives it (file<index>.js).
    fs.writeFileSync(path.join(specsDir,feature,'tasks.md'),'- [ ] T-001: first\n  - 范围: `file0.js`\n- [ ] T-002: second\n  - 范围: `file1.js`\n'
      +(parallel?'- [ ] T-003: final\n  - 范围: `file2.js`\n\n'+(each?'- T-002 依赖 T-001\n- T-003 依赖 T-002\n':'- T-003 依赖 T-001, T-002\n'):''));
    // next-feature: a second approved feature waits after this batch's one.
    if(mode==='next-feature'){
      fs.mkdirSync(path.join(specsDir,'2.next'));
      for(const name of ['requirements.md','design.md'])fs.writeFileSync(path.join(specsDir,'2.next',name),'# Next\n');
      fs.writeFileSync(path.join(specsDir,'2.next','tasks.md'),'- [ ] T-001: next feature\n  - 范围: `next.js`\n');
    }
    fs.writeFileSync(path.join(specsDir,'.cm-specs-status'),JSON.stringify({status:'approved',
      features:[feature,...(mode==='next-feature'?['2.next']:[])],specFiles:buildManifest(specsDir)}));
    fs.writeFileSync(path.join(codeProject,'requirements.md'),'# Fixture\n');
    const git=(cwd,args)=>{const result=spawnSync('git',['-C',cwd,...args],{encoding:'utf8'});assert.equal(result.status,0,result.stderr);return result.stdout.trim();};
    {git(codeProject,['init','-b','main']);git(codeProject,['config','user.name','Fixture']);git(codeProject,['config','user.email','fixture@example.invalid']);
      fs.writeFileSync(path.join(codeProject,parallel?'base.js':'file0.js'),'base\n');
      if(options.learningUnion)fs.writeFileSync(path.join(codeProject,'AGENTS.md'),'# Fixture agent instructions\n');
      // configDivergence (review r4): the main checkout's file equals its HEAD blob, yet a
      // worktree checked out from HEAD loads another configuration.
      if(options.configDivergence==='smudge'){
        // A checkout filter rewrites the policy in every new checkout; clean maps it back.
        fs.writeFileSync(path.join(codeProject,'.cm-workflow.yml'),'version: 1\npolicies:\n  tests: [commands]\n');
        fs.writeFileSync(path.join(codeProject,'.gitattributes'),'.cm-workflow.yml filter=swap\n');
        git(codeProject,['config','filter.swap.smudge','sed s/commands/logic/']);git(codeProject,['config','filter.swap.clean','sed s/logic/commands/']);
      }
      if(options.configDivergence==='two-files')for(const name of ['.cm-workflow.yml','.cm-workflow.yaml'])
        fs.writeFileSync(path.join(codeProject,name),'version: 1\n');
      options.setupFixture?.beforeBaseline?.(codeProject);
      git(codeProject,['add','-A']);git(codeProject,['commit','-m','fixture baseline']);
      // detachedMain (map ticket 04): the main checkout sits on a detached HEAD, as a
      // session that checked out a commit leaves it; the batch must still run.
      if(options.detachedMain)git(codeProject,['checkout','-q','--detach']);
      if(options.configDivergence==='two-files'){
        // HEAD has both files; the main checkout hides one, so it sees a single config.
        git(codeProject,['update-index','--skip-worktree','.cm-workflow.yaml']);fs.unlinkSync(path.join(codeProject,'.cm-workflow.yaml'));
      }
      if(options.configDivergence)assert.equal(git(codeProject,['status','--porcelain']),'');}
    options.setupFixture?.afterBaseline?.(codeProject);
    const config={version:1,repositoryId:'batch-fixture',batchId:'batch-fixture',specsDir,codeProject,
      ...(options.executionPolicy?{executionPolicy:EXECUTION_POLICY_V1}:{}),
      ...(options.setupFixture?{worktreeSetup:options.setupFixture.config}:{}),
      ...(parallel?{parallel:each?[[`${feature}/T-001`],[`${feature}/T-002`]]:[[`${feature}/T-001`,`${feature}/T-002`]]}:{}),
      tasks:(parallel?['T-001','T-002','T-003']:['T-001','T-002']).map((taskId,index)=>({feature,taskId,scope:[`file${index}.js`],requirements:['requirements.md']}))};
    const calls=[],qaCalls=[],assessments=[],blockedEvidence=[],checkCalls=new Map();let qaReady=mode!=='qa-resume',started;
    const checkTrace=path.join(root,'project-checks.jsonl');
    const tracedCheck={id:'fixture-project-check',command:[process.execPath,'-e',
      "require('node:fs').appendFileSync(process.argv[1],JSON.stringify(process.cwd())+'\\n')",checkTrace]};
    const began=new Promise(resolve=>{started=resolve;});
    let conflictHead=null,interrupted=false,reviewFailed=0,redoThrown=false,reviewHeld=null;const rateLimitedSeen={};const eachSeen=[];let activeBatchId=config.batchId;
    const developerModel=mode==='parallel-redo'?'current-session':'fixture';
    const qaSeen=[];
    // openGate: holds executionFor (the member run's opening) until released, so a
    // cancel can arrive between the retry's checks and its dispatch.
    let openGate=null;
    const executionFor=async(definition,{parallelMember=false,soloMember=false}={})=>(openGate&&await openGate.hold(),{configuration:{kind:'batch-fixture-v1',...(parallelMember?{parallelMember:true}:{}),...(soloMember?{soloMember:true}:{})},timeoutMs:3000,
      excludedContexts:['host'],applicableAgentFiles:[],
      developer:{provider:'codex',requestedModel:developerModel,contextId:'author',run:createCodexDeveloperRun({requestedModel:developerModel,
        worker:async({prompt},{signal})=>{
          const data=JSON.parse(prompt.split('<cm-developer-data-json>\n')[1]),material=data.specification;
          options.setupFixture?.duringDevelop?.(definition);
          assert.equal(material.task.id,definition.identity.taskId);
          assert.deepEqual(material.sources,buildManifest(specsDir).filter(source=>source.path.startsWith(`${feature}/`)));
          if(recovery&&!parallelMember&&blockedIds.includes(definition.identity.taskId)){
            const key=`${feature}/${definition.identity.taskId}`;
            assert.equal(definition.codeProject,codeProject);
            assert.equal(definition.identity.runId,`task-${digest({batchId:config.batchId,task:key,generation:2}).slice(0,48)}`);
            const rows=fs.readFileSync(path.join(specsDir,'运行日志.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
            const blocked=rows.find(row=>row.phase==='batch_member_blocked'&&row.from_key===key);
            const expectedReason=options.withReason?'Expected stub throws; waiting for peer':'failed';
            assert(blocked);assert.equal(blocked.generation,2);assert.equal(blocked.code,'failed');
            assert(!fs.existsSync(blocked.worktree));
            assert.match(git(codeProject,['log','-1','--format=%s',blocked.branch]),/^WIP .*: blocked \(failed\)$/);
            blockedEvidence.push({reason:blocked.reason,body:git(codeProject,['log','-1','--format=%b',blocked.branch]),
              expectedReason,description:definition.identity.taskId==='T-001'?'first':'second'});
            assert.equal(git(codeProject,['show',`${blocked.branch}:${definition.scope[0]}`]),'implemented');
            for(const id of ['T-001','T-002'].filter(id=>!blockedIds.includes(id))){
              const merged=rows.find(row=>row.phase==='batch_handoff'&&row.from_key===`${feature}/${id}`);
              assert(merged);assert(rows.indexOf(merged)<rows.indexOf(blocked));
              assert.equal(fs.readFileSync(path.join(codeProject,config.tasks.find(task=>task.taskId===id).scope[0]),'utf8'),'implemented\n');
            }
          }
          // slowFirst: T-001 starts only after T-002 is ready, so completion order is the reverse of task order.
          if(options.slowFirst&&parallelMember&&definition.identity.taskId==='T-001'){
            const logfile=path.join(specsDir,'运行日志.jsonl');
            for(let wait=0;wait<400&&!(fs.existsSync(logfile)&&fs.readFileSync(logfile,'utf8').includes('"phase":"batch_member_ready"'));wait++)
              await new Promise(resolve=>setTimeout(resolve,50));
          }
          if(each){
            const id=definition.identity.taskId,worktree=path.join(root,'.cm-worktrees',batchSegment(activeBatchId),id);
            assert.equal(definition.codeProject,id==='T-003'?codeProject:worktree,`${id} code root`);
            assert.equal(parallelMember,id!=='T-003');
            // Each worktree starts from the main checkout after the earlier members merged.
            if(id==='T-002')assert.equal(fs.readFileSync(path.join(worktree,'file0.js'),'utf8'),'implemented\n');
            if(id==='T-003')for(const file of ['file0.js','file1.js'])assert.equal(fs.readFileSync(path.join(codeProject,file),'utf8'),'implemented\n');
            eachSeen.push(id);
          }
          // A second attempt must change the rejected bytes (develop_unchanged_after_review).
          calls.push(definition.identity.taskId);fs.writeFileSync(path.join(definition.codeProject,definition.scope[0]),
            data.identity.attempt===1?'implemented\n':'implemented again\n');
          // The session wrote, then the conversation dropped: no answer (develop_answer_missing).
          if(mode==='parallel-redo'&&parallelMember&&definition.identity.taskId==='T-002'&&!redoThrown){
            redoThrown=true;const code=options.redoCode??'host_disconnected';throw Object.assign(new Error(code),{code});}
          if(recovery&&blockedIds.includes(definition.identity.taskId)&&(parallelMember||options.terminalAgain))
            return {status:'succeeded',value:{outcome:'blocked',...(options.withReason?{reason:'Expected stub throws; waiting for peer'}:{})}};
          // reviewedThenBlocked: that parallel member's first review asks for changes (below) and its
          // second develop ends blocked, so the batch reschedules a member whose handoff a review consumed.
          if(parallelMember&&options.reviewedThenBlocked===definition.identity.taskId&&data.identity.attempt===2)return {status:'succeeded',value:{outcome:'blocked'}};
          // blockedPeer: that parallel member's develop ends blocked (a checkpointed terminal the batch reschedules).
          if(parallelMember&&options.blockedPeer===definition.identity.taskId)return {status:'succeeded',value:{outcome:'blocked'}};
          if(parallel&&definition.identity.taskId==='T-002')await new Promise(resolve=>setTimeout(resolve,50));
          if(['parallel-conflict','parallel-new-conflict'].includes(mode)&&definition.identity.taskId==='T-002'){
            fs.writeFileSync(path.join(codeProject,'file0.js'),'main conflict\n');git(codeProject,['add','file0.js']);git(codeProject,['commit','-m','concurrent main change']);conflictHead=git(codeProject,['rev-parse','HEAD']);
          }
          if(mode==='cancel'){started();await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));}
          const application={status:'no_relevant_lesson',note:null};
          let retrospective={status:'no_new_lesson',candidates:[],reason:null};
          if(mode==='learning'&&definition.identity.taskId==='T-001')retrospective={status:'lesson_candidate',reason:null,
            candidates:[{classification:'structured',trigger:'Synthetic task input requires explicit validation',
              action:'Read the validated input before writing the next fixture',evidence:['file0.js']}]};
          if(options.learningUnion&&parallelMember)retrospective={status:'lesson_candidate',reason:null,
            candidates:[{classification:'structured',trigger:`Member ${definition.identity.taskId} requires its own regression trace`,
              action:'Read the regression trace before merging the fixture',evidence:[definition.scope[0]]}]};
          if(mode==='learning'&&definition.identity.taskId==='T-002'){
            const source=fs.readFileSync(path.join(codeProject,'AGENTS.md'),'utf8');
            assert(source.includes('Synthetic task input requires explicit validation'));
            assert(prompt.includes('AGENTS.md'));
            application.status='applied';application.note='Read and applied the T-001 synthetic input-validation lesson from AGENTS.md';
          }
          return {status:'succeeded',value:{outcome:'implemented',application,retrospective}};
        }})},
      check:async()=>{
        const key=definition.identity.taskId,count=(checkCalls.get(key)??0)+1;checkCalls.set(key,count);
        options.setupFixture?.duringCheck?.(definition,count);
        if(options.mergeChecks==='count'){
          const [executable,...args]=tracedCheck.command;
          const result=spawnSync(executable,args,{cwd:definition.codeProject,encoding:'utf8'});
          assert.equal(result.status,0,result.stderr);
          return [{...tracedCheck,outcome:'passed',exitCode:0,evidence:'Recorded actual project check process'}];
        }
        if(options.interruptedComplete==='check'&&key==='T-001'&&count===2)
          throw Object.assign(new Error('simulated interrupt'),{code:'EIO'});
        const failed=parallelMember&&(key==='T-002'
          &&(mode==='parallel-completion-retry'&&count===2||mode==='parallel-develop-check-retry'&&count===1));
        return [{id:'fixture',command:['fixture'],outcome:failed?'failed':'passed',exitCode:failed?1:0,
          evidence:failed?'Synthetic transient failure':'Synthetic task check'}];
      },
      reviewers:[{id:'reviewer',adapterId:'codex-review-adapter',provider:'codex',requestedModel:'fixture',allowed:true,available:true,
        contexts:['review-1','review-2'],run:async(request,{onEvent,signal})=>{
          // cancelAt review: the bound retry's review waits until the batch cancel reaches it.
          if(options.cancelAt==='review'&&mode.endsWith('bound-review-provider-retry')&&reviewFailed>=1&&request.identity.taskId==='T-001'){
            onEvent({event:'thread.started',provider_thread:'review-held'});reviewHeld?.();
            await new Promise(resolve=>signal.aborted?resolve():signal.addEventListener('abort',resolve,{once:true}));
            onEvent({event:'process_closed',exit_code:null,signal:'SIGTERM',timed_out:false});
            return {status:'cancelled',code:'cancelled'};
          }
          assert.equal(request.payload.reviewPackage.specification.task.id,definition.identity.taskId);
          assert.deepEqual(request.payload.reviewPackage.specification.sources,buildManifest(specsDir).filter(source=>source.path.startsWith(`${feature}/`)));
          if(mode==='learning'&&request.identity.taskId==='T-001')
            assert(request.payload.reviewPackage.changes.some(change=>change.path==='AGENTS.md'));
          // The reviewer started, then its process vanished without any terminal event: unknown.
          // Lost only in the batch's own member run: a redo outside the batch (another runId) is reviewed.
          if(mode==='parallel-unknown'&&request.identity.taskId===(options.unknownTask??'T-002')&&request.identity.runId===batchTaskRunId(config.batchId,`${feature}/${request.identity.taskId}`)){
            onEvent({event:'thread.started',provider_thread:'review-lost'});throw Error('Synthetic lost reviewer');}
          // rateLimitPeer: the same one-time review rate limit in any mode (a member that is only waiting).
          if((mode.endsWith('review-provider-retry')||options.rateLimitPeer)&&(options.rateLimitedTasks??['T-001']).includes(request.identity.taskId)
            &&(rateLimitedSeen[request.identity.taskId]??0)<(options.reviewFailures??1)){
            rateLimitedSeen[request.identity.taskId]=(rateLimitedSeen[request.identity.taskId]??0)+1;
            if(request.identity.taskId==='T-001')reviewFailed++;
            // Claude CLI rate limit: no tool call, no verdict, process exited.
            for(const event of [{event:'thread.started',provider_thread:'review-rate-limited'},{event:'turn.started',item_type:null},
              {event:'process_closed',exit_code:1,signal:null,timed_out:false}])onEvent(event);
            return {status:'failed',code:'reviewer_rate_limited'};
          }
          for(const event of [{event:'thread.started',provider_thread:`review-${request.identity.taskId}`},
            {event:'turn.started',item_type:null},{event:'item.completed',item_type:'agent_message'},
            {event:'turn.completed',item_type:null},{event:'process_closed',exit_code:0,signal:null,timed_out:false}])onEvent(event);
          // reviewLimit: both reviews of that member's own batch run ask for changes (blocked/review_limit).
          const member=request.identity.runId===batchTaskRunId(config.batchId,`${feature}/${request.identity.taskId}`);
          const retry=options.reviewLimit===request.identity.taskId&&member||request.identity.attempt===1&&(mode==='parallel-retry'&&request.identity.taskId==='T-001'
            ||options.reviewedThenBlocked===request.identity.taskId&&member);
          return {status:'succeeded',value:{verdict:retry?'changes_requested':'approved',packageDigest:request.payload.reviewPackage.packageDigest,
            examinedPaths:reviewPaths(request.payload.reviewPackage),findings:retry?[{id:'F1',severity:'P2',path:definition.scope[0],message:'Synthetic repair',evidence:'First implementation'}]:[],summary:'Synthetic independent review'}};
        }}],
      reviewInvocation:{developerThreadId:'author',excludedThreadIds:['host']},
      // Only a member developed alongside others defers its QA (host-conversation-execution.mjs).
      qaDecisionProvider:parallelMember&&!soloMember?createParallelMemberQaDecisionProvider()
        :each?createHostQaDecisionProvider({timeoutMs:1000,criticalPaths:mode==='worktree-each-qa'?{authentication:['file0.js']}:{},
          assess:async binding=>{assessments.push(binding.identity.taskId);return {confirmed:true};}})
        :mode==='policy'?createHostQaDecisionProvider({timeoutMs:1000,criticalPaths:{api:['file0.js']},assess:async binding=>{
        assessments.push(binding.identity.taskId);
        return {confirmed:true};
      }}):{timeoutMs:1000,decide:async binding=>{
        if(!qaReady)throw Object.assign(new Error('await QA decision'),{code:'qa_decision_required'});
        const skip=binding.identity.taskId==='T-001'&&mode!=='failed-qa';
        return {decisionId:`qa-${binding.identity.taskId}`,identity:binding.identity,packageDigest:binding.packageDigest,
          status:skip?'skipped':'triggered',reason:skip?'no_fixed_trigger':'feature_complete',score:null,at:'2026-09-08T01:00:00Z'};
      }},
      qaExecutor:mode==='executor'?(()=>{
        const executor=createHostQaExecutor({specsDir,codeProject,feature,runtime:'codex',requirements:definition.requirements,
          commands:[{id:'fixture-command',command:[process.execPath,'-e',
            "require('node:assert/strict').equal(require('node:fs').readFileSync(process.argv[1],'utf8'),'implemented\\n')",
            definition.scope[0]],caseIds:[]}],environment:{kind:'web',carrier:'browser',target:'fixture-command-only',scope:'local'},
          timeoutMs:5000,logHome:path.join(root,'logs')});
        return {...executor,run:(binding,signal)=>{qaCalls.push(binding.identity.taskId);return executor.run(binding,signal);}};
      })():{mode:'commands',caseCount:1,timeoutMs:1000,run:async binding=>{
        qaCalls.push(binding.identity.taskId);
        // Where the QA ran and whether the member was merged yet.
        if(each)qaSeen.push({task:binding.identity.taskId,codeProject:binding.codeProject,merged:fs.existsSync(path.join(codeProject,'file0.js'))});
        if(mode==='worktree-each-qa'&&options.qaFail&&binding.identity.taskId==='T-001'){
          const report=path.join(specsDir,'.reviews',`${binding.testRunId}.md`);fs.writeFileSync(report,'# Synthetic QA failure\n');
          return {result:'FAIL',passed:0,failed:1,blocked:0,report};
        }
        const report=path.join(specsDir,'.reviews',`${binding.testRunId}.md`);fs.writeFileSync(report,'# Synthetic QA\n');
        const fail=mode==='failed-qa';return {result:fail?'FAIL':'PASS',passed:fail?0:1,failed:fail?1:0,blocked:0,report};
      }},
      documentationProvider:{timeoutMs:1000,inspect:async binding=>({syncId:binding.syncId,identity:binding.identity,
        packageDigest:binding.packageDigest,contextDigest:binding.contextDigest,status:'completed',reason:'Synthetic docs',at:'2026-09-08T01:00:00Z'})},
    });
    const logHome=path.join(root,'logs');
    const checkCommands=options.mergeChecks==='count'?[tracedCheck]:options.mergeChecks?[{id:'fixture-post-merge',command:[process.execPath,'-e',
      options.mergeChecks==='fail-second'?"process.exit(require('node:fs').existsSync('file1.js') ? 9 : 0)":"process.exit(0)"]}]:null;
    const open=(extra={})=>createCmAiBatch({configuration:config,executionFor,logHome,checkCommands,...extra});
    if(options.setupFixture)return await options.setupFixture.exercise({root,specsDir,codeProject,feature,config,calls,open,git,executionFor});
    if(['parallel-conflict','parallel-old-merge'].includes(mode)){
      const createdBy=createdByRecord();
      const start=spawnSync('python3',[new URL('./cm-log-event.py',import.meta.url).pathname,'--workflow','cm-ai',
        '--event','decision','--phase','batch_start','--runtime','codex','--project-root',codeProject,'--specs-dir',specsDir,
        '--run-id',config.batchId,'--detail','Approved task batch started','--data-json',JSON.stringify({
          from_key:`${feature}/T-001`,worktree_segment:batchSegment(config.batchId),repository_id:config.repositoryId,
          created_by:createdBy,plan_digest:digest({config,createdBy})})],
      {encoding:'utf8',env:{...process.env,CM_WORKFLOW_LOG_HOME:logHome}});
      assert.equal(start.status,0,start.stderr);
    }
    // retry_review (a driver's timed rate-limit retry) redispatches exactly the frozen
    // review: a different invocation, batch log or member is refused as staleRetry
    // with nothing dispatched or written; the exact one dispatches that review only.
    const reviewCount=()=>{
      const dir=path.join(specsDir,'.reviews','.execution');let count=0;
      for(const name of fs.existsSync(dir)?fs.readdirSync(dir):[]){const file=path.join(dir,name,'state.json');
        if(fs.existsSync(file))count+=JSON.parse(fs.readFileSync(file,'utf8')).records.filter(row=>row.payload.type==='effect-intent').length;}
      return count;
    };
    const batchTaskRunIdFor=taskId=>`task-${digest({batchId:config.batchId,task:`${feature}/${taskId}`}).slice(0,48)}`;
    const reviewIntents=runId=>JSON.parse(fs.readFileSync(path.join(specsDir,'.reviews','.execution',runId,'state.json'),'utf8')).records
      .filter(row=>row.payload.type==='effect-intent'&&row.payload.effect.kind==='review').map(row=>row.payload.effect.id);
    // Raw bytes: decoded text maps invalid UTF-8 and U+FFFD to the same character.
    const logBytes=()=>{const file=path.join(specsDir,'运行日志.jsonl');return fs.existsSync(file)?fs.readFileSync(file):Buffer.alloc(0);};
    const tasksBytes=()=>fs.readFileSync(path.join(specsDir,feature,'tasks.md'));
    async function boundReviewRetry(stop){
      // Both group members hit the rate limit; the batch names the first one it stopped on.
      const both=(options.rateLimitedTasks??[]).includes('T-002');
      if(both){assert.equal(rateLimitedSeen['T-002'],1,'T-002 was rate limited too');assert.equal(stop.reviewRetryTarget.taskKey,`${feature}/T-001`);}
      const bound=(over={})=>open().handle({operation:'retry_review',requestId:`bound-${Math.random().toString(36).slice(2)}`,
        taskKey:stop.reviewRetryTarget.taskKey,identity:stop.identity,packageDigest:stop.packageDigest,
        expectedReviewStop:{invocationId:stop.reviewInvocationId},batchDigest:stop.reviewRetryTarget.batchDigest,...over});
      const unchanged=async(over,why)=>{
        const before={log:logBytes(),tasks:tasksBytes(),effects:reviewCount(),reviews:reviewFailed};
        const refused=await bound(over);
        assert.equal(refused.staleRetry,true,`${why}: ${JSON.stringify(refused)}`);assert.equal(refused.outcome,'rejected',why);
        assert.match(refused.reason,/^状态已变，未自动重试/,why);
        assert.deepEqual({log:logBytes(),tasks:tasksBytes(),effects:reviewCount(),reviews:reviewFailed},before,`${why}: nothing dispatched or written`);
      };
      await unchanged({expectedReviewStop:{invocationId:'another-invocation'}},'another member invocation');
      await unchanged({batchDigest:'0'.repeat(64)},'another batch log');
      await unchanged({taskKey:`${feature}/T-003`},'a member the batch is not stopped on');
      await unchanged({identity:{...stop.identity,attempt:2}},'another round');
      if(options.staleByAdvance){
        // Another driver moves the batch on meanwhile: the old timer's target is stale.
        const moved=await open().handle({operation:'advance',requestId:'other-driver'});
        assert.notEqual(moved.state,'pending_review',JSON.stringify(moved));
        await unchanged({},'the batch moved on');
        return moved;
      }
      if(options.cancelAt){
        // A cancel on the same host while the retry opens the member run, or while its
        // review runs: no review is dispatched (or it is cancelled), batch_cancel is
        // logged and the retry returns cancelled.
        const effects=reviewCount(),batch=open();let reached;const atOpen=new Promise(resolve=>{reached=resolve;});
        let release;
        if(options.cancelAt==='open')openGate={hold:()=>{reached();return new Promise(resolve=>{release=resolve;});}};
        else reviewHeld=reached;
        const pending=batch.handle({operation:'retry_review',requestId:'bound-cancel',taskKey:stop.reviewRetryTarget.taskKey,identity:stop.identity,
          packageDigest:stop.packageDigest,expectedReviewStop:{invocationId:stop.reviewInvocationId},batchDigest:stop.reviewRetryTarget.batchDigest});
        await atOpen;
        const cancel=await batch.handle({operation:'cancel',requestId:'cancel-during-retry'});
        assert.equal(cancel.outcome,'cancelled',JSON.stringify(cancel));
        if(release){openGate=null;release();}
        const ended=await pending;
        assert.equal(ended.outcome,'cancelled',JSON.stringify(ended));
        if(options.cancelAt==='open')assert.equal(reviewCount(),effects,'no review dispatched after the cancel');
        else assert.equal(reviewCount(),effects+1,'the running review was the one cancelled');
        assert.equal(reviewFailed,options.cancelAt==='open'?1:1);
        const rows=logBytes().toString('utf8').split('\n').filter(Boolean).map(JSON.parse);
        assert.equal(rows.filter(row=>row.phase==='batch_cancel').length,1,'batch_cancel logged once');
        assert.equal((await open().handle({operation:'advance',requestId:'after-cancel'})).code,'cancelled');
        return null;
      }
      const effects=reviewCount(),log=logBytes(),tasks=tasksBytes();
      const retried=await bound();
      assert.equal(retried.taskKey,`${feature}/T-001`);assert.equal(reviewCount(),effects+1,'exactly one review effect');
      // Only that review: no completion, merge or handoff, no tasks.md change.
      assert.deepEqual(logBytes(),log);assert.deepEqual(tasksBytes(),tasks);
      if((options.reviewFailures??1)>1){
        // The round's second rate limit: the runner's blocked stop, never retried again.
        assert.equal(retried.state,'blocked',JSON.stringify(retried));assert.equal(retried.code,'review_provider_failed');
        assert.equal(retried.pendingAction,'abandon_review');assert.equal(retried.reviewRetryTarget,undefined);
        await unchanged({},'the same target after the second failure');
        return null;
      }
      assert.equal(retried.state,'approved',JSON.stringify(retried));assert.equal(retried.outcome,'advanced');
      // The member's own state stays; the next step is the batch's advance, with guidance.
      assert.equal(retried.code,null);assert.equal(retried.identity.taskId,'T-001');assert.equal(retried.pendingAction,'advance');
      assert.match(retried.guidance.summary,/审查限流已自动重试/);assert.match(retried.guidance.nextStep,/从批次入口发送 advance/);
      assert.deepEqual(Object.keys(retried.guidance).sort(),['authorizationGranted','nextStep','prerequisites','recoveryOperation','summary']);
      const {classifyDriveResult}=await import('../runtime/js/notify.mjs');
      assert.equal(classifyDriveResult('cm-ai-batch',{result:retried}),null,'not a stop that needs a person');
      await unchanged({},'the same target after it was redispatched');
      if(both)assert.equal(rateLimitedSeen['T-002'],1,'retry_review did not touch the other member');
      const next=await open().handle({operation:'advance',requestId:'after-bound-retry'});
      // The next advance redispatched T-002's review as usual (its one automatic redispatch).
      if(both){const runId=batchTaskRunIdFor('T-002');assert(reviewIntents(runId).includes('review-1-retry-1'),JSON.stringify(reviewIntents(runId)));}
      return next;
    }
    // A merge that fails for a reason other than a conflict (here: a repository hook).
    const mergeHook=path.join(codeProject,'.git','hooks','pre-merge-commit');
    if(options.mergeHook){git(codeProject,['config','core.hooksPath','.git/hooks']);
      // 'edits': the hook also rewrites a merged file, so git cannot undo the merge by itself.
      // 'killed': the hook kills git mid-merge (as a timeout does), leaving the index dirty.
      // 'formatted-killed' also rewrites a merged file first; 'unstaged-killed' leaves the index
      // clean and the file behind, as a kill while git is still checking files out does.
      const before={edits:'echo reformatted >> file0.js\n',killed:'kill $PPID\n',
        'formatted-killed':'echo reformatted >> file0.js\nkill $PPID\n','unstaged-killed':'git reset -q\nkill $PPID\n'}[options.mergeHook]??'';
      fs.writeFileSync(mergeHook,`#!/bin/sh\necho refused-by-hook >&2\n${before}exit 1\n`,{mode:0o755});}
    if(mode==='parallel-existing'){
      // Both members' scope files are committed on HEAD, so each member edits an
      // existing file. The batch must run, merge both edits and finish as usual.
      for(const file of ['file0.js','file1.js'])fs.writeFileSync(path.join(codeProject,file),'existing\n');
      git(codeProject,['add','file0.js','file1.js']);git(codeProject,['commit','-m','existing files']);
    }
    if(mode==='parallel-dirty'){
      fs.writeFileSync(path.join(codeProject,'dirty.txt'),'user-owned\n');
      const result=await open().handle({operation:'advance',requestId:'dirty'});
      assert.equal(result.code,'batch_main_dirty');assert.match(result.reason,/dirty\.txt/);assert.deepEqual(result.files,['?? dirty.txt']);
      assert.deepEqual(calls,[]);assert(!fs.existsSync(path.join(root,'.cm-worktrees')));
      assert(!fs.existsSync(path.join(specsDir,'运行日志.jsonl')));
      assert.equal(git(codeProject,['status','--porcelain']),'?? dirty.txt');return;
    }
    const originalRead=fs.readFileSync,originalExists=fs.existsSync;
    const startingHead=git(codeProject,['rev-parse','HEAD']),startingTasks=tasksBytes();
    const rows=()=>logBytes().toString('utf8').split('\n').filter(Boolean).map(JSON.parse);
    const rawRun=taskId=>JSON.parse(fs.readFileSync(path.join(specsDir,'.reviews','.execution',batchTaskRunIdFor(taskId),'state.json'),'utf8'));
    const markIntents=taskId=>rawRun(taskId).records.filter(row=>row.payload.type==='task-commit-intent');
    const originalRename=fs.renameSync;
    if(options.interruptedComplete==='commit')fs.renameSync=function(from,to){
      if(to===path.join(specsDir,feature,'tasks.md'))throw Object.assign(new Error('simulated interrupt'),{code:'EIO'});
      return originalRename(from,to);
    };

    if(options.integrationCrash){
      const phase=options.integrationCrash==='git-merged'?'batch_merge_tree':options.integrationCrash;
      const logfile=path.join(specsDir,'运行日志.jsonl');
      fs.existsSync=function(file,...args){
        if(!interrupted&&String(file)===logfile&&originalExists(logfile)
          &&originalRead(logfile,'utf8').includes(`"phase":"${phase}"`)
          &&(options.integrationCrash!=='git-merged'||git(codeProject,['rev-parse','HEAD'])!==startingHead)){
          interrupted=true;throw Object.assign(new Error('simulated interrupt'),{code:'simulated_interrupt'});
        }
        return originalExists.call(fs,file,...args);
      };
    }

    const crashExists=function(file,...args){
      if(!interrupted&&(options.crashAt==='serial'?String(file).endsWith('state.json'):String(file).endsWith('T-002'))){
        const logfile=path.join(specsDir,'运行日志.jsonl');
        if(originalExists(logfile)&&originalRead(logfile,'utf8').split('\n').filter(Boolean).map(JSON.parse).some(row=>row.phase==='batch_member_blocked')){
          interrupted=true;throw Object.assign(new Error('simulated interrupt'),{code:'simulated_interrupt'});
        }
      }return originalExists.call(fs,file,...args);
    };
    if(recovery&&options.crashAt)fs.existsSync=crashExists;
    if(mode==='parallel-resume'||mode==='final-commit')fs.existsSync=function(file,...args){
      if(!interrupted&&String(file).endsWith('state.json')){
        const logfile=path.join(specsDir,'运行日志.jsonl');
        if(originalExists(logfile)&&originalRead(logfile,'utf8').split('\n').filter(Boolean).map(JSON.parse).some(row=>row.phase==='batch_handoff')){
          interrupted=true;throw Object.assign(new Error('simulated interrupt'),{code:'simulated_interrupt'});
        }
      }return originalExists.call(fs,file,...args);
    };
    // Both members have published their approval before the first merge opens a run.
    if(['parallel-old-merge','parallel-preflight-failed'].includes(mode))fs.existsSync=function(file,...args){
      if(!interrupted&&String(file).endsWith('state.json')){
        const logfile=path.join(specsDir,'运行日志.jsonl');
        const rows=originalExists(logfile)?originalRead(logfile,'utf8').split('\n').filter(Boolean).map(JSON.parse):[];
        const ready=rows.filter(row=>row.phase==='batch_member_ready');
        if(ready.length===2&&!rows.some(row=>row.phase==='batch_merge_started')){
          interrupted=true;throw Object.assign(new Error('simulated interrupt'),{code:'simulated_interrupt'});
        }
      }return originalExists.call(fs,file,...args);
    };
    if(each){
      // The planner proposes exactly these one-member groups for this chain.
      const {planCmAiBatch}=await import('../runtime/js/cm-ai/batch-plan.mjs');
      const planned=planCmAiBatch({specsDir,codeProject,repositoryId:config.repositoryId,batchId:config.batchId});
      assert.deepEqual(planned.config.batch.parallel,config.parallel);
    }
    const batch=open(),pending=batch.handle({operation:'advance',requestId:'advance-1'});
    if(mode==='cancel'){
      await began;await batch.handle({operation:'cancel',requestId:'cancel'});
      assert.equal((await pending).code,'cancelled');
      assert.equal((await open().handle({operation:'advance',requestId:'resume'})).code,'cancelled');
      assert.deepEqual(calls,['T-001']);return;
    }
    let result;
    try{result=await pending;}catch(error){if(options.mergeHook)result=error;
      else if(!interrupted||error.code!=='simulated_interrupt')throw error;}finally{fs.existsSync=originalExists;fs.renameSync=originalRename;}
    if(options.interruptedComplete){
      if(options.interruptedComplete==='check')assert.equal(result.code,'complete_recheck_failed',JSON.stringify(result));
      else assert.equal(result.state,'unknown',JSON.stringify(result));
      assert.deepEqual(tasksBytes(),startingTasks);
      const run=rawRun('T-001'),{revision:discard,...body}=run;
      const type=options.interruptedComplete==='commit'?'task-commit-intent':'effect-intent';
      const cutoff=body.records.findLastIndex(row=>row.payload.type===type
        &&(type==='task-commit-intent'||row.payload.effect.kind==='complete'));
      assert(cutoff>0);
      // Keep the real durable prefix written before the simulated process exit.
      body.records=body.records.slice(0,cutoff+1);
      const stateFile=path.join(specsDir,'.reviews','.execution',batchTaskRunIdFor('T-001'),'state.json');
      fs.writeFileSync(stateFile,JSON.stringify({...body,revision:digest(body)})+'\n');
      if(options.interruptedComplete==='check'){
        const stopped=await open().handle({operation:'advance',requestId:'report-complete-interrupted'});
        assert.equal(stopped.code,'batch_parallel_member_recovery_required',JSON.stringify(stopped));
        const action={operation:'abandon_effect',requestId:'confirm-check-stopped',taskKey:`${feature}/T-001`,reason:'Fixture check process exited'};
        assert.equal((await open().handle(action)).code,'batch_member_action_authorization_required');
        const confirmed=await open({memberActions:{abandon_effect:[action.taskKey]}}).handle(action);
        assert.equal(confirmed.outcome,'recorded',JSON.stringify(confirmed));
        assert.deepEqual(tasksBytes(),startingTasks);
      }
      const resumed=await open().handle({operation:'advance',requestId:'resume-native-complete'});
      assert.equal(resumed.code,'run_done',JSON.stringify(resumed));
      assert.equal(markIntents('T-001').length,1);
      assert.equal(rows().filter(row=>row.phase==='batch_merge_verified').length,2);
      assert.deepEqual(calls,['T-001','T-002','T-003']);
      return;
    }
    if(options.integrationCrash){
      assert(interrupted);
      assert.deepEqual(tasksBytes(),startingTasks);
      assert.equal(markIntents('T-001').length,0);assert.equal(markIntents('T-002').length,0);
      const intent=rows().find(row=>row.phase==='batch_merge_started');
      const ready=rows().find(row=>row.phase==='batch_member_ready'&&row.from_key.endsWith('/T-001'));
      const head=git(codeProject,['rev-parse','HEAD']);
      if(['batch_member_sealing','batch_merge_started'].includes(options.integrationCrash))assert.equal(head,startingHead);
      else assert.notEqual(head,startingHead);
      if(options.drift==='head')git(codeProject,['commit','--allow-empty','-m','unrelated target drift']);
      if(options.drift==='member'){
        git(ready.worktree,['update-index','--assume-unchanged','file0.js']);
        fs.writeFileSync(path.join(ready.worktree,'file0.js'),'unreviewed edit\n');
        assert.equal(git(ready.worktree,['status','--porcelain']),'');
      }
      if(options.pendingMerge){
        const info=path.join(codeProject,'.git','info','attributes');
        assert.equal(intent.attributes_before,null);
        fs.writeFileSync(info,'\nAGENTS.md merge=union\n');
        git(codeProject,['merge','--no-ff','--no-edit','--no-commit',intent.member_commit]);
      }
      if(options.drift==='config')await assert.rejects(open({checkTimeoutMs:2222}).handle({operation:'advance',requestId:'drift-config'}),
        {code:'batch_merge_check_config_changed'});
      if(options.drift==='forged'){
        const batch=open();
        await assert.rejects(batch.handle({operation:'advance',requestId:'forged-proof',
          mergeCommit:head,mergeVerified:true}),{code:'invalid_input'});
        const task=config.tasks[0],definition={version:1,specsDir,codeProject:ready.worktree,feature,
          identity:ready.identity,scope:task.scope,requirements:task.requirements};
        const execution={...await executionFor(definition,{parallelMember:true}),qaLogHome:logHome};
        const parallelSelection={version:1,group:['T-001','T-002']};
        await assert.rejects(openControlRun(definition,'resume',execution,{parallelSelection}),{code:'fingerprint_mismatch'});
        const member=await openControlRun(definition,'resume',execution,{parallelSelection,
          batchCompletion:{binding:{protocol:'merge-before-complete-v1',batchId:config.batchId,planDigest:ready.plan_digest},
            verify:()=>false}});
        try{
          const complete={version:1,operation:'complete',requestId:'member-complete',identity:ready.identity,packageDigest:ready.package_digest};
          const forged=await member.host.handle({...complete,mergeCommit:head,mergeVerified:true});
          assert.equal(forged.outcome,'rejected');
          assert.equal((await member.host.handle(complete)).code,'batch_merge_not_verified');
          assert.equal(markIntents('T-001').length,0);
        }finally{member.close();}
      }
      if(['head','member'].includes(options.drift)){
        await assert.rejects(open().handle({operation:'advance',requestId:'refuse-drift'}),
          {code:options.drift==='head'?'batch_merge_history_changed':'batch_member_delivery_changed'});
        assert.deepEqual(tasksBytes(),startingTasks);
        assert.equal(markIntents('T-001').length,0);
        return;
      }
      if(options.integrationCrash==='git-merged')assert(!rows().some(row=>row.phase==='batch_merge_verified'));
      if(options.integrationCrash==='batch_merge_verified')assert(rows().some(row=>row.phase==='batch_merge_verified'));
      result=await open().handle({operation:'advance',requestId:'resume-integration'});
      assert.equal(result.code,'run_done',JSON.stringify(result));
      assert.equal(rows().filter(row=>row.phase==='batch_merge_started').length,2);
      assert.equal(rows().filter(row=>row.phase==='batch_merge_verified').length,2);
      assert.equal(markIntents('T-001').length,1);
      const handoff=rows().find(row=>row.phase==='batch_handoff');
      if(intent&&head!==startingHead)assert.equal(handoff.merge_commit,head,'resume must keep the original merge');
      assert.deepEqual(calls,['T-001','T-002','T-003']);
      if(options.pendingMerge)assert(!fs.existsSync(path.join(codeProject,'.git','info','attributes')));
      return;
    }
    if(mode==='parallel-new-conflict'){
      assert.equal(result.code,'merge_conflict',JSON.stringify(result));
      assert.equal(git(codeProject,['rev-parse','HEAD']),conflictHead);
      assert.deepEqual(tasksBytes(),startingTasks);
      assert.equal(markIntents('T-001').length,0);assert.equal(markIntents('T-002').length,0);
      assert.match(result.reason,/未合入/);
      assert.match(result.guidance.prerequisites.join(' '),/未勾选任务.*T-001.*T-002/);
      assert.equal(rows().filter(row=>row.phase==='batch_merge_verified').length,0);
      assert.equal((await open().handle({operation:'advance',requestId:'stopped'})).reason,result.reason);
      return;
    }
    if(mode==='parallel-post-merge-failed'){
      assert.equal(result.code,'post_merge_check_failed',JSON.stringify(result));
      assert.match(result.reason,/已合入，检查失败/);
      assert.match(tasksBytes().toString(),/- \[x\] T-001/);
      assert.match(tasksBytes().toString(),/- \[ \] T-002/);
      assert.equal(markIntents('T-001').length,1);assert.equal(markIntents('T-002').length,0);
      const handoffs=rows().filter(row=>row.phase==='batch_handoff');
      assert.deepEqual(handoffs.map(row=>row.from_key),[`${feature}/T-001`]);
      assert.equal(handoffs[0].post_merge_check,'passed');
      const head=git(codeProject,['rev-parse','HEAD']);
      const failed=rows().find(row=>row.phase==='batch_merge_blocked');
      assert.equal(head,result.mergeCommit);assert.equal(head,failed.merge_commit);
      assert.equal(git(codeProject,['show','HEAD:file1.js']),'implemented');
      assert.equal((await open().handle({operation:'status',requestId:'stopped-check'})).reason,result.reason);
      return;
    }
    if(mode==='parallel-preflight-failed'){
      assert(interrupted);
      const ready=rows().find(row=>row.phase==='batch_member_ready'&&row.from_key===`${feature}/T-001`);
      const task=config.tasks[0],definition={version:1,specsDir,codeProject:ready.worktree,feature,
        identity:ready.identity,scope:task.scope,requirements:task.requirements};
      const member=await openControlRun(definition,'resume',{
        ...await executionFor(definition,{parallelMember:true}),qaLogHome:logHome},
      {parallelSelection:{version:1,group:['T-001','T-002']},batchCompletion:{
        binding:{protocol:'merge-before-complete-v1',batchId:config.batchId,planDigest:ready.plan_digest},verify:()=>false}});
      try{
        // Drift after the approved status was read, as if a file changed before sealing.
        const status=await member.host.handle({version:1,operation:'status',requestId:'preflight-status',identity:ready.identity});
        assert.equal(status.state,'approved');assert.equal(status.code,null);
        fs.writeFileSync(path.join(ready.worktree,'file0.js'),'changed after approval\n');
        const blocked=await member.preflightBatchCompletion(ready.identity,ready.package_digest);
        assert.equal(blocked.outcome,'blocked');assert.equal(blocked.code,'package_mismatch');assert.match(blocked.reason,/file0\.js/);
      }finally{member.close();}
      result=await open().handle({operation:'advance',requestId:'refuse-approved-drift'});
      assert.equal(result.code,'review_package_changed',JSON.stringify(result));
      assert.deepEqual(Object.fromEntries(checkCalls),{'T-001':1,'T-002':1});
      assert.deepEqual(tasksBytes(),startingTasks);
      assert.equal(git(codeProject,['rev-parse','HEAD']),startingHead);
      assert.equal(markIntents('T-001').length,0);assert.equal(markIntents('T-002').length,0);
      assert(!rows().some(row=>row.phase==='batch_merge_started'));
      return;
    }
    if(options.configDivergence){
      // Compared where it counts: after the worktree is created and before any develop
      // dispatch, both checkouts' effective configurations as loaded. A difference (or a
      // member that cannot load one) stops the batch. Review r6: the batch never deletes
      // the worktree or its branch (hidden index flags can hide work from `git status`);
      // the guidance gives the manual, non-forced cleanup commands.
      const segment=batchSegment(config.batchId),worktree=path.join(root,'.cm-worktrees',segment,'T-001');
      const branch=`cm/${segment}/work/T-001`,runDir=path.join(specsDir,'.reviews','.execution',`task-${digest({batchId:config.batchId,task:`${feature}/T-001`}).slice(0,48)}`);
      const unsetFilter=()=>{git(codeProject,['config','--unset','filter.swap.smudge']);git(codeProject,['config','--unset','filter.swap.clean']);};
      const stopped=(value,kept=[])=>{
        assert.equal(value.code,'batch_member_config_diverged',JSON.stringify(value));
        assert.equal(value.currentTask,`${feature}/T-001`);
        assert.match(value.reason,options.configDivergence==='two-files'?/multiple CM workflow configs/:/有效配置不同/);
        assert.doesNotMatch(value.reason,/已移除/);
        for(const text of [value.guidance.nextStep,value.reason]){
          assert(text.includes(`git -C ${codeProject} worktree remove ${worktree}`),text);assert(text.includes(`git -C ${codeProject} branch -d ${branch}`),text);
          assert.doesNotMatch(text,/remove --force|branch -D/);assert.match(text,/worktree_all: false/);
        }
        // Nothing deleted, nothing developed.
        assert(fs.existsSync(worktree));assert.equal(git(codeProject,['for-each-ref','--format=%(refname:short)','refs/heads/cm']),branch);
        assert.deepEqual(calls,[]);assert(!fs.existsSync(runDir));
        for(const [file,content] of kept)assert.equal(fs.readFileSync(path.join(worktree,file),'utf8'),content,file);
      };
      for(const requestId of ['diverged-1','diverged-2']){stopped(result);result=await open().handle({operation:'advance',requestId});}
      stopped(result);
      if(options.cleanup==='user-edits'){
        // Operator work in the kept worktree survives further advances.
        fs.writeFileSync(path.join(worktree,'notes.txt'),'operator work\n');fs.writeFileSync(path.join(worktree,'base.js'),'edited\n');
        for(const requestId of ['user-edits-1','user-edits-2'])
          stopped(await open().handle({operation:'advance',requestId}),[['notes.txt','operator work\n'],['base.js','edited\n']]);
        return;
      }
      if(options.cleanup==='hidden'){
        // Review r6: a change hidden by assume-unchanged does not show in `git status`; it is
        // kept all the same, since nothing is deleted.
        git(worktree,['update-index','--assume-unchanged','base.js']);fs.writeFileSync(path.join(worktree,'base.js'),'hidden edit\n');
        assert.equal(git(worktree,['status','--porcelain','--untracked-files=all']),'');
        for(const requestId of ['hidden-1','hidden-2'])stopped(await open().handle({operation:'advance',requestId}),[['base.js','hidden edit\n']]);
        return;
      }
      if(options.cleanup==='interrupted'){
        // The operator's cleanup stopped between its two commands: a branch is left with
        // nothing beyond the main checkout's HEAD. It is deleted with `branch -d` and the
        // worktree rebuilt, so the same batch goes on once the configuration agrees.
        git(codeProject,['worktree','remove',worktree]);unsetFilter();
        result=await open().handle({operation:'advance',requestId:'after-interrupted-cleanup'});
        assert.equal(result.code,'run_done',JSON.stringify(result));assert.deepEqual(calls,['T-001','T-002','T-003']);
        return;
      }
      if(options.cleanup==='unique-commit'){
        // A leftover branch with its own commit is somebody's work: never deleted.
        fs.writeFileSync(path.join(worktree,'kept.txt'),'kept\n');git(worktree,['add','kept.txt']);git(worktree,['commit','-qm','kept work']);
        git(codeProject,['worktree','remove',worktree]);
        const tip=git(codeProject,['rev-parse',branch]);unsetFilter();
        for(const requestId of ['unique-1','unique-2']){
          result=await open().handle({operation:'advance',requestId});
          assert.equal(result.code,'batch_member_branch_exists',JSON.stringify(result));assert.match(result.reason,new RegExp(branch));
          assert.equal(git(codeProject,['rev-parse',branch]),tip);assert(!fs.existsSync(worktree));assert.deepEqual(calls,[]);
        }
        return;
      }
      if(options.configDivergence==='smudge'){
        // The exit as the guidance gives it: clean up by hand (no --force, no -D), make
        // both checkouts load the same configuration, then advance the same batch.
        git(codeProject,['worktree','remove',worktree]);git(codeProject,['branch','-d',branch]);unsetFilter();
        result=await open().handle({operation:'advance',requestId:'after-config-fix'});
        assert.equal(result.code,'run_done',JSON.stringify(result));assert.deepEqual(calls,['T-001','T-002','T-003']);
      }
      return;
    }
    if(mode==='worktree-each-qa'&&options.qaFail){
      // The safety net: the member's own QA failed in its worktree. It is not merged; the
      // batch stops with the reviewed delivery committed on the member branch and names
      // the exit, which this test then follows through to the end of the feature.
      const segment=batchSegment(config.batchId),worktree=path.join(root,'.cm-worktrees',segment,'T-001'),branch=`cm/${segment}/work/T-001`;
      const rows=()=>fs.readFileSync(path.join(specsDir,'运行日志.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
      for(const requestId of ['qa-failed-1','qa-failed-2','qa-failed-3']){
        assert.equal(result.code,'batch_solo_qa_failed',JSON.stringify(result));
        assert.equal(result.currentTask,`${feature}/T-001`);assert.equal(result.guidance.authorizationGranted,false);
        assert.match(result.guidance.nextStep,new RegExp(`git merge --no-ff ${branch}.*cm-fix.*cm-ai-batch-plan\\.mjs`));
        assert.deepEqual(calls,['T-001']);assert.deepEqual(qaCalls,['T-001']);
        assert.deepEqual(qaSeen,[{task:'T-001',codeProject:worktree,merged:false}]);
        assert.equal(rows().filter(row=>['batch_member_ready','batch_merge_started','batch_handoff'].includes(row.phase)).length,0);
        assert.equal(rows().filter(row=>row.phase==='batch_member_qa_failed').length,1);
        assert(!fs.existsSync(path.join(codeProject,'file0.js')));
        assert.equal(git(codeProject,['show',`${branch}:file0.js`]),'implemented');
        assert.equal(git(codeProject,['show','-s','--format=%s',branch]),'T-001: first');
        result=await open().handle({operation:requestId==='qa-failed-2'?'status':'advance',requestId});
      }
      // Follow the exit: merge the branch, (fix with /cm-fix: outside this fixture), remove
      // the worktree and branch, and continue the remaining tasks as a new batch.
      git(codeProject,['merge','--no-ff','--no-edit',branch]);
      git(codeProject,['worktree','remove',worktree]);git(codeProject,['branch','-d',branch]);
      const {planCmAiBatch}=await import('../runtime/js/cm-ai/batch-plan.mjs');
      activeBatchId='batch-fixture-next';
      const next=planCmAiBatch({specsDir,codeProject,repositoryId:config.repositoryId,batchId:activeBatchId});
      assert.deepEqual(next.config.batch.tasks.map(task=>task.taskId),['T-002','T-003']);
      const after=await createCmAiBatch({configuration:next.config.batch,executionFor,logHome:path.join(root,'logs')})
        .handle({operation:'advance',requestId:'next-batch'});
      assert.equal(after.code,'run_done',JSON.stringify(after));
      assert.deepEqual(calls,['T-001','T-002','T-003']);assert.deepEqual(qaCalls,['T-001','T-003']);
      for(const file of ['file0.js','file1.js','file2.js'])assert.equal(fs.readFileSync(path.join(codeProject,file),'utf8'),'implemented\n',file);
      assert.equal(git(codeProject,['status','--porcelain']),'');
      return;
    }
    if(mode==='final-commit'){
      assert(interrupted);
      const logfile=path.join(specsDir,'运行日志.jsonl');
      const rows=fs.readFileSync(logfile,'utf8').trim().split('\n').map(JSON.parse);
      const commit=rows.find(row=>row.phase==='batch_task_committed');assert(commit);
      // Restore the crash prefix before handoff; the next task has not started.
      fs.writeFileSync(logfile,rows.filter(row=>row.phase!=='batch_handoff').map(row=>JSON.stringify(row)+'\n').join(''));
      result=await open().handle({operation:'advance',requestId:'resume-commit-prefix'});
      const recovered=fs.readFileSync(logfile,'utf8').trim().split('\n').map(JSON.parse);
      assert.equal(recovered.find(row=>row.phase==='batch_handoff').task_commit,commit.task_commit);
    }
    if(mode==='parallel-unknown'){
      const logfile=path.join(specsDir,'运行日志.jsonl'),rows=()=>fs.readFileSync(logfile,'utf8').trim().split('\n').map(JSON.parse);
      const runId=`task-${digest({batchId:config.batchId,task:`${feature}/T-002`}).slice(0,48)}`;
      const statePath=path.join(specsDir,'.reviews','.execution',runId,'state.json');
      for(const requestId of ['advance-unknown-1','advance-unknown-2']){
        assert.equal(result.code,'batch_parallel_member_unresolved',JSON.stringify(result));
        assert.equal(result.memberState,'unknown');assert.equal(result.currentTask,`${feature}/T-002`);
        assert.match(result.reason,/不改排串行/);
        // Batch 4 review round 2: the hint follows the real entry conditions (probed
        // below). This fixture's member journals carry no strict configuration (the
        // fixture execution is not the protected strict factory), so the guard does not
        // refuse them and supersede is the named exit; the strict refusal is covered with
        // real strict journals in cm-external-model-recovery.test.mjs.
        for(const text of [result.reason,result.guidance.nextStep]){
          assert.doesNotMatch(text,/reconcile_review|abandon_|--allow-/);assert.match(text,/--supersede-reviewed-evidence/);
        }
        // Kept in its original run: no second generation, no WIP removal, no redispatch.
        assert.equal(rows().filter(row=>row.phase==='batch_member_blocked').length,0);
        assert(fs.existsSync(path.join(root,'.cm-worktrees',batchSegment(config.batchId),'T-002')));
        assert(!fs.existsSync(path.join(specsDir,'.reviews','.execution',`task-${digest({batchId:config.batchId,task:`${feature}/T-002`,generation:2}).slice(0,48)}`)));
        assert(fs.existsSync(statePath));
        const {classifyDriveResult}=await import('../runtime/js/notify.mjs');
        assert.equal(classifyDriveResult('cm-ai-batch',{result}),'stuck');
        const before=fs.readFileSync(statePath);
        result=await open().handle({operation:'advance',requestId});
        assert.deepEqual(fs.readFileSync(statePath),before,'an unresolved member is not redispatched');
      }
      assert.deepEqual(calls,['T-001','T-002']);
      // Probe the exits the hint names (or withholds) through the real entry checks.
      const {prepareReviewedEvidenceSupersession}=await import('../runtime/js/cm-ai/reviewed-evidence-supersede.mjs');
      const {acquireExternalRunGuard,externalRunGuardExists}=await import('../runtime/js/cm-ai/external-run-guard.mjs');
      const worktree=path.join(root,'.cm-worktrees',batchSegment(config.batchId),'T-002');
      const identity={repositoryId:config.repositoryId,runId:'task-supersede-probe',taskId:'T-002',attempt:1};
      prepareReviewedEvidenceSupersession({specsDir,codeProject:worktree,feature,identity,reason:'probe',
        tasksPath:path.join(specsDir,feature,'tasks.md'),acceptSupersededCodeDrift:true});
      // The named exit is an ordinary single-task launch: the guard it takes where a strict
      // binding exists on that root (strictOnly) does not refuse this prior run.
      if(!options.executionPolicy)assert.equal(externalRunGuardExists(specsDir,worktree),false,'an ordinary single-task supersede takes no external run guard');
      acquireExternalRunGuard({specsDir,codeProject:worktree,identity,feature},{strictOnly:true}).close();
      return;
    }
    if(mode==='parallel-redo'){
      const logfile=path.join(specsDir,'运行日志.jsonl'),rows=()=>fs.readFileSync(logfile,'utf8').trim().split('\n').map(JSON.parse);
      assert.equal(result.code,'batch_parallel_member_recovery_required',JSON.stringify(result));
      assert.deepEqual([result.currentTask,result.pendingAction,result.memberCode],[`${feature}/T-002`,'develop_redo','develop_answer_missing']);
      // The member's bounded develop class survives the batch's rebuilt stop, and the notice names it.
      if(options.redoCode==='developer_rate_limited'){
        assert.equal(result.developFailure,'developer_rate_limited',JSON.stringify(result));
        const {driveNotice,buildNotifyMessage}=await import('../runtime/js/notify.mjs');
        // An empty CM home: the delivery under test must not follow the developer's own standing
        // authorization (~/.cm-workflow/autonomy.json turns every stop into a 'later' notice).
        const noticeHome=fs.mkdtempSync(path.join(root,'notify-home-'));
        const notice=driveNotice({host:'/x/scripts/cm-ai-batch-host.mjs',cwd:codeProject,args:['--host-context','s1'],operation:'advance',row:{requestId:'drive',result},
          env:{...process.env,CM_WORKFLOW_HOME:noticeHome}});
        assert.equal(notice.delivery,'now');
        assert.match(buildNotifyMessage(notice,{now:Date.now(),layout:'compact'}).body,/开发进程被限流（429）：过一刻钟后回到会话「s1」，授权它重做这一轮开发/);
      }else assert.equal(Object.hasOwn(result,'developFailure'),false);
      assert.match(result.reason,/--allow-develop-redo 1\.work\/T-002/);assert.equal(result.guidance.authorizationGranted,false);
      // Kept in place: no serial reschedule, its worktree and edits stay for the redo.
      assert.equal(rows().filter(row=>row.phase==='batch_member_blocked').length,0);
      const worktree=path.join(root,'.cm-worktrees',batchSegment(config.batchId),'T-002');
      assert.equal(fs.readFileSync(path.join(worktree,'file1.js'),'utf8'),'implemented\n');
      const redo={operation:'develop_redo',requestId:'redo',taskKey:`${feature}/T-002`,reason:'会话已停止修改代码'};
      const refused=await open().handle(redo);
      assert.deepEqual([refused.outcome,refused.code],['rejected','batch_member_action_authorization_required']);
      assert.match(refused.reason,/--allow-develop-redo 1\.work\/T-002/);
      const other=await open({memberActions:{develop_redo:[`${feature}/T-001`]}}).handle({...redo,taskKey:`${feature}/T-001`});
      assert.deepEqual([other.outcome,other.code],['rejected','batch_member_action_not_current']);
      const {classifyDriveResult}=await import('../runtime/js/notify.mjs');
      for(const value of [result,refused,other])assert.equal(classifyDriveResult('cm-ai-batch',{result:value}),'stuck',value.code);
      const granted=open({memberActions:{develop_redo:[`${feature}/T-002`]}});
      const recorded=await granted.handle(redo);
      assert.deepEqual([recorded.outcome,recorded.code,recorded.pendingAction,recorded.taskKey],['recorded','develop_answer_missing','resume',`${feature}/T-002`],JSON.stringify(recorded));
      // One-shot: the same launch cannot record a second confirmation.
      const again=await granted.handle(redo);assert.equal(again.code,'batch_member_action_authorization_required');
      result=await granted.handle({operation:'advance',requestId:'after-redo'});
      assert.equal(result.code,'run_done',JSON.stringify(result));
      assert.deepEqual(calls,['T-001','T-002','T-002','T-003']);
      assert.equal(rows().filter(row=>row.phase==='batch_member_blocked').length,0);
      assert.equal(rows().filter(row=>row.phase==='batch_handoff').length,2);
      const runId=`task-${digest({batchId:config.batchId,task:`${feature}/T-002`}).slice(0,48)}`;
      const records=JSON.parse(fs.readFileSync(path.join(specsDir,'.reviews','.execution',runId,'state.json'),'utf8')).records;
      assert.equal(records.filter(row=>row.payload.type==='develop-answer-redo').length,1);
      return;
    }
    if(mode==='parallel-completion-retry'){
      assert.equal(result.code,'completion_checks_changed',JSON.stringify(result));
      const logfile=path.join(specsDir,'运行日志.jsonl');
      let rows=fs.readFileSync(logfile,'utf8').trim().split('\n').map(JSON.parse);
      assert.equal(rows.filter(row=>row.phase==='batch_member_blocked').length,0);
      assert(rows.some(row=>row.phase==='batch_merge_verified'&&row.from_key===`${feature}/T-002`));
      assert.equal(markIntents('T-002').length,0);
      assert(fs.existsSync(path.join(root,'.cm-worktrees',batchSegment(config.batchId),'T-002')));
      result=await open().handle({operation:'advance',requestId:'retry-completion'});
      assert.equal(result.code,'run_done',JSON.stringify(result));
      rows=fs.readFileSync(logfile,'utf8').trim().split('\n').map(JSON.parse);
      assert.equal(rows.filter(row=>row.phase==='batch_member_blocked').length,0);
      assert.equal(checkCalls.get('T-002'),3);
      assert.deepEqual(calls,['T-001','T-002','T-003']);
      return;
    }
    if(mode==='parallel-develop-check-retry'){
      assert.equal(result.code,'develop_checks_not_passed',JSON.stringify(result));
      const logfile=path.join(specsDir,'运行日志.jsonl');
      let rows=fs.readFileSync(logfile,'utf8').trim().split('\n').map(JSON.parse);
      assert.equal(rows.filter(row=>row.phase==='batch_member_blocked').length,0);
      result=await open().handle({operation:'advance',requestId:'retry-develop-check'});
      assert.equal(result.code,'run_done',JSON.stringify(result));
      rows=fs.readFileSync(logfile,'utf8').trim().split('\n').map(JSON.parse);
      assert.equal(rows.filter(row=>row.phase==='batch_member_blocked').length,0);
      // Two develop-phase checks, then the post-merge N5 check: a parallel member
      // completing after its merge never reuses the reviewed checks.
      assert.equal(checkCalls.get('T-002'),3);
      assert.equal(calls.filter(task=>task==='T-002').length,2);
      return;
    }
    // Review round 1 (major): a batch (strict or ordinary) stops right after
    // rescheduling, before dispatching anything to the new second-generation run;
    // the next advance runs it. A crash while preserving the WIP (cleanup) happens
    // inside the rescheduling advance; the resume then finds the logged decision.
    if(recovery&&options.crashAt!=='cleanup'){
      assert.equal(result.code,'batch_member_rescheduled',JSON.stringify(result));
      assert.deepEqual(result.rescheduled,blockedIds.map(id=>`${feature}/${id}`));
      assert.match(result.reason,/下一次 advance/);assert.equal(result.guidance.authorizationGranted,false);
      assert.equal(blockedEvidence.length,0,'no second-generation develop in the rescheduling advance');
      assert(!fs.existsSync(path.join(specsDir,'.reviews','.execution',`task-${digest({batchId:config.batchId,task:`${feature}/${blockedIds[0]}`,generation:2}).slice(0,48)}`)));
      const {classifyDriveResult}=await import('../runtime/js/notify.mjs');
      assert.equal(classifyDriveResult('cm-ai-batch',{result}),'stuck');
      // crashAt serial: the interrupt hits the second-generation start in this advance.
      if(options.crashAt)fs.existsSync=crashExists;
      try{result=await open().handle({operation:'advance',requestId:'after-reschedule'});}
      catch(error){if(!(options.crashAt&&error.code==='simulated_interrupt'))throw error;}
      finally{fs.existsSync=originalExists;}
    }
    if(recovery&&options.crashAt){assert(interrupted);result=await open().handle({operation:'advance',requestId:'resume-recovery'});}
    if(recovery){
      // Assert outside the worker: worker exceptions intentionally become unknown terminals.
      assert(blockedEvidence.length>0);
      for(const evidence of blockedEvidence){
        assert.equal(evidence.reason,evidence.expectedReason);
        assert.equal(evidence.body,evidence.description+'\n\n'+evidence.expectedReason);
      }
      assert.equal(result.code,options.terminalAgain?'failed':'run_done',JSON.stringify(result));
      const before=[...calls];
      const resumed=await open().handle({operation:'advance',requestId:'resume-recovery-done'});
      assert.equal(resumed.code,result.code);assert.deepEqual(calls,before);
      const rows=fs.readFileSync(path.join(specsDir,'运行日志.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
      assert.equal(rows.filter(row=>row.phase==='batch_member_blocked').length,blockedIds.length);
      for(const id of blockedIds){
        assert.equal(calls.filter(task=>task===id).length,2);
        const key=`${feature}/${id}`,row=rows.find(row=>row.phase==='batch_handoff'&&row.from_key===key);
        if(options.terminalAgain){assert.equal(row,undefined);continue;}
        assert.match(row.task_commit,/^[a-f0-9]{40}$/);
        assert.equal(git(codeProject,['show',`${row.task_commit}:${config.tasks.find(task=>task.taskId===id).scope[0]}`]),'implemented');
        assert.equal(git(codeProject,['show','-s','--format=%s',row.task_commit]),`${id}: ${id==='T-001'?'first':'second'}`);
        const runId=`task-${digest({batchId:config.batchId,task:key,generation:2}).slice(0,48)}`;
        const state=JSON.parse(fs.readFileSync(path.join(specsDir,'.reviews','.execution',runId,'state.json'),'utf8'));
        assert.equal(state.revision,row.checkpoint);
      }
      return;
    }
    if(mode==='parallel-old-merge'){
      // An earlier version merged in completion order: it logged T-002's merge intent,
      // Git committed the merge, and the process died before the handoff. The new
      // version must finish that merge before merging T-001 in task order.
      assert(interrupted);
      const logfile=path.join(specsDir,'运行日志.jsonl'),rows=fs.readFileSync(logfile,'utf8').trim().split('\n').map(JSON.parse);
      const ready=rows.find(row=>row.phase==='batch_member_ready'&&row.from_key===`${feature}/T-002`);
      git(ready.worktree,['add','-A']);if(git(ready.worktree,['status','--porcelain']))git(ready.worktree,['commit','-qm','T-002: second']);
      const intent={from_key:ready.from_key,expected_old:git(codeProject,['rev-parse','HEAD']),member_commit:git(ready.worktree,['rev-parse','HEAD'])};
      const writer=new URL('./cm-log-event.py',import.meta.url).pathname;
      const logged=spawnSync('python3',[writer,'--workflow','cm-ai','--event','decision','--phase','batch_merge_started','--runtime',ready.runtime,
        '--project-root',codeProject,'--specs-dir',specsDir,'--run-id',config.batchId,'--detail','batch_merge_started',
        '--data-json',JSON.stringify({repository_id:config.repositoryId,plan_digest:ready.plan_digest,...intent})],
      {encoding:'utf8',env:{...process.env,CM_WORKFLOW_LOG_HOME:path.join(root,'logs')}});
      assert.equal(logged.status,0,logged.stderr);
      git(codeProject,['merge','-q','--no-ff','--no-edit',intent.member_commit]);
      result=await open().handle({operation:'advance',requestId:'resume-old-merge'});
      const order=fs.readFileSync(logfile,'utf8').trim().split('\n').map(JSON.parse).filter(row=>row.phase==='batch_handoff').map(row=>row.from_key);
      assert.deepEqual(order.slice(0,2),[`${feature}/T-002`,`${feature}/T-001`],JSON.stringify(result));
      assert.equal(result.code,'run_done',JSON.stringify(result));
      assert.equal(fs.readFileSync(path.join(codeProject,'file0.js'),'utf8'),'implemented\n');
      assert.equal(fs.readFileSync(path.join(codeProject,'file1.js'),'utf8'),'implemented\n');
      return;
    }
    if(mode==='parallel-resume'){assert(interrupted);const before=[...calls];result=await open().handle({operation:'advance',requestId:'resume-parallel'});assert.deepEqual(calls.slice(0,before.length),before);}
    if(options.mergeHook){
      // The stop names the failed Git step and the hook's words, records no conflict,
      // and leaves the main checkout clean, so the same batch continues once fixed.
      assert.equal(result.code,'batch_git_merge_failed',JSON.stringify(result));
      assert.match(result.reason,/refused-by-hook/);
      // Hook output is returned to the operator and never written to the project log.
      assert.equal(fs.readFileSync(path.join(specsDir,'运行日志.jsonl'),'utf8').includes('refused-by-hook'),false);
      assert.equal(fs.readFileSync(path.join(specsDir,'运行日志.jsonl'),'utf8').includes('batch_merge_conflict'),false);
      if(options.mergeHook==='edits'){
        // The real reason survives a failed undo, and says how to get back.
        assert.match(result.reason,/git merge --abort/);
        git(codeProject,['checkout','--','file0.js']);git(codeProject,['merge','--abort']);
      }
      assert.notEqual(spawnSync('git',['-C',codeProject,'rev-parse','-q','--verify','MERGE_HEAD']).status,0);
      if(String(options.mergeHook).endsWith('killed')){
        // Nothing to abort, but files are left behind: name them, and keep naming them.
        assert.match(result.reason,/file0\.js/);assert.match(result.reason,/git reset --merge/);
        const again=await open().handle({operation:'advance',requestId:'still-dirty'}).catch(error=>error);
        assert.equal(again.code,options.mergeHook==='unstaged-killed'?'batch_git_merge_failed':'batch_main_dirty',JSON.stringify(again));
        assert.match(again.reason,/file0\.js/);assert.match(again.reason,/git checkout -- /);
        // Follow the printed steps in order.
        if(options.mergeHook==='formatted-killed')git(codeProject,['checkout','--','file0.js']);
        if(options.mergeHook==='unstaged-killed')fs.rmSync(path.join(codeProject,'file0.js'));
        else git(codeProject,['reset','-q','--merge']);
      }
      assert.equal(git(codeProject,['status','--porcelain']),'');
      // Unresolved files left by the operator (cherry-pick, stash pop) are named as such.
      const blob=spawnSync('git',['-C',codeProject,'hash-object','-w','--stdin'],{input:'x\n',encoding:'utf8'}).stdout.trim();
      assert.equal(spawnSync('git',['-C',codeProject,'update-index','--index-info'],
        {input:[1,2,3].map(stage=>`100644 ${blob} ${stage}\tunresolved.js\n`).join('')}).status,0);
      const unresolved=await open().handle({operation:'advance',requestId:'unresolved'}).catch(error=>error);
      assert.equal(unresolved.code,'batch_main_dirty',JSON.stringify(unresolved));
      assert.match(unresolved.reason,/unresolved\.js/);
      git(codeProject,['reset','-q']);
      // A retry while the operator has their own merge open must leave that merge alone.
      git(codeProject,['checkout','-q','-b','operator-side']);fs.writeFileSync(path.join(codeProject,'operator.js'),'mine\n');
      git(codeProject,['add','operator.js']);git(codeProject,['commit','-qm','operator']);git(codeProject,['checkout','-q','main']);
      git(codeProject,['merge','-q','--no-ff','--no-commit','operator-side']);
      const theirs=git(codeProject,['rev-parse','MERGE_HEAD']);
      const during=await open().handle({operation:'advance',requestId:'during-operator-merge'}).catch(error=>error);
      assert.equal(during.code,'batch_main_merge_open',JSON.stringify(during));
      assert.equal(git(codeProject,['rev-parse','-q','--verify','MERGE_HEAD']),theirs);
      git(codeProject,['merge','--abort']);git(codeProject,['branch','-q','-D','operator-side']);
      fs.rmSync(mergeHook);
      // The operator merging this very member by hand keeps their staged edit.
      const member=fs.readFileSync(path.join(specsDir,'运行日志.jsonl'),'utf8').trim().split('\n').map(JSON.parse)
        .find(row=>row.phase==='batch_merge_started').member_commit;
      git(codeProject,['merge','-q','--no-ff','--no-commit',member]);
      fs.writeFileSync(path.join(codeProject,'file0.js'),'operator edit\n');git(codeProject,['add','file0.js']);
      const own=await open().handle({operation:'advance',requestId:'during-own-member-merge'}).catch(error=>error);
      assert.equal(own.code,'batch_main_merge_open',JSON.stringify(own));
      assert.equal(git(codeProject,['rev-parse','-q','--verify','MERGE_HEAD']),member);
      assert.equal(fs.readFileSync(path.join(codeProject,'file0.js'),'utf8'),'operator edit\n');
      git(codeProject,['merge','--abort']);
      result=await open().handle({operation:'advance',requestId:'after-hook-removed'});
    }
    if(mode==='parallel-conflict'){
      assert.equal(result.code,'merge_conflict',JSON.stringify(result));assert.equal(git(codeProject,['rev-parse','HEAD']),conflictHead);
      for(const task of ['T-001','T-002'])assert(fs.existsSync(path.join(root,'.cm-worktrees',batchSegment(config.batchId),task)));
      // Kept member branches are namespaced per batch, so a later batch of the same
      // tasks does not collide with the WIP branches this one leaves behind.
      const segment=batchSegment(config.batchId);
      const heads=git(codeProject,['for-each-ref','--format=%(refname:short)','refs/heads/cm']).split('\n').filter(Boolean);
      assert.deepEqual(heads.sort(),[`cm/${segment}/work/T-001`,`cm/${segment}/work/T-002`]);
      // T-002's reviewed delivery is committed on its branch when the stop is given.
      const t2=`cm/${segment}/work/T-002`,t2tree=path.join(root,'.cm-worktrees',segment,'T-002');
      assert.equal(git(codeProject,['show',`${t2}:file1.js`]),'implemented');
      // A stop an older version logged left it uncommitted: the replay commits it.
      git(t2tree,['reset','-q','--soft','HEAD~1']);assert.throws(()=>git(codeProject,['show',`${t2}:file1.js`]));
      // status stays read-only: it reports the stop and commits nothing.
      const read=await open().handle({operation:'status',requestId:'status-after-conflict'});
      assert.equal(read.code,'merge_conflict');assert.deepEqual(read.files,result.files);assert.match(read.guidance.nextStep,/T-002/);
      // ...but names the member not proven committed, and asks for advance before any merge.
      assert.deepEqual(read.unsealed,['T-001','T-002'].map(id=>({taskKey:`${feature}/${id}`,code:'batch_seal_unverified'})));
      assert.match(read.guidance.prerequisites[0],/尚未确认提交到分支.*1\.work\/T-002.*advance 一次/);
      assert.throws(()=>git(codeProject,['show',`${t2}:file1.js`]));
      // A member that cannot be checked is named, and the conflict is still returned.
      fs.renameSync(t2tree,t2tree+'.away');
      assert.deepEqual((await open().handle({operation:'status',requestId:'status-missing'})).unsealed.map(item=>item.code),['batch_seal_unverified','batch_seal_unverified']);
      const unchecked=await open().handle({operation:'advance',requestId:'unsealed-after-conflict'});
      fs.renameSync(t2tree+'.away',t2tree);
      assert.equal(unchecked.code,'merge_conflict');assert.deepEqual(unchecked.files,result.files);
      assert.deepEqual(unchecked.unsealed.map(item=>item.taskKey),[`${feature}/T-002`]);
      assert.match(unchecked.guidance.prerequisites[0],/尚未确认提交到分支.*1\.work\/T-002（batch_member_action_unavailable）/);
      // The stop names the conflicted member's branch and worktree and the way on, then and on every later advance.
      for(const stop of [result,await open().handle({operation:'advance',requestId:'after-conflict'})]){
        assert.equal(stop.code,'merge_conflict');assert.deepEqual(stop.files,result.files);assert.equal(stop.unsealed,undefined);
        assert.equal(stop.guidance.recoveryOperation,null);assert.equal(stop.guidance.authorizationGranted,false);
        // T-001 conflicts; T-002 is ready, marked done in tasks.md and not merged: both are listed, in task order.
        assert.match(stop.guidance.nextStep,new RegExp(`T-001：git merge --no-ff cm/${segment}/work/T-001（工作树 [^）]+）；1\\.work/T-002：git merge --no-ff cm/${segment}/work/T-002`));
        assert.match(stop.guidance.nextStep,/cm-ai-batch-plan\.mjs/);assert.match(stop.guidance.summary,/主目录未改动/);
      }
      for(const name of heads)git(codeProject,['check-ref-format','--branch',name]);
      for(const task of ['T-001','T-002'])assert.throws(()=>git(codeProject,['rev-parse','--verify',`refs/heads/cm/work/${task}`]));
      // Follow the guidance: merge each listed branch in order, resolving the conflict.
      // Both reviewed deliveries reach the main checkout, T-002's included.
      const branches=[...result.guidance.nextStep.matchAll(/git merge --no-ff (\S+)（工作树/g)].map(match=>match[1]);
      assert.deepEqual(branches,[`cm/${segment}/work/T-001`,`cm/${segment}/work/T-002`]);
      for(const branch of branches){
        const merged=spawnSync('git',['-C',codeProject,'merge','--no-ff','--no-edit',branch],{encoding:'utf8'});
        if(merged.status!==0){git(codeProject,['checkout','--theirs','file0.js']);git(codeProject,['add','file0.js']);git(codeProject,['commit','--no-edit']);}
      }
      for(const file of ['file0.js','file1.js'])assert.equal(fs.readFileSync(path.join(codeProject,file),'utf8'),'implemented\n',file);
      return;
    }
    if(mode.endsWith('review-provider-retry')){
      assert.equal(result.state,'pending_review',JSON.stringify(result));assert.equal(result.code,'review_provider_failed');
      // One-member worktree groups (worktree-each) run one at a time; a two-member group develops both.
      assert.match(result.reason,/^reviewer_rate_limited: /);assert.deepEqual(calls,parallel&&!each?['T-001','T-002']:['T-001']);
      // The batch passes the member's structured class through (drivers retry on it).
      assert.equal(result.reviewFailure,'reviewer_rate_limited');
      // The frozen target a driver's timed retry_review must find unchanged.
      assert.equal(result.taskKey,`${feature}/T-001`);assert.equal(result.reviewRetryTarget.taskKey,`${feature}/T-001`);
      assert.match(result.reviewRetryTarget.batchDigest,/^[a-f0-9]{64}$/);assert.equal(typeof result.reviewInvocationId,'string');
      if(mode.endsWith('bound-review-provider-retry'))result=await boundReviewRetry(result);
      else result=await open().handle({operation:'advance',requestId:'retry-review'});
      if(result===null)return;
    }
    if(mode==='qa-resume'){
      assert.equal(result.code,'qa_decision_required');assert.deepEqual(calls,['T-001']);
      assert(fs.readFileSync(path.join(specsDir,feature,'tasks.md'),'utf8').includes('[x] T-001'));
      // A changed plan is refused; a scope that departs from tasks.md is refused before the plan digest is compared.
      const changed=structuredClone(config);changed.tasks[1].scope=['other.js'];
      assert.throws(()=>createCmAiBatch({configuration:changed,executionFor,logHome:path.join(root,'logs')}),{code:'task_scope_mismatch'});
      qaReady=true;result=await open().handle({operation:'advance',requestId:'advance-2'});
    }
    if(mode==='next-feature'){
      // The batch's feature is done and hands off to the next feature: complete, not batch_task_scope_required.
      assert.equal(result.batchComplete,true,JSON.stringify(result));assert.equal(result.nextFeature,'2.next');
      assert.match(result.task_commit,/^[a-f0-9]{40}$/);assert.match(result.guidance.nextStep,/cm-ai-batch-plan\.mjs/);
      const again=await open().handle({operation:'advance',requestId:'after-feature'});
      assert.equal(again.batchComplete,true);assert.equal(again.task_commit,result.task_commit);
      return;
    }
    assert.equal(result.code,mode==='failed-qa'?'qa_failed':'run_done',JSON.stringify(result));
    if(options.mergeChecks==='count'){
      const worktree=taskId=>path.join(root,'.cm-worktrees',batchSegment(config.batchId),taskId);
      const executedIn=fs.readFileSync(checkTrace,'utf8').trim().split('\n').map(JSON.parse);
      // Each worktree runs delivery and N5 once. Main runs two merge checks plus
      // delivery for the final serial task, whose first completion reuses its reviewed checks.
      assert.deepEqual(executedIn.reduce((counts,cwd)=>({...counts,[cwd]:(counts[cwd]??0)+1}),{}),
        {[worktree('T-001')]:2,[worktree('T-002')]:2,[codeProject]:3});
      return;
    }
    if(mode==='resources-open'){
      const {batchTaskRunId}=await import('./cm-ai-batch-run.mjs');
      const runId=batchTaskRunId(config.batchId,`${feature}/T-001`),writer=new URL('./cm-log-event.py',import.meta.url).pathname;
      const resource=(phase,data)=>{const written=spawnSync('python3',[writer,'--workflow','cm-ai','--event','resource','--phase',phase,
        '--runtime','codex','--project-root',codeProject,'--specs-dir',specsDir,'--run-id',runId,'--detail','fixture','--data-json',JSON.stringify(data)],
        {encoding:'utf8',timeout:10000,env:{...process.env,CM_WORKFLOW_LOG_HOME:path.join(root,'logs')}});assert.equal(written.status,0,written.stderr);};
      const gone=spawnSync(process.execPath,['-e','0']).pid;
      for(const id of ['qa-command-gone','qa-command-legacy'])resource('acquired',{resource_id:id,resource_kind:'qa_command',cleanup_required:true});
      resource('cleanup_failed',{resource_id:'qa-command-gone',resource_kind:'qa_command',pid:gone,process_start_time:'Mon Jan  1 00:00:00 2001'});
      resource('cleanup_failed',{resource_id:'qa-command-legacy',resource_kind:'qa_command'});
      // The batch owner throws; the batch host turns it into {outcome:'blocked',code,reason}.
      let blocked;
      await assert.rejects(open().handle({operation:'advance',requestId:'resources'}),error=>{
        blocked={outcome:'blocked',code:error.code,reason:error.reason};return error.code==='batch_resources_open';});
      assert.match(blocked.reason,/qa-command-legacy（cleanup_failed，没有记录进程身份）/);assert.doesNotMatch(blocked.reason,/qa-command-gone/);
      const rows=fs.readFileSync(path.join(specsDir,'运行日志.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
      assert.equal(rows.filter(row=>row.event==='resource'&&row.phase==='released'&&row.resource_id==='qa-command-gone'&&row.verification==='process_group_gone').length,1);
      const {classifyDriveResult}=await import('../runtime/js/notify.mjs');
      assert.equal(classifyDriveResult('cm-ai-batch',{result:blocked}),'stuck');
      return;
    }
    assert.deepEqual(calls,parallel?(mode==='parallel-retry'?['T-001','T-002','T-001','T-003']
      :options.slowFirst?['T-002','T-001','T-003']:['T-001','T-002','T-003']):mode==='failed-qa'?['T-001']:['T-001','T-002']);
    if(parallel){
      const rows=fs.readFileSync(path.join(specsDir,'运行日志.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
      const ready=rows.filter(row=>row.phase==='batch_member_ready'),handoffs=rows.filter(row=>row.phase==='batch_handoff');
      assert.equal(ready.length,2);assert.equal(handoffs.length,2);assert.deepEqual(handoffs.map(row=>row.from_key),[`${feature}/T-001`,`${feature}/T-002`],'merged in task order');
      assert(handoffs.every(row=>/^[a-f0-9]{40}$/.test(row.merge_commit)&&row.post_merge_check==='skipped'));
      // Only members developed alongside others defer their QA; a one-member group decides
      // with the fixed checkpoints and runs a triggered QA in its own worktree before merging.
      assert.equal(rows.filter(row=>row.event==='qa'&&row.reason==='parallel_member_deferred'&&row.status==='skipped').length,each?0:2);
      if(!each){
        assert.equal(rows[0].completion_protocol,'merge-before-complete-v1');
        assert.equal(ready.every(row=>row.member_state==='approved'),true);
        assert.deepEqual(rows.filter(row=>row.phase==='batch_merge_verified').map(row=>row.post_merge_check),['skipped','skipped']);
      }
      assert.deepEqual(qaCalls,mode==='worktree-each-qa'?['T-001','T-003']:['T-003']);
      if(each){
        const decision=task=>rows.find(row=>row.event==='qa'&&row.node==='N6'&&row.task===task&&['skipped','triggered'].includes(row.status));
        assert.deepEqual(assessments,['T-001','T-002','T-003']);
        if(mode==='worktree-each-qa'){
          assert.deepEqual([decision('T-001').status,decision('T-001').reason],['triggered','authentication']);
          assert.deepEqual(qaSeen[0],{task:'T-001',codeProject:path.join(root,'.cm-worktrees',batchSegment(config.batchId),'T-001'),merged:false});
        }else assert.deepEqual([decision('T-001').status,decision('T-001').reason],['skipped','no_fixed_trigger']);
        assert.deepEqual([decision('T-002').status,decision('T-002').reason],['skipped','no_fixed_trigger']);
        assert.deepEqual([decision('T-003').status,decision('T-003').reason],['triggered','feature_complete']);
        assert.equal(qaSeen.at(-1).codeProject,codeProject);
      }
      assert(fs.readFileSync(path.join(specsDir,feature,'tasks.md'),'utf8').includes('[x] T-003'));
      if(options.detachedMain){
        // Still detached: the batch never switches or creates a branch in the main checkout,
        // main is untouched and the merges sit on the detached HEAD, as serial commits did.
        assert.equal(git(codeProject,['branch','--show-current']),'');
        assert.equal(git(codeProject,['log','-1','--format=%s','refs/heads/main']),'fixture baseline');
        // The finished result names the commit holding the merges and how to keep it.
        assert.equal(result.detachedHead,git(codeProject,['rev-parse','HEAD']));
        assert.match(`${result.guidance.nextStep} ${result.guidance.prerequisites.join('；')}`,new RegExp(`detached HEAD（提交 ${result.detachedHead.slice(0,12)}）.*git switch -c`));
      }else{assert.equal(git(codeProject,['branch','--show-current']),'main');assert.equal('detachedHead' in result,false);}
      if(options.slowFirst){
        const rows=fs.readFileSync(path.join(specsDir,'运行日志.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
        const order=phase=>rows.filter(row=>row.phase===phase).map(row=>row.from_key);
        assert.deepEqual(order('batch_member_ready'),[`${feature}/T-002`,`${feature}/T-001`],'T-002 finished first');
      }
      if(each){
        // Both worker assertions ran (they would otherwise surface as unknown terminals).
        assert.deepEqual(eachSeen,['T-001','T-002','T-003']);
        // Every member worktree and branch is gone after its merge; the main checkout is clean.
        const segment=batchSegment(config.batchId);
        for(const id of ['T-001','T-002'])assert(!fs.existsSync(path.join(root,'.cm-worktrees',segment,id)),id);
        assert.equal(git(codeProject,['for-each-ref','--format=%(refname:short)','refs/heads/cm']),'');
        assert.equal(git(codeProject,['worktree','list','--porcelain']).split('\n').filter(line=>line.startsWith('worktree ')).length,1);
        assert.equal(git(codeProject,['status','--porcelain']),'');
        // One merge commit per member, in task order, then the final task's own commit.
        const subjects=git(codeProject,['log','--format=%s','-5']).split('\n');
        assert.deepEqual([subjects[0],subjects[2],subjects[4]],['T-003: final','T-002: second','T-001: first']);
        // Git names a detached target in its default message ("… into HEAD").
        for(const merge of [subjects[1],subjects[3]])assert.match(merge,options.detachedMain?/^Merge commit '[a-f0-9]{40}' into HEAD$/:/^Merge commit '[a-f0-9]{40}'$/);
      }
      if(options.learningUnion){
        const agents=fs.readFileSync(path.join(codeProject,'AGENTS.md'),'utf8');
        assert.equal(agents.match(/^## 项目教训$/gm).length,1);
        for(const id of ['T-001','T-002'])assert(agents.includes(`Member ${id} requires its own regression trace`));
        assert(!fs.existsSync(path.join(codeProject,'.git','info','attributes')));
      }
      if(mode==='parallel-existing')for(const file of ['file0.js','file1.js']){
        assert.equal(fs.readFileSync(path.join(codeProject,file),'utf8'),'implemented\n');
        assert.equal(git(codeProject,['show',`HEAD~3:${file}`]),'existing');
      }
    }
    if(mode==='learning'){
      const handoff=JSON.parse(fs.readFileSync(path.join(specsDir,'.reviews','work-T-002-a1-handoff.json'),'utf8'));
      assert(handoff.evidence.some(item=>typeof item==='string'&&item.includes('"status":"applied"')));
    }
    if(mode==='final-commit'){
      const rows=fs.readFileSync(path.join(specsDir,'运行日志.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
      const commits=rows.filter(row=>row.phase==='batch_task_committed');
      assert.deepEqual(commits.map(row=>row.from_key),[`${feature}/T-001`,`${feature}/T-002`]);
      assert(rows.indexOf(commits[0])<rows.findIndex(row=>row.phase==='batch_handoff'));
      assert.equal(result.task_commit,commits[1].task_commit);
      assert.equal(result.task_commit,git(codeProject,['rev-parse','HEAD']));
      assert.equal(git(codeProject,['show','-s','--format=%s',result.task_commit]),'T-002: second');
      assert.equal(git(codeProject,['show','-s','--format=%b',result.task_commit]),'second');
      assert.equal(git(codeProject,['show',`${result.task_commit}:file1.js`]),'implemented');
      assert.equal(git(codeProject,['status','--porcelain']),'');
      const resumedFinal=await open().handle({operation:'advance',requestId:'resume-final-commit'});
      assert.equal(resumedFinal.code,result.code);assert.equal(resumedFinal.task_commit,result.task_commit);
      assert.equal(fs.readFileSync(path.join(specsDir,'运行日志.jsonl'),'utf8').trim().split('\n')
        .map(JSON.parse).filter(row=>row.phase==='batch_task_committed').length,2);

    }
    const before=[...calls],qaBefore=[...qaCalls];
    const resumed=await open().handle({operation:'advance',requestId:'resume'});
    assert.equal(resumed.code,result.code);assert.deepEqual(calls,before);assert.deepEqual(qaCalls,qaBefore);
    if(mode==='final-commit'){
      const rows=fs.readFileSync(path.join(specsDir,'运行日志.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
      const commit=rows.find(row=>row.phase==='batch_task_committed');
      assert.equal(rows.find(row=>row.phase==='batch_handoff').task_commit,commit.task_commit);
      assert.equal(git(codeProject,['status','--porcelain']),'');
    }
    if(mode==='executor'){
      assert.deepEqual(qaCalls,['T-002']);
      const reports=fs.readdirSync(path.join(specsDir,'.reviews')).filter(name=>name.endsWith('-execution.md'));
      assert.equal(reports.length,1);assert(fs.readFileSync(path.join(specsDir,'.reviews',reports[0]),'utf8').includes('host check exited 0'));
    }
    if(mode==='policy'){
      assert.deepEqual(assessments,['T-001','T-002']);assert.deepEqual(qaCalls,['T-002']);
      const log=fs.readFileSync(path.join(specsDir,'运行日志.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
      assert(log.some(row=>row.event==='qa'&&row.task==='T-001'&&row.reason==='merged_to_feature_qa'));
      assert.equal(log.filter(row=>row.event==='decision'&&row.phase==='qa_merge'&&row.task==='T-001').length,1);
      assert(log.some(row=>row.event==='qa'&&row.task==='T-002'&&row.reason==='feature_complete'));
    }
  }finally{fs.rmSync(root,{recursive:true,force:true});}
}
