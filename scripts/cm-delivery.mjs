#!/usr/bin/env node
// Delivery facts for a code project. manifest only reads: it lists the file states an
// independent review approved and what is still open, and decides or grants nothing.
import {buildDeliveryManifest} from '../runtime/js/cm-ai/delivery-manifest.mjs';
import {isEntry} from '../runtime/js/is-entry.mjs';

const usage=`用法: cm-delivery.mjs manifest --specs DIR --code-project DIR [--repository ID] [--json]
  只读：从运行存档列出已通过独立审查的交付、每个文件审过的内容摘要、未完成的运行与任务。
  规格目录里有多个仓库编号的运行时必须用 --repository 指明。不写任何文件，不授予任何权限。`;

// One sentence per gap code of deliveryGaps; a code without a sentence is printed as the code.
export const GAP_TEXT=Object.freeze({run_log_unreadable:'运行日志读不了（QA 结果、修复运行的收尾、批次合并记录都来自它）',
  run_log_missing:'有运行存档却没有运行日志（QA 结果、修复运行的收尾、批次合并记录都来自它）',runs_unreadable:'有运行的存档读不了',
  handoff_unreadable:'有交接文件读不了',qa_unreadable:'有 QA 记录读不了',
  packages_unordered:'有审查包没有审查时间',features_unreadable:'有功能的任务清单读不了',parked_unreadable:'有搁置记录读不了'});

function lines(manifest){
  const out=[`交付清单（只读）：${manifest.codeProject}`,`仓库编号：${manifest.repositoryId??(manifest.otherRuns.length?'（读不出来）':'（没有运行记录）')}`,
    `已审交付 ${manifest.deliveries.length} 个，审过的文件 ${manifest.files.length} 个`];
  const via={direct:'在本目录完成',elsewhere:'在别的目录完成，未计入文件清单'};
  for(const delivery of manifest.deliveries)
    out.push(`- ${delivery.feature??'修复运行'}/${delivery.taskId}（${delivery.runId}）：${via[delivery.via]}${delivery.superseded?'，已被重跑取代':''}`);
  if(manifest.unordered.length)out.push(`没有审查时间、未计入文件清单的审查包 ${manifest.unordered.length} 个`);
  for(const run of manifest.otherRuns)
    out.push(`未完成或未计入的运行：${run.taskId??run.runId} ${run.state}${run.code?`/${run.code}`:''}${run.superseded?'（已被取代）':''}`
      +(run.state==='fix_not_delivered'?'（修复运行没有回放到完成的收尾：还没做完，或它的收尾记录读不了、被改过）':'')
      +(run.code==='root_missing'?`（它的工作区已删除，存档无法回放${run.mergedByBatch?`；批次记录它已合并为 ${run.mergedByBatch.slice(0,12)}`:''}）`:''));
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
  if(manifest.gaps.length)out.push(`清单不完整，不能当作全貌：${manifest.gaps.map(code=>GAP_TEXT[code]??code).join('；')}`);
  return out;
}

export function deliveryMain(argv,{output=process.stdout,error=process.stderr}={}){
  if(argv.length===1&&['--help','-h'].includes(argv[0])){output.write(usage+'\n');return 0;}
  const values={},flags=new Map([['--specs','specsDir'],['--code-project','codeProject'],['--repository','repositoryId']]);
  let asJson=false,valid=argv[0]==='manifest';
  for(let index=1;valid&&index<argv.length;index++){
    if(argv[index]==='--json'&&!asJson){asJson=true;continue;}
    const name=flags.get(argv[index]),value=argv[index+1];
    if(!name||Object.hasOwn(values,name)||typeof value!=='string'||!value||value.startsWith('--'))valid=false;
    else{values[name]=value;index++;}
  }
  if(!valid||!values.specsDir||!values.codeProject){error.write(usage+'\n');return 1;}
  try{
    const manifest=buildDeliveryManifest(values);
    output.write(asJson?JSON.stringify(manifest)+'\n':lines(manifest).join('\n')+'\n');
    return 0;
  }catch(failure){
    error.write(`${failure.code??'delivery_manifest_failed'}: ${failure.reason??failure.message}\n`);
    return 1;
  }
}

if(isEntry(import.meta.url))process.exitCode=deliveryMain(process.argv.slice(2));
