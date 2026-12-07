import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {captureReviewBaseline,compareReviewBaseline,compareReviewInventoryToBaseline,createReviewPackage,leanReviewPackage,readReviewBaseline,readReviewPackage,verifyReviewPackage} from '../runtime/js/cm-ai/review-package.mjs';
import {digest} from '../runtime/js/cm-ai/contracts.mjs';
import {buildReviewPrompt,reviewInputFit} from '../runtime/js/cm-ai/codex-review-adapter.mjs';

const identity={repositoryId:'fixture',runId:'inventory',taskId:'T-001',attempt:1};
const checks=[{id:'fixture',command:['node','fixture.mjs'],outcome:'passed',exitCode:0,evidence:'synthetic check'}];
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const capture=(root,extra={})=>captureReviewBaseline({root,identity,scope:['code.js'],requirements:['requirements.md'],...extra});
const write=(root,name,body)=>fs.writeFileSync(path.join(root,name),body);
function fixture(fn){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-inventory-')));
  try{write(root,'code.js','before');write(root,'requirements.md','fixture');return fn(root);}
  finally{fs.rmSync(root,{recursive:true,force:true});}
}

test('Git ignored SwiftPM and DerivedData trees and fixed IDE junk stay outside every snapshot',()=>fixture(root=>{
  assert.equal(spawnSync('git',['init','-q',root]).status,0);
  write(root,'.gitignore','custom-cache/\n');
  fs.mkdirSync(path.join(root,'.build'),{recursive:true});
  fs.symlinkSync('missing',path.join(root,'.build','linked'));
  fs.mkdirSync(path.join(root,'custom-cache'));fs.symlinkSync('missing',path.join(root,'custom-cache','linked'));
  fs.mkdirSync(path.join(root,'DerivedData','Build'),{recursive:true});
  for(let i=0;i<10005;i++)write(root,`DerivedData/Build/${i}`,'');
  fs.mkdirSync(path.join(root,'App.xcodeproj','xcuserdata'),{recursive:true});
  write(root,'App.xcodeproj/xcuserdata/UserInterfaceState.xcuserstate','old');
  write(root,'.DS_Store','old');write(root,'._asset','old');write(root,'Thumbs.db','old');
  const baseline=capture(root);write(root,'code.js','after');
  const pkg=createReviewPackage({root,baseline,checks});
  write(root,'.DS_Store','new');write(root,'App.xcodeproj/xcuserdata/UserInterfaceState.xcuserstate','new');
  assert.equal(verifyReviewPackage({root,baseline,checks,reviewPackage:pkg,expectedDigest:pkg.packageDigest}).outcome,'matched');
  assert(!baseline.files.some(file=>/DerivedData|xcuserdata|custom-cache|\.build|DS_Store/.test(file.path)));
}));

test('a parent worktree ignore rule can change while review retains the baseline decision',()=>fixture(repo=>{
  assert.equal(spawnSync('git',['init','-q',repo]).status,0);
  const app=path.join(repo,'app');fs.mkdirSync(app);
  write(app,'code.js','before');write(app,'requirements.md','fixture');
  write(repo,'.gitignore','app/generated/\n');
  const baseline=capture(app);write(app,'code.js','after');
  const pkg=createReviewPackage({root:app,baseline,checks});
  write(repo,'.gitignore','app/generated/\napp/other-generated/\n');
  fs.mkdirSync(path.join(app,'other-generated'));write(app,'other-generated/check.log','generated');
  assert.equal(verifyReviewPackage({root:app,baseline,checks,reviewPackage:pkg,expectedDigest:pkg.packageDigest}).outcome,'matched');
}));

test('an ignored same-root specs directory is still reached as a protected boundary',()=>fixture(root=>{
  assert.equal(spawnSync('git',['init','-q',root]).status,0);
  write(root,'.gitignore','generated/\n');
  const specsRoot=path.join(root,'generated','specs');fs.mkdirSync(specsRoot,{recursive:true});
  write(specsRoot,'tasks.md','- [ ] T-001: fixture\n');
  const baseline=capture(root,{specsRoot});
  assert.equal(baseline.specsPath,'generated/specs');
  assert(!baseline.files.some(file=>file.path.startsWith('generated/specs/')));
}));

test('a gitignored approved scope and AGENTS.md remain checked',()=>fixture(root=>{
  assert.equal(spawnSync('git',['init','-q',root]).status,0);
  write(root,'.gitignore','code.js\nAGENTS.md\n');write(root,'AGENTS.md','rules');
  const baseline=capture(root);assert(baseline.files.some(file=>file.path==='AGENTS.md'));
  write(root,'code.js','after');const pkg=createReviewPackage({root,baseline,checks});
  write(root,'AGENTS.md','changed');
  assert.throws(()=>verifyReviewPackage({root,baseline,checks,reviewPackage:pkg,expectedDigest:pkg.packageDigest}),
    error=>error.code==='out_of_scope'&&error.message.includes('AGENTS.md'));
}));

test('a selected file and AGENTS inside a Git-ignored directory remain checked without reading siblings',()=>fixture(root=>{
  assert.equal(spawnSync('git',['init','-q',root]).status,0);
  write(root,'.gitignore','custom-cache/\n');
  fs.mkdirSync(path.join(root,'custom-cache'));
  write(root,'custom-cache/selected.swift','before');write(root,'custom-cache/AGENTS.md','rules');
  fs.symlinkSync('missing',path.join(root,'custom-cache','linked'));
  const baseline=capture(root,{scope:['custom-cache/selected.swift']});
  assert(baseline.files.some(file=>file.path==='custom-cache/AGENTS.md'));
  write(root,'custom-cache/selected.swift','after');
  const pkg=createReviewPackage({root,baseline,checks});
  write(root,'custom-cache/AGENTS.md','changed');
  assert.throws(()=>verifyReviewPackage({root,baseline,checks,reviewPackage:pkg,expectedDigest:pkg.packageDigest}),
    error=>error.code==='out_of_scope'&&error.message.includes('custom-cache/AGENTS.md'));
}));

test('a nested AGENTS file inside built-in ignored output remains checked',()=>fixture(root=>{
  fs.mkdirSync(path.join(root,'.build','subdir'),{recursive:true});
  write(root,'.build/subdir/AGENTS.md','rules');fs.symlinkSync('missing',path.join(root,'.build','linked'));
  const baseline=capture(root);assert(baseline.files.some(file=>file.path==='.build/subdir/AGENTS.md'));
  write(root,'code.js','after');const pkg=createReviewPackage({root,baseline,checks});
  write(root,'.build/subdir/AGENTS.md','changed');
  assert.throws(()=>verifyReviewPackage({root,baseline,checks,reviewPackage:pkg,expectedDigest:pkg.packageDigest}),
    error=>error.code==='out_of_scope'&&error.message.includes('.build/subdir/AGENTS.md'));
}));

test('Git-active built-in junk still retains nested AGENTS instructions',()=>fixture(root=>{
  assert.equal(spawnSync('git',['init','-q',root]).status,0);
  fs.mkdirSync(path.join(root,'.build','nested'),{recursive:true});
  write(root,'.build/nested/AGENTS.md','rules');fs.symlinkSync('missing',path.join(root,'.build','linked'));
  const baseline=capture(root);assert(baseline.files.some(file=>file.path==='.build/nested/AGENTS.md'));
  write(root,'code.js','after');const pkg=createReviewPackage({root,baseline,checks});
  write(root,'.build/nested/AGENTS.md','changed');
  assert.throws(()=>verifyReviewPackage({root,baseline,checks,reviewPackage:pkg,expectedDigest:pkg.packageDigest}),
    error=>error.code==='out_of_scope'&&error.message.includes('.build/nested/AGENTS.md'));
}));

test('snapshot failures and package mismatch identify the affected paths',()=>fixture(root=>{
  fs.symlinkSync('missing',path.join(root,'linked'));
  assert.throws(()=>capture(root),error=>error.code==='unsupported_file'&&error.message.includes('linked'));
  fs.unlinkSync(path.join(root,'linked'));
  const baseline=capture(root);write(root,'code.js','after');const pkg=createReviewPackage({root,baseline,checks});
  write(root,'stray.txt','x');
  assert.throws(()=>verifyReviewPackage({root,baseline,checks,reviewPackage:pkg,expectedDigest:pkg.packageDigest}),
    error=>error.message.includes('stray.txt'));
}));

test('an out-of-scope .gitignore edit is a content violation, not policy drift',()=>fixture(root=>{
  assert.equal(spawnSync('git',['init','-q',root]).status,0);
  write(root,'.gitignore','cache/\n');fs.mkdirSync(path.join(root,'cache'));write(root,'cache/temp','ignored');
  const baseline=capture(root);write(root,'code.js','after');
  write(root,'.gitignore','different/\n');
  assert.throws(()=>createReviewPackage({root,baseline,checks}),
    error=>error.code==='out_of_scope'&&error.message.includes('.gitignore'));
}));

test('an ignored out-of-scope .gitignore may change without altering saved decisions',()=>fixture(root=>{
  assert.equal(spawnSync('git',['init','-q',root]).status,0);
  write(root,'.gitignore','.gitignore\ncache/\n');fs.mkdirSync(path.join(root,'cache'));write(root,'cache/temp','ignored');
  const baseline=capture(root);write(root,'code.js','after');
  write(root,'.gitignore','.gitignore\nother/\n');
  const pkg=createReviewPackage({root,baseline,checks});
  assert.equal(verifyReviewPackage({root,baseline,checks,reviewPackage:pkg,expectedDigest:pkg.packageDigest}).outcome,'matched');
}));

test('core.excludesFile value and bytes are recorded while later rule edits use the union',()=>fixture(root=>{
  assert.equal(spawnSync('git',['init','-q',root]).status,0);
  const exclude=path.join(root,'.git','info','extra-excludes');write(root,'.git/info/extra-excludes','cache/\n');
  assert.equal(spawnSync('git',['-C',root,'config','core.excludesFile',exclude]).status,0);
  fs.mkdirSync(path.join(root,'cache'));write(root,'cache/temp','ignored');
  const baseline=capture(root);write(root,'code.js','after');
  assert.equal(baseline.ignorePolicy.coreExcludesFile.valueDigest,sha(exclude));
  assert.equal(baseline.ignorePolicy.coreExcludesFile.sha256,sha('cache/\n'));
  write(root,'.git/info/extra-excludes','other/\n');
  const pkg=createReviewPackage({root,baseline,checks});
  assert.equal(verifyReviewPackage({root,baseline,checks,reviewPackage:pkg,expectedDigest:pkg.packageDigest}).outcome,'matched');
}));

test('effective worktree core.excludesFile is recorded instead of the local fallback',()=>fixture(root=>{
  assert.equal(spawnSync('git',['init','-q',root]).status,0);
  const local=path.join(root,'.git','info','local-excludes');
  const worktree=path.join(root,'.git','info','worktree-excludes');
  write(root,'.git/info/local-excludes','local/\n');
  write(root,'.git/info/worktree-excludes','cache/\n');
  assert.equal(spawnSync('git',['-C',root,'config','core.excludesFile',local]).status,0);
  assert.equal(spawnSync('git',['-C',root,'config','extensions.worktreeConfig','true']).status,0);
  assert.equal(spawnSync('git',['-C',root,'config','--worktree','core.excludesFile',worktree]).status,0);
  fs.mkdirSync(path.join(root,'cache'));write(root,'cache/generated','ignored');
  const baseline=capture(root);
  assert.equal(baseline.ignorePolicy.coreExcludesFile.valueDigest,sha(worktree));
  assert.equal(baseline.ignorePolicy.coreExcludesFile.sha256,sha('cache/\n'));
  assert(baseline.ignorePolicy.ignoredDirectories.includes('cache'));
}));

test('Git info/exclude edits preserve baseline ignored paths',()=>fixture(root=>{
  assert.equal(spawnSync('git',['init','-q',root]).status,0);
  const exclude=path.join(root,'.git','info','exclude');
  write(root,'.git/info/exclude','cache/\n');fs.mkdirSync(path.join(root,'cache'));write(root,'cache/temp','ignored');
  const baseline=capture(root);write(root,'code.js','after');
  write(root,'.git/info/exclude','other/\n');
  const pkg=createReviewPackage({root,baseline,checks});
  assert.equal(verifyReviewPackage({root,baseline,checks,reviewPackage:pkg,expectedDigest:pkg.packageDigest}).outcome,'matched');
}));

test('unrelated local Git config changes do not affect review identity',()=>fixture(root=>{
  assert.equal(spawnSync('git',['init','-q',root]).status,0);
  const baseline=capture(root);write(root,'code.js','after');
  assert.equal(spawnSync('git',['-C',root,'config','user.name','Reviewer']).status,0);
  assert.equal(spawnSync('git',['-C',root,'remote','add','origin','https://example.invalid/repo.git']).status,0);
  const pkg=createReviewPackage({root,baseline,checks});
  assert.equal(verifyReviewPackage({root,baseline,checks,reviewPackage:pkg,expectedDigest:pkg.packageDigest}).outcome,'matched');
}));

test('saved and current ignored directories form a two-sided union for package and verification',()=>fixture(root=>{
  assert.equal(spawnSync('git',['init','-q',root]).status,0);
  write(root,'.gitignore','old/\n');
  fs.mkdirSync(path.join(root,'old'));write(root,'old/generated','before');
  fs.mkdirSync(path.join(root,'new'));write(root,'new/authored','before');
  const baseline=capture(root,{scope:['.gitignore','code.js']});
  assert(baseline.ignorePolicy.ignoredDirectories.includes('old'));
  assert(baseline.files.some(file=>file.path==='new/authored'));
  write(root,'code.js','after');write(root,'.gitignore','new/\n');
  write(root,'old/generated','after');write(root,'new/authored','after');
  const pkg=createReviewPackage({root,baseline,checks});
  assert.deepEqual(pkg.changes.map(change=>change.path),['.gitignore','code.js']);
  assert.deepEqual(compareReviewInventoryToBaseline(root,baseline).map(change=>change.path),['.gitignore','code.js']);
  assert.equal(verifyReviewPackage({root,baseline,checks,reviewPackage:pkg,expectedDigest:pkg.packageDigest}).outcome,'matched');
  write(root,'old/generated','later');write(root,'new/authored','later');
  assert.equal(verifyReviewPackage({root,baseline,checks,reviewPackage:pkg,expectedDigest:pkg.packageDigest}).outcome,'matched');
  write(root,'requirements.md','real change');
  assert.throws(()=>verifyReviewPackage({root,baseline,checks,reviewPackage:pkg,expectedDigest:pkg.packageDigest}),
    error=>error.code==='out_of_scope'&&error.message.includes('requirements.md'));
}));

test('ready-state baseline comparison applies old and current ignore decisions to both inventories',()=>fixture(root=>{
  assert.equal(spawnSync('git',['init','-q',root]).status,0);
  write(root,'.git/info/exclude','old/\n');
  fs.mkdirSync(path.join(root,'old'));write(root,'old/generated','before');
  fs.mkdirSync(path.join(root,'new'));write(root,'new/authored','before');
  const baseline=capture(root);
  write(root,'.git/info/exclude','new/\n');
  write(root,'old/generated','after');write(root,'new/authored','after');
  const recaptured=capture(root);
  assert.equal(compareReviewBaseline(recaptured,baseline),true);
  assert.throws(()=>compareReviewBaseline({...recaptured,rootDigest:'0'.repeat(64)},baseline),
    error=>error.code==='package_mismatch'&&error.message.includes('baseline metadata'));
  write(root,'requirements.md','real change');
  assert.throws(()=>compareReviewBaseline(capture(root),baseline),
    error=>error.code==='package_mismatch'&&error.message.includes('requirements.md'));
}));

test('a newly created scoped .gitignore is reviewed and its generated directory is excluded',()=>fixture(root=>{
  assert.equal(spawnSync('git',['init','-q',root]).status,0);
  const baseline=capture(root,{scope:['.gitignore','code.js']});
  assert(!baseline.files.some(file=>file.path==='.gitignore'));
  write(root,'.gitignore','build/\n');fs.mkdirSync(path.join(root,'build'));
  write(root,'build/check.log','generated');write(root,'code.js','after');
  const pkg=createReviewPackage({root,baseline,checks});
  assert.deepEqual(pkg.changes.map(change=>change.path),['.gitignore','code.js']);
  assert.equal(verifyReviewPackage({root,baseline,checks,reviewPackage:pkg,expectedDigest:pkg.packageDigest}).outcome,'matched');
}));

test('git init after baseline does not turn repository metadata into review content',()=>fixture(root=>{
  const baseline=capture(root);assert.equal(baseline.ignorePolicy.mode,'builtin');
  assert.equal(spawnSync('git',['init','-q',root]).status,0);
  write(root,'.git/info/exclude','build/\n');fs.mkdirSync(path.join(root,'build'));
  write(root,'build/check.log','generated');write(root,'code.js','after');
  const pkg=createReviewPackage({root,baseline,checks});
  assert.deepEqual(pkg.changes.map(change=>change.path),['code.js']);
  assert.equal(verifyReviewPackage({root,baseline,checks,reviewPackage:pkg,expectedDigest:pkg.packageDigest}).outcome,'matched');
}));

test('an oversized Git ignored set records built-in fallback and stays replayable',()=>fixture(root=>{
  assert.equal(spawnSync('git',['init','-q',root]).status,0);
  write(root,'.git/info/exclude','*.xcuserstate\n');
  write(root,'authored.txt','before');
  for(let i=0;i<10001;i++)write(root,`state-${i}.xcuserstate`,'generated');
  const baseline=capture(root);
  assert.equal(baseline.ignorePolicy.mode,'builtin_limit');
  assert.deepEqual(baseline.ignorePolicy.ignoredPaths,[]);
  for(let i=0;i<10001;i++)fs.unlinkSync(path.join(root,`state-${i}.xcuserstate`));
  write(root,'.git/info/exclude','authored.txt\n');
  write(root,'code.js','after');
  write(root,'authored.txt','changed');
  assert.throws(()=>createReviewPackage({root,baseline,checks}),
    error=>error.code==='out_of_scope'&&error.message.includes('authored.txt'));
  write(root,'authored.txt','before');
  const pkg=createReviewPackage({root,baseline,checks});
  assert.equal(verifyReviewPackage({root,baseline,checks,reviewPackage:pkg,expectedDigest:pkg.packageDigest}).outcome,'matched');
}));

test('missing Git uses only built-in junk rules and still rejects unsupported ignored paths',()=>fixture(root=>{
  assert.equal(spawnSync('git',['init','-q',root]).status,0);
  write(root,'.gitignore','custom-cache/\n');
  fs.mkdirSync(path.join(root,'.build'));fs.symlinkSync('missing',path.join(root,'.build','linked'));
  fs.mkdirSync(path.join(root,'custom-cache'));fs.symlinkSync('missing',path.join(root,'custom-cache','linked'));
  const saved=process.env.PATH;
  try{process.env.PATH='';assert.throws(()=>capture(root),
    error=>error.code==='unsupported_file'&&error.message.includes('custom-cache/linked'));}
  finally{process.env.PATH=saved;}
}));

test('large inventory retains hashes, emits only selected bodies, and verifies the review package',()=>fixture(root=>{
  for(let i=0;i<510;i++)write(root,`asset-${i}`,Buffer.alloc(4096,i%256));
  const media=Buffer.alloc(2*1024*1024+1,17);write(root,'media.bin',media);write(root,'AGENTS.md','fixture instructions');
  const baseline=capture(root);
  assert.equal(baseline.version,2);assert.equal(baseline.files.length,514);
  assert.deepEqual(baseline.files.filter(f=>Object.hasOwn(f,'contentBase64')).map(f=>f.path),['AGENTS.md','code.js','requirements.md']);
  assert.equal(baseline.files.find(f=>f.path==='media.bin').sha256,sha(media));
  assert(Buffer.byteLength(JSON.stringify(baseline))<150000);
  assert.deepEqual(readReviewBaseline(JSON.parse(JSON.stringify(baseline))),baseline);
  write(root,'code.js','after');
  const reviewPackage=createReviewPackage({root,baseline,checks});
  assert.equal(reviewPackage.version,1);
  assert.equal(Buffer.from(reviewPackage.changes[0].before.contentBase64,'base64').toString(),'before');
  assert.deepEqual(readReviewPackage(reviewPackage),reviewPackage);
  assert.equal(verifyReviewPackage({root,baseline,checks,reviewPackage,expectedDigest:reviewPackage.packageDigest}).outcome,'matched');
}));

for(const mode of ['same-size edit','add','delete','rename','chmod','symlink','hardlink'])
  test(`digest-only out-of-scope file rejects ${mode}`,()=>fixture(root=>{
    write(root,'asset.bin',Buffer.alloc(1024*1024+1,7));const baseline=capture(root);write(root,'code.js','after');
    const target=path.join(root,'asset.bin');
    if(mode==='same-size edit'){const fd=fs.openSync(target,'r+');try{fs.writeSync(fd,Buffer.from([8]),0,1,65537);}finally{fs.closeSync(fd);}}
    if(mode==='add')write(root,'new.bin','extra');
    if(mode==='delete')fs.unlinkSync(target);
    if(mode==='rename')fs.renameSync(target,path.join(root,'renamed.bin'));
    if(mode==='chmod')fs.chmodSync(target,0o700);
    if(mode==='symlink'){fs.unlinkSync(target);fs.symlinkSync('code.js',target);}
    if(mode==='hardlink')fs.linkSync(target,path.join(root,'linked.bin'));
    assert.throws(()=>createReviewPackage({root,baseline,checks}),{code:['symlink','hardlink'].includes(mode)?'unsupported_file':'out_of_scope'});
  }));

for(const mutation of ['truncate','grow','replace'])test(`streamed file ${mutation} fails and closes its descriptor`,t=>fixture(root=>{
  const target=path.join(root,'asset.bin');write(root,'asset.bin',Buffer.alloc(1024*1024+1));
  const originalRead=fs.readSync,originalOpen=fs.openSync,originalClose=fs.closeSync;
  let targetFd,changed=false,closed=false,maxRead=0;
  t.mock.method(fs,'openSync',(...args)=>{const fd=originalOpen(...args);if(args[0]===target)targetFd=fd;return fd;});
  t.mock.method(fs,'readSync',(...args)=>{
    const n=originalRead(...args);
    if(args[0]===targetFd){
      maxRead=Math.max(maxRead,args[3]);
      if(!changed){changed=true;
        if(mutation==='truncate')fs.truncateSync(target,1);
        if(mutation==='grow')fs.appendFileSync(target,'extra');
        if(mutation==='replace'){fs.renameSync(target,target+'.old');write(root,'asset.bin',Buffer.alloc(1024*1024+1));}
      }
    }
    return n;
  });
  t.mock.method(fs,'closeSync',fd=>{if(fd===targetFd)closed=true;return originalClose(fd);});
  assert.throws(()=>capture(root),{code:'snapshot_changed'});assert(changed&&closed);assert(maxRead<=64*1024);
}));

test('oversized inventory fails before reading the file, while selected material retains its smaller cap',t=>fixture(root=>{
  const target=path.join(root,'asset.bin');write(root,'asset.bin','');fs.truncateSync(target,1024*1024*1024+1);
  const original=fs.openSync;let opened=false;
  t.mock.method(fs,'openSync',(...args)=>{if(args[0]===target)opened=true;return original(...args);});
  assert.throws(()=>capture(root),{code:'limit_exceeded'});assert.equal(opened,false);
  fs.unlinkSync(target);write(root,'code.js',Buffer.alloc(1024*1024+1));
  assert.throws(()=>capture(root),{code:'limit_exceeded'});
}));

test('inventory count is bounded without silently omitting the last file',()=>fixture(root=>{
  for(let i=0;i<9998;i++)write(root,`empty-${String(i).padStart(5,'0')}`,'');
  const baseline=capture(root);assert.equal(baseline.files.length,10000);readReviewBaseline(baseline);
  write(root,'one-more','');assert.throws(()=>capture(root),{code:'limit_exceeded'});
}));

test('offline sparse baseline rejects missing required bodies, extra bodies, aliases, and malformed metadata',()=>fixture(root=>{
  write(root,'asset.bin','outside');const original=capture(root);
  for(const mutate of [
    b=>{delete b.files.find(f=>f.path==='code.js').contentBase64;},
    b=>{b.files.find(f=>f.path==='asset.bin').contentBase64=Buffer.from('outside').toString('base64');},
    b=>{b.files[0].size=-1;},b=>{b.files[0].sha256='bad';},
    b=>{b.files.push({...b.files[0],path:'ASSET.bin'});},
  ]){
    const b=structuredClone(original);mutate(b);const {baselineDigest,...data}=b;
    assert.throws(()=>readReviewBaseline({...data,baselineDigest:digest(data)}),{code:'invalid_baseline'});
  }
}));

test('legacy baseline preserves full records and package digests across offline restoration',()=>fixture(root=>{
  write(root,'outside.txt','legacy body');const baseline=capture(root,{version:1});
  assert(baseline.files.every(f=>Object.hasOwn(f,'contentBase64')));
  assert.deepEqual(capture(root,{version:1}),readReviewBaseline(baseline));
  write(root,'code.js','after');const reviewPackage=createReviewPackage({root,baseline,checks});
  assert.equal(verifyReviewPackage({root,baseline:readReviewBaseline(JSON.parse(JSON.stringify(baseline))),checks,
    reviewPackage,expectedDigest:reviewPackage.packageDigest}).outcome,'matched');
  write(root,'outside.txt','changed');assert.throws(()=>createReviewPackage({root,baseline,checks}),{code:'out_of_scope'});
}));

test('unchanged scope lists only existing unchanged files by hash, including Learning instructions',()=>fixture(root=>{
  write(root,'AGENTS.md','fixture instructions');write(root,'removed.js','remove');write(root,'mode.js','mode');
  const baseline=capture(root,{scope:['code.js','AGENTS.md','requirements.md','new.js','absent.js','removed.js','mode.js']});
  write(root,'code.js','after');write(root,'new.js','new');fs.unlinkSync(path.join(root,'removed.js'));
  fs.chmodSync(path.join(root,'mode.js'),0o700);
  const pkg=createReviewPackage({root,baseline,checks});
  assert.deepEqual(pkg.unchangedScope,[{path:'AGENTS.md',sha256:sha('fixture instructions')},
    {path:'requirements.md',sha256:sha('fixture')}]);
  assert.deepEqual(pkg.changes.map(c=>c.path),['code.js','mode.js','new.js','removed.js']);
  assert.deepEqual(readReviewPackage(pkg),pkg);
  assert.equal(verifyReviewPackage({root,baseline,checks,reviewPackage:pkg,expectedDigest:pkg.packageDigest}).outcome,'matched');
  const changed=structuredClone(pkg);changed.unchangedScope[0].sha256=sha('forged');
  assert.throws(()=>readReviewPackage(changed),{code:'invalid_package'});
  const {packageDigest,...body}=changed,resealed={...body,packageDigest:digest(body)};
  assert.throws(()=>verifyReviewPackage({root,baseline,checks,reviewPackage:resealed,expectedDigest:resealed.packageDigest}),{code:'package_mismatch'});
  write(root,'AGENTS.md','drift');
  assert.throws(()=>verifyReviewPackage({root,baseline,checks,reviewPackage:pkg,expectedDigest:pkg.packageDigest}),{code:'package_mismatch'});
}));

test('unchanged scope rejects invalid hashes, paths, duplicate aliases, changed paths, bodies and inconsistent material',()=>fixture(root=>{
  write(root,'AGENTS.md','fixture instructions');
  const baseline=capture(root,{scope:['code.js','AGENTS.md','requirements.md']});write(root,'code.js','after');
  const pkg=createReviewPackage({root,baseline,checks});
  for(const mutate of [
    p=>{p.unchangedScope=null;},p=>{p.unchangedScope[0].sha256='bad';},
    p=>{p.unchangedScope[0].path='../AGENTS.md';},p=>{p.unchangedScope[0].path='outside.md';},
    p=>{p.unchangedScope[0].path='code.js';},p=>{p.unchangedScope.push(p.unchangedScope[0]);},
    p=>{p.unchangedScope.push({...p.unchangedScope[0],path:'agents.md'});},
    p=>{p.unchangedScope.reverse();},p=>{p.unchangedScope[0].contentBase64='';},
    p=>{p.unchangedScope[1].sha256=sha('forged requirement');},
  ]){
    const changed=structuredClone(pkg);mutate(changed);const {packageDigest,...body}=changed;
    assert.throws(()=>readReviewPackage({...body,packageDigest:digest(body)}),{code:'invalid_package'});
  }
}));

for(const version of [1,2])test(`legacy package without unchangedScope retains digest and live verification with baseline v${version}`,()=>fixture(root=>{
  write(root,'AGENTS.md','fixture instructions');
  const baseline=capture(root,{version,scope:['code.js','AGENTS.md']});write(root,'code.js','after');
  const current=createReviewPackage({root,baseline,checks});
  // Exact historical v1 shape, as persisted before unchangedScope was introduced.
  const {unchangedScope,packageDigest,...body}=current;
  const legacy={...body,packageDigest:digest(body)},serialized=JSON.stringify(legacy);
  assert.notEqual(current.packageDigest,legacy.packageDigest);
  assert.equal(JSON.stringify(readReviewPackage(JSON.parse(serialized))),serialized);
  assert.equal(verifyReviewPackage({root,baseline,checks,reviewPackage:legacy,expectedDigest:legacy.packageDigest}).outcome,'matched');
  assert.equal(JSON.stringify(legacy),serialized);
  write(root,'AGENTS.md','drift');
  assert.throws(()=>verifyReviewPackage({root,baseline,checks,reviewPackage:legacy,expectedDigest:legacy.packageDigest}),{code:'package_mismatch'});
}));

test('both review prompt providers explain hash-only unchanged scope and include its examined paths',()=>fixture(root=>{
  write(root,'AGENTS.md','synthetic instruction body must stay out of the prompt');
  const baseline=capture(root,{scope:['code.js','AGENTS.md']});write(root,'code.js','after');
  const pkg=createReviewPackage({root,baseline,checks});
  for(const provider of ['codex','claude']){
    const body={version:1,invocationId:'review-1',identity,role:'reviewer',provider,requestedModel:'fixture',
      contextId:'review-context',payload:{reviewPackage:pkg,priorReview:null}};
    const prompt=buildReviewPrompt({...body,requestDigest:digest(body)},provider);
    assert.match(prompt,/unchangedScope.*SHA-256 only/);
    assert.match(prompt,/must not require changes to them or infer their contents from hashes/);
    assert.deepEqual(JSON.parse(prompt.split('<cm-review-data-json>\n')[1]).examinedPaths,['AGENTS.md','code.js','requirements.md']);
    assert(!prompt.includes(Buffer.from('synthetic instruction body must stay out of the prompt').toString('base64')));
  }
}));

// Step 24: approved specs live outside the code root and never become scope.
import {buildManifest} from './cm-spec-manifest.mjs';
import {captureSpecificationMaterial,readSpecificationMaterial,verifySpecificationMaterial,inspectSpecificationDrift} from '../runtime/js/cm-ai/specification-material.mjs';
import {buildDeveloperPrompt,buildReducedDeveloperPrompt,prefixedCodexDeveloperPrompt,readDeveloperRequest} from '../runtime/js/cm-ai/developer-adapter.mjs';
import {requestFor} from '../runtime/js/cm-ai/effect-contract.mjs';
import {reviewResult,reviewPaths,reviewReceipt} from '../runtime/js/cm-ai/review-runner.mjs';
import {checkCompletion} from '../runtime/js/cm-ai/gate-bridge.mjs';
import {encodeAcceptanceEvidence,acceptanceCoverage} from '../runtime/js/cm-ai/acceptance-contract.mjs';
import {createHostHandoff} from '../runtime/js/cm-ai/host-handoff.mjs';

function specificationFixture(t,{cases=true,design='export function normalizePriority(value): Priority;\n'}={}){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-specification-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const code=path.join(root,'app'),specsRoot=path.join(root,'specs'),feature='1.priority';
  fs.mkdirSync(code);fs.mkdirSync(path.join(specsRoot,feature),{recursive:true});
  const writeSpec=(name,body)=>write(specsRoot,feature+'/'+name,body);
  write(code,'code.js','before');write(code,'requirements.md','Optional README material');
  writeSpec('tasks.md','# Tasks\n- [ ] T-001: implement normalizePriority ~2h\n- [ ] T-002: sort priorities ~1h\n\n## 验证要求\n- T-001: node --test priority.test.mjs\n- T-002: node --test sort.test.mjs\n\n## Other\n- T-001: must not be verification\n');
  writeSpec('requirements.md','# Requirements\n- [ ] [AC-001] Normalize priority\n- AC-002: Stable ordering\n');
  writeSpec('design.md',design);
  const testCases=[{id:'TC-001',taskIds:['T-001'],acIds:['AC-001'],description:'normalize'},
    {id:'TC-002',taskIds:['T-002'],acIds:['AC-002'],description:'sort'},
    {id:'TC-003',taskIds:['T-001','T-002'],acIds:['AC-001','AC-002'],description:'both'}];
  if(cases)writeSpec('test-cases.json',JSON.stringify({cases:testCases}));
  const approve=()=>write(specsRoot,'.cm-specs-status',JSON.stringify({status:'approved',features:[feature],specFiles:buildManifest(specsRoot)}));
  approve();
  const selection={specsRoot,feature};
  const capture=()=>captureReviewBaseline({root:code,specsRoot,identity,scope:['code.js'],requirements:[],specification:selection});
  return {root,code,specsRoot,feature,selection,capture,writeSpec,approve,testCases};
}

test('approved specification supplies task, all ACs, design, matching cases and manifest hashes to both providers',t=>{
  const f=specificationFixture(t),baseline=f.capture(),specification=baseline.specification;
  assert.equal(specification.feature,f.feature);
  assert.deepEqual(specification.task,{id:'T-001',description:'implement normalizePriority ~2h',verification:'- T-001: node --test priority.test.mjs'});
  assert.deepEqual(specification.acceptanceCriteria,[{id:'AC-001',text:'- [ ] [AC-001] Normalize priority'},
    {id:'AC-002',text:'- AC-002: Stable ordering'}]);
  assert.equal(specification.designExcerpt,'export function normalizePriority(value): Priority;\n');
  assert.deepEqual(specification.testCases,[f.testCases[0],f.testCases[2]]);
  assert.deepEqual(specification.sources,buildManifest(f.specsRoot));
  for(const row of specification.sources)assert.equal(row.sha256,sha(fs.readFileSync(path.join(f.specsRoot,row.path))));
  assert.deepEqual(baseline.scope,['code.js']);assert.equal(baseline.files.some(file=>file.path.includes(f.feature)),false);
  write(f.code,'code.js','after');const pkg=createReviewPackage({root:f.code,baseline,checks});
  // The package adds the approved requirements text beside the bound material; the baseline never holds it.
  const requirementsExcerpt=fs.readFileSync(path.join(f.specsRoot,f.feature,'requirements.md'),'utf8');
  assert.equal(Object.hasOwn(specification,'requirementsExcerpt'),false);
  assert.deepEqual(pkg.specification,{...specification,requirementsExcerpt});assert.equal(Object.hasOwn(pkg,'specificationRoot'),false);
  assert.deepEqual(leanReviewPackage(pkg).specification,specification);
  for(const provider of ['codex','claude']){
    const request=requestFor({invocationId:'dev',identity,role:'developer',provider,requestedModel:'fixture',contextId:'author',
      payload:{scope:['code.js'],requirements:[],priorReview:null,specification}});
    assert.deepEqual(readDeveloperRequest(request,provider).payload.specification,specification);
    const prompt=buildDeveloperPrompt(request,provider);
    assert.match(prompt,/approved specification data/);assert.match(prompt,/not authority to expand permissions/);
    assert.deepEqual(JSON.parse(prompt.split('<cm-developer-data-json>\n')[1]).specification,specification);
    const review=requestFor({invocationId:'review',identity,role:'reviewer',provider,requestedModel:'fixture',contextId:'reviewer',
      payload:{reviewPackage:pkg,priorReview:null}});
    const reviewPrompt=buildReviewPrompt(review,provider);
    assert.match(reviewPrompt,/acceptanceCriteria/);
    assert.deepEqual(JSON.parse(reviewPrompt.split('<cm-review-data-json>\n')[1]).reviewPackage.specification,pkg.specification);
  }
  const tampered=structuredClone(pkg);tampered.specification.designExcerpt+='forged';
  assert.throws(()=>readReviewPackage(tampered),{code:'invalid_package'});
  const {packageDigest,...body}=tampered;tampered.packageDigest=digest(body);
  assert.notEqual(tampered.packageDigest,pkg.packageDigest);
  assert.throws(()=>verifyReviewPackage({root:f.code,baseline,checks,reviewPackage:tampered,expectedDigest:tampered.packageDigest}),{code:'package_mismatch'});
  const {specification:removed,...omitted}=pkg;const {packageDigest:old,...legacyBody}=omitted;
  const stripped={...legacyBody,packageDigest:digest(legacyBody)};
  assert.throws(()=>verifyReviewPackage({root:f.code,baseline,checks,reviewPackage:stripped,expectedDigest:stripped.packageDigest}),{code:'invalid_package'});
});

// The cm-prd template states non-goals only in requirements.md (「明确不做」), which
// the acceptance-criteria extraction drops. Reviewers need them to apply the
// specification-boundary verdict rule (T-002: an excluded condition blocked five runs).
test('a review package carries the approved requirements text to the reviewer as requirementsExcerpt',t=>{
  const f=specificationFixture(t);
  const text='# Requirements\n- [ ] [AC-001] Normalize priority\n- AC-002: Stable ordering\n\n## 范围与覆盖核对\n\n- 本期做: 优先级\n- 明确不做: 防范其他程序在保存中途改动目录\n';
  f.writeSpec('requirements.md',text);f.approve();
  const baseline=f.capture();
  assert.equal(Object.hasOwn(baseline.specification,'requirementsExcerpt'),false,'the bound material is unchanged');
  write(f.code,'code.js','after');const pkg=createReviewPackage({root:f.code,baseline,checks});
  assert.equal(pkg.specification.requirementsExcerpt,text);
  assert.equal(Object.hasOwn(pkg.specification,'requirementsTruncated'),false);
  for(const provider of ['codex','claude']){
    const reviewPrompt=buildReviewPrompt(requestFor({invocationId:'review',identity,role:'reviewer',provider,requestedModel:'fixture',contextId:'reviewer',
      payload:{reviewPackage:pkg,priorReview:null}}),provider);
    assert.match(reviewPrompt,/Its requirementsExcerpt, when present, is the approved requirements text/);
    assert.match(reviewPrompt,/a statement that may continue past the cut excludes nothing/);
    assert.equal(JSON.parse(reviewPrompt.split('<cm-review-data-json>\n')[1]).reviewPackage.specification.requirementsExcerpt,text);
  }
  // Runtime checkboxes in the file do not change the excerpt, the package or the bound material.
  const marked=path.join(f.specsRoot,f.feature,'requirements.md');
  fs.writeFileSync(marked,fs.readFileSync(marked,'utf8').replace('[ ] [AC-001]','[x] [AC-001]'));
  assert.equal(createReviewPackage({root:f.code,baseline,checks}).packageDigest,pkg.packageDigest);
  const specification=pkg.specification;
  for(const invalid of [{requirementsExcerpt:42},{requirementsExcerpt:'x'.repeat(64*1024+1)},{requirementsTruncated:false}])
    assert.throws(()=>readSpecificationMaterial({...specification,...invalid},'T-001'),'an invalid requirements excerpt was accepted');
  const {requirementsExcerpt,...bound}=specification;
  assert.throws(()=>readSpecificationMaterial({...bound,requirementsTruncated:true},'T-001'));
});

test('a long requirements file is cut at a line or UTF-8 boundary and marked truncated',t=>{
  const f=specificationFixture(t);
  const excerptOf=()=>{const baseline=f.capture();write(f.code,'code.js','after');
    const {specification}=createReviewPackage({root:f.code,baseline,checks});write(f.code,'code.js','before');return specification;};
  // One line longer than the limit: cut inside it, on a character boundary.
  f.writeSpec('requirements.md','# Requirements\n- AC-001: x\n'+'需'.repeat(30000));f.approve();
  const {requirementsExcerpt,requirementsTruncated}=excerptOf();
  assert.equal(requirementsTruncated,true);
  assert(Buffer.byteLength(requirementsExcerpt)<=64*1024&&Buffer.byteLength(requirementsExcerpt)>64*1024-3);
  assert(!requirementsExcerpt.includes('�'));
  // Ordinary lines: cut after the last whole line, never mid-statement.
  const text='# Requirements\n- AC-001: x\n'+'- 明确不做：自动重试以外的恢复手段。自动重试必须支持。\n'.repeat(1200);
  f.writeSpec('requirements.md',text);f.approve();
  const lines=excerptOf();
  assert.equal(lines.requirementsTruncated,true);
  assert(text.startsWith(lines.requirementsExcerpt)&&lines.requirementsExcerpt.endsWith('必须支持。\n'));
  assert(Buffer.byteLength(lines.requirementsExcerpt)>64*1024-4096);
});

test('a package can drop the requirements excerpt: same code, resealed, and verified in the form it was reviewed in',t=>{
  const f=specificationFixture(t);
  f.writeSpec('requirements.md','# Requirements\n- AC-001: x\n'+'r'.repeat(70000)+'\n');f.approve();
  const baseline=f.capture();
  let body='',block=sha('seed');while(body.length<1000000){body+=block;block=sha(block);}
  write(f.code,'code.js',body.slice(0,1000000));
  const full=createReviewPackage({root:f.code,baseline,checks}),lean=leanReviewPackage(full);
  assert(Object.hasOwn(full.specification,'requirementsExcerpt'));
  const {requirementsExcerpt,requirementsTruncated,...specification}=full.specification;
  assert.deepEqual(lean.specification,specification);
  assert.notEqual(lean.packageDigest,full.packageDigest);
  assert.deepEqual({...lean,specification:null,packageDigest:null},{...full,specification:null,packageDigest:null});
  assert.equal(readReviewPackage(lean).packageDigest,lean.packageDigest);
  assert.equal(leanReviewPackage(lean),lean);
  // Codex takes at most 1 MiB: only the lean form is reviewable here.
  assert.equal(reviewInputFit({reviewPackage:full,payload:{},provider:'codex'}).fits,false);
  const fit=reviewInputFit({reviewPackage:lean,payload:{},provider:'codex'});
  assert.deepEqual({...fit,bytes:null},{fits:true,bytes:null,limit:1024*1024,reduced:false});
  assert(fit.bytes>1024*1024-65592,'the excerpt is what would not fit');
  for(const pkg of [full,lean])
    assert.equal(verifyReviewPackage({root:f.code,baseline,checks,reviewPackage:pkg,expectedDigest:pkg.packageDigest}).outcome,'matched');
  // The host handoff names the package without the excerpt, so it reads the same either way.
  const handoffPath=path.join(f.root,'handoff.json');
  createHostHandoff({root:f.code,baseline,checks,handoffPath});
  const named=JSON.parse(fs.readFileSync(handoffPath,'utf8')).evidence[0];
  assert.equal(named,'host review package '+lean.packageDigest);
  // A changed tree still mismatches whichever form was reviewed.
  write(f.code,'code.js','other');
  for(const pkg of [full,lean])
    assert.throws(()=>verifyReviewPackage({root:f.code,baseline,checks,reviewPackage:pkg,expectedDigest:pkg.packageDigest}));
});

test('the requirements excerpt is counted apart from the 2 MiB material limit and never rejects a specification that fit',t=>{
  const f=specificationFixture(t);
  const lines=['# Requirements'];
  for(let i=1;i<=1000;i++)lines.push(`- AC-${String(i).padStart(4,'0')}: `+'y'.repeat(1000));
  f.writeSpec('requirements.md',lines.join('\n')+'\n');
  f.writeSpec('test-cases.json',JSON.stringify({cases:[{id:'TC-001',taskIds:['T-001'],acIds:['AC-0001'],description:'z'.repeat(1040000)}]}));
  f.approve();
  const baseline=f.capture();
  assert(Buffer.byteLength(JSON.stringify(baseline.specification))<=2*1024*1024);
  assert.deepEqual(verifySpecificationMaterial(baseline),baseline.specification);
  assert.equal(inspectSpecificationDrift(baseline),null);
  // With the excerpt beside it the material passes 2 MiB, and the package still builds.
  write(f.code,'code.js','after');
  const {specification}=createReviewPackage({root:f.code,baseline,checks});
  assert.equal(specification.requirementsTruncated,true);
  assert(Buffer.byteLength(JSON.stringify(specification))>2*1024*1024);
  // A developer request Codex can only take with the earlier wording keeps that wording.
  const developer=provider=>requestFor({invocationId:'dev',identity,role:'developer',provider,requestedModel:'fixture',contextId:'author',
    payload:{scope:['code.js'],requirements:[],priorReview:null,specification:baseline.specification}});
  const codex=buildDeveloperPrompt(developer('codex'),'codex'),claude=buildDeveloperPrompt(developer('claude'),'claude');
  assert.equal(codex,buildReducedDeveloperPrompt(developer('codex'),'codex'));
  assert(!codex.includes('Specification boundaries:')&&claude.includes('Specification boundaries:'));
  // Text the host puts in front counts too: at the limit the prefix tips it to the earlier wording.
  const full='f'.repeat(1024*1024-4),reduced='r'.repeat(100);
  assert.equal(prefixedCodexDeveloperPrompt('abcd',full,reduced),'abcd'+full);
  assert.equal(prefixedCodexDeveloperPrompt('abcde',full,reduced),'abcde'+reduced);
  assert.equal(prefixedCodexDeveloperPrompt('abcde',full,undefined),'abcde'+full);
  // Every entry that puts text before a Codex developer prompt goes through that choice.
  const source=file=>fs.readFileSync(new URL(file,import.meta.url),'utf8');
  assert.match(source('./cm-ai-run.mjs'),/prompt:prefixedCodexDeveloperPrompt\([^;]*,request\.prompt,buildReducedDeveloperPrompt\(bound,'codex'\)\)/s);
  for(const file of ['./cm-ai-run.mjs','../runtime/js/cm-ai/host-conversation-execution.mjs'])
    assert.doesNotMatch(source(file),/'\\n'\s*\+\s*(?:request\.)?prompt\b/,file+' concatenates a prefix without the limit check');
  assert.match(fs.readFileSync(new URL('../runtime/js/cm-ai/host-conversation-execution.mjs',import.meta.url),'utf8'),
    /prompt=prefixedCodexDeveloperPrompt\(\s*'Synchronize approved documentation inside this invocation: '\+JSON\.stringify\(documentationPaths\)\+'\\n',prompt,\s*buildReducedDeveloperPrompt\(bound,'codex'\)\)/);
});

for(const mutation of ['requirements.md','design.md','tasks.md','test-cases.json','missing approval','unapproved','inventory','symlink','status symlink'])
  test(`specification drift rejects ${mutation} before dispatch or review`,t=>{
    const f=specificationFixture(t),baseline=f.capture();write(f.code,'code.js','after');
    if(mutation==='missing approval')write(f.specsRoot,'.cm-specs-status',JSON.stringify({status:'approved',features:[f.feature]}));
    else if(mutation==='unapproved'){
      const p=path.join(f.specsRoot,'.cm-specs-status'),status=JSON.parse(fs.readFileSync(p));status.status='awaiting_review';write(f.specsRoot,'.cm-specs-status',JSON.stringify(status));
    }else if(mutation==='inventory'){
      fs.mkdirSync(path.join(f.specsRoot,'2.new'));for(const name of ['requirements.md','design.md','tasks.md'])write(f.specsRoot,'2.new/'+name,'new');
    }else if(mutation==='symlink'){
      fs.renameSync(path.join(f.specsRoot,f.feature,'design.md'),path.join(f.root,'external.md'));
      fs.symlinkSync(path.join(f.root,'external.md'),path.join(f.specsRoot,f.feature,'design.md'));
    }else if(mutation==='status symlink'){
      fs.renameSync(path.join(f.specsRoot,'.cm-specs-status'),path.join(f.root,'external.json'));
      fs.symlinkSync(path.join(f.root,'external.json'),path.join(f.specsRoot,'.cm-specs-status'));
    }else fs.appendFileSync(path.join(f.specsRoot,f.feature,mutation),'changed');
    assert.throws(()=>captureSpecificationMaterial({...f.selection,taskId:identity.taskId}),{code:'spec_drift'});
    assert.throws(()=>createReviewPackage({root:f.code,baseline,checks}),{code:'spec_drift'});
  });

test('approved specification tolerates runtime checkboxes but not reapproved contract replacement',t=>{
  const f=specificationFixture(t),baseline=f.capture();write(f.code,'code.js','after');
  const pkg=createReviewPackage({root:f.code,baseline,checks});
  for(const name of ['requirements.md','tasks.md']){
    const p=path.join(f.specsRoot,f.feature,name);fs.writeFileSync(p,fs.readFileSync(p,'utf8').replaceAll('[ ]','[x]'));
  }
  assert.equal(verifyReviewPackage({root:f.code,baseline,checks,reviewPackage:pkg,expectedDigest:pkg.packageDigest}).outcome,'matched');
  f.writeSpec('design.md','approved but different interface');f.approve();
  assert.throws(()=>verifyReviewPackage({root:f.code,baseline,checks,reviewPackage:pkg,expectedDigest:pkg.packageDigest}),{code:'spec_drift'});
});

for(const size of [65536,65537,1024*1024+4])test(`design byte limit ${size} preserves UTF-8 and marks truncation only above 64 KiB`,t=>{
  const design='界'.repeat(Math.floor(size/3))+'a'.repeat(size%3),f=specificationFixture(t,{cases:false,design});
  const material=f.capture().specification;
  assert.equal(Buffer.byteLength(material.designExcerpt)<=65536,true);assert(!material.designExcerpt.includes('\ufffd'));
  assert.equal(material.truncated,size>65536?true:undefined);assert.deepEqual(material.testCases,[]);assert.equal(material.sources.length,3);
  assert(design.startsWith(material.designExcerpt));
});

test('new specification requires bound acceptance evidence while legacy receipt eligibility is retained',t=>{
  const f=specificationFixture(t);
  // Commands count only under an explicit declaration (acceptance-contract.mjs
  // commandDeclaration); the shared fixture's bare verification line is prose.
  f.writeSpec('tasks.md',fs.readFileSync(path.join(f.specsRoot,f.feature,'tasks.md'),'utf8').replace('T-001: implement','T-001: 必验: implement')
    .replace('- T-001: node --test priority.test.mjs','- T-001: 运行：node --test priority.test.mjs'));f.approve();
  const baseline=f.capture();
  assert.deepEqual(baseline.specification.acceptanceContract.requiredCommands,[['node','--test','priority.test.mjs']]);
  const legacyBaseline=captureReviewBaseline({root:f.code,identity,scope:['code.js'],requirements:['requirements.md']});
  write(f.code,'code.js','after');
  const contract=baseline.specification.acceptanceContract;
  const acceptedChecks=contract.requiredCommands.map((command,index)=>({...checks[0],id:`declared-${index}`,
    command:command.map((token,at)=>at===0&&token==='node'?process.execPath:token)}));
  const incomplete=createReviewPackage({root:f.code,baseline,checks:acceptedChecks});
  const handoffPath=path.join(f.specsRoot,'.reviews','priority-T-001-a1-handoff.json');
  fs.mkdirSync(path.dirname(handoffPath),{recursive:true});
  const evidence=encodeAcceptanceEvidence({contract,identity,items:contract.obligations.map(item=>({...item,satisfied:true,
    evidence:'Synthetic fixture approval input, not a product execution'})),facts:null,coverage:acceptanceCoverage(contract,acceptedChecks)});
  createHostHandoff({root:f.code,baseline,checks:acceptedChecks,handoffPath,evidence:[evidence]});
  const current=createReviewPackage({root:f.code,baseline,checks:acceptedChecks,handoffPath});
  const old=createReviewPackage({root:f.code,baseline:legacyBaseline,checks});
  const {unchangedScope,packageDigest,...oldBody}=old,legacy={...oldBody,packageDigest:digest(oldBody)};
  for(const pkg of [incomplete,current,legacy]){
    assert.deepEqual(readReviewPackage(pkg),pkg);
    const result=reviewResult({verdict:'approved',packageDigest:pkg.packageDigest,examinedPaths:reviewPaths(pkg),findings:[],summary:'Synthetic review'},pkg);
    const request=requestFor({invocationId:'receipt',identity,role:'reviewer',provider:'claude',requestedModel:'fixture',contextId:'reviewer',payload:{reviewPackage:pkg,priorReview:null}});
    const call={invocationId:request.invocationId,started:true,terminal:'succeeded',requestDigest:request.requestDigest,resultDigest:digest(result),
      provider:'claude',contextId:'reviewer',requestedModel:'fixture',effectiveModel:'fixture',channel:'fixture'};
    const receipt=reviewReceipt({request,call,result,reviewPackage:pkg,developerProvider:'codex',fallbackReasons:[]});
    if(pkg===incomplete)assert.throws(()=>checkCompletion({receipt,registered:receipt,execution:call,reviewPackage:pkg,identity}),{code:'verification_precheck_failed'});
    else assert.equal(checkCompletion({receipt,registered:receipt,execution:call,reviewPackage:pkg,identity}).outcome,'eligible');
    assert.equal(verifyReviewPackage({root:f.code,baseline:pkg===legacy?legacyBaseline:baseline,checks:pkg===legacy?checks:acceptedChecks,
      ...(pkg===current?{handoffPath}:{}),reviewPackage:pkg,expectedDigest:pkg.packageDigest}).outcome,'matched');
  }
});

// A repository that merely contains mobile/.env.example used to be impossible
// to review: walk() validates every discovered path, so the placeholder aborted
// the whole baseline capture rather than being skipped. Committed placeholders
// are ordinary source; the real secret files must still be refused.
test('committed environment placeholders are inventoried while real secret files stay refused',()=>fixture(root=>{
  fs.mkdirSync(path.join(root,'mobile'));
  write(root,'mobile/.env.example','API_URL=https://example.invalid\n');
  write(root,'.env.sample','TOKEN=replace-me\n');
  const baseline=capture(root);
  const inventoried=baseline.files.map(f=>f.path);
  assert.ok(inventoried.includes('mobile/.env.example'),'placeholder missing from the inventory');
  assert.ok(inventoried.includes('.env.sample'),'placeholder missing from the inventory');
  // Inventoried means hashed, not disclosed: only selected scope carries a body.
  const placeholder=baseline.files.find(f=>f.path==='mobile/.env.example');
  assert.equal(placeholder.contentBase64,undefined);
  assert.equal(typeof placeholder.sha256,'string');

  // Selecting a placeholder as ordinary source is allowed too.
  const selected=captureReviewBaseline({root,identity,scope:['mobile/.env.example'],
    requirements:['requirements.md']}).files.find(f=>f.path==='mobile/.env.example');
  assert.equal(Buffer.from(selected.contentBase64,'base64').toString(),
    'API_URL=https://example.invalid\n');

  for(const secret of ['.env','.env.local','.env.production','.env.example.bak']){
    write(root,secret,'SECRET=1\n');
    assert.throws(()=>capture(root),{code:'unsupported_path'},`${secret} was not refused`);
    assert.throws(()=>captureReviewBaseline({root,identity,scope:[secret],
      requirements:['requirements.md']}),{code:'unsupported_path'},`${secret} was selectable`);
    fs.rmSync(path.join(root,secret));
  }

  // The placeholder name must not become a way to smuggle a real secret in.
  fs.writeFileSync(path.join(root,'.env'),'SECRET=real\n');
  fs.symlinkSync('.env',path.join(root,'.env.disguise'));
  fs.renameSync(path.join(root,'.env.disguise'),path.join(root,'.env.template'));
  assert.throws(()=>capture(root),{code:'unsupported_path'},'the .env sibling was not refused');
  fs.rmSync(path.join(root,'.env'));
  assert.throws(()=>capture(root),/unsupported_file|unsupported_path|read_failed/,
    'a symlink wearing a placeholder name was captured');
  fs.rmSync(path.join(root,'.env.template'));
}));

// The serialized-baseline check alone misses an implementation that reads a secret
// and then drops it, so the scan runs in a fresh Node process that counts every
// open of the watched files. A fresh process keeps the wrapping away from other
// tests, and wrapping before the scanner loads also covers references the
// scanner copies at load time. Covered: the functions in OPENERS (and
// fs.promises open/readFile) through the default fs object, named and namespace
// imports (syncBuiltinESMExports), including calls made after the scenario
// returns. Not covered: other fs functions and child processes; review-package.mjs
// starts only the Git binary, and its local imports start none.
const OPEN_COUNTER=`
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {syncBuiltinESMExports} from 'node:module';
import {fileURLToPath} from 'node:url';
const [root,secrets,source,packageUrl]=process.argv.slice(1);
const watched=new Set(JSON.parse(secrets).map(p=>path.join(root,p)));
// Each hit is written at once, synchronously, so an open from a late callback
// (a timer, beforeExit or exit handler) still reaches the parent. Reports use
// their own pipe (fd 3), so nothing the scanner prints can merge into them.
const report=line=>fs.writeSync(3,'\\n'+line+'\\n');
const seen=p=>{
  if(typeof p==='number'||p===undefined||p===null)return;
  // Node treats a string as a plain path even when it starts with file:.
  const file=p instanceof URL?fileURLToPath(p):path.resolve(String(p));
  if(watched.has(file))report('OPEN '+JSON.stringify(path.relative(root,file)));
};
// openAsBlob exists from Node 19.8; on Node 18 there is nothing to wrap.
for(const name of ['openSync','readFileSync','createReadStream','readFile','open','openAsBlob']){
  const original=fs[name];if(typeof original!=='function')continue;
  fs[name]=(p,...a)=>{seen(p);return original.call(fs,p,...a);};
}
for(const name of ['open','readFile']){
  const original=fs.promises[name];
  fs.promises[name]=(p,...a)=>{seen(p);return original.call(fs.promises,p,...a);};
}
syncBuiltinESMExports();
const scenario=(0,eval)('('+source+')');
await scenario({root,assert,fs,path,reviewPackage:await import(packageUrl)});
report('DONE');
`;
const REVIEW_PACKAGE_URL=new URL('../runtime/js/cm-ai/review-package.mjs',import.meta.url).href;
// The scenario runs in the child: it must be self-contained, using only its argument.
function countSecretOpens(root,secrets,scenario){
  const result=spawnSync(process.execPath,['--input-type=module','-e',OPEN_COUNTER,root,JSON.stringify(secrets),String(scenario),REVIEW_PACKAGE_URL],
    {encoding:'utf8',timeout:60_000,stdio:['ignore','pipe','pipe','pipe']});
  const lines=(result.output?.[3]??'').split('\n').filter(Boolean);
  assert.ok(!result.error&&result.status===0&&lines.includes('DONE'),
    `the counted scenario did not finish: status=${result.status} signal=${result.signal} error=${result.error?.code??'none'}\n${result.stderr}${result.stdout}`);
  // Opens reported after DONE (late callbacks) count the same as earlier ones.
  return lines.filter(line=>line.startsWith('OPEN ')).map(line=>JSON.parse(line.slice(5)));
}

// Pins the counter itself: opens through named fs and fs/promises imports, a URL,
// and a read that settles after the scenario returns are all counted.
test('the .env open counter sees named imports, URLs and late async reads',()=>fixture(root=>{
  write(root,'.env','SECRET=x\n');
  const routes={
    'named openSync':async({root,path})=>{const {openSync,closeSync}=await import('node:fs');closeSync(openSync(path.join(root,'.env'),'r'));},
    'namespace readFileSync with a URL':async({root,path})=>{const ns=await import('node:fs'),{pathToFileURL}=await import('node:url');ns.readFileSync(pathToFileURL(path.join(root,'.env')));},
    'fs/promises readFile':async({root,path,assert})=>{const {readFile}=await import('node:fs/promises');assert.equal(await readFile(path.join(root,'.env'),'utf8'),'SECRET=x\n');},
    'a read started after the scenario returns':({root,path,fs})=>{setTimeout(()=>fs.readFileSync(path.join(root,'.env')),10);},
    'a read in a beforeExit handler':({root,path,fs})=>{process.once('beforeExit',()=>fs.readFileSync(path.join(root,'.env')));},
    'a read in an exit handler':({root,path,fs})=>{process.once('exit',()=>fs.readFileSync(path.join(root,'.env')));},
  };
  for(const [route,scenario] of Object.entries(routes))
    assert.ok(countSecretOpens(root,['.env'],scenario).includes('.env'),`${route} was not counted`);
}));

// Regression: one Git-ignored .env made every task in the repository unstartable.
// The ignore inventory was validated with filePath, which refuses secret names, so
// the policy fell back to builtin_limit and the walk then refused .env itself.
// Ignored secrets are skipped unread; an unignored one is still refused.
test('a Git-ignored .env is skipped unread so the baseline captures, while an unignored .env stays refused',()=>fixture(root=>{
  assert.equal(spawnSync('git',['init','-q',root]).status,0);
  fs.mkdirSync(path.join(root,'app'));
  write(root,'.env','SECRET=root\n');
  write(root,'app/.env.local','SECRET=nested\n');
  const opens=countSecretOpens(root,['.env','app/.env.local'],async({root,assert,fs,path,reviewPackage})=>{
    const {captureReviewBaseline,compareReviewInventoryToBaseline,readReviewBaseline}=reviewPackage;
    const write=(name,body)=>fs.writeFileSync(path.join(root,name),body);
    const identity={repositoryId:'fixture',runId:'inventory',taskId:'T-001',attempt:1};
    const capture=()=>captureReviewBaseline({root,identity,scope:['code.js'],requirements:['requirements.md']});
    assert.throws(capture,{code:'unsupported_path'},'an unignored .env was captured');
    write('.gitignore','.env\n.env.local\n');
    const baseline=capture();
    assert.equal(baseline.ignorePolicy.mode,'git','one ignored .env must not drop the Git ignore inventory');
    assert.deepEqual(baseline.ignorePolicy.ignoredPaths.filter(p=>/\.env/.test(p)).sort(),['.env','app/.env.local']);
    assert.ok(!baseline.files.some(f=>/(^|\/)\.env/.test(f.path)),'an ignored secret entered the inventory');
    assert.ok(!JSON.stringify(baseline).includes('SECRET='),'secret content entered the baseline');
    assert.throws(()=>captureReviewBaseline({root,identity,scope:['.env'],requirements:['requirements.md']}),
      {code:'unsupported_path'},'an ignored .env became selectable');
    // The persisted baseline (ignore inventory naming .env) reads back and re-scans.
    const persisted=readReviewBaseline(JSON.parse(JSON.stringify(baseline)));
    assert.deepEqual(compareReviewInventoryToBaseline(root,persisted),[]);
    // The .env loses its ignore rule after the baseline: the baseline's old decision
    // must not keep skipping it, or a later `git add -A` commits it unreviewed.
    write('.gitignore','.env.local\n');
    assert.throws(()=>compareReviewInventoryToBaseline(root,persisted),{code:'unsupported_path'},
      'an .env that is no longer ignored was skipped on the baseline decision');
  });
  assert.deepEqual(opens,[],'a scan opened an .env file');
}));
