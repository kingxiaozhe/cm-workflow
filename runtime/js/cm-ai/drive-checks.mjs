// cm-ai drivers only: runs PLAN.checks through host-check. Kept out of drive-core,
// which the lighter drivers copy and load without host-check
// (guarded by scripts/cm-driver-light-import.test.mjs).
import {createHostCheck,reportHostCheckProgress} from './host-check.mjs';
import {planCheckTimeout,planCheckConcurrency} from './drive-core.mjs';

// Runs a driver's PLAN.checks for one check request. Sequential runs keep the
// timeout groups; concurrent runs pass each check its own timeout in one group.
export async function runPlanChecks({plan,commands,cwd,reuseDeclared,identity,control,record,label=''}){
  const concurrency=planCheckConcurrency(plan),groups=[];
  for(const command of commands){
    const timeoutMs=planCheckTimeout(plan,command);
    const {timeoutMs:ignored,...item}=command;
    if(concurrency>1){
      if(!groups.length)groups.push({timeoutMs,commands:[]});
      groups[0].commands.push({...item,timeoutMs});continue;
    }
    if(groups.at(-1)?.timeoutMs!==timeoutMs)groups.push({timeoutMs,commands:[]});
    groups.at(-1).commands.push(item);
  }
  const results=[];
  for(const group of groups){
    const run=createHostCheck({cwd,commands:group.commands,reuseDeclared,timeoutMs:group.timeoutMs,concurrency,
      // A check stopped by the cut never becomes a result row, so it gets no log row either:
      // the run log then holds the same checks a one-by-one run would.
      onProgress:event=>{reportHostCheckProgress(event);if(event.outcome!=='cancelled')record(event);},
      // Returns nothing: host-check ignores sync return values but refuses a Promise.
      onOutput:({id,stream,chunk})=>{process.stderr.write(`[drive check ${label}${id} ${stream}] ${chunk.toString('utf8')}`);}});
    const rows=await run({identity},control);results.push(...rows);
    if(rows.some(row=>row.outcome!=='passed'))break;
  }
  return results;
}
