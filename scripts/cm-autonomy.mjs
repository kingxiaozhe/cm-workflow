#!/usr/bin/env node
// Standing "run to the end" authorization (runtime/js/autonomy.mjs).
//   show (default)                         read-only
//   on --response TEXT                     record the person's own words; nothing else grants it
//   off                                    keep the record as autonomy.off.json
//   notify --kind fatal|finished --project PATH --reason TEXT [--session NAME]
//                                          page at once (never rate limited): a fatal stop, or everything finished
//   check-proposal --specs-dir PATH --proposal FILE
//                                          before any decision: may the standing authorization approve it? (exit 1: no)
//   reopen --project PATH --task N.feature/T-xxx
//                                          take one automatic reopen of the task (exit 1 at the limit: a fatal stop)
//   park --project PATH --specs-dir PATH --task N.feature/T-xxx --reason TEXT [--session NAME]
//                                          a stop only this task needs the person for: shelve its edits (git stash),
//                                          record and page the question, list the tasks that may run meanwhile
//                                          (exit 1: cannot park, stop as before)
//   next --project PATH --specs-dir PATH --feature N.feature
//                                          read-only: which open tasks may run while tasks of the feature are parked
//   unpark --project PATH --task N.feature/T-xxx
//                                          after the person answered: may the task be reopened over the later work?
import fs from 'node:fs';
import path from 'node:path';
import {readAutonomy,writeAutonomy,clearAutonomy,autonomyHome,takeReopen,readReopens,standingProposalProblem,AUTO_REOPEN_LIMIT,
  parkTask,unparkTask,readParked,continuableTasks} from '../runtime/js/autonomy.mjs';
import {notify} from '../runtime/js/notify.mjs';
import {createHash} from 'node:crypto';

const usage='usage: cm-autonomy.mjs [show] | on --response TEXT | off | notify --kind fatal|finished --project PATH --reason TEXT [--session NAME]'
  +' | check-proposal --specs-dir PATH --proposal FILE | reopen --project PATH --task N.feature/T-xxx'
  +' | park --project PATH --specs-dir PATH --task N.feature/T-xxx --reason TEXT [--session NAME]'
  +' | next --project PATH --specs-dir PATH --feature N.feature | unpark --project PATH --task N.feature/T-xxx';

function parse(argv){
  const [command='show',...rest]=argv,options={};
  for(let index=0;index<rest.length;index++){
    const key={'--response':'response','--kind':'kind','--project':'project','--reason':'reason','--session':'session',
      '--specs-dir':'specsDir','--proposal':'proposal','--task':'task','--feature':'feature'}[rest[index]];
    if(!key||index+1>=rest.length||Object.hasOwn(options,key))throw new Error('invalid arguments');
    options[key]=rest[++index];
  }
  const allowed={show:[],off:[],on:['response'],notify:['kind','project','reason','session'],
    'check-proposal':['specsDir','proposal'],reopen:['project','task'],park:['project','specsDir','task','reason','session'],
    next:['project','specsDir','feature'],unpark:['project','task']}[command];
  if(!allowed||Object.keys(options).some(key=>!allowed.includes(key)))throw new Error('invalid arguments');
  if(command==='on'&&!options.response?.trim())throw new Error('on needs --response with the person\'s own words');
  if(command==='notify'&&(!['fatal','finished'].includes(options.kind)||!options.project||!options.reason?.trim()))
    throw new Error('notify needs --kind fatal|finished, --project and --reason');
  if(command==='check-proposal'&&(!options.specsDir||!options.proposal))throw new Error('check-proposal needs --specs-dir and --proposal');
  if(command==='reopen'&&(!options.project||!options.task))throw new Error('reopen needs --project and --task');
  if(command==='park'&&(!options.project||!options.specsDir||!options.task||!options.reason?.trim()))
    throw new Error('park needs --project, --specs-dir, --task and --reason');
  if(command==='next'&&(!options.project||!options.specsDir||!options.feature))throw new Error('next needs --project, --specs-dir and --feature');
  if(command==='unpark'&&(!options.project||!options.task))throw new Error('unpark needs --project and --task');
  return {command,...options};
}

const readReopensSafe=env=>{try{return readReopens(env);}catch{return {};}};
const readParkedSafe=env=>{try{return readParked(env);}catch{return {items:[],unreadable:1};}};
const realPath=value=>{try{return fs.realpathSync(path.resolve(value));}catch{return path.resolve(value);}};
// One line the session acts on: the tasks that may run now, or that nothing may.
// Parked records that cannot be read stop the list: an unknown parked task could share a file.
function nextLines(env,project,specsDir,feature){
  const parked=readParkedSafe(env);
  if(parked.unreadable)return {lines:`有 ${parked.unreadable} 条搁置记录读不出来：不能判断哪些任务可以先做，停下向用户说明。\n`,any:false};
  const mine=parked.items.filter(item=>item.project===realPath(project)&&item.task.startsWith(`${feature}/`));
  const {continuable,skipped}=continuableTasks({specsDir:realPath(specsDir),feature,parked:mine.map(item=>item.task.split('/')[1])});
  const waiting=mine.map(item=>`等用户回答：${item.task}：${item.reason}\n`).join('');
  const held=skipped.filter(item=>item.why!=='已搁置，等用户回答').map(item=>`暂不能做：${item.id}（${item.why}）\n`).join('');
  return {any:continuable.length>0,lines:(continuable.length
    ?`可先做：${continuable.map(item=>item.id).join('、')}（一次一个：用 cm-ai-admission.mjs --print-run-definition --task <任务> 生成运行定义；每做完一个再运行 next）\n`
    :`没有可先做的任务：发一条 notify --kind fatal 说明还有几个问题等回答，然后停下，把下面等回答的问题一次列给用户。\n`)+waiting+held};
}

export function main(argv=process.argv.slice(2),{env=process.env,stdout=process.stdout,stderr=process.stderr}={}){
  let input;
  try{input=parse(argv);}catch(error){stderr.write(`${usage}\nERROR: ${error.message}\n`);return 2;}
  if(input.command==='on'){
    const value=writeAutonomy(input.response,{env});
    stdout.write(`常设授权已开启：一路执行到底，只在致命问题时停下并立即提醒。\n用户原话：${value.response}\n时间：${value.at}\n`);
    return 0;
  }
  if(input.command==='off'){
    stdout.write(clearAutonomy({env})?'常设授权已关闭（记录改名为 autonomy.off.json 保留）。\n':'常设授权本来就没开。\n');
    return 0;
  }
  if(input.command==='notify'){
    const fatal=input.kind==='fatal',project=path.resolve(input.project),reason=input.reason.trim();
    const key=`autonomy|${input.kind}|${project}|${createHash('sha256').update(reason).digest('hex').slice(0,16)}`;
    const result=notify({key,event:fatal?'stuck':'done',workflow:'cm-ai',project,session:input.session,
      code:fatal?'autonomy_fatal_stop':'autonomy_finished',nextAction:reason,
      action:fatal?`致命问题，已停下：${reason}`:`已全部完成：${reason}`},{env,urgent:true});
    // Handed to the channel is not delivered: the channel's own failures go to notify.log.
    if(result.sent){stdout.write('已交给提醒渠道发送（是否送达看手机；发送失败记在 notify.log）。\n');return 0;}
    if(result.reason==='duplicate'){stdout.write('6 小时内已发过同一条提醒，这次不重复发。\n');return 0;}
    stdout.write(`没有发出提醒（${result.reason}）：请直接在会话里告诉用户。\n`);return 1;
  }
  if(input.command==='check-proposal'){
    let problem;
    try{
      const raw=JSON.parse(fs.readFileSync(input.proposal,'utf8')),proposal=raw?.result?.proposal??raw?.proposal??raw;
      const specs=path.resolve(input.specsDir),directories=fs.readdirSync(specs).filter(dir=>/^\d+\./.test(dir)).sort(),files={};
      for(const dir of directories)for(const name of ['requirements.md','design.md','tasks.md','test-cases.json']){
        const file=path.join(specs,dir,name);if(fs.existsSync(file))files[`${dir}/${name}`]=fs.readFileSync(file,'utf8');
      }
      const statusFile=path.join(specs,'.cm-specs-status');
      problem=standingProposalProblem({directories,files,
        ...(fs.existsSync(statusFile)?{status:fs.readFileSync(statusFile,'utf8')}:{})},proposal);
    }catch{problem='读不到提案或规格目录';}
    stdout.write(problem?`不能自行批准：${problem}。这是致命停车：不要发送 decision，先提醒用户。\n`:'可以按常设授权自行批准。\n');
    return problem?1:0;
  }
  if(input.command==='reopen'){
    if(!readAutonomy(env).on){stdout.write('常设授权没开：重开要用户本人同意。\n');return 1;}
    let taken;
    try{taken=takeReopen(input.project,input.task,{env});}catch(error){stderr.write(`ERROR: ${error.message}\n`);return 2;}
    stdout.write(taken.refused?`${input.task} 已自动重开 ${taken.count} 次（上限 ${AUTO_REOPEN_LIMIT}）：这是致命停车，先提醒用户。\n`
      :`可以自动重开：这是 ${input.task} 第 ${taken.count} 次自动重开（上限 ${AUTO_REOPEN_LIMIT}）。--supersede-reason 以「常设授权自动重开第 ${taken.count} 次：」开头。\n`);
    return taken.refused?1:0;
  }
  if(input.command==='park'){
    if(!readAutonomy(env).on){stdout.write('常设授权没开：照旧停下等用户，不搁置。\n');return 1;}
    let value;
    try{value=parkTask({project:input.project,specsDir:input.specsDir,task:input.task,reason:input.reason},{env});}
    catch(error){
      if(!error.reason){stderr.write(`ERROR: ${error.message}\n`);return 2;}
      stdout.write(`不能搁置 ${input.task}（${error.reason}）：按致命停车处理，先提醒用户再停下。\n`);return 1;
    }
    const sent=notify({key:`autonomy|parked|${value.project}|${value.task}|${createHash('sha256').update(value.reason).digest('hex').slice(0,16)}`,
      event:'stuck',workflow:'cm-ai',project:value.project,session:input.session,code:'autonomy_task_parked',nextAction:value.reason,
      action:`${value.task} 等你回答：${value.reason}（已先做不受影响的任务）`},{env,urgent:true});
    stdout.write(`已搁置 ${value.task}：${value.stash?`未提交的改动存进 git stash ${value.stash}（${value.paths.length} 个文件：${value.paths.slice(0,10).join('、')}${value.paths.length>10?' 等':''}），代码目录已回到最近一次提交`:'代码目录没有未提交改动，无需收存'}。\n`
      +(sent.sent?'问题已交给提醒渠道发送。\n':sent.reason==='duplicate'?'6 小时内已发过同一条提醒，这次不重复发。\n':`没有发出提醒（${sent.reason}）：收尾汇报时务必当面说明这个问题。\n`));
    try{stdout.write(nextLines(env,value.project,value.specsDir,value.task.split('/')[0]).lines);}
    catch(error){stdout.write(`无法列出可先做的任务（${error.reason??error.message}）：停下向用户说明。\n`);}
    return 0;
  }
  if(input.command==='next'){
    try{stdout.write(nextLines(env,input.project,input.specsDir,input.feature).lines);return 0;}
    catch(error){stdout.write(`无法列出可先做的任务（${error.reason??error.message}）：停下向用户说明。\n`);return 1;}
  }
  if(input.command==='unpark'){
    let result;
    try{result=unparkTask(input.project,input.task,{env});}
    catch(error){
      if(!error.reason){stderr.write(`ERROR: ${error.message}\n`);return 2;}
      stdout.write(`不能取回 ${input.task}（${error.reason}）。\n`);return 1;
    }
    if(!result.ok){
      stdout.write((result.uncommitted
        ?`代码目录里有未提交的改动：${result.uncommitted.slice(0,10).join('、')}${result.uncommitted.length>10?` 等 ${result.uncommitted.length} 个`:''}。它们没有经过任何已完成任务的审查，先把所属任务做完并提交（或同样搁置）。`
        :`${input.task} 搁置时改过的文件现在和搁置时的提交不一致：${result.paths.slice(0,10).join('、')}。`)
        +'搁置记录保留；不要加 --accept-superseded-code-drift，按原重开规则还原这些文件或问用户。\n');return 1;
    }
    const {stash}=result.record;
    stdout.write(`${input.task} 已取消搁置：代码目录没有未提交改动，它搁置时改过的文件都还是当时提交里的内容，搁置期间的差异只来自已提交的其他任务。\n`
      +'重开这个任务时，PLAN 的 permissions 在 --supersede-reviewed-evidence、--supersede-reason 之外加 --accept-superseded-code-drift；这次重开由用户的回答触发，不占自动重开名额。\n'
      +(stash?`新运行建好、基线冻结后，在代码目录运行 git stash apply ${stash} 取回当时的改动，按用户的回答继续改，再照常自测、提交审查；这条 stash 留在仓库里，何时清理由用户决定。\n`
        :'搁置时没有收存改动：新运行里照常开发。\n'));
    return 0;
  }
  const state=readAutonomy(env);
  stdout.write(state.on
    ?`常设授权：开启（${autonomyHome(env)}/autonomy.json）\n用户原话：${state.value.response}\n时间：${state.value.at}\n同一任务自动重开上限：${AUTO_REOPEN_LIMIT} 次\n`
      +Object.entries(readReopensSafe(env)).map(([key,count])=>`已自动重开：${key.split('|').pop()} ${count} 次（${key.split('|')[0]}）\n`).join('')
    :`常设授权：关闭（${state.reason==='missing'?'未开启':'文件无效，按关闭处理'}）\n`);
  // Parked tasks outlive the switch: the questions still wait for the person.
  const parked=readParkedSafe(env);
  stdout.write(parked.items.map(item=>`已搁置，等用户回答：${item.task}（${item.project}）：${item.reason}\n`).join('')
    +(parked.unreadable?`搁置记录读不出来：${parked.unreadable} 条\n`:''));
  return 0;
}

if(import.meta.main)process.exitCode=main();
