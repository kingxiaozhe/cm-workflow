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

// Body lines (outside fenced and indented code) of every heading, any level 1-6
// (ATX "#" or setext "===" / "---" under a paragraph), whose text contains name,
// up to the next heading of the same or a higher level. Code, paragraph
// continuation text and setext heading text become NOT_CONTENT markers, so they
// never count as a list item or table row, and source contiguity is preserved.
const NOT_CONTENT='\u0000';
// Leading columns, a tab advancing to the next multiple of 4 (CommonMark).
const indentOf=line=>{let width=0;for(const char of line){if(char===' ')width++;else if(char==='\t')width+=4-width%4;else break;}return width;};
const LIST_ITEM=/^\s{0,3}([-*+]|\d+[.)])(\s|$)/;
function section(content,name){
  const lines=[];let fence=null,level=null;
  const push=line=>{if(level!==null)lines.push(line);};
  // inList: a list item is open, so deeper lines (and setext underlines) belong to
  // it. para: the open paragraph, a setext heading candidate, with the indexes of
  // its lines already pushed. Indented code needs no state of its own: every 4+
  // indented line outside a list is a marker, and a blank line ends any paragraph.
  let inList=false,afterBlank=true,para=null;
  const boundary=(depth,text)=>{
    // Any heading boundary (nested, closing, or a sibling matching section)
    // is a marker: lines of two sections never join into one table.
    if(level!==null)lines.push(NOT_CONTENT);
    if(level!==null&&depth<=level)level=null;
    if(level===null&&text.includes(name)){level=depth;lines.push(NOT_CONTENT);}
    inList=false;afterBlank=true;para=null;
  };
  for(const line of content.split('\n')){
    const marker=line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if(fence===null&&marker&&!(marker[1][0]==='`'&&marker[2].includes('`'))){
      fence=marker[1];push(NOT_CONTENT);para=null;afterBlank=false;continue;}
    if(fence!==null){
      // Only the same character, at least as long, with nothing after it, closes.
      if(marker&&marker[1][0]===fence[0]&&marker[1].length>=fence.length&&!marker[2].trim())fence=null;
      push(NOT_CONTENT);continue;
    }
    if(!line.trim()){push(line);afterBlank=true;para=null;continue;}
    const indent=indentOf(line);
    if(indent>=4&&!inList){
      // Under an open paragraph it is lazy paragraph text; otherwise it is code.
      // Either way it is not a list item or table row.
      if(para&&!afterBlank){para.text+=' '+line.trim();para.at.push(lines.length);}
      push(NOT_CONTENT);afterBlank=false;continue;
    }
    const heading=line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if(heading){boundary(heading[1].length,heading[2]);continue;}
    const underline=para!==null&&!para.inList&&line.match(/^\s{0,3}(=+|-+)\s*$/);
    if(underline){
      for(const at of para.at)if(at<lines.length)lines[at]=NOT_CONTENT;
      boundary(underline[1][0]==='='?1:2,para.text);continue;
    }
    if(LIST_ITEM.test(line)&&indent<4){inList=true;para=null;}
    else{
      // A paragraph back at the margin after a blank line ends the list.
      if(afterBlank&&indent<2)inList=false;
      if(/^\s*\|/.test(line))para=null;
      else if(para&&!afterBlank){para.text+=' '+line.trim();para.at.push(lines.length);}
      else para={text:line.trim(),at:[lines.length],inList};
    }
    afterBlank=false;push(line);
  }
  return lines;
}
const read=(feature,name)=>feature.documents.find(doc=>doc.path===name)?.content??'';
// The approved bytes carry the decisions and the technical basis: each decision
// id and its exact decision text on one line of a requirements.md「范围与覆盖核对」,
// and each design.md has a section titled with「技术决策」(outside code) stating at least one decision.
const row=line=>/^\s*\|.*\S.*\|\s*$/.test(line);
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
    // The section states at least one decision: a table (header, separator and a
    // first row consecutive) or a list item; an empty heading does not count.
    // Any table counts (an empty one first does not hide a later complete one).
    const table=lines.some((line,index)=>index>0&&/^\s*\|(\s*:?-{3,}:?\s*\|)+\s*$/.test(line)
      &&row(lines[index-1])&&row(lines[index+1]??''));
    if(!(table||lines.some(line=>/^\s*([-*+]|\d+[.)])\s+\S/.test(line))))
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
