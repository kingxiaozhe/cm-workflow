// Minimal runtime slices copied by entry admission fixtures.
import fs from 'node:fs';
import path from 'node:path';

const runtime=path.resolve(import.meta.dirname,'../../runtime/js');
const EXECUTOR_VERSION_FILES=['executor-version.mjs','cm-ai/diagnostic-reason.mjs'];
const REVIEW_ENTRY_FILES=[
  'effect-contract.mjs','contracts.mjs','review-runner.mjs','review-evidence-file.mjs',
  'review-accounting.mjs','review-accounting-schema.mjs','review-result-v2.schema.json',
  'codex-developer-output-v2.schema.json','codex-developer-basic-output-v2.schema.json',
  'claude-developer-proposal-v2.schema.json',
].map(file=>`cm-ai/${file}`);

function copyRuntimeFiles(root,files) {
  for(const file of files){
    const target=path.join(root,'runtime','js',file);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.copyFileSync(path.join(runtime,file),target);
  }
}

export function copyExecutorVersionRuntime(root) {
  copyRuntimeFiles(root,EXECUTOR_VERSION_FILES);
}

export function copyReviewEntryRuntime(root) {
  copyRuntimeFiles(root,REVIEW_ENTRY_FILES);
}
