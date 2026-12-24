// AI-drafted specifications (new sessions only): the AI drafts every technical
// detail with its basis; the user decides product tradeoffs. Structure checks
// only — a category is the host's own classification, not proof of its meaning.
// No approval, writes or provider calls; the human approval gate is unchanged.
import {need,shape,json} from '../cm-ai/effect-contract.mjs';

export const PRD_AI_DRAFT_POLICY='ai-draft-v1';
// Product tradeoffs the user decides. Anything else is drafted by the AI.
export const PRD_PRODUCT_CATEGORIES=Object.freeze(['target_users','scope','experience_priority','launch_gate',
  'business_rule','data_policy','compliance','cost_or_vendor','delivery_form','environment_fact']);
// Technical areas the AI drafts and reports; never a question to the user.
export const PRD_TECHNICAL_AREAS=Object.freeze(['architecture','interface','data_model','task_split','test_cases',
  'dependency','security','other']);
export const PRD_DECISION_SOURCES=Object.freeze(['user','document','ai_default']);
const DECISION_FIELDS=Object.freeze(['id','category','topic','decision','source','basis']);
// Refusals the host reports by name (with recovery), so the current session can
// discard the refused answer and ask again instead of seeing a redacted failure.
export const PRD_AI_DRAFT_REFUSALS=Object.freeze(['prd_technical_question_forbidden','prd_ai_draft_question_unlabelled',
  'prd_ai_draft_category_invalid','prd_ai_draft_decision_id_invalid','prd_ai_draft_decisions_invalid','prd_ai_draft_decision_dropped',
  'prd_ai_draft_decision_not_recorded','prd_ai_draft_design_basis_missing','prd_ai_draft_summary_invalid','prd_ai_draft_summary_missing_area',
  'prd_ai_draft_open_questions_forbidden','prd_ai_draft_question_after_design']);
const nonempty=value=>typeof value==='string'&&value.trim().length>0;
// revise_product_decision refusals, reported by name like the ones above.
export const PRD_DECISION_REVISION_REFUSALS=Object.freeze(['prd_decision_revision_session','prd_decision_revision_not_ready',
  'prd_decision_revision_invalid','prd_decision_revision_saved','prd_decision_unknown','prd_decision_unchanged','prd_design_risk_downgraded']);
const decisionId=value=>typeof value==='string'&&/^[A-Za-z][A-Za-z0-9-]{0,31}$/.test(value);
// Whole-id match: R1-Q1 is not found inside R1-Q10, PD-1 not inside PD-12.
const mentions=(text,id)=>new RegExp(`(?<![A-Za-z0-9-])${id}(?![A-Za-z0-9-])`).test(text);
// Round question/default numbers of requirement-grilling G3 (R1-Q1, R2-D3).
const roundIds=text=>[...new Set(text.match(/(?<![A-Za-z0-9-])R\d+-[QD]\d+(?![A-Za-z0-9-])/g)??[])];

// A session binds its drafting policy once, when it is created; an older
// session (no field) keeps the original question-everything behaviour.
export const prdAiDraftPolicy=state=>state?.specDrafting===PRD_AI_DRAFT_POLICY?PRD_AI_DRAFT_POLICY:null;

const inspectCategory=category=>{
  need(typeof category==='string','prd_ai_draft_category_invalid');
  need(!PRD_TECHNICAL_AREAS.includes(category),'prd_technical_question_forbidden');
  need(PRD_PRODUCT_CATEGORIES.includes(category),'prd_ai_draft_category_invalid');
};
// {status:question,question,productDecisions:[{id,category}]}: every question is
// labelled as a product decision with a product category; technical categories are refused.
export function inspectPrdAiDraftQuestion(reply,{quotedData=false}={}){
  need(reply!==null&&typeof reply==='object'&&Array.isArray(reply.productDecisions)&&reply.productDecisions.length>0,
    'prd_ai_draft_question_unlabelled');
  shape(reply,['status','question','productDecisions']);
  need(reply.status==='question'&&nonempty(reply.question),'prd_reply_invalid');
  const seen=new Set();
  for(const item of reply.productDecisions){
    shape(item,['id','category']);
    need(decisionId(item.id)&&!seen.has(item.id),'prd_ai_draft_decision_id_invalid');seen.add(item.id);
    inspectCategory(item.category);
  }
  // The shown text need not repeat the labels (user decision 2026-11-29), but a
  // round number it does show (R1-Q2) must be labelled. Quoted data (an element
  // id in the dead-zone template) is not a round number.
  const shown=quotedData?reply.question.replace(/"(?:[^"\\\n]|\\.)*"/g,'""'):reply.question;
  for(const id of roundIds(shown))need(seen.has(id),'prd_ai_draft_question_unlabelled');
  return reply;
}
// A question id is asked once per session; reusing one would let one decision
// cover two different questions. Once the design is accepted its requirements
// cannot record a new answer, so product questions are settled before that.
export function inspectPrdAiDraftNewQuestion(reply,history,{designAccepted=false}={}){
  inspectPrdAiDraftQuestion(reply);
  need(!designAccepted,'prd_ai_draft_question_after_design');
  const asked=prdAiDraftAskedIds(history);
  for(const label of reply.productDecisions)need(!asked.includes(label.id),'prd_ai_draft_decision_id_invalid');
  return reply;
}
// Every labelled question id asked so far in a message history (analysis or planning).
export const prdAiDraftAskedIds=messages=>[...new Set(messages.filter(item=>item.role==='assistant'
  &&item.result?.status==='question'&&Array.isArray(item.result.productDecisions))
  .flatMap(item=>item.result.productDecisions.map(label=>label.id)))];
// Questions asked while planning are answered in the conversation, not in the analysed decision list.
const planningLabels=planning=>planning.flatMap(item=>item.role==='assistant'&&item.result?.status==='question'?item.result.productDecisions??[]:[]);
export const prdProductDecisionIds=({result,planning=[]})=>[...new Set([...(result?.productDecisions??[]),...planningLabels(planning)].map(item=>item.id))];
// The user changed one product decision: the decision list with that entry replaced (or, for a
// planning question, added), now decided by the user with their words as its basis.
export function revisePrdProductDecision({result,planning},{id,decision,userWords}){
  // One line, as the requirements.md decision line must repeat it verbatim.
  need([id,decision,userWords].every(value=>nonempty(value)&&value.length<=2000)&&!/[\r\n]/.test(decision),'prd_decision_revision_invalid');
  const text=decision.trim(),prior=result.productDecisions.find(item=>item.id===id)??null;
  const label=prior??planningLabels(planning).find(item=>item.id===id);
  need(label,'prd_decision_unknown');need(prior?.decision.trim()!==text,'prd_decision_unchanged');
  const next={id,category:label.category,topic:prior?.topic??id,decision:text,source:'user',basis:[...(prior?.basis??[]),`用户改定：${userWords}`]};
  return {prior,productDecisions:inspectDecisions(prior?result.productDecisions.map(item=>item===prior?next:item):[...result.productDecisions,next])};
}
// A prototype dead zone is a scope question; an AI-draft session asks it in a
// fixed template from the verified element record, not as host-written free text.
export function prdAiDraftDeadZoneQuestion(records){
  const items=[];
  for(const record of records)if(record.format==='html')for(const page of record.pages)for(const element of page.elements)
    if(element.kind==='dead_zone')items.push({id:`R0-Q${items.length+1}`,url:page.url,element:element.id,action:element.action});
  if(!items.length)return null;
  const question=['❓ 原型死区确认（点了没反应的元素）',...items.map(item=>
    `${item.id} 【范围】页面 ${JSON.stringify(item.url)} 的元素 ${JSON.stringify(item.element)}（${JSON.stringify(item.action)}）没有响应：是原型还没做完、本期要做，还是本就不需要、明确不做？`),
  '回复方式：逐题写「R0-Q1 要做」或「R0-Q1 不做」'].join('\n');
  // Only this JS template quotes host-reported data; a host-written question gets no exemption.
  return inspectPrdAiDraftQuestion({status:'question',question,productDecisions:items.map(item=>({id:item.id,category:'scope'}))},{quotedData:true});
}
const inspectDecisions=(decisions,{minimum=0}={})=>{
  need(Array.isArray(decisions)&&decisions.length>=minimum,'prd_ai_draft_decisions_invalid');
  const seen=new Set();
  for(const item of decisions){
    shape(item,DECISION_FIELDS);
    need(decisionId(item.id)&&!seen.has(item.id),'prd_ai_draft_decision_id_invalid');seen.add(item.id);
    inspectCategory(item.category);
    need(nonempty(item.topic)&&nonempty(item.decision)&&PRD_DECISION_SOURCES.includes(item.source)
      &&Array.isArray(item.basis)&&item.basis.length>0&&item.basis.every(nonempty),'prd_ai_draft_decisions_invalid');
  }
  return decisions;
};
// An asked question is covered when a decision has its id or cites it in basis;
// an answered question can never silently leave the decision list.
const inspectCoverage=(decisions,asked)=>{
  for(const id of asked)need(decisions.some(item=>item.id===id||item.basis.some(text=>mentions(text,id))),'prd_ai_draft_decision_dropped');
};
// analyzed adds productDecisions covering every question asked so far; open
// questions go through question replies, never the analyzed list.
export function inspectPrdAiDraftAnalysis(reply,{asked=[]}={}){
  inspectDecisions(reply.productDecisions);
  need(Array.isArray(reply.openQuestions)&&reply.openQuestions.length===0,'prd_ai_draft_open_questions_forbidden');
  inspectCoverage(reply.productDecisions,asked);
  return reply.productDecisions;
}

// Strict and fail-closed (user decision 2026-12-01): the spec format is a small
// Markdown subset, not a Markdown renderer. Headings are "#" lines at column 0
// (an empty "##" is a heading too); decisions are column-0 "- " items or a
// column-0 table. Anything the subset cannot place for certain is not counted:
// fenced code is NOT_CONTENT; an indented "#" line (heading inside a list item)
// or a line that could be a setext underline ends the section; and a document
// with an HTML block outside fences yields nothing at all, since an HTML comment
// can hide any later line. Tab-indented lines need no rule: no heading, list item
// or table row counted here may start with a tab. The worst case is
// a valid but unusual spec reported as missing, never an unsupported line counted.
const NOT_CONTENT='\u0000';
const THEMATIC_BREAK=/^ {0,3}([-*_])([ \t]*\1){2,}[ \t]*$/;
// Markdown whitespace is space and tab only; String#trim would also drop NBSP and
// other Unicode spaces that Markdown keeps as text.
const bare=value=>value.replace(/^[ \t]+|[ \t]+$/g,'');
function section(content,name){
  const lines=[];let fence=null,level=null,previousText=false;
  const mark=()=>{if(level!==null)lines.push(NOT_CONTENT);};
  for(const line of content.replace(/^\uFEFF/,'').split(/\r\n|\r|\n/)){
    // Spaces only: a tab before a fence marker is code indentation, not a fence.
    const marker=line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if(fence===null&&marker&&!(marker[1][0]==='`'&&marker[2].includes('`'))){fence=marker[1];mark();previousText=false;continue;}
    if(fence!==null){
      // Only the same character, at least as long, with nothing after it, closes.
      if(marker&&marker[1][0]===fence[0]&&marker[1].length>=fence.length&&!bare(marker[2]))fence=null;
      mark();continue;
    }
    if(/^ {0,3}</.test(line))return [];
    if(!bare(line)){if(level!==null)lines.push(line);previousText=false;continue;}
    const heading=line.match(/^( {0,3})(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/);
    if(heading){
      // Any heading boundary (nested, closing, or a sibling matching section)
      // is a marker: lines of two sections never join into one table.
      mark();
      const depth=heading[2].length,text=(heading[3]??'').replace(/[ \t]+#+$/,'').replace(/^#+$/,'');
      if(heading[1]){level=null;previousText=false;continue;}
      if(level!==null&&depth<=level)level=null;
      if(level===null&&text.includes(name)){level=depth;lines.push(NOT_CONTENT);}
      previousText=false;continue;
    }
    if(previousText&&/^ {0,3}(=+|-+)[ \t]*$/.test(line)){mark();level=null;previousText=false;continue;}
    if(THEMATIC_BREAK.test(line)){mark();previousText=false;continue;}
    previousText=true;
    if(level!==null)lines.push(line);
  }
  return lines;
}
const read=(feature,name)=>feature.documents.find(doc=>doc.path===name)?.content??'';
// The approved bytes carry the decisions and the technical basis: each decision
// id and its exact decision text on one line of a requirements.md「范围与覆盖核对」,
// and each design.md has a section titled with「技术决策」(outside code) stating at least one decision.
// A table row: column 0, a pipe at both ends; cells split on unescaped pipes.
// A table row: column 0, a pipe at both ends, no HTML (a comment cell shows nothing);
// cells split on unescaped pipes.
const cells=line=>/^\|.*\|[ \t]*$/.test(line)&&!line.includes('<')?bare(line).slice(1,-1).split(/(?<!\\)\|/).map(bare):null;
// A decision line is exactly「- {id} {decision}（来源：…）」(or 出处：): a list item,
// the decision text verbatim, and only a source note after it — the text the card
// shows is the text the spec states.
const decisionLine=(line,item)=>{
  // Marker at column 0 and one space: not a sub-list item, not code inside a list.
  const match=line.match(/^[-*+] (?=\S)(.*?)（(?:来源|出处)[：:]\s*[^（）\s][^（）]*）\s*$/);
  return match!==null&&match[1].trim()===`${item.id} ${item.decision.trim()}`;
};
// Every gap, in check order: {key,code}. key names what is missing (a feature's
// technical-decision section, a decision line, an asked question id), so two
// batches can be compared gap by gap.
export function prdAiDraftSpecGaps(features,decisions,{asked=[]}={}){
  const gaps=[];
  for(const feature of features){
    const lines=section(read(feature,'design.md'),'技术决策');
    // The section states at least one decision: a column-0 table (header right after
    // a blank line or a block boundary, then separator and a first row, consecutive)
    // or a column-0 list item; an empty heading does not count. Any table counts (an
    // empty one first does not hide a later complete one).
    // Table: header, separator (every cell :?---:?) and a first row, consecutive,
    // the same number of cells, at least one non-empty data cell, and the header
    // right after a blank line or a block boundary.
    const table=lines.some((line,index)=>{
      const separator=cells(line),header=index>0?cells(lines[index-1]):null,first=cells(lines[index+1]??'');
      return separator&&header&&first&&separator.every(cell=>/^:?-{3,}:?$/.test(cell))
        &&header.length===separator.length&&first.length===separator.length&&first.some(Boolean)
        &&(index===1||!bare(lines[index-2])||lines[index-2]===NOT_CONTENT);
    });
    // List item: column 0, one space after the marker, then text.
    // A list item whose text opens a fence holds only code.
    if(!(table||lines.some(line=>/^[-*+] [^ \t]/.test(line)&&!/^[-*+] (`{3,}|~{3,})/.test(line)&&!THEMATIC_BREAK.test(line))))
      gaps.push({key:`${feature.directory}/design.md 技术决策`,code:'prd_ai_draft_design_basis_missing'});
  }
  const recorded=features.flatMap(feature=>section(read(feature,'requirements.md'),'范围与覆盖核对'));
  for(const item of decisions)if(!recorded.some(line=>decisionLine(line,item)))
    gaps.push({key:`决定 ${item.id}`,code:'prd_ai_draft_decision_not_recorded'});
  // Every question asked (analysis or planning) is cited where the decisions are written.
  for(const id of asked)if(!recorded.some(line=>mentions(line,id)))
    gaps.push({key:`题号 ${id}`,code:'prd_ai_draft_decision_not_recorded'});
  return gaps;
}
// A correction compared with the saved batch, gap by gap: a gap the saved batch
// did not have was introduced by the correction; a saved gap still open was not
// repaired by it. Both empty means the corrected batch passes.
export function prdAiDraftCorrectionGaps(saved,corrected,decisions,options={}){
  const after=prdAiDraftSpecGaps(corrected,decisions,options),before=new Set(prdAiDraftSpecGaps(saved,decisions,options).map(gap=>gap.key));
  return {introduced:after.filter(gap=>!before.has(gap.key)),unrepaired:after.filter(gap=>before.has(gap.key))};
}
export function inspectPrdAiDraftSpecs(features,decisions,options={}){
  const [first]=prdAiDraftSpecGaps(features,decisions,options);
  need(first===undefined,first?.code);
}
// Core fields only (user decision 2026-11-29): topic and basis wording may be
// refined in the summary; what was decided, by whom, and its category may not.
const DECISION_CORE=Object.freeze(['id','category','decision','source']);
const sameDecision=(a,b)=>DECISION_CORE.every(key=>a[key]===b[key]);
// Summary: the decision list keeps every analysed decision (core fields), covers every question asked, matches the approved bytes, and the AI
// draft summary names its basis per technical area.
export function inspectPrdAiDraftSummary({productDecisions,aiDraftSummary},{analysisDecisions,asked=[],documents}){
  inspectDecisions(productDecisions,{minimum:1});
  for(const original of analysisDecisions??[]){
    const listed=productDecisions.find(item=>item.id===original.id);
    need(listed&&sameDecision(listed,original),'prd_ai_draft_decision_dropped');
  }
  inspectCoverage(productDecisions,asked);
  inspectPrdAiDraftSpecs(documents,productDecisions,{asked});
  need(Array.isArray(aiDraftSummary)&&aiDraftSummary.length>0,'prd_ai_draft_summary_invalid');
  const areas=new Set();
  for(const item of aiDraftSummary){
    shape(item,['area','summary','basis']);
    need(PRD_TECHNICAL_AREAS.includes(item.area)&&nonempty(item.summary)&&Array.isArray(item.basis)
      &&item.basis.length>0&&item.basis.every(nonempty),'prd_ai_draft_summary_invalid');
    areas.add(item.area);
  }
  need(areas.has('task_split'),'prd_ai_draft_summary_missing_area');
  if(documents.some(feature=>feature.documents.some(doc=>doc.path==='test-cases.json')))
    need(areas.has('test_cases'),'prd_ai_draft_summary_missing_area');
  const pending=productDecisions.filter(item=>item.source==='ai_default').length;
  return json({policy:PRD_AI_DRAFT_POLICY,productDecisions,pendingConfirmation:pending,aiDraftSummary});
}
// What the human checks for an AI-drafted batch: product tradeoffs and the draft
// direction. Technical consistency stays with self-check and independent review.
export const PRD_AI_DRAFT_CHECKLIST=Object.freeze(['产品取舍决策逐项确认（含 AI 默认待拍板项）','交付形态符合需求',
  '范围（本期做/明确不做）符合预期','上线门槛与验收标准可以接受','AI 起草摘要方向无误（技术细节已由自检与独立审查把关）']);

export const PRD_AI_DRAFT_ANALYZE_INSTRUCTIONS=' AI-DRAFT SESSION (references/ai-draft.md): ask the user only product tradeoffs, including the UI baseline tier when a prototype exists (categories: '
  +PRD_PRODUCT_CATEGORIES.join(', ')+'). Draft every technical detail yourself (interfaces, data structures, task split, test cases, technology choices without a product tradeoff) with its basis; never ask about them. A question reply is {status:question,question,productDecisions:[{id,category}]}: one label per question asked, every round number shown (RN-QN, RN-DN) is labelled, and a question id is never reused in the session. Ask only blocking product decisions; non-blocking product defaults are recorded, not asked. analyzed keeps openQuestions [] and adds productDecisions:[{id,category,topic,decision,source:user|document|ai_default,basis:[evidence or answer reference]}] covering every product decision; each question already asked is covered by a decision with its id or citing it in basis (ai_default = your recommended default the user confirms at approval).';
export const PRD_AI_DRAFT_PLAN_INSTRUCTIONS=' AI-DRAFT SESSION (references/ai-draft.md): draft all technical details yourself; each design.md has a「技术决策」section (table 决策|选项|理由 or list, at least one decision, outside code fences) whose reasons cite the requirement, code path or map reference. In requirements.md「## 范围与覆盖核对」write one list item per product decision exactly as「- {id} {decision}（来源：{question ids/basis}）」(source note required, nothing after it), and cite every question id asked. Once the design is accepted, ask no new question. A question is only for a product tradeoff: {status:question,question,productDecisions:[{id,category}]} with product categories ('
  +PRD_PRODUCT_CATEGORIES.join(', ')+'); never ask about interfaces, data structures, task split, test cases or technology choices.';
export const PRD_AI_DRAFT_CORRECT_INSTRUCTIONS=' AI-DRAFT SESSION (references/ai-draft.md): keep every product decision line in requirements.md「## 范围与覆盖核对」and the design.md「## 技术决策」table rows; a correction that changes a technical decision updates its row and basis.';
// Appended after PRD_AI_DRAFT_PLAN_INSTRUCTIONS once the design is accepted: it
// overrides the shared task-generation text that still says to ask when needed.
export const PRD_AI_DRAFT_AFTER_DESIGN_INSTRUCTIONS=' The design is accepted: this overrides any earlier instruction to ask — do not return {status:question}; decide what the accepted requirements leave open and list remaining product tradeoffs under tasks.md「风险点」for human review.';
export const PRD_AI_DRAFT_SUMMARY_INSTRUCTIONS=' AI-DRAFT SESSION (references/ai-draft.md): also return productDecisions (every analysed decision with id/category/decision/source unchanged plus later product decisions; every question asked is covered; each written exactly as「- {id} {decision}（来源：…）」in a current requirements.md「范围与覆盖核对」) and aiDraftSummary:[{area:'
  +PRD_TECHNICAL_AREAS.join('|')+',summary,basis:[specific references]}] including task_split, and test_cases when a test-cases.json exists.';
