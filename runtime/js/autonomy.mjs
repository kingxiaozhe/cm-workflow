// Standing "run to the end" authorization (scripts/cm-autonomy.mjs). Like
// --approval-response, the session relays the person's own words; the record
// changes three things: a driver stop waits waitMinutes instead of paging at once
// (the session usually carries on), cm-ai admission may approve a change proposal
// that leaves the requirement contract alone, and the session may reopen a task
// up to AUTO_REOPEN_LIMIT times. Fatal stops page at once (cm-autonomy.mjs notify).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {taskLines,TASK_GRAMMAR,recordedTaskGrammar,specLines,approvedTaskGrammar} from './spec-task-line.mjs';
import {parseTaskScopes,scopesOverlap} from './task-scope.mjs';
import {validateTestCases} from '../../scripts/validate-test-cases.mjs';
import {declaredAcceptanceIds,DEPENDENCY,parseFeatureTaskText} from './cm-ai/cm-ai-admission.mjs';
import {taskNames,acceptanceLanguage,weakensLanguage,versionNote,plainVersionNote,testingLanguage} from './acceptance-language.mjs';

export const AUTONOMY_FILE='autonomy.json',AUTONOMY_OFF_FILE='autonomy.off.json',REOPEN_DIR='autonomy-reopens',AUTO_REOPEN_LIMIT=2;
// Same directory as notify.json (notify.mjs notifyHome); kept here so notify.mjs can import this module.
export const autonomyHome=(env=process.env)=>path.resolve(env.CM_WORKFLOW_HOME||path.join(os.homedir(),'.cm-workflow'));
const iso=value=>typeof value==='string'&&/^\d{4}-\d\d-\d\dT/.test(value)&&Number.isFinite(Date.parse(value));
const words=value=>typeof value==='string'&&value.trim()!==''&&Array.from(value).length<=500;
const record=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);

function readJson(file){
  try{if(!fs.lstatSync(file).isFile())return {invalid:true};return {value:JSON.parse(fs.readFileSync(file,'utf8'))};}
  catch(error){return error.code==='ENOENT'?{missing:true}:{invalid:true};}
}
function writeJson(home,name,value){
  fs.mkdirSync(home,{recursive:true,mode:0o700});
  const target=path.join(home,name),temporary=path.join(home,`.${name}-${randomUUID()}`);
  try{fs.writeFileSync(temporary,JSON.stringify(value,null,1)+'\n',{mode:0o600,flag:'wx'});fs.renameSync(temporary,target);}
  finally{try{fs.unlinkSync(temporary);}catch(error){if(error.code!=='ENOENT')throw error;}}
}

// {on:true,value} only for a regular file the writer below would produce; anything else is off.
export function readAutonomy(env=process.env){
  const read=readJson(path.join(autonomyHome(env),AUTONOMY_FILE));
  if(read.missing)return {on:false,reason:'missing'};
  const value=read.value;
  if(read.invalid||!record(value)||Object.keys(value).sort().join()!=='at,mode,response,version'
    ||value.version!==1||value.mode!=='until_fatal'||!words(value.response)||!iso(value.at))return {on:false,reason:'invalid'};
  return {on:true,value:{version:1,mode:'until_fatal',response:value.response,at:value.at}};
}

export function writeAutonomy(response,{env=process.env,now=Date.now()}={}){
  if(!words(response))throw new Error('autonomy_response_invalid');
  const value={version:1,mode:'until_fatal',response,at:new Date(now).toISOString()};
  writeJson(autonomyHome(env),AUTONOMY_FILE,value);
  return value;
}

// Turning it off keeps the record (renamed) so the last grant stays auditable.
export function clearAutonomy({env=process.env}={}){
  const home=autonomyHome(env);
  try{fs.renameSync(path.join(home,AUTONOMY_FILE),path.join(home,AUTONOMY_OFF_FILE));return true;}
  catch(error){if(error.code==='ENOENT')return false;throw error;}
}

// Automatic reopens per task. Each reopen claims one numbered slot file with an
// exclusive create, which is atomic: concurrent takers (any project) can never
// claim the same slot, and there is no lock to reclaim. A slot left half-written
// by a crash still counts. {count} when a slot was claimed, {refused:true,count}
// when all AUTO_REOPEN_LIMIT are taken (a fatal stop).
const reopenKey=(project,task)=>`${path.resolve(project)}|${task}`;
const slotPrefix=key=>createHash('sha256').update(key).digest('hex').slice(0,32);
// Counted by slot file name, like takeReopen; a group whose files are all unreadable is still shown.
export function readReopens(env=process.env){
  const dir=path.join(autonomyHome(env),REOPEN_DIR),groups={};
  let names;try{names=fs.readdirSync(dir);}catch(error){if(error.code==='ENOENT')return {};throw error;}
  for(const name of names){
    const prefix=/^([0-9a-f]{32})-\d+$/.exec(name)?.[1];if(!prefix)continue;
    let key=null;try{key=JSON.parse(fs.readFileSync(path.join(dir,name),'utf8')).key;}catch{}
    const group=groups[prefix]??={key:null,count:0};group.count++;
    if(typeof key==='string'&&slotPrefix(key)===prefix)group.key=key;
  }
  return Object.fromEntries(Object.entries(groups).map(([prefix,{key,count}])=>[key??`未识别|名额 ${prefix}`,count]));
}
export function takeReopen(project,task,{env=process.env,now=Date.now()}={}){
  if(typeof task!=='string'||!/^\d+\.[^/\\\s]+\/T-\d+$/.test(task))throw new Error('autonomy_task_invalid');
  const dir=path.join(autonomyHome(env),REOPEN_DIR),key=reopenKey(project,task);
  // A count kept some other way is never taken as "none yet".
  if(fs.existsSync(path.join(autonomyHome(env),'autonomy-reopens.json')))throw new Error('autonomy_reopens_legacy');
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  for(let slot=1;slot<=AUTO_REOPEN_LIMIT;slot++){
    try{fs.writeFileSync(path.join(dir,`${slotPrefix(key)}-${slot}`),JSON.stringify({key,slot,at:new Date(now).toISOString()})+'\n',{flag:'wx',mode:0o600});}
    catch(error){if(error.code==='EEXIST')continue;throw error;}
    return {count:slot};
  }
  return {refused:true,count:AUTO_REOPEN_LIMIT};
}

// Parked tasks (skills/cm-ai/references/autonomy-parking.md). A stop that only one
// task needs the person for no longer halts the feature: the task's unfinished edits
// are shelved in a git stash, the question is recorded and paged, and the session
// carries on with tasks that neither wait for the parked one nor write its files
// (Wue 14.ideas-pond: T-005 waited 12.9 h for one answer while seven tasks that did
// not depend on it sat idle). Parking never approves, completes or reopens anything.
export const PARKED_DIR='autonomy-parked';
const TASK_REF=/^\d+\.[^/\\\s]+\/T-\d+$/;
const refuse=(code,reason)=>Object.assign(new Error(code),{code,reason});
const parkedFile=(env,project,task)=>path.join(autonomyHome(env),PARKED_DIR,`${slotPrefix(reopenKey(project,task))}.json`);
const realDirectory=value=>{
  try{const real=fs.realpathSync(path.resolve(value));return fs.lstatSync(real).isDirectory()?real:null;}catch{return null;}
};
function git(project,args,{allow=[0]}={}){
  const result=spawnSync('git',args,{cwd:project,encoding:'utf8',maxBuffer:16*1024*1024,env:{...process.env,GIT_OPTIONAL_LOCKS:'0'}});
  if(result.error||!allow.includes(result.status))
    throw refuse('park_git_failed',`git ${args[0]} 失败：${String(result.stderr||result.error?.message||'').trim().slice(0,200)}`);
  return {status:result.status,stdout:result.stdout};
}
// Paths under the code project that differ from HEAD, relative to the project;
// a rename lists both names. Ignored files are left alone (git stash leaves them too).
function dirtyPaths(project){
  const prefix=git(project,['rev-parse','--show-prefix']).stdout.trim();
  const fields=git(project,['status','--porcelain=v1','-z','--untracked-files=all','--','.']).stdout.split('\0');
  const paths=new Set();
  for(let index=0;index<fields.length;index++){
    const field=fields[index];if(!field)continue;
    const add=name=>paths.add(name.startsWith(prefix)?name.slice(prefix.length):name);
    add(field.slice(3));
    if(/[RC]/.test(field.slice(0,2)))add(fields[++index]??'');
  }
  paths.delete('');
  return {prefix,paths:[...paths].sort()};
}
function readTasks(specsDir,feature){
  const file=path.join(specsDir,feature,'tasks.md');
  let text;
  try{if(!fs.lstatSync(file).isFile()||fs.statSync(file).size>1048576)throw new Error();text=fs.readFileSync(file,'utf8');}
  catch{throw refuse('park_tasks_unreadable',`读不到 ${feature}/tasks.md`);}
  const grammar=approvedTaskGrammar(specsDir),parsed=parseFeatureTaskText(text,{allowDependencyPunctuation:true,grammar});
  if(parsed.error)throw refuse('park_tasks_unreadable',`${feature}/tasks.md 解析失败（${parsed.error}）`);
  return {parsed,scopes:parseTaskScopes(text,{grammar})};
}
function parkedRecord(value){
  const text=item=>typeof item==='string'&&item!=='';
  return record(value)&&value.version===1&&text(value.project)&&text(value.specsDir)&&TASK_REF.test(value.task??'')
    &&words(value.reason)&&iso(value.at)&&/^[0-9a-f]{40,64}$/.test(value.head??'')
    &&(value.stash===null||/^[0-9a-f]{40,64}$/.test(value.stash??''))&&Array.isArray(value.paths)&&value.paths.every(text);
}
// {items,unreadable}: every task still parked, oldest first. A record that is not
// the shape parkTask writes counts as unreadable; callers must not treat it as "none".
export function readParked(env=process.env){
  const dir=path.join(autonomyHome(env),PARKED_DIR),items=[];let unreadable=0,names;
  try{names=fs.readdirSync(dir);}catch(error){if(error.code==='ENOENT')return {items,unreadable};throw error;}
  for(const name of names){
    if(!/^[0-9a-f]{32}\.json$/.test(name))continue;
    const read=readJson(path.join(dir,name));
    if(read.invalid||read.missing||!parkedRecord(read.value)
      ||`${slotPrefix(reopenKey(read.value.project,read.value.task))}.json`!==name){unreadable++;continue;}
    items.push(read.value);
  }
  return {items:items.sort((a,b)=>a.at.localeCompare(b.at)||a.task.localeCompare(b.task)),unreadable};
}

// Which of the feature's open tasks may run while `parked` (task ids of that feature)
// wait for the person: prerequisites done (a parked task is not done, so everything
// behind it waits too), files declared, and no file shared with a parked task.
export function continuableTasks({specsDir,feature,parked}){
  const {parsed,scopes}=readTasks(specsDir,feature),held=[...new Set(parked)];
  const byId=new Map(parsed.tasks.map(task=>[task.id,task])),continuable=[],skipped=[];
  const unknown=held.filter(id=>!scopes.tasks.has(id));
  for(const task of parsed.tasks){
    if(task.completed||task.dropped)continue;
    if(held.includes(task.id)){skipped.push({id:task.id,why:'已搁置，等用户回答'});continue;}
    const waiting=(parsed.dependencies.get(task.id)??[]).filter(id=>{const dep=byId.get(id);return !dep||!(dep.completed||dep.dropped);});
    if(waiting.length){skipped.push({id:task.id,why:`依赖还没完成的 ${waiting.join('、')}`});continue;}
    if(unknown.length){skipped.push({id:task.id,why:`搁置的 ${unknown.join('、')} 没有写明文件范围，无法证明不冲突`});continue;}
    const scope=scopes.tasks.get(task.id)?.scope;
    if(!scope){skipped.push({id:task.id,why:'没有写明文件范围，无法证明不冲突'});continue;}
    const clash=held.find(id=>scopesOverlap(scope,scopes.tasks.get(id).scope));
    if(clash){skipped.push({id:task.id,why:`和搁置的 ${clash} 要改同一个文件`});continue;}
    continuable.push({id:task.id,description:task.description});
  }
  return {continuable,skipped};
}

// Shelve the task's unfinished edits and record the question. Refuses, changing
// nothing, unless every uncommitted change under the code project is one of the
// task's declared files: anything else on disk is not this task's to move.
export function parkTask({project,specsDir,task,reason},{env=process.env,now=Date.now()}={}){
  if(typeof task!=='string'||!TASK_REF.test(task))throw new Error('autonomy_task_invalid');
  if(!words(reason))throw new Error('autonomy_reason_invalid');
  const code=realDirectory(project),specs=realDirectory(specsDir);
  if(!code||!specs)throw refuse('park_path_invalid','代码目录或规格目录不存在');
  if(specs===code||specs.startsWith(code+path.sep))throw refuse('park_specs_inside_project','规格目录在代码目录里面，搁置会把规格和审查记录一起收走');
  const [feature,taskId]=task.split('/'),{parsed,scopes}=readTasks(specs,feature);
  const entry=parsed.tasks.find(item=>item.id===taskId);
  if(!entry||entry.completed||entry.dropped)throw refuse('park_task_not_open',`${task} 不是未完成的任务`);
  const scope=scopes.tasks.get(taskId)?.scope;
  if(!scope)throw refuse('park_scope_missing',`${task} 没有写明文件范围（- 范围:）`);
  const file=parkedFile(env,code,task);
  if(fs.existsSync(file))throw refuse('park_already_parked',`${task} 已经搁置`);
  if(git(code,['rev-parse','--is-inside-work-tree'],{allow:[0,128]}).status!==0)throw refuse('park_not_git','代码目录不在 git 仓库里');
  const head=git(code,['rev-parse','--verify','HEAD']).stdout.trim(),{paths}=dirtyPaths(code);
  const outside=paths.filter(item=>!scope.includes(item));
  if(outside.length)throw refuse('park_changes_outside_scope',
    `代码目录里有本任务范围之外的未提交改动：${outside.slice(0,10).join('、')}${outside.length>10?` 等 ${outside.length} 个`:''}`);
  const value={version:1,project:code,specsDir:specs,task,reason:reason.trim(),at:new Date(now).toISOString(),head,stash:null,paths};
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  // Exclusive create first: two sessions can never both shelve the same task. Until the stash is
  // recorded the file says "pending", which no reader accepts: a crash in between reads as an
  // unreadable record (everything stops) instead of a parked task with nothing shelved.
  try{fs.writeFileSync(file,JSON.stringify({...value,stash:paths.length?'pending':null},null,1)+'\n',{flag:'wx',mode:0o600});}
  catch(error){if(error.code==='EEXIST')throw refuse('park_already_parked',`${task} 已经搁置`);throw error;}
  if(paths.length){
    const top=()=>git(code,['rev-parse','--verify','--quiet','refs/stash'],{allow:[0,1]}).stdout.trim();
    let shelved=false;
    try{
      const before=top();
      git(code,['stash','push','--include-untracked','--message',`cm-parked ${task}`,'--','.']);
      const after=top();
      if(!after||after===before)throw refuse('park_git_failed','git stash 没有收走任何改动');
      // Another process stashing in the same repository could own the top entry: only ours carries the task.
      if(!git(code,['log','-1','--format=%s',after]).stdout.includes(`cm-parked ${task}`))
        throw refuse('park_git_failed',`git stash 的顶部条目不是本次收存的（有别的进程同时在用 stash）；本任务的改动在 git stash list 里标着 cm-parked ${task} 的那条`);
      shelved=true;value.stash=after;
      // A ref of its own keeps the shelved commit alive even if the stash list is cleared.
      git(code,['update-ref',`refs/cm-workflow/parked/${path.basename(file,'.json')}`,after]);
      const left=dirtyPaths(code).paths;
      if(left.length)throw refuse('park_stash_incomplete',`收存后代码目录仍有未提交改动：${left.slice(0,10).join('、')}`);
      writeJson(path.dirname(file),path.basename(file),value);
    }catch(error){
      // Only a stash this call just pushed is popped (it is still the top entry); then the record goes.
      if(shelved){
        const back=spawnSync('git',['stash','pop'],{cwd:code,env:process.env});
        if(back.status!==0)throw refuse('park_stash_incomplete',
          `${error.reason??error.message}；改动放不回去，仍在 git stash ${value.stash}（refs/cm-workflow/parked/${path.basename(file,'.json')}），搁置记录保留为不可读，先由用户处理`);
        spawnSync('git',['update-ref','-d',`refs/cm-workflow/parked/${path.basename(file,'.json')}`],{cwd:code,env:process.env});
      }
      try{fs.unlinkSync(file);}catch{}
      throw error;
    }
  }
  return value;
}

// May the parked task be reopened on top of what was finished meanwhile? Only when
// every file it had touched is back at the content it had when it was parked, so none
// of its unreviewed edits can enter the new run as existing code, and nothing under
// the code project is uncommitted, so no other unfinished task's edits can either.
// The record is then kept under a done- name. {ok:false,paths|uncommitted} leaves it parked.
export function unparkTask(project,task,{env=process.env,now=Date.now()}={}){
  if(typeof task!=='string'||!TASK_REF.test(task))throw new Error('autonomy_task_invalid');
  const code=realDirectory(project);
  if(!code)throw refuse('park_path_invalid','代码目录不存在');
  const file=parkedFile(env,code,task),read=readJson(file);
  if(read.missing)throw refuse('park_not_parked',`${task} 没有搁置记录`);
  if(read.invalid||!parkedRecord(read.value)||read.value.project!==code||read.value.task!==task)throw refuse('park_record_invalid','搁置记录无法读取');
  const value=read.value,prefix=git(code,['rev-parse','--show-prefix']).stdout.trim(),changed=[];
  if(git(code,['cat-file','-e',`${value.head}^{commit}`],{allow:[0,1,128]}).status!==0)
    throw refuse('park_record_invalid','搁置时的提交在仓库里找不到，无法核对');
  // Whatever is uncommitted now was reviewed by no finished run (parking needs finished tasks
  // committed): accepting drift over it would turn it into existing code of the reopened task.
  const pending=dirtyPaths(code).paths;
  if(pending.length)return {ok:false,uncommitted:pending,paths:[],record:value};
  for(const item of value.paths){
    const existed=git(code,['cat-file','-e',`${value.head}:${prefix}${item}`],{allow:[0,1,128]}).status===0;
    if(existed){if(git(code,['diff','--quiet',value.head,'--',item],{allow:[0,1]}).status!==0)changed.push(item);}
    else if(fs.existsSync(path.join(code,item)))changed.push(item);
  }
  if(changed.length)return {ok:false,paths:changed,record:value};
  fs.renameSync(file,path.join(path.dirname(file),`done-${path.basename(file,'.json')}-${new Date(now).toISOString().replace(/[^0-9]/g,'')}.json`));
  return {ok:true,record:value};
}

const DOCUMENTS=['requirements.md','design.md','tasks.md'],CHANGEABLE=new Set(['design.md','tasks.md','test-cases.json']);
const userCases=source=>{
  if(source===undefined)return new Map();
  const cases=JSON.parse(source)?.cases;
  if(!Array.isArray(cases))throw new Error('cases');
  return new Map(cases.filter(item=>item?.origin==='user').map(item=>[item.id,JSON.stringify(item)]));
};

const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const sortedObject=value=>Array.isArray(value)?value.map(sortedObject):record(value)
  ?Object.fromEntries(Object.keys(value).sort().map(key=>[key,sortedObject(value[key])])):value;
const equalJson=(a,b)=>same(sortedObject(a),sortedObject(b));
const includesAll=(after,before)=>before.every(value=>after.includes(value));

// Preserve old task clauses exactly. Design-only details may evolve, but
// explicit acceptance wording and fenced examples are retained as written.
// Added task sections/metadata cannot silently rewrite an older task's duties.
const versionHeading=/^(?:任务版本|设计版本|版本历史|版本记录|变更记录|Version history)$/i;
const versionRow=/^\|[^\r\n]*\bv\d+\b[^\r\n]*\|\s*$/;
const indent=body=>/^[ \t]*/.exec(body)[0].length;

function protectedRows(source,{grammar=TASK_GRAMMAR,priorIds=null,tasks=false}={}){
  const rows=[],ids=new Set(),declarations=[];let owner=null,ownerIndent=0,historyLevel=null;
  const physical=specLines(source);
  for(const line of tasks?taskLines(source,{grammar}):physical){
    const {body,declaration}=line;
    // Grammar 1 still decides declarations, but blank lines in a fence remain
    // literal bytes in both sides of a grammar-transition comparison.
    const fenced=line.fenced||physical[line.index]?.fenced===true;
    if(!body.trim()&&!fenced)continue;
    const heading=fenced?null:/^\s*(#{1,6})\s+(.+?)\s*$/.exec(body);
    if(heading){
      if(historyLevel!==null&&heading[1].length<=historyLevel)historyLevel=null;
      if(versionHeading.test(heading[2]))historyLevel=heading[1].length;
    }
    if(declaration){
      if(ids.has(declaration.id))throw new Error('duplicate task');ids.add(declaration.id);declarations.push({id:declaration.id,start:line.start});
      owner=declaration.id;ownerIndent=indent(body);
      if(priorIds&&!priorIds.has(owner)&&
        (declaration.completed||!/^\[NEW\](?:\s|$)/.test(declaration.description)))throw new Error('new task');
    }else if(owner!==null&&!(indent(body)>ownerIndent&&!/^\s*#/.test(body)))owner=null;
    if(priorIds&&owner!==null&&!priorIds.has(owner)){
      const affected=taskNames(body).find(id=>priorIds.has(id));
      if(affected&&(acceptanceLanguage(body)||weakensLanguage(body)))throw new Error(`override:${affected}`);
      continue;
    }
    rows.push({text:fenced?body:body.trimEnd(),start:line.start,owner,fenced,heading,history:historyLevel!==null&&!fenced&&versionRow.test(body),
      scope:tasks&&owner!==null&&!fenced&&!declaration?/^(\s*-\s*(?:范围|scope)\s*[:：]\s*)(.*)$/i.exec(body):null});
  }
  return {rows,ids,declarations};
}
function scopePaths(raw){
  const paths=[...raw.matchAll(/`([^`]+)`/g)].map(match=>match[1]);
  return paths.length&&raw.replace(/`[^`]+`/g,'').replace(/[\s,，、]/g,'')===''&&new Set(paths).size===paths.length?paths:null;
}
function documentProblem(before,after,file,grammar){
  if(before===after&&(!file.endsWith('/tasks.md')||grammar===TASK_GRAMMAR))return null;
  try{
    const tasks=file.endsWith('/tasks.md'),old=protectedRows(before,{tasks,grammar});
    const next=protectedRows(after,{tasks,priorIds:tasks?old.ids:null});
    if(!tasks){
      const protectedDesign=old.rows.some(row=>row.fenced||acceptanceLanguage(row.text));
      // No task/AC contract is built from design-only implementation details.
      // Keep explicit legacy acceptance statements and examples protected.
      // A newly added design version note about tests or acceptance still reaches the
      // history check below; notes already in the approved design do not.
      // Matched by count, so a duplicated or copied-over approved note counts as new.
      const approvedNotes=new Map();
      for(const row of old.rows)if(row.history)approvedNotes.set(row.text,(approvedNotes.get(row.text)??0)+1);
      const newNote=row=>{const left=approvedNotes.get(row.text)??0;if(left>0){approvedNotes.set(row.text,left-1);return false;}return true;};
      if(!protectedDesign&&!next.rows.some(row=>acceptanceLanguage(row.text)||weakensLanguage(row.text)
        ||row.history&&newNote(row)&&!plainVersionNote(row.text)&&testingLanguage(row.text)))return null;
    }
    let position=0;
    for(const row of next.rows){
      const prior=old.rows[position];
      if(prior?.text===row.text&&prior.owner===row.owner){position++;continue;}
      // A history row is metadata only in an explicitly named history section;
      // a table elsewhere may contain an obligation and is never ignored.
      if(row.history){
        const note=versionNote(row.text),affected=taskNames(note).find(id=>old.ids.has(id));
        if(affected&&(acceptanceLanguage(note)||weakensLanguage(note)||testingLanguage(note)))
          return `${file}（${affected}）的版本说明改变了既有验收，需明确确认规格变更`;
        // Without a named task, a note about tests or acceptance still cannot be shown
        // not to weaken an obligation, unless it only states that nothing changed.
        if(!plainVersionNote(note)&&testingLanguage(note))
          return `${file} 的版本说明涉及测试或验收，无法证明验收未减弱，需明确确认规格变更`;
        continue;
      }
      if(!tasks&&!row.fenced&&!acceptanceLanguage(row.text)&&!weakensLanguage(row.text))continue;
      if(tasks&&!row.fenced&&row.heading){
        // A new subsection is scaffolding only when it introduces a NEW task,
        // never when it changes the grouping/meaning of an existing task.
        const index=next.rows.indexOf(row),following=next.rows.slice(index+1);
        const level=row.heading[1].length,until=following.findIndex(item=>item.heading&&item.heading[1].length<=level);
        const block=until<0?following:following.slice(0,until);
        const boundary=until<0?after.length:following[until].start;
        const newTasks=next.declarations.filter(item=>item.start>row.start&&item.start<boundary);
        if(newTasks.length&&newTasks.every(item=>!old.ids.has(item.id))
          &&!block.some(item=>item.owner!==null&&old.ids.has(item.owner))
          &&!acceptanceLanguage(row.text)&&!weakensLanguage(row.text))continue;
      }
      if(tasks&&!row.fenced){
        const dependency=DEPENDENCY.exec(row.text);
        if(dependency&&!old.ids.has(dependency[1])&&next.ids.has(dependency[1])
          &&dependency[2].split(/[,，、\s]+/).filter(Boolean).every(id=>next.ids.has(id)))continue;
      }
      if(prior?.owner===row.owner&&prior?.scope&&row.scope){
        const was=scopePaths(prior.scope[2]),now=scopePaths(row.scope[2]);
        if(was&&now&&includesAll(now,was)){position++;continue;}
      }
      return `${file}${prior?.owner?`（${prior.owner}）`:''} 的既有条款改变，无法证明验收未减弱，需明确确认规格变更`;
    }
    if(position!==old.rows.length||tasks&&!includesAll([...next.ids],[...old.ids]))
      return `${file} 删除了既有条款或任务，需明确确认规格变更`;
    return null;
  }catch(error){
    const affected=/^override:(T-[A-Za-z0-9._-]+)$/.exec(error.message)?.[1];
    return affected?`${file}（${affected}）的新任务条款改变了既有验收，需明确确认规格变更`:
      `${file} 无法可靠比较，需明确确认规格变更`;
  }
}

function caseProtectionProblem(before,after,file,references,acceptanceIds,taskIds){
  let old,next;
  try{
    old=before===undefined?null:JSON.parse(before);next=after===undefined?null:JSON.parse(after);
    if(old&&validateTestCases(old).length||next&&validateTestCases(next).length)throw new Error('cases');
  }catch{return '提案的测试用例无法解析';}
  if(old===null)return null;
  const {cases:was,...beforeContract}=old,{cases:now=[],...afterContract}=next??{};
  if(next!==null&&!equalJson(beforeContract,afterContract))return `${file} 用例合同改变，需明确确认规格变更`;
  // A written reference is retained even when an old case mislabeled itself
  // optional. The boolean alone cannot override an approved task's obligation.
  for(const prior of was.filter(item=>item.blocking||references.has(item.id)
    ||item.acIds.some(id=>acceptanceIds.has(id))&&item.taskIds.some(id=>taskIds.has(id)))){
    const candidate=now.find(item=>item.id===prior.id);
    if(!candidate)return `${file} 删除了必验用例 ${prior.id}，需明确确认规格变更`;
    if(prior.blocking&&candidate.blocking!==true)return `${file} 降低了 ${prior.id} 的 blocking，需明确确认规格变更`;
    // QA defers a case until every linked task completes. Adding a task can
    // therefore delay a mandatory check: task bindings must be the same set.
    // AC additions retain the old obligations; JSON key order and provenance
    // do not change the required preconditions/steps/outcome.
    for(const key of Object.keys(prior)){
      if(['id','blocking','origin'].includes(key))continue;
      const preserved=key==='taskIds'?includesAll(candidate[key],prior[key])&&includesAll(prior[key],candidate[key])
        :key==='acIds'?includesAll(candidate[key],prior[key])
        :equalJson(prior[key],candidate[key]);
      if(!preserved)return `${file} 改变了必验用例 ${prior.id} 的 ${key}，需明确确认规格变更`;
    }
    if(Object.keys(candidate).some(key=>!Object.hasOwn(prior,key)))return `${file} 改变了必验用例 ${prior.id} 的字段，需明确确认规格变更`;
  }
  return null;
}

// Whether a change proposal may be approved under the standing authorization,
// judged from the complete before/after contents. A generated/inferred blocking
// case is an obligation too. Unknown prose edits are not presumed harmless.
// Returns null when it may, else the reason in plain words.
export function standingProposalProblem(before,proposal){
  if(!record(before)||!Array.isArray(before.directories)||!before.directories.every(dir=>typeof dir==='string')
    ||!record(before.files)||!Object.values(before.files).every(value=>typeof value==='string')
    ||!record(proposal)||!record(proposal.files)||!Object.keys(proposal.files).length
    ||!Object.values(proposal.files).every(value=>typeof value==='string')
    ||!Array.isArray(proposal.changedUserCases)||!Array.isArray(proposal.removed))return '提案内容不完整，无法判断';
  if(proposal.changedUserCases.length)return '提案删除或减弱了用户用例';
  if(proposal.removed.length)return '提案删除了功能';
  const features=new Set(Object.keys(proposal.files).map(file=>file.split('/')[0]));
  for(const feature of features){
    if(!before.directories.includes(feature))return '提案新增了功能';
    if(DOCUMENTS.some(name=>typeof proposal.files[`${feature}/${name}`]!=='string'))return '提案内容不完整，无法判断';
  }
  for(const [file,content] of Object.entries(proposal.files)){
    const [feature,name,...rest]=file.split('/');
    if(rest.length||!DOCUMENTS.includes(name)&&name!=='test-cases.json')return `提案改了规格以外的文件（${file}）`;
    if(content!==before.files[file]&&!CHANGEABLE.has(name))return '提案改了需求';
  }
  let grammar=recordedTaskGrammar(undefined);
  try{if(before.status!==undefined)grammar=recordedTaskGrammar(JSON.parse(before.status)?.taskGrammar);}
  catch{return '原规格语法记录无法解析，需明确确认规格变更';}
  for(const feature of features){
    const file=`${feature}/test-cases.json`;
    let was,now;
    // A test-cases.json the proposal leaves out is deleted on save: its user cases count as removed.
    try{was=userCases(before.files[file]);now=userCases(proposal.files[file]);}
    catch{return '提案的测试用例无法解析';}
    for(const [id,item] of was)if(now.get(id)!==item)return '提案删除或减弱了用户用例';
    const references=new Set(DOCUMENTS.flatMap(name=>before.files[`${feature}/${name}`]?.match(/\bTC-\d{3,}\b/g)??[]));
    const caseProblem=caseProtectionProblem(before.files[file],proposal.files[file],file,references,
      declaredAcceptanceIds(before.files[`${feature}/requirements.md`]??''),
      new Set(taskLines(before.files[`${feature}/tasks.md`]??'',{grammar}).filter(row=>row.declaration).map(row=>row.declaration.id)));
    if(caseProblem)return caseProblem;
  }
  for(const feature of features)for(const name of ['design.md','tasks.md']){
    const file=`${feature}/${name}`;
    if(typeof before.files[file]!=='string')return '提案内容不完整，无法判断';
    const problem=documentProblem(before.files[file],proposal.files[file],file,grammar);
    if(problem)return problem;
  }
  return null;
}

// The saved archive (.reviews/prd-change-<digest>.json) must be this proposal and
// must be exactly what the specs now hold: features listed, proposal files written,
// every other feature untouched.
export function standingArchiveProblem(specsDir,archive,digest){
  if(!record(archive)||archive.proposal?.proposalDigest!==digest)return '找不到这份提案的归档';
  const problem=standingProposalProblem(archive.before,archive.proposal);
  if(problem)return problem;
  const {before,proposal}=archive;
  const listed=fs.readdirSync(specsDir).filter(dir=>/^\d+\./.test(dir)).sort();
  if(listed.join('\n')!==[...before.directories].sort().join('\n'))return '规格目录的功能与提案不一致';
  // What the save leaves (cm-prd change.mjs applyPrdChange): the selected features hold
  // exactly the proposal's files, every other feature its original ones. Compare the
  // complete spec file set, so a file the archive does not list cannot stay on disk.
  const selected=Array.isArray(archive.selected)?archive.selected:[...new Set(Object.keys(proposal.files).map(file=>file.split('/')[0]))];
  const expected={...before.files};
  for(const file of Object.keys(expected))if(selected.includes(file.split('/')[0]))delete expected[file];
  Object.assign(expected,proposal.files);
  const onDisk={};
  for(const dir of listed)for(const name of [...DOCUMENTS,'test-cases.json']){
    const file=`${dir}/${name}`;try{onDisk[file]=fs.readFileSync(path.join(specsDir,file),'utf8');}catch(error){if(error.code!=='ENOENT')return '规格文件与提案不一致';}
  }
  const files=Object.keys(expected).sort();
  if(files.join('\n')!==Object.keys(onDisk).sort().join('\n')||files.some(file=>onDisk[file]!==expected[file]))return '规格文件与提案不一致';
  return null;
}
