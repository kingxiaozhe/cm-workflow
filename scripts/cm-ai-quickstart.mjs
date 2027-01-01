#!/usr/bin/env node
// One command for the default single-task path (one code root, specs outside it,
// the current session writes the code, control policy v2): it writes the run
// files a session used to hand-write, freezes the task baseline through the real
// driver, and leaves answer skeletons that the driver rejects until filled in.
// It composes the existing entry points and validators; it approves nothing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readControlPolicy} from '../runtime/js/cm-ai/control-policy.mjs';
import {createHostCheck} from '../runtime/js/cm-ai/host-check.mjs';
import {validateHostWorkflowConfiguration} from '../runtime/js/cm-ai/host-workflow-capabilities.mjs';
import {QA_ENVIRONMENT_SCOPES,isQaEnvironmentCarrier} from '../runtime/js/cm-ai/qa-environment.mjs';
import {LIVE_ANSWER_WAIT_MS,QA_DEFAULT_ANSWER_WINDOW_MS} from '../runtime/js/cm-ai/live-evidence.mjs';
import {captureSpecificationMaterial} from '../runtime/js/cm-ai/specification-material.mjs';
import {isEntry} from '../runtime/js/is-entry.mjs';
import {predictedQaCases} from './cm-ai-drive.mjs';
import {assertCreatableRunId,validateRunDefinition} from './cm-ai-run.mjs';
import {startCheck} from './cm-start-check.mjs';

const SCRIPTS=path.dirname(fileURLToPath(import.meta.url));
const USAGE=`用法: cm-ai-quickstart.mjs --specs-dir <规格目录> --code-project <代码根> --run-dir <本次运行的私有目录>
         --runtime <codex|claude> --qa <disabled|run|external> --check '<id>=<JSON argv>' [--check …]
         (--review-model <完整模型 id> | --external-provider <与 --runtime 相同> [--external-models-config <文件>])
         [--task T-xxx] [--feature N.slug] [--scope a,b] [--requirements c,d] [--run-id ID] [--repository-id ID]
         [--host-context <当前会话 ID>] [--verification <precheck|auto|disabled>] [--check-timeout-ms N]
         [--qa-environment '<JSON>'] [--case-check '<用例编号>=<检查 id>' …] [--workflow-config <文件>]

适用：规格已批准、单代码根、规格目录在代码根之外、由当前会话写代码的单个任务。
做的事：生成 run.json、POLICY.json、workflow.json、review.json、PLAN.json，用真实驾驶员冻结改动前的基线，
再写好待填的答案骨架。不批准规格，不写代码，不替你下结论。

--run-dir        放在代码根和规格目录之外；已有 PLAN.json 时拒绝，不覆盖旧运行。
--runtime        当前真实宿主，由你如实填写，不能让模型输出来选。
--host-context   省略时读环境变量 CLAUDE_CODE_SESSION_ID；都没有就停下，不编造。
--check          任务检查的真实命令，例：--check 'tests=["node","--test"]'。
--verification   省略为 precheck：审查前逐条回答任务要求，证据交给独立审查。
--qa disabled    不执行 QA。功能的最后一个任务必触发 QA，运行会停在 qa_triggered 等人处理。
--qa run         执行 QA，须给 --qa-environment，例：'{"kind":"library","carrier":"none","target":"node --test","scope":"local"}'。
                 QA 命令取自 --check，命令相同且已通过时不重跑。
                 这次 QA 可能会问 logic 用例时，自动开通会话应答（qa_logic），每条用例的应答时限设为 15 分钟。
--case-check     写明哪条检查能证明哪条 logic 用例，例：--case-check 'TC-001=tests'；可重复，多对多都行。
                 只用于 --qa run 且不自备配置时。没写明的用例答 SUPPORTED 也只判 BLOCKED；写明后答 SUPPORTED
                 且对应检查全部通过才判 PASS。预期结果带 [需确认] 的用例必然 BLOCKED，要先改规格。
--qa external    QA 由运行之外负责：触发时只记为按策略跳过，这不是 QA 通过。
--workflow-config 自备完整的工作流配置时用它，不再生成（此时不用 --qa-environment）；documentationPaths 须为空；
                 这次 QA 可能会问 logic 用例时，qa.timeoutMs 不能小于 900000，
                 对应关系写在它的 qa.commands[].caseIds 里，不用 --case-check。
不在覆盖范围：多代码根、规格在代码根内、bootstrap 任务、批次、需要逐例走查的 browser 用例、
要同步文档的任务（documentationPaths 非空）。这些照 js-host.md 手写。`;

class Stop extends Error{constructor(message,code=1){super(message);this.exitCode=code;}}
const stop=(message,code)=>{throw new Stop(message,code);};
const FLAGS=['specs-dir','code-project','run-dir','runtime','qa','review-model','external-provider','external-models-config','task','feature',
  'scope','requirements','run-id','repository-id','host-context','verification','check-timeout-ms','qa-environment','workflow-config'];
function parse(argv){
  if(argv.includes('--help')||argv.includes('-h'))stop(USAGE,0);
  const options={check:[],'case-check':[]};
  for(let i=0;i<argv.length;i+=2){
    const name=argv[i]?.replace(/^--/,''),value=argv[i+1];
    if(!argv[i]?.startsWith('--')||value===undefined||(!Array.isArray(options[name])&&!FLAGS.includes(name)))stop(`无法识别的参数：${argv[i]}\n${USAGE}`,2);
    if(Array.isArray(options[name]))options[name].push(value);
    else if(Object.hasOwn(options,name))stop(`参数重复：--${name}`,2);
    else options[name]=value;
  }
  for(const name of ['specs-dir','code-project','run-dir','runtime','qa'])if(!options[name])stop(`缺少 --${name}\n${USAGE}`,2);
  if(!options.check.length)stop(`至少给一条 --check\n${USAGE}`,2);
  if(Boolean(options['review-model'])===Boolean(options['external-provider']))stop('--review-model 与 --external-provider 必须且只能给一个',2);
  if(options['external-models-config']&&!options['external-provider'])stop('--external-models-config 只能与 --external-provider 同用',2);
  if(options['external-provider']&&options['external-provider']!==options.runtime)stop('--external-provider 要与 --runtime 相同：外部模型运行由同一个运行时审查',2);
  if(options['workflow-config']&&options['qa-environment'])stop('--workflow-config 与 --qa-environment 只能给一个',2);
  if(options.qa==='run'&&!options['workflow-config']&&!options['qa-environment'])stop('--qa run 需要 --qa-environment（或自备 --workflow-config）',2);
  if(options.qa!=='run'&&options['qa-environment'])stop('--qa-environment 只在 --qa run 时有意义',2);
  if(options['case-check'].length&&options.qa!=='run')stop('--case-check 只在 --qa run 时有意义',2);
  if(options['case-check'].length&&options['workflow-config'])stop('--case-check 不能与 --workflow-config 同用：对应关系直接写在自备配置的 qa.commands[].caseIds 里',2);
  const limit=options['check-timeout-ms'];
  if(limit!==undefined&&!(/^[1-9]\d*$/.test(limit)&&Number(limit)<=3600000))stop('--check-timeout-ms 要是 1 到 3600000 的整数毫秒',2);
  return options;
}
function checks(values){
  return values.map(value=>{
    const at=value.indexOf('=');let command;
    try{command=JSON.parse(value.slice(at+1));}catch{command=null;}
    if(at<1||!Array.isArray(command)||!command.length||command.some(part=>typeof part!=='string'||part===''))
      stop(`--check 写成 '<id>=<JSON argv>'，例：--check 'tests=["node","--test"]'；收到：${value}`,2);
    return {id:value.slice(0,at),command};
  });
}
// Which check proves which case is the user's statement; here only its form and the check id are settled.
function caseChecks(values,planChecks){
  const pairs=values.map(value=>{
    const at=value.indexOf('='),caseId=value.slice(0,at),check=value.slice(at+1);
    if(at<1||!check)stop(`--case-check 写成 '<用例编号>=<检查 id>'，例：--case-check 'TC-001=tests'；收到：${value}`,2);
    if(!planChecks.some(item=>item.id===check))stop(`--case-check ${value}：没有 id 为 ${check} 的 --check；可用的检查 id：${planChecks.map(item=>item.id).join('、')}`,2);
    return {caseId,check};
  });
  const repeated=values.find((value,index)=>values.indexOf(value)!==index);
  if(repeated)stop(`--case-check 重复：${repeated}`,2);
  return pairs;
}
const inside=(parent,child)=>{const relative=path.relative(parent,child);return relative===''||(!relative.startsWith('..')&&!path.isAbsolute(relative));};
function run(script,args,{env=process.env,timeout}={}){
  const result=spawnSync(process.execPath,[path.join(SCRIPTS,script),...args],{env,encoding:'utf8',timeout,maxBuffer:16*1024*1024});
  if(result.error)stop(`${script} 没能运行：${result.error.message}`);
  return result;
}
const save=(file,value)=>fs.writeFileSync(file,JSON.stringify(value,null,1)+'\n',{mode:0o600});
// Printed commands are copied into a shell as they stand.
const quote=value=>/^[A-Za-z0-9_\/.:@%+=,-]+$/.test(value)?value:`'${value.replaceAll("'","'\\''")}'`;
const shown=file=>{const home=path.join(os.homedir(),'.claude','scripts')+path.sep;return file.startsWith(home)?`~/.claude/scripts/${file.slice(home.length)}`:quote(file);};

// Placeholders the validators refuse, so an unfilled skeleton can never pass as an answer.
// requirements only appears where the host reads it as the answer: verification "auto",
// or a frozen acceptance contract with the gate otherwise off. Under "precheck" the live
// answer is what counts, and elsewhere the host tolerates a malformed report, so a
// placeholder there would pass unnoticed.
function developSkeleton(obligations,enforced){
  const requirements=obligations.length
    ?obligations.map(({id,requirement,evidenceType,environment,run:tag})=>({id,requirement,evidenceType,environment,run:tag,satisfied:null,evidence:''}))
    :[{requirement:'<逐条写任务描述与验证要求，一条一项>',satisfied:null,evidence:'',run:null}];
  return {status:'succeeded',edits:'disk',value:{outcome:'<implemented|blocked>',reason:null,
    application:{status:'<applied|no_relevant_lesson>',note:null},
    retrospective:{status:'<no_new_lesson|lesson_candidate|writeback_pending>',candidates:[],reason:null},
    ...(enforced?{requirements}:{})}};
}
function inspectSkeleton(closeout){
  const status='<checked|issues|unverified|out_of_scope|not_applicable>';
  return {status:'<completed|blocked>',reason:'<一句话，不超过 200 字>',...(closeout?{closeout:{version:1,
    items:['code','runtime','documentation','rules','memory','residue'].map(area=>({area,status,evidence:[],detail:'<一句话>'}))}}:{})};
}

// What the session does next, as commands it can copy. Kept apart from the work above so
// each branch (runtime, verification mode, mandatory acceptance, QA) can be checked on its own.
export function nextSteps({definition,runDir,policy,obligations,reported,runtime,logicCases=[]}){
  const file=name=>path.join(runDir,name),precheck=policy.verification==='precheck';
  const drive=shown(path.join(SCRIPTS,'cm-ai-drive.mjs')),watch=shown(path.join(SCRIPTS,'cm-drive-watch.mjs')),planFile=quote(file('PLAN.json'));
  const live=precheck||logicCases.length>0;
  const reply=result=>`{"type":"host_result","sessionId":"<抄请求>","callId":"<抄请求>","requestDigest":"<抄请求>","result":${result}}`;
  const ids=cases=>cases.map(item=>item.id).join('、');
  const unconfirmed=logicCases.filter(item=>item.unconfirmed),unmapped=logicCases.filter(item=>!item.unconfirmed&&!item.mapped);
  const item=obligations.length?'{"id":"…","requirement":"…","evidenceType":"…","environment":"…","run":null,"satisfied":true,"evidence":"…"}'
    :'{"requirement":"…","satisfied":true,"evidence":"…"}';
  return [`运行 ${definition.identity.runId}（${definition.feature} ${definition.identity.taskId}）已建好，改动前的基线已冻结。`,
    'run.json、POLICY.json、workflow.json、review.json 从现在起不能再改（改了会报 fingerprint_mismatch）。',
    `运行目录：${runDir}`,'',
    '接下来按顺序做：',
    `1. 只改范围内的文件并自测：${definition.scope.join('、')}`,
    `2. 填 ${file('answers/develop.json')}：outcome、application.status、retrospective.status 的尖括号换成其中一个取值，留着尖括号驾驶员会退出 2。`,
    ...(!reported?[]:obligations.length
      ?['   requirements 是已批准的必验条款：条目和 id、requirement、evidenceType、environment、run 不要改，逐条把 satisfied 写成 true/false、evidence 写实际证据。',
        '   漏填一条，运行会停在 blocked/verification_precheck_failed，要用户处理。']
      :['   requirements 逐条写任务描述与验证要求：satisfied 写 true/false，evidence 写实际证据，run 保持 null；宿主据此自动作答验证闸门。',
        '   漏填或留着占位，运行会停在 blocked/verification_precheck_failed，要用户处理。']),
    `3. 填 ${file('answers/documentation-inspect.json')}：status 与六项核对各选一个取值，没核对过的项如实写 unverified；checked 和 issues 至少给一条 evidence。`,
    ...(policy.qa==='run'?[`4. 核对 QA 清单来源无误后，把 ${file('answers/qa-assess.json')} 的 confirmed 改成 true。`]:[]),
    `${policy.qa==='run'?5:4}. 送审（单独一条命令）：node ${drive} --plan ${planFile} advance`,
    ...(live?[...(runtime==='claude'
        ?[`   放后台启动，并用 Monitor 运行：node ${watch} --output <后台任务的输出文件> --plan ${planFile}`,
          '   两边的 --plan 用同一个绝对路径。它打印 live_evidence_request 行时：']
        :['   在前台运行并读它的 stderr。出现 [drive] live_evidence_request: <请求文件> 时：'])]:[]),
    ...(precheck?[
      `   ${logicCases.length?'kind 是 verification_precheck：':''}读该请求文件，逐条核对${obligations.length?'其中 payload.acceptanceContract.obligations 的每一条必验条款（id、requirement、evidenceType、environment、run 照抄，一条不能少）':'任务描述与验证要求'}，在同目录先写临时文件再改名为同名 .result.json：`,
      `   ${reply(`{"items":[${item}]}`)}`]:[]),
    ...(logicCases.length?[
      `   kind 是 qa_logic（这次 QA 可能会问 ${ids(logicCases)}）：读该请求文件，实际核对 payload.case 这一条用例，${LIVE_ANSWER_WAIT_MS/60000} 分钟内在同目录先写临时文件再改名为同名 .result.json（一条用例一次请求）：`,
      `   ${reply('{"verdict":"<SUPPORTED|CONTRADICTED|INSUFFICIENT_EVIDENCE>","evidence":["<实际证据，至少一条>"]}')}`,
      ...(unmapped.length?[`   注意：${ids(unmapped)} 没有对应的 QA 命令，答 SUPPORTED 也只会判 BLOCKED。要能判 PASS，得换新的 --run-dir 和 --run-id 重建，用 --case-check '<用例编号>=<检查 id>' 写明哪条检查能证明它（自备 --workflow-config 时写在 qa.commands 的 caseIds 里）。`]:[]),
      ...(unconfirmed.length?[`   注意：${ids(unconfirmed)} 的预期结果还带 [需确认]，怎么答都必然判 BLOCKED。要先改规格：确认预期、去掉 [需确认] 并重新批准，再重建运行。`]:[])]:[]),
    '之后按驾驶员最后一行「[drive] 下一步：」行动。首轮审查要求修改时，改完写 answers/develop-a2.json 再 advance：结构同 develop.json，',
    '并在 value.reviewResponses 里逐条回应 r1 的 P0–P2（格式见 skills/cm-ai/references/js-host.md「单步驾驶员」）。',
    ...(policy.qa==='disabled'?['注意：本运行不执行 QA；若这是功能的最后一个任务，会停在 qa_triggered，需要用户决定。']:[]),''].join('\n');
}

export function quickstart(argv,{env=process.env,output=process.stdout}={}){
  const options=parse(argv),real=name=>{
    try{return fs.realpathSync(options[name]);}catch{return stop(`--${name} 不存在：${options[name]}`,2);}
  };
  const specsDir=real('specs-dir'),codeProject=real('code-project');
  const hostContext=options['host-context']??env.CLAUDE_CODE_SESSION_ID;
  if(!hostContext)stop('拿不到当前会话 ID：用 --host-context 给出真实会话 ID（Claude Code 里是环境变量 CLAUDE_CODE_SESSION_ID）。不要编造。',2);
  const created=fs.mkdirSync(options['run-dir'],{recursive:true,mode:0o700});
  const runDir=real('run-dir'),file=name=>path.join(runDir,name);
  for(const [label,root] of [['代码根',codeProject],['规格目录',specsDir]])if(inside(root,runDir)||inside(runDir,root)){
    // Leave nothing behind in the project: remove only the directories this call just made.
    if(created)fs.rmSync(created,{recursive:true});
    stop(`--run-dir 要放在${label}之外，也不能包住它：${runDir}`,2);
  }
  if(fs.existsSync(file('PLAN.json')))stop(`${file('PLAN.json')} 已存在：这个目录已经有一个运行（或一次没建成的现场），不覆盖。接着用它，或换一个 --run-dir 和 --run-id。`,2);

  // 1. Run definition: the documented generator, not a hand-written copy.
  const pass=name=>options[name]===undefined?[]:[`--${name}`,options[name]];
  const admitted=run('cm-ai-admission.mjs',['--specs-dir',specsDir,'--code-project',codeProject,'--print-run-definition',
    ...['task','feature','scope','requirements','run-id','repository-id'].flatMap(pass)],{env,timeout:60000});
  let definition=null;
  try{definition=JSON.parse(admitted.stdout);}catch{}
  if(admitted.status!==0||!definition?.identity||!definition.scope){
    const state=definition?.state?`准入结果是 ${definition.state}。`:'';
    stop(`没能生成运行定义。${state}${definition?.state==='awaiting_spec_approval'?'规格还没批准：先按 cm-ai 入口流程取得用户明确批准，本脚本不代批。':''}\n${(admitted.stderr||admitted.stdout).trim().slice(0,2000)}`);
  }
  try{validateRunDefinition(definition);assertCreatableRunId(definition.identity);}
  catch(error){stop(`运行定义不能用来建运行：${error.code??error.message}。runId 要 8–128 位（字母、数字、._-），用 --run-id 指定；repositoryId 不合法时用 --repository-id。`);}

  // The default runId is the same for every attempt at a task, so an earlier run is the common case here.
  const store=path.join(specsDir,'.reviews','.execution',definition.identity.runId);
  if(fs.existsSync(store))stop(`运行 ${definition.identity.runId} 已有存档（${store}），这个任务建过运行，本次什么都没建。`
    +'接着做：回到建它的运行目录，用那里的 PLAN.json。重开：代码根没有旧运行留下的未审改动时，可换一个 --run-id 重跑本命令；'
    +'有的话宿主会拒绝并列出出路，按 skills/cm-ai/references/js-host-recovery.md 处理。',2);
  let material;
  try{material=captureSpecificationMaterial({specsRoot:specsDir,feature:definition.feature,taskId:definition.identity.taskId});}
  catch(error){stop(`读不出该任务的已批准规格材料：${error.code??error.message}`);}

  // 2. Policy, checks and workflow, checked by the validators the host itself uses.
  const policy={version:2,development:'conversation',bootstrap:'disabled',qa:options.qa,qaFix:'disabled',verification:options.verification??'precheck'};
  const planChecks=checks(options.check);
  const pairs=caseChecks(options['case-check'],planChecks);
  let workflow;
  try{
    readControlPolicy(policy);
    createHostCheck({cwd:codeProject,commands:planChecks});
    if(options['workflow-config'])workflow=JSON.parse(fs.readFileSync(options['workflow-config'],'utf8'));
    else{
      const environment=options.qa==='run'?JSON.parse(options['qa-environment']):null;
      if(environment&&!(Object.keys(environment).sort().join()==='carrier,kind,scope,target'&&typeof environment.target==='string'&&environment.target
        &&QA_ENVIRONMENT_SCOPES.includes(environment.scope)&&isQaEnvironmentCarrier(environment.kind,environment.carrier)))
        stop('--qa-environment 要恰好四项 kind、carrier、target、scope，且 kind 与 carrier 配套（如 library/none、web/browser、app/ios-simulator）、scope 为 local 或 test',2);
      workflow={qa:environment?{commands:planChecks.map(({id,command})=>({id,command,caseIds:[],reuseCheck:id})),environment}:null,
        documentationPaths:[],applicableAgentFiles:[]};
    }
    validateHostWorkflowConfiguration(workflow);
  }catch(error){if(error instanceof Stop)throw error;stop(`策略、检查命令或工作流配置不合法：${error.code??error.message}`,2);}
  if(workflow.documentationPaths.length)stop('工作流配置的 documentationPaths 非空：这类任务还要 documentation-sync.json，不在本脚本覆盖范围，照 js-host.md 手写。',2);
  // The driver's own prediction decides, so the plan opens the channel exactly when advance would ask for it.
  let logicCases=[];
  if(options.qa==='run'&&workflow.qa){
    try{logicCases=predictedQaCases(definition,workflow.qa).filter(item=>item.kind==='logic');}
    catch(error){stop(`预测这次 QA 要问什么时出错，运行没有建：${error.code??error.message}。查两处：工作流配置的 qa 一节（或 --qa-environment），`
      +`和规格目录的 ${path.join(specsDir,definition.feature,'test-cases.json')}。`,2);}
  }
  // The executor's own rule: such a case is BLOCKED whatever is mapped or answered.
  logicCases=logicCases.map(({id,expected})=>({id,unconfirmed:expected.some(value=>value.includes('[需确认]'))}));
  // Checked before caseIds is filled: the executor only says qa_command_mapping_invalid, not which pair is wrong.
  for(const {caseId,check} of pairs){
    const asked=logicCases.find(item=>item.id===caseId);
    if(!asked)stop(`--case-check ${caseId}=${check}：${caseId} 不是这次 QA 要问的 logic 用例，运行没有建。可用的用例编号：`
      +`${logicCases.filter(item=>!item.unconfirmed).map(item=>item.id).join('、')||'无'}`,2);
    if(asked.unconfirmed)stop(`--case-check ${caseId}=${check}：${caseId} 的预期结果还带 [需确认]，写了对应关系也必然判 BLOCKED，运行没有建。要先改规格：确认预期、去掉 [需确认] 并重新批准。`,2);
    workflow.qa.commands.find(command=>command.id===check).caseIds.push(caseId);
  }
  for(const item of logicCases)item.mapped=workflow.qa.commands.some(command=>command.caseIds.includes(item.id));
  // workflow.json is frozen with the run, so a window that closes before the session's wait ends is settled now.
  if(logicCases.length&&!options['workflow-config'])workflow.qa.timeoutMs=LIVE_ANSWER_WAIT_MS;
  if(logicCases.length&&(workflow.qa.timeoutMs??QA_DEFAULT_ANSWER_WINDOW_MS)<LIVE_ANSWER_WAIT_MS)
    stop(`--workflow-config 的 qa.timeoutMs ${workflow.qa.timeoutMs===undefined?`没填（按 ${QA_DEFAULT_ANSWER_WINDOW_MS} 算）`:`是 ${workflow.qa.timeoutMs}`}，`
      +`小于会话应答用例 ${logicCases.map(item=>item.id).join('、')} 的等待 ${LIVE_ANSWER_WAIT_MS} 毫秒：没答完就会判 BLOCKED，建好后又不能改。`
      +`运行没有建。把它改成 ${LIVE_ANSWER_WAIT_MS} 到 3600000 之间的值，再重跑本命令。`,2);
  save(file('run.json'),definition);save(file('POLICY.json'),policy);save(file('workflow.json'),workflow);

  // 3. Reviewer preflight: its stdout is the review configuration, kept byte for byte.
  const external=options['external-provider'];
  const preflight=run('cm-ai-host.mjs',['preflight','--config',file('run.json'),...(external
    ?['--external-provider',external,...(options['external-models-config']?['--external-models-config',path.resolve(options['external-models-config'])]:[])]
    :['--review-model',options['review-model'],'--runtime',options.runtime])],{env,timeout:300000});
  if(preflight.status!==0)stop(`审查方预检没过，运行没有建。原因：\n${(preflight.stderr||preflight.stdout).trim().slice(0,3000)}\n`
    +'按 skills/cm-ai/references/js-host-recovery.md「审查配置诊断失败」处理后重跑本命令。不要手改预检结果。');
  fs.writeFileSync(file('review.json'),preflight.stdout,{mode:0o600});

  // 4. Plan, start check, then the real driver freezes the baseline.
  const precheck=policy.verification==='precheck';
  const liveKinds=[...(precheck?['verification_precheck']:[]),...(logicCases.length?['qa_logic']:[])];
  const plan={config:'run.json',controlConfig:'POLICY.json',mode:'create',hostContext,runtime:options.runtime,
    permissions:['--review-config','review.json','--workflow-config','workflow.json',
      ...(external?['--external-models',...(options['external-models-config']?['--external-models-config',path.resolve(options['external-models-config'])]:[])]:[])],
    answers:'answers',checks:planChecks,
    ...(options['check-timeout-ms']?{checkTimeoutMs:Number(options['check-timeout-ms'])}:{}),
    ...(liveKinds.length?{liveEvidence:{directory:'exchange',kinds:liveKinds}}:{})};
  fs.mkdirSync(file('answers'),{recursive:true,mode:0o700});
  save(file('PLAN.json'),plan);
  // The answers do not exist yet on purpose: they are written below, after the baseline.
  // No run exists yet: without the plan the same command can simply be run again.
  const refuse=(message,code)=>{fs.rmSync(file('PLAN.json'));stop(message,code);};
  let findings;
  try{findings=startCheck(file('PLAN.json')).filter(item=>item.code!=='answers_missing');}
  catch(error){refuse(`启动前体检没法给结论，运行没有建：${error.message}`);}
  for(const item of findings)output.write(`[${item.level}] ${item.code}: ${item.message}\n`);
  if(findings.some(item=>item.level==='error'))refuse('启动前体检有 error，运行没有建。改掉后重跑本命令。');
  const frozen=run('cm-ai-drive.mjs',['--plan',file('PLAN.json'),'status'],{env,timeout:300000});
  if(frozen.status!==0){
    const reason=`\n${frozen.stderr.trim().slice(-3000)}`,code=frozen.status??1;
    // Without a store the host refused before creating anything: same as a failed start check.
    if(!fs.existsSync(store))refuse(`驾驶员拒绝建运行（退出码 ${code}），运行没有建。按下面的原因改掉后重跑本命令：${reason}`,code);
    // The store did not exist before this call, so this very plan created it: resume is how to look at it.
    fs.writeFileSync(file('PLAN.json'),JSON.stringify({...plan,mode:'resume'},null,1)+'\n');
    stop(`驾驶员建了运行存档但没能冻结基线（退出码 ${code}）。${file('PLAN.json')} 已改成 resume 留作现场：用它跑 status 核对运行状态，不要重跑本命令。原因：${reason}`,code);
  }
  // Resume reads the frozen model snapshot; naming the file again is refused.
  const at=plan.permissions.indexOf('--external-models-config');
  if(at!==-1)plan.permissions.splice(at,2);
  fs.writeFileSync(file('PLAN.json'),JSON.stringify({...plan,mode:'resume'},null,1)+'\n');

  // 5. Skeletons, after the baseline so they are never part of it.
  const obligations=material.acceptanceContract?.obligations??[];
  const reported=policy.verification==='auto'||(obligations.length>0&&policy.verification==='disabled');
  save(file('answers/develop.json'),developSkeleton(obligations,reported));
  save(file('answers/documentation-inspect.json'),inspectSkeleton(workflow.knowledgeCloseout!==false));
  if(policy.qa==='run')save(file('answers/qa-assess.json'),{confirmed:null});

  output.write(nextSteps({definition,runDir,policy,obligations,reported,runtime:options.runtime,logicCases}));
  return 0;
}

if(isEntry(import.meta.url)){
  try{process.exitCode=quickstart(process.argv.slice(2));}
  catch(error){
    if(!(error instanceof Stop))throw error;
    (error.exitCode===0?process.stdout:process.stderr).write(error.message+'\n');process.exitCode=error.exitCode;
  }
}
