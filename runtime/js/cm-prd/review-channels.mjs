// cm-prd 规格审查接受的审查来源声明。只核对声明格式与前后一致，不证明审查真是独立执行的。
// 守卫测试（scripts/cm-prd-review-publication.test.mjs）要求它与任务审查的 REVIEWER_SOURCES
// 逐项一致，并与 Python 对照夹具一致：任一方增减通道都会报错，由维护者明确决定 cm-prd 是否接纳。
export const PRD_REVIEWER_SOURCES=Object.freeze(['codex-subagent','codex-cli','claude-cli','self-degraded']);
export const PRD_INDEPENDENT_REVIEWERS=Object.freeze(PRD_REVIEWER_SOURCES.filter(source=>source!=='self-degraded'));
