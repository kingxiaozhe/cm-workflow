// Test helper: create runs with the completion-check reuse escape hatch set
// (CM_AI_COMPLETION_CHECK_REUSE=off), so tests of the fresh completion re-check
// machinery (retries, limits, rework) keep exercising it. Restores the variable.
export async function withFreshCompletionChecks(run){
  const old=process.env.CM_AI_COMPLETION_CHECK_REUSE;process.env.CM_AI_COMPLETION_CHECK_REUSE='off';
  try{return await run();}
  finally{if(old===undefined)delete process.env.CM_AI_COMPLETION_CHECK_REUSE;else process.env.CM_AI_COMPLETION_CHECK_REUSE=old;}
}
