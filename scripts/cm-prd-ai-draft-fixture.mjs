// Shared synthetic replies for a NEW cm-prd session (AI-draft contract, ai-draft.mjs).
// Fixture data only: it proves the host's structure checks, not a real analysis.
export const AI_DRAFT_DECISION=Object.freeze({id:'PD-1',category:'scope',topic:'本期范围',
  decision:'按需求文档范围交付',source:'document',basis:['docs/input.md','R1-Q1 用户答复']});
// Lines a new session writes into the approved bytes: the decision id in
// requirements.md and the technical decisions with their basis in design.md.
export const AI_DRAFT_REQUIREMENTS_NOTE='\n\n## 范围与覆盖核对\n\n- PD-1 按需求文档范围交付（出处：docs/input.md；R1-Q1 用户答复）';
export const AI_DRAFT_DESIGN_BASIS='\n## 技术决策\n| 决策 | 选项 | 理由 |\n| --- | --- | --- |\n| 文档结构 | 单页 | docs/input.md 只要求一份说明 |';
export const aiDraftAnalyzed=value=>({...value,productDecisions:[{...AI_DRAFT_DECISION,basis:[...AI_DRAFT_DECISION.basis]}]});
export const aiDraftQuestion=(question,id='R1-Q1',category='target_users')=>({status:'question',
  question:`${id} ${question}`,productDecisions:[{id,category}]});
export const aiDraftSummaryFields=({testCases=false}={})=>({
  productDecisions:[{...AI_DRAFT_DECISION,basis:[...AI_DRAFT_DECISION.basis]}],
  aiDraftSummary:[{area:'task_split',summary:'按功能拆成可独立验证的任务',basis:['tasks.md 任务清单']},
    ...(testCases?[{area:'test_cases',summary:'按验收标准生成测试合同',basis:['test-cases.json']}]:[])]});
// A new-mode draft's documents with the two AI-draft sections appended.
export const withAiDraftSections=documents=>documents.map(doc=>doc.path==='requirements.md'?{...doc,content:doc.content+AI_DRAFT_REQUIREMENTS_NOTE}
  :doc.path==='design.md'?{...doc,content:doc.content+AI_DRAFT_DESIGN_BASIS}:doc);
