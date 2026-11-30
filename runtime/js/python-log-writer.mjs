// Runs scripts/cm-log-event.py with the first available Python, as the shell
// entries do: CM_PYTHON_BIN when set, otherwise python3 then python. A platform
// that exposes only `python` (python3 missing or a stub that exits 127) still logs.
import {spawnSync} from 'node:child_process';

export function spawnPythonLogWriter(args,options={}){
  const candidates=process.env.CM_PYTHON_BIN?[process.env.CM_PYTHON_BIN]:['python3','python'];
  let result=null;
  for(const python of candidates){
    result=spawnSync(python,args,options);
    if(result.error?.code==='ENOENT'||result.status===127)continue;
    return result;
  }
  return result;
}
