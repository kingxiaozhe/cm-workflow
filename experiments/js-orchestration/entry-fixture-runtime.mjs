// Shared by the entry admission fixtures: every CLI entry now reads the executor release
// through runtime/js/executor-version.mjs, so a minimal installed layout needs that module
// and its own imports next to the copied entry. Add a file here when that module gains one.
import fs from 'node:fs';
import path from 'node:path';

const runtime=path.resolve(import.meta.dirname,'../../runtime/js');
const EXECUTOR_VERSION_FILES=['executor-version.mjs','cm-ai/diagnostic-reason.mjs'];

export function copyExecutorVersionRuntime(root) {
  for(const file of EXECUTOR_VERSION_FILES){
    const target=path.join(root,'runtime','js',file);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.copyFileSync(path.join(runtime,file),target);
  }
}
