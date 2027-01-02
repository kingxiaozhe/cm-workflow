#!/usr/bin/env node
// 返工比例：统计本机记录的主线最近 7 天提交里有多少是修复或撤回，并和前 7 天对比。
// 只读：不联网、不写文件；提交标题只用来判断写法，不进任何输出。
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {isEntry} from '../runtime/js/is-entry.mjs';
import {inspectBranchComparison} from '../runtime/js/cm-test/branch-impact.mjs';

const DAY=24*60*60*1000;
const MIN_COMMITS=5;
const MAX_COMMITS=2000;
const DEFAULT_LIMIT=50;

// detail 只放 Git 自己的报错首行或系统错误码，给用户看原因。
const failure=(detail='')=>Object.assign(new Error('rework_git_unavailable'),{code:'rework_git_unavailable',
  detail:String(detail).split('\n')[0].replace(/[\x00-\x1f\x7f]/g,' ').trim().slice(0,200)});
const gitFailure=result=>failure(result.stderr.toString('utf8'));

// 识别清单是封闭的：下面没有的写法一律算普通提交。使用手册里的九种样例与这里一一对应。
const BRANCH='(?:(?:fix|hotfix|bugfix)\\/|revert-)';
const REWORK=[
  /^(?:fix|hotfix|bugfix|revert)(?:\([^()]*\))?!?[:：]/i,
  /^修复[:：]/,
  /^Revert "/i,
  new RegExp(`^Merge pull request #\\d+ from [^/\\s]+/${BRANCH}`,'i'),
  new RegExp(`^Merge branch '${BRANCH}`,'i'),
  new RegExp(`^Merge remote-tracking branch 'origin/${BRANCH}`,'i'),
];
export const classifyCommit=subject=>REWORK.some(rule=>rule.test(subject))?'rework':'normal';

// 继承来的 GIT_DIR 等变量会让命令悄悄读到另一个仓库（例如从别的仓库的 Git 钩子里启动），所以先全部去掉。
function gitEnvironment(){
  const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>!/^GIT_/i.test(name)));
  return {...env,GIT_NO_LAZY_FETCH:'1',GIT_NO_REPLACE_OBJECTS:'1',LC_ALL:'C'};
}

// 整次统计共用一个截止时间。启动失败、超时、输出超限都直接抛错，不能当成“没有这个引用”。
function gitRunner(budgetMs){
  const deadline=performance.now()+budgetMs,env=gitEnvironment();
  return (root,args)=>{
    const timeout=Math.floor(deadline-performance.now());
    if(timeout<=0)throw failure('ETIMEDOUT');
    const result=spawnSync('git',['--no-optional-locks','-c','core.fsmonitor=false','-C',root,...args],
      {env,timeout,killSignal:'SIGKILL',maxBuffer:8*1024*1024});
    if(result.error||result.status===null)throw failure(result.error?.code??result.signal);
    return result;
  };
}

function branchReader(run){
  return (root,args,optional=false)=>{
    // 用不到工作区是否干净，大仓库上 git status 又很慢，直接当作没有改动。
    if(args[0]==='status')return Buffer.alloc(0);
    const result=run(root,args);
    if(result.status===0)return result.stdout;
    if(optional)return null;
    throw gitFailure(result);
  };
}

// 返回 null 表示目录不在仓库里。配置损坏、属主不被信任、裸仓库也会失败，但不能说成“不在仓库里”。
function repositoryRoot(run,project){
  const result=run(project,['rev-parse','--show-toplevel']);
  if(result.status!==0&&result.stderr.includes('not a git repository'))return null;
  if(result.status!==0)throw gitFailure(result);
  return fs.realpathSync(result.stdout.toString('utf8').replace(/\r?\n$/,''));
}

// 当前提交读不到时，分清“还没有提交”和“引用损坏”；后者说成没有提交会误导用户。
function assertUnbornBranch(run,root){
  const branch=run(root,['symbolic-ref','--quiet','HEAD']);
  if(branch.status!==0)throw failure('HEAD');
  const ref=branch.stdout.toString('utf8').trim();
  if(run(root,['rev-parse','--verify','--quiet',ref]).status===0)throw failure(ref);
  const refs=run(root,['for-each-ref','refs/heads/']);
  if(refs.status!==0||refs.stderr.includes('ignoring broken ref'))throw gitFailure(refs);
}

const MAINLINE_REASONS={cm_test_head_required:'no_commits',cm_test_main_missing:'main_missing',
  cm_test_main_ambiguous:'main_ambiguous'};

const REMOTE_MAINLINES=['refs/remotes/origin/HEAD','refs/remotes/origin/main','refs/remotes/origin/master'];
const LOCAL_MAINLINES=['refs/heads/main','refs/heads/master'];

// Git 对损坏的引用只警告一句就跳过，复用的函数因此会说成找不到主线，或悄悄改用较旧的本地主线。
// 只查会影响这次选择的引用：origin/HEAD 指得出主线时只看它指的那个，它指向已不存在的分支不算损坏。
// 指不出时，Git 不会说是哪个远端 HEAD 指向了损坏的引用，所以任何损坏的远端引用都算。
function assertMainlineRefs(run,root,baseRef=null){
  const pointer=run(root,['symbolic-ref','--quiet','refs/remotes/origin/HEAD']);
  const target=pointer.status===0?pointer.stdout.toString('utf8').trim():null;
  if(target&&baseRef)return;
  const considered=target?[target]:baseRef?.startsWith('refs/remotes/')?REMOTE_MAINLINES:[...REMOTE_MAINLINES,...LOCAL_MAINLINES];
  const refs=run(root,['for-each-ref','--format=%(refname) %(symref)','refs/heads/','refs/remotes/']);
  if(refs.status!==0)throw gitFailure(refs);
  const broken=[...refs.stderr.toString('utf8').matchAll(/ignoring broken ref (\S+)/g)].map(([,ref])=>ref);
  const listed=refs.stdout.toString('utf8').split('\n').map(row=>row.split(' '));
  // 没有 origin/HEAD 时，其他远端的 HEAD 也会决定主线。
  const candidates=target?considered:[...considered,...listed.map(([,symref])=>symref)];
  const unreadable=ref=>run(root,['rev-parse','--verify','--quiet',`${ref}^{commit}`]).status!==0;
  const damaged=broken.find(ref=>considered.includes(ref)||!target&&ref.startsWith('refs/remotes/'))
    ??listed.map(([ref])=>ref).filter(ref=>candidates.includes(ref)).find(unreadable);
  if(damaged)throw failure(damaged);
}

// 返回 {main} 或 {reason}。
function findMainline(run,root){
  let main;
  try{main=inspectBranchComparison(root,branchReader(run));}
  catch(error){
    const reason=MAINLINE_REASONS[error.code];
    if(!reason)throw error.code==='rework_git_unavailable'?error:failure(error.code);
    if(reason==='no_commits')assertUnbornBranch(run,root);
    else assertMainlineRefs(run,root);
    return {reason};
  }
  assertMainlineRefs(run,root,main.baseRef);
  return {main};
}

// 不用 --since：它遇到第一个更早的提交就停，变基后时间不单调会漏数。
function mainlineCommits(run,root,commit){
  const result=run(root,['-c','i18n.logOutputEncoding=UTF-8','log','--first-parent','--no-show-signature',
    `--max-count=${MAX_COMMITS+1}`,'--format=%ct%x00%s',commit]);
  if(result.status!==0)throw gitFailure(result);
  return result.stdout.toString('utf8').split('\n').filter(Boolean).map(row=>{
    const match=/^(\d+)\0([\s\S]*)$/.exec(row);
    if(!match)throw failure('log');
    return {at:Number(match[1])*1000,subject:match[2]};
  });
}

const oneDecimal=value=>Math.round(value*10)/10;

function period(commits,from,to){
  const inside=commits.filter(({at})=>at>from&&at<=to),total=inside.length;
  const rework=inside.filter(({subject})=>classifyCommit(subject)==='rework').length;
  return {from:new Date(from).toISOString(),to:new Date(to).toISOString(),total,rework,
    percent:total<MIN_COMMITS?null:oneDecimal(rework*100/total)};
}

export function inspectReworkRatio({project,limit=DEFAULT_LIMIT,now=Date.now(),budgetMs=10000}){
  const run=gitRunner(budgetMs),root=repositoryRoot(run,project);
  const unknown={version:1,status:'unknown',reason:null,limit,minCommits:MIN_COMMITS,
    mainRef:null,current:null,previous:null,changePoints:null};
  if(root===null)return {...unknown,reason:'not_git_repository'};
  const {main,reason}=findMainline(run,root);
  if(reason)return {...unknown,reason};
  const report={...unknown,mainRef:main.baseRef.replace(/^refs\/(?:remotes|heads)\//,'')};
  if(main.shallow)return {...report,reason:'shallow_history'};
  const commits=mainlineCommits(run,root,main.base),weekAgo=now-7*DAY,twoWeeksAgo=now-14*DAY;
  if(commits.length>MAX_COMMITS&&commits.every(({at})=>at>twoWeeksAgo))return {...report,reason:'history_too_long'};
  const counted=commits.slice(0,MAX_COMMITS);
  const current=period(counted,weekAgo,now),previous=period(counted,twoWeeksAgo,weekAgo);
  if(current.percent===null)return {...report,reason:'too_few_commits',current,previous};
  return {...report,current,previous,
    // 用整数比较，不用四舍五入后的占比，否则 501/1001 会被当成正好 50%。
    status:current.rework*100>limit*current.total?'over':'within',
    // 用两个显示值相减，用户自己相减对得上。
    changePoints:previous.percent===null?null:oneDecimal(current.percent-previous.percent)};
}

function verdict({status,limit,current}){
  if(status==='over'&&current.percent===limit)return `占比略高于上限 ${limit}%`;
  return `占 ${current.percent}%，${status==='over'?'超过':'没有超过'}上限 ${limit}%`;
}

function change(points){
  if(points===0)return '持平';
  return `${points>0?'上升':'下降'} ${Math.abs(points)} 个百分点`;
}

const UNKNOWN={
  not_git_repository:()=>'目录不在 Git 仓库里',
  no_commits:()=>'当前分支还没有提交',
  main_missing:()=>'找不到主线分支；主线改过名时，可以运行 git remote set-head origin -a 更新指向',
  main_ambiguous:()=>'主线有多个候选；可以设置 origin/HEAD 指明是哪一个',
  too_few_commits:({current,minCommits})=>`近 7 天主线只有 ${current.total} 次提交，少于 ${minCommits} 次`,
  shallow_history:()=>'这个仓库是浅克隆，历史不全',
  history_too_long:()=>`最近 ${MAX_COMMITS} 次主线提交还盖不满 14 天，提交太多，数不全`,
};

const summary=report=>`近 7 天主线 ${report.current.total} 次提交里有 ${report.current.rework} 次是修复或撤回，${verdict(report)}`;
const incomparable=({previous})=>`前 7 天只有 ${previous.total} 次提交，不作比较`;

export function reworkRatioLines(report){
  const {status,reason,mainRef,previous,changePoints}=report;
  const source=`统计的是本机记录的主线 ${mainRef}，没有联网更新；只按提交标题的写法估算，不等于真正的返工。`;
  if(status==='unknown'){
    const line=`返工比例：无法判断——${UNKNOWN[reason](report)}。`;
    return mainRef===null?[line]:[line,source];
  }
  return [
    `返工比例：${summary(report)}。`,
    previous.percent===null?`${incomparable(report)}。`
      :`前 7 天：${previous.total} 次里 ${previous.rework} 次，占 ${previous.percent}%；这一周${change(changePoints)}。`,
    source,
  ];
}

const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
// 批次不能用单任务那条：批次中途的成员也会出现 start_next_task。
const FINISHED={
  'cm-ai':result=>result.workflow==='cm-ai'&&(result.state==='run_done'
    ||result.state==='fixture_completed'&&result.pendingAction==='start_next_task'),
  batch:result=>result.batchComplete===true||result.state==='run_done',
  'cm-fix':result=>result.stage==='completed'&&result.completionEligible===true,
};

// 给驾驶员收尾用：超过上限才返回一行，其余一律零行。提醒是附带信息，任何异常都不能影响原来的输出。
export function reworkReminderLines(result,{surface,operation,project,now,budgetMs=2000}){
  try{
    if(operation==='status'||!isObject(result)||['rejected','denied'].includes(result.outcome)
      ||!FINISHED[surface](result))return [];
    const report=inspectReworkRatio({project,now,budgetMs});
    if(report.status!=='over')return [];
    const {previous,changePoints}=report;
    const before=previous.percent===null?incomparable(report)
      :`前 7 天占 ${previous.percent}%（${previous.total} 次里 ${previous.rework} 次），${change(changePoints)}`;
    return [`返工比例提醒（请转告用户）：${summary(report)}；${before}。`];
  }catch{return [];}
}

const USAGE='用法: node scripts/cm-rework-ratio.mjs --project <目录> [--limit <1-100 的整数>] [--json]\n  只读本机 Git 记录，不联网；上限默认 50。\n';

function parseArguments(argv){
  const options={project:null,limit:DEFAULT_LIMIT,json:false,help:false};
  for(let index=0;index<argv.length;index++){
    const name=argv[index];
    if(name==='--json')options.json=true;
    else if(name==='--help'||name==='-h')options.help=true;
    else if(name==='--project'||name==='--limit'){
      const value=argv[++index];
      if(value===undefined||value.startsWith('--'))throw new Error(`${name} 缺少取值`);
      if(name==='--project')options.project=value;
      else{
        if(!/^\d{1,3}$/.test(value)||Number(value)<1||Number(value)>100)throw new Error('--limit 只收 1 到 100 的整数');
        options.limit=Number(value);
      }
    }else throw new Error(`未知参数 ${name}`);
  }
  if(options.help)return options;
  if(!options.project)throw new Error('需要 --project');
  if(!fs.statSync(options.project,{throwIfNoEntry:false})?.isDirectory())throw new Error('--project 不是已有的目录');
  return options;
}

export function main(argv,io={stdout:process.stdout,stderr:process.stderr},{now}={}){
  let options;
  try{options=parseArguments(argv);}
  catch(error){io.stderr.write(`错误: ${error.message}\n${USAGE}`);return 2;}
  if(options.help){io.stdout.write(USAGE);return 0;}
  try{
    const report=inspectReworkRatio({project:options.project,limit:options.limit,now});
    io.stdout.write(options.json?`${JSON.stringify(report,null,2)}\n`:`${reworkRatioLines(report).join('\n')}\n`);
    return 0;
  }catch(error){
    const detail=error.detail||error.code;
    io.stderr.write(`返工比例：读取 Git 失败或超时，没有得出结果${detail?`（${detail}）`:''}。\n`);return 1;
  }
}

if(isEntry(import.meta.url))process.exitCode=main(process.argv.slice(2));
