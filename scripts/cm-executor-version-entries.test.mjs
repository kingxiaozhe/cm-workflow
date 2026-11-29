// An install with no release marker (neither VERSION nor templates/cm-VERSION) is
// broken: every entry admission reports executor_version_unavailable with its
// reinstall hint instead of skill_path_invalid, and the hint reaches the user
// through a host and a driver. The workflow root is a copy of this tree.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';

const repo=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const temp=(t,prefix)=>{const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),prefix)));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;};
// A workflow root with this tree's runtime, scripts, skills and templates; version: null for none.
function workflowRoot(t,version){
  const root=temp(t,'cm-entries-root-');
  for(const part of ['runtime','scripts','skills','templates'])fs.cpSync(path.join(repo,part),path.join(root,part),{recursive:true,
    filter:source=>!source.endsWith('.test.mjs')&&!source.includes(`${path.sep}fixtures${path.sep}`)});
  fs.rmSync(path.join(root,'templates','cm-VERSION'),{force:true});
  if(version!==null)fs.writeFileSync(path.join(root,'VERSION'),version+'\n');
  return root;
}
const unavailable=error=>error.code==='executor_version_unavailable'&&/重新安装 CM/.test(error.reason);
const ENTRIES={fix:{defectPresent:true},refactor:{targetPresent:true,intent:'structure-only'},init:{},prd:{},idea:null,test:{}};
function admissionInput(name,root,project){
  const extra=ENTRIES[name];if(extra===null)return {skillDir:path.join(root,'skills','cm-idea')};
  return {skillDir:path.join(root,'skills',`cm-${name}`),project,...(name==='prd'?{specs:project}:{}),...extra};
}
async function admission(root,name){
  const module=await import(pathToFileURL(path.join(root,'scripts',`cm-${name}-entry.mjs`)).href);
  return Object.entries(module).find(([key])=>/^inspectCm[A-Za-z]+Admission$/.test(key))[1];
}

test('every entry admission reports a missing release marker as a broken install with the reinstall hint',async t=>{
  const broken=workflowRoot(t,null),project=temp(t,'cm-entries-project-');
  fs.writeFileSync(path.join(project,'README.md'),'Synthetic project\n');
  for(const name of Object.keys(ENTRIES)){
    const inspect=await admission(broken,name);
    assert.throws(()=>inspect(admissionInput(name,broken,project)),unavailable,`cm-${name}`);
  }
  // With a marker the same admissions get past the layout check (a later, unrelated result is fine).
  const sound=workflowRoot(t,'0.22.0');
  for(const name of Object.keys(ENTRIES)){
    const inspect=await admission(sound,name);
    try{inspect(admissionInput(name,sound,project));}
    catch(error){assert.ok(!['executor_version_unavailable','skill_path_invalid'].includes(error.code),`cm-${name}: ${error.code}`);}
  }
});

test('a host and a driver show the reinstall hint, not a bare skill path error',{timeout:120000},async t=>{
  const broken=workflowRoot(t,null),base=temp(t,'cm-entries-run-'),project=path.join(base,'project');
  fs.mkdirSync(project);fs.writeFileSync(path.join(project,'README.md'),'Synthetic project\n');
  const host=spawnSync(process.execPath,[path.join(broken,'scripts/cm-idea-host.mjs'),'serve','--skill-dir',path.join(broken,'skills/cm-idea')],
    {encoding:'utf8',input:'',timeout:60000});
  assert.equal(host.status,1,host.stderr);
  const {error}=JSON.parse(host.stderr.trim().split('\n').at(-1));
  assert.equal(error.code,'executor_version_unavailable');assert.match(error.reason,/重新安装 CM/);
  const config={skillDir:path.join(broken,'skills/cm-test'),project,runtime:'codex',arguments:{logic:true},sources:[],commands:[],
    environment:{scope:'local',kind:'web',carrier:'browser',target:'fixture-local-ui'},logHome:path.join(base,'logs')};
  fs.writeFileSync(path.join(base,'config.json'),JSON.stringify(config));
  fs.writeFileSync(path.join(base,'plan.json'),JSON.stringify({config:'config.json',answers:'answers'}));
  const drive=spawnSync(process.execPath,[path.join(broken,'scripts/cm-test-drive.mjs'),'--plan',path.join(base,'plan.json'),'start'],
    {encoding:'utf8',timeout:60000});
  assert.equal(drive.status,2,drive.stderr);
  assert.match(drive.stderr,/宿主配置准入失败: executor_version_unavailable: CM 安装缺少或损坏版本文件/);
});

const CLI_ARGS={fix:['--defect-present'],refactor:['--target-present','--intent','structure-only'],init:[],prd:['__specs__'],idea:null,test:[]};
test('each entry run from the command line shows the reinstall hint next to its reason code',{timeout:120000},t=>{
  const broken=workflowRoot(t,null),project=temp(t,'cm-entries-project-');
  fs.writeFileSync(path.join(project,'README.md'),'Synthetic project\n');
  for(const [name,extra] of Object.entries(CLI_ARGS)){
    const args=['--skill-dir',path.join(broken,'skills',`cm-${name}`)];
    if(extra!==null)args.push('--project',project,...extra.flatMap(arg=>arg==='__specs__'?['--specs',project]:[arg]));
    const run=spawnSync(process.execPath,[path.join(broken,'scripts',`cm-${name}-entry.mjs`),...args],{encoding:'utf8',timeout:60000});
    assert.equal(run.status,2,`cm-${name}: ${run.stderr}`);
    const line=JSON.parse(run.stderr.trim().split('\n').at(-1));
    assert.equal(line.reason,'executor_version_unavailable',`cm-${name}`);
    assert.match(line.detail??'',/重新安装 CM/,`cm-${name}`);
  }
});

test('driver error lines append text reasons only, never a structured one',async()=>{
  const {errorLine}=await import('../runtime/js/cm-ai/drive-core.mjs');
  const {tagDiagnosticReason}=await import('../runtime/js/cm-ai/diagnostic-reason.mjs');
  const text=tagDiagnosticReason(Object.assign(Error('x'),{code:'run_created_by_newer_executor'}),'请升级 CM');
  assert.equal(errorLine(text),'run_created_by_newer_executor: 请升级 CM');
  const structured=tagDiagnosticReason(Object.assign(Error('x'),{code:'prd_review_timestamp_invalid'}),{field:'at',expected:'ISO'});
  assert.equal(errorLine(structured),'prd_review_timestamp_invalid');
  assert.equal(errorLine(Object.assign(Error('x'),{code:'plain',reason:'not tagged'})),'plain');
});
