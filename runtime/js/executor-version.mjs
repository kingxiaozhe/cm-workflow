// The CM release that is executing this code, read from the workflow root this
// module was loaded from: VERSION (source tree, npm package, Codex plugin) or
// templates/cm-VERSION (Claude compatibility install). Runs record it once at
// creation as createdBy; a resume never rewrites it. It identifies who created a
// run. Whether a run can resume is still decided by its own stored formats.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {tagDiagnosticReason} from './cm-ai/diagnostic-reason.mjs';

const RELEASE=/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..','..');
export const CREATED_BY_VERSION=1;
export const EXECUTOR_VERSION_UNAVAILABLE='executor_version_unavailable';
export const CREATED_BY_NEWER='run_created_by_newer_executor';
export const CREATED_BY_INVALID='run_created_by_invalid';

// Every code here carries a one-line reason the entry points may show as is.
export const EXECUTOR_REASON_CODES=new Set([EXECUTOR_VERSION_UNAVAILABLE,CREATED_BY_NEWER,CREATED_BY_INVALID]);
const REASONS={
  [EXECUTOR_VERSION_UNAVAILABLE]:()=>'CM 安装缺少或损坏版本文件（VERSION 或 templates/cm-VERSION），无法确定执行器版本，不能新建或继续运行。请重新安装 CM：npx @aibyzero/cm-workflow@latest install（Claude 安装重新运行 install.sh）。',
  [CREATED_BY_NEWER]:({created,current})=>`此运行由 CM ${created} 创建，当前是 ${current}。旧版本不能继续新版本开的运行，原记录未改动。请把 CM 升级到 ${created} 或更新版本（npx @aibyzero/cm-workflow@${created} install），再用原运行定义恢复。`,
  [CREATED_BY_INVALID]:()=>'运行记录里的创建版本（createdBy）格式不对，不能当作旧运行继续，原记录未改动。只读查看：node scripts/cm-ai-run.mjs inspect-history --config 原运行定义.json。'};
// Tagged so a host that folds a request failure into host_request_failed still prints the reason.
const fail=(code,detail={})=>{const error=new Error(code);error.code=code;throw tagDiagnosticReason(error,REASONS[code](detail));};
export const validRelease=value=>typeof value==='string'&&RELEASE.test(value);
export function compareReleases(a,b){
  if(!validRelease(a)||!validRelease(b))fail(CREATED_BY_INVALID);
  const left=a.split('.').map(BigInt),right=b.split('.').map(BigInt);
  for(let i=0;i<3;i++)if(left[i]!==right[i])return left[i]>right[i]?1:-1;
  return 0;
}

function readMarker(file){
  let stat,text;
  try{stat=fs.lstatSync(file);}catch(error){if(error.code==='ENOENT')return null;fail(EXECUTOR_VERSION_UNAVAILABLE);}
  if(!stat.isFile()||stat.size>64)fail(EXECUTOR_VERSION_UNAVAILABLE);
  try{text=fs.readFileSync(file,'utf8');}catch{fail(EXECUTOR_VERSION_UNAVAILABLE);}
  // A Codex cachebuster (+codex.*) only names the install, never a different release.
  const value=text.trim().replace(/\+[0-9A-Za-z.-]+$/,'');
  if(!validRelease(value))fail(EXECUTOR_VERSION_UNAVAILABLE);
  return value;
}

let cached=null;
// Missing, malformed or conflicting markers stop the caller: a run created with
// an unknown release could never be classified later.
export function executorRelease(root=ROOT){
  if(root===ROOT&&cached)return cached;
  const found=[readMarker(path.join(root,'VERSION')),readMarker(path.join(root,'templates','cm-VERSION'))].filter(Boolean);
  if(!found.length||found.some(value=>value!==found[0]))fail(EXECUTOR_VERSION_UNAVAILABLE);
  if(root===ROOT)cached=found[0];
  return found[0];
}

export const createdByRecord=(release=executorRelease())=>({version:CREATED_BY_VERSION,release});

// A stored createdBy: exact shape, a stable release. Anything else is damage,
// never treated as an unversioned (legacy) run.
export function checkCreatedBy(value){
  if(value===null||typeof value!=='object'||Array.isArray(value)
    ||Object.keys(value).length!==2||value.version!==CREATED_BY_VERSION||!validRelease(value.release))fail(CREATED_BY_INVALID);
  return value;
}

// Top-level keys of an execution store state. v1 predates createdBy; a v2 state
// without it is damage (run_created_by_invalid), never read as v1.
const STATE_KEYS=['version','identity','fingerprints','records','revision'];
export function storeStateKeys(state,extra=[]){
  if(state?.version!==2)return [...STATE_KEYS,...extra];
  if(!Object.hasOwn(state,'createdBy'))fail(CREATED_BY_INVALID);
  checkCreatedBy(state.createdBy);
  return ['version','identity','fingerprints','createdBy','records','revision',...extra];
}

// Resume guard: an older executor must not advance a run a newer one created,
// because it cannot know what that release may have written.
export function assertResumable(createdBy,current=executorRelease()){
  checkCreatedBy(createdBy);
  if(compareReleases(createdBy.release,current)>0)fail(CREATED_BY_NEWER,{created:createdBy.release,current});
}
