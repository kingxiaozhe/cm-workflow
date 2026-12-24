// change.json for `cm-prd-drive.mjs change`: only the text pieces that change. This module turns
// them into the full replies the unchanged change mode (change.mjs) asks for stage by stage, and
// checks the whole result with the host's own rules before any session exists. Nothing is written,
// confirmed or approved here.
import {need,digest} from '../cm-ai/effect-contract.mjs';
import {inspectPrdChangeProposal,inspectPrdChangeVersionHistory} from './change.mjs';

const FILES=['requirements.md','design.md','tasks.md','test-cases.json'];
const nonempty=value=>typeof value==='string'&&value.trim().length>0;
const refuse=(ok,message)=>{if(!ok)throw new Error(message);};
const only=(value,keys)=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(key=>keys.includes(key));

export function applyPrdChangeEdits(files,directory,input){
  refuse(only(input,['summary','edits','testCasesReason'])&&nonempty(input.summary)&&Array.isArray(input.edits)&&input.edits.length>0,
    '格式是 {"summary":"改了什么、影响哪些已完成任务和验收标准","edits":[{"file","before","after"}]}');
  const next={...files};
  input.edits.forEach((edit,index)=>{
    const at=`edits[${index}]`;
    refuse(only(edit,['file','before','after'])&&nonempty(edit.file)&&nonempty(edit.before)&&typeof edit.after==='string',`${at} 需要 file、before（非空）、after`);
    const [folder,name,...rest]=edit.file.split('/');
    refuse(folder===directory&&FILES.includes(name)&&rest.length===0,`${at}.file 只能是 ${directory}/ 下的 ${FILES.join('、')}`);
    const content=next[edit.file];
    refuse(typeof content==='string',`${at} 的 ${edit.file} 不存在；新增文件或功能请用分步流程`);
    // Both ends: a piece that overlaps itself is still found twice.
    const start=content.indexOf(edit.before);
    refuse(start>=0,`${at} 的 before 在 ${edit.file} 里找不到（按顺序应用，前面的改动已生效；须逐字一致）`);
    refuse(start===content.lastIndexOf(edit.before),`${at} 的 before 在 ${edit.file} 里不止一处，多带几个字让它唯一`);
    refuse(edit.before!==edit.after,`${at} 的 before 和 after 相同`);
    next[edit.file]=content.slice(0,start)+edit.after+content.slice(start+edit.before.length);
  });
  refuse(FILES.some(name=>next[`${directory}/${name}`]!==files[`${directory}/${name}`]),'这些改动互相抵消，规格没有变化');
  return next;
}

// The replies for one selected feature, plus the proposal they lead to.
export function planPrdChangeReplies({before,directory,input,config,rules,userCasesProvided=false}){
  const next=applyPrdChangeEdits(before.files,directory,input),at=name=>`${directory}/${name}`;
  const doc=name=>({path:name,content:next[at(name)]});
  const contract=Object.hasOwn(before.files,at('test-cases.json'));
  refuse(!contract||input.testCasesReason===undefined,'本功能有 test-cases.json，不填 testCasesReason；删除用例合同请用分步流程');
  const testCasesReason=contract?null:input.testCasesReason??(config.policies.generate_cases?undefined:'generation_disabled');
  refuse(testCasesReason!==undefined,'本功能没有 test-cases.json，需要 "testCasesReason":"no_observable_behavior" 说明原因；要补用例请用分步流程');
  const documents=names=>({status:'documents',summary:input.summary,removed:[],features:[{directory,documents:names.map(doc)}]});
  const replies={
    prd_analyze:{status:'analyzed',summary:input.summary,openQuestions:[]},
    change_requirements:documents(['requirements.md']),
    change_design:documents(['requirements.md','design.md']),
    change_tasks:{status:'draft',summary:input.summary,removed:[],features:[{directory,testCasesReason,
      documents:['tasks.md','test-cases.json'].filter(name=>next[at(name)]!==before.files[at(name)]).map(doc)}]},
  };
  // The two earlier stages check their own document; the proposal check skips text accepted there.
  inspectPrdChangeVersionHistory(before,replies.change_design.features);
  const proposal=inspectPrdChangeProposal(before,replies.change_tasks,[directory],config,{rules,parts:replies.change_design});
  need(!userCasesProvided||proposal.features.some(feature=>feature.documents.some(item=>item.path==='test-cases.json'
    &&JSON.parse(item.content).cases.some(value=>value.origin==='user'))),'prd_user_cases_missing');
  return {replies,proposal};
}

// A stored session keeps what it already accepted. Returns why these edits cannot continue it, or null.
export function prdChangeSessionConflict(change,{replies,proposal}){
  if(change.stage==='change_check_failed'&&change.round>=2)return '两次任务稿都没过自检，本会话不能再交';
  for(const feature of change.parts?.features??[])for(const accepted of feature.documents)
    if(replies.change_design.features.find(item=>item.directory===feature.directory)?.documents
      .find(item=>item.path===accepted.path)?.content!==accepted.content)return `本会话已收下 ${feature.directory}/${accepted.path}，不能再改`;
  if(['change_check','change_confirmation'].includes(change.stage)&&digest(change.proposal.features)!==digest(proposal.features))
    return '本会话的提案已经生成，和现在的 change.json 不一致';
  return null;
}
