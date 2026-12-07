// S2a offline content binding only. No reviewer authentication or task writes.
// Trusted fixture hosts only: callers own authorization and a quiescent root.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import { digest } from './contracts.mjs';
import {captureSpecificationMaterial,readSpecificationMaterial,verifySpecificationMaterial,leanSpecificationMaterial} from './specification-material.mjs';
import {resolveCodeProjects,validateCodeProjectPaths,
  codeProjectInstructionPaths,assertCodeProjectSelections} from './code-projects.mjs';
import {identifyApprovedBootstrapFeature} from './bootstrap-feature.mjs';
import {SYMLINK_BASELINE_VERSION,reviewPackageVersion,readSymlinkRecord,validateSymlinkRecord,symlinkRecord,projectedPathStat,
  assertRealParents,lstatOrMissing,resolveSymlinkTarget} from './symlink-material.mjs';

const FILE_LIMIT=1024*1024, SNAPSHOT_LIMIT=2*1024*1024, FILE_COUNT=256;
// Read-only view for callers that must refuse an oversized delivery before it is written.
export const REVIEW_MATERIAL_LIMITS=Object.freeze({file:FILE_LIMIT,total:SNAPSHOT_LIMIT,count:FILE_COUNT});
// Inventory budgets bound scanning, independently of the much smaller review body.
const INVENTORY_COUNT=10000, INVENTORY_LIMIT=1024*1024*1024;
const IGNORE_COUNT=10000, IGNORE_BYTES=1024*1024;
const materialPath=(p,selected)=>selected.has(p)||p.split('/').at(-1)==='AGENTS.md';
// Fixed dependency/cache directories, not caller-controlled business exclusions.
// Keep this narrower than the discovery scanner: dist/build may be authored files.
const dependencyDirectories=new Set(['.venv','node_modules','__pycache__','.pytest_cache','.ruff_cache']);
const junkDirectories=new Set(['.appledouble','xcuserdata','.build','.swiftpm','deriveddata']);
const junkFile=name=>name==='.DS_Store'||name.startsWith('._')||name==='Thumbs.db'||name.endsWith('.xcuserstate');
const inDependencyDirectory=p=>p.split('/').slice(0,-1).some(part=>dependencyDirectories.has(part.toLowerCase()));
// CocoaPods installs ios/Pods as a generated tree whose headers are symlinks.
// It is a dependency root like node_modules, but every other dependency root
// here is a fixed name, while this one is recognised from the filesystem. That
// makes the predicate itself a security boundary: whatever it accepts leaves
// the snapshot silently, so both the traversal and the scope guard must ask
// exactly this one function, and it must be expensive to satisfy by accident
// or on purpose. Four independent CocoaPods artefacts are required — the name,
// the two generated entries inside, and the Podfile.lock beside it — so an
// authored directory called pods/ still enters the snapshot and its symlinks
// still fail closed.
function isCocoaPodsRoot(absolute) {
  if(path.basename(absolute).toLowerCase()!=='pods')return false;
  try {
    return fs.lstatSync(path.join(absolute,'Manifest.lock')).isFile()
      && fs.lstatSync(path.join(absolute,'Pods.xcodeproj')).isDirectory()
      && fs.lstatSync(path.join(path.dirname(absolute),'Podfile.lock')).isFile();
  } catch { return false; }
}
const inCocoaPodsTree=(root,p)=>{
  const parts=p.split('/');
  return parts.slice(0,-1).some((part,index)=>isCocoaPodsRoot(path.join(root,...parts.slice(0,index+1))));
};
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const inside=(root,p)=>p===root||p.startsWith(root+path.sep);
function trustedGit(root){
  for(const directory of (process.env.PATH??'').split(path.delimiter)){
    if(!directory||!path.isAbsolute(directory))continue;
    try {const bin=fs.realpathSync(path.join(directory,process.platform==='win32'?'git.exe':'git'));
      if(!inside(root,bin)&&fs.statSync(bin).isFile()){fs.accessSync(bin,fs.constants.X_OK);return bin;}
    }catch{}
  }
  return null;
}
// Listing ignored AGENTS.md walks every ignored directory. A large local build
// tree (Wue specs8: 67 GB under an ignored .artifacts/) took about 11 s; at the
// old 10 s limit the query timed out, the Git rules were dropped and the whole
// ignored tree entered the inventory until the 1 GiB limit refused the run.
export const GIT_IGNORE_TIMEOUT_MS=120000;
function gitIgnore(root,legacy=false){
  const bin=trustedGit(root);if(!bin)return null;
  const safePath=(process.env.PATH??'').split(path.delimiter).filter(dir=>{
    if(!dir||!path.isAbsolute(dir))return false;
    try{return !inside(root,fs.realpathSync(dir));}catch{return false;}
  }).join(path.delimiter);
  const env={PATH:safePath,HOME:os.tmpdir(),USERPROFILE:os.tmpdir(),TMPDIR:os.tmpdir(),TMP:os.tmpdir(),TEMP:os.tmpdir(),
    LANG:'C.UTF-8',LC_ALL:'C.UTF-8',GIT_NO_REPLACE_OBJECTS:'1',GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0',
    GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:os.devNull};
  const run=args=>spawnSync(bin,['--no-optional-locks','-c','core.fsmonitor=false','-C',root,...args],
    {env,timeout:GIT_IGNORE_TIMEOUT_MS,maxBuffer:16*1024*1024});
  const ruleBytes=file=>{
    let fd;
    try{
      const before=fs.lstatSync(file,{bigint:true});
      if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1n||before.size>1024n*1024n)throw Error('unsafe_ignore_rule');
      fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));
      if(statKey(before)!==statKey(fs.fstatSync(fd,{bigint:true})))throw Error('unsafe_ignore_rule');
      const bytes=Buffer.alloc(Number(before.size)+1),count=fs.readSync(fd,bytes,0,bytes.length,0);
      if(count!==Number(before.size)||statKey(before)!==statKey(fs.fstatSync(fd,{bigint:true}))
        ||statKey(before)!==statKey(fs.lstatSync(file,{bigint:true})))throw Error('unsafe_ignore_rule');
      return bytes.subarray(0,count);
    }finally{if(fd!==undefined)fs.closeSync(fd);}
  };
  try {
    const top=run(['rev-parse','--show-toplevel']);
    if(top.error||top.status!==0)return null;
    const worktree=fs.realpathSync(top.stdout.toString('utf8').trim());
    if(!inside(worktree,root))return null;
    const result=run(['ls-files','--others','--ignored','--exclude-standard','--directory','-z']);
    const agents=run(['ls-files','--cached','--others','--exclude-standard','-z','--','AGENTS.md','**/AGENTS.md']);
    // One walk of the ignored tree for both names: each such query visits every
    // ignored file, and two of them made a single capture take about 22 s on a
    // 67 GB ignored build tree (Wue specs8), long enough to miss host heartbeats.
    const ignoredNamed=run(['ls-files','--others','--ignored','--exclude-standard','-z','--','AGENTS.md','**/AGENTS.md','.gitignore','**/.gitignore']);
    const ignoredAs=name=>({error:ignoredNamed.error,status:ignoredNamed.status,
      stdout:Buffer.from((ignoredNamed.stdout??Buffer.alloc(0)).toString('utf8').split('\0').filter(p=>p&&path.posix.basename(p)===name).map(p=>p+'\0').join(''),'utf8')});
    const ignoredAgents=ignoredAs('AGENTS.md');
    const rules=run(['ls-files','--cached','--others','--exclude-standard','-z','--','.gitignore','**/.gitignore']);
    const ignoredRules=ignoredAs('.gitignore');
    const config=run(['config','--local','--list','--null']);
    const excludesFile=run(['config',...(legacy?['--local']:[]),'--path','--get','core.excludesfile']);
    if([result,agents,ignoredAgents,rules,ignoredRules,config].some(row=>row.error||row.status!==0)
      ||excludesFile.error||![0,1].includes(excludesFile.status))return null;
    const entries=result.stdout.toString('utf8').split('\0').filter(Boolean);
    const ignoredDirectories=new Set(entries.filter(p=>p.endsWith('/')).map(p=>p.slice(0,-1)));
    const ignored=new Set(entries
      .map(p=>p.endsWith('/')?p.slice(0,-1):p));
    const agentPaths=new Set([agents,ignoredAgents].flatMap(row=>row.stdout.toString('utf8').split('\0').filter(Boolean)));
    const names=[...new Set([rules,ignoredRules].flatMap(row=>row.stdout.toString('utf8').split('\0').filter(Boolean)))].sort();
    const input=names.map(name=>[name,sha(ruleBytes(path.join(root,name)))]);
    // Git resolves rules from the worktree root down to this code root. Bind
    // every ancestor, including absent files, so a later rule cannot silently
    // change the checked surface of a split-root project.
    for(let directory=worktree;inside(directory,root)&&directory!==root;directory=path.join(directory,path.relative(directory,root).split(path.sep)[0])){
      const file=path.join(directory,'.gitignore');
      input.push([`ancestor:${path.relative(worktree,file)}`,fs.existsSync(file)?sha(ruleBytes(file)):null]);
    }
    let coreExcludesFile=null;
    if(excludesFile.status===0){
      const configured=excludesFile.stdout.toString('utf8').trim();
      if(!configured||!path.isAbsolute(configured))return null;
      coreExcludesFile={valueDigest:sha(configured),sha256:fs.existsSync(configured)?sha(ruleBytes(configured)):null};
      input.push(['core.excludesFile',coreExcludesFile.sha256]);
    }
    const gitDir=run(['rev-parse','--absolute-git-dir']);
    if(gitDir.error||gitDir.status!==0)return null;
    const exclude=path.join(gitDir.stdout.toString('utf8').trim(),'info','exclude');
    if(fs.existsSync(exclude))input.push(['.git/info/exclude',sha(ruleBytes(exclude))]);
    return {ignored,ignoredDirectories,agentPaths,coreExcludesFile,sources:input.map(([name,hash])=>({path:name,sha256:hash})),
      configDigest:sha(config.stdout),worktreeDigest:sha(worktree),
      sourceDigest:digest({rules:input,config:sha(config.stdout),worktree:sha(worktree)})};
  }catch{return null;}
}
function ignorePolicy(root){
  const git=gitIgnore(root,true);
  return {version:1,builtinDigest:digest({directories:[...junkDirectories].sort(),files:['.DS_Store','._*','Thumbs.db','*.xcuserstate']}),
    gitSourceDigest:git?.sourceDigest??null,gitSources:git?.sources??null,
    gitConfigDigest:git?.configDigest??null,gitWorktreeDigest:git?.worktreeDigest??null,
    ignored:git?.ignored??new Set(),
    ignoredDirectories:git?.ignoredDirectories??new Set(),agentPaths:git?.agentPaths??new Set()};
}
const builtinDigest=()=>digest({directories:[...junkDirectories].sort(),files:['.DS_Store','._*','Thumbs.db','*.xcuserstate']});
// Version 2 records decisions, not mutable rule inputs. The size bound is part
// of the decision: an oversized Git inventory uses only the fixed junk list.
function stableIgnorePolicy(root,builtinOnly=false){
  const git=builtinOnly?null:gitIgnore(root);
  const ignoredPaths=git?[...git.ignored].sort():[];
  const ignoredDirectories=git?[...git.ignoredDirectories].sort():[];
  let bounded=ignoredPaths.length<=IGNORE_COUNT
    &&Buffer.byteLength(JSON.stringify([ignoredPaths,ignoredDirectories]))<=IGNORE_BYTES;
  if(bounded)try{[...ignoredPaths,...ignoredDirectories].forEach(ignoredInventoryPath);}catch{bounded=false;}
  const mode=builtinOnly?'builtin_limit':!git?'builtin':bounded?'git':'builtin_limit';
  return {version:2,builtinDigest:builtinDigest(),mode,
    ignoredPaths:mode==='git'?ignoredPaths:[],
    ignoredDirectories:mode==='git'?ignoredDirectories:[],
    coreExcludesFile:mode==='git'?git.coreExcludesFile:null,
    ignored:new Set(mode==='git'?ignoredPaths:[]),
    agentPaths:git?.agentPaths??new Set(),gitSourceDigest:mode==='git'?git.sourceDigest:null};
}
const stablePublicPolicy=policy=>({version:2,builtinDigest:policy.builtinDigest,mode:policy.mode,
  ignoredPaths:policy.ignoredPaths,ignoredDirectories:policy.ignoredDirectories,
  coreExcludesFile:policy.coreExcludesFile});
function stableSnapshotPolicy(root,baseline,current=stableIgnorePolicy(root,baseline.mode==='builtin_limit')){
  return {ignored:new Set([...baseline.ignoredPaths,...current.ignoredPaths]),
    ignoredDirectories:new Set([...baseline.ignoredDirectories,...current.ignoredDirectories]),
    // A secret name is skipped only while Git ignores it now: a baseline-only
    // decision would let an .env that lost its ignore rule be committed unreviewed.
    currentIgnored:new Set(current.ignoredPaths),currentIgnoredDirectories:new Set(current.ignoredDirectories),
    agentPaths:current.agentPaths,gitSourceDigest:current.gitSourceDigest};
}
function ignoredByPolicy(p,policy){
  return policy.ignored.has(p)||[...policy.ignoredDirectories].some(dir=>p.startsWith(dir+'/'))
    ||junkFile(p.split('/').at(-1))||p.split('/').some(part=>junkDirectories.has(part.toLowerCase()));
}
function comparableFiles(files,policy,protectedPaths){
  return files.filter(file=>protectedPaths.has(file.path)||file.path.split('/').at(-1)==='AGENTS.md'
    ||!ignoredByPolicy(file.path,policy));
}
const publicPolicy=policy=>({version:policy.version,builtinDigest:policy.builtinDigest,
  gitSourceDigest:policy.gitSourceDigest,gitSources:policy.gitSources,
  gitConfigDigest:policy.gitConfigDigest,gitWorktreeDigest:policy.gitWorktreeDigest});
function validatePolicySources(value){
  need(value===null||Array.isArray(value)&&value.length<=10000);
  if(value===null)return;
  const seen=new Set();
  for(const row of value){keys(row,['path','sha256']);
    need(typeof row.path==='string'&&row.path.length>0&&row.path.length<=4096
      &&!/[\r\n\0]/.test(row.path)&&!seen.has(row.path));seen.add(row.path);
    need(row.sha256===null||/^[a-f0-9]{64}$/.test(row.sha256));}
}
function validateStablePolicy(value){
  keys(value,['version','builtinDigest','mode','ignoredPaths','ignoredDirectories','coreExcludesFile']);
  need(value.version===2);hex(value.builtinDigest);
  need(['git','builtin','builtin_limit'].includes(value.mode));
  for(const field of ['ignoredPaths','ignoredDirectories']){
    need(Array.isArray(value[field])&&value[field].length<=IGNORE_COUNT);
    let previous=null;
    for(const p of value[field]){
      ignoredInventoryPath(p);need(previous===null||previous<p);previous=p;
    }
  }
  need(Buffer.byteLength(JSON.stringify([value.ignoredPaths,value.ignoredDirectories]))<=IGNORE_BYTES);
  need(value.mode==='git'||value.ignoredPaths.length===0&&value.ignoredDirectories.length===0);
  if(value.coreExcludesFile!==null){
    need(value.mode==='git');keys(value.coreExcludesFile,['valueDigest','sha256']);
    hex(value.coreExcludesFile.valueDigest);
    need(value.coreExcludesFile.sha256===null||/^[a-f0-9]{64}$/.test(value.coreExcludesFile.sha256));
  }
}
function policyDifferencePaths(current,expected){
  const before=new Map((expected?.gitSources??[]).map(row=>[row.path,row.sha256]));
  const after=new Map((current?.gitSources??[]).map(row=>[row.path,row.sha256]));
  const changed=[...new Set([...before.keys(),...after.keys()])].filter(p=>before.get(p)!==after.get(p));
  if(current?.builtinDigest!==expected?.builtinDigest)changed.push('built-in ignore list');
  if(current?.gitConfigDigest!==expected?.gitConfigDigest)changed.push('.git/config');
  if(current?.gitWorktreeDigest!==expected?.gitWorktreeDigest)changed.push('Git worktree root');
  if(current?.gitSourceDigest!==expected?.gitSourceDigest&&!changed.length)changed.push('Git ignore policy');
  return changed.sort().slice(0,20);
}
const diagnostic=(code,p,detail='')=>{
  const error=new Error(`${code}: ${p}${detail?` (${detail})`:''}`);error.code=code;error.paths=[p];return error;
};
// Historical runner checkpoints did not carry a typed failure origin. Accept
// only messages produced by this snapshot builder when recovering an old
// unknown/limit_exceeded; a generic JSON/provider limit is not package evidence.
export function reviewMaterialLimitReason(reason){
  if(typeof reason!=='string'||!reason.startsWith('limit_exceeded: '))return false;
  const suffixes=[`file bytes > ${FILE_LIMIT}`,`file count > ${FILE_COUNT}`,
    `file count > ${INVENTORY_COUNT}`,`inventory bytes > ${INVENTORY_LIMIT}`,
    `material file count > ${FILE_COUNT}`,'instruction search depth > 32','directory depth > 32'];
  return suffixes.some(detail=>reason.endsWith(` (${detail})`))
    ||new RegExp(` \\(material bytes \\d+\\+\\d+ > ${SNAPSHOT_LIMIT}; scope, requirements and AGENTS\\.md content count\\)$`).test(reason);
}
const fail = code => { const error=new Error(code); error.code=code; throw error; };
const need = (condition,code='invalid_input') => { if(!condition) fail(code); };
const record = v => v!==null && typeof v==='object' && !Array.isArray(v);
const keys = (v,expected) => need(record(v) && Object.keys(v).sort().join('|')===[...expected].sort().join('|'));
const id = v => need(typeof v==='string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(v));

// Inspect descriptors before reading values; never execute input accessors.
function plain(value, ancestors=new Set(), depth=0) {
  need(depth<=40);
  if(value===null || ['string','boolean'].includes(typeof value)) return value;
  if(typeof value==='number') { need(Number.isFinite(value)); return value; }
  need(typeof value==='object' && !ancestors.has(value));
  need((Array.isArray(value) ? [Array.prototype] : [Object.prototype,null]).includes(Object.getPrototypeOf(value)));
  need(Object.getOwnPropertySymbols(value).length===0);
  const descriptors=Object.getOwnPropertyDescriptors(value), array=Array.isArray(value);
  const names=Object.keys(descriptors).filter(k=>!array || k!=='length');
  if(array) need(names.length===value.length && names.every((k,i)=>k===String(i)));
  ancestors.add(value);
  const pairs=names.map(k=>{
    const d=descriptors[k]; need(Object.hasOwn(d,'value') && d.enumerable);
    return [k,plain(d.value,ancestors,depth+1)];
  });
  ancestors.delete(value);
  return array ? pairs.map(([,v])=>v) : Object.fromEntries(pairs);
}
function freeze(value) {
  if(value && typeof value==='object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
function identityCheck(v) {
  keys(v,['repositoryId','runId','taskId','attempt']);
  [v.repositoryId,v.runId,v.taskId].forEach(id); need([1,2].includes(v.attempt));
}
function filePath(p) {
  need(typeof p==='string' && p.length>0 && !/[\\:\x00-\x1f\x7f-\x9f]/.test(p)
    && p.normalize('NFC')===p,'unsupported_path');
  const parts=p.split('/');
  need(parts.every(s=>s && s!=='.' && s!=='..'),'unsupported_path');
  // Committed placeholder files are ordinary source: .env.example and friends
  // exist to be copied, and a repository that contains one must still be able to
  // capture a baseline at all. Only these four explicit suffixes are allowed, so
  // .env, .env.local and even .env.example.bak stay rejected as before.
  need(parts.every(s=>!['.git','.ssh','.aws','.gnupg'].includes(s.toLowerCase())
    && (!/^\.env(?:\.|$)/i.test(s) || /^\.env\.(?:example|sample|template|dist)$/i.test(s))),'unsupported_path');
  return p;
}
// A path in the recorded Git ignore inventory. The inventory only tells the walk
// what to skip unread, so a secret name there (an ignored .env, .ssh) is allowed;
// filePath still rejects it everywhere it would be read, selected or committed.
// (Before this, one ignored .env switched the whole inventory to builtin_limit and
// the walk then refused the file: no task could start in such a repository.)
function ignoredInventoryPath(p) {
  need(typeof p==='string' && p.length>0 && !/[\\:\x00-\x1f\x7f-\x9f]/.test(p)
    && p.normalize('NFC')===p,'unsupported_path');
  const parts=p.split('/');
  need(parts.every(s=>s && s!=='.' && s!=='..' && s.toLowerCase()!=='.git'),'unsupported_path');
  return p;
}
const secretName=p=>{try{filePath(p);return false;}catch{return true;}};
function paths(input) {
  need(Array.isArray(input) && input.length>0 && input.length<=FILE_COUNT);
  const result=input.map(filePath).sort();
  need(new Set(result.map(p=>p.toLowerCase())).size===result.length,'unsupported_path');
  return result;
}
function rootPath(root) {
  need(typeof root==='string' && path.isAbsolute(root),'unsupported_path');
  try { const real=fs.realpathSync(root); need(fs.statSync(real).isDirectory(),'unsupported_file'); return real; }
  catch(error) { if(error.code==='unsupported_file')throw error; fail('read_failed'); }
}
const statKey = s => [s.dev,s.ino,s.mode,s.nlink,s.size,s.mtimeNs,s.ctimeNs].join(':');
function readFile(root,p,includeContent=true,limit=FILE_LIMIT,contentLimit=limit) {
  let fd;
  try {
    const abs=path.join(root,p),before=fs.lstatSync(abs,{bigint:true});
    need(before.isFile() && before.nlink===1n,'unsupported_file');
    need(before.size<=BigInt(limit),'limit_exceeded');
    fd=fs.openSync(abs,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW??0));
    const opened=fs.fstatSync(fd,{bigint:true});
    need(statKey(before)===statKey(opened),'snapshot_changed');
    const buf=Buffer.alloc(Math.min(Number(before.size)+1,64*1024)),hash=createHash('sha256'),chunks=[];
    let offset=0;
    while(offset<=Number(before.size)) {
      const count=fs.readSync(fd,buf,0,Math.min(buf.length,Number(before.size)+1-offset),null);
      if(!count)break;
      hash.update(buf.subarray(0,count));
      if(includeContent&&offset<contentLimit)chunks.push(Buffer.from(buf.subarray(0,Math.min(count,contentLimit-offset))));
      offset+=count;
    }
    const after=fs.fstatSync(fd,{bigint:true}),last=fs.lstatSync(abs,{bigint:true});
    need(statKey(before)===statKey(after) && statKey(before)===statKey(last)
      && offset===Number(before.size),'snapshot_changed');
    return {path:p,type:'file',mode:Number(before.mode & 0o7777n),size:offset,
      sha256:hash.digest('hex'),...(includeContent?{contentBase64:Buffer.concat(chunks).toString('base64')}:{})};
  } catch(error) {
    if(['unsupported_file','limit_exceeded','snapshot_changed'].includes(error.code))throw diagnostic(error.code,p,
      error.code==='limit_exceeded'?`file bytes > ${limit}`:'');
    fail('read_failed');
  } finally { if(fd!==undefined) fs.closeSync(fd); }
}
// The only excluded business subtree is the host-owned specs root, not an
// arbitrary ignore list. Pure path mapping is shared with journal validation.
export function reviewSpecsPath(root,specsRoot) {
  for(const p of [root,specsRoot])need(typeof p==='string'&&path.isAbsolute(p)&&path.resolve(p)===p&&!p.includes('\0'),'unsupported_path');
  need(root!==specsRoot&&!root.startsWith(specsRoot+path.sep),'overlapping_roots');
  return specsRoot.startsWith(root+path.sep)?filePath(path.relative(root,specsRoot).split(path.sep).join('/')):null;
}
function snapshot(root,specsPath=null,projectPaths=null,retainedPaths=[],selected=null,policy=null,inventoryOnly=false,allowSymlinks=false) {
  if(specsPath!==null){
    const target=path.join(root,specsPath);
    need(fs.realpathSync(target)===target&&fs.lstatSync(target).isDirectory(),'unsupported_path');
  }
  const files=[],seen=new Set(); let total=0,materialBytes=0,materialCount=0,visitedSpecs=false;
  function add(p,s){
    const link=s.isSymbolicLink();
    if(link?(!allowSymlinks||p.split('/').at(-1)==='AGENTS.md'):(!s.isFile()||s.nlink!==1))
      throw diagnostic('unsupported_file',p);
    const includeContent=!inventoryOnly&&(selected===null||materialPath(p,selected));
    const countLimit=selected===null&&!inventoryOnly?FILE_COUNT:INVENTORY_COUNT;
    const byteLimit=selected===null&&!inventoryOnly?SNAPSHOT_LIMIT:INVENTORY_LIMIT;
    if(files.length>=countLimit)throw diagnostic('limit_exceeded',p,`file count > ${countLimit}`);
    if(total+s.size>byteLimit)throw diagnostic('limit_exceeded',p,`inventory bytes > ${byteLimit}`);
    if(includeContent&&materialCount>=FILE_COUNT)
      throw diagnostic('limit_exceeded',p,`material file count > ${FILE_COUNT}`);
    if(includeContent&&materialBytes+s.size>SNAPSHOT_LIMIT)
      throw diagnostic('limit_exceeded',p,`material bytes ${materialBytes}+${s.size} > ${SNAPSHOT_LIMIT}; scope, requirements and AGENTS.md content count`);
    const f=link?readSymlinkRecord(root,p):readFile(root,p,includeContent,includeContent?Math.min(FILE_LIMIT,SNAPSHOT_LIMIT-materialBytes):byteLimit-total);
    total+=f.size;
    if(includeContent){materialBytes+=f.size;materialCount++;}
    files.push(f);
  }
  function retainIgnoredInstructions(dir,depth=0){
    if(depth>32)throw diagnostic('limit_exceeded',dir,'instruction search depth > 32');
    let names;try{names=fs.readdirSync(path.join(root,dir)).sort();}catch{throw diagnostic('read_failed',dir);}
    for(const name of names){
      const p=dir+'/'+name;
      let stat;try{stat=fs.lstatSync(path.join(root,p));}catch{throw diagnostic('read_failed',p);}
      if(name==='AGENTS.md')add(p,stat);
      else if(stat.isDirectory()&&!stat.isSymbolicLink())retainIgnoredInstructions(p,depth+1);
    }
  }
  function walk(rel='',depth=0,codeRoot='') {
    if(depth>32)throw diagnostic('limit_exceeded',rel,`directory depth > 32`);
    let names;
    try { names=fs.readdirSync(path.join(root,rel)).sort(); } catch { fail('read_failed'); }
    for(const name of names) {
      const p=rel ? rel+'/'+name : name;
      // Compatibility evidence is outside the code inventory: only the code
      // root's own .reviews and the specs subtree. A nested directory that
      // merely shares the name is ordinary code and stays in the inventory.
      // Existing JS snapshots retain their historical selection and record shape.
      let s; try { s=fs.lstatSync(path.join(root,p)); } catch { fail('read_failed'); }
      if(inventoryOnly&&p==='.reviews'&&p!==specsPath){
        need(s.isDirectory()&&!s.isSymbolicLink(),'unsupported_path');continue;
      }
      // Linked worktrees use a regular .git pointer file instead of a directory.
      // Treat both as Git metadata, never read/follow the pointer or traverse it.
      // Scope and requirement paths still cannot select any .git entry.
      if(p===(codeRoot?codeRoot+'/.git':'.git') && !s.isSymbolicLink()
        && (s.isDirectory() || (s.isFile() && s.nlink===1))) continue;
      const protectedPath=selected?.has(p)||retainedPaths.includes(p)||name==='AGENTS.md'
        ||specsPath!==null&&(specsPath===p||specsPath.startsWith(p+'/'))
        ||[...selected??[],...retainedPaths,...policy?.agentPaths??[]].some(item=>item===p||item.startsWith(p+'/'));
      const gitIgnored=(policy?.ignored.has(p)||[...policy?.ignoredDirectories??[]].some(dir=>p.startsWith(dir+'/')))
        &&(!policy.currentIgnored||!secretName(p)||policy.currentIgnored.has(p)
          ||[...policy.currentIgnoredDirectories].some(dir=>p.startsWith(dir+'/')));
      const builtinIgnored=p.split('/').some(part=>junkDirectories.has(part.toLowerCase()));
      if(policy&&!protectedPath&&(junkFile(name)||builtinIgnored
        ||gitIgnored)){
        // Git's ignored AGENTS path query protects deeper instructions without
        // entering generated output. Without Git, search names only so an
        // instruction can never be silently excluded by the fixed junk list.
        if(s.isDirectory()){
          if(policy.gitSourceDigest===null)retainIgnoredInstructions(p);
          else{
            const instruction=p+'/AGENTS.md';
            try{add(instruction,fs.lstatSync(path.join(root,instruction)));}
            catch(error){if(error.code!=='ENOENT')throw error;}
          }
        }
        continue;
      }
      filePath(p);
      const alias=p.toLowerCase(); need(!seen.has(alias),'unsupported_path'); seen.add(alias);
      if(p===specsPath){need(s.isDirectory()&&!s.isSymbolicLink(),'unsupported_path');visitedSpecs=true;continue;}
      // Never follow a dependency-root symlink. Old baselines that captured
      // these files still verify their original material instead of dropping it.
      if(s.isDirectory()&&(dependencyDirectories.has(name.toLowerCase())||isCocoaPodsRoot(path.join(root,p)))
        &&!retainedPaths.some(file=>file.startsWith(p+'/')))continue;
      if(s.isDirectory()) walk(p,depth+1,codeRoot);
      else add(p,s);
    }
  }
  if(projectPaths===null){walk();if(specsPath!==null)need(visitedSpecs,'protected_specs');}
  else{
    const roots=projectPaths.map(prefix=>path.join(root,prefix));
    resolveCodeProjects(root,roots);
    for(const prefix of projectPaths)walk(prefix,0,prefix);
    for(const p of codeProjectInstructionPaths(projectPaths)){
      if(projectPaths.some(prefix=>p.startsWith(prefix+'/')))continue;
      let stat;try{stat=fs.lstatSync(path.join(root,p));}catch(error){if(error.code==='ENOENT')continue;throw error;}
      need(!seen.has(p.toLowerCase()),'unsupported_path');seen.add(p.toLowerCase());add(p,stat);
    }
    resolveCodeProjects(root,roots);
  }
  return files.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
}
// Recovery source bindings opt into file type/mode; ordinary checks keep the
// historical path/content-only projection. Both use the same guarded snapshot.
export function captureReviewInventory(root,baseline,{withMode=false}={}){
  validBaseline(baseline);
  const stable=baseline.ignorePolicy?.version===2;
  const policy=stable?stableSnapshotPolicy(root,baseline.ignorePolicy)
    :Object.hasOwn(baseline,'ignorePolicy')?ignorePolicy(root):null;
  return snapshot(root,baseline.specsPath??null,baseline.codeProjectPaths??null,
    stable?[]:baseline.files.map(file=>file.path),new Set(),policy,false,baseline.version===SYMLINK_BASELINE_VERSION)
    .map(file=>withMode?(file.type==='symlink'?file:({path:file.path,type:file.type,mode:file.mode,sha256:file.sha256}))
      :({path:file.path,sha256:file.sha256}));
}
// withMode also reports permission-only changes; the mode is part of a reviewed
// file record. The default keeps the historical content-only comparison.
// probe: one path also reported from this same scan, changed or not, flagged
// probe:true (sha256 null when the current inventory does not contain it).
export function compareReviewInventoryToBaseline(root,baseline,{withMode=false,probe=null,protectScope=false}={}){
  validBaseline(baseline);
  const stable=baseline.ignorePolicy?.version===2;
  const policy=stable?stableSnapshotPolicy(root,baseline.ignorePolicy)
    :Object.hasOwn(baseline,'ignorePolicy')?ignorePolicy(root):null;
  const protectedPaths=new Set([...baseline.scope,...baseline.requirements]);
  const before=stable?comparableFiles(baseline.files,policy,protectedPaths):baseline.files;
  const after=snapshot(root,baseline.specsPath??null,baseline.codeProjectPaths??null,
    stable?[]:baseline.files.map(file=>file.path),protectScope?protectedPaths:new Set(),policy,false,baseline.version===SYMLINK_BASELINE_VERSION);
  const key=file=>withMode?`${file.sha256}:${file.mode??null}`:file.sha256;
  const previous=new Map(before.map(file=>[file.path,key(file)]));
  const current=new Map(after.map(file=>[file.path,key(file)]));
  const records=new Map(after.map(file=>[file.path,file]));
  const row=p=>({path:p,sha256:records.get(p)?.sha256??null,...(withMode?{mode:records.get(p)?.mode??null}:{})});
  const rows=[...new Set([...previous.keys(),...current.keys()])].filter(p=>previous.get(p)!==current.get(p)).map(row);
  return probe===null?rows:[...rows,{...row(probe),probe:true}];
}
export function compareReviewBaseline(current,expected){
  if(digest(current)===digest(expected))return true;
  const stable=current.ignorePolicy?.version===2&&expected.ignorePolicy?.version===2;
  const useGit=stable&&expected.ignorePolicy.mode!=='builtin_limit';
  const policy=stable?{ignored:new Set(useGit?[...current.ignorePolicy.ignoredPaths,...expected.ignorePolicy.ignoredPaths]:[]),
    ignoredDirectories:new Set(useGit?[...current.ignorePolicy.ignoredDirectories,...expected.ignorePolicy.ignoredDirectories]:[])}:null;
  const protectedPaths=new Set([...expected.scope,...expected.requirements]);
  const before=new Map((stable?comparableFiles(expected.files,policy,protectedPaths):expected.files).map(file=>[file.path,digest(file)]));
  const after=new Map((stable?comparableFiles(current.files,policy,protectedPaths):current.files).map(file=>[file.path,digest(file)]));
  const paths=[...new Set([...before.keys(),...after.keys()])].filter(p=>before.get(p)!==after.get(p)).sort();
  if(!stable&&digest(current.ignorePolicy??null)!==digest(expected.ignorePolicy??null))paths.push(...policyDifferencePaths(current.ignorePolicy,expected.ignorePolicy));
  if(stable){
    const metadata=value=>{const {ignorePolicy,files,baselineDigest,...rest}=value;return rest;};
    if(digest(metadata(current))!==digest(metadata(expected)))paths.push('baseline metadata');
  }
  if(stable&&!paths.length)return true;
  if(!paths.length)paths.push('baseline metadata');
  const error=new Error(`package_mismatch: ${paths.slice(0,20).join(', ')}${paths.length>20?` (+${paths.length-20} more)`:''}`);
  error.code='package_mismatch';error.paths=paths;throw error;
}
const sealed = (data,key) => {
  const result={...data,[key]:digest(data)};
  need(Buffer.byteLength(JSON.stringify(result))<=8*1024*1024,'limit_exceeded');
  return freeze(result);
};
// The path rules captureReviewBaseline applies to one selection list before it
// reads anything (shape, case-insensitive duplicates, dependency/Pods trees, specs
// files inside the project). Reads no file content, so a caller can refuse a
// configuration at creation that a later baseline would certainly reject.
export function checkReviewSelection({root,specsRoot=null,files}){
  const selected=paths(files),real=rootPath(root);
  need(!selected.some(p=>inDependencyDirectory(p)||inCocoaPodsTree(real,p)),'excluded_snapshot_path');
  // Specs outside the project (the usual layout) have no in-project path to protect.
  const specsPath=specsRoot===null?null:reviewSpecsPath(real,specsRoot);
  if(specsPath!==null)validateSpecsSelection(specsPath,selected);
  return selected;
}
export function captureReviewBaseline(options,legacy=false,policyVersion=2,baselinePolicy=null,acceptance=true) {
  const v=plain(options); keys(v,['root','identity','scope','requirements',
    ...['specsRoot','codeProjectPaths','bootstrapRequirements','specification','version','scopeRevisionPaths'].filter(key=>Object.hasOwn(v,key))]); identityCheck(v.identity);
  const version=v.version??2;need([1,2,SYMLINK_BASELINE_VERSION].includes(version));
  const allowSymlinks=version===SYMLINK_BASELINE_VERSION;
  const bootstrap=Object.hasOwn(v,'bootstrapRequirements')?v.bootstrapRequirements:null;
  if(bootstrap!==null){
    validBootstrapRequirements(bootstrap);
    need(Object.hasOwn(v,'specsRoot')&&bootstrap.specsRoot===v.specsRoot,'bootstrap_requirements_mismatch');
    currentBootstrapRequirements(bootstrap);
  }
  let specification=null;
  if(Object.hasOwn(v,'specification')){
    keys(v.specification,['specsRoot','feature']);
    need(v.specification.specsRoot===v.specsRoot,'spec_drift');
    specification=captureSpecificationMaterial({...v.specification,taskId:v.identity.taskId,acceptance});
  }
  const scope=paths(v.scope), requirements=requirementPaths(v.requirements,bootstrap!==null||specification!==null),root=rootPath(v.root);
  if(allowSymlinks){
    for(const p of [...scope,...requirements])assertRealParents(root,p);
    need(!lstatOrMissing(path.join(root,'.git'))?.isSymbolicLink(),'unsupported_path');
  }
  need(![...scope,...requirements].some(p=>inDependencyDirectory(p)||inCocoaPodsTree(root,p)),'excluded_snapshot_path');
  const projectPaths=Object.hasOwn(v,'codeProjectPaths')?validateCodeProjectPaths(v.codeProjectPaths):null;
  if(projectPaths!==null)resolveCodeProjects(v.root,projectPaths.map(prefix=>path.join(root,prefix)));
  const specsPath=Object.hasOwn(v,'specsRoot')?reviewSpecsPath(root,v.specsRoot):null;
  if(specsPath!==null)validateSpecsSelection(specsPath,[...scope,...requirements]);
  if(projectPaths!==null){
    if(specsPath!==null)validateProjectSpecs(specsPath,projectPaths);
    assertCodeProjectSelections(projectPaths,[...scope,...requirements],{allowInstructions:true});
  }
  need([1,2].includes(policyVersion));
  if(baselinePolicy!==null){need(policyVersion===2);validateStablePolicy(baselinePolicy);}
  const policy=legacy||version===1?null:policyVersion===1?ignorePolicy(root)
    :stableIgnorePolicy(root,baselinePolicy?.mode==='builtin_limit');
  const snapshotPolicy=baselinePolicy===null?policy:stableSnapshotPolicy(root,baselinePolicy,policy);
  const files=snapshot(root,specsPath,projectPaths,[],version===1?null:new Set([...scope,...requirements]),snapshotPolicy,false,allowSymlinks);
  need(requirements.every(p=>files.some(f=>f.path===p)),'read_failed');
  if(allowSymlinks)for(const p of requirements)
    need(files.find(f=>f.path===p).type==='file','unsupported_file');
  for(const p of scope) {
    const absolute=path.join(root,p);
    if(allowSymlinks){
      const stat=lstatOrMissing(absolute);
      need(stat===null||stat.isFile()||stat.isSymbolicLink(),'unsupported_file');
      continue;
    }
    if(fs.existsSync(absolute)) need(fs.lstatSync(absolute).isFile(),'unsupported_file');
  }
  return sealed({version,kind:'cm-review-baseline',identity:v.identity,rootDigest:sha(root),
    ...(allowSymlinks?{symlinkPolicy:1}:{}),
    scope,requirements,files,...(Object.hasOwn(v,'scopeRevisionPaths')?{scopeRevisionPaths:paths(v.scopeRevisionPaths)}:{}),...(specsPath===null?{}:{specsPath}),
    ...(projectPaths===null?{}:{codeProjectPaths:projectPaths}),
    ...(bootstrap===null?{}:{bootstrapRequirements:bootstrap}),
    ...(specification===null?{}:{specification,specificationRoot:v.specification.specsRoot}),
    ...(policy===null?{}:{ignorePolicy:policyVersion===1?publicPolicy(policy):stablePublicPolicy(policy)})},'baselineDigest');
}

// Bounded selected-file material for pre-implementation reviews; no whole-tree scan.
export function readReviewSourceFiles(root,selected){
  let total=0;
  const real=rootPath(root),files=paths(selected).map(p=>{
    sourceParent(real,p);
    const file=readFile(real,p);total+=file.size;need(total<=SNAPSHOT_LIMIT,'limit_exceeded');return file;
  });
  return freeze(files);
}
export const readReviewScope=value=>paths(value);
// The same frozen exclusions govern source capture and pure journal replay.
// Pods can be missing from the creation inventory without a Git-ignore row;
// this narrow recovery API never opens a parent directory named Pods.
function scopeRevisionAdditions(b,scope){
  need(b.version>=2&&b.ignorePolicy?.version!==1,'scope_revision_unsupported_baseline');
  const additions=paths(scope).filter(p=>!b.scope.includes(p));
  const ignoredPaths=new Set((b.ignorePolicy?.ignoredPaths??[]).map(p=>p.toLowerCase()));
  const ignoredDirectories=(b.ignorePolicy?.ignoredDirectories??[]).map(p=>p.toLowerCase());
  for(const p of additions)need(!inDependencyDirectory(p)
    &&!p.split('/').slice(0,-1).some(part=>part.toLowerCase()==='pods')
    &&!p.split('/').some(part=>junkDirectories.has(part.toLowerCase()))&&!junkFile(p.split('/').at(-1))
    &&!ignoredPaths.has(p.toLowerCase())
    &&!ignoredDirectories.some(dir=>p.toLowerCase()===dir||p.toLowerCase().startsWith(dir+'/')),'excluded_snapshot_path');
  return additions;
}
// Promote only newly approved sparse inventory entries to exact material.
// Existing business material and the original inventory hashes are preserved.
export function extendReviewBaseline(raw,scope,files){
  const b=readReviewBaseline(raw),desired=paths(scope);
  const additions=scopeRevisionAdditions(b,desired);
  need(b.scope.filter(p=>p!=='AGENTS.md').every(p=>desired.includes(p)),'scope_revision_shrink');
  need(Array.isArray(files)&&files.length<=additions.length,'invalid_input');
  const supplied=new Map();
  for(const file of files){scopeRecord(file,b.version===SYMLINK_BASELINE_VERSION);need(additions.includes(file.path)&&!supplied.has(file.path),'invalid_input');supplied.set(file.path,file);}
  const inventory=new Map(b.files.map(file=>[file.path,file]));
  const aliases=new Set(b.files.map(file=>file.path.toLowerCase()));
  for(const p of additions){
    const old=inventory.get(p),material=supplied.get(p);
    need(old!==undefined||!aliases.has(p.toLowerCase()),'unsupported_path');
    if(old){
      need(material!==undefined,'scope_revision_source_missing');
      const {contentBase64:discard,...oldMeta}=old,{contentBase64:body,...newMeta}=material;
      need(digest(oldMeta)===digest(newMeta),'scope_revision_source_changed');
      inventory.set(p,material);
    }else need(material===undefined,'scope_revision_source_changed');
  }
  const {baselineDigest,...data}=b;
  return readReviewBaseline(sealed({...data,scope:[...new Set([...b.scope,...desired])].sort(),scopeRevisionPaths:additions.sort(),
    files:[...inventory.values()].sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0)},'baselineDigest'));
}
// New paths must be absent now; existing additions must still match the
// creation inventory. Every parent is checked before a no-follow file read.
export function captureScopeRevisionSources(root,baseline,scope){
  const b=readReviewBaseline(baseline),real=rootPath(root),files=[];
  const additions=scopeRevisionAdditions(b,scope);
  need(sha(real)===b.rootDigest,'invalid_baseline');
  for(const p of additions){
    let parent=real;
    for(const part of p.split('/').slice(0,-1)){
      parent=path.join(parent,part);
      try{const stat=fs.lstatSync(parent);need(stat.isDirectory()&&!stat.isSymbolicLink()&&fs.realpathSync(parent)===parent,'unsupported_path');}
      catch(error){if(error.code==='ENOENT')break;throw error;}
    }
    const old=b.files.find(file=>file.path===p);
    if(old)files.push(b.version===SYMLINK_BASELINE_VERSION&&lstatOrMissing(path.join(real,p))?.isSymbolicLink()
      ?readSymlinkRecord(real,p):readFile(real,p));
    else{
      try{fs.lstatSync(path.join(real,p));need(false,'scope_revision_source_changed');}
      catch(error){if(error.code!=='ENOENT')throw error;}
    }
  }
  extendReviewBaseline(b,scope,files);
  return freeze(files);
}
function sourceParent(root,p){
  let parent=root;
  for(const part of p.split('/').slice(0,-1)){
    parent=path.join(parent,part);
    const stat=fs.lstatSync(parent);
    need(stat.isDirectory()&&!stat.isSymbolicLink()&&fs.realpathSync(parent)===parent,'unsupported_path');
  }
}
// Retain only a UTF-8 prefix while hashing the entire design, including files
// larger than the ordinary 1 MiB review-body budget. Never publish a partial file record.
export function readReviewSourceExcerpt(root,selected,maxBytes){
  need(Number.isSafeInteger(maxBytes)&&maxBytes>0&&maxBytes<=64*1024);
  const real=rootPath(root),p=filePath(selected);sourceParent(real,p);
  const file=readFile(real,p,true,INVENTORY_LIMIT,maxBytes+1);
  const bytes=Buffer.from(file.contentBase64,'base64');let end=Math.min(bytes.length,maxBytes);
  if(file.size>maxBytes)while((bytes[end]&0xc0)===0x80)end--;
  return freeze({path:p,sha256:file.sha256,excerpt:bytes.subarray(0,end).toString('utf8'),truncated:file.size>maxBytes});
}
function validateSpecsSelection(specsPath,selections) {
  filePath(specsPath);
  const boundary=specsPath.toLowerCase();
  need(selections.every(p=>{const name=p.toLowerCase();return name!==boundary
    &&!name.startsWith(boundary+'/')&&!boundary.startsWith(name+'/');}),'protected_specs');
}
function validateProjectSpecs(specsPath,projectPaths){
  const boundary=specsPath.toLowerCase();
  need(projectPaths.every(prefix=>prefix.toLowerCase()!==boundary
    &&!prefix.toLowerCase().startsWith(boundary+'/')),'protected_specs');
}
function requirementPaths(value,bootstrap){
  return bootstrap&&Array.isArray(value)&&value.length===0?[]:paths(value);
}
const hex = v => need(typeof v==='string' && /^[a-f0-9]{64}$/.test(v));
function fileRecord(f) {
  keys(f,['path','type','mode','size','sha256','contentBase64']); filePath(f.path);
  need(f.type==='file' && Number.isInteger(f.mode) && f.mode>=0 && f.mode<=0o7777);
  need(Number.isInteger(f.size) && f.size>=0 && f.size<=FILE_LIMIT);
  hex(f.sha256); need(typeof f.contentBase64==='string' && f.contentBase64.length<=Math.ceil(FILE_LIMIT/3)*4);
  const bytes=Buffer.from(f.contentBase64,'base64');
  need(bytes.toString('base64')===f.contentBase64 && bytes.length===f.size && sha(bytes)===f.sha256);
}
function scopeRecord(file,allowSymlinks) {
  if(allowSymlinks&&file.type==='symlink'){
    filePath(file.path);
    need(file.path.split('/').at(-1)!=='AGENTS.md','unsupported_file');
    validateSymlinkRecord(file);
  }else fileRecord(file);
}
function fileList(files) {
  need(Array.isArray(files) && files.length>0 && files.length<=FILE_COUNT);
  files.forEach(fileRecord);
  const names=files.map(f=>f.path); need(digest(names)===digest(paths(names)));
  need(files.reduce((sum,f)=>sum+f.size,0)<=SNAPSHOT_LIMIT,'limit_exceeded');
}
// V2 keeps exact records for review material and digest-only records elsewhere.
// V1 validation stays unchanged for existing journals and their fixed digests.
function inventoryList(b) {
  const files=b.files,selected=new Set([...b.scope,...b.requirements]);
  need(Array.isArray(files)&&files.length<=INVENTORY_COUNT);
  let materialSize=0,materialCount=0,total=0,previous=null;const aliases=new Set();
  for(const f of files){
    // Legacy dependency records retain their original full bytes and drift checks.
    // Ordinary sparse inventory entries still reject unsolicited bodies.
    const legacyDependency=!Object.hasOwn(b,'specification')&&inDependencyDirectory(f.path)&&Object.hasOwn(f,'contentBase64');
    const hasMaterial=materialPath(f.path,selected)||legacyDependency;
    if(b.version===SYMLINK_BASELINE_VERSION&&f.type==='symlink'){
      need(!b.requirements.includes(f.path));
      scopeRecord(f,true);
    }else if(hasMaterial)fileRecord(f);
    else{
      keys(f,['path','type','mode','size','sha256']);filePath(f.path);
      need(f.type==='file'&&Number.isInteger(f.mode)&&f.mode>=0&&f.mode<=0o7777);
      need(Number.isSafeInteger(f.size)&&f.size>=0&&f.size<=INVENTORY_LIMIT);hex(f.sha256);
    }
    need(previous===null||previous<f.path);previous=f.path;
    need(!aliases.has(f.path.toLowerCase()));aliases.add(f.path.toLowerCase());
    total+=f.size;need(total<=INVENTORY_LIMIT);
    if(hasMaterial){
      materialCount++;materialSize+=f.size;
      need(materialCount<=FILE_COUNT&&materialSize<=SNAPSHOT_LIMIT,'limit_exceeded');
    }
  }
  need(Buffer.byteLength(JSON.stringify(b))<=8*1024*1024,'limit_exceeded');
}
const bootstrapPaths=feature=>[`${feature}/design.md`,`${feature}/requirements.md`];
function validBootstrapRequirements(value,published=false){
  keys(value,['feature','files',published?'rootDigest':'specsRoot']);
  need(value.feature===identifyApprovedBootstrapFeature([value.feature]),'bootstrap_requirements_invalid');
  if(published)hex(value.rootDigest);
  else need(typeof value.specsRoot==='string'&&path.isAbsolute(value.specsRoot)
    &&path.resolve(value.specsRoot)===value.specsRoot&&!value.specsRoot.includes('\0'),'unsupported_path');
  fileList(value.files);
  need(digest(value.files.map(file=>file.path))===digest(bootstrapPaths(value.feature))
    &&value.files.every(file=>file.size>0),'bootstrap_requirements_invalid');
}
function currentBootstrapRequirements(value){
  need(fs.realpathSync(value.specsRoot)===value.specsRoot,'unsupported_path');
  const files=readReviewSourceFiles(value.specsRoot,bootstrapPaths(value.feature));
  need(digest(files)===digest(value.files),'bootstrap_requirements_changed');
  return {feature:value.feature,files:value.files,rootDigest:sha(value.specsRoot)};
}
export function readReviewSourceRecords(raw){
  const files=plain(raw);fileList(files);return freeze(files);
}
function validBaseline(b) {
  try {
    keys(b,['version','kind','identity','rootDigest','scope','requirements','files','baselineDigest',
      ...(b.version===SYMLINK_BASELINE_VERSION?['symlinkPolicy']:[]),
      ...['specsPath','codeProjectPaths','bootstrapRequirements','specification','specificationRoot','ignorePolicy','scopeRevisionPaths'].filter(key=>Object.hasOwn(b,key))]);
    need([1,2,SYMLINK_BASELINE_VERSION].includes(b.version) && b.kind==='cm-review-baseline');
    if(b.version===SYMLINK_BASELINE_VERSION)need(b.symlinkPolicy===1);
    identityCheck(b.identity); hex(b.rootDigest);
    if(Object.hasOwn(b,'ignorePolicy')){
      if(b.ignorePolicy.version===2)validateStablePolicy(b.ignorePolicy);
      else{
        keys(b.ignorePolicy,['version','builtinDigest','gitSourceDigest','gitSources','gitConfigDigest','gitWorktreeDigest']);
        need(b.ignorePolicy.version===1);hex(b.ignorePolicy.builtinDigest);
        need(b.ignorePolicy.gitSourceDigest===null||/^[a-f0-9]{64}$/.test(b.ignorePolicy.gitSourceDigest));
        need(b.ignorePolicy.gitConfigDigest===null||/^[a-f0-9]{64}$/.test(b.ignorePolicy.gitConfigDigest));
        need(b.ignorePolicy.gitWorktreeDigest===null||/^[a-f0-9]{64}$/.test(b.ignorePolicy.gitWorktreeDigest));
        validatePolicySources(b.ignorePolicy.gitSources);
      }
    }
    need(Object.hasOwn(b,'specification')===Object.hasOwn(b,'specificationRoot'));
    if(Object.hasOwn(b,'specification')){
      readSpecificationMaterial(b.specification,b.identity.taskId);
      need(typeof b.specificationRoot==='string'&&path.isAbsolute(b.specificationRoot)
        &&path.resolve(b.specificationRoot)===b.specificationRoot&&!b.specificationRoot.includes('\0'));
    }
    const bootstrap=Object.hasOwn(b,'bootstrapRequirements');if(bootstrap)validBootstrapRequirements(b.bootstrapRequirements);
    need(digest(b.scope)===digest(paths(b.scope)) && digest(b.requirements)===digest(requirementPaths(b.requirements,bootstrap||Object.hasOwn(b,'specification'))));
    if(Object.hasOwn(b,'scopeRevisionPaths')){
      need(digest(b.scopeRevisionPaths)===digest(paths(b.scopeRevisionPaths))
        &&b.scopeRevisionPaths.every(p=>b.scope.includes(p)),'invalid_baseline');
    }
    if(b.version>=2)inventoryList(b);
    else if(!bootstrap||b.files.length)fileList(b.files);else need(Array.isArray(b.files));
    need(b.requirements.every(p=>b.files.some(f=>f.path===p)));
    if(Object.hasOwn(b,'specsPath'))validateSpecsSelection(b.specsPath,[...b.scope,...b.requirements,...b.files.map(f=>f.path)]);
    if(Object.hasOwn(b,'codeProjectPaths')){
      need(digest(b.codeProjectPaths)===digest(validateCodeProjectPaths(b.codeProjectPaths)));
      assertCodeProjectSelections(b.codeProjectPaths,[...b.scope,...b.requirements,...b.files.map(f=>f.path)],{allowInstructions:true});
      if(Object.hasOwn(b,'specsPath'))validateProjectSpecs(b.specsPath,b.codeProjectPaths);
    }
    const {baselineDigest,...data}=b; hex(baselineDigest); need(digest(data)===baselineDigest);
  } catch { fail('invalid_baseline'); }
}
export function validChecks(checks) {
  need(Array.isArray(checks) && checks.length>0);
  need(Buffer.byteLength(JSON.stringify(checks))<=64*1024,'limit_exceeded');
  const ids=new Set();
  for(const c of checks) {
    if(c.kind==='visual'){
      keys(c,['id','kind','outcome','evidence','before','after']);id(c.id);need(!ids.has(c.id));ids.add(c.id);
      need(['passed','failed','unavailable'].includes(c.outcome));
      need(typeof c.evidence==='string'&&c.evidence.trim().length>0);
      const carrier=value=>{
        keys(value,['path','sha256','kind','description']);hex(value.sha256);
        need(typeof value.path==='string'&&path.isAbsolute(value.path)&&path.resolve(value.path)===value.path
          &&!/[\x00-\x1f\x7f-\x9f]/.test(value.path));
        need(['screenshot','video'].includes(value.kind));
        need(typeof value.description==='string'&&value.description.trim().length>0);
      };
      carrier(c.before);need((c.after===null)===(c.outcome==='unavailable'));
      if(c.after!==null)carrier(c.after);
      continue;
    }
    keys(c,['id','command','outcome','exitCode','evidence']); id(c.id); need(!ids.has(c.id)); ids.add(c.id);
    need(Array.isArray(c.command) && c.command.length>0 && c.command.every(a=>typeof a==='string' && a.length>0));
    need(typeof c.evidence==='string' && c.evidence.trim().length>0);
    need(c.outcome==='passed' && c.exitCode===0
      || c.outcome==='failed' && Number.isSafeInteger(c.exitCode) && c.exitCode!==0
      || c.outcome==='unavailable' && c.exitCode===null);
  }
}
// The one selection a review package snapshot uses: its policy, retained paths
// and material (scope, requirements, earlier material and every AGENTS.md).
const packagePolicy=(root,b)=>b.ignorePolicy?.version===2?stableSnapshotPolicy(root,b.ignorePolicy)
  :Object.hasOwn(b,'ignorePolicy')?ignorePolicy(root):null;
function packageSnapshot(root,b,policy){
  const selected=b.version===1?null:new Set([...b.scope,...b.requirements,
    ...b.files.filter(f=>Object.hasOwn(f,'contentBase64')).map(f=>f.path)]);
  return snapshot(root,b.specsPath??null,b.codeProjectPaths??null,b.ignorePolicy?.version===2?[]:b.files.map(f=>f.path),selected,policy,false,b.version===SYMLINK_BASELINE_VERSION);
}
// Read-only: the identity (path, type, mode, content or link target) of every
// file a package built from the current tree would hold, from the very same
// selection, so callers can tell whether that package's files changed.
export function reviewPackageFileIdentities(options){
  const v=plain(options);keys(v,['root','baseline']);const b=v.baseline;validBaseline(b);
  const root=rootPath(v.root);need(sha(root)===b.rootDigest,'invalid_baseline');
  return freeze(packageSnapshot(root,b,packagePolicy(root,b)).map(({contentBase64,size,...identity})=>identity));
}
// Read-only: path and size of every material body a package built from the
// current tree would carry. Callers use it to refuse a delivery before writing it.
export function reviewMaterialSizes(options){
  const v=plain(options);keys(v,['root','baseline']);const b=v.baseline;validBaseline(b);
  const root=rootPath(v.root);need(sha(root)===b.rootDigest,'invalid_baseline');
  return freeze(packageSnapshot(root,b,packagePolicy(root,b)).filter(f=>Object.hasOwn(f,'contentBase64')||f.type==='symlink'&&b.scope.includes(f.path))
    .map(f=>({path:f.path,size:f.size})));
}
// Validation, specification, policy and bootstrap material a package is built
// with, shared by the real and the projected package so both use one assembly.
function packageContext(v){
  const b=v.baseline;validBaseline(b); validChecks(v.checks);
  const specification=Object.hasOwn(b,'specification')?verifySpecificationMaterial(b,{requirementsExcerpt:true}):null;
  const root=rootPath(v.root); need(sha(root)===b.rootDigest,'invalid_baseline');
  const stable=b.ignorePolicy?.version===2;
  const policy=packagePolicy(root,b);
  if(policy&&!stable&&digest(publicPolicy(policy))!==digest(b.ignorePolicy)){
    const changed=policyDifferencePaths(publicPolicy(policy),b.ignorePolicy);
    throw diagnostic('package_mismatch',changed.join(', ')||'ignore policy','ignore policy changed');
  }
  const bootstrap=Object.hasOwn(b,'bootstrapRequirements')?currentBootstrapRequirements(b.bootstrapRequirements):null;
  if(bootstrap!==null)need(reviewSpecsPath(root,b.bootstrapRequirements.specsRoot)===(b.specsPath??null),'bootstrap_requirements_mismatch');
  return {b,root,stable,policy,specification,bootstrap};
}
export const unchangedScopeRecord=(baseline,file)=>baseline.scopeRevisionPaths?.includes(file.path)||file.type==='symlink'
  ?file:{path:file.path,sha256:file.sha256};
function assemblePackage({b,root,stable,policy,specification,bootstrap},files,checks,handoff,
  stat=relative=>lstatOrMissing(path.join(root,relative))){
  const protectedPaths=new Set([...b.scope,...b.requirements]);
  const before=new Map((stable?comparableFiles(b.files,policy,protectedPaths):b.files).map(f=>[f.path,f]));
  const after=new Map(files.map(f=>[f.path,f]));
  const changes=[],violations=[];
  for(const p of [...new Set([...before.keys(),...after.keys()])].sort()) {
    const old=before.get(p)??null,current=after.get(p)??null;
    if(digest(old)===digest(current))continue;
    if(!b.scope.includes(p)){violations.push({path:p,newFile:old===null&&current!==null});continue;}
    changes.push({path:p,before:old,after:current});
  }
  if(violations.length){
    const shown=violations.slice(0,20).map(item=>item.path.length>300?`${item.path.slice(0,300)}…`:item.path);
    const error=new Error(`out_of_scope: ${shown.join(', ')}${violations.length>20?` (+${violations.length-20} more)`:''}`);
    error.code='out_of_scope';error.violations=violations;
    throw error;
  }
  need(changes.length>0,'empty_changes');
  for(const change of changes){
    if(change.after?.type!=='symlink')continue;
    const prefix=b.codeProjectPaths?.find(p=>change.path.startsWith(p+'/'));
    const codeRoot=prefix===undefined?root:path.join(root,prefix);
    const local=prefix===undefined?change.path:change.path.slice(prefix.length+1);
    resolveSymlinkTarget(codeRoot,local,change.after.target,{
      specsRoot:b.specsPath===undefined?null:path.join(root,b.specsPath),
      stat:file=>{
        const name=prefix===undefined?file:prefix+'/'+file;
        if(after.get(name)?.type==='symlink'||(before.has(name)&&!after.has(name)))return null;
        return stat(name);
      },
    });
  }
  const changedPaths=new Set(changes.map(change=>change.path));
  const unchangedScope=b.scope.filter(p=>!changedPaths.has(p)&&after.has(p))
    .map(p=>unchangedScopeRecord(b,after.get(p)));
  const requirements=b.requirements.map(p=>{ need(after.has(p),'read_failed'); const file=after.get(p);fileRecord(file);return file; });
  const body={version:reviewPackageVersion(b),kind:'cm-review-package',identity:b.identity,rootDigest:b.rootDigest,
    ...(b.version===SYMLINK_BASELINE_VERSION?{symlinkPolicy:b.symlinkPolicy}:{}),
    baseIdentity:b.baselineDigest,scope:b.scope,changes,unchangedScope,requirements,checks,
    ...(Object.hasOwn(b,'codeProjectPaths')?{codeProjectPaths:b.codeProjectPaths,
      instructions:files.filter(file=>file.path.split('/').at(-1)==='AGENTS.md')}:{}),
    ...(bootstrap===null?{}:{bootstrapRequirements:bootstrap}),
    ...(specification===null?{}:{specification}),
    ...(handoff===null?{}:{handoff:handoff()}),
    ...(policy===null?{}:{ignorePolicy:stable?b.ignorePolicy:publicPolicy(policy)}),
    artifactDigest:digest(changes),requirementsDigest:digest(requirements),checksDigest:digest(checks)};
  const seal=data=>{
    const pkg=sealed(data,'packageDigest');
    need(Buffer.byteLength(JSON.stringify(pkg))<=8*1024*1024,'limit_exceeded');
    return pkg;
  };
  // The requirements excerpt never makes a package too large to exist.
  const lean=specification===null?specification:leanSpecificationMaterial(specification);
  if(lean===specification)return seal(body);
  try{return seal(body);}
  catch(error){if(error?.code!=='limit_exceeded')throw error;return seal({...body,specification:lean});}
}
export function createReviewPackage(options) {
  const v=plain(options); keys(v,['root','baseline','checks',...(Object.hasOwn(v,'handoffPath')?['handoffPath']:[])]);
  const context=packageContext(v);
  return assemblePackage(context,packageSnapshot(context.root,context.b,context.policy),v.checks,
    Object.hasOwn(v,'handoffPath')?()=>readHandoffSnapshot(v.handoffPath):null);
}
// The same package without the requirements excerpt, resealed. The runner
// delivers this form when the full package would not fit a size budget;
// verification rebuilds whichever form the reviewed package has.
export function leanReviewPackage(pkg){
  if(!Object.hasOwn(pkg,'specification'))return pkg;
  const specification=leanSpecificationMaterial(pkg.specification);
  if(specification===pkg.specification)return pkg;
  const {packageDigest,...body}=pkg;
  return sealed({...body,specification},'packageDigest');
}
const inReviewedForm=(current,reviewed)=>Object.hasOwn(reviewed,'specification')
  &&!Object.hasOwn(reviewed.specification,'requirementsExcerpt')?leanReviewPackage(current):current;
// Read-only: the package the current tree would give once the listed scope files
// are replaced ({path,contentBase64,mode}, or contentBase64 null to delete),
// assembled by the same code as createReviewPackage. Nothing is written. The
// handoff is only known once it exists, so the projection carries none.
export function projectedReviewPackage(options){
  const v=plain(options);keys(v,['root','baseline','checks','scopeFiles',...(Object.hasOwn(v,'handoff')?['handoff']:[])]);
  const context=packageContext(v);need(Array.isArray(v.scopeFiles),'invalid_input');
  const files=new Map(packageSnapshot(context.root,context.b,context.policy).map(file=>[file.path,file]));
  const projectedPaths=new Map();
  for(const item of v.scopeFiles){
    need(context.b.scope.includes(item.path),'out_of_scope');
    if(Object.hasOwn(item,'symlink')){
      keys(item,['path','symlink']);
      const record=symlinkRecord(item.path,item.symlink);
      scopeRecord(record,context.b.version===SYMLINK_BASELINE_VERSION);
      files.set(item.path,record);
      projectedPaths.set(item.path,'symlink');
      continue;
    }
    keys(item,['path','contentBase64','mode']);
    if(item.contentBase64===null){need(item.mode===null);files.delete(item.path);projectedPaths.set(item.path,null);continue;}
    need(typeof item.contentBase64==='string'&&Number.isInteger(item.mode)&&item.mode>=0&&item.mode<=0o7777);
    const bytes=Buffer.from(item.contentBase64,'base64');need(bytes.toString('base64')===item.contentBase64);
    files.set(item.path,{path:item.path,type:'file',mode:item.mode,size:bytes.length,sha256:sha(bytes),contentBase64:item.contentBase64});
    projectedPaths.set(item.path,'file');
  }
  // A projected handoff ({name,contentBase64,mode}) takes the record shape the
  // package reads back from the published file.
  let handoff=null;
  if(Object.hasOwn(v,'handoff')){
    keys(v.handoff,['name','contentBase64','mode']);const name=filePath(v.handoff.name);need(!name.includes('/'));
    need(Number.isInteger(v.handoff.mode)&&v.handoff.mode>=0&&v.handoff.mode<=0o7777);
    const bytes=Buffer.from(v.handoff.contentBase64,'base64');need(bytes.toString('base64')===v.handoff.contentBase64);
    const record={path:name,type:'file',mode:v.handoff.mode,size:bytes.length,sha256:sha(bytes),contentBase64:v.handoff.contentBase64};
    handoff=()=>record;
  }
  return assemblePackage(context,[...files.values()].sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0),v.checks,handoff,
    projectedPathStat(context.root,projectedPaths));
}
function validPackage(p) {
  try {
    keys(p,['version','kind','identity','rootDigest','baseIdentity','scope','changes','requirements',
      'checks','artifactDigest','requirementsDigest','checksDigest','packageDigest',
      ...(p.version===2?['symlinkPolicy']:[]),
      ...(Object.hasOwn(p,'unchangedScope')?['unchangedScope']:[]),
      ...(Object.hasOwn(p,'specification')?['specification']:[]),
      ...(Object.hasOwn(p,'handoff')?['handoff']:[]),
      ...(Object.hasOwn(p,'codeProjectPaths')?['codeProjectPaths','instructions']:[]),
      ...(Object.hasOwn(p,'bootstrapRequirements')?['bootstrapRequirements']:[]),
      ...(Object.hasOwn(p,'ignorePolicy')?['ignorePolicy']:[])]);
    if(Object.hasOwn(p,'ignorePolicy')){
      if(p.ignorePolicy.version===2)validateStablePolicy(p.ignorePolicy);
      else{
        keys(p.ignorePolicy,['version','builtinDigest','gitSourceDigest','gitSources','gitConfigDigest','gitWorktreeDigest']);need(p.ignorePolicy.version===1);
        hex(p.ignorePolicy.builtinDigest);need(p.ignorePolicy.gitSourceDigest===null||/^[a-f0-9]{64}$/.test(p.ignorePolicy.gitSourceDigest));
        need(p.ignorePolicy.gitConfigDigest===null||/^[a-f0-9]{64}$/.test(p.ignorePolicy.gitConfigDigest));
        need(p.ignorePolicy.gitWorktreeDigest===null||/^[a-f0-9]{64}$/.test(p.ignorePolicy.gitWorktreeDigest));
        validatePolicySources(p.ignorePolicy.gitSources);
      }
    }
    if(Object.hasOwn(p,'handoff')) {
      fileRecord(p.handoff);need(!p.handoff.path.includes('/')&&p.handoff.size<=256*1024);
    }
    need([1,2].includes(p.version) && p.kind==='cm-review-package'); identityCheck(p.identity);
    if(p.version===2)need(p.symlinkPolicy===1);
    if(Object.hasOwn(p,'specification'))readSpecificationMaterial(p.specification,p.identity.taskId);
    [p.rootDigest,p.baseIdentity,p.artifactDigest,p.requirementsDigest,p.checksDigest,p.packageDigest].forEach(hex);
    need(digest(p.scope)===digest(paths(p.scope)));
    need(Array.isArray(p.changes) && p.changes.length>0 && p.changes.length<=FILE_COUNT);
    const names=[];
    for(const change of p.changes) {
      keys(change,['path','before','after']); filePath(change.path); need(p.scope.includes(change.path));
      names.push(change.path); need(change.before!==null || change.after!==null);
      for(const f of [change.before,change.after]) if(f!==null) { scopeRecord(f,p.version===2); need(f.path===change.path); }
      need(digest(change.before)!==digest(change.after));
    }
    need(digest(names)===digest(paths(names)));
    if(Object.hasOwn(p,'bootstrapRequirements')){
      validBootstrapRequirements(p.bootstrapRequirements,true);
      if(p.requirements.length)fileList(p.requirements);else need(Array.isArray(p.requirements));
    }else if(p.requirements.length||!Object.hasOwn(p,'specification'))fileList(p.requirements);
    else need(Array.isArray(p.requirements));
    if(p.version===2)need(Object.hasOwn(p,'unchangedScope'));
    if(Object.hasOwn(p,'unchangedScope')){
      need(Array.isArray(p.unchangedScope)&&p.unchangedScope.length<=FILE_COUNT);
      for(const file of p.unchangedScope){
        if(Object.hasOwn(file,'contentBase64')||file.type==='symlink')scopeRecord(file,p.version===2);
        else{keys(file,['path','sha256']);filePath(file.path);hex(file.sha256);}
        need(p.scope.includes(file.path)&&!names.includes(file.path));
        for(const material of [...p.requirements,...(p.instructions??[])])
          if(material.path===file.path)need(material.sha256===file.sha256);
      }
      const unchangedNames=p.unchangedScope.map(file=>file.path);
      if(unchangedNames.length)need(digest(unchangedNames)===digest(paths(unchangedNames)));
    }
    validChecks(p.checks);
    if(Object.hasOwn(p,'codeProjectPaths')){
      need(digest(p.codeProjectPaths)===digest(validateCodeProjectPaths(p.codeProjectPaths)));
      need(Array.isArray(p.instructions));if(p.instructions.length)fileList(p.instructions);
      need(p.instructions.every(file=>file.path.split('/').at(-1)==='AGENTS.md'));
      assertCodeProjectSelections(p.codeProjectPaths,[...p.scope,...p.requirements.map(f=>f.path),...p.instructions.map(f=>f.path)],{allowInstructions:true});
      for(const file of p.instructions){
        const change=p.changes.find(item=>item.path===file.path),requirement=p.requirements.find(item=>item.path===file.path);
        if(change)need(digest(file)===digest(change.after));
        if(requirement)need(digest(file)===digest(requirement));
      }
    }
    need(digest(p.changes)===p.artifactDigest && digest(p.requirements)===p.requirementsDigest
      && digest(p.checks)===p.checksDigest);
    const {packageDigest,...data}=p; need(digest(data)===packageDigest);
    need(Buffer.byteLength(JSON.stringify(p))<=8*1024*1024);
  } catch { fail('invalid_package'); }
}
export function verifyReviewPackage(options) {
  const v=plain(options); keys(v,['root','baseline','checks','reviewPackage','expectedDigest',
    ...(Object.hasOwn(v,'handoffPath')?['handoffPath']:[])]);
  hex(v.expectedDigest); validBaseline(v.baseline); validPackage(v.reviewPackage);
  need(v.reviewPackage.version===reviewPackageVersion(v.baseline)&&v.reviewPackage.packageDigest===v.expectedDigest,'package_mismatch');
  need(Object.hasOwn(v.reviewPackage,'specification')===Object.hasOwn(v.baseline,'specification'),'package_mismatch');
  need(Object.hasOwn(v.reviewPackage,'handoff')===Object.hasOwn(v,'handoffPath'),'package_mismatch');
  need(digest(v.reviewPackage.ignorePolicy??null)===digest(v.baseline.ignorePolicy??null),'package_mismatch');
  let current=inReviewedForm(createReviewPackage({root:v.root,baseline:v.baseline,checks:v.checks,
    ...(Object.hasOwn(v,'handoffPath')?{handoffPath:v.handoffPath}:{})}),v.reviewPackage);
  // Rebuild the historical representation for legacy receipts, without rewriting them.
  if(v.reviewPackage.version===1&&!Object.hasOwn(v.reviewPackage,'unchangedScope')){
    const {unchangedScope,packageDigest,...legacy}=current;
    current=sealed(legacy,'packageDigest');
  }
  if(current.packageDigest!==v.expectedDigest)throw packageMismatch(current,v.reviewPackage);
  return freeze({outcome:'matched',packageDigest:current.packageDigest});
}

// Completion repeats checks after review. Their diagnostic prose may vary, but
// every reviewed file, scope and handoff byte and every check result must agree.
export function verifyCompletionReviewPackage(options) {
  const v=plain(options);keys(v,['root','baseline','checks','reviewPackage','expectedDigest',
    ...(Object.hasOwn(v,'handoffPath')?['handoffPath']:[])]);
  hex(v.expectedDigest);validBaseline(v.baseline);validPackage(v.reviewPackage);
  need(v.reviewPackage.version===reviewPackageVersion(v.baseline)&&v.reviewPackage.packageDigest===v.expectedDigest,'package_mismatch');
  need(Object.hasOwn(v.reviewPackage,'specification')===Object.hasOwn(v.baseline,'specification'),'package_mismatch');
  need(Object.hasOwn(v.reviewPackage,'handoff')===Object.hasOwn(v,'handoffPath'),'package_mismatch');
  need(digest(v.reviewPackage.ignorePolicy??null)===digest(v.baseline.ignorePolicy??null),'package_mismatch');
  let current=inReviewedForm(createReviewPackage({root:v.root,baseline:v.baseline,checks:v.checks,
    ...(Object.hasOwn(v,'handoffPath')?{handoffPath:v.handoffPath}:{})}),v.reviewPackage);
  if(v.reviewPackage.version===1&&!Object.hasOwn(v.reviewPackage,'unchangedScope')){
    const {unchangedScope,packageDigest,...legacy}=current;
    current=sealed(legacy,'packageDigest');
  }
  const withoutChecks=({checks,checksDigest,packageDigest,...fields})=>fields;
  if(digest(withoutChecks(current))!==digest(withoutChecks(v.reviewPackage)))throw packageMismatch(current,v.reviewPackage);
  const checkIdentities=checks=>checks.map(c=>c.kind==='visual'
    ?{id:c.id,kind:c.kind}
    :{id:c.id,command:c.command});
  // A42: the completion re-check answered with another check list (ids or
  // commands) than the reviewed delivery. The code is unchanged, so this is a
  // retryable re-check block that names the difference, not a terminal mismatch.
  if(digest(checkIdentities(current.checks))!==digest(checkIdentities(v.reviewPackage.checks))){
    const ids=checks=>checks.map(c=>String(c.id)).join(', ').slice(0,600)||'（无）';
    const sameIds=ids(current.checks)===ids(v.reviewPackage.checks);
    throw Object.assign(new Error(`completion_checks_changed: 完成复查的检查清单与审查包不一致（${sameIds
      ?`编号相同但命令不同：${ids(current.checks)}`:`审查包：${ids(v.reviewPackage.checks)}；本次：${ids(current.checks)}`}）。按审查包的检查清单原样重跑后再发送 complete`),
    {code:'completion_checks_changed'});
  }
  const checkResults=checks=>checks.map(c=>c.kind==='visual'
    ?{outcome:c.outcome}
    :{outcome:c.outcome,exitCode:c.exitCode});
  need(digest(checkResults(current.checks))===digest(checkResults(v.reviewPackage.checks)),'completion_checks_changed');
  const visualCarriers=checks=>checks.filter(c=>c.kind==='visual').map(c=>({before:c.before,after:c.after}));
  need(digest(visualCarriers(current.checks))===digest(visualCarriers(v.reviewPackage.checks)),'package_mismatch');
  return freeze({outcome:'matched',packageDigest:v.expectedDigest});
}

function packageMismatch(current,reviewed){
  const paths=new Set();
  for(const field of ['changes','unchangedScope','requirements','instructions']){
    const before=new Map((reviewed[field]??[]).map(item=>[item.path,digest(item)]));
    const after=new Map((current[field]??[]).map(item=>[item.path,digest(item)]));
    for(const p of new Set([...before.keys(),...after.keys()]))if(before.get(p)!==after.get(p))paths.add(p);
  }
  if(digest(current.handoff??null)!==digest(reviewed.handoff??null))paths.add(current.handoff?.path??reviewed.handoff?.path??'handoff');
  if(digest(current.ignorePolicy??null)!==digest(reviewed.ignorePolicy??null))
    policyDifferencePaths(current.ignorePolicy,reviewed.ignorePolicy).forEach(p=>paths.add(p));
  if(!paths.size)paths.add('review package metadata');
  const names=[...paths].sort();const error=new Error(`package_mismatch: ${names.slice(0,20).join(', ')}${names.length>20?` (+${names.length-20} more)`:''}`);
  error.code='package_mismatch';error.paths=names;return error;
}

// The host supplies this separate specs-root file; workers never select it.
// Reuse the bounded no-follow snapshot reader and store bytes, not a live path.
function readHandoffSnapshot(p) {
  need(typeof p==='string'&&path.isAbsolute(p)&&path.resolve(p)===p,'unsupported_path');
  const parent=path.dirname(p),name=filePath(path.basename(p));
  need(fs.realpathSync(parent)===parent,'unsupported_path');
  const file=readFile(parent,name);need(file.size<=256*1024,'limit_exceeded');return file;
}

// Offline readers deliberately do not sample the current (possibly modified) tree.
export function readReviewBaseline(raw) {
  const value=plain(raw);validBaseline(value);return freeze(value);
}
export function readReviewPackage(raw) {
  const value=plain(raw);validPackage(value);return freeze(value);
}

// Reuse the same bounded scanner and two-sided stable policy for compatibility
// inventories; the default snapshot mode above is unchanged for JS callers.
export {snapshot,rootPath,stableIgnorePolicy,stablePublicPolicy,stableSnapshotPolicy,
  comparableFiles,validateStablePolicy,filePath,readHandoffSnapshot,INVENTORY_COUNT,INVENTORY_LIMIT};
