// Runs scripts/cm-log-event.py with the first available Python, as the shell
// entries do: CM_PYTHON_BIN when set, otherwise python3 then python. A platform
// that exposes only `python` (python3 missing or a stub that exits 127) still logs.
import {execFile,spawnSync} from 'node:child_process';
import {promisify} from 'node:util';

const candidates=()=>process.env.CM_PYTHON_BIN?[process.env.CM_PYTHON_BIN]:['python3','python'];
const execFileAsync=promisify(execFile);

export function spawnPythonLogWriter(args,options={}){
  let result=null;
  for(const python of candidates()){
    result=spawnSync(python,args,options);
    if(result.error?.code==='ENOENT'||result.status===127)continue;
    return result;
  }
  return result;
}

export async function spawnPythonLogWriterAsync(args,options){
  let failure;
  for(const python of candidates()){
    try{return await execFileAsync(python,args,options);}
    catch(error){
      if(error.code!=='ENOENT'&&error.code!==127)throw error;
      failure=error;
    }
  }
  throw failure;
}
