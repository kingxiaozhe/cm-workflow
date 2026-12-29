#!/usr/bin/env node
// Delivery facts for a code project. manifest only reads: it lists the file states an
// independent review approved and what is still open, and decides or grants nothing.
// run hands a delivery request to the optional extension installed on this machine
// (runtime/js/delivery-extension.mjs) and reports what came back; by itself it delivers nothing.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {buildDeliveryManifest} from '../runtime/js/cm-ai/delivery-manifest.mjs';
import {runDeliveryExtension} from '../runtime/js/delivery-extension.mjs';
import {isEntry} from '../runtime/js/is-entry.mjs';

const usage=`用法: cm-delivery.mjs manifest --specs DIR --code-project DIR [--repository ID] [--json]
  只读：从运行存档列出已通过独立审查的交付、每个文件审过的内容摘要、未完成的运行与任务，
  规格文件是否仍是批准时的内容，以及运行日志里记下的收尾（run_done）。
  规格目录里有多个仓库编号的运行时必须用 --repository 指明。不写任何文件，不授予任何权限。
  JSON 里的 otherRunsAllRepositories 一次列出规格目录里所有仓库编号的未完成运行；其余内容只描述指定的那个编号。
      cm-delivery.mjs run [--specs DIR] --code-project DIR [--repository ID] [--feature NAME] [--unresolved FILE]
  把一次交付请求转交给本机安装的交付增强包，并输出一行 JSON：extension 为 absent（没装）、
  unusable（装了但不可用，按没装处理，detail 写原因）、stopped（急停开着）、interrupted（启动交付前收到停止信号）
  或 ran（已转交，result 是它的结果）。前四种都没有交付任何东西。
  不带 --specs 时请求里的 specsDir 为 null，表示调用方没给规格目录，怎么处理由增强包定。
  本命令自己不推送、不合并、不读授权。退出码：ran 时是增强包的退出码（结果读不出来时非 0）；
  interrupted 和参数错误为 1；其余为 0。`;

// One sentence per gap code of deliveryGaps; a code without a sentence is printed as the code.
export const GAP_TEXT=Object.freeze({run_log_unreadable:'运行日志读不了（QA 结果、修复运行的收尾、批次合并记录、运行的收尾记录都来自它）',
  run_log_missing:'有运行存档却没有运行日志（QA 结果、修复运行的收尾、批次合并记录、运行的收尾记录都来自它）',runs_unreadable:'有运行的存档读不了',
  handoff_unreadable:'有交接文件读不了',qa_unreadable:'有 QA 记录读不了',
  packages_unordered:'有审查包没有审查时间',features_unreadable:'有功能的任务清单读不了',parked_unreadable:'有搁置记录读不了'});

// Journal strings are data: whatever control character or line separator reaches one of the
// journal-fact lines or the lines on other repositories is shown as its escape, so it cannot
// start a line of its own. The older lines print their strings as they always did.
const oneLine=line=>line.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu,character=>`\\u${character.charCodeAt(0).toString(16).padStart(4,'0')}`);
const quoted=value=>JSON.stringify(value);

const UNREAD='读不出',VERDICT_TEXT={approved:'通过',changes_requested:'要求修改',blocked:'阻断'};
const COMMITTED_TEXT={recorded:'有',absent:'无',not_applicable:'不适用'};
function reviewText({state,last,everRejected}){
  // Only a cm-fix run can have been turned down without a code review: its root cause was.
  if(state==='none')return `没有审查记录${everRejected?'，但根因审查被打回过':''}`;
  if(state!=='recorded')return UNREAD;
  const {path:report,state:found}=last.findings;
  return `最后一次是第 ${last.round} 轮，结论${VERDICT_TEXT[last.verdict]}，问题原文${found==='unreadable'?UNREAD:` ${quoted(report)}（${found==='present'?'在':'不在'}）`}，`
    +`历史上${everRejected?'被打回过':'没有被打回过'}`;
}
// What the run's journal records (delivery-run-facts.mjs), on one line below the run's own.
const factLine=({codeRoot,scope,committed,review})=>`  存档事实：代码目录 ${codeRoot.state==='recorded'?quoted(codeRoot.path):UNREAD}`
  +`；范围 ${scope.state==='recorded'?`${scope.paths.length} 个文件，扩充 ${scope.revisions} 次`:UNREAD}`
  +`；已提交完成 ${COMMITTED_TEXT[committed.state]??UNREAD}；审查 ${reviewText(review)}`;
// Where an unfinished run stands, after its name.
const standing=run=>`${run.state}${run.code?`/${run.code}`:''}${run.superseded?'（已被取代）':''}`
  +(run.state==='fix_not_delivered'?'（修复运行没有回放到完成的收尾：还没做完，或它的收尾记录读不了、被改过）':'')
  +(run.code==='root_missing'?`（它的工作区已删除，存档无法回放${run.mergedByBatch?`；批次记录它已合并为 ${run.mergedByBatch.slice(0,12)}`:''}）`:'');

export function lines(manifest){
  const out=[`交付清单（只读）：${manifest.codeProject}`,`仓库编号：${manifest.repositoryId??(manifest.otherRuns.length?'（读不出来）':'（没有运行记录）')}`,
    `已审交付 ${manifest.deliveries.length} 个，审过的文件 ${manifest.files.length} 个`];
  const via={direct:'在本目录完成',elsewhere:'在别的目录完成，未计入文件清单'};
  for(const delivery of manifest.deliveries)
    out.push(`- ${delivery.feature??'修复运行'}/${delivery.taskId}（${delivery.runId}）：${via[delivery.via]}${delivery.superseded?'，已被重跑取代':''}`);
  if(manifest.unordered.length)out.push(`没有审查时间、未计入文件清单的审查包 ${manifest.unordered.length} 个`);
  for(const run of manifest.otherRuns)
    out.push(`未完成或未计入的运行：${run.taskId??run.runId} ${standing(run)}`,oneLine(factLine(run)));
  // A store that names no repository is already among the rows above.
  const others=manifest.otherRunsAllRepositories.filter(run=>run.repositoryId!==null&&run.repositoryId!==manifest.repositoryId);
  if(others.length)out.push(oneLine(`别的仓库编号的未完成运行 ${others.length} 个：`));
  for(const run of others)out.push(...[`- 仓库编号 ${quoted(run.repositoryId)}：${quoted(run.taskId??run.runId)} ${standing(run)}`,factLine(run)].map(oneLine));
  for(const feature of manifest.features)
    out.push(feature.error?`功能 ${feature.feature}：任务清单读不了（${feature.error}）`
      :`功能 ${feature.feature}：完成 ${feature.done}/${feature.total}${feature.open.length?`，未完成 ${feature.open.join('、')}`:''}`);
  if(manifest.parked.tasks.length||manifest.parked.unreadable)
    out.push(`被搁置等人回答的任务 ${manifest.parked.tasks.length} 个${manifest.parked.unreadable?`，另有 ${manifest.parked.unreadable} 条搁置记录读不了`:''}`);
  for(const delivery of manifest.deliveries)for(const pkg of delivery.packages){
    const name=`${delivery.feature??'修复运行'}/${delivery.taskId}`;
    if(pkg.handoff&&pkg.handoff.state!=='ok')out.push(`交接文件与审查时不一致：${name}（${pkg.handoff.state}）`);
    else if(pkg.handoff&&(pkg.handoff.failedVerification||pkg.handoff.blockers||pkg.handoff.scopeDeviation))
      out.push(`交接文件里有未通过的验证、阻断或越界说明：${name}`);
    if(pkg.qa.decision==='unreadable')out.push(`QA 记录读不了：${name}`);
    else if(pkg.qa.decision==='triggered'&&pkg.qa.run!=='passed')out.push(`QA 已触发但结果不是通过：${name}（${pkg.qa.run??'没有结果'}）`);
  }
  out.push(manifest.specs.approved?`规格文件与批准时一致（${manifest.specs.files.length} 个）`:'规格文件对不上批准记录（没批准、批准后被改过，或批准记录读不了、不带文件清单）');
  for(const closeout of manifest.closeouts)
    out.push(`已收尾的运行：${closeout.feature}/${closeout.taskId}（${closeout.runId}），覆盖功能 ${closeout.scope.join('、')}`
      +(closeout.qaSkippedByPolicy?`；必需 QA 按策略 ${closeout.qaSkippedByPolicy} 未在本运行执行`:''));
  // Only a log that was read to its end can say that nothing was recorded; a missing or unreadable one is named below.
  if(manifest.log==='ok'&&!manifest.closeouts.length&&manifest.deliveries.length)out.push('运行日志里没有收尾记录（还没走到收尾，或记录是不带仓库编号和范围的旧格式）');
  if(manifest.gaps.length)out.push(`清单不完整，不能当作全貌：${manifest.gaps.map(code=>GAP_TEXT[code]??code).join('；')}`);
  return out;
}

const FLAGS={manifest:[['--specs','specsDir'],['--code-project','codeProject'],['--repository','repositoryId']],
  run:[['--specs','specsDir'],['--code-project','codeProject'],['--repository','repositoryId'],['--feature','feature'],['--unresolved','unresolvedFile']]};
const directory=target=>{try{const real=fs.realpathSync(target);return fs.statSync(real).isDirectory()?real:null;}catch{return null;}};

// The request an extension receives: resolved places and how to ask this command for the
// manifest. specsDir is null only when the caller named no specs directory. The
// unresolved-items file is named, not read: judging it is the extension's part.
function deliveryRequest(values){
  const specsDir=values.specsDir?directory(values.specsDir):null,codeProject=directory(values.codeProject);
  const missing=values.specsDir&&!specsDir?'规格目录不存在':codeProject?null:'代码目录不存在';
  if(missing)throw Object.assign(new Error('delivery_invalid_arguments'),
    {code:'delivery_invalid_arguments',reason:missing});
  return {specsDir,codeProject,repositoryId:values.repositoryId??null,feature:values.feature??null,
    unresolvedFile:values.unresolvedFile?path.resolve(values.unresolvedFile):null,
    tools:{manifest:[process.execPath,fs.realpathSync(fileURLToPath(import.meta.url)),'manifest']}};
}

// manifest answers at once; run answers with a promise (the extension may wait on remote checks).
export function deliveryMain(argv,{output=process.stdout,error=process.stderr,extension={}}={}){
  if(argv.length===1&&['--help','-h'].includes(argv[0])){output.write(usage+'\n');return 0;}
  const command=argv[0],values={},flags=new Map(Object.hasOwn(FLAGS,command)?FLAGS[command]:[]);
  let asJson=false,valid=flags.size>0;
  for(let index=1;valid&&index<argv.length;index++){
    if(command==='manifest'&&argv[index]==='--json'&&!asJson){asJson=true;continue;}
    const name=flags.get(argv[index]),value=argv[index+1];
    if(!name||Object.hasOwn(values,name)||typeof value!=='string'||!value||value.startsWith('--'))valid=false;
    else{values[name]=value;index++;}
  }
  if(!valid||!values.codeProject||(command==='manifest'&&!values.specsDir)){error.write(usage+'\n');return 1;}
  const refused=failure=>{error.write(`${failure.code??`delivery_${command}_failed`}: ${failure.reason??failure.message}\n`);return 1;};
  try{
    if(command==='run'){
      const request=deliveryRequest(values);
      return runDeliveryExtension(request,{stderr:error,...extension}).then(answer=>{
        output.write(JSON.stringify(answer)+'\n');
        if(answer.detail)error.write(answer.detail+'\n');
        // Only a run whose own result could be read may end in 0.
        if(answer.extension==='interrupted')return 1;
        return answer.extension!=='ran'?0:answer.reason===null?answer.exitCode:answer.exitCode||1;
      },refused);
    }
    const manifest=buildDeliveryManifest(values);
    output.write(asJson?JSON.stringify(manifest)+'\n':lines(manifest).join('\n')+'\n');
    return 0;
  }catch(failure){return refused(failure);}
}

if(isEntry(import.meta.url))process.exitCode=await deliveryMain(process.argv.slice(2));
