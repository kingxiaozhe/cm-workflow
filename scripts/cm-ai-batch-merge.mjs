// Git evidence for merge-before-complete batches. The coordinator owns journaling
// and the N5 capability. This module only checks and prepares Git images.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {need} from '../runtime/js/cm-ai/effect-contract.mjs';

export const gitOid=value=>typeof value==='string'&&/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const sorted=items=>[...items].sort();
const gitEntry=(git,repo,tree,name)=>git(repo,['--literal-pathspecs','ls-tree','-z',tree,'--',name]);
const fileMode=mode=>mode&0o100?'100755':'100644';
function blobEntry(repo,name,mode,bytes,options,code){
  const hash=spawnSync('git',['-C',repo,'hash-object','--stdin'],{...options,input:bytes});
  need(hash.status===0&&gitOid(hash.stdout.trim()),code);
  return `${mode} blob ${hash.stdout.trim()}\t${name}\0`;
}
const diffPaths=(git,repo,from,to)=>git(repo,['diff','--no-renames','--name-only','-z',from,to]).split('\0').filter(Boolean);

export function verifyStagedDelivery(git,repo,base,tree,changes,options){
  need(JSON.stringify(sorted(diffPaths(git,repo,base,tree)))===JSON.stringify(sorted(changes.map(item=>item.path))),
    'batch_member_delivery_changed');
  for(const {path:name,after} of changes){
    if(after===null)continue;
    const link=after.type==='symlink';
    const mode=link?'120000':fileMode(after.mode);
    const bytes=link?Buffer.from(after.target):Buffer.from(after.contentBase64,'base64');
    const code='batch_member_delivery_changed';
    need(gitEntry(git,repo,tree,name)===blobEntry(repo,name,mode,bytes,options,code),code);
  }
}

export function verifyIntegratedTree(git,repo,intent,tree,{allowUnion=false}={}){
  const changed=diffPaths(git,repo,intent.member_base,intent.member_commit);
  const integrated=diffPaths(git,repo,intent.expected_old,tree);
  need(integrated.every(name=>changed.includes(name)),'batch_merge_delivery_changed');
  const entry=(ref,name)=>gitEntry(git,repo,ref,name);
  for(const name of changed){
    const merged=entry(tree,name),member=entry(intent.member_commit,name);
    if(merged===member)continue;
    // Git's configured union driver is allowed to combine the two reviewed
    // instruction files. Freeze that index tree before letting Git commit it.
    need(allowUnion&&name.split('/').at(-1)==='AGENTS.md'&&merged&&member
      &&entry(intent.expected_old,name)!==entry(intent.member_base,name),'batch_merge_delivery_changed');
  }
}

// Git status may hide paths with skip-worktree or assume-unchanged set.
export function verifyCheckoutDelivery(git,repo,base,tree,options,code,expectedTree=tree){
  for(const name of diffPaths(git,repo,base,tree)){
    const file=path.resolve(repo,name),parent=path.dirname(file);
    need(file.startsWith(repo+path.sep),code);
    const expected=gitEntry(git,repo,expectedTree,name);
    let stat;
    try{stat=fs.lstatSync(file);}catch(error){if(error.code!=='ENOENT')throw error;}
    if(!stat){need(!expected,code);continue;}
    need(fs.realpathSync(parent)===parent&&(stat.isFile()||stat.isSymbolicLink()),code);
    const mode=stat.isSymbolicLink()?'120000':fileMode(stat.mode);
    const bytes=stat.isSymbolicLink()?fs.readlinkSync(file,{encoding:'buffer'}):fs.readFileSync(file);
    need(expected===blobEntry(repo,name,mode,bytes,options,code),code);
  }
}

export function mergeHead(git,repo){
  const file=git(repo,['rev-parse','--path-format=absolute','--git-path','MERGE_HEAD']);
  return fs.existsSync(file)?fs.readFileSync(file,'utf8').trim():null;
}

const unionSuffix=Buffer.from('\nAGENTS.md merge=union\n');
const attributesPath=(git,repo)=>git(repo,['rev-parse','--path-format=absolute','--git-path','info/attributes']);
function attributeBytes(target){
  let stat;
  try{stat=fs.lstatSync(target);}catch(error){if(error.code==='ENOENT')return null;throw error;}
  need(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1&&stat.size<=8192,'batch_attributes_invalid');
  return fs.readFileSync(target);
}
export const readBatchAttributes=(git,repo)=>attributeBytes(attributesPath(git,repo))?.toString('base64')??null;
function replaceAttributes(target,bytes){
  if(bytes===null){fs.unlinkSync(target);return;}
  fs.mkdirSync(path.dirname(target),{recursive:true});
  // The temporary is private and has no meaning to Git if the process dies.
  const temporary=path.join(path.dirname(target),`cm-attributes-${randomUUID()}`);
  try{
    const mode=fs.existsSync(target)?fs.statSync(target).mode&0o777:0o644;
    const fd=fs.openSync(temporary,'wx',mode);
    try{fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    fs.renameSync(temporary,target);
  }finally{if(fs.existsSync(temporary))fs.unlinkSync(temporary);}
}

export function batchUnionAttributes(git,repo,saved,{install=false}={}){
  need(saved===null||typeof saved==='string'&&saved.length<=11000
    &&Buffer.from(saved,'base64').toString('base64')===saved,'batch_history_invalid');
  const target=attributesPath(git,repo),before=saved===null?null:Buffer.from(saved,'base64');
  const after=Buffer.concat([before??Buffer.alloc(0),unionSuffix]),current=attributeBytes(target);
  if(current?.equals(after)){
    if(!install)replaceAttributes(target,before);
    return;
  }
  need(current===null&&before===null||current?.equals(before??Buffer.alloc(0))&&before!==null,'batch_attributes_changed');
  if(install)replaceAttributes(target,after);
}
