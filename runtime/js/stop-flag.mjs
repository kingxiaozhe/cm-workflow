// Machine-wide stop switch (scripts/cm-stop.mjs): while the file exists, no cm
// workflow on this machine starts another step. The step in flight finishes and
// is recorded as usual, so removing the file and repeating the same operation
// continues the run. It is not a cancel: nothing here writes run state, and
// status and cancel stay available.
// Node built-ins only: every host loads this before anything else.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const STOP_FILE='STOP.flag',STOP_CODE='stop_flag';
// Same directory as autonomy.json and notify.json (autonomy.mjs autonomyHome).
export const stopFlagPath=(env=process.env)=>path.join(path.resolve(env.CM_WORKFLOW_HOME||path.join(os.homedir(),'.cm-workflow')),STOP_FILE);
// Existence is the whole signal: `touch` is enough and the content is only shown.
// A path that cannot be inspected counts as stopped, never as permission to go on.
// Like notify.mjs, a test process without its own home never reads the user's switch.
export function stopRequested(env=process.env){
  if(env.NODE_TEST_CONTEXT&&!env.CM_WORKFLOW_HOME)return false;
  try{fs.lstatSync(stopFlagPath(env));return true;}
  catch(error){return error.code!=='ENOENT';}
}
export const stopReason=(env=process.env)=>`急停开关开着（${stopFlagPath(env)}）：本次没有派发新的步骤，已完成的步骤都已保存。`
  +'只有用户明确说可以继续，才能运行 cm-stop.mjs off --response "<用户原话>" 解除；解除后重发同一操作即可接着做';
// Operations that only look at a run or end it. Everything else waits for the switch.
const ALLOWED=new Set(['status','fix_status','read_batch','narrow_status','cancel']);
export const stopsOperation=(operation,env=process.env)=>!ALLOWED.has(operation)&&stopRequested(env);
