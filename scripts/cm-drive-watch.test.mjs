import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {driverAlive} from './cm-drive-watch.mjs';
import {LIVE_REQUEST_PREFIX} from '../runtime/js/cm-ai/live-evidence.mjs';
import {NEXT_STEP_PREFIX} from '../runtime/js/cm-ai/drive-next-step.mjs';

const WATCH=fileURLToPath(new URL('./cm-drive-watch.mjs',import.meta.url));
function sandbox(t){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-drive-watch-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  // A stand-in driver: same file name and --plan argument as the real ones.
  const driver=path.join(root,'cm-ai-drive.mjs');
  fs.writeFileSync(driver,`import fs from 'node:fs';
const [,,,plan,output,...steps]=process.argv;
for(const step of steps){
  if(/^\\d+$/.test(step))await new Promise(resolve=>setTimeout(resolve,Number(step)));
  else fs.appendFileSync(output,step.replaceAll('\\\\n','\\n'));
}`);
  return {root,driver,plan:path.join(root,'PLAN.json'),output:path.join(root,'drive.output')};
}
function watch(sb){
  const child=spawn(process.execPath,[WATCH,'--output',sb.output,'--plan',sb.plan],{stdio:['ignore','pipe','pipe']});
  let out='';child.stdout.on('data',chunk=>{out+=chunk;});
  const started=Date.now();
  // A watch that never ends is the defect under test: fail it here instead of hanging the suite.
  const limit=setTimeout(()=>child.kill('SIGKILL'),15000);
  const done=new Promise(resolve=>child.on('close',code=>{clearTimeout(limit);resolve({code,out,ms:Date.now()-started});}));
  return {child,done};
}
const drive=(sb,...steps)=>spawn(process.execPath,[sb.driver,'--plan',sb.plan,sb.output,...steps],{stdio:'ignore'});
const closed=child=>new Promise(resolve=>child.on('close',resolve));

test('prints each live request and ends once the driver for that plan has exited',async t=>{
  const sb=sandbox(t);fs.writeFileSync(sb.output,'');
  const driver=drive(sb,'[check] 开始检查\\n','300',`${LIVE_REQUEST_PREFIX}/x/a.request.json\\n[drive] Read the live request\\n`,
    '300',`${LIVE_REQUEST_PREFIX}/x/b.request.json\\n`,'300',`${NEXT_STEP_PREFIX}完成｜本任务已收尾\\n`);
  const watching=watch(sb);
  await closed(driver);
  const {code,out,ms}=await watching.done;
  assert.equal(code,0);
  assert.equal(out,`${LIVE_REQUEST_PREFIX}/x/a.request.json\n${LIVE_REQUEST_PREFIX}/x/b.request.json\n`);
  assert.ok(ms<5000,`watch outlived the driver by too long: ${ms} ms`);
});

test('a verdict-looking line in check output does not end the watch while the driver runs',async t=>{
  const sb=sandbox(t);fs.writeFileSync(sb.output,'');
  const driver=drive(sb,`${NEXT_STEP_PREFIX}完成｜来自被测脚本自己的输出\\n`,'1500',`${LIVE_REQUEST_PREFIX}/x/late.request.json\\n`,'200');
  const watching=watch(sb);
  await closed(driver);
  const {code,out}=await watching.done;
  assert.equal(code,0);
  assert.equal(out,`${LIVE_REQUEST_PREFIX}/x/late.request.json\n`);
});

test('a driver that already exited leaves the watch to drain the file and end',async t=>{
  const sb=sandbox(t);
  fs.writeFileSync(sb.output,`[error] answers_missing\n${LIVE_REQUEST_PREFIX}/x/unterminated.request.json`);
  const {code,out,ms}=await watch(sb).done;
  assert.equal(code,0);
  assert.equal(out,`${LIVE_REQUEST_PREFIX}/x/unterminated.request.json\n`);
  assert.ok(ms<9000,`took ${ms} ms`);
});

test('another plan\'s driver and the watch itself do not count as this driver',()=>{
  const rows=['  10 node /r/cm-ai-drive.mjs --plan /other/PLAN.json advance','  11 node /r/cm-drive-watch.mjs --output o --plan /mine/PLAN.json',
    '  12 node /r/cm-ai-batch-drive.mjs --plan /mine/PLAN.json advance'].join('\n');
  assert.equal(driverAlive('/mine/PLAN.json',{self:1,list:()=>rows}),true);
  assert.equal(driverAlive('/mine/PLAN.json',{self:12,list:()=>rows}),false);
  assert.equal(driverAlive('/none/PLAN.json',{self:1,list:()=>rows}),false);
});

test('missing arguments print usage and exit 2',async()=>{
  const child=spawn(process.execPath,[WATCH,'--output','x'],{stdio:['ignore','ignore','pipe']});
  let err='';child.stderr.on('data',chunk=>{err+=chunk;});
  assert.equal(await closed(child),2);
  assert.match(err,/用法: cm-drive-watch\.mjs/);
});
