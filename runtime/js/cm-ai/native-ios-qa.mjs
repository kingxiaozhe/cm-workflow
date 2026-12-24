// Native QA runs the configured candidate project through Apple's tools under
// the device lock. Generic project commands cannot satisfy a native case.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {need} from './effect-contract.mjs';

const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const embeddedUuid=/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi;
const runner=fileURLToPath(new URL('./native-ios-qa.py',import.meta.url));
const unavailableReasons=new Set(['native_device_busy','native_executor_unavailable','native_command_interrupted','native_test_results_incomplete']);
const values=(argv,option)=>argv.flatMap((arg,index)=>arg===option?[argv[index+1]]:[]);
const inside=(root,file)=>{const relative=path.relative(root,file);return relative!==''&&!path.isAbsolute(relative)
  &&relative!=='..'&&!relative.startsWith(`..${path.sep}`);};

export function isNativeIosEnvironment(environment){
  return environment.kind==='app'&&environment.carrier==='ios-simulator'&&environment.scope==='local'
    &&Boolean(environment.target.match(embeddedUuid)?.length);
}

export function nativeIosSpec(command,cwd,target){
  const args=command.slice(1,-1),result=values(args,'-resultBundlePath'),destination=values(args,'-destination');
  const projects=[...values(args,'-project'),...values(args,'-workspace')];
  need(command[0]==='/usr/bin/xcodebuild'&&command.at(-1)==='test'&&!args.includes('-xctestrun')
    &&!args.includes('-testProductsPath')&&result.length===1&&typeof result[0]==='string'
    &&path.isAbsolute(result[0])&&result[0]===path.normalize(result[0])&&result[0].endsWith('.xcresult')
    &&destination.length===1&&projects.length===1&&typeof projects[0]==='string','qa_native_command_invalid');
  const fields=destination[0]?.split(',').map(field=>field.trim())??[];
  const platforms=fields.filter(field=>field.startsWith('platform=')),devices=fields.filter(field=>field.startsWith('id='));
  const device=devices[0]?.slice(3),known=target.match(embeddedUuid)??[];
  need(platforms.length===1&&platforms[0]==='platform=iOS Simulator'&&devices.length===1&&uuid.test(device)
    &&known.some(id=>id.toLowerCase()===device.toLowerCase()),'qa_native_command_invalid');
  const project=path.resolve(cwd,projects[0]);
  let actualProject;
  try{actualProject=fs.realpathSync(project);}catch{}
  need(actualProject===project&&inside(cwd,project),'qa_native_command_invalid');
  // A symlinked parent (/tmp on macOS) would block every round as native_output_unavailable.
  const parent=path.dirname(result[0]);let actualParent=parent;
  try{actualParent=fs.realpathSync(parent);}catch{/* a missing directory is judged when the round runs */}
  need(actualParent===parent,'qa_native_command_invalid');
  return {device:device.toUpperCase(),base:result[0]};
}

export function prepareNativeIos(command,{device,base},testRunId){
  const bundle=base.slice(0,-'.xcresult'.length)+`.${testRunId}.xcresult`;
  const actual=command.slice();actual[actual.indexOf('-resultBundlePath')+1]=bundle;
  return {device,command:actual,xcresult:bundle,receipt:`${bundle}.cm-native.json`,
    summary:`${bundle}.summary.json`,log:`${bundle}.xcodebuild.log`};
}

export function nativeIosInvocation(proof){
  return ['/usr/bin/python3','-I',runner,proof.device,proof.xcresult,proof.receipt,...proof.command];
}

export function nativeIosFresh(proof){
  const parent=path.dirname(proof.xcresult);
  try{
    if(fs.realpathSync(parent)!==parent||!fs.statSync(parent).isDirectory())return false;
    return [proof.receipt,proof.xcresult,proof.summary,proof.log].every(file=>{
      try{fs.lstatSync(file);return false;}catch(error){return error.code==='ENOENT';}
    });
  }catch{return false;}
}

export function nativeIosObservation(proof,execution){
  if(execution.exitCode===null)return execution;
  try{
    const stat=fs.lstatSync(proof.receipt);
    need(stat.isFile()&&!stat.isSymbolicLink()&&stat.size>0&&stat.size<=64*1024);
    const receipt=JSON.parse(fs.readFileSync(proof.receipt,'utf8'));
    for(const key of ['command','device','xcresult','summary','log'])need(JSON.stringify(receipt[key])===JSON.stringify(proof[key]));
    const {outcome,exitCode,reason,acquiredAt,releasedAt}=receipt;
    if(outcome==='unavailable'&&execution.exitCode===75&&unavailableReasons.has(reason))
      return {outcome,exitCode:null,evidence:`host check: ${reason}`};
    need(Number.isSafeInteger(exitCode)&&exitCode===execution.exitCode&&Date.parse(acquiredAt)<=Date.parse(releasedAt));
    if(outcome==='failed'&&exitCode!==0)return execution;
    need(outcome==='passed'&&exitCode===0&&fs.lstatSync(proof.xcresult).isDirectory()&&fs.lstatSync(proof.summary).isFile());
    return execution;
  }catch{return {outcome:'unavailable',exitCode:null,evidence:'host check: native_receipt_invalid'};}
}

export function isNativeCaseEvidence(directory,file){
  return fs.realpathSync(directory)===directory&&inside(directory,file);
}
