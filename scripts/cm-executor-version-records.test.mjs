// Executor release recorded by cm-test and cm-refactor journals (format 2). Older
// and newer executors are real copies of this tree that differ only in VERSION;
// the 0.21.7 case runs the real released code taken from git history.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';
import {executorRelease} from '../runtime/js/executor-version.mjs';
import {openRefactorRecords,JOURNAL_FORMAT_SEED} from '../runtime/js/cm-refactor/records.mjs';
import {createCmRefactorHost} from '../runtime/js/cm-refactor/host.mjs';
import {fixture} from './fixtures/cm-refactor.mjs';

const repo=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const temp=(t,prefix)=>{const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),prefix)));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;};
// A workflow root holding this tree's runtime/ with the given VERSION (null: none).
function executor(t,version){
  const root=temp(t,'cm-executor-records-');
  fs.cpSync(path.join(repo,'runtime'),path.join(root,'runtime'),{recursive:true,filter:source=>!source.endsWith('.test.mjs')});
  if(version!==null)fs.writeFileSync(path.join(root,'VERSION'),version+'\n');
  return {root,records:()=>import(pathToFileURL(path.join(root,'runtime/js/cm-refactor/records.mjs')).href)};
}
const lines=dir=>fs.readFileSync(path.join(dir,'execution.jsonl'),'utf8').trimEnd().split('\n').map(line=>JSON.parse(line));
const snapshot=dir=>Object.fromEntries(fs.readdirSync(dir).map(name=>[name,fs.readFileSync(path.join(dir,name))]));
// Start a journal with the given records module, as that executor's host would.
function start(open,dir,context={workflow:'fixture'}){
  const records=open(dir);records.acquire();try{records.initialize(context);records.progressWrite({stage:'started'});}finally{records.release();}
}
// Rewrite the format row and re-chain the rows after it, so only the field under test differs.
function rewriteFormat(dir,change){
  const rows=lines(dir),{hash:_,...body}=rows[0],next=change({...body});
  rows[0]={...next,hash:digest(next)};
  for(let i=1;i<rows.length;i++){const {hash:__,...rest}=rows[i],row={...rest,previous:rows[i-1].hash};rows[i]={...row,hash:digest(row)};}
  fs.writeFileSync(path.join(dir,'execution.jsonl'),rows.map(row=>JSON.stringify(row)+'\n').join(''));
}
const newer=error=>error.code==='run_created_by_newer_executor'&&/99\.0\.0/.test(error.reason)&&/升级/.test(error.reason);

test('a new journal opens with a format row naming its creator; a format-1 journal resumes unchanged',t=>{
  const dir=path.join(temp(t,'cm-records-'),'run');start(openRefactorRecords,dir);
  const rows=lines(dir);
  assert.deepEqual(Object.keys(rows[0]),['type','version','createdBy','previous','hash']);
  assert.equal(rows[0].previous,JOURNAL_FORMAT_SEED,'not null: older executors fail their own chain check');
  assert.deepEqual(rows[0].createdBy,{version:1,release:executorRelease()});
  assert.equal(rows[1].type,'context');assert.equal(rows[1].previous,rows[0].hash);
  const reopened=openRefactorRecords(dir);assert.deepEqual(reopened.createdBy,rows[0].createdBy);
  assert.deepEqual(reopened.context,{workflow:'fixture'});
  reopened.acquire();reopened.progressWrite({stage:'resumed'});reopened.release();
  assert.equal(lines(dir).filter(row=>row.type==='format').length,1,'a resume never adds a second format row');
  // Format 1: written by 0.21.7 and earlier, first row previous null.
  const legacy=path.join(temp(t,'cm-records-'),'run');fs.mkdirSync(legacy,{mode:0o700});
  const body={type:'context',value:{workflow:'fixture'},previous:null};
  fs.writeFileSync(path.join(legacy,'execution.jsonl'),JSON.stringify({...body,hash:digest(body)})+'\n',{mode:0o600});
  const old=openRefactorRecords(legacy);assert.equal(old.createdBy,null);
  old.acquire();old.progressWrite({stage:'resumed'});old.release();
  assert.deepEqual(lines(legacy).map(row=>row.type),['context','progress']);
});

test('an older executor reads a newer journal but refuses to write before touching the disk',async t=>{
  const future=await executor(t,'99.0.0').records(),dir=path.join(temp(t,'cm-records-'),'run');start(future.openRefactorRecords,dir);
  const before=snapshot(dir),records=openRefactorRecords(dir);
  assert.deepEqual(records.createdBy,{version:1,release:'99.0.0'},'read-only views still see the run');
  assert.throws(()=>records.acquire(),newer);
  assert.deepEqual(snapshot(dir),before,'no writer lock, no row');
  // The same or an older creator resumes.
  for(const release of [executorRelease(),'0.21.9']){
    const own=path.join(temp(t,'cm-records-'),'run');start(openRefactorRecords,own);
    rewriteFormat(own,body=>({...body,createdBy:{version:1,release}}));
    const opened=openRefactorRecords(own);opened.acquire();opened.progressWrite({stage:'resumed'});opened.release();
  }
});

test('a damaged format row is an invalid creator, never a legacy journal',t=>{
  const damage=[body=>{delete body.createdBy;return body;},body=>({...body,createdBy:{version:1,release:'next'}}),
    body=>({...body,createdBy:{version:2,release:'0.22.0'}}),body=>({...body,extra:true}),body=>({...body,type:'context'}),
    body=>({...body,version:3})];
  for(const change of damage){
    const dir=path.join(temp(t,'cm-records-'),'run');start(openRefactorRecords,dir);rewriteFormat(dir,change);
    assert.throws(()=>openRefactorRecords(dir),error=>error.code==='run_created_by_invalid'&&/创建版本/.test(error.reason));
  }
  // Not re-hashed, or a second format row later: the chain itself is broken.
  const dir=path.join(temp(t,'cm-records-'),'run');start(openRefactorRecords,dir);
  const rows=lines(dir),file=path.join(dir,'execution.jsonl');
  fs.writeFileSync(file,[{...rows[0],createdBy:{version:1,release:'0.1.0'}},...rows.slice(1)].map(row=>JSON.stringify(row)+'\n').join(''));
  assert.throws(()=>openRefactorRecords(dir),{code:'refactor_journal_invalid'});
  const late={type:'format',version:2,createdBy:rows[0].createdBy,previous:rows.at(-1).hash};
  fs.writeFileSync(file,[...rows,{...late,hash:digest(late)}].map(row=>JSON.stringify(row)+'\n').join(''));
  assert.throws(()=>openRefactorRecords(dir),{code:'refactor_journal_invalid'});
});

test('a new journal needs a readable release before creating its directory or lock',async t=>{
  const broken=await executor(t,null).records(),dir=path.join(temp(t,'cm-records-'),'run');
  const records=broken.openRefactorRecords(dir);
  assert.throws(()=>records.acquire(),error=>error.code==='executor_version_unavailable'&&/重新安装 CM/.test(error.reason));
  assert.equal(fs.existsSync(dir),false);
  // A format-1 journal does not need the release: it never had one.
  const legacy=path.join(temp(t,'cm-records-'),'run');fs.mkdirSync(legacy,{mode:0o700});
  const body={type:'context',value:{workflow:'fixture'},previous:null};
  fs.writeFileSync(path.join(legacy,'execution.jsonl'),JSON.stringify({...body,hash:digest(body)})+'\n',{mode:0o600});
  const old=broken.openRefactorRecords(legacy);old.acquire();old.progressWrite({stage:'resumed'});old.release();
});

// A pid that has exited: its writer lock is stale, so acquire would remove and replace it.
const deadPid=()=>spawnSync(process.execPath,['-e','0']).pid;
const staleLock=dir=>fs.writeFileSync(path.join(dir,'.writer.json'),JSON.stringify({pid:deadPid()}),{mode:0o600});
test('a journal another executor wrote after construction is judged before the lock is touched',async t=>{
  // Newer creator: refused with the upgrade reason. The stale lock left in place proves
  // acquire neither removed it nor wrote its own.
  const future=await executor(t,'99.0.0').records(),dir=path.join(temp(t,'cm-records-'),'run');
  const records=openRefactorRecords(dir);
  start(future.openRefactorRecords,dir);staleLock(dir);const before=snapshot(dir);
  assert.throws(()=>records.acquire(),newer);
  assert.deepEqual(snapshot(dir),before,'no lock handling and no row before the refusal');
  assert.throws(()=>openRefactorRecords(dir).acquire(),newer,'reopening applies the same creator check');
  // Format 1 or this release: a reopen is asked for, again before any lock write.
  for(const kind of ['legacy','same']){
    const other=path.join(temp(t,'cm-records-'),'run'),late=openRefactorRecords(other);
    if(kind==='legacy'){fs.mkdirSync(other,{mode:0o700});const body={type:'context',value:{workflow:'fixture'},previous:null};
      fs.writeFileSync(path.join(other,'execution.jsonl'),JSON.stringify({...body,hash:digest(body)})+'\n',{mode:0o600});}
    else start(openRefactorRecords,other);
    staleLock(other);const was=snapshot(other);
    assert.throws(()=>late.acquire(),{code:'refactor_reopen_required'},kind);
    assert.deepEqual(snapshot(other),was,`${kind}: the stale lock is left alone`);
  }
});

test('a newer journal created in the gap before the lock still gets the upgrade reason, and the lock is given back',async t=>{
  const future=await executor(t,'99.0.0').records(),dir=path.join(temp(t,'cm-records-'),'run');
  const records=openRefactorRecords(dir),original=fs.mkdirSync;let raced=false;
  // The journal lands right after the pre-check, while acquire creates the directory.
  fs.mkdirSync=(...args)=>{const result=original.apply(fs,args);
    if(!raced&&args[0]===dir){raced=true;fs.mkdirSync=original;start(future.openRefactorRecords,dir);}return result;};
  try{assert.throws(()=>records.acquire(),newer);}finally{fs.mkdirSync=original;}
  assert.ok(raced,'the race was staged');
  assert.ok(!fs.existsSync(path.join(dir,'.writer.json')),'the lock written in the gap is removed');
});

test('a journal path that is not a plain file is refused without reading it',{skip:process.platform==='win32'},t=>{
  for(const kind of ['fifo','symlink']){
    const dir=path.join(temp(t,'cm-records-'),'run'),records=openRefactorRecords(dir);fs.mkdirSync(dir,{mode:0o700});
    const target=path.join(dir,'execution.jsonl');
    if(kind==='fifo')assert.equal(spawnSync('mkfifo',[target]).status,0,'mkfifo');
    else{const real=path.join(dir,'real.jsonl');fs.writeFileSync(real,'');fs.symlinkSync(real,target);}
    // A FIFO with no writer would block a plain read forever; the refusal must come back at once.
    assert.throws(()=>records.acquire(),{code:'refactor_journal_invalid'},`${kind} after construction`);
    assert.ok(!fs.existsSync(path.join(dir,'.writer.json')),`${kind}: no lock written`);
    assert.throws(()=>openRefactorRecords(dir),{code:'refactor_journal_invalid'},`${kind} at construction`);
  }
});

test('a journal is read only as the file that was checked, and to its end',t=>{
  // A row appended after the size check (by a writer ignoring the lock) is still seen by
  // the recheck after the lock: a reopen is asked for and the lock is given back.
  const grown=path.join(temp(t,'cm-records-'),'run');start(openRefactorRecords,grown);
  const target=path.join(grown,'execution.jsonl'),records=openRefactorRecords(grown),fstat=fs.fstatSync;let appended=false;
  fs.fstatSync=(...args)=>{const stat=fstat.apply(fs,args);
    if(!appended){appended=true;fs.fstatSync=fstat;const last=lines(grown).at(-1).hash,body={type:'progress',value:{stage:'late'},previous:last};
      fs.appendFileSync(target,JSON.stringify({...body,hash:digest(body)})+'\n');}return stat;};
  try{assert.throws(()=>records.acquire(),{code:'refactor_reopen_required'});}finally{fs.fstatSync=fstat;}
  assert.ok(appended,'the growth was staged');
  assert.ok(!fs.existsSync(path.join(grown,'.writer.json')),'the lock is given back');
  // A different, valid journal swapped in before the open, or after the read, is refused.
  // A row appended after the read reached the end, before the last path check, is caught too.
  const late=path.join(temp(t,'cm-records-'),'run');start(openRefactorRecords,late);
  const lateJournal=path.join(late,'execution.jsonl'),lateRecords=openRefactorRecords(late),lstatLate=fs.lstatSync;let lateCalls=0,lateAppended=false;
  fs.lstatSync=(file,...rest)=>{if(file===lateJournal&&++lateCalls===2&&!lateAppended){lateAppended=true;
    const last=lines(late).at(-1).hash,body={type:'progress',value:{stage:'late'},previous:last};
    fs.appendFileSync(lateJournal,JSON.stringify({...body,hash:digest(body)})+'\n');}return lstatLate.call(fs,file,...rest);};
  try{assert.throws(()=>lateRecords.acquire(),{code:'refactor_reopen_required'});}finally{fs.lstatSync=lstatLate;}
  assert.ok(lateAppended,'the late growth was staged');
  assert.ok(!fs.existsSync(path.join(late,'.writer.json')),'the lock is given back after a late growth');
  // Windows refuses to rename over a file that is open for reading, so the after-read swap is POSIX only.
  for(const moment of process.platform==='win32'?['before open']:['before open','after read']){
    const swapped=path.join(temp(t,'cm-records-'),'run'),other=path.join(temp(t,'cm-records-'),'run');
    start(openRefactorRecords,swapped);start(openRefactorRecords,other,{workflow:'other'});
    const journal=path.join(swapped,'execution.jsonl'),swap=()=>fs.renameSync(path.join(other,'execution.jsonl'),journal);
    const open=fs.openSync,lstat=fs.lstatSync;let calls=0,replaced=false;
    if(moment==='before open')fs.openSync=(file,...rest)=>{if(!replaced&&file===journal){replaced=true;swap();}return open.call(fs,file,...rest);};
    else fs.lstatSync=(file,...rest)=>{if(file===journal&&++calls===2&&!replaced){replaced=true;swap();}return lstat.call(fs,file,...rest);};
    try{assert.throws(()=>openRefactorRecords(swapped),{code:'refactor_journal_invalid'},moment);}finally{fs.openSync=open;fs.lstatSync=lstat;}
    assert.ok(replaced,`${moment}: the swap was staged`);
  }
});

const RELEASE_0_21_7='034d460';
const release0217Available=spawnSync('git',['-C',repo,'cat-file','-e',`${RELEASE_0_21_7}^{commit}`]).status===0;
test('the real 0.21.7 cm-test and cm-refactor code refuses a format-2 journal while reading',
  {skip:release0217Available?false:`${RELEASE_0_21_7} 不在本地历史（浅克隆），跳过真实旧代码运行`},async t=>{
  const old=temp(t,'cm-release-0217-');
  const archive=spawnSync('sh',['-c',`git -C "$1" archive ${RELEASE_0_21_7} runtime | tar -x -C "$2"`,'archive',repo,old],{encoding:'utf8'});
  assert.equal(archive.status,0,archive.stderr);
  const load=file=>import(pathToFileURL(path.join(old,file)).href);
  const {openRefactorRecords:openOld}=await load('runtime/js/cm-refactor/records.mjs');
  const {openTestSession}=await load('runtime/js/cm-test/session.mjs');
  const base=temp(t,'cm-records-'),dir=path.join(base,'session'),project=path.join(base,'project');fs.mkdirSync(project);
  start(openRefactorRecords,dir,{workflow:'cm-test'});const before=snapshot(dir);
  assert.throws(()=>openOld(dir),{code:'refactor_journal_invalid'},'cm-refactor host and driver read it this way');
  assert.throws(()=>openTestSession(dir,{project,arguments:{}}),{code:'refactor_journal_invalid'});
  assert.deepEqual(snapshot(dir),before,'0.21.7 wrote nothing, not even its writer lock');
});

// Entry points: the one-line reason reaches the user unchanged.
async function futureJournal(t,dir,context){const future=await executor(t,'99.0.0').records();start(future.openRefactorRecords,dir,context);}

test('cm-test host and driver show the upgrade reason for a newer session',async t=>{
  const base=temp(t,'cm-test-entry-'),project=path.join(base,'project'),session=path.join(base,'session');fs.mkdirSync(project);
  fs.writeFileSync(path.join(project,'input.mjs'),'export const valid = value => value !== null;\n');
  const cases=path.join(base,'cases.json');
  fs.writeFileSync(cases,JSON.stringify({schemaVersion:'1.0',feature:'guide',cases:[{id:'TC-001',origin:'user',kind:'logic',blocking:true,
    acIds:[],taskIds:[],title:'Invalid input',preconditions:[],steps:['Call invalid input'],expected:['Returns error'],cleanup:[]}]}));
  const config={skillDir:path.join(repo,'skills/cm-test'),project,runtime:'codex',arguments:{cases,logic:true},sources:['input.mjs'],
    commands:[],environment:{scope:'local',kind:'web',carrier:'browser',target:'fixture-local-ui'},logHome:path.join(base,'logs')};
  const configPath=path.join(base,'config.json');fs.writeFileSync(configPath,JSON.stringify(config));
  await futureJournal(t,session,{workflow:'cm-test',configDigest:digest(config)});const before=snapshot(session);
  const host=spawnSync(process.execPath,[path.join(repo,'scripts/cm-test-host.mjs'),'serve','--config',configPath,'--session-dir',session],
    {encoding:'utf8',input:'',timeout:60000});
  assert.equal(host.status,1,host.stderr);
  const {error}=JSON.parse(host.stderr.trim().split('\n').at(-1));
  assert.equal(error.code,'run_created_by_newer_executor');assert.match(error.reason,/99\.0\.0/);
  fs.writeFileSync(path.join(base,'plan.json'),JSON.stringify({config:'config.json',answers:'answers',sessionDir:'session',resolution:null}));
  const drive=spawnSync(process.execPath,[path.join(repo,'scripts/cm-test-drive.mjs'),'--plan',path.join(base,'plan.json'),'resume'],
    {encoding:'utf8',timeout:60000});
  assert.equal(drive.status,2,drive.stderr);
  assert.match(drive.stderr,/run_created_by_newer_executor: 此运行由 CM 99\.0\.0 创建/);
  assert.deepEqual(snapshot(session),before);
});

test('cm-refactor host and driver show the reason for a newer or damaged run',async t=>{
  const f=fixture(t),dir=path.join(f.project,'docs/refactors/extract');
  await futureJournal(t,dir,{configDigest:digest(f.config)});const before=snapshot(dir);
  const host=createCmRefactorHost(f.config,{call:()=>{throw new Error('no host call expected');}});
  const status=await host.handle({operation:'resume'});
  assert.equal(status.stage,'blocked');assert.equal(status.reason,'run_created_by_newer_executor');
  assert.match(status.reasonDetail,/此运行由 CM 99\.0\.0 创建/);
  const configPath=path.join(f.temp,'config.json');fs.writeFileSync(configPath,JSON.stringify(f.config));
  fs.writeFileSync(path.join(f.temp,'plan.json'),JSON.stringify({config:'config.json',answers:'answers'}));
  const drive=spawnSync(process.execPath,[path.join(repo,'scripts/cm-refactor-drive.mjs'),'--plan',path.join(f.temp,'plan.json'),'resume'],
    {encoding:'utf8',timeout:60000});
  assert.equal(drive.status,2,drive.stderr);assert.match(drive.stderr,/run_created_by_newer_executor: 此运行由 CM 99\.0\.0 创建/);
  assert.deepEqual(snapshot(dir),before);
  // A damaged creator stops the host at construction; the entry prints its reason.
  rewriteFormat(dir,body=>({...body,createdBy:{version:1,release:'next'}}));
  const entry=spawnSync(process.execPath,[path.join(repo,'scripts/cm-refactor-host.mjs'),'serve','--config',configPath],
    {encoding:'utf8',input:'',timeout:60000});
  assert.equal(entry.status,1,entry.stderr);
  const {error}=JSON.parse(entry.stderr.trim().split('\n').at(-1));
  assert.equal(error.code,'run_created_by_invalid');assert.match(error.reason,/创建版本/);
  // The driver reads the journal itself and shows the same reason, not the bare code.
  const damaged=spawnSync(process.execPath,[path.join(repo,'scripts/cm-refactor-drive.mjs'),'--plan',path.join(f.temp,'plan.json'),'resume'],
    {encoding:'utf8',timeout:60000});
  assert.equal(damaged.status,2,damaged.stderr);
  assert.match(damaged.stderr,/run_created_by_invalid: 运行记录里的创建版本（createdBy）格式不对/);
});
