import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

export const checkMarker='fixture-check-argument-not-for-the-log';
export const checkCommand=[process.execPath,'-e',"console.log(process.argv[1]+'-output')",checkMarker];
// anyOrder: parallel checks log in finish order, so only the set of ids is fixed.
export function assertCheckCommandBatch(specsDir,{runId,feature,task,ids,runtime='codex',reused={},anyOrder=false}){
  const raw=fs.readFileSync(path.join(specsDir,'运行日志.jsonl'),'utf8');
  const log=raw.trim().split('\n').map(JSON.parse);
  const rows=log.filter(row=>row.event==='check_command');
  assert(!raw.includes(checkMarker),'command argument or output leaked into the run log');
  assert.deepEqual(anyOrder?rows.map(row=>row.check_id).sort():rows.map(row=>row.check_id),anyOrder?[...ids].sort():ids);
  assert.match(rows[0].batch_id,/^[0-9a-f-]{36}$/);
  const start=log.find(row=>row.event==='progress'&&row.phase==='start'&&row.phase_name==='checking'&&row.run_id===runId);
  assert.equal(start?.operation_id,rows[0].batch_id,'the requested batch must have an exact progress anchor');
  for(const row of rows){
    const {schema_version,event_id,at,project,project_path,specs_path,detail,duration_ms,...fields}=row;
    assert.equal(schema_version,1);
    assert.match(event_id,/^[0-9a-f-]{36}$/);
    assert(Number.isSafeInteger(duration_ms)&&duration_ms>=0);
    assert.deepEqual(fields,{run_id:runId,workflow:'cm-ai',runtime,event:'check_command',phase:'complete',node:'N3',diagnostic:true,
      feature,task,attempt:1,check_id:row.check_id,outcome:'passed',exit_code:0,batch_id:rows[0].batch_id,
      ...(reused[row.check_id]?{same_execution_as:reused[row.check_id]}:{})});
    if(reused[row.check_id])assert.equal(duration_ms,0);
  }
}
