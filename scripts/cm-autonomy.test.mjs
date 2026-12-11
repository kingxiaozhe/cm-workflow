import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {main} from './cm-autonomy.mjs';
import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readAutonomy,standingProposalProblem,takeReopen,readReopens,readParked,continuableTasks} from '../runtime/js/autonomy.mjs';
import {driveNotice,notifyLater,sendPendingNotice} from '../runtime/js/notify.mjs';

function home(t){
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-autonomy-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const env={...process.env,CM_WORKFLOW_HOME:dir};delete env.CM_NOTIFY_OFF;delete env.CLAUDE_CODE_SESSION_ID;
  const out=[],err=[];
  const run=(...argv)=>({code:main(argv,{env,stdout:{write:s=>out.push(s)},stderr:{write:s=>err.push(s)}}),out:out.splice(0).join(''),err:err.splice(0).join('')});
  return {dir,env,run};
}

test('autonomy is on only from recorded words, and off keeps the record',t=>{
  const h=home(t);
  assert.match(h.run().out,/关闭（未开启）/);
  assert.equal(h.run('on').code,2);
  assert.equal(h.run('on','--response','  ').code,2);
  assert.equal(h.run('on','--response','就按这份','--kind','fatal').code,2);
  assert.equal(h.run('on','--response','就按这份').code,0);
  assert.deepEqual({on:readAutonomy(h.env).on,response:readAutonomy(h.env).value.response},{on:true,response:'就按这份'});
  assert.equal(fs.statSync(path.join(h.dir,'autonomy.json')).mode&0o777,0o600);
  assert.match(h.run('show').out,/开启[\s\S]*就按这份[\s\S]*上限：2 次/);
  assert.equal(h.run('off').code,0);
  assert.equal(readAutonomy(h.env).on,false);
  assert.ok(fs.existsSync(path.join(h.dir,'autonomy.off.json')));
  // A file that is not exactly the recorded shape is off, never on.
  for(const value of [{version:1,mode:'until_fatal',response:'',at:'2026-11-01T00:00:00.000Z'},{version:2,mode:'until_fatal',response:'x',at:'2026-11-01T00:00:00.000Z'},'not json']){
    fs.writeFileSync(path.join(h.dir,'autonomy.json'),typeof value==='string'?value:JSON.stringify(value));
    assert.deepEqual(readAutonomy(h.env),{on:false,reason:'invalid'});
  }
});

test('a fatal stop pages at once with the reason as the action',async t=>{
  const h=home(t),sent=path.join(h.dir,'sent.jsonl'),script=path.join(h.dir,'fake.mjs');
  fs.writeFileSync(script,`import fs from 'node:fs';let i='';process.stdin.on('data',c=>i+=c);process.stdin.on('end',()=>{fs.appendFileSync(${JSON.stringify(sent)},i);});`);
  fs.writeFileSync(path.join(h.dir,'notify.json'),JSON.stringify({version:1,command:[process.execPath,script]}));
  assert.equal(h.run('notify','--kind','fatal','--project','/w/app').code,2);
  const result=h.run('notify','--kind','fatal','--project','/w/app','--reason','T-004 自动重开 2 次仍未通过');
  assert.equal(result.code,0);assert.match(result.out,/已交给提醒渠道发送/);
  for(let i=0;i<100&&!fs.existsSync(sent);i++)await new Promise(resolve=>setTimeout(resolve,50));
  const payload=JSON.parse(fs.readFileSync(sent,'utf8'));
  assert.equal(payload.event,'stuck');assert.equal(payload.code,'autonomy_fatal_stop');
  assert.match(payload.action,/致命问题，已停下：T-004 自动重开 2 次仍未通过/);
  // The window limit never swallows a fatal stop.
  const state=path.join(h.dir,'notify-state.json'),now=Date.now();
  fs.writeFileSync(state,JSON.stringify({version:2,keys:{},attention:{},sends:[now-3000,now-2000,now-1000],suppressed:0}));
  assert.equal(h.run('notify','--kind','fatal','--project','/w/app','--reason','额度用完').code,0);
  assert.equal(h.run('notify','--kind','fatal','--project','/w/app','--reason','额度用完').code,0,'same reason within 6 h is not resent');
  fs.rmSync(path.join(h.dir,'notify.json'));
  const off=h.run('notify','--kind','fatal','--project','/w/app','--reason','设备要本人解锁');
  assert.equal(off.code,1);assert.match(off.out,/没有发出提醒/);
});

test('under autonomy a driver stop waits and a finished unit is not paged',t=>{
  const h=home(t);
  const notice=row=>driveNotice({host:'/x/scripts/cm-ai-host.mjs',cwd:'/w/app',args:['serve'],operation:'advance',row,env:h.env});
  const result=over=>({requestId:'drive',result:{version:1,workflow:'cm-ai',operation:'advance',
    identity:{runId:'r1',taskId:'T-001',attempt:1},packageDigest:'d',...over}});
  const limit=result({outcome:'advanced',state:'blocked',code:'review_limit',pendingAction:'none'});
  const done=result({outcome:'finalized',state:'run_done',code:'run_done',pendingAction:'none'});
  assert.equal(notice(limit).delivery,'now');assert.equal(notice(done)?.event,'done');
  h.run('on','--response','就按这份');
  assert.equal(notice(limit).delivery,'later');assert.equal(notice(done),null);
});

test('standing approval preserves existing obligations while allowing scope expansion and optional generated cases',()=>{
  const cases=list=>JSON.stringify({schemaVersion:'1.0',feature:'login',cases:list});
  const user={id:'TC-001',origin:'user',kind:'logic',blocking:true,title:'login works',acIds:['AC-001'],taskIds:['T-001'],
    preconditions:[],steps:['sign in'],expected:['signed in'],cleanup:[]},generated={...user,id:'TC-002',origin:'generated',blocking:false,title:'g'};
  const before={directories:['1.login'],files:{'1.login/requirements.md':'R','1.login/design.md':'D','1.login/tasks.md':'- [ ] T-001: implement login\n  - 范围: `login.js`\n',
    '1.login/test-cases.json':cases([user,generated])}};
  const proposal=(files={},over={})=>({changedUserCases:[],removed:[],...over,files:{...before.files,'1.login/tasks.md':'- [ ] T-001: implement login\n  - 范围: `login.js`, `helper.js`\n',...files}});
  assert.equal(standingProposalProblem(before,proposal()),null);
  assert.equal(standingProposalProblem(before,proposal({'1.login/test-cases.json':cases([user])})),null);
  const refused=[
    [proposal({'1.login/requirements.md':'R2'}),'提案改了需求'],
    [proposal({},{changedUserCases:[{id:'TC-001'}]}),'提案删除或减弱了用户用例'],
    [proposal({'1.login/test-cases.json':cases([generated])}),'提案删除或减弱了用户用例'],
    [proposal({'1.login/test-cases.json':cases([{...user,title:'weaker'}])}),'提案删除或减弱了用户用例'],
    [(()=>{const value=proposal();delete value.files['1.login/test-cases.json'];return value;})(),'提案删除或减弱了用户用例'],
    [proposal({'1.login/test-cases.json':'not json'}),'提案的测试用例无法解析'],
    [proposal({},{removed:['1.login']}),'提案删除了功能'],
    [proposal({'2.new/requirements.md':'R','2.new/design.md':'D','2.new/tasks.md':'T'}),'提案新增了功能'],
    [proposal({'1.login/assets/x.png':'b'}),'提案改了规格以外的文件（1.login/assets/x.png）'],
    [(()=>{const value=proposal();delete value.files['1.login/design.md'];return value;})(),'提案内容不完整，无法判断'],
    [{changedUserCases:[],removed:[],files:[]},'提案内容不完整，无法判断'],
    [{changedUserCases:[],removed:[],files:{}},'提案内容不完整，无法判断'],
    [{changedUserCases:[],removed:[],files:null},'提案内容不完整，无法判断'],
    [proposal({'1.login/tasks.md':5}),'提案内容不完整，无法判断']];
  for(const [value,reason] of refused)assert.equal(standingProposalProblem(before,value),reason,JSON.stringify(value).slice(0,120));
});

test('check-proposal judges against the specs on disk and reopen counts to the limit',t=>{
  const h=home(t),specs=path.join(h.dir,'specs'),feature=path.join(specs,'1.login');
  fs.mkdirSync(feature,{recursive:true});
  for(const [name,content] of [['requirements.md','R'],['design.md','D'],['tasks.md','- [ ] T-001: login\n  - 范围: `login.js`\n']])fs.writeFileSync(path.join(feature,name),content);
  const file=path.join(h.dir,'proposal.json'),check=files=>{
    fs.writeFileSync(file,JSON.stringify({result:{proposal:{changedUserCases:[],removed:[],files}}}));
    return h.run('check-proposal','--specs-dir',specs,'--proposal',file);
  };
  const ok=check({'1.login/requirements.md':'R','1.login/design.md':'D','1.login/tasks.md':'- [ ] T-001: login\n  - 范围: `login.js`, `helper.js`\n'});
  assert.equal(ok.code,0);assert.match(ok.out,/可以按常设授权自行批准/);
  const no=check({'1.login/requirements.md':'R2','1.login/design.md':'D','1.login/tasks.md':'- [ ] T-001: login\n  - 范围: `login.js`, `helper.js`\n'});
  assert.equal(no.code,1);assert.match(no.out,/提案改了需求.*不要发送 decision/);
  assert.equal(h.run('check-proposal','--specs-dir',specs,'--proposal',path.join(h.dir,'missing.json')).code,1);
  const reopen=()=>h.run('reopen','--project',h.dir,'--task','1.login/T-004');
  assert.equal(reopen().code,1,'off: the person decides');
  h.run('on','--response','就按这份');
  assert.equal(h.run('reopen','--project',h.dir,'--task','T-004').code,2);
  assert.match(reopen().out,/第 1 次/);assert.match(reopen().out,/第 2 次/);
  const third=reopen();assert.equal(third.code,1);assert.match(third.out,/上限 2.*致命停车/);
  assert.match(h.run('reopen','--project',h.dir,'--task','1.login/T-005').out,/第 1 次/);
  assert.match(h.run('show').out,/1\.login\/T-004 2 次/);
});

test('a deferred stop that comes due is not lost to the window limit',async t=>{
  const h=home(t),sent=path.join(h.dir,'sent.jsonl'),script=path.join(h.dir,'fake.mjs');
  fs.writeFileSync(script,`import fs from 'node:fs';let i='';process.stdin.on('data',c=>i+=c);process.stdin.on('end',()=>{fs.appendFileSync(${JSON.stringify(sent)},i);});`);
  fs.writeFileSync(path.join(h.dir,'notify.json'),JSON.stringify({version:1,command:[process.execPath,script]}));
  const fields={key:'cm-ai|r1|T-001|1|blocked|review_limit',attentionKey:'attn|w/app|cm-ai|r1',event:'stuck',workflow:'cm-ai',project:'/w/app',code:'review_limit'};
  assert.equal((await notifyLater(fields,{env:h.env,delayMs:5*60000})).scheduled,true);
  const pending=path.join(h.dir,'notify-pending'),[name]=fs.readdirSync(pending);
  const token=JSON.parse(fs.readFileSync(path.join(pending,name),'utf8')).token,now=Date.now();
  // Both the window and the daily limit are already used up.
  fs.writeFileSync(path.join(h.dir,'notify-state.json'),JSON.stringify({version:2,keys:{},attention:{},
    sends:Array.from({length:150},(_,i)=>now-1000-i*1000),suppressed:0}));
  assert.deepEqual(await sendPendingNotice(fields,token,{env:h.env}),{sent:true,reason:'launched'});
});

test('concurrent reopen takers never pass the limit',async t=>{
  const h=home(t),cli=fileURLToPath(new URL('./cm-autonomy.mjs',import.meta.url));
  h.run('on','--response','就按这份');
  const take=()=>new Promise(resolve=>{
    const child=spawn(process.execPath,[cli,'reopen','--project',h.dir,'--task','1.login/T-004'],{env:h.env,stdio:'ignore'});
    child.on('exit',code=>resolve(code));
  });
  const codes=await Promise.all(Array.from({length:8},take));
  assert.deepEqual(codes.sort(),[0,0,1,1,1,1,1,1]);
  assert.equal(readReopens(h.env)[`${h.dir}|1.login/T-004`],2);
});

test('a reopen slot left half-written by a crash still counts',t=>{
  const h=home(t);
  assert.deepEqual(takeReopen(h.dir,'1.login/T-004',{env:h.env}),{count:1});
  const dir=path.join(h.dir,'autonomy-reopens'),[first]=fs.readdirSync(dir);
  // The second slot exists but its content never got written.
  fs.writeFileSync(path.join(dir,first.replace(/-1$/,'-2')),'');
  assert.deepEqual(takeReopen(h.dir,'1.login/T-004',{env:h.env}),{refused:true,count:2});
  assert.equal(readReopens(h.env)[`${h.dir}|1.login/T-004`],2,'show counts the half-written slot too');
  fs.writeFileSync(path.join(dir,first),'');
  assert.deepEqual(Object.values(readReopens(h.env)),[2],'a group with no readable slot is still shown');
  // A count kept in any other file stops the take instead of starting over.
  fs.writeFileSync(path.join(h.dir,'autonomy-reopens.json'),'{}');
  assert.throws(()=>takeReopen(h.dir,'1.login/T-009',{env:h.env}),/autonomy_reopens_legacy/);
});

// Parked tasks: a stop only one task needs the person for (autonomy-parking.md).
function parkFixture(t,{grammar=3,tasks=null}={}){
  const h=home(t),root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-park-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const repo=path.join(root,'repo'),project=path.join(repo,'mobile'),specs=path.join(root,'specs'),feature='1.work';
  fs.mkdirSync(path.join(project,'src'),{recursive:true});fs.mkdirSync(path.join(specs,feature),{recursive:true});
  const identity={GIT_AUTHOR_NAME:'t',GIT_AUTHOR_EMAIL:'t@example.invalid',GIT_COMMITTER_NAME:'t',GIT_COMMITTER_EMAIL:'t@example.invalid'};
  Object.assign(process.env,identity);
  const git=(...args)=>{
    const result=spawnSync('git',args,{cwd:project,encoding:'utf8'});
    assert.equal(result.status,0,`git ${args.join(' ')}: ${result.stderr}`);return result.stdout;
  };
  const write=(name,text)=>{fs.mkdirSync(path.dirname(path.join(project,name)),{recursive:true});fs.writeFileSync(path.join(project,name),text);};
  for(const name of ['a','b','c','shared'])write(`src/${name}.mjs`,`export const ${name}=1;\n`);
  spawnSync('git',['init','-q'],{cwd:repo});git('add','-A');git('commit','-q','-m','base');
  fs.writeFileSync(path.join(specs,feature,'tasks.md'),tasks??[
    '- [x] T-001: base','  - 范围: `src/base.mjs`',
    '- [ ] T-002: a','  - 范围: `src/a.mjs`, `src/shared.mjs`, `src/new.mjs`',
    '- [ ] T-003: b','  - 范围: `src/b.mjs`',
    '- [ ] T-004: c shares a file','  - 范围: `src/c.mjs`, `src/shared.mjs`',
    '- [ ] T-005: waits for T-002','  - 范围: `src/d.mjs`',
    '- [ ] T-006: no files declared','',
    '## 依赖关系','','- T-002 依赖 T-001','- T-005 依赖 T-002',''].join('\n'));
  fs.writeFileSync(path.join(specs,'.cm-specs-status'),JSON.stringify({status:'approved',features:[feature],...(grammar?{taskGrammar:grammar}:{})}));
  const status=()=>git('status','--porcelain','--untracked-files=all');
  const stashes=()=>git('stash','list').split('\n').filter(Boolean);
  const park=(task='1.work/T-002',...extra)=>h.run('park','--project',project,'--specs-dir',specs,'--task',task,'--reason','TC-007 的两步要不要移到 T-007',...extra);
  return {...h,repo,project,specs,feature,git,write,status,stashes,park};
}

test('park shelves the task\'s edits, records the question and lists the tasks that may run meanwhile',t=>{
  const f=parkFixture(t);
  f.write('src/a.mjs','export const a=2;\n');f.write('src/new.mjs','export const fresh=1;\n');
  // Without the standing authorization nothing is shelved.
  assert.match(f.park().out,/常设授权没开/);
  assert.match(f.status(),/src\/a\.mjs/);assert.equal(f.stashes().length,0);
  f.run('on','--response','一直做到完');
  const parked=f.park();
  assert.equal(parked.code,0,parked.out+parked.err);
  assert.match(parked.out,/已搁置 1\.work\/T-002：未提交的改动存进 git stash [0-9a-f]{40}（2 个文件：src\/a\.mjs、src\/new\.mjs）/);
  assert.match(parked.out,/可先做：T-003（/);
  assert.match(parked.out,/暂不能做：T-004（和搁置的 T-002 要改同一个文件）/);
  assert.match(parked.out,/暂不能做：T-005（依赖还没完成的 T-002）/);
  assert.match(parked.out,/暂不能做：T-006（没有写明文件范围，无法证明不冲突）/);
  assert.match(parked.out,/等用户回答：1\.work\/T-002：TC-007 的两步要不要移到 T-007/);
  // The tree is back at the commit; the edits live in exactly one stash.
  assert.equal(f.status(),'');assert.equal(f.stashes().length,1);
  assert.equal(fs.readFileSync(path.join(f.project,'src/a.mjs'),'utf8'),'export const a=1;\n');
  assert.equal(fs.existsSync(path.join(f.project,'src/new.mjs')),false);
  const [record]=readParked(f.env).items;
  assert.deepEqual(record.paths,['src/a.mjs','src/new.mjs']);
  assert.equal(record.stash,f.git('rev-parse','refs/stash').trim());
  // A ref of its own keeps the shelved commit even if the stash list is cleared.
  f.git('stash','clear');
  assert.equal(f.git('for-each-ref','--format=%(objectname)','refs/cm-workflow/parked/').trim(),record.stash);
  f.git('stash','store','-m','cm-parked 1.work/T-002',record.stash);
  assert.match(f.run('show').out,/已搁置，等用户回答：1\.work\/T-002/);
  // Read-only next repeats the answer; a second park of the same task is refused and shelves nothing more.
  assert.match(f.run('next','--project',f.project,'--specs-dir',f.specs,'--feature',f.feature).out,/^可先做：T-003（/);
  const again=f.park();
  assert.equal(again.code,1);assert.match(again.out,/已经搁置/);assert.equal(f.stashes().length,1);
});

test('park refuses, moving nothing, when the tree holds more than the task\'s own files',t=>{
  const f=parkFixture(t);f.run('on','--response','一直做到完');
  f.write('src/a.mjs','export const a=2;\n');f.write('src/b.mjs','export const b=2;\n');
  const refused=f.park();
  assert.equal(refused.code,1);
  assert.match(refused.out,/不能搁置 1\.work\/T-002（代码目录里有本任务范围之外的未提交改动：src\/b\.mjs）：按致命停车处理/);
  assert.match(f.status(),/src\/a\.mjs[\s\S]*src\/b\.mjs/);assert.equal(f.stashes().length,0);
  assert.deepEqual(readParked(f.env),{items:[],unreadable:0});
  f.git('checkout','--','src/b.mjs');
  // A finished task, a task without declared files and a task of another shape are not parked either.
  assert.match(f.park('1.work/T-001').out,/不是未完成的任务/);
  assert.match(f.park('1.work/T-006').out,/没有写明文件范围/);
  assert.equal(f.park('T-002').code,2);
  assert.match(f.status(),/src\/a\.mjs/);assert.equal(f.stashes().length,0);
});

test('park needs a git work tree and specs outside the code project',t=>{
  const f=parkFixture(t);f.run('on','--response','一直做到完');
  const bare=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-park-nogit-')));
  t.after(()=>fs.rmSync(bare,{recursive:true,force:true}));
  const outside=f.run('park','--project',bare,'--specs-dir',f.specs,'--task','1.work/T-002','--reason','x');
  assert.equal(outside.code,1);assert.match(outside.out,/代码目录不在 git 仓库里/);
  const inner=path.join(f.project,'specs');fs.cpSync(f.specs,inner,{recursive:true});
  const inside=f.run('park','--project',f.project,'--specs-dir',inner,'--task','1.work/T-002','--reason','x');
  assert.equal(inside.code,1);assert.match(inside.out,/规格目录在代码目录里面/);
  assert.deepEqual(readParked(f.env).items,[]);
});

test('an earlier stash of the person stays where it was, and a clean tree parks without one',t=>{
  const f=parkFixture(t);f.run('on','--response','一直做到完');
  f.write('src/c.mjs','export const c=9;\n');f.git('stash','push','-q','-m','mine');
  const mine=f.git('rev-parse','refs/stash').trim();
  const clean=f.park('1.work/T-003');
  assert.equal(clean.code,0,clean.out);assert.match(clean.out,/代码目录没有未提交改动，无需收存/);
  assert.equal(readParked(f.env).items[0].stash,null);
  f.write('src/a.mjs','export const a=2;\n');
  assert.equal(f.park().code,0);
  assert.equal(f.stashes().length,2);assert.match(f.stashes()[1],/mine/);
  assert.equal(f.git('rev-parse','stash@{1}').trim(),mine);
  // Two parked tasks: nothing that shares a file with either, or waits for either, is offered.
  assert.match(f.run('next','--project',f.project,'--specs-dir',f.specs,'--feature',f.feature).out,/^没有可先做的任务：[^\n]*然后停下/);
});

test('unpark allows the reopen only while the parked files are untouched, and hands back the stash',t=>{
  const f=parkFixture(t);f.run('on','--response','一直做到完');
  f.write('src/a.mjs','export const a=2;\n');f.write('src/new.mjs','export const fresh=1;\n');
  assert.equal(f.park().code,0);
  const stash=readParked(f.env).items[0].stash;
  // Another task finishes meanwhile and is committed.
  f.write('src/b.mjs','export const b=2;\n');f.git('commit','-q','-am','T-003');
  const unpark=()=>f.run('unpark','--project',f.project,'--task','1.work/T-002');
  // Another task's edit is still uncommitted (unfinished, unreviewed): no reopen over it, and the record stays.
  f.write('src/c.mjs','export const c=2;\n');
  const unfinished=unpark();
  assert.equal(unfinished.code,1);
  assert.match(unfinished.out,/代码目录里有未提交的改动：src\/c\.mjs。[\s\S]*不要加 --accept-superseded-code-drift/);
  assert.equal(readParked(f.env).items.length,1);
  f.git('checkout','--','src/c.mjs');
  // A commit changed the parked task's own file since: refused by name.
  f.write('src/a.mjs','export const a=3;\n');f.git('commit','-q','-am','touches a parked file');
  const touched=unpark();
  assert.equal(touched.code,1);assert.match(touched.out,/和搁置时的提交不一致：src\/a\.mjs。[\s\S]*不要加 --accept-superseded-code-drift/);
  f.git('reset','-q','--hard','HEAD~1');
  // A file the task had created exists again in a commit: same refusal.
  f.write('src/new.mjs','export const fresh=2;\n');f.git('add','-A');f.git('commit','-q','-m','recreates a parked file');
  assert.match(unpark().out,/不一致：src\/new\.mjs/);
  f.git('reset','-q','--hard','HEAD~1');
  assert.equal(readParked(f.env).items.length,1);
  const back=unpark();
  assert.equal(back.code,0,back.out);
  assert.match(back.out,/--accept-superseded-code-drift/);assert.ok(back.out.includes(`git stash apply ${stash}`));
  assert.deepEqual(readParked(f.env).items,[]);
  assert.equal(fs.readdirSync(path.join(f.dir,'autonomy-parked')).filter(name=>name.startsWith('done-')).length,1);
  assert.equal(f.run('unpark','--project',f.project,'--task','1.work/T-002').code,1);
  // The shelved edits come back on top of the other task's commit.
  f.git('stash','apply',stash);
  assert.equal(fs.readFileSync(path.join(f.project,'src/a.mjs'),'utf8'),'export const a=2;\n');
  assert.equal(fs.readFileSync(path.join(f.project,'src/new.mjs'),'utf8'),'export const fresh=1;\n');
  assert.equal(fs.readFileSync(path.join(f.project,'src/b.mjs'),'utf8'),'export const b=2;\n');
});

test('a failed stash pops nothing of the person\'s and leaves no record',t=>{
  const f=parkFixture(t);f.run('on','--response','一直做到完');
  f.write('src/c.mjs','export const c=9;\n');f.git('stash','push','-q','-m','mine');
  const mine=f.git('rev-parse','refs/stash').trim();
  f.write('src/a.mjs','export const a=2;\n');
  // A git that refuses only `stash push`; every other command (a pop included) reaches the real git.
  const real=spawnSync('sh',['-c','command -v git'],{encoding:'utf8'}).stdout.trim(),bin=path.join(f.dir,'bin');
  fs.mkdirSync(bin);fs.writeFileSync(path.join(bin,'git'),`#!/bin/sh\nif [ "$1" = stash ] && [ "$2" = push ]; then echo refused >&2; exit 1; fi\nexec "${real}" "$@"\n`,{mode:0o755});
  const saved=process.env.PATH;process.env.PATH=`${bin}${path.delimiter}${saved}`;
  let refused;try{refused=f.park();}finally{process.env.PATH=saved;}
  assert.equal(refused.code,1);assert.match(refused.out,/不能搁置 1\.work\/T-002（git stash 失败/);
  assert.deepEqual(f.stashes().length,1);assert.equal(f.git('rev-parse','refs/stash').trim(),mine);
  assert.match(f.status(),/src\/a\.mjs/);
  assert.deepEqual(readParked(f.env),{items:[],unreadable:0});
  assert.deepEqual(fs.readdirSync(path.join(f.dir,'autonomy-parked')),[]);
});

// A git whose `stash push` runs the given shell line; every other command reaches the real git.
function stashPushGit(f,line){
  const real=spawnSync('sh',['-c','command -v git'],{encoding:'utf8'}).stdout.trim(),bin=path.join(f.dir,'bin');
  fs.mkdirSync(bin,{recursive:true});
  fs.writeFileSync(path.join(bin,'git'),`#!/bin/sh\nREAL="${real}"\nif [ "$1" = stash ] && [ "$2" = push ]; then ${line}; fi\nexec "$REAL" "$@"\n`,{mode:0o755});
  return run=>{const saved=process.env.PATH;process.env.PATH=`${bin}${path.delimiter}${saved}`;try{return run();}finally{process.env.PATH=saved;}};
}

test('while the stash is being pushed the record on disk already says pending',t=>{
  const f=parkFixture(t);f.run('on','--response','一直做到完');
  f.write('src/a.mjs','export const a=2;\n');
  const seen=path.join(f.dir,'seen.json');
  const parked=stashPushGit(f,`cat "${path.join(f.dir,'autonomy-parked')}"/*.json > "${seen}"`)(()=>f.park());
  assert.equal(parked.code,0,parked.out);
  // A crash at this moment leaves a record no reader accepts, never one that claims nothing was shelved.
  assert.equal(JSON.parse(fs.readFileSync(seen,'utf8')).stash,'pending');
  assert.match(readParked(f.env).items[0].stash,/^[0-9a-f]{40}$/);
});

test('a stash another process pushed at the same moment is neither claimed nor popped',t=>{
  const f=parkFixture(t);f.run('on','--response','一直做到完');
  f.write('src/a.mjs','export const a=2;\n');
  // The other process stashes the same edits under its own message; ours then finds nothing new of its own.
  const refused=stashPushGit(f,'"$REAL" stash push -q --include-untracked -m other -- . && exit 0')(()=>f.park());
  assert.equal(refused.code,1);assert.match(refused.out,/有别的进程同时在用 stash/);
  assert.equal(f.stashes().length,1);assert.match(f.stashes()[0],/other/);
  assert.deepEqual(readParked(f.env),{items:[],unreadable:0});
  assert.equal(f.git('for-each-ref','refs/cm-workflow/parked/').trim(),'');
});

test('a record left before the stash was written down reads as unreadable, never as parked with nothing shelved',t=>{
  const f=parkFixture(t);f.run('on','--response','一直做到完');
  f.write('src/a.mjs','export const a=2;\n');
  assert.equal(f.park().code,0);
  const dir=path.join(f.dir,'autonomy-parked'),[name]=fs.readdirSync(dir),value=JSON.parse(fs.readFileSync(path.join(dir,name),'utf8'));
  fs.writeFileSync(path.join(dir,name),JSON.stringify({...value,stash:'pending'}));
  assert.deepEqual(readParked(f.env),{items:[],unreadable:1});
  assert.equal(f.run('unpark','--project',f.project,'--task','1.work/T-002').code,1);
});

test('a parked record that cannot be read stops the list instead of counting as none',t=>{
  const f=parkFixture(t);f.run('on','--response','一直做到完');
  assert.equal(f.park('1.work/T-003').code,0);
  const dir=path.join(f.dir,'autonomy-parked'),[name]=fs.readdirSync(dir);
  fs.writeFileSync(path.join(dir,name),'{"version":1}');
  assert.deepEqual(readParked(f.env),{items:[],unreadable:1});
  const next=f.run('next','--project',f.project,'--specs-dir',f.specs,'--feature',f.feature);
  assert.match(next.out,/有 1 条搁置记录读不出来[\s\S]*停下/);assert.doesNotMatch(next.out,/可先做/);
  assert.match(f.run('show').out,/搁置记录读不出来：1 条/);
});

test('continuable tasks read the grammar the approval bound',t=>{
  const f=parkFixture(t,{grammar:null});
  const result=continuableTasks({specsDir:f.specs,feature:f.feature,parked:['T-002']});
  assert.deepEqual(result.continuable.map(item=>item.id),['T-003']);
  assert.deepEqual(result.skipped.map(item=>item.id),['T-002','T-004','T-005','T-006']);
});
