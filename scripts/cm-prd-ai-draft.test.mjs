import test from 'node:test';
import {requirePrdDesignRiskKept} from '../runtime/js/cm-prd/design-risk.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {inspectPrdAiDraftQuestion,inspectPrdAiDraftAnalysis,inspectPrdAiDraftSummary,PRD_AI_DRAFT_POLICY,
  PRD_AI_DRAFT_CHECKLIST,prdAiDraftCorrectionGaps,inspectPrdAiDraftNewQuestion,inspectPrdAiDraftSpecs,prdAiDraftDeadZoneQuestion} from '../runtime/js/cm-prd/ai-draft.mjs';
import {openPrdSession} from '../runtime/js/cm-prd/session.mjs';
import {createCmPrdAnalysis} from '../runtime/js/cm-prd/analysis.mjs';
import {createPrdSummaryOwner} from '../runtime/js/cm-prd/summary.mjs';
import {preparePrdReview} from '../runtime/js/cm-prd/review-preparation.mjs';
import {claimPrdReview} from './cm-prd-review-gate.mjs';
import {publishPrdReview} from '../runtime/js/cm-prd/review-publication.mjs';
import {recordPrdHostDisposition} from '../runtime/js/cm-prd/review-disposition.mjs';
import {savePrdDesign} from '../runtime/js/cm-prd/draft-save.mjs';
import {runPrdHostReview} from '../runtime/js/cm-prd/review-host.mjs';
import {inspectPrdFindings} from '../runtime/js/cm-prd/review-findings.mjs';
import {AI_DRAFT_DECISION,AI_DRAFT_REQUIREMENTS_NOTE,AI_DRAFT_DESIGN_BASIS,aiDraftAnalyzed,aiDraftQuestion,
  aiDraftSummaryFields,withAiDraftSections} from './cm-prd-ai-draft-fixture.mjs';
import {createHash} from 'node:crypto';
const FIXTURE_TIMEOUT_MS=Number(process.env.CM_TEST_FIXTURE_TIMEOUT_MS??180000);
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const sha=content=>createHash('sha256').update(content).digest('hex');
const isolatedHome=fs.mkdtempSync(path.join(os.tmpdir(),'cm-ai-draft-home-'));
process.env.CM_WORKFLOW_HOME=isolatedHome;process.on('exit',()=>fs.rmSync(isolatedHome,{recursive:true,force:true}));
const code=pattern=>error=>pattern.test(error.code??error.message);
function project(t){
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-prd-ai-draft-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  for(const name of ['docs','mirror'])fs.mkdirSync(path.join(dir,name));
  fs.writeFileSync(path.join(dir,'docs/input.md'),'Synthetic requirement');
  return {dir,entry:{skillDir:path.join(root,'skills/cm-prd'),project:dir,specs:dir}};
}

test('questions in an AI-draft session are labelled product tradeoffs; technical questions are refused',()=>{
  assert.doesNotThrow(()=>inspectPrdAiDraftQuestion(aiDraftQuestion('谁在用？')));
  for(const category of ['interface','data_model','task_split','test_cases','architecture'])
    assert.throws(()=>inspectPrdAiDraftQuestion(aiDraftQuestion('接口用 REST 还是 GraphQL？','R1-Q1',category)),
      code(/prd_technical_question_forbidden/),category);
  assert.throws(()=>inspectPrdAiDraftQuestion({status:'question',question:'Who uses it?'}),code(/prd_ai_draft_question_unlabelled/));
  // An extra round number in the text without a label is an unlabelled question.
  assert.throws(()=>inspectPrdAiDraftQuestion({status:'question',question:'R1-Q1 谁在用？\nR1-Q2 用 Redis 还是 PostgreSQL？',
    productDecisions:[{id:'R1-Q1',category:'target_users'}]}),code(/prd_ai_draft_question_unlabelled/));
  assert.throws(()=>inspectPrdAiDraftQuestion({status:'question',question:'谁在用？',productDecisions:[]}),code(/prd_ai_draft_question_unlabelled/));
  // Relaxed (user decision 2026-11-29): the shown text need not repeat the label.
  assert.doesNotThrow(()=>inspectPrdAiDraftQuestion({status:'question',question:'谁在用？',productDecisions:[{id:'R1-Q1',category:'target_users'}]}));
  assert.throws(()=>inspectPrdAiDraftQuestion(aiDraftQuestion('谁在用？','R1-Q1','vibes')),code(/prd_ai_draft_category_invalid/));
  assert.throws(()=>inspectPrdAiDraftQuestion({status:'question',question:'R1-Q10 谁在用？',productDecisions:[{id:'R1-Q1',category:'target_users'}]}),
    code(/prd_ai_draft_question_unlabelled/),'a round number shown (R1-Q10) is still labelled; R1-Q1 is not R1-Q10');
  const analyzed=decisions=>({openQuestions:[],productDecisions:decisions});
  assert.throws(()=>inspectPrdAiDraftAnalysis(analyzed([{...AI_DRAFT_DECISION,category:'interface'}])),code(/prd_technical_question_forbidden/));
  assert.throws(()=>inspectPrdAiDraftAnalysis(analyzed([{...AI_DRAFT_DECISION,basis:[]}])),code(/prd_ai_draft_decisions_invalid/));
  assert.throws(()=>inspectPrdAiDraftAnalysis(analyzed([AI_DRAFT_DECISION,AI_DRAFT_DECISION])),code(/prd_ai_draft_decision_id_invalid/));
  // Open questions go through labelled question replies, never the analyzed list.
  assert.throws(()=>inspectPrdAiDraftAnalysis({openQuestions:['用 Redis 还是 PostgreSQL？'],productDecisions:[AI_DRAFT_DECISION]}),code(/prd_ai_draft_open_questions_forbidden/));
  // An answered question cannot leave the list: R1-Q2 must be a decision id or cited in basis.
  assert.throws(()=>inspectPrdAiDraftAnalysis(analyzed([]),{asked:['R1-Q1']}),code(/prd_ai_draft_decision_dropped/));
  assert.throws(()=>inspectPrdAiDraftAnalysis(analyzed([AI_DRAFT_DECISION]),{asked:['R1-Q1','R1-Q2']}),code(/prd_ai_draft_decision_dropped/));
  assert.doesNotThrow(()=>inspectPrdAiDraftAnalysis(analyzed([AI_DRAFT_DECISION]),{asked:['R1-Q1']}));
});

const documents=(extra={})=>[{directory:'1.guide',name:'guide',documents:[
  {path:'requirements.md',content:'## 功能需求\n1. [F-001] Guide'+(extra.requirements??AI_DRAFT_REQUIREMENTS_NOTE)},
  {path:'design.md',content:'## 方案摘要\nGuide'+(extra.design??AI_DRAFT_DESIGN_BASIS)},
  ...(extra.cases?[{path:'test-cases.json',content:'{"cases":[]}'}]:[])]}];
test('the decision list keeps every analysed decision, is written into requirements and names technical basis',()=>{
  const card=inspectPrdAiDraftSummary(aiDraftSummaryFields(),{analysisDecisions:[AI_DRAFT_DECISION],documents:documents()});
  assert.equal(card.pendingConfirmation,0);assert.equal(card.productDecisions[0].id,'PD-1');
  const fields=aiDraftSummaryFields();
  const later={id:'PD-2',category:'experience_priority',topic:'UI 基准',decision:'结构基准',source:'ai_default',basis:['原型首页']};
  assert.equal(inspectPrdAiDraftSummary({...fields,productDecisions:[...fields.productDecisions,later]},
    {analysisDecisions:[AI_DRAFT_DECISION],documents:documents({requirements:AI_DRAFT_REQUIREMENTS_NOTE+'\n- PD-2 结构基准（来源：原型首页）'})}).pendingConfirmation,1);
  const refused=(value,options,pattern)=>assert.throws(()=>inspectPrdAiDraftSummary(value,{analysisDecisions:[AI_DRAFT_DECISION],documents:documents(),...options}),code(pattern));
  refused({...fields,productDecisions:[]},{},/prd_ai_draft_decisions_invalid/);
  refused({...fields,productDecisions:[{...AI_DRAFT_DECISION,id:'PD-9'}]},{documents:documents({requirements:'\nPD-9'})},/prd_ai_draft_decision_dropped/);
  refused({...fields,productDecisions:[{...AI_DRAFT_DECISION,decision:'只做一半'}]},{},/prd_ai_draft_decision_dropped/);
  refused(fields,{documents:documents({requirements:''})},/prd_ai_draft_decision_not_recorded/);
  refused(fields,{documents:documents({requirements:'\nPD-12 另一条决定'})},/prd_ai_draft_decision_not_recorded/);
  refused(fields,{documents:documents({design:''})},/prd_ai_draft_design_basis_missing/);
  refused({...fields,aiDraftSummary:[{area:'interface',summary:'REST',basis:['design.md']}]},{},/prd_ai_draft_summary_missing_area/);
  refused(fields,{documents:documents({cases:true})},/prd_ai_draft_summary_missing_area/);
  refused({...fields,aiDraftSummary:[{area:'task_split',summary:'拆分',basis:[]}]},{},/prd_ai_draft_summary_invalid/);
  assert.doesNotThrow(()=>inspectPrdAiDraftSummary(aiDraftSummaryFields({testCases:true}),
    {analysisDecisions:[AI_DRAFT_DECISION],documents:documents({cases:true})}));
});

test('the approved bytes must carry each decision text and a real technical-decision table',()=>{
  const fields=aiDraftSummaryFields();
  const refused=(extra,pattern)=>assert.throws(()=>inspectPrdAiDraftSummary(fields,{analysisDecisions:[AI_DRAFT_DECISION],documents:documents(extra)}),code(pattern));
  // Same id, opposite decision: the card would show one thing and the approved spec another.
  refused({requirements:'\n\n## 范围与覆盖核对\n\n- PD-1 只导出 JSON'},/prd_ai_draft_decision_not_recorded/);
  // The id and text outside「范围与覆盖核对」do not count.
  refused({requirements:'\n\n## 开放问题\n\n- PD-1 按需求文档范围交付'},/prd_ai_draft_decision_not_recorded/);
  refused({design:'\n```markdown\n## 技术决策\n| 决策 | 选项 | 理由 |\n| --- | --- | --- |\n| a | b | c |\n```'},/prd_ai_draft_design_basis_missing/);
  refused({design:'\n## 技术决策\n| 决策 | 选项 | 理由 |\n| --- | --- | --- |\n'},/prd_ai_draft_design_basis_missing/);
  // A heading inside a fence is example text even when a real table follows the fence.
  refused({design:'\n```markdown\n## 技术决策\n```\n| 决策 | 选项 | 理由 |\n| --- | --- | --- |\n| a | b | c |'},/prd_ai_draft_design_basis_missing/);
  refused({design:'\n## 技术决策\n\n待补'},/prd_ai_draft_design_basis_missing/);
  // Field order is not content: a reordered identical decision is the same decision.
  const reordered=Object.fromEntries(Object.entries(AI_DRAFT_DECISION).reverse());
  assert.doesNotThrow(()=>inspectPrdAiDraftSummary({...fields,productDecisions:[reordered]},{analysisDecisions:[AI_DRAFT_DECISION],documents:documents()}));
  // Relaxed to core fields: topic and basis may be reworded; id, category, decision and source may not.
  assert.doesNotThrow(()=>inspectPrdAiDraftSummary({...fields,productDecisions:[{...AI_DRAFT_DECISION,topic:'交付范围',basis:['docs/input.md 第 1 行','R1-Q1']}]},
    {analysisDecisions:[AI_DRAFT_DECISION],documents:documents()}));
  for(const changed of [{source:'ai_default'},{category:'launch_gate'}])
    assert.throws(()=>inspectPrdAiDraftSummary({...fields,productDecisions:[{...AI_DRAFT_DECISION,...changed}]},
      {analysisDecisions:[AI_DRAFT_DECISION],documents:documents()}),code(/prd_ai_draft_decision_dropped/),JSON.stringify(changed));
  // Relaxed heading: any level, any title containing 技术决策; a list states decisions too.
  for(const design of ['\n### 技术决策\n- 文档结构：单页（docs/input.md）','\n## 4. 技术决策与依据'+AI_DRAFT_DESIGN_BASIS.replace('\n## 技术决策','')])
    assert.doesNotThrow(()=>inspectPrdAiDraftSummary(fields,{analysisDecisions:[AI_DRAFT_DECISION],documents:documents({design})}),design);
  // A question asked while planning must also reach the card.
  assert.throws(()=>inspectPrdAiDraftSummary(fields,{analysisDecisions:[AI_DRAFT_DECISION],asked:['R1-Q1','R2-Q1'],documents:documents()}),
    code(/prd_ai_draft_decision_dropped/));
});

test('a draft without the decisions or the technical basis is refused when it arrives, not at the summary',async t=>{
  const {entry}=project(t);
  const draft=docs=>({status:'draft',summary:'Draft',features:[{name:'guide',testCasesReason:'no_observable_behavior',documents:docs}]});
  const plain=[{path:'requirements.md',content:'## 功能需求\n1. [F-001] Guide\n- [ ] [AC-001] Document setup.'},
    {path:'design.md',content:'## 方案摘要\nGuide'},{path:'tasks.md',content:'- [ ] T-001: Update guide\n  - 范围: `README.md`'}];
  const make=(aiDraft,reply)=>createCmPrdAnalysis({input:entry,runtime:'codex',record:async()=>{},aiDraft:()=>aiDraft,
    analyze:async()=>aiDraft?aiDraftAnalyzed({status:'analyzed',summary:'x',sourcePaths:['docs/input.md'],openQuestions:[]})
      :{status:'analyzed',summary:'x',sourcePaths:['docs/input.md'],openQuestions:[]},generate:async()=>reply});
  const missing=make(PRD_AI_DRAFT_POLICY,draft(plain));await missing.advance('Analyze');
  await assert.rejects(missing.plan('Draft'),code(/prd_ai_draft_design_basis_missing/));assert.equal(missing.status().draft,null);
  const unrecorded=make(PRD_AI_DRAFT_POLICY,draft(plain.map(doc=>doc.path==='design.md'?{...doc,content:doc.content+AI_DRAFT_DESIGN_BASIS}:doc)));
  await unrecorded.advance('Analyze');await assert.rejects(unrecorded.plan('Draft'),code(/prd_ai_draft_decision_not_recorded/));
  const ok=make(PRD_AI_DRAFT_POLICY,draft(withAiDraftSections(plain)));await ok.advance('Analyze');
  assert.equal((await ok.plan('Draft')).stage,'draft_ready');
  // The original contract is unchanged for a session without the field.
  const legacy=make(null,draft(plain));await legacy.advance('Analyze');assert.equal((await legacy.plan('Draft')).stage,'draft_ready');
});

test('an AI-draft session asks prototype dead zones as labelled scope questions built from the element record',async t=>{
  const {dir,entry}=project(t);fs.writeFileSync(path.join(dir,'docs/prototype.html'),'<button>Export</button>');
  let analyzed=0;const materials=sources=>({status:'processed',records:sources.map(source=>({path:source.path,sha256:source.sha256,format:'html',
    pages:[{url:'prototype.html',interactiveCount:1,evidence:'synthetic enumeration',elements:[{id:'export-btn',action:'click',result:'no response',
      kind:'dead_zone',screenshot:'synthetic.png',question:'Redis 还是 PostgreSQL？'}]}]}))});
  const make=aiDraft=>createCmPrdAnalysis({input:entry,runtime:'codex',record:async()=>{},aiDraft:()=>aiDraft,
    processMaterials:async payload=>materials(payload.sources),analyze:async()=>{analyzed++;return null;}});
  const fresh=make(PRD_AI_DRAFT_POLICY),asked=await fresh.advance('Analyze');
  assert.equal(asked.stage,'awaiting_user');assert.equal(analyzed,0);
  assert.deepEqual(asked.result.productDecisions,[{id:'R0-Q1',category:'scope'}]);
  assert.match(asked.result.question,/R0-Q1 【范围】.*"export-btn"/);assert.doesNotMatch(asked.result.question,/Redis/);
  // The legacy session keeps the host-written question.
  assert.equal((await make(null).advance('Analyze')).result.question,'Redis 还是 PostgreSQL？');
});

test('round 2: the card text is the spec text, fences close like Markdown, no extra or reused questions',()=>{
  const csv={...AI_DRAFT_DECISION,decision:'只导出 CSV'};
  const spec=line=>[{directory:'1.guide',documents:[{path:'requirements.md',content:`## 范围与覆盖核对\n\n${line}`},
    {path:'design.md',content:'## 技术决策'+AI_DRAFT_DESIGN_BASIS.replace('\n## 技术决策','')}]}];
  assert.doesNotThrow(()=>inspectPrdAiDraftSpecs(spec('- PD-1 只导出 CSV（来源：R1-Q1）'),[csv]));
  // Round 3: no list marker, no source note, or a trailing note that is not a source all fail too.
  for(const line of ['- PD-1 只导出 CSV 和 JSON','- PD-1 禁止「只导出 CSV」，必须同时支持 JSON','- PD-1【范围】只导出 CSV',
    'PD-1 只导出 CSV（来源：R1-Q1）','- PD-1 只导出 CSV','- PD-1 只导出 CSV（实际也支持 JSON）','- PD-1 只导出 CSV（来源：R1-Q1）（实际也支持 JSON）'])
    assert.throws(()=>inspectPrdAiDraftSpecs(spec(line),[csv]),code(/prd_ai_draft_decision_not_recorded/),line);
  const design=content=>[{directory:'1.guide',documents:[{path:'requirements.md',content:'## 范围与覆盖核对\n\n- PD-1 只导出 CSV（来源：R1-Q1）'},{path:'design.md',content}]}];
  const table='| 决策 | 选项 | 理由 |\n| --- | --- | --- |\n| a | b | c |';
  // A four-backtick fence is not closed by a three-backtick line inside it.
  assert.throws(()=>inspectPrdAiDraftSpecs(design('````markdown\n```\n## 技术决策\n'+table+'\n````'),[csv]),code(/prd_ai_draft_design_basis_missing/));
  assert.doesNotThrow(()=>inspectPrdAiDraftSpecs(design('````markdown\n```\nexample\n```\n````\n## 技术决策\n'+table),[csv]));
  // The first data row follows the separator directly; a later pipe line in prose does not count.
  assert.throws(()=>inspectPrdAiDraftSpecs(design('## 技术决策\n| 决策 | 选项 | 理由 |\n| --- | --- | --- |\n\n正文\n| x |'),[csv]),code(/prd_ai_draft_design_basis_missing/));
  // Round 3: a table stays contiguous in the source; fenced lines between separator and row break it.
  assert.throws(()=>inspectPrdAiDraftSpecs(design('## 技术决策\n| 决策 | 选项 | 理由 |\n| --- | --- | --- |\n```\nx\n```\n| a | b | c |'),[csv]),code(/prd_ai_draft_design_basis_missing/));
  assert.throws(()=>inspectPrdAiDraftSpecs(design('## 技术决策\n| 决策 | 选项 | 理由 |\n| --- | --- | --- |\n### 细节\n| a | b | c |'),[csv]),code(/prd_ai_draft_design_basis_missing/));
  // Round 4: an empty source, or a line Markdown shows as an indented code block, is not a decision line.
  for(const line of ['- PD-1 只导出 CSV（来源：）','- PD-1 只导出 CSV（来源：  ）'])
    assert.throws(()=>inspectPrdAiDraftSpecs(spec(line),[csv]),code(/prd_ai_draft_decision_not_recorded/),line);
  assert.throws(()=>inspectPrdAiDraftSpecs(spec('\n    - PD-1 只导出 CSV（来源：R1-Q1）'),[csv]),code(/prd_ai_draft_decision_not_recorded/));
  // Round 6: the three list markers -, * and + are all accepted.
  for(const marker of ['-','*','+'])
    assert.doesNotThrow(()=>inspectPrdAiDraftSpecs(spec(`${marker} PD-1 只导出 CSV（来源：R1-Q1）`),[csv]),marker);
  // Round 5: a sub-list item, or code inside a list item, is not a top-level decision line.
  for(const line of ['- 示例\n  - PD-1 只导出 CSV（来源：R1-Q1）','-     PD-1 只导出 CSV（来源：R1-Q1）'])
    assert.throws(()=>inspectPrdAiDraftSpecs(spec(line),[csv]),code(/prd_ai_draft_decision_not_recorded/),line);
  // Round 4: a sibling「技术决策」heading does not join two sections into one table.
  assert.throws(()=>inspectPrdAiDraftSpecs(design('## 技术决策\n| 决策 | 选项 | 理由 |\n## 第二组技术决策\n| --- | --- | --- |\n| a | b | c |'),[csv]),
    code(/prd_ai_draft_design_basis_missing/));
  // Strict, fail-closed format (user decision 2026-12-01, after three review rounds
  // kept finding Markdown corners): only "#" headings, column-0 list items and
  // column-0 tables count; anything the subset cannot place for certain is missing.
  const requirements=content=>[{directory:'1.guide',documents:[{path:'requirements.md',content},
    {path:'design.md',content:'## 技术决策\n\n- 文档结构：单页'}]}];
  for(const content of ['## 技术决策\n\n    - 文档结构：单页（需求第 2 节）','## 技术决策\n\n    '+table.replaceAll('\n','\n    '),
    '## 技术决策\n\t- 文档结构：单页','## 技术决策\n说明\n    - 文档结构：单页','## 技术决策\n\n-\n      - 采用 SQLite。理由：需求 §2。',
    '## 技术决策\n\n-\n      '+table.replaceAll('\n','\n      '),'## 技术决策\n\n<details>\n- 采用 SQLite\n</details>',
    '## 技术决策\n\n> - 采用 SQLite','## 技术决策\n\n说明\n'+table,
    '## 技术决策\n\n    | 决策 | 选项 |\n| --- | --- |\n    | a | b |',
    // setext headings are outside the subset: they never open a section and end the current one
    '技术决策\n========\n\n- 文档结构：单页','技术决策\n与依据\n--------\n- 采用 SQLite。理由：需求 §2。',
    '## 技术决策\n\n其他说明\n--------\n- 文档结构：单页','# 设计\n\n    示例\n    技术决策\n---\n- 配置示例'])
    assert.throws(()=>inspectPrdAiDraftSpecs(design(content),[csv]),code(/prd_ai_draft_design_basis_missing/),JSON.stringify(content));
  for(const content of ['## 范围与覆盖核对\n\n- 说明\n***\n其他说明\n---\n- PD-1 只导出 CSV（来源：R1-Q1）',
    '> # 范围与覆盖核对\n其他说明\n---\n- PD-1 只导出 CSV（来源：R1-Q1）','# 需求\n\n    示例\n    范围与覆盖核对\n---\n- PD-1 只导出 CSV（来源：R1-Q1）',
    '## 范围与覆盖核对\n\n- 说明\n  仅供参考\n  ---\n- PD-1 只导出 CSV（来源：R1-Q1）'])
    assert.throws(()=>inspectPrdAiDraftSpecs(requirements(content),[csv]),code(/prd_ai_draft_decision_not_recorded/),JSON.stringify(content));
  for(const content of ['## 技术决策\n\n- 文档结构：单页\n\n    理由：需求第 2 节','# 设计\n\n## 技术决策\n\n'+table,
    '## 技术决策\n\n- 文档结构：单页\n---\n- 其他','## 技术决策\n\n> 已核对\n\n- 文档结构：单页','## 技术决策\n\n```\nx\n```\n'+table])
    assert.doesNotThrow(()=>inspectPrdAiDraftSpecs(design(content),[csv]),JSON.stringify(content));
  assert.doesNotThrow(()=>inspectPrdAiDraftSpecs(requirements('## 范围与覆盖核对\n\n> 来源已核对\n\n- PD-1 只导出 CSV（来源：R1-Q1）'),[csv]));
  // Strict review round 1 (2026-12-01): HTML and tabs poison the document, empty and
  // indented "#" lines are boundaries, only "- " items and well-formed tables count.
  for(const content of ['<!-- 上一版\n\n## 范围与覆盖核对\n\n- PD-1 只导出 CSV（来源：R1-Q1）\n\n-->',
    '## 范围与覆盖核对\n\n##\n\n- PD-1 只导出 CSV（来源：R1-Q1）','- 归档示例\n  ## 范围与覆盖核对\n\n- PD-1 只导出 CSV（来源：R1-Q1）',
    '\t## 范围与覆盖核对\n\n- PD-1 只导出 CSV（来源：R1-Q1）','## 范围与覆盖核对\n\n- PD-1 只导出 CSV（来源：R1-Q1）\n\n<pre>\n\nx\n</pre>',
    '## 范围与覆盖核对\n\n| 编号 | 决定 | 来源 |\n| --- | --- | --- |\n| PD-1 | 只导出 CSV | R1-Q1 |'])
    assert.throws(()=>inspectPrdAiDraftSpecs(requirements(content),[csv]),code(/prd_ai_draft_decision_not_recorded/),JSON.stringify(content));
  for(const content of ['## 技术决策\n\n```\n示例\n\t```\n- 采用 SQLite。理由：需求 §2。\n```','## 技术决策\n\n- - -',
    '## 技术决策\n\n下面是示例编号。\n2. 采用 SQLite。理由：需求 §2。','## 技术决策\n\n-     采用 SQLite。理由：需求 §2。',
    '## 技术决策\n\n| 决策 | 理由 |\n| --- |\n| SQLite | 需求 §2 |','## 技术决策\n\n| 决策 | 理由 |\n| --- | --- |\n|   |   |',
    '## 技术决策\n\n决策 | 理由\n--- | ---\nSQLite | 需求 §2','## 技术决策\n\n| 决策 | 理由 |\n| -- | -- |\n| SQLite | 需求 §2 |'])
    assert.throws(()=>inspectPrdAiDraftSpecs(design(content),[csv]),code(/prd_ai_draft_design_basis_missing/),JSON.stringify(content));
  // Strict review round 2: a BOM or CRLF line ends do not change what is counted, and
  // a setext underline may end with a tab.
  assert.throws(()=>inspectPrdAiDraftSpecs(requirements('\uFEFF<!-- 上一版\n\n## 范围与覆盖核对\n\n- PD-1 只导出 CSV（来源：R1-Q1）\n\n-->'),[csv]),
    code(/prd_ai_draft_decision_not_recorded/));
  assert.throws(()=>inspectPrdAiDraftSpecs(design('## 技术决策\n\n旧版示例\n---\t\n\n- 采用 SQLite。理由：需求 §2。'),[csv]),code(/prd_ai_draft_design_basis_missing/));
  for(const content of ['## 技术决策\r\n\r\n- 采用 SQLite。理由：需求 §2。\r\n','## 技术决策\r\n\r\n| 决策 | 选项 | 理由 |\r\n| --- | --- | --- |\r\n| 存储 | SQLite | 需求 §2 |\r\n'])
    assert.doesNotThrow(()=>inspectPrdAiDraftSpecs(design(content),[csv]),JSON.stringify(content));
  assert.doesNotThrow(()=>inspectPrdAiDraftSpecs(requirements('\uFEFF## 范围与覆盖核对\r\n\r\n- PD-1 只导出 CSV（来源：R1-Q1）\r\n'),[csv]));
  // Only space and tab are Markdown whitespace; a fence inside a list item is code;
  // a comment-only cell shows nothing.
  for(const content of ['## 技术决策\n\n```\n示例\n```\u00A0\n- 采用 SQLite。理由：需求 §2。\n```','## 技术决策\n\n- -\t-',
    '## 技术决策\n\n- ```\n  采用 SQLite。理由：需求 §2。\n  ```','## 技术决策\n\n| 决策 | 理由 |\n|\u00A0--- | --- |\n| SQLite | 需求 §2 |',
    '## 技术决策\n\n| 决策 |\n| --- |\n| <!-- SQLite --> |'])
    assert.throws(()=>inspectPrdAiDraftSpecs(design(content),[csv]),code(/prd_ai_draft_design_basis_missing/),JSON.stringify(content));
  assert.doesNotThrow(()=>inspectPrdAiDraftSpecs(design('## 技术决策\n\n* 采用 SQLite。理由：需求 §2。'),[csv]));
  // Fenced examples may contain HTML and tabs; only lines outside fences poison the document.
  assert.doesNotThrow(()=>inspectPrdAiDraftSpecs(design('## 技术决策\n\n```html\n<div>\n\tx\n</div>\n```\n\n- 采用 SQLite。理由：需求 §2。'),[csv]));
  assert.doesNotThrow(()=>inspectPrdAiDraftSpecs(design('## 技术决策 ##\n\n| 决策 | 理由 |\n| :--- | ---: |\n| SQLite | 需求 §2 |'),[csv]));
  // An empty first table does not hide a later complete one.
  assert.doesNotThrow(()=>inspectPrdAiDraftSpecs(design('## 技术决策\n| 决策 | 理由 |\n| --- | --- |\n\n'+table),[csv]));
  // A quoted round number in a host-written question is still shown, so it needs a label.
  assert.throws(()=>inspectPrdAiDraftQuestion({status:'question',question:'R1-Q1 谁使用？\n"R1-Q2" 要导出吗？',
    productDecisions:[{id:'R1-Q1',category:'target_users'}]}),code(/prd_ai_draft_question_unlabelled/));
  // No new question once the design is accepted: its requirements cannot record the answer.
  assert.throws(()=>inspectPrdAiDraftNewQuestion(aiDraftQuestion('显示进度吗？','R3-Q1','experience_priority'),[],{designAccepted:true}),
    code(/prd_ai_draft_question_after_design/));
  // Relaxed: lines are not matched to labels; an unnumbered line is the reviewer's and the human's to judge.
  assert.doesNotThrow(()=>inspectPrdAiDraftQuestion({status:'question',question:'R1-Q1 谁使用？\n另：导出要不要带完成时间？',
    productDecisions:[{id:'R1-Q1',category:'target_users'}]}));
  // A question id is asked once per session, across analysis and planning.
  const history=[{role:'assistant',result:aiDraftQuestion('导出范围？')}];
  assert.throws(()=>inspectPrdAiDraftNewQuestion(aiDraftQuestion('显示导出进度吗？'),history),code(/prd_ai_draft_decision_id_invalid/));
  assert.doesNotThrow(()=>inspectPrdAiDraftNewQuestion(aiDraftQuestion('显示导出进度吗？','R2-Q1','experience_priority'),history));
  // A planning question must be cited where the decisions are written, at draft time.
  assert.throws(()=>inspectPrdAiDraftSpecs(spec('- PD-1 只导出 CSV（来源：R1-Q1）'),[csv],{asked:['R1-Q1','R2-Q1']}),code(/prd_ai_draft_decision_not_recorded/));
  // An element id that looks like a round number is quoted data, not an unlabelled question.
  const zone=prdAiDraftDeadZoneQuestion([{format:'html',pages:[{url:'p.html',elements:[{id:'R2-Q1',action:'click',kind:'dead_zone'}]}]}]);
  assert.deepEqual(zone.productDecisions,[{id:'R0-Q1',category:'scope'}]);
});
test('planning cannot reuse an analysis question id, and a planning answer must reach the draft',async t=>{
  const {entry}=project(t);
  const draft={status:'draft',summary:'Draft',features:[{name:'guide',testCasesReason:'no_observable_behavior',documents:withAiDraftSections([
    {path:'requirements.md',content:'## 功能需求\n1. [F-001] Guide\n- [ ] [AC-001] Document setup.'},{path:'design.md',content:'## 方案摘要\nGuide'},
    {path:'tasks.md',content:'- [ ] T-001: Update guide\n  - 范围: `README.md`'}])}]};
  const make=replies=>createCmPrdAnalysis({input:entry,runtime:'codex',record:async()=>{},aiDraft:()=>PRD_AI_DRAFT_POLICY,
    analyze:(()=>{const r=[aiDraftQuestion('谁在用？'),aiDraftAnalyzed({status:'analyzed',summary:'x',sourcePaths:['docs/input.md'],openQuestions:[]})];return async()=>r.shift();})(),
    generate:async()=>replies.shift()});
  const reused=make([aiDraftQuestion('显示导出进度吗？','R1-Q1','experience_priority')]);
  await reused.advance('Analyze');await reused.advance('R1-Q1 开发者');
  await assert.rejects(reused.plan('Draft'),code(/prd_ai_draft_decision_id_invalid/));
  const forgotten=make([aiDraftQuestion('显示导出进度吗？','R2-Q1','experience_priority'),draft]);
  await forgotten.advance('Analyze');await forgotten.advance('R1-Q1 开发者');
  assert.equal((await forgotten.plan('Draft')).stage,'awaiting_planning_user');
  await assert.rejects(forgotten.plan('R2-Q1 显示'),code(/prd_ai_draft_decision_not_recorded/));
});

test('a new session binds the AI-draft contract once; a stored session without it keeps the original behaviour',t=>{
  const {dir,entry}=project(t),identity={entry,runtime:'codex'};
  const fresh=openPrdSession({specs:dir,sessionId:'prd-new',identity,specDrafting:PRD_AI_DRAFT_POLICY});
  assert.equal(fresh.state.specDrafting,PRD_AI_DRAFT_POLICY);assert.equal(fresh.state.version,3);
  assert.equal(fresh.aiDraftPolicy(),PRD_AI_DRAFT_POLICY);fresh.close();
  const old=openPrdSession({specs:dir,sessionId:'prd-old',identity});old.commit(null);old.close();
  // Reopening an existing state never adds the field, whatever the caller asks for.
  const reopened=openPrdSession({specs:dir,sessionId:'prd-old',identity,specDrafting:PRD_AI_DRAFT_POLICY});
  assert.equal(reopened.aiDraftPolicy(),null);assert.equal(Object.hasOwn(reopened.state,'specDrafting'),false);reopened.close();
  assert.throws(()=>openPrdSession({specs:dir,sessionId:'prd-bad',identity,specDrafting:'everything'}),code(/prd_session_versions_invalid/));
  const file=path.join(dir,'.reviews/prd-sessions/prd-old/state.json');
  fs.writeFileSync(file,JSON.stringify({...JSON.parse(fs.readFileSync(file,'utf8')),specDrafting:'ai-draft-v9'}),{mode:0o600});
  assert.throws(()=>openPrdSession({specs:dir,sessionId:'prd-old',identity}),code(/prd_session_versions_invalid/));
});

test('analysis in an AI-draft session refuses technical and unlabelled questions; legacy instructions are unchanged',async t=>{
  const {entry}=project(t),payloads=[];
  const make=(aiDraft,replies)=>createCmPrdAnalysis({input:entry,runtime:'codex',record:async()=>{},
    analyze:async payload=>{payloads.push(payload);return replies.shift();},aiDraft:()=>aiDraft});
  const legacy=make(null,[{status:'question',question:'Who uses it?'}]);
  assert.equal((await legacy.advance('Analyze')).stage,'awaiting_user');
  assert.doesNotMatch(payloads[0].instructions,/AI-DRAFT/);
  assert.match(payloads[0].instructions,/Never claim PDF extraction or prototype interactions were performed by this reader\.$/);
  const technical=make(PRD_AI_DRAFT_POLICY,[aiDraftQuestion('接口用 REST 还是 GraphQL？','R1-Q1','interface')]);
  await assert.rejects(technical.advance('Analyze'),code(/prd_technical_question_forbidden/));
  assert.equal(technical.status().stage,'blocked');assert.match(payloads[1].instructions,/AI-DRAFT SESSION/);
  await assert.rejects(make(PRD_AI_DRAFT_POLICY,[{status:'question',question:'Who uses it?'}]).advance('Analyze'),code(/prd_ai_draft_question_unlabelled/));
  await assert.rejects(make(PRD_AI_DRAFT_POLICY,[{status:'analyzed',summary:'x',sourcePaths:['docs/input.md'],openQuestions:[]}]).advance('Analyze'),
    code(/invalid_input/));
  const ok=make(PRD_AI_DRAFT_POLICY,[aiDraftQuestion('谁在用？'),aiDraftAnalyzed({status:'analyzed',summary:'x',sourcePaths:['docs/input.md'],openQuestions:[]})]);
  assert.equal((await ok.advance('Analyze')).stage,'awaiting_user');
  const ready=await ok.advance('R1-Q1 开发者');assert.equal(ready.stage,'analysis_ready');
  assert.deepEqual(ready.result.productDecisions,[AI_DRAFT_DECISION]);
});

test('planning in an AI-draft session may ask only labelled product tradeoffs',async t=>{
  const {entry}=project(t),plans=[];
  const make=(aiDraft,reply)=>createCmPrdAnalysis({input:entry,runtime:'codex',record:async()=>{},aiDraft:()=>aiDraft,
    analyze:async()=>aiDraft?aiDraftAnalyzed({status:'analyzed',summary:'x',sourcePaths:['docs/input.md'],openQuestions:[]})
      :{status:'analyzed',summary:'x',sourcePaths:['docs/input.md'],openQuestions:[]},
    generate:async payload=>{plans.push(payload);return reply;}});
  const legacy=make(null,{status:'question',question:'Which table layout?'});await legacy.advance('Analyze');
  assert.equal((await legacy.plan('Draft')).stage,'awaiting_planning_user');assert.doesNotMatch(plans[0].instructions,/AI-DRAFT/);
  const technical=make(PRD_AI_DRAFT_POLICY,aiDraftQuestion('表结构怎么设计？','R2-Q1','data_model'));await technical.advance('Analyze');
  await assert.rejects(technical.plan('Draft'),code(/prd_technical_question_forbidden/));
  assert.match(plans[1].instructions,/AI-DRAFT SESSION.*技术决策/);
  const product=make(PRD_AI_DRAFT_POLICY,aiDraftQuestion('原型按像素、结构还是纯参考？','R2-Q1','experience_priority'));await product.advance('Analyze');
  assert.equal((await product.plan('Draft')).stage,'awaiting_planning_user');
});

function reviewedSpecs(t,{design=AI_DRAFT_DESIGN_BASIS}={}){
  const {dir}=project(t);fs.mkdirSync(path.join(dir,'.reviews'));
  const feature='1.guide',docs=[{path:'requirements.md',content:'## 功能需求\n1. [F-001] Guide\n- [ ] [AC-001] Read guide'+AI_DRAFT_REQUIREMENTS_NOTE},
    {path:'design.md',content:'## 方案摘要\nDocumentation'+design},{path:'tasks.md',content:'- [ ] T-001: Guide\n  - 范围: `README.md`'}];
  const prepared=preparePrdReview({specs:dir,stage:'split',feature,draft:{draftDigest:'a'.repeat(64),features:[{name:'guide',directory:feature,documents:docs}]}});
  claimPrdReview({...prepared.paths,package_sha256:prepared.packageDigest});
  publishPrdReview({specs:dir,reviewPackage:prepared.reviewPackage,packageDigest:prepared.packageDigest,authorContextId:'author',
    response:{reviewer:'codex-subagent',contextId:'reviewer',independent:true,at:'2026-11-29T00:00:00.000Z',
      result:{verdict:'approved',packageDigest:prepared.packageDigest,examinedPaths:docs.map(d=>`${feature}/${d.path}`).sort(),findings:[],summary:'Synthetic review'}}});
  fs.mkdirSync(path.join(dir,feature));for(const doc of docs)fs.writeFileSync(path.join(dir,feature,doc.path),doc.content,{mode:0o600});
  recordPrdHostDisposition({specs:dir,stage:'split',feature,packageDigest:prepared.packageDigest,decisions:[],writeEnabled:true,
    artifacts:docs.map(d=>({path:`${feature}/${d.path}`,sha256:sha(d.content)}))});
  return dir;
}
const baseSummary=({evidence,evidenceDigest})=>({evidenceDigest,deliveryForm:'Documentation',estimatedTime:'1h',openQuestions:'倒推核对 7 项无缺口',
  risks:'无',contextScope:'定向',platformReadiness:'不适用',uiBaseline:'无',designRisk:evidence.features.map(item=>({feature:item.directory,
    signals:{greenfieldAdr:false,architectureOrDataFlow:false,newRuntimeDependencyOrToolchain:false,publicContractDataOrSecurity:false,fiveOrMoreFunctions:false},
    evidence:['Synthetic documentation fixture']}))});
test('an AI-draft summary shows the decision card and product checklist; the publication gate is unchanged',async t=>{
  const specs=reviewedSpecs(t),instructions=[];
  const owner=createPrdSummaryOwner({summarize:async payload=>{instructions.push(payload.instructions);return {...baseSummary(payload),...aiDraftSummaryFields()};}});
  const summary=await owner(specs,{currentFeatures:['1.guide'],aiDraft:{analysisDecisions:[AI_DRAFT_DECISION]}});
  assert.match(instructions[0],/AI-DRAFT SESSION/);
  assert.equal(summary.decisionCard.policy,PRD_AI_DRAFT_POLICY);assert.equal(summary.decisionCard.aiDraftSummary[0].area,'task_split');
  assert.deepEqual(summary.checklist.map(item=>item.text),[...PRD_AI_DRAFT_CHECKLIST]);
  assert.equal(summary.readyForAwaitingReview,true);assert.equal(summary.completionAuthorized,false);
  assert.equal(summary.next,'human_review_then_explicit_cm_ai');
  await assert.rejects(owner(specs,{currentFeatures:['1.guide'],aiDraft:{analysisDecisions:[{...AI_DRAFT_DECISION,id:'PD-7'}]}}),
    code(/prd_ai_draft_decision_dropped/));
  const legacy=createPrdSummaryOwner({summarize:async payload=>{instructions.push(payload.instructions);return baseSummary(payload);}});
  const old=await legacy(specs,{currentFeatures:['1.guide']});
  assert.equal(old.decisionCard,undefined);assert.equal(old.checklist[0].text,'跨feature产物不重复');
  assert.doesNotMatch(instructions.at(-1),/AI-DRAFT/);
  // A legacy summary reply is a malformed AI-draft reply.
  await assert.rejects(createPrdSummaryOwner({summarize:async payload=>baseSummary(payload)})(specs,
    {currentFeatures:['1.guide'],aiDraft:{analysisDecisions:[]}}),code(/invalid_input/));
});
test('an AI-draft summary is refused when design.md has no recorded technical decisions',async t=>{
  const specs=reviewedSpecs(t,{design:''});
  const owner=createPrdSummaryOwner({summarize:async payload=>({...baseSummary(payload),...aiDraftSummaryFields()})});
  await assert.rejects(owner(specs,{currentFeatures:['1.guide'],aiDraft:{analysisDecisions:[]}}),code(/prd_ai_draft_design_basis_missing/));
});

async function host(t,f,{session=null}={}){
  const child=spawn(process.execPath,[path.join(root,'scripts/cm-prd-host.mjs'),'serve','--skill-dir',f.entry.skillDir,
    '--project',f.dir,'--specs',f.dir,'--runtime','codex','--allow-log-write',...(session?['--session',session]:[])],
  {env:{...process.env,CM_WORKFLOW_LOG_HOME:path.join(f.dir,'mirror')},stdio:['pipe','pipe','pipe']});
  let stderr='';child.stderr.on('data',chunk=>stderr+=chunk);
  const closed=once(child,'close'),lines=createInterface({input:child.stdout}),queue=[],waiters=[];
  lines.on('line',line=>{const value=JSON.parse(line),index=waiters.findIndex(w=>w.match(value));
    if(index===-1)queue.push(value);else waiters.splice(index,1)[0].resolve(value);});
  const wait=match=>{const index=queue.findIndex(match);return index===-1?new Promise(resolve=>waiters.push({match,resolve})):Promise.resolve(queue.splice(index,1)[0]);};
  const send=value=>child.stdin.write(JSON.stringify(value)+'\n');
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill();await closed;lines.close();});
  const ready=await wait(m=>m.type==='host_ready');
  return {wait,send,sessionId:ready.sessionId,stderr:()=>stderr,
    answer:(call,result)=>send({type:'host_result',sessionId:ready.sessionId,callId:call.callId,requestDigest:call.requestDigest,result}),
    close:async()=>{send({type:'host_close',sessionId:ready.sessionId,force:true});await closed;}};
}
test('a new host session refuses a technical question; a stored format-3 session keeps the original question',{timeout:FIXTURE_TIMEOUT_MS},async t=>{
  const f=project(t);
  const fresh=await host(t,f);fresh.send({requestId:'start',operation:'start',text:'Analyze'});
  const call=await fresh.wait(m=>m.type==='host_request');assert.equal(call.kind,'prd_analyze');
  assert.match(call.payload.instructions,/AI-DRAFT SESSION/);
  fresh.answer(call,aiDraftQuestion('接口用 REST 还是 GraphQL？','R1-Q1','interface'));
  const refused=await fresh.wait(m=>m.requestId==='start');
  assert.equal(refused.result?.status,'blocked',JSON.stringify(refused));assert.equal(refused.result.reason,'prd_technical_question_forbidden');
  // The refused answer stays recorded; the original discard exit asks the same call again.
  const recorded=refused.result.recovery.calls[0];assert.equal(recorded.status,'recorded');
  fresh.send({requestId:'discard',operation:'resume',resolution:{callId:recorded.callId,requestDigest:recorded.requestDigest,discard:true,
    evidence:'technical question refused; ask product tradeoffs only'}});
  const again=await fresh.wait(m=>m.type==='host_request');assert.equal(again.kind,'prd_analyze');
  fresh.answer(again,aiDraftQuestion('谁在用？'));
  const reasked=await fresh.wait(m=>m.requestId==='discard');assert.equal(reasked.result.stage,'awaiting_user',JSON.stringify(reasked));
  const state=fs.readdirSync(path.join(f.dir,'.reviews/prd-sessions')).map(id=>JSON.parse(fs.readFileSync(path.join(f.dir,'.reviews/prd-sessions',id,'state.json'),'utf8')));
  assert.deepEqual(state.map(s=>s.specDrafting),[PRD_AI_DRAFT_POLICY]);await fresh.close();
  // A session created before this change (no specDrafting) resumes with the original contract.
  const old=openPrdSession({specs:f.dir,sessionId:'prd-before-ai-draft',identity:{entry:f.entry,runtime:'codex'}});old.commit(null);old.close();
  const resumed=await host(t,f,{session:'prd-before-ai-draft'});resumed.send({requestId:'start',operation:'start',text:'Analyze'});
  const legacy=await resumed.wait(m=>m.type==='host_request');assert.doesNotMatch(legacy.payload.instructions,/AI-DRAFT/);
  resumed.answer(legacy,{status:'question',question:'Who uses it?'});
  const asked=await resumed.wait(m=>m.requestId==='start');
  assert.equal(asked.error,undefined,JSON.stringify(asked));assert.equal(asked.result.stage,'awaiting_user');
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(path.join(f.dir,'.reviews/prd-sessions/prd-before-ai-draft/state.json'),'utf8')),'specDrafting'),false);
  await resumed.close();
});
test('the driver refuses a technical question for a new session before creating it',t=>{
  const f=project(t),answers=path.join(f.dir,'answers');fs.mkdirSync(answers);
  fs.writeFileSync(path.join(f.dir,'plan.json'),JSON.stringify({project:f.dir,specs:f.dir,answers:'answers',request:{text:'Analyze'}}));
  fs.writeFileSync(path.join(answers,'analyze.json'),JSON.stringify(aiDraftQuestion('表结构怎么设计？','R1-Q1','data_model')));
  const run=spawnSync(process.execPath,[path.join(root,'scripts/cm-prd-drive.mjs'),'--plan',path.join(f.dir,'plan.json'),'start'],
    {encoding:'utf8',env:{...process.env,CM_WORKFLOW_LOG_HOME:path.join(f.dir,'mirror')},timeout:30000});
  assert.equal(run.status,2,run.stderr);assert.match(run.stderr,/产品取舍.*prd_technical_question_forbidden/);
  assert.equal(fs.existsSync(path.join(f.dir,'.reviews/prd-sessions')),false);
  fs.writeFileSync(path.join(answers,'analyze.json'),JSON.stringify({status:'question',question:'Who uses it?'}));
  const unlabelled=spawnSync(process.execPath,[path.join(root,'scripts/cm-prd-drive.mjs'),'--plan',path.join(f.dir,'plan.json'),'start'],
    {encoding:'utf8',env:{...process.env,CM_WORKFLOW_LOG_HOME:path.join(f.dir,'mirror')},timeout:30000});
  assert.equal(unlabelled.status,2);assert.match(unlabelled.stderr,/产品取舍/);
});

test('after the design is accepted, planning may not ask a new product question',async t=>{
  const {dir:specs,entry}=project(t),plans=[];
  const designReply={status:'design',summary:'Design',features:[{name:'guide',documents:withAiDraftSections([
    {path:'requirements.md',content:'## 功能需求\n1. [F-001] Guide\n- [ ] [AC-001] Document setup.'},{path:'design.md',content:'## 方案摘要\nGuide'}])}]};
  const host=createCmPrdAnalysis({input:entry,runtime:'codex',record:async()=>{},aiDraft:()=>PRD_AI_DRAFT_POLICY,
    analyze:(()=>{const r=[aiDraftQuestion('谁在用？'),aiDraftAnalyzed({status:'analyzed',summary:'x',sourcePaths:['docs/input.md'],openQuestions:[]})];return async()=>r.shift();})(),
    generate:async payload=>{plans.push(payload);return payload.phase==='design'?designReply:aiDraftQuestion('导出要显示进度吗？','R2-Q1','experience_priority');}});
  await host.advance('Analyze');await host.advance('R1-Q1 开发者');await host.plan('Design',{designOnly:true});
  savePrdDesign({specs,writeEnabled:true,getDraft:()=>host.currentDesignForSave()});
  const prepare=()=>host.prepareReview('design','1.guide');
  await runPrdHostReview({specs,prepared:prepare(),authorContextId:'author',writeEnabled:true,mode:'independent',revalidate:prepare,
    signal:new AbortController().signal,review:async payload=>({reviewer:'codex-subagent',contextId:'reviewer',independent:true,at:'2026-11-29T00:00:00.000Z',
      result:{verdict:'approved',packageDigest:payload.package.packageDigest,examinedPaths:payload.examinedPaths,summary:'Synthetic review',findings:[]}})});
  const findings=inspectPrdFindings({specs,stage:'design',feature:'1.guide'});
  recordPrdHostDisposition({specs,stage:'design',feature:'1.guide',packageDigest:findings.packageDigest,decisions:[],artifacts:findings.reviewedArtifacts,writeEnabled:true});
  await assert.rejects(host.plan('Tasks'),code(/prd_ai_draft_question_after_design/));
  assert.match(plans.at(-1).instructions,/The design is accepted: this overrides any earlier instruction to ask/);
  assert.doesNotMatch(plans[0].instructions,/The design is accepted/);
});
test('the driver checks a correction against the whole batch, where a decision may live in another feature',t=>{
  const f=project(t),answers=path.join(f.dir,'answers');fs.mkdirSync(answers);fs.mkdirSync(path.join(f.dir,'.reviews'));
  const plain=name=>[{path:'requirements.md',content:'## 功能需求\n1. [F-001] '+name},{path:'design.md',content:'## 方案摘要\n'+name+AI_DRAFT_DESIGN_BASIS}];
  // Feature A records the batch decision; feature B only has its own design.
  const a=withAiDraftSections(plain('A')).map(doc=>doc.path==='design.md'?{...doc,content:'## 方案摘要\nA'+AI_DRAFT_DESIGN_BASIS}:doc);
  const b=plain('B');
  for(const [dir,docs] of [['1.a',a],['2.b',b]]){fs.mkdirSync(path.join(f.dir,dir));for(const doc of docs)fs.writeFileSync(path.join(f.dir,dir,doc.path),doc.content,{mode:0o600});}
  const designDraft={features:[{directory:'1.a',name:'a',documents:a},{directory:'2.b',name:'b',documents:b}]};
  const prepared=preparePrdReview({specs:f.dir,stage:'design',feature:'2.b',draft:{draftDigest:'b'.repeat(64),features:[designDraft.features[1]]}});
  claimPrdReview({...prepared.paths,package_sha256:prepared.packageDigest});
  publishPrdReview({specs:f.dir,reviewPackage:prepared.reviewPackage,packageDigest:prepared.packageDigest,authorContextId:'author',
    response:{reviewer:'codex-subagent',contextId:'reviewer',independent:true,at:'2026-11-29T00:00:00.000Z',result:{verdict:'changes_requested',
      packageDigest:prepared.packageDigest,examinedPaths:['2.b/design.md','2.b/requirements.md'],summary:'Synthetic',
      findings:[{id:'R1',severity:'P2',path:'2.b/design.md',message:'Clarify',evidence:'Synthetic'}]}}});
  const session=openPrdSession({specs:f.dir,sessionId:'prd-batch',identity:{entry:f.entry,runtime:'codex'},specDrafting:PRD_AI_DRAFT_POLICY});
  session.commit({analysis:{stage:'design_ready',result:aiDraftAnalyzed({status:'analyzed',summary:'x',sourcePaths:['docs/input.md'],openQuestions:[]}),
    messages:[],planning:[],designDraft,draft:null},change:null,started:true,routeTurn:0,reviewState:null,summaryState:null,publishedSummary:false});session.close();
  const correct=(design,requirements=b[0].content)=>{fs.writeFileSync(path.join(answers,'correct.json'),JSON.stringify({decisions:[{id:'R1',status:'applied',evidence:['Clarified'],
    changedPaths:['2.b/design.md',...(requirements===b[0].content?[]:['2.b/requirements.md'])]}],
    documents:[{path:'2.b/requirements.md',content:requirements},{path:'2.b/design.md',content:design}]}));
    fs.writeFileSync(path.join(f.dir,'plan.json'),JSON.stringify({project:f.dir,specs:f.dir,answers:'answers',session:'prd-batch',hostContext:'author',
      permissions:['--allow-spec-write','--allow-review-write'],request:{stage:'design',feature:'2.b'}}));
    return spawnSync(process.execPath,[path.join(root,'scripts/cm-prd-drive.mjs'),'--plan',path.join(f.dir,'plan.json'),'correct_findings'],
      {encoding:'utf8',env:{...process.env,CM_WORKFLOW_LOG_HOME:path.join(f.dir,'mirror')},timeout:30000});};
  const dropped=correct('## 方案摘要\nB corrected');
  assert.equal(dropped.status,2);assert.match(dropped.stderr,/correct\.json 删掉了.*prd_ai_draft_design_basis_missing/);
  const kept=correct('## 方案摘要\nB corrected'+AI_DRAFT_DESIGN_BASIS);
  // Preflight passes (whatever the synthetic host then does with this hand-made session).
  assert.doesNotMatch(kept.stderr,/correct\.json/,kept.stderr);
  // Round 5: a correction that repairs a saved gap in its own feature passes the preflight.
  fs.writeFileSync(path.join(f.dir,'2.b/design.md'),'## 方案摘要\nB 表格被拆开\n## 技术决策\n| 决策 | 选项 | 理由 |',{mode:0o600});
  const repaired=correct('## 方案摘要\nB corrected'+AI_DRAFT_DESIGN_BASIS);
  assert.doesNotMatch(repaired.stderr,/已保存的同批规格缺少|correct\.json 删掉了/,repaired.stderr);
  fs.writeFileSync(path.join(f.dir,'2.b/design.md'),b[1].content,{mode:0o600});
  // Round 4: a missing saved file of feature A is read as empty (never the session snapshot) and
  // reported as a saved-batch gap, not blamed on B's correct.json.
  fs.rmSync(path.join(f.dir,'1.a/requirements.md'));
  const missing=correct('## 方案摘要\nB corrected'+AI_DRAFT_DESIGN_BASIS);
  assert.equal(missing.status,2);assert.match(missing.stderr,/已保存的同批规格缺少.*这份修正没有补上.*决定 PD-1.*prd_ai_draft_decision_not_recorded/);
  assert.doesNotMatch(missing.stderr,/correct\.json 删掉了/);
  // Round 7: with A's saved decision still missing, a correction that also drops B's table
  // reports both kinds at once, so no second run is needed to see the rest.
  const both=correct('## 方案摘要\nB corrected');
  assert.equal(both.status,2);
  assert.match(both.stderr,/correct\.json 删掉了.*2\.b\/design\.md 技术决策.*prd_ai_draft_design_basis_missing/);
  assert.match(both.stderr,/已保存的同批规格缺少.*这份修正没有补上.*决定 PD-1.*prd_ai_draft_decision_not_recorded/);

});

test('round 6: a split correction is attributed gap by gap against the saved batch',()=>{
  const feature=(requirements,design)=>[{directory:'1.guide',documents:[{path:'requirements.md',content:requirements},{path:'design.md',content:design}]}];
  const withDecision='## 范围与覆盖核对\n\n- PD-1 按需求文档范围交付（来源：R1-Q1）',withTable='## 技术决策'+AI_DRAFT_DESIGN_BASIS.replace('\n## 技术决策','');
  const saved=feature('## 范围与覆盖核对\n',withTable);
  // Repairs the saved decision gap, drops the table: only the new gap counts, as the correction's.
  const mixed=prdAiDraftCorrectionGaps(saved,feature(withDecision,'## 方案摘要\nB'),[AI_DRAFT_DECISION]);
  assert.deepEqual(mixed.introduced.map(gap=>gap.code),['prd_ai_draft_design_basis_missing']);assert.deepEqual(mixed.unrepaired,[]);
  // Leaves the saved gap open: not repaired, nothing introduced.
  const open=prdAiDraftCorrectionGaps(saved,feature('## 范围与覆盖核对\n',withTable),[AI_DRAFT_DECISION]);
  assert.deepEqual(open.introduced,[]);assert.deepEqual(open.unrepaired.map(gap=>gap.key),['决定 PD-1']);
  // Repairs it: both empty.
  assert.deepEqual(prdAiDraftCorrectionGaps(saved,feature(withDecision,withTable),[AI_DRAFT_DECISION]),{introduced:[],unrepaired:[]});
});

test('a revised product decision restarts the two self-check rounds, keeps every answer and is refused after a review starts',async t=>{
  const {dir,entry}=project(t),payloads=[],logged=[];
  const spec=(note,task='- [ ] T-001: Update guide\n  - 范围: `README.md`')=>({status:'draft',summary:'Draft',features:[{name:'guide',testCasesReason:'no_observable_behavior',documents:[
    {path:'requirements.md',content:`## 功能需求\n1. [F-001] Guide\n- [ ] [AC-001] Document setup.\n\n## 范围与覆盖核对\n\n${note}`},
    {path:'design.md',content:'## 方案摘要\nGuide'+AI_DRAFT_DESIGN_BASIS},{path:'tasks.md',content:task}]}]});
  const first='- PD-1 按需求文档范围交付（来源：R1-Q1）',shown='\n- R2-Q1 显示（来源：R2-Q1 用户答复）',hidden='\n- R2-Q1 不显示（来源：用户改定）';
  const replies=[aiDraftQuestion('显示导出进度吗？','R2-Q1','experience_priority'),spec(first+shown,'- [ ] T-001: Guide'),spec(first+shown,'- [ ] T-001: Guide'),spec(first+hidden)];
  let restored=null;
  const make=()=>createCmPrdAnalysis({input:entry,runtime:'codex',record:async row=>{logged.push(row);},aiDraft:()=>PRD_AI_DRAFT_POLICY,restored,
    analyze:(()=>{const r=[aiDraftQuestion('谁在用？'),aiDraftAnalyzed({status:'analyzed',summary:'x',sourcePaths:['docs/input.md'],openQuestions:[]})];return async()=>r.shift();})(),
    generate:async payload=>{payloads.push(payload);return replies.shift();}});
  const change=(owner,id,decision,userWords='改主意了')=>owner.reviseProductDecision({id,decision,userWords});
  let owner=make();await assert.rejects(change(owner,'PD-1','x'),code(/prd_decision_revision_not_ready/));
  await owner.advance('Analyze');await assert.rejects(change(owner,'PD-1','x'),code(/prd_decision_revision_not_ready/));
  await owner.advance('R1-Q1 开发者');await owner.plan('Draft');
  // A question waiting for its answer keeps waiting while another decision changes.
  assert.equal((await change(owner,'PD-1','只写安装')).stage,'awaiting_planning_user');
  assert.equal((await change(owner,'PD-1','按需求文档范围交付')).stage,'awaiting_planning_user');
  assert.equal((await owner.plan('R2-Q1 显示')).stage,'draft_self_check_failed');
  assert.equal((await owner.plan('Again')).stage,'self_check_needs_human');
  for(const bad of ['','a\nb'])await assert.rejects(change(owner,'R2-Q1',bad),code(/prd_decision_revision_invalid/));
  await assert.rejects(change(owner,'R2-Q1','不显示',''),code(/prd_decision_revision_invalid/));
  await assert.rejects(change(owner,'R9-Q9','x'),code(/prd_decision_unknown/));
  // The number of a planning question is revised too: it joins the decision list with its category.
  const revised=await change(owner,'R2-Q1','不显示','还是不要进度条');
  assert.equal(revised.stage,'analysis_ready');assert.equal(revised.selfCheckRound,0);assert.deepEqual(revised.selfCheckHistory,[]);
  assert.deepEqual(revised.result.productDecisions.at(-1),{id:'R2-Q1',category:'experience_priority',topic:'R2-Q1',decision:'不显示',source:'user',basis:['用户改定：还是不要进度条']});
  assert.deepEqual(revised.result.productDecisions[0].basis.slice(0,2),AI_DRAFT_DECISION.basis);
  // Nothing spent disappears: both failed rounds stay in the private record, and it survives a restart.
  restored=JSON.parse(JSON.stringify(owner.checkpoint()));const record=restored.decisionRevisions.at(-1);
  assert.deepEqual([record.stage,record.selfCheckRound,record.selfCheckHistory.length,record.userWords],['self_check_needs_human',2,1,'还是不要进度条']);
  assert.equal(logged.filter(row=>row.phase==='product_decision').length,3);assert.doesNotMatch(JSON.stringify(logged),/进度条/);
  owner=make();assert.equal((await owner.plan('Draft again')).stage,'draft_ready');
  const sent=payloads.at(-1);assert.equal(sent.revision,null);assert.match(sent.userAnswers.at(-1).text,/R2-Q1 改为：不显示。用户原话：还是不要进度条/);
  assert(sent.userAnswers.some(item=>item.text==='R1-Q1 开发者'));assert(sent.messages.some(item=>item.text==='R2-Q1 显示'));
  assert(!sent.messages.some(item=>item.result?.status==='draft'));
  fs.mkdirSync(path.join(dir,'.reviews'));fs.writeFileSync(path.join(dir,'.reviews/prd-guide-split-dispatch.json'),'{}');
  await assert.rejects(change(owner,'PD-1','只写安装'),code(/prd_decision_revision_saved/));fs.rmSync(path.join(dir,'.reviews'),{recursive:true});
  fs.mkdirSync(path.join(dir,'1.guide'));fs.writeFileSync(path.join(dir,'1.guide/design.md'),'partial');
  await assert.rejects(change(owner,'PD-1','只写安装'),code(/prd_decision_revision_saved/));
  const legacy=createCmPrdAnalysis({input:entry,runtime:'codex',record:async()=>{},analyze:async()=>({status:'analyzed',summary:'x',sourcePaths:['docs/input.md'],openQuestions:[]})});
  await legacy.advance('Analyze');await assert.rejects(change(legacy,'PD-1','x'),code(/prd_decision_revision_session/));
});

test('a revised product decision never drops the design-first path or a registered high risk',async t=>{
  const {entry}=project(t),signals=value=>({greenfieldAdr:false,architectureOrDataFlow:false,newRuntimeDependencyOrToolchain:false,publicContractDataOrSecurity:value,fiveOrMoreFunctions:false});
  const design=note=>({status:'design',summary:'Design',features:[{name:'guide',documents:[
    {path:'requirements.md',content:`## 功能需求\n1. [F-001] Guide\n- [ ] [AC-001] Document setup.\n\n## 范围与覆盖核对\n\n- PD-1 ${note}（来源：R1-Q1）`},
    {path:'design.md',content:'## 方案摘要\nGuide'+AI_DRAFT_DESIGN_BASIS}]}]});
  const replies=[design('按需求文档范围交付'),design('只写安装')];
  const owner=createCmPrdAnalysis({input:entry,runtime:'codex',record:async()=>{},aiDraft:()=>PRD_AI_DRAFT_POLICY,
    analyze:async()=>aiDraftAnalyzed({status:'analyzed',summary:'x',sourcePaths:['docs/input.md'],openQuestions:[]}),generate:async()=>replies.shift()});
  const select=high=>owner.selectDesignReviews({draftDigest:owner.status().designDraft.draftDigest,risks:[{feature:'1.guide',signals:signals(high),evidence:['Synthetic']}]});
  await owner.advance('Analyze');assert.equal((await owner.plan('Design',{designOnly:true})).stage,'design_ready');select(true);
  const revised=await owner.reviseProductDecision({id:'PD-1',decision:'只写安装',userWords:'只要安装'});
  assert.equal(revised.stage,'analysis_ready');assert.equal(revised.designDraft,null);assert.equal(revised.designRiskSelection,null);
  assert.equal(owner.checkpoint().decisionRevisions[0].designRiskSelection.risks[0].signals.publicContractDataOrSecurity,true);
  await owner.reviseProductDecision({id:'PD-1',decision:'只写卸载',userWords:'改成卸载'});await owner.reviseProductDecision({id:'PD-1',decision:'只写安装',userWords:'还是安装'});
  await assert.rejects(owner.plan('Whole draft'),code(/prd_design_phase_required/));
  assert.equal((await owner.plan('Design again',{designOnly:true})).stage,'design_ready');
  assert.throws(()=>select(false),code(/prd_design_risk_downgraded/));assert.equal(owner.status().designRiskSelection,null);
  assert.equal(select(true).designRiskSelection.risks[0].feature,'1.guide');
});

test('renaming, merging or dropping a high-risk feature does not register the batch as low risk',()=>{
  const risk=(feature,value)=>({feature,signals:{publicContractDataOrSecurity:value,greenfieldAdr:false}});
  const before=[risk('1.guide',true),risk('2.other',false)],kept=risks=>requirePrdDesignRiskKept(before,risks);
  kept([risk('2.guide',true),risk('1.other',false),risk('3.new',false)]);kept([risk('1.guides',true),risk('2.other',false)]);
  requirePrdDesignRiskKept([],[risk('1.any',false)]);requirePrdDesignRiskKept([risk('1.any',false)],[risk('1.renamed',false)]);
  for(const risks of [[risk('1.guide',false),risk('2.other',true)],[risk('1.guides',false),risk('2.other',false)],
    [risk('1.guides',false),risk('2.other',true)],[risk('1.other',false)]])assert.throws(()=>kept(risks),code(/prd_design_risk_downgraded/));
});
