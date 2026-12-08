import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {batchFixture} from './cm-ai-batch-run-fixture.mjs';
import {batchMemberBranch,batchSegment} from '../runtime/js/cm-ai/batch-location.mjs';
import {digest} from '../runtime/js/cm-ai/effect-contract.mjs';

const frozen=(copy=[],setup=[],timeoutSeconds=600)=>({version:1,copy,setup,timeoutSeconds});
const write=(root,file,bytes)=>fs.writeFileSync(path.join(root,file),bytes);
const read=(root,file)=>fs.readFileSync(path.join(root,file),'utf8');
const member=({root,config},taskId='T-001')=>path.join(root,'.cm-worktrees',batchSegment(config.batchId),taskId);
const logPath=({specsDir,config},taskId='T-001')=>path.join(specsDir,'.reviews','.batch-setup',batchSegment(config.batchId),`${taskId}.log`);
const rows=f=>read(f.specsDir,'运行日志.jsonl').trim().split('\n').map(JSON.parse);
const prepared=f=>rows(f).filter(row=>row.phase==='batch_worktree_prepared');
const advance=(f,requestId='first-advance')=>f.open().handle({operation:'advance',requestId});
const run=(config,fixture,mode='parallel')=>batchFixture(mode,{setupFixture:{config,...fixture}});

function assertPreparationStop(f,result,code,taskId='T-001'){
  assert.equal(result.outcome,'blocked');
  assert.equal(result.state,'blocked');
  assert.equal(result.code,code,JSON.stringify(result));
  assert.equal(result.currentTask,`${f.feature}/${taskId}`);
  assert.ok(result.reason.includes(logPath(f,taskId)));
  assert.ok(result.guidance.summary.includes(logPath(f,taskId)));
  assert.match(result.guidance.nextStep,/advance.*cm-ai-batch-plan\.mjs.*新批次 ID/);
  assert.deepEqual(f.calls,[]);
  assert.deepEqual(rows(f).filter(row=>row.run_id===f.config.batchId).map(row=>row.phase),
    ['batch_start',...(taskId==='T-002'?['batch_worktree_prepared']:[])]);
  assert.deepEqual(fs.readdirSync(path.join(f.specsDir,'.reviews','.execution')),[]);
  assert.ok(fs.statSync(member(f,taskId)).isDirectory());
  assert.match(f.git(member(f,taskId),['branch','--show-current']),new RegExp(`${taskId}$`));
}

for(const environmentFile of ['local.env','.env']){
test(`worktree setup copies ignored ${environmentFile} with its mode and runs both commands before any group development`,()=>{
  const config=frozen([environmentFile,'config/local.json'],['node setup-fixture.cjs','node setup-fixture.cjs finish']);
  const observed=[];
  let checkBeforeDevelopment;
  return run(config,{
    beforeBaseline(root){
      write(root,'.gitignore',`/${environmentFile}\n/config/local.json\n/.setup-marker\n`);
      write(root,'setup-fixture.cjs',`const fs=require('node:fs');
        fs.appendFileSync('.setup-marker',JSON.stringify([process.cwd(),process.env.CM_WORKTREE_ROOT,
          process.env.CM_MAIN_ROOT,process.env.GIT_TERMINAL_PROMPT,process.argv[2]??'start'])+'\\n');`);
    },
    afterBaseline(root){
      write(root,environmentFile,'fixture environment\n');
      fs.chmodSync(path.join(root,environmentFile),0o740);
      fs.mkdirSync(path.join(root,'config'));write(root,'config/local.json','{}\n');
    },
    duringDevelop(definition){
      if(observed.length===0)checkBeforeDevelopment();
      const checkout=definition.codeProject;
      observed.push([definition.identity.taskId,checkout,fs.existsSync(path.join(checkout,'.setup-marker'))]);
    },
    async exercise(f){
      // The first development dispatch inspects both worktrees before they are removed.
      const expected=taskId=>[member(f,taskId),member(f,taskId),f.codeProject,'0'];
      checkBeforeDevelopment=()=>{
        const fRows=prepared(f);
        assert.deepEqual(fRows.map(row=>row.from_key),['1.work/T-001','1.work/T-002']);
        assert.ok(fRows.every(row=>row.setup_digest===digest(config)));
        for(const taskId of ['T-001','T-002']){
          const checkout=member(f,taskId);
          assert.equal(read(checkout,environmentFile),'fixture environment\n');
          assert.equal(fs.statSync(path.join(checkout,environmentFile)).mode&0o777,fs.statSync(path.join(f.codeProject,environmentFile)).mode&0o777);
          assert.equal(read(checkout,'config/local.json'),'{}\n');
          assert.deepEqual(read(checkout,'.setup-marker').trim().split('\n').map(JSON.parse),
            [[...expected(taskId),'start'],[...expected(taskId),'finish']]);
        }
      };
      const result=await advance(f).catch(error=>{
        if(error.code==='unsupported_path'){
          checkBeforeDevelopment();
          assert.deepEqual(f.calls,[]);
        }
        throw error;
      });
      assert.equal(result.code,'run_done',JSON.stringify(result));
      assert.deepEqual(observed,[['T-001',member(f),true],['T-002',member(f,'T-002'),true],['T-003',f.codeProject,false]]);
      assert.deepEqual(f.git(f.codeProject,['ls-files','--',environmentFile,'config/local.json','.setup-marker']),'');
    },
  });
});
}

test('advance skips a member with batch_worktree_prepared when its peer failed before dispatch',()=>{
  let firstDevelopment=true;
  return run(frozen([],['printf x >> .setup-count; case "$CM_WORKTREE_ROOT" in */T-002) test -f "$CM_MAIN_ROOT/.setup-ready";; esac']),{
    beforeBaseline(root){write(root,'.gitignore','/.setup-count\n/.setup-ready\n');},
    duringDevelop({codeProject}){
      if(firstDevelopment){assert.equal(read(codeProject,'.setup-count'),'x');firstDevelopment=false;}
    },
    async exercise(f){
      assertPreparationStop(f,await advance(f),'batch_worktree_setup_failed','T-002');
      assert.equal(read(member(f),'.setup-count'),'x');
      assert.equal(read(member(f,'T-002'),'.setup-count'),'x');
      write(f.codeProject,'.setup-ready','ready');
      const result=await advance(f,'retry-peer');
      assert.equal(result.code,'run_done',JSON.stringify(result));
      assert.equal(firstDevelopment,false);
      assert.deepEqual(prepared(f).map(row=>row.from_key),['1.work/T-001','1.work/T-002']);
    },
  });
});

test('copy refuses a path unignored in the member and stops before copying later files or developing',()=>
  run(frozen(['untracked.txt','.env']),{
    beforeBaseline(root){write(root,'.gitignore','/.env\n');},
    afterBaseline(root){write(root,'.env','fixture\n');},
    async exercise(f){
      // Create the unignored source after batch_start, past the existing main-clean guard.
      assertPreparationStop(f,await advance(f),'batch_worktree_copy_failed');
      write(f.codeProject,'untracked.txt','local\n');
      const result=await advance(f,'retry-unignored');
      assertPreparationStop(f,result,'batch_worktree_copy_failed');
      assert.match(result.reason,/untracked\.txt.*未被 Git 忽略/);
      assert.ok(!fs.existsSync(path.join(member(f),'untracked.txt')));
      assert.ok(!fs.existsSync(path.join(member(f),'.env')));
    },
  }));

for(const type of ['missing source file','symbolic link source file','symbolic link source parent']){
  test(`copy blocks on a ${type} and preserves the member checkout`,()=>{
    const relative=type.endsWith('parent')?'local/.env':'.env';
    return run(frozen([relative]),{
      beforeBaseline(root){write(root,'.gitignore','/.env\n/local\n');},
      afterBaseline(root){
        if(type==='symbolic link source file')fs.symlinkSync('base.js',path.join(root,'.env'));
        if(type==='symbolic link source parent')fs.symlinkSync('.',path.join(root,'local'),'dir');
      },
      async exercise(f){
        const result=await advance(f);
        assertPreparationStop(f,result,'batch_worktree_copy_failed');
        assert.ok(result.reason.includes(relative));
        assert.ok(!fs.existsSync(path.join(member(f),relative)));
      },
    });
  });
}

test('nonzero setup exit records only the last MiB locally, and advance retries byte-identical copies to completion',()=>{
  const privateOutput='fixture-only-command-output';
  return run(frozen(['local.env'],['node setup-fixture.cjs','printf second-command']),{
    beforeBaseline(root){
      write(root,'.gitignore','/local.env\n/.setup-ready\n');
      write(root,'setup-fixture.cjs',`const fs=require('node:fs'),path=require('node:path');
        if(!fs.existsSync(path.join(process.env.CM_MAIN_ROOT,'.setup-ready'))){
          fs.writeSync(1,'old-head'+ ' '.repeat(2*1024*1024));
          fs.writeSync(2,'${privateOutput}');process.exitCode=7;
        }else fs.writeSync(1,'fixed');`);
    },
    afterBaseline(root){write(root,'local.env','fixture\n');},
    async exercise(f){
      const result=await advance(f);
      assertPreparationStop(f,result,'batch_worktree_setup_failed');
      assert.match(result.reason,/第 1 条命令退出码 7/);
      assert.ok(!JSON.stringify(result).includes(privateOutput));
      assert.ok(!read(f.specsDir,'运行日志.jsonl').includes(privateOutput));
      const output=fs.readFileSync(logPath(f),'utf8');
      assert.equal(Buffer.byteLength(output),1024*1024);
      assert.ok(output.endsWith(privateOutput));
      assert.ok(!output.includes('old-head')&&!output.includes('second-command'));
      assert.equal(fs.statSync(logPath(f)).mode&0o077,0);
      assert.equal(read(member(f),'local.env'),'fixture\n');
      write(f.codeProject,'.setup-ready','ready');
      const resumed=await advance(f,'retry-after-fix');
      assert.equal(resumed.code,'run_done',JSON.stringify(resumed));
      assert.equal(fs.readFileSync(logPath(f),'utf8'),'fixedsecond-command');
    },
  });
});

test('regression: two batches sharing their first 8 id characters keep separate setup logs for the same task id',()=>
  run(frozen([],['printf %s "$CM_WORKTREE_ROOT"; exit 7']),{
    async exercise(f){
      const later={...f,config:{...f.config,batchId:`${f.config.batchId.slice(0,8)}-later`}};
      assert.equal(later.config.batchId.slice(0,8),f.config.batchId.slice(0,8));
      assert.notEqual(logPath(later),logPath(f));
      assertPreparationStop(f,await advance(f),'batch_worktree_setup_failed');
      assert.equal(fs.readFileSync(logPath(f),'utf8'),member(f));
      const result=await f.open({configuration:later.config}).handle({operation:'advance',requestId:'later-advance'});
      assert.equal(result.code,'batch_worktree_setup_failed',JSON.stringify(result));
      assert.ok(result.reason.includes(logPath(later)));
      assert.equal(fs.readFileSync(logPath(later),'utf8'),member(later));
      // The later batch truncates its log on open; the earlier batch's output must survive it.
      assert.equal(fs.readFileSync(logPath(f),'utf8'),member(f));
    },
  }));

test('copy retries refuse an existing file with changed bytes and leave it intact',()=>
  run(frozen(['.env'],['exit 7']),{
    beforeBaseline(root){write(root,'.gitignore','/.env\n');},
    afterBaseline(root){write(root,'.env','before\n');},
    async exercise(f){
      assertPreparationStop(f,await advance(f),'batch_worktree_setup_failed');
      write(f.codeProject,'.env','after\n');
      const result=await advance(f,'retry-mismatch');
      assertPreparationStop(f,result,'batch_worktree_copy_failed');
      assert.match(result.reason,/目标路径已存在，且内容与源文件不同/);
      assert.equal(read(member(f),'.env'),'before\n');
    },
  }));

const copyFixture={
  beforeBaseline(root){write(root,'.gitignore','/.env\n');},
  afterBaseline(root){write(root,'.env','secret\n');fs.chmodSync(path.join(root,'.env'),0o600);},
};
const mode=file=>fs.statSync(file).mode&0o777;

test('regression: every advance refuses an existing byte-identical copy whose permission bits differ from the source, and never changes them',()=>
  run(frozen(['.env'],['exit 7']),{
    ...copyFixture,
    async exercise(f){
      const copy=path.join(member(f),'.env');
      assertPreparationStop(f,await advance(f),'batch_worktree_setup_failed');
      assert.equal(mode(copy),0o600);
      fs.chmodSync(copy,0o644);
      // The second refusal matters as much as the first: a stop must not unlock the next advance.
      for(const requestId of ['retry-wide-mode','retry-wide-mode-again']){
        const result=await advance(f,requestId);
        assertPreparationStop(f,result,'batch_worktree_copy_failed');
        assert.match(result.reason,/权限与源文件不同/);
        assert.equal(mode(copy),0o644);
        assert.equal(read(member(f),'.env'),'secret\n');
      }
      fs.chmodSync(copy,0o600);
      assertPreparationStop(f,await advance(f,'retry-restored-mode'),'batch_worktree_setup_failed');
    },
  }));

test('regression: an existing copy identical to its source is reused on the first advance that finds no setup log (upgrade from the 8-character log directory)',()=>
  run(frozen(['.env'],['exit 7']),{
    ...copyFixture,
    async exercise(f){
      assertPreparationStop(f,await advance(f),'batch_worktree_setup_failed');
      // An upgraded scheduler looks for the log in a new directory and finds none.
      fs.rmSync(logPath(f));
      const result=await advance(f,'retry-without-log');
      assertPreparationStop(f,result,'batch_worktree_setup_failed');
      assert.match(result.reason,/第 1 条命令退出码 7/);
    },
  }));

test('regression: copy refuses an existing byte-identical target that has a second hard link',()=>
  run(frozen(['.env'],['exit 7']),{
    ...copyFixture,
    async exercise(f){
      const copy=path.join(member(f),'.env');
      assertPreparationStop(f,await advance(f),'batch_worktree_setup_failed');
      fs.rmSync(copy);
      fs.linkSync(path.join(f.codeProject,'.env'),copy);
      const result=await advance(f,'retry-hard-link');
      assertPreparationStop(f,result,'batch_worktree_copy_failed');
      assert.match(result.reason,/硬链接/);
      assert.equal(fs.statSync(copy).nlink,2);
    },
  }));

test('regression: a member path that is another repository\'s worktree is refused before any copy check or setup command',()=>
  run(frozen(['.env'],['printf ran > .setup-marker']),{
    beforeBaseline(root){write(root,'.gitignore','/.env\n/.setup-marker\n');},
    afterBaseline:copyFixture.afterBaseline,
    async exercise(f){
      // A sibling repository derives the same worktree path and branch from the same batch id,
      // feature and task id, and its checkout already holds a file this batch would reuse.
      const other=path.join(f.root,'other'),segment=batchSegment(f.config.batchId);
      fs.mkdirSync(other);f.git(other,['init','-b','main']);
      f.git(other,['config','user.name','Fixture']);f.git(other,['config','user.email','fixture@example.invalid']);
      write(other,'.gitignore','/.env\n/.setup-marker\n');f.git(other,['add','-A']);f.git(other,['commit','-m','other']);
      const branch=batchMemberBranch({segments:{ref:segment},feature:f.feature,taskId:'T-001'});
      f.git(other,['worktree','add','-b',branch,member(f),'HEAD']);
      write(member(f),'.env','secret\n');fs.chmodSync(path.join(member(f),'.env'),0o600);
      await assert.rejects(advance(f),error=>error.name==='GateError'&&/T-001 path is not a registered worktree/.test(error.message));
      assert.ok(!fs.existsSync(path.join(member(f),'.setup-marker')));
      assert.ok(!fs.existsSync(logPath(f)));
      assert.deepEqual(f.calls,[]);
    },
  }));

test('setup exceeding its per-command timeout blocks with the command index and no dispatch',()=>
  run(frozen([],['printf started; sleep 5; printf later'],1),{
    async exercise(f){
      const result=await advance(f);
      assertPreparationStop(f,result,'batch_worktree_setup_failed');
      assert.match(result.reason,/第 1 条命令超时（1 秒）/);
      assert.equal(fs.readFileSync(logPath(f),'utf8'),'started');
    },
  }));

for(const [label,command] of [['an unignored new file','printf generated > generated.txt'],['a tracked edit','printf changed > base.js']]){
  test(`setup leaving ${label} blocks the whole group before development`,()=>
    run(frozen([],[command]),{
      async exercise(f){
        const result=await advance(f);
        assertPreparationStop(f,result,'batch_worktree_setup_dirty');
        assert.ok(f.git(member(f),['status','--porcelain','--untracked-files=all']));
      },
    }));
}

test('the host refuses malformed frozen worktree settings before creating a member checkout',()=>
  run(frozen([],['true']),{
    exercise(f){
      for(const invalid of [null,{...frozen(),version:2},{...frozen(),unknown:true},{version:1,copy:[],setup:[]},
        frozen(['../fixture']),frozen(['/.env']),frozen(['a\\b']),frozen(['.env','.env']),frozen(Array(33).fill('a')),
        frozen([],Array(9).fill('true')),frozen([],[' ']),frozen([],['true'],0),frozen([],['true'],3601)]){
        assert.throws(()=>f.open({configuration:{...f.config,worktreeSetup:invalid}}),
          error=>error.code==='invalid_input'||error.code==='invalid_worktree_setup'||error.name==='ConfigError');
      }
      assert.ok(!fs.existsSync(member(f)));
    },
  }));
