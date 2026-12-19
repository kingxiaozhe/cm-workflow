// Self-check rules 9 and 10: every unfinished task's acceptance contract, built by
// the same preview cm-ai's run creation agrees with, must have nothing unresolved.
// Found here the author rewrites one line; found by cm-ai it stops a finished task
// and the rewrite needs a new approval.
import {buildAcceptancePreview} from './acceptance-preview.mjs';
import {buildTaskAcceptanceContract} from '../cm-ai/specification-material.mjs';
import {parseFeatureTaskText} from '../cm-ai/cm-ai-admission.mjs';
import {digest} from '../cm-ai/effect-contract.mjs';

// What to rewrite, by the contract's own message. An unlisted message is shown as it is.
// Recorded reports carry this text and are recomputed byte for byte: once released, a new wording
// needs a new rule number (or the old wording kept), like SCOPE_HINTS. The test pins it.
export const REWRITES=[
  [/: compound evidence requirement/,'同一条里混了几种证据。「真机」「物理设备」「设备: 需要」算真机证据，「基线」「先失败」「先红」「RED」算改前实跑，browser 用例本身算浏览器证据。'
    +'拆成各自单独的条目；只是提到而不要求时，换成不带这些词的说法'],
  [/: command context is not an explicit|: command requires explicit argv/,'要真跑的命令单独一行、只写命令本身，例如 - 必跑检查: `sh scripts/check.sh`。不加说明文字，不用 `sh -c` 包装、管道或 && 连接；说明另起一行。只是在说明里提到命令时，去掉命令两边的反引号，或写成不以命令开头的文字'],
  [/: command context requires an explicit/,'要真跑的命令写成单独一行 - 必跑检查: `命令`；只是提到命令时去掉反引号里的命令写法'],
  [/: test declarations require/,'测试文件名用反引号写，例如 - 测试文件: `test/a.test.js`'],
  [/no explicit task\/case mapping/,'在任务正文里写上它负责的 AC 编号，或在用例的 acIds 里关联'],
];
// {message: [approved lines it came from]}, reported by the contract builder itself.
function offendingLines(texts,taskId,grammar){
  const lines=new Map();
  buildTaskAcceptanceContract({texts,taskId,grammar,onUnresolved:(message,line)=>lines.set(message,[...new Set([...(lines.get(message)??[]),line])])});
  return lines;
}
const clip=value=>value.length>160?`${value.slice(0,160)}…`:value;

// [{taskId, problems, digest}] for tasks still to run. The digest covers the whole
// unresolved contract, so an approved task is exempt only while that is unchanged.
function unresolvedTasks(directory,documents,grammar){
  const texts=Object.fromEntries(documents.map(doc=>[doc.path,doc.content]));
  const parsed=parseFeatureTaskText(texts['tasks.md'],{grammar});
  const finished=new Set(parsed.error?[]:parsed.tasks.filter(task=>task.completed).map(task=>task.id));
  const [feature]=buildAcceptancePreview({features:[{directory,documents}],taskGrammar:grammar}).features;
  return feature.tasks.filter(task=>task.issues.length&&!finished.has(task.taskId)).map(task=>{
    const origin=task.contract?offendingLines(texts,task.taskId,grammar):new Map();
    return {taskId:task.taskId,digest:digest({contract:task.contract,messages:task.issues.map(item=>item.message)}),
    problems:task.issues.map(({message})=>{
      const lines=origin.get(message)??[];
      const rewrite=REWRITES.find(([pattern])=>pattern.test(message))?.[1];
      return `${task.taskId} ${message}${lines.length?`（原文：${lines.slice(0,3).map(clip).join('；')}）`:''}${rewrite?`。改法：${rewrite}`:''}`;
    })};
  });
}
// A problem line without its quoted spec text: task id, the contract's own message and the fix.
// For refusals that report rule codes only and never the proposed content (dogfood 2026-12-01 问题 7).
export function problemWithoutOrigin(problem){
  const start=problem.indexOf('（原文：');if(start<0)return problem;
  const fix=REWRITES.map(([,text])=>`。改法：${text}`).find(tail=>problem.endsWith(tail))??'';
  return problem.slice(0,start)+fix;
}
export function contractFindings(directory,documents,{grammar,exempt={}}){
  const tasks=unresolvedTasks(directory,documents,grammar).filter(task=>exempt[task.taskId]!==task.digest);
  return tasks.length?[{code:'acceptance_contract_unresolved',reason:{field:`${directory}/tasks.md`,
    tasks:tasks.map(task=>task.taskId),problems:tasks.flatMap(task=>task.problems).slice(0,10)}}]:[];
}
// The exemption an approved feature hands to a later change: {taskId: digest}. An approved
// feature that cannot be previewed holds none, so the change is checked in full.
export function approvedContractExemptions(directory,documents,grammar){
  try{return Object.fromEntries(unresolvedTasks(directory,documents,grammar).map(task=>[task.taskId,task.digest]));}
  catch{return {};}
}
