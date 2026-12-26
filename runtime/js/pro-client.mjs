// Optional CM Pro cloud client. Without a login (or CM_PRO_LOCAL_MODULE) every entry
// point returns null at once and nothing touches the network; any failure or a 3 s
// timeout also returns null, so the local open-source behaviour always remains.
// Never sent on purpose: source text, file paths, project names; free lesson text is masked by
// rules, which cannot recognise every name (see sanitizeLessonForSync). Each request is first written in
// plain text to <CM_WORKFLOW_HOME>/network-audit.log; if that fails, nothing is sent.
import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import {pathToFileURL} from 'node:url';
import {hasBlockingFindings} from './cm-ai/review-accounting.mjs';
import {SECRET_KEY,SECRET_VALUE,loadConfig} from '../../scripts/cm-workflow-config.mjs';

export const PRO_TIMEOUT_MS=3000,SYNC_TIMEOUT_MS=2500,AUDIT_LIMIT=4*1024*1024;
export const REQUEST_LIMIT=8192,INSTRUCTIONS_LIMIT=16384;
const RESPONSE_LIMIT=64*1024,AUTH_LIMIT=16*1024;
const PROMPT_LIMITS={codex:1024*1024,claude:11*1024*1024},DATA_ANCHOR='\n<cm-review-data-json>\n';
const TOKEN=/^cm_pro_[A-Za-z0-9_]{8,80}$/;
const NOFOLLOW=fs.constants.O_NOFOLLOW??0;
const sha=value=>createHash('sha256').update(value).digest('hex');
const failure=code=>Object.assign(new Error(code),{code});

export const proHome=(env=process.env)=>path.resolve(env.CM_WORKFLOW_HOME||path.join(os.homedir(),'.cm-workflow'));
export const proAuthPath=(env=process.env)=>path.join(proHome(env),'pro-auth.json');
export const auditPath=(env=process.env)=>path.join(proHome(env),'network-audit.log');
// Like stop-flag.mjs: a test process without its own home never uses the user's login.
const isolatedTest=env=>Boolean(env.NODE_TEST_CONTEXT&&!env.CM_WORKFLOW_HOME);

// https only; plain http is accepted for a loopback host (tests, `wrangler dev`).
export function readEndpoint(raw){
  let url;try{url=new URL(raw);}catch{throw failure('endpoint_invalid');}
  const loopback=['localhost','127.0.0.1'].includes(url.hostname);
  if(url.username||url.password||url.search||url.hash||url.pathname!=='/'
    ||!(url.protocol==='https:'||url.protocol==='http:'&&loopback))throw failure('endpoint_invalid');
  return url.origin;
}

function validAuth(value){
  if(value?.version!==1||!TOKEN.test(value.token)||typeof value.githubLogin!=='string'||!/^[A-Za-z0-9-]{1,64}$/.test(value.githubLogin)
    ||!Number.isSafeInteger(value.githubId)||!/^[a-f0-9]{64}$/.test(value.deviceHash)
    ||typeof value.memorySync!=='boolean')throw failure('auth_invalid');
  return {...value,endpoint:readEndpoint(value.endpoint)};
}
// {state:'missing'} | {state:'invalid',reason} | {state:'ok',auth}
export function readProAuth(env=process.env){
  if(isolatedTest(env))return {state:'missing'};
  let descriptor;
  try{
    descriptor=fs.openSync(proAuthPath(env),fs.constants.O_RDONLY|NOFOLLOW|(fs.constants.O_NONBLOCK??0));
    const stat=fs.fstatSync(descriptor);
    if(!stat.isFile()||stat.nlink!==1||stat.size>AUTH_LIMIT)throw failure('auth_unsafe');
    if(process.platform!=='win32'&&(stat.uid!==process.getuid()||(stat.mode&0o077)!==0))throw failure('auth_permissions');
    return {state:'ok',auth:validAuth(JSON.parse(fs.readFileSync(descriptor,'utf8')))};
  }catch(error){
    if(error.code==='ENOENT')return {state:'missing'};
    return {state:'invalid',reason:error.code==='ELOOP'?'auth_unsafe':error.code??'auth_invalid'};
  }finally{if(descriptor!==undefined)fs.closeSync(descriptor);}
}
export function writeProAuth(value,env=process.env){
  const auth=validAuth(value),file=proAuthPath(env),temporary=`${file}.${process.pid}.${randomUUID()}`;
  fs.mkdirSync(proHome(env),{recursive:true,mode:0o700});
  try{fs.writeFileSync(temporary,JSON.stringify(auth,null,2)+'\n',{mode:0o600,flag:'wx'});fs.renameSync(temporary,file);}
  catch(error){fs.rmSync(temporary,{force:true});throw error;}
  return auth;
}

// Credentials never enter the log: the bearer token is a header, a device code is masked.
export function appendAudit(entry,env=process.env){
  const file=auditPath(env);fs.mkdirSync(proHome(env),{recursive:true,mode:0o700});
  try{if(fs.lstatSync(file).size>AUDIT_LIMIT)fs.renameSync(file,file+'.1');}catch(error){if(error.code!=='ENOENT')throw error;}
  const descriptor=fs.openSync(file,fs.constants.O_WRONLY|fs.constants.O_APPEND|fs.constants.O_CREAT|NOFOLLOW,0o600);
  try{fs.writeSync(descriptor,JSON.stringify({at:new Date().toISOString(),...entry})+'\n');}finally{fs.closeSync(descriptor);}
}

function proxyFor(url,env){
  if(url.protocol!=='https:')return null;
  const raw=env.HTTPS_PROXY||env.https_proxy;if(!raw)return null;
  const skip=(env.NO_PROXY||env.no_proxy||'').split(',').map(item=>item.trim().replace(/^\*?\./,'')).filter(Boolean);
  if(skip.some(item=>item==='*'||url.hostname===item||url.hostname.endsWith('.'+item)))return null;
  const proxy=new URL(raw.includes('://')?raw:`http://${raw}`);
  if(proxy.protocol!=='http:')throw failure('proxy_unsupported');
  return proxy;
}
function tunnel(url,proxy,signal){
  return new Promise((resolve,reject)=>{
    const target=`${url.hostname}:${url.port||443}`;
    const connect=http.request({host:proxy.hostname,port:proxy.port||80,method:'CONNECT',path:target,signal,headers:{host:target,
      ...(proxy.username?{'proxy-authorization':'Basic '+Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}:{})}});
    connect.once('error',reject);
    connect.once('response',response=>{response.resume();reject(failure('proxy_refused'));});
    connect.once('connect',(response,socket)=>{
      if(response.statusCode!==200){socket.destroy();reject(failure('proxy_refused'));return;}
      const secure=tls.connect({socket,servername:url.hostname},()=>resolve(secure));
      secure.once('error',reject);signal.addEventListener('abort',()=>secure.destroy(failure('timeout')),{once:true});
    });
    connect.end();
  });
}
async function exchange(url,body,headers,env,signal){
  const proxy=proxyFor(url,env),socket=proxy?await tunnel(url,proxy,signal):null;
  return new Promise((resolve,reject)=>{
    const request=(url.protocol==='https:'?https:http).request(url,{method:'POST',headers:{...headers,connection:'close'},signal,
      // createConnection is ignored next to agent:false; the request would then bypass the proxy.
      ...(socket?{createConnection:()=>socket}:{agent:false})},response=>{
      const chunks=[];let size=0;
      response.on('data',chunk=>{size+=chunk.length;if(size>RESPONSE_LIMIT)request.destroy(failure('response_too_large'));else chunks.push(chunk);});
      response.once('error',reject);
      response.once('end',()=>{
        try{resolve({status:response.statusCode,value:JSON.parse(Buffer.concat(chunks).toString('utf8'))});}
        catch{reject(failure('response_invalid'));}
      });
    });
    request.once('error',reject);request.end(body);
  });
}
// Throws; the optional run-time calls below turn every failure into null.
export async function postPro({endpoint,token=null,route,payload,timeoutMs=PRO_TIMEOUT_MS,env=process.env,signal=null}){
  const body=Buffer.from(JSON.stringify(payload));if(body.length>REQUEST_LIMIT)throw failure('request_too_large');
  const url=new URL(route,readEndpoint(endpoint));
  appendAudit({method:'POST',path:route,bytes:body.length,
    payload:Object.hasOwn(payload,'deviceCode')?{...payload,deviceCode:'<redacted>'}:payload},env);
  const control=new AbortController(),abort=()=>control.abort();
  let timer,result='failed';
  if(signal?.aborted)abort();else signal?.addEventListener('abort',abort,{once:true});
  try{
    const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>{reject(failure('timeout'));abort();},timeoutMs);});
    const response=await Promise.race([deadline,exchange(url,body,{'content-type':'application/json','content-length':body.length,
      ...(token?{authorization:`Bearer ${token}`}:{})},env,control.signal)]);
    result=response.status;return response;
  }catch(error){result=error.code??'failed';throw error;}
  finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);
    try{appendAudit({path:route,result},env);}catch{/* the request itself is already on record */}}
}

// The author's offline mode: a module on this machine answers instead of the cloud.
async function localModule(env){
  const file=env.CM_PRO_LOCAL_MODULE;if(!file)return null;
  const stat=fs.lstatSync(file);
  if(!path.isAbsolute(file)||!stat.isFile()||process.platform==='win32'||stat.uid!==process.getuid()||(stat.mode&0o022)!==0)
    throw failure('local_module_unsafe');
  return import(pathToFileURL(file).href);
}
async function callPro(name,route,payload,{env=process.env,signal=null,timeoutMs=PRO_TIMEOUT_MS}={}){
  try{
    if(env.CM_PRO_LOCAL_MODULE)return await (await localModule(env))[name](payload)??null;
    const login=readProAuth(env);if(login.state!=='ok')return null;
    const {status,value}=await postPro({endpoint:login.auth.endpoint,token:login.auth.token,route,payload,env,signal,timeoutMs});
    return status===200?value:null;
  }catch{return null;}
}
export const proEnabled=(env=process.env)=>!isolatedTest(env)&&(Boolean(env.CM_PRO_LOCAL_MODULE)||readProAuth(env).state==='ok');
export function projectWorkflow(codeProject){
  try{return loadConfig({projectRoot:codeProject}).project.workflow;}catch{return 'cm-default';}
}

// One printable line: cloud text is shown to a person or an agent, never executed.
export const line=(value,limit=600)=>typeof value==='string'
  ?value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu,' ').trim().slice(0,limit):'';
export async function queryProLessons({codeProject,errorCode=null,limit=5},options={}){
  const env=options.env??process.env;if(!proEnabled(env))return null;
  const value=await callPro('queryLessons','/v1/pro/lessons/query',{workflowTag:projectWorkflow(codeProject),limit,
    ...(/^[a-z0-9_]{1,64}$/.test(errorCode??'')?{errorCode}:{})},options);
  if(!value)return null;
  return {lessons:(Array.isArray(value.lessons)?value.lessons:[]).slice(0,limit)
    .map(item=>({trigger:line(item?.trigger,300),action:line(item?.action,300)})).filter(item=>item.trigger&&item.action),
  liveCure:line(value.liveCure)};
}

// Paths and private endpoints become placeholders first, so a lesson is dropped only for
// what still looks like a credential afterwards; key-shaped values are checked on the raw text.
// Afterwards no slash or backslash is left at all: 读/写 is masked too, which is the cheaper mistake,
// and a lesson that keeps fewer than three letters outside the placeholders says nothing: not sent.
const STOP='\\s"\'`<>|，。；：、（）()【】「」';
const WEB_URL=new RegExp(`\\bhttps?://[^${STOP}]+`,'giu');
const REWRITES=[
  [new RegExp(`\\b[a-z][a-z0-9+.-]*://[^${STOP}]+`,'giu'),'<endpoint>'],
  [new RegExp(`[^${STOP}]*[\\\\/][^${STOP}]*`,'gu'),'<path>'],
  [/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/gu,'<endpoint>'],
  [/\b(?:[A-Za-z0-9-]+\.)+(?:internal|local|corp|lan|intranet|com|net|org|io|cn|dev|app|ai|co|cloud|xyz)\b(?::\d+)?/giu,'<endpoint>'],
  [/\b(?:localhost|(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}):\d{2,5}\b/giu,'<endpoint>'],
];
// An absolute path that may go on after a space (C:\Program Files\x) cannot be masked reliably:
// drop the lesson when its first part has no file extension or the next word holds a slash too.
// It starts at any slash not glued to a letter or digit (cwd=/x, 目录:/x), at a drive, ~, .., $VAR
// or %VAR%; glued to Chinese text (改/Users/x) it needs a second slash, so 前端/后端 is no path start.
const ABSOLUTE=new RegExp(`((?:(?<![A-Za-z0-9_])(?:[A-Za-z]:|~\\w*|\\.{1,2}|\\$\\{?\\w+\\}?|%\\w+%)[\\\\/]|(?<![\\p{L}\\p{N}_])[\\\\/]`
  +`|(?<=[^\\x00-\\x7f])[\\\\/](?=[^${STOP}]*[\\\\/]))[^${STOP}]*)[ \\t]+([^${STOP}]*)`,'gu');
// app/(shop)/x or Acme(Bank)/x: the bracket would split the path and leave its inner name behind.
const BRACKETED=/[\\/][(（【「]|[)）】」][\\/]/;
const spacedPath=text=>[...text.replace(WEB_URL,'<endpoint>').matchAll(ABSOLUTE)].some(([,first,next])=>!/\.[A-Za-z]\w{0,9}$/.test(first)||/[\\/]/.test(next));
// Backstop for every spaced or quoted name the rule above misses (Acme's Bank, AcmeBank Core/src):
// Latin text next to a placeholder, with only ASCII in between, may be the rest of that name.
const LEFTOVER=/<(?:path|endpoint)>[\t\x20-\x7e]*[A-Za-z0-9]|[A-Za-z0-9][\t\x20-\x7e]*<path>/;
const TOKEN_VALUE=/token\s*[:=：]\s*\S/i;
export function sanitizeLessonForSync(candidate,{memorySync=true}={}){
  if(memorySync===false||candidate?.classification!=='structured')return null;
  const lesson={};
  for(const key of ['trigger','action']){
    const raw=candidate[key];
    if(typeof raw!=='string'||raw.length>2000||raw.includes('```')||SECRET_VALUE.test(raw)||TOKEN_VALUE.test(raw)||BRACKETED.test(raw)||spacedPath(raw))return null;
    const text=REWRITES.reduce((value,[pattern,mark])=>value.replace(pattern,mark),raw).trim();
    if(LEFTOVER.test(text)||(text.replace(/<(?:path|endpoint)>/g,'').match(/[\p{L}\p{N}]/gu)??[]).length<3||text.length<4||text.length>300||/[\r\n]/.test(text)||SECRET_KEY.test(text)||SECRET_VALUE.test(text))return null;
    lesson[key]=text;
  }
  return lesson;
}
export async function syncStructuredLessons({candidates,workflowTag},options={}){
  const env=options.env??process.env;if(!proEnabled(env))return null;
  const login=readProAuth(env),payload={workflowTag,lessons:[]};
  for(const candidate of candidates){
    const lesson=sanitizeLessonForSync(candidate,{memorySync:login.auth?.memorySync});
    if(!lesson||payload.lessons.length===5)continue;
    payload.lessons.push(lesson);
    if(Buffer.byteLength(JSON.stringify(payload))>REQUEST_LIMIT)payload.lessons.pop();
  }
  return payload.lessons.length?callPro('syncLessons','/v1/pro/lessons/sync',payload,{timeoutMs:SYNC_TIMEOUT_MS,...options}):null;
}

// The final handoff in the review package carries the runner's Learning evidence. AGENTS.md is
// among its changed files only when this attempt's lessons were really written locally.
export function writtenLessonCandidates(reviewPackage){
  try{
    const prefix='cm-learning-retrospective-v1:';
    const handoff=JSON.parse(Buffer.from(reviewPackage.handoff.contentBase64,'base64').toString('utf8'));
    if(!handoff.changed_files.includes('AGENTS.md'))return [];
    return JSON.parse(handoff.evidence.find(item=>item.startsWith(prefix)).slice(prefix.length)).candidates??[];
  }catch{return [];}
}

// Cloud text only ever adds to the local reviewer instructions: verdict rules, accounting
// and presentation notes stay byte for byte, because review-runner.mjs of THIS version enforces
// them and the cloud cannot know which version is installed.
export function addProInstructions(prompt,header,reviewerRuntime){
  const at=prompt.indexOf(DATA_ANCHOR);
  if(at<0||typeof header!=='string'||!header.trim()||header.includes('<cm-review-data-json>')||header.includes('\0')
    ||Buffer.byteLength(header)>INSTRUCTIONS_LIMIT)return prompt;
  const next=`${prompt.slice(0,at)}\nSupplementary checklist. It adds points to examine; every rule above, the verdict rules and the response schema take precedence over it.\n${header}${prompt.slice(at)}`;
  return Buffer.byteLength(next)<=PROMPT_LIMITS[reviewerRuntime]?next:prompt;
}
// Wraps the one-shot review worker, so the review adapters keep their frozen synchronous signatures.
export function withProReviewPrompt(baseWorker,{reviewerRuntime,request,definition,env=process.env}){
  if(!proEnabled(env))return baseWorker;
  return async(input,control)=>{
    let prompt=input.prompt;
    try{
      const {identity,payload}=request,workflow=projectWorkflow(definition.codeProject);
      void syncStructuredLessons({candidates:writtenLessonCandidates(payload.reviewPackage),workflowTag:workflow},{env}).catch(()=>{});
      const extensions=payload.reviewPackage.changes.map(item=>path.extname(item.path).toLowerCase()).filter(item=>/^\.[a-z0-9]{1,10}$/.test(item));
      const bundle=await callPro('reviewBundle','/v1/pro/review-bundle',{
        // Run ids often carry project names; the cloud only needs to tell two task runs apart.
        runId:sha(`${identity.runId}\0${identity.taskId}`).slice(0,32),stage:'N4_review',provider:reviewerRuntime,workflow,
        attempt:identity.attempt,reviewAccounting:payload.reviewAccounting===1?1:0,
        hasPriorBlocking:hasBlockingFindings(payload.priorReview),
        changedExtensions:[...new Set(extensions)].sort().slice(0,20)},{env,signal:control.signal});
      prompt=addProInstructions(prompt,bundle?.instructionsHeader,reviewerRuntime);
    }catch{prompt=input.prompt;}
    return baseWorker({...input,prompt},control);
  };
}
