// cm-delivery.mjs run without --specs: the request says specsDir null and keeps its keys.
// The extension is a fixture handed in through deliveryMain's own injection points, so no
// case here depends on file ownership; nothing is delivered.
import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {deliveryMain} from './cm-delivery.mjs';

const CLI=fs.realpathSync(fileURLToPath(new URL('./cm-delivery.mjs',import.meta.url)));
const roots=[];
after(()=>{for(const root of roots)fs.rmSync(root,{recursive:true,force:true});});
const temp=()=>{const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-delivery-no-specs-')));roots.push(root);return root;};
const REQUEST_KEYS=['codeProject','feature','protocol','repositoryId','specsDir','tools','unresolvedFile','version'];

// Answers the self check, then prints the request it was given.
const ECHO=`const mode=process.argv[2];let input='';
process.stdin.on('data',chunk=>{input+=chunk;}).on('end',()=>{
  console.log(JSON.stringify(mode==='describe'?{protocol:1,name:'echo'}:{request:JSON.parse(input)}));
});
`;

function workspace(){
  const root=temp(),at=name=>path.join(root,name);
  for(const name of ['home','specs','code'])fs.mkdirSync(at(name));
  return {root,specs:at('specs'),code:at('code'),missing:at('none'),env:{...process.env,CM_WORKFLOW_HOME:at('home')}};
}
// An installed extension: found by the injected finder, started through the injected spawn.
function echoExtension(place){
  const entry=path.join(place.root,'echo.mjs'),modes=[];fs.writeFileSync(entry,ECHO);
  return {modes,extension:{env:place.env,find:()=>({state:'ok',dir:place.root,entry}),
    spawnChild:(command,args,options)=>{modes.push(args[1]);return spawn(command,args,options);}}};
}
async function call(argv,extension){
  let stdout='',stderr='';
  const code=await deliveryMain(argv,{output:{write:text=>{stdout+=text;}},error:{write:text=>{stderr+=text;}},extension});
  return {code,stdout,stderr};
}
async function requestOf(argv,place){
  const {modes,extension}=echoExtension(place),ran=await call(argv,extension);
  assert.equal(ran.code,0,ran.stderr);assert.deepEqual(modes,['describe','run']);
  const answer=JSON.parse(ran.stdout);
  assert.equal(answer.extension,'ran');assert.equal(answer.reason,null);
  return answer.result.request;
}

test('TC-015 run without --specs starts the extension with specsDir null and the same keys',async()=>{
  const place=workspace(),link=path.join(place.root,'specs-link');
  fs.symlinkSync(place.specs,link,'junction');
  const without=await requestOf(['run','--code-project',place.code],place);
  const given=await requestOf(['run','--specs',link,'--code-project',place.code],place);
  assert.equal(without.specsDir,null);
  assert.deepEqual(Object.keys(without).sort(),REQUEST_KEYS);
  assert.deepEqual(Object.keys(given).sort(),REQUEST_KEYS);
  const rest={codeProject:place.code,repositoryId:null,feature:null,unresolvedFile:null,
    tools:{manifest:[process.execPath,CLI,'manifest']},version:1,protocol:1};
  assert.deepEqual(given,{specsDir:place.specs,...rest});
  assert.deepEqual(without,{specsDir:null,...rest});
});

test('TC-015 the other options are passed on the same way without --specs',async()=>{
  const place=workspace(),open=path.join(place.root,'open.json');
  const options=['--code-project',place.code,'--repository','repo-1','--feature','1.work','--unresolved',open];
  const without=await requestOf(['run',...options],place),given=await requestOf(['run','--specs',place.specs,...options],place);
  assert.deepEqual([without.repositoryId,without.feature,without.unresolvedFile],['repo-1','1.work',open]);
  assert.deepEqual({...without,specsDir:place.specs},given);
});

test('TC-016 without an installed extension both calls answer absent and exit 0',async()=>{
  const place=workspace();
  for(const specs of [[],['--specs',place.specs]]){
    const ran=await call(['run',...specs,'--code-project',place.code],{env:place.env});
    assert.equal(ran.code,0,ran.stderr);assert.match(ran.stdout,/^[^\n]+\n$/);
    assert.equal(JSON.parse(ran.stdout).extension,'absent');
  }
});

test('TC-016 a directory that is not there is refused with its own reason and nothing is started',async()=>{
  const place=workspace(),file=path.join(place.root,'file');fs.writeFileSync(file,'');
  for(const [argv,reason] of [
    [['--specs',place.missing,'--code-project',place.code],'规格目录不存在'],
    [['--specs',file,'--code-project',place.code],'规格目录不存在'],
    [['--specs',place.specs,'--code-project',place.missing],'代码目录不存在'],
    [['--code-project',place.missing],'代码目录不存在']]){
    const {modes,extension}=echoExtension(place),ran=await call(['run',...argv],extension);
    assert.equal(ran.code,1);assert.equal(ran.stdout,'');assert.deepEqual(modes,[]);
    assert.equal(ran.stderr,`delivery_invalid_arguments: ${reason}\n`);
  }
});

test('TC-016 manifest still needs --specs, and run still needs --code-project',async()=>{
  const place=workspace();
  for(const argv of [['manifest','--code-project',place.code],['manifest','--code-project',place.code,'--json'],
    ['run'],['run','--specs',place.specs],['run','--specs','--code-project',place.code]]){
    const {modes,extension}=echoExtension(place),ran=await call(argv,extension);
    assert.equal(ran.code,1,argv.join(' '));assert.equal(ran.stdout,'');assert.deepEqual(modes,[]);
    assert.match(ran.stderr,/^用法: cm-delivery\.mjs/);
  }
});
