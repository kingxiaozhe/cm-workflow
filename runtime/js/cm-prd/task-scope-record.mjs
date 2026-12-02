// Whether a saved feature's tasks.md is held to the per-task scope check.
//
// A fresh draft and a change proposal are checked under the session's rule; the
// later re-checks of the saved files (split correction, disposition, summary) run
// outside that session and used to fall back to rule 1, so a correction could
// drop a task's scope unnoticed. The save now records, per feature and before any
// spec byte is written, whether the saved tasks.md carries scopes and which tasks
// may stay without one: only tasks an approval covered (approvedScopeExemptions),
// never tasks that merely appear in an unapproved draft. No record (a draft saved
// before this rule, or one without scopes) keeps the old behaviour.
// A save made under self-check rule 4 or later also records that rule
// (selfCheckRules), so the re-checks read its tasks.md as grammar 3 and keep the
// session-task checks; a record without it (an earlier rule, or an operation that
// began before operations recorded their rule) keeps the old behaviour.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {need} from '../cm-ai/effect-contract.mjs';
import {parseFeatureTaskText} from '../cm-ai/cm-ai-admission.mjs';
import {checkPrdDraftMechanics,PRD_SELF_CHECK_RULE_VERSIONS,ruleReadsGrammar3,ruleExemptsInapplicable,
  ruleChecksSessionEvidence,ruleChecksFirstSessionEvidence,sessionTaskDigest,validTaskDigests} from './self-check.mjs';
import {parseTaskScopes} from '../task-scope.mjs';
import {TASK_GRAMMAR} from '../spec-task-line.mjs';
import {readPrdSessionFile,replaceSessionFile} from './session.mjs';
import {normalizeRuntimeMarkBytes} from '../../../scripts/cm-spec-manifest.mjs';

const SCOPE_CODES=new Set(['task_scope_invalid','task_scope_missing']);
const recordPath=directory=>`.reviews/prd-${directory.replace(/^\d+\./,'')}-task-scope.json`;

function taskIds(text,grammar){
  if(typeof text!=='string')return [];
  const parsed=parseFeatureTaskText(text,{grammar});
  return parsed.error?[]:parsed.tasks.map(task=>task.id).sort();
}
// Only rules that add something to re-checks are written: grammar-3 session tasks (4, 5, 7, 8),
// the exemption (5, 6, 7, 8) or a session-task evidence check (7 first version, 8).
const recordedRule=rules=>ruleReadsGrammar3(rules)||ruleExemptsInapplicable(rules);
function parseRecord(raw){
  let value;try{value=JSON.parse(raw);}catch{value=null;}
  need(value!==null&&typeof value==='object'&&value.version===1&&typeof value.enforced==='boolean'
    &&Array.isArray(value.exempt)&&value.exempt.every(id=>typeof id==='string')
    &&(!Object.hasOwn(value,'selfCheckRules')||PRD_SELF_CHECK_RULE_VERSIONS.includes(value.selfCheckRules)&&recordedRule(value.selfCheckRules))
    // sessionEvidenceExempt only with rule 8, and only when non-empty.
    &&(!Object.hasOwn(value,'sessionEvidenceExempt')||ruleChecksSessionEvidence(value.selfCheckRules)
      &&validTaskDigests(value.sessionEvidenceExempt)&&Object.keys(value.sessionEvidenceExempt).length>0)
    &&Object.keys(value).length===3+Number(Object.hasOwn(value,'selfCheckRules'))+Number(Object.hasOwn(value,'sessionEvidenceExempt')),
  'prd_task_scope_record_invalid');
  return value;
}
// The record texts a change snapshot binds (only features that have one).
export function prdTaskScopeRecords(specs,directories){
  const records={};
  for(const directory of directories){const raw=readPrdSessionFile(specs,recordPath(directory));if(raw!==null)records[directory]=raw;}
  return records;
}
// Session tasks of an approved grammar-3 tasks.md, each with the digest of its own block: rule 8
// exempts such a task from the evidence check only while that block is unchanged (review r1 B4).
function approvedSessionTasks(text,grammar){
  if(grammar!==TASK_GRAMMAR||typeof text!=='string'||parseFeatureTaskText(text,{grammar}).error)return {};
  return Object.fromEntries([...parseTaskScopes(text,{grammar}).sessions].sort().map(id=>[id,sessionTaskDigest(text,id)]));
}
const withEvidence=(exempt,evidence)=>({exempt,...(evidence&&Object.keys(evidence).length?{evidence}:{})});
// {directory: {exempt, evidence?}} for a change. A feature whose tasks.md is exactly the
// approved bytes exempts the tasks of that approval, read with its grammar, and (evidence)
// its session tasks as they stand. An unapproved state (a draft, or a change awaiting
// review) keeps what its own save recorded, which traces back to an approval or is empty;
// the digests come from that validated record, not from re-reading any file.
export function approvedScopeExemptions(before,directories,grammar){
  let status=null;try{status=JSON.parse(before.status??'null');}catch{status=null;}
  const approved=status?.status==='approved'&&Array.isArray(status.specFiles)?status.specFiles:[];
  // Approval rows are semantic digests (runtime [x] marks reset), current or legacy rule.
  const digests=text=>[{},{legacy:true}].map(options=>
    createHash('sha256').update(normalizeRuntimeMarkBytes(Buffer.from(text),'tasks.md',options)).digest('hex'));
  return Object.fromEntries(directories.map(directory=>{
    const file=`${directory}/tasks.md`,text=before.files[file];
    if(typeof text==='string'&&approved.some(item=>item?.path===file&&digests(text).includes(item.sha256)))
      return [directory,withEvidence(taskIds(text,grammar),approvedSessionTasks(text,grammar))];
    const record=before.scopeRecords?.[directory]===undefined?null:parseRecord(before.scopeRecords[directory]);
    return [directory,withEvidence(record?.exempt??[],record?.sessionEvidenceExempt)];
  }));
}

// `exemptions` maps a directory to {exempt, evidence?} (a change) or is empty (a new draft).
// `selfCheckRules` is the rule of the saving operation (session.mjs); only rule 4
// and later are written, since earlier rules add nothing beyond the scope record
// (4: session tasks; 5: also the NOT_APPLICABLE coverage exemption; 6: the exemption only;
// 7: rule 5 plus the first evidence check; 8: rule 5 plus the evidence check, with the
// unchanged approved session tasks as sessionEvidenceExempt).
export function recordPrdTaskScopes(specs,features,exemptions={},{selfCheckRules=1}={}){
  need(PRD_SELF_CHECK_RULE_VERSIONS.includes(selfCheckRules),'prd_self_check_rules_invalid');
  const reviews=path.join(specs,'.reviews');
  try{fs.mkdirSync(reviews,{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}
  need(fs.realpathSync(reviews)===reviews,'prd_task_scope_record_invalid');
  for(const feature of features){
    if(!feature.documents.some(doc=>doc.path==='tasks.md'))continue;
    const exempt=[...(exemptions[feature.directory]?.exempt??[])].sort();
    const evidence=ruleChecksSessionEvidence(selfCheckRules)?exemptions[feature.directory]?.evidence??{}:{};
    need(validTaskDigests(evidence),'prd_task_scope_record_invalid');
    const report=checkPrdDraftMechanics({draftDigest:'task-scope-record',features:[feature]},
      {scopes:{[feature.directory]:{exempt}}});
    const enforced=!report.findings.some(item=>SCOPE_CODES.has(item.code));
    const relative=recordPath(feature.directory),bytes=JSON.stringify({version:1,enforced,exempt,
      ...(recordedRule(selfCheckRules)?{selfCheckRules}:{}),...(Object.keys(evidence).length?{sessionEvidenceExempt:evidence}:{})})+'\n';
    const prior=readPrdSessionFile(specs,relative);
    if(prior!==bytes)replaceSessionFile(specs,relative,prior,bytes);
  }
}

// The checkPrdDraftMechanics options a re-check of saved features must use.
export function prdTaskScopeOptions(specs,directories){
  const scopes={},sessionTasks=[],inapplicableAcceptance=[],sessionEvidence=[],firstSessionEvidence=[],sessionEvidenceExempt={};
  for(const directory of typeof directories==='string'?[directories]:directories){
    const raw=readPrdSessionFile(specs,recordPath(directory));
    if(raw===null)continue;
    const value=parseRecord(raw);
    if(value.enforced)scopes[directory]={exempt:value.exempt};
    if(ruleReadsGrammar3(value.selfCheckRules))sessionTasks.push(directory);
    // Saved under rule 5 or 6: re-checks keep the NOT_APPLICABLE coverage exemption, as rule 4 keeps session tasks.
    if(ruleExemptsInapplicable(value.selfCheckRules))inapplicableAcceptance.push(directory);
    // Saved under rule 8 (or the first version, rule 7): a correction cannot drop a new session task's evidence check.
    if(ruleChecksSessionEvidence(value.selfCheckRules))sessionEvidence.push(directory);
    if(ruleChecksFirstSessionEvidence(value.selfCheckRules))firstSessionEvidence.push(directory);
    if(value.sessionEvidenceExempt)sessionEvidenceExempt[directory]=value.sessionEvidenceExempt;
  }
  return {...(Object.keys(scopes).length?{scopes}:{}),...(sessionTasks.length?{sessionTasks}:{}),
    ...(inapplicableAcceptance.length?{inapplicableAcceptance}:{}),...(sessionEvidence.length?{sessionEvidence}:{}),
    ...(firstSessionEvidence.length?{firstSessionEvidence}:{}),...(Object.keys(sessionEvidenceExempt).length?{sessionEvidenceExempt}:{})};
}
