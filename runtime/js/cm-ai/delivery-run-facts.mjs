// What one run's journal records about itself, for the read-only delivery manifest
// (delivery-manifest.mjs): the code root it ran in, the scope it may write, whether its
// completion was committed, and what its reviews concluded. These are direct readings of
// the records, not conclusions of a replay: the journal passed its integrity check
// (execution-snapshot.mjs) but was not re-run against the workflow's rules. That is why a
// run whose worktree is gone can still be read. The replay's answer stays in the row's own
// `state` and `code`.
// Whatever is not exactly the shape known here is `unreadable` with null values, never an
// empty list or a default: a scope reported too small would let someone else's work pass
// as unclaimed. Every fact is judged on its own.
// Not read yet, always unreadable: the reviews, and every fact of a cm-fix run.
const unreadable={codeRoot:()=>({state:'unreadable',path:null}),scope:()=>({state:'unreadable',paths:null,revisions:null}),
  committed:()=>({state:'unreadable'}),review:()=>({state:'unreadable',last:null,everRejected:null})};

const isText=value=>typeof value==='string'&&value!==''&&![...value].some(character=>character.codePointAt(0)<0x20);
const isPathList=value=>Array.isArray(value)&&value.length>0&&value.every(isText);
const hasKey=(value,key)=>value!==null&&typeof value==='object'&&Object.hasOwn(value,key);

// Readers of a cm-ai task run; each returns null when its fact cannot be read.
const TASK_RUN={
  codeRoot:([init])=>isText(init.config.root)?{state:'recorded',path:init.config.root}:null,
  // The task's scope, the review baseline's (a run that writes its lessons back also covers
  // AGENTS.md there) and every later revision, each of which records the whole widened scope.
  // Any other record carrying a scope is a change this version does not know.
  scope:([init,...later])=>{
    const revisions=later.filter(payload=>payload?.type==='scope-revised');
    if(later.some(payload=>payload?.type!=='scope-revised'&&hasKey(payload,'scope')))return null;
    const lists=[init.config.scope,init.baseline.scope,...revisions.map(payload=>payload.scope)];
    return lists.every(isPathList)?{state:'recorded',paths:[...new Set(lists.flat())].sort(),revisions:revisions.length}:null;
  },
  committed:payloads=>({state:payloads.some(payload=>payload?.type==='task-commit-result'
    &&payload.commit?.outcome==='fixture_committed')?'recorded':'absent'}),
};

const readersOf=init=>init?.protocol==='cm-task-runner'&&init.type==='init'?TASK_RUN:{};

// snapshot: what readExecutionSnapshot returned, or null when the store could not be read.
// specsRoot: real path of the specs root, for looking up a review report; nothing reads it yet.
// Always returns all four facts and never throws.
export function readRunFacts({snapshot,specsRoot}){
  let payloads=[],readers={};
  try{payloads=snapshot.records.map(record=>record.payload);readers=readersOf(payloads[0]);}catch{}
  return Object.fromEntries(Object.entries(unreadable).map(([name,unread])=>{
    let fact=null;
    try{fact=readers[name]?.(payloads,{specsRoot})??null;}catch{}
    return [name,fact??unread()];
  }));
}
